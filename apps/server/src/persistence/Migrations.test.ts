import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import * as SqlitePersistence from "./Sqlite.ts";

import {
  BUILD_MIGRATION_HEAD,
  migrationEntries,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

const failureIndexColumns = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    PRAGMA index_info(orchestration_v2_projection_turn_items_failed_error_idx)
  `;
  return rows.map((row) => row.name);
});

const expectedFailureIndexColumns = [
  "thread_id",
  "run_id",
  "node_id",
  "updated_at",
  "ordinal",
  "turn_item_id",
];

const botTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND (name = 'bots' OR name LIKE 'bot_%')
    ORDER BY name
  `;
});

const trackedFolders = migrationEntries.find(
  ([, name]) => name === "ProjectionProjectsTrackedFolders",
)!;
// Upstream numbers its migrations from 61 without Bots, and ships tracked folders after issue scopes.
const upstreamOrder = migrationEntries
  .filter(([id, name]) => id > 60 && name !== "Bots" && name !== trackedFolders[1])
  .flatMap((entry) =>
    entry[1] === "IssueTrackerAdditionalScopes" ? [entry, trackedFolders] : [entry],
  );
const upstreamEntries = upstreamOrder.map(([forkId, name, load], index) => ({
  id: 61 + index,
  forkId,
  name,
  migration: Effect.promise(load).pipe(Effect.flatMap((module) => module.default)),
}));
const latestUpstreamId = Math.max(...upstreamEntries.map(({ id }) => id));
const beforeSearchCleanup =
  migrationEntries.find(([, name]) => name === "CleanMessageSearchIndex")![0] - 1;
const forkIdOfUpstream = (id: number) => upstreamEntries.find((entry) => entry.id === id)!.forkId;
const latestForkIdOfUpstream = (id: number) =>
  Math.max(...upstreamEntries.filter((entry) => entry.id <= id).map((entry) => entry.forkId));
const upstreamTrackedFoldersId = upstreamEntries.find(({ name }) => name === trackedFolders[1])!.id;

const seedUpstream = Effect.fn("seedUpstream")(function* (throughId: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 60 });
  for (const { id, name, migration } of upstreamEntries) {
    if (id > throughId) continue;
    yield* migration;
    const createdAt = `2026-10-01 12:${String(id - 61).padStart(2, "0")}:00`;
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at) VALUES (${id}, ${name}, ${createdAt})`;
    if (id === 61) {
      yield* sql`
        INSERT INTO pull_request_review_guides (host, repository, number, guide_json)
        VALUES ('github.com', 'test/repo', 7, '{"title":"Saved review"}')
      `;
    }
    if (id === 71) {
      yield* sql`INSERT INTO peer_environment_links (environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced) VALUES ('saved-peer', 'fixture-placeholder', 'Saved peer', '[]', 'read', '2026-10-11', '2026-11-11', 1)`;
    }
  }
});

describe("runMigrations", () => {
  it.effect("migrates a fresh database through the whole manifest", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);
      assert.deepStrictEqual(yield* failureIndexColumns, expectedFailureIndexColumns);
      assert.lengthOf(yield* botTables, 5);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades schema 56 without changing saved review state", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 56 });
      yield* sql`
        INSERT INTO pull_request_files_viewed
          (provider, host, repository, number, viewer, path, revision, viewed_at)
        VALUES ('github', 'github.com', 'test/repo', 7, 'reader', 'saved.ts', 'abc123', '2026-10-01')
      `;
      const before = yield* sql`SELECT * FROM pull_request_files_viewed`;

      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id > 56),
      );

      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(yield* sql`SELECT * FROM pull_request_files_viewed`, before);
      assert.deepStrictEqual(yield* failureIndexColumns, expectedFailureIndexColumns);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(Array.from({ length: 74 }, (_, index) => index + 1))(
    "upgrades released fork %s while keeping bot and review data unchanged",
    (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: id });
        if (id >= 61)
          yield* sql`
        INSERT INTO bots (id, thread_id, revision, body)
        VALUES ('saved-bot', 'saved-thread', 3, '{"name":"Saved bot"}')
      `;
        if (id >= 62)
          yield* sql`
        INSERT INTO pull_request_review_guides (host, repository, number, guide_json)
        VALUES ('github.com', 'test/repo', 7, '{"title":"Saved review"}')
      `;
        const bots = id >= 61 ? yield* sql`SELECT * FROM bots` : [];
        const guides = id >= 62 ? yield* sql`SELECT * FROM pull_request_review_guides` : [];
        const releasedHistory =
          yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;

        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([migrationId]) => migrationId > id),
        );

        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(yield* sql`SELECT * FROM bots`, bots);
        assert.deepStrictEqual(yield* sql`SELECT * FROM pull_request_review_guides`, guides);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM effect_sql_migrations WHERE migration_id <= ${id} ORDER BY migration_id`,
          releasedHistory,
        );
        assert.deepStrictEqual(yield* failureIndexColumns, expectedFailureIndexColumns);
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(Array.from({ length: latestUpstreamId - 60 }, (_, index) => index + 61))(
    "reconciles upstream %s without replaying its migrations",
    (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedUpstream(id);
        const guides = yield* sql`SELECT * FROM pull_request_review_guides`;
        const upstreamHistory = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
          readonly created_at: string;
        }>`
        SELECT * FROM effect_sql_migrations WHERE migration_id >= 61 ORDER BY migration_id
      `;
        const peers = id >= 71 ? yield* sql`SELECT * FROM peer_environment_links` : [];
        assert.deepStrictEqual(yield* botTables, []);

        const forkId = latestForkIdOfUpstream(id);
        const upstreamHasTrackedFolders = id >= upstreamTrackedFoldersId;
        assert.deepStrictEqual(yield* runMigrations(), [
          [61, "Bots"],
          ...(forkId > 96 && !upstreamHasTrackedFolders
            ? [[96, "ProjectionProjectsTrackedFolders"] as const]
            : []),
          ...migrationManifest.filter(([migrationId]) => migrationId > forkId),
        ]);

        assert.deepStrictEqual(yield* history, migrationManifest);
        assert.deepStrictEqual(yield* sql`SELECT * FROM pull_request_review_guides`, guides);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM effect_sql_migrations WHERE migration_id >= 62 AND migration_id <= ${forkId} AND name != 'Bots' AND (name != 'ProjectionProjectsTrackedFolders' OR ${upstreamHasTrackedFolders ? 1 : 0}) ORDER BY migration_id`,
          upstreamHistory
            .map((row) => ({ ...row, migration_id: forkIdOfUpstream(row.migration_id) }))
            .toSorted((a, b) => a.migration_id - b.migration_id),
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM peer_environment_links`, peers);
        assert.lengthOf(yield* botTables, 5);
        assert.deepStrictEqual(yield* failureIndexColumns, expectedFailureIndexColumns);
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([69, 70, 71, 72, "fork"] as const)(
    "preserves existing %s message search without replaying it",
    (source) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        if (source !== "fork") {
          yield* seedUpstream(source);
        } else {
          yield* runMigrations({ toMigrationInclusive: 70 });
        }
        // This indexed row has no message to backfill, so rebuilding would lose it.
        yield* sql`INSERT INTO orchestration_v2_message_search (rowid, text) VALUES (42, 'saved search needle')`;
        const searchSchema = yield* sql`
          SELECT name, rootpage, sql FROM sqlite_master
          WHERE type = 'table'
            AND (name LIKE 'orchestration_v2_message_search%' OR sql LIKE '%orchestration_v2_message_search%')
          ORDER BY name
        `;
        const searchHistory = yield* sql<{ readonly created_at: string }>`
          SELECT created_at FROM effect_sql_migrations WHERE name = 'ThreadMessageSearch'
        `;

        assert.deepStrictEqual(
          yield* runMigrations({ toMigrationInclusive: beforeSearchCleanup }),
          [
            ...(source !== "fork" ? [[61, "Bots"] as const] : []),
            ...migrationManifest.filter(
              ([id]) => id > (source === "fork" ? 70 : source + 1) && id <= beforeSearchCleanup,
            ),
          ],
        );
        assert.deepStrictEqual(
          yield* history,
          migrationManifest.filter(([id]) => id <= beforeSearchCleanup),
        );
        assert.deepStrictEqual(
          yield* sql`
          SELECT created_at FROM effect_sql_migrations WHERE migration_id = 70 AND name = 'ThreadMessageSearch'
        `,
          searchHistory,
        );
        assert.deepStrictEqual(
          yield* sql`
          SELECT name, rootpage, sql FROM sqlite_master
          WHERE type = 'table'
            AND (name LIKE 'orchestration_v2_message_search%' OR sql LIKE '%orchestration_v2_message_search%')
          ORDER BY name
        `,
          searchSchema,
        );
        assert.deepStrictEqual(
          yield* sql`
          SELECT rowid FROM orchestration_v2_message_search WHERE orchestration_v2_message_search MATCH 'needle'
        `,
          [{ rowid: 42 }],
        );
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([id]) => id > beforeSearchCleanup),
        );
        assert.deepStrictEqual(yield* history, migrationManifest);
        const normalizedHistory =
          yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 69 }), []);
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 70 }), []);
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
          normalizedHistory,
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([63, 64])("rolls back reconciliation when upstream %s has a ledger gap", (id) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedUpstream(id);
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 62`;
      const before = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      const guides = yield* sql`SELECT * FROM pull_request_review_guides`;
      const exit = yield* Effect.exit(runMigrations());
      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "63_ThreadFailureLookupIndex");
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        before,
      );
      assert.deepStrictEqual(yield* sql`SELECT * FROM pull_request_review_guides`, guides);
      assert.deepStrictEqual(yield* botTables, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("startup shifts an upstream history already at this build's head", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dbPath = path.join(yield* fs.makeTempDirectoryScoped(), "statev2.sqlite");
      yield* seedUpstream(latestUpstreamId).pipe(
        Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
      );
      const opened = yield* history.pipe(
        Effect.provide(
          SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
      assert.deepStrictEqual(opened, migrationManifest);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves unknown upstream histories untouched", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedUpstream(62);
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (63, 'UnknownUpstreamMigration')`;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "unexpected later migrations");
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(yield* botTables, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  // IF NOT EXISTS makes a missing final entry replay safely, so only interior gaps reject.
  it.effect.each([69, 70, 71])("rejects upstream 72 with a gap at %s atomically", (missingId) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedUpstream(72);
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${missingId}`;
      const before = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      const schema = yield* sql`SELECT * FROM sqlite_master ORDER BY name`;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        before,
      );
      assert.deepStrictEqual(yield* sql`SELECT * FROM sqlite_master ORDER BY name`, schema);
      assert.deepStrictEqual(yield* botTables, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([70, 71, 72, 73])(
    "rejects an unknown or occupied upstream destination at %s atomically",
    (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedUpstream(72);
        yield* sql`INSERT OR REPLACE INTO effect_sql_migrations (migration_id, name, created_at) VALUES (${id}, 'UnknownMigration', '2026-10-20')`;
        const before = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        const schema = yield* sql`SELECT * FROM sqlite_master ORDER BY name`;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
          before,
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM sqlite_master ORDER BY name`, schema);
        assert.deepStrictEqual(yield* botTables, []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(["gap", "unknown"] as const)(
    "rejects upstream 72 with an earlier %s without rewriting history",
    (kind) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedUpstream(72);
        if (kind === "gap") yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 54`;
        else
          yield* sql`UPDATE effect_sql_migrations SET name = 'UnknownMigration' WHERE migration_id = 54`;
        const before = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
        const schema = yield* sql`SELECT * FROM sqlite_master ORDER BY name`;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
        assert.deepStrictEqual(
          yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
          before,
        );
        assert.deepStrictEqual(yield* sql`SELECT * FROM sqlite_master ORDER BY name`, schema);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("validates earlier V2 history before reconciling upstream ids", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedUpstream(61);
      yield* sql`UPDATE effect_sql_migrations SET name = 'UnknownMigration' WHERE migration_id = 60`;
      const before = yield* history;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "60_ThreadSnapshotWindowIndexes (recorded: UnknownMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(yield* botTables, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80])(
    "does not reconcile upstream %s beyond the requested migration limit",
    (id) =>
      Effect.gen(function* () {
        yield* seedUpstream(id);
        const before = yield* history;
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 60 }), []);

        const exit = yield* Effect.exit(runMigrations({ toMigrationInclusive: id }));

        assert.isTrue(Exit.isFailure(exit));
        assert.deepStrictEqual(yield* history, before);
        assert.deepStrictEqual(yield* botTables, []);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rolls back upstream reconciliation if creating the fork schema fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedUpstream(62);
      // Force Bots to fail after creating its first table, exercising transaction rollback.
      yield* sql`CREATE TABLE bot_tasks (existing_data TEXT)`;
      yield* sql`INSERT INTO bot_tasks VALUES ('keep me')`;
      const before = yield* history;
      const tablesBefore = yield* botTables;

      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(yield* history, before);
      assert.deepStrictEqual(yield* botTables, tablesBefore);
      assert.deepStrictEqual(yield* sql`SELECT * FROM bot_tasks`, [{ existing_data: "keep me" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps.map((step) => step && { current: step.current, total: step.total }),
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.isTrue(steps.some((step) => step?.long));
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 85),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks one webhook task's claimed deliveries in delivery order", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
        WHERE task_id = 'task' AND state IN ('dispatching', 'running', 'completed', 'failed')
        ORDER BY due_at, rowid LIMIT 1
      `;
      const details = rows.map((row) => row.detail);
      assert.isTrue(
        details.some(
          (detail) =>
            detail.includes("idx_webhook_pending_task_due") && detail.includes("task_id=?"),
        ),
        details.join("\n"),
      );
      assert.isFalse(
        details.some((detail) => detail.includes("TEMP B-TREE")),
        details.join("\n"),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 132 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

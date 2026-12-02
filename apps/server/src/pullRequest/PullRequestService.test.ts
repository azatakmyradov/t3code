import { SourceControlProviderKind } from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeV8 from "node:v8";
import * as NodeVM from "node:vm";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import { assert, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type {
  OrchestrationProjectShell,
  ProjectId,
  PullRequestReviewCapabilities,
  PullRequestReviewerCapabilities,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { ServerSettings } from "@t3tools/contracts";
import * as ServerSettingsService from "../serverSettings.ts";
import { PullRequestOperationError } from "@t3tools/contracts";

import * as ProjectService from "../project/ProjectService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import type { SourceControlProvider } from "@t3tools/source-control-core/server/SourceControlProvider";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderCheckReference,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as PullRequestProviderRegistry from "./PullRequestProviderRegistry.ts";
import * as PullRequestService from "./PullRequestService.ts";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";
import {
  FILE_REVISIONS_CACHE_CAPACITY,
  MAX_FILE_REVISION_PATHS,
} from "./pullRequestViewedFiles.ts";
import { resolveTarget } from "./pullRequestTarget.ts";

function project(input: {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly host?: string;
  readonly remoteUrl?: string;
}): OrchestrationProjectShell {
  const host = input.host ?? (input.provider === "gitlab" ? "gitlab.com" : "github.com");
  return {
    id: input.id as ProjectId,
    title: input.title,
    workspaceRoot: input.workspaceRoot,
    ...(input.repository
      ? {
          repositoryIdentity: {
            canonicalKey: `${host}/${input.repository}`,
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: input.remoteUrl ?? `https://${host}/${input.repository}.git`,
            },
            provider: SourceControlProviderKind.make(input.provider ?? "github"),
            displayName: input.repository,
          },
        }
      : {}),
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };
}

function changeRequest(number: number, updatedAt: string): ProviderChangeRequest {
  return {
    number,
    title: `Change request ${number}`,
    url: `https://host/pull/${number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `feat/${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt,
    reviewRequestLogins: [],
    labels: [],
  };
}

function hostedChangeRequest(body: string, additions = 1) {
  return {
    ...changeRequest(1, "2026-07-02T00:00:00Z"),
    body,
    additions,
    changedFiles: 2,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    checks: [],
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    viewerPermissions: {
      actions: ["merge"] as const,
      comment: true,
      resolve: true,
      verdicts: ["comment", "approve", "request-changes"] as const,
      requestReviewers: true,
    },
  };
}

it.effect("reads maintainer edits and changes them through the update command", () =>
  Effect.gen(function* () {
    let enabled = true;
    const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
      getChangeRequest: () =>
        Effect.succeed({ ...hostedChangeRequest("Body"), maintainerCanModify: enabled }),
      updateChangeRequest: (input) =>
        Effect.sync(() => {
          assert.strictEqual(input.title, undefined);
          assert.strictEqual(input.body, undefined);
          enabled = input.maintainerCanModify!;
        }),
    });
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        {
          ...provider,
          capabilities: {
            ...provider.capabilities,
            edit: { changeRequest: true, comment: true, maintainerEdits: true },
          },
        },
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    assert.strictEqual((yield* service.detail(ref)).maintainerCanModify, true);
    yield* service.update({ ...ref, maintainerCanModify: false });
    assert.strictEqual((yield* service.detail(ref)).maintainerCanModify, false);
  }),
);

it.effect("refuses maintainer edits on a host without the capability", () =>
  Effect.gen(function* () {
    let writes = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          updateChangeRequest: () =>
            Effect.sync(() => {
              writes += 1;
            }),
        }),
      ],
    });
    const result = yield* service
      .update({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        maintainerCanModify: false,
      })
      .pipe(Effect.flip);
    assert.strictEqual(result._tag, "PullRequestOperationError");
    assert.strictEqual(writes, 0);
  }),
);

it.effect("does not wait for an in-flight detail read to display a preview", () =>
  Effect.gen(function* () {
    const detailStarted = yield* Deferred.make<void>();
    const releaseDetail = yield* Deferred.make<void>();
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Deferred.succeed(detailStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDetail)),
              Effect.as(hostedChangeRequest("Description")),
            ),
          getChangeRequestPreview: () => Effect.succeed(changeRequest(1, "2026-07-02T00:00:00Z")),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const detail = yield* Effect.forkChild(service.detail(ref));
    yield* Deferred.await(detailStarted);
    assert.strictEqual((yield* service.preview(ref)).title, "Change request 1");
    yield* Deferred.succeed(releaseDetail, undefined);
    yield* Fiber.join(detail);
  }),
);

it.effect("shows a listed pull request's preview without asking the host again", () =>
  Effect.gen(function* () {
    let previewReads = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: false,
            }),
          getChangeRequestPreview: () =>
            Effect.sync(() => {
              previewReads++;
              return { ...changeRequest(1, "2026-07-02T00:00:00Z"), title: "Renamed" };
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    yield* service.list({ state: "open" });
    assert.strictEqual((yield* service.preview(ref)).title, "Change request 1");
    assert.strictEqual(previewReads, 0);
    yield* service.refreshAfterTurn(ref.projectId);
    assert.strictEqual((yield* service.preview(ref)).title, "Renamed");
    assert.strictEqual(previewReads, 1);
    yield* service.list({ state: "open", limit: 1 });
    assert.strictEqual((yield* service.preview(ref)).title, "Renamed");
  }),
);

it.effect("a list read under a pinned account leaves the shared preview to the host", () =>
  Effect.gen(function* () {
    let previewReads = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getRoutingIdentity: () => Effect.succeed({ accountId: "101", viewer: "octocat" }),
          withVerifiedCredential: (_, use) =>
            use({ accountId: "101", viewer: "octocat", credentialFingerprint: "pinned" }),
          listChangeRequests: () =>
            Effect.succeed({
              items: [{ ...changeRequest(1, "2026-07-02T00:00:00Z"), title: "Pinned view" }],
              truncated: false,
              continues: false,
            }),
          getChangeRequestPreview: () =>
            Effect.sync(() => {
              previewReads++;
              return changeRequest(1, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    yield* service.withRoutingCredential(
      { ...ref, host: "github.com", expectedAccountId: "101" },
      service.list({ state: "open" }),
    );
    assert.strictEqual((yield* service.preview(ref)).title, "Change request 1");
    assert.strictEqual(previewReads, 1);
  }),
);

function unusable(provider: SourceControlProviderKind, reason: "missing-tool" | "unauthenticated") {
  return new PullRequestProviderError({
    provider,
    operation: "getViewer",
    reason,
    detail: `${provider} is not usable.`,
  });
}

const requestFailed = new PullRequestProviderError({
  provider: SourceControlProviderKind.make("github"),
  operation: "listChangeRequests",
  reason: "failed",
  detail: "HTTP 404",
});

const FULL_REVIEW: PullRequestReviewCapabilities = {
  inlineComment: true,
  reply: true,
  resolve: true,
  verdicts: ["comment", "approve", "request-changes"],
};

const FULL_REVIEWERS: PullRequestReviewerCapabilities = { request: true, listCandidates: true };

// Like Azure DevOps, whose repository names repeat across organizations and projects.
const keyedByCanonicalKey = {
  repositoryKey: ({ canonicalKey }: { readonly canonicalKey: string }) => canonicalKey,
};

/** A host whose SSH remotes name an alias, so discovery says which server serves them. */
const sshAliasHost = {
  resolveRemoteWebHost: ({ cwd, context, resolveContext }) =>
    isSshRemoteUrl(context.remoteUrl)
      ? resolveContext({
          cwd,
          context: {
            ...context,
            provider: { kind: SourceControlProviderKind.make("unknown"), name: "", baseUrl: "" },
          },
        }).pipe(
          Effect.map((resolved) =>
            resolved === null || resolved.provider.kind === "unknown"
              ? null
              : new URL(resolved.provider.baseUrl).host,
          ),
        )
      : Effect.succeed(null),
} as SourceControlProvider["Service"];

function makeService(input: {
  readonly settings?: ServerSettings;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly providers: ReadonlyArray<PullRequestProviderApi>;
  readonly resolveHandle?: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]["resolveHandle"];
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly onProjectRead?: () => void;
}) {
  // Build in the test scope; per-call Effect.provide would close the marks database on service acquisition.
  return Effect.flatMap(
    Layer.build(
      Layer.mergeAll(
        Layer.mock(ServerSettingsService.ServerSettingsService)({
          getSettings: Effect.succeed(input.settings ?? DEFAULT_SERVER_SETTINGS),
        }),
        Layer.succeed(
          PullRequestProviderRegistry.PullRequestProviderRegistry,
          PullRequestProviderRegistry.fromProviders(input.providers),
        ),
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => undefined,
          resolveHandle:
            input.resolveHandle ?? (() => Effect.die("Unexpected provider refinement")),
          get: (kind) =>
            Effect.succeed(
              kind === "forgejo" ? sshAliasHost : ({} as SourceControlProvider["Service"]),
            ),
        }),
        Layer.mock(ProjectService.ProjectService)({
          listShells: (options) =>
            Effect.sync(() => {
              input.onProjectRead?.();
              return input.projects.filter(
                (project) => options?.projectIds?.includes(project.id) ?? true,
              );
            }),
          getShell: (projectId) =>
            Effect.sync(() => {
              input.onProjectRead?.();
              return Option.fromNullishOr(input.projects.find((p) => p.id === projectId));
            }),
        }),
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
          resolve: input.resolveRepositoryIdentity ?? (() => Effect.succeed(null)),
        }),
        SourceControlRateLimit.layer,
        PullRequestFilesViewed.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        Layer.effect(PullRequestReadCache.PullRequestReadCache, PullRequestReadCache.make).pipe(
          Layer.provide(KeyValueStore.layerMemory),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
    (context) => Effect.provideContext(PullRequestService.make, context),
  );
}

function batchedChangeRequest(number: number, repository: string, updatedAt: string) {
  return { ...changeRequest(number, updatedAt), repository };
}

for (const [providerName, host] of [
  ["github", "github.com"],
  ["gitlab", "gitlab.com"],
  ["forgejo", "code.example.test"],
  ["bitbucket", "bitbucket.org"],
  ["azure-devops", "dev.azure.com"],
] as const) {
  const provider = SourceControlProviderKind.make(providerName);
  it.effect.each(["detail", "checks"] as const)(
    `shares fresh ${provider} %s reads and respects rate-limit resets`,
    (read) =>
      Effect.gen(function* () {
        let calls = 0;
        let limited = false;
        const repository = provider === "azure-devops" ? "web" : "acme/web";
        const service = yield* makeService({
          projects: [
            project({ id: "p1", title: "web", workspaceRoot: "/repo", repository, provider, host }),
          ],
          providers: [
            fakePullRequestProvider(provider, {
              [read === "detail" ? "getChangeRequest" : "getChangeRequestChecks"]: () =>
                Effect.gen(function* () {
                  calls += 1;
                  if (limited) {
                    return yield* new PullRequestProviderError({
                      provider,
                      operation: "getChangeRequest",
                      reason: "rate-limited",
                      detail: "Retry after the reset.",
                      retryAt: (yield* Clock.currentTimeMillis) + 120_000,
                    });
                  }
                  return hostedChangeRequest("current details");
                }),
            }),
          ],
        });
        const reference = {
          projectId: "p1" as ProjectId,
          repository,
          number: 1,
          allowStale: false,
        };
        const request: Effect.Effect<unknown, PullRequestService.PullRequestError> =
          service[read](reference);
        yield* Effect.all([request, request], { concurrency: 2 });
        assert.strictEqual(calls, 1);
        yield* TestClock.adjust("61 seconds");
        limited = true;
        assert.strictEqual((yield* Effect.exit(request))._tag, "Failure");
        assert.strictEqual(calls, 2);
        yield* TestClock.adjust("45 seconds");
        assert.strictEqual((yield* Effect.exit(request))._tag, "Failure");
        assert.strictEqual(calls, 2);
        yield* TestClock.adjust("75 seconds");
        limited = false;
        const recovered = yield* service[read](reference);
        assert.strictEqual(recovered?.state, "open");
        assert.strictEqual(calls, 3);
        yield* service.invalidate({ reference });
        yield* service[read](reference);
        assert.strictEqual(calls, 4);
      }),
  );
}

// regression: #17167 refresh linked PRs without a checkout

const environmentViewedProvider = (
  revisions: Map<string, string>,
  asked: Array<ReadonlyArray<string>>,
  unreadable: ReadonlySet<string> = new Set(),
) =>
  fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
    capabilities: {
      diff: true,
      comment: true,
      actions: ["merge"],
      mergeMethods: ["merge"],
      search: true,
      reactions: true,
      viewedFiles: "environment",
      review: FULL_REVIEW,
      reviewers: FULL_REVIEWERS,
    },
    getFilesViewed: () => Effect.die("the host keeps no marks of its own"),
    setFilesViewed: () => Effect.die("the host keeps no marks of its own"),
    getChangeRequestSummary: () => Effect.succeed(changeRequest(1, "2026-07-02T00:00:00Z")),
    getFileRevisions: (input) => {
      asked.push(input.paths);
      return Effect.succeed({
        revisions: new Map(
          input.paths.flatMap((path) =>
            unreadable.has(path) ? [] : [[path, revisions.get(path) ?? ""] as const],
          ),
        ),
      });
    },
  });

const environmentViewedService = (
  revisions: Map<string, string>,
  asked: Array<ReadonlyArray<string>>,
  unreadable: ReadonlySet<string> = new Set(),
) =>
  makeService({
    projects: [
      project({
        id: "p1",
        title: "on gitlab",
        workspaceRoot: "/a",
        repository: "group/project",
        provider: SourceControlProviderKind.make("gitlab"),
      }),
    ],
    providers: [environmentViewedProvider(revisions, asked, unreadable)],
  });

const GITLAB_REFERENCE = {
  projectId: "p1" as ProjectId,
  repository: "group/project",
  number: 1,
};

const azureViewedService = (projects: ReadonlyArray<OrchestrationProjectShell>) =>
  makeService({
    projects,
    providers: [
      fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
        ...keyedByCanonicalKey,
        capabilities: {
          diff: true,
          comment: true,
          actions: ["merge"],
          mergeMethods: ["merge"],
          search: true,
          reactions: true,
          viewedFiles: "environment",
          review: FULL_REVIEW,
          reviewers: FULL_REVIEWERS,
        },
        getFilesViewed: () => Effect.die("the host keeps no marks of this environment's own"),
        setFilesViewed: () => Effect.die("the host keeps no marks of this environment's own"),
        getFileRevisions: (input) =>
          Effect.succeed({ revisions: new Map(input.paths.map((path) => [path, "blob-a"])) }),
      }),
    ],
  });

const AZURE_PAIR = [
  project({
    id: "p1",
    title: "platform web",
    workspaceRoot: "/a",
    repository: "acme/platform/_git/web",
    provider: SourceControlProviderKind.make("azure-devops"),
    host: "dev.azure.com",
  }),
  project({
    id: "p2",
    title: "other web",
    workspaceRoot: "/b",
    repository: "acme/other/_git/web",
    provider: SourceControlProviderKind.make("azure-devops"),
    host: "dev.azure.com",
  }),
];

const AZURE_PLATFORM = { projectId: "p1" as ProjectId, repository: "web", number: 1 };
const AZURE_OTHER = { projectId: "p2" as ProjectId, repository: "web", number: 1 };

const environmentViewedServiceWithViewer = (
  revisions: Map<string, string>,
  getViewer: PullRequestProviderApi["getViewer"],
) =>
  makeService({
    projects: [
      project({
        id: "p1",
        title: "on gitlab",
        workspaceRoot: "/a",
        repository: "group/project",
        provider: SourceControlProviderKind.make("gitlab"),
      }),
    ],
    providers: [{ ...environmentViewedProvider(revisions, []), getViewer }],
  });

// Refresh and expiry are covered by the in-flight test below; repository and number share the ref key.

it.effect("does not wait for an in-flight detail read to display a preview", () =>
  Effect.gen(function* () {
    const detailStarted = yield* Deferred.make<void>();
    const releaseDetail = yield* Deferred.make<void>();
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Deferred.succeed(detailStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDetail)),
              Effect.as(hostedChangeRequest("Description")),
            ),
          getChangeRequestPreview: () => Effect.succeed(changeRequest(1, "2026-07-02T00:00:00Z")),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const detail = yield* Effect.forkChild(service.detail(ref));
    yield* Deferred.await(detailStarted);
    assert.strictEqual((yield* service.preview(ref)).title, "Change request 1");
    yield* Deferred.succeed(releaseDetail, undefined);
    yield* Fiber.join(detail);
  }),
);

it.effect(
  "lists and reads pull requests of every repository a multi-repository project tracks",
  () =>
    Effect.gen(function* () {
      const identityOf = (repository: string) =>
        project({ id: "x", title: "x", workspaceRoot: "/x", repository }).repositoryIdentity!;
      const identities: Record<string, ReturnType<typeof identityOf>> = {
        "/ws/web": identityOf("acme/web"),
        "/ws/api": identityOf("acme/api"),
      };
      const detailCwds: Array<string> = [];
      const service = yield* makeService({
        projects: [
          {
            ...project({ id: "p1", title: "workspace", workspaceRoot: "/ws" }),
            trackedFolders: [
              { name: "web", path: "/ws/web", discovered: true },
              { name: "api", path: "/ws/api", discovered: true },
              { name: "notes", path: "/ws/notes" },
            ],
          },
          project({ id: "p2", title: "api", workspaceRoot: "/api", repository: "acme/api" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: ({ repository }) =>
              Effect.succeed({
                items: [changeRequest(repository === "acme/web" ? 1 : 2, "2026-07-02T00:00:00Z")],
                truncated: false,
                continues: false,
              }),
            getChangeRequest: ({ cwd }) =>
              Effect.sync(() => {
                detailCwds.push(cwd);
                return hostedChangeRequest("Body");
              }),
            listChangeRequestStats: ({ changeRequests }) =>
              Effect.succeed(
                changeRequests.map(({ repository, number }) => ({
                  repository,
                  number,
                  additions: repository === "acme/web" ? 10 : 20,
                  deletions: 0,
                })),
              ),
          }),
        ],
        resolveRepositoryIdentity: (cwd) => Effect.succeed(identities[cwd] ?? null),
      });
      const result = yield* service.list({ state: "open", projectIds: ["p1" as ProjectId] });
      assert.deepStrictEqual(
        result.entries
          .map(({ projectId, repository, number }) => `${projectId} ${repository}#${number}`)
          .toSorted(),
        ["p1 acme/api#2", "p1 acme/web#1"],
      );
      const { stats } = yield* service.listStats({
        refs: [
          { projectId: "p1" as ProjectId, repository: "acme/web", number: 7 },
          { projectId: "p1" as ProjectId, repository: "acme/api", number: 7 },
          // The same repository as its own project, listed after the workspace that tracks it.
          { projectId: "p2" as ProjectId, repository: "acme/api", number: 8 },
          // One pull request asked for by both projects reaches both.
          { projectId: "p2" as ProjectId, repository: "acme/api", number: 7 },
        ],
      });
      assert.deepStrictEqual(
        stats
          .map(
            ({ projectId, repository, number, additions }) =>
              `${projectId} ${repository}#${number} +${additions}`,
          )
          .toSorted(),
        ["p1 acme/api#7 +20", "p1 acme/web#7 +10", "p2 acme/api#7 +20", "p2 acme/api#8 +20"],
      );
      yield* service.detail({ projectId: "p1" as ProjectId, repository: "acme/api", number: 2 });
      assert.deepStrictEqual(detailCwds, ["/ws/api"]);
      // A pull request named by number alone has no one repository to default to.
      assert.notExists((yield* service.addressedProject("p1" as ProjectId))?.repositoryIdentity);
    }),
);

it.effect("lists each tracked repository with the account its own checkout selects", () =>
  Effect.gen(function* () {
    const identityOf = (repository: string) =>
      project({ id: "x", title: "x", workspaceRoot: "/x", repository }).repositoryIdentity!;
    const identities: Record<string, ReturnType<typeof identityOf>> = {
      "/ws/web": identityOf("acme/web"),
      "/ws/api": identityOf("acme/api"),
    };
    const accounts: Record<string, string> = { "/ws/web": "personal", "/ws/api": "work" };
    const service = yield* makeService({
      projects: [
        {
          ...project({ id: "p1", title: "workspace", workspaceRoot: "/ws" }),
          trackedFolders: [
            { name: "web", path: "/ws/web", discovered: true },
            { name: "api", path: "/ws/api", discovered: true },
          ],
        },
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          withVerifiedCredential: ({ cwd }, use) =>
            use({
              accountId: `id-${accounts[cwd]}`,
              viewer: accounts[cwd]!,
              credentialFingerprint: `token-${accounts[cwd]}`,
            }),
          listChangeRequests: ({ repository }) =>
            Effect.succeed({
              items: [changeRequest(repository === "acme/web" ? 1 : 2, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: false,
            }),
          listChangeRequestStats: ({ changeRequests }) =>
            Effect.succeed(
              changeRequests.map(({ repository, number }) => ({
                repository,
                number,
                additions: 1,
                deletions: 0,
              })),
            ),
        }),
      ],
      resolveRepositoryIdentity: (cwd) => Effect.succeed(identities[cwd] ?? null),
    });
    const result = yield* service.list({ state: "open", projectIds: ["p1" as ProjectId] });
    assert.deepStrictEqual(
      result.entries
        .map(({ repository, expectedAccountId }) => `${repository} ${expectedAccountId}`)
        .toSorted(),
      ["acme/api id-work", "acme/web id-personal"],
    );
    const { stats } = yield* service.listStats({
      refs: [
        { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 },
        { projectId: "p1" as ProjectId, repository: "acme/api", number: 2 },
      ],
    });
    assert.deepStrictEqual(
      stats
        .map(({ repository, expectedAccountId }) => `${repository} ${expectedAccountId}`)
        .toSorted(),
      ["acme/api id-work", "acme/web id-personal"],
    );
  }),
);

it.effect("keeps a repository's line counts apart from its mirror on another host", () =>
  Effect.gen(function* () {
    const identities: Record<string, OrchestrationProjectShell["repositoryIdentity"]> = {
      "/m/github": project({ id: "x", title: "x", workspaceRoot: "/x", repository: "acme/api" })
        .repositoryIdentity,
      "/m/gitlab": project({
        id: "x",
        title: "x",
        workspaceRoot: "/x",
        repository: "acme/api",
        provider: "gitlab",
      }).repositoryIdentity,
    };
    const statsFrom = (additions: number) => ({
      listChangeRequestStats: ({
        changeRequests,
      }: {
        readonly changeRequests: ReadonlyArray<{ repository: string; number: number }>;
      }) =>
        Effect.succeed(
          changeRequests.map(({ repository, number }) => ({
            repository,
            number,
            additions,
            deletions: 0,
          })),
        ),
    });
    const service = yield* makeService({
      projects: [
        {
          ...project({ id: "p1", title: "mirrors", workspaceRoot: "/m" }),
          trackedFolders: [
            { name: "github", path: "/m/github", discovered: true },
            { name: "gitlab", path: "/m/gitlab", discovered: true },
          ],
        },
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), statsFrom(10)),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), statsFrom(20)),
      ],
      resolveRepositoryIdentity: (cwd) => Effect.succeed(identities[cwd] ?? null),
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/api", number: 7 };
    const { stats } = yield* service.listStats({
      refs: [
        { ...ref, host: "github.com" },
        { ...ref, host: "gitlab.com" },
      ],
    });
    assert.deepStrictEqual(stats.map(({ host, additions }) => `${host} +${additions}`).toSorted(), [
      "github.com +10",
      "gitlab.com +20",
    ]);
  }),
);

it.effect("lists GitHub Enterprise PRs for a stored unknown repository after host discovery", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "enterprise",
          workspaceRoot: "/repo",
          repository: "team/project",
          provider: SourceControlProviderKind.make("unknown"),
          host: "code.example.test",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ host, repository }) => {
            assert.strictEqual(host, "code.example.test");
            assert.strictEqual(repository, "team/project");
            return Effect.succeed({
              items: [changeRequest(42, "2026-07-05T00:00:00Z")],
              truncated: false,
              continues: false,
            });
          },
        }),
      ],
      resolveHandle: ({ context }) => {
        assert.ok(context);
        return Effect.succeed({
          context: {
            ...context,
            provider: {
              ...context.provider,
              kind: SourceControlProviderKind.make("github"),
              name: "GitHub Self-Hosted",
            },
          },
          provider: undefined as never,
        });
      },
    });
    const result = yield* service.list({ state: "open" });
    assert.deepStrictEqual(
      result.entries.map(({ host, number }) => [host, number]),
      [["code.example.test", 42]],
    );
    // Agents get the forge tools only where the host is one T3 reads.
    assert.isTrue(yield* service.servesProject("p1" as ProjectId));
    assert.isFalse(yield* service.servesProject("p2" as ProjectId));
    // ...and those tools build PR URLs through the same refined forge.
    const target = yield* resolveTarget(
      { repository: "team/project", number: 42 },
      yield* service.addressedProject("p1" as ProjectId),
    );
    assert.strictEqual(target.url, "https://code.example.test/team/project/pull/42");
  }),
);

it.effect("derives a legacy repository host after refining its provider", () =>
  Effect.gen(function* () {
    const current = project({
      id: "p1",
      title: "legacy self-hosted",
      workspaceRoot: "/gitlab",
      repository: "group/project",
      provider: SourceControlProviderKind.make("unknown"),
      host: "code.example.test",
    });
    const identity = current.repositoryIdentity!;
    const legacy = {
      ...current,
      repositoryIdentity: {
        locator: identity.locator,
        provider: identity.provider,
        displayName: identity.displayName,
      },
    } as unknown as OrchestrationProjectShell;
    const service = yield* makeService({
      projects: [legacy],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("gitlab"))],
      resolveHandle: ({ context }) =>
        Effect.succeed({
          context: {
            ...context!,
            provider: { ...context!.provider, kind: SourceControlProviderKind.make("gitlab") },
          },
          provider: undefined as never,
        }),
    });

    const result = yield* service.list({ state: "open", host: "gitlab" });

    assert.strictEqual(result.providers[0]?.host, "gitlab");
    assert.strictEqual(result.providers[0]?.kind, "gitlab");
  }),
);

it.effect("tries another checkout when provider refinement remains unknown", () =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const selfHosted = project({
      id: "p1",
      title: "self-hosted",
      workspaceRoot: "/gone",
      repository: "group/project",
      provider: SourceControlProviderKind.make("unknown"),
      host: "code.example.test",
    });
    const service = yield* makeService({
      projects: [selfHosted, { ...selfHosted, id: "p2" as ProjectId, workspaceRoot: "/healthy" }],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("gitlab"))],
      resolveHandle: ({ cwd, context }) => {
        asked.push(cwd);
        return cwd === "/gone"
          ? Effect.succeed({ context: context!, provider: undefined as never })
          : Effect.succeed({
              context: {
                ...context!,
                provider: { ...context!.provider, kind: SourceControlProviderKind.make("gitlab") },
              },
              provider: undefined as never,
            });
      },
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(asked, ["/gone", "/healthy"]);
    assert.strictEqual(result.providers[0]?.kind, "gitlab");
  }),
);

it.effect("reads nothing from a host with no implementation, but reports it", () =>
  Effect.gen(function* () {
    const listed: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "notes", workspaceRoot: "/b" }),
        project({
          id: "p3",
          title: "on gitlab",
          workspaceRoot: "/c",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) => {
            listed.push(input.repository);
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(listed, ["pingdotgg/t3code"]);
    assert.strictEqual(result.entries[0]?.provider, "github");
    assert.deepStrictEqual(
      result.providers.map((summary) => ({
        kind: summary.kind,
        configured: summary.configured,
        projectCount: summary.projectCount,
      })),
      [
        { kind: SourceControlProviderKind.make("github"), configured: true, projectCount: 1 },
        { kind: SourceControlProviderKind.make("gitlab"), configured: false, projectCount: 1 },
      ],
    );
  }),
);

it.effect("reads nothing from a host its provider does not serve, but reports it", () =>
  Effect.gen(function* () {
    const reached = new Set<string>();
    const bitbucket = (id: string, host: string) =>
      project({
        id,
        title: host,
        workspaceRoot: `/${id}`,
        repository: "proj/repo",
        provider: SourceControlProviderKind.make("bitbucket"),
        host,
      });
    const service = yield* makeService({
      projects: [bitbucket("p1", "bitbucket.org"), bitbucket("p2", "bitbucket.example.com")],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("bitbucket"), {
          servesHost: (host) => host === "bitbucket.org",
          getViewer: ({ host }) => {
            reached.add(host ?? "");
            return Effect.succeed("bilal");
          },
          listChangeRequests: ({ host }) => {
            reached.add(host);
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual([...reached], ["bitbucket.org"]);
    assert.deepStrictEqual(
      result.providers.map(({ host, configured, detail }) => ({ host, configured, detail })),
      [
        { host: "bitbucket.org", configured: true, detail: null },
        {
          host: "bitbucket.example.com",
          configured: false,
          detail: "This host cannot be browsed here yet.",
        },
      ],
    );
  }),
);

it.effect("says where each repository carries on, and from nothing it has run out of", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: repository === "pingdotgg/t3code",
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|1",
    });
  }),
);

it.effect("uses a provider's raw cursor advance when it consumed malformed rows", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: SourceControlProviderKind.make("azure-devops"),
          host: "dev.azure.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(7, "2026-07-02T00:00:00Z")],
              truncated: true,
              cursorAdvance: 4,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(result.nextCursors, {
      "dev.azure.com dev.azure.com/acme/web": "2026-07-02T00:00:00Z|4|7",
    });
  }),
);

it.effect(
  "continues a timestamp-paged host's listings through tied timestamps and terminates",
  () =>
    Effect.gen(function* () {
      const boundary = "2026-10-12T00:00:00.000Z";
      const older = "2026-10-11T00:00:00.000Z";
      const rows = [1, 2, 3, 4, 5].map((number) =>
        changeRequest(number, number <= 3 ? boundary : older),
      );
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "web",
            workspaceRoot: "/w",
            repository: "acme/web",
            provider: "bitbucket",
            host: "bitbucket.org",
          }),
        ],
        providers: [
          // Pages the way Bitbucket does: inclusively by update time, excluding rows already sent.
          fakePullRequestProvider(SourceControlProviderKind.make("bitbucket"), {
            listChangeRequests: ({ cursor, limit }) =>
              Effect.sync(() => {
                const seen = new Set(cursor?.seenAt ?? []);
                const matching = rows.filter(
                  (row) =>
                    (cursor === undefined || row.updatedAt <= cursor.updatedBefore) &&
                    !seen.has(row.number),
                );
                return {
                  items: matching.slice(0, limit),
                  truncated: matching.length > limit,
                  continues: true,
                };
              }),
          }),
        ],
      });
      let page = yield* service.list({ state: "open", limit: 2 });
      assert.deepStrictEqual(
        page.entries.map((entry) => entry.number),
        [1, 2],
      );
      for (const expected of [[3, 4], [5]]) {
        assert.isTrue(page.truncated);
        assert.isNotEmpty(page.nextCursors);
        page = yield* service.list({ state: "open", limit: 2, cursors: page.nextCursors });
        assert.deepStrictEqual(
          page.entries.map((entry) => entry.number),
          expected,
        );
      }
      assert.isFalse(page.truncated);
      assert.deepStrictEqual(page.nextCursors, {});
    }),
);

it.effect("keeps a row already sent at the boundary instant from arriving twice", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                changeRequest(7, "2026-07-02T00:00:00Z"),
                changeRequest(8, "2026-07-02T00:00:00Z"),
                changeRequest(9, "2026-07-01T00:00:00Z"),
              ],
              truncated: true,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: { "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|7" },
    });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [8, 9],
    );
    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-01T00:00:00Z|3|9",
    });
  }),
);

it.effect("keeps the earlier exclusions when a slice ends on the instant it began on", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                changeRequest(7, "2026-07-02T00:00:00Z"),
                changeRequest(8, "2026-07-02T00:00:00Z"),
              ],
              truncated: true,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: { "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|6" },
    });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [7, 8],
    );
    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|3|6,7,8",
    });
  }),
);

it.effect(
  "keeps a repository's cursor when its older slice fails, so the next load retries it",
  () =>
    Effect.gen(function* () {
      let docsReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: ({ repository }) => {
              if (repository !== "acme/docs") {
                return Effect.succeed({
                  items: [changeRequest(5, "2026-07-01T00:00:00Z")],
                  truncated: false,
                  continues: false,
                });
              }
              docsReads += 1;
              return Effect.fail(requestFailed);
            },
          }),
        ],
      });
      const cursors = {
        "github.com acme/web": "2026-07-02T00:00:00Z|1|6",
        "github.com acme/docs": "2026-07-02T00:00:00Z|1|3",
      };

      const continued = yield* service.list({ state: "open", cursors });
      const retried = yield* service.list({ state: "open", cursors });
      const filtered = yield* service.list({
        state: "open",
        filters: { checks: "failing" },
        cursors: { "github.com acme/docs": cursors["github.com acme/docs"] },
      });
      const first = yield* service.list({ state: "open" });

      for (const result of [continued, retried, filtered]) {
        assert.isTrue(result.truncated);
        assert.deepStrictEqual(result.nextCursors, {
          "github.com acme/docs": "2026-07-02T00:00:00Z|1|3",
        });
      }
      assert.strictEqual(docsReads, 4);
      assert.isFalse(first.truncated);
      assert.deepStrictEqual(first.nextCursors, {});
    }),
);

it.effect("keeps the cursors of a host whose viewer could not be read while loading more", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({
          id: "p2",
          title: "docs",
          workspaceRoot: "/b",
          repository: "acme/docs",
          provider: "gitlab",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(5, "2026-07-01T00:00:00Z")],
              truncated: false,
              continues: false,
            }),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getViewer: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("gitlab"),
                operation: "getViewer",
                reason: "failed",
                detail: "HTTP 503",
              }),
            ),
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: {
        "github.com acme/web": "2026-07-02T00:00:00Z|1|6",
        "gitlab.com acme/docs": "2026-07-02T00:00:00Z|1|3",
      },
    });

    assert.isTrue(result.truncated);
    assert.deepStrictEqual(result.nextCursors, {
      "gitlab.com acme/docs": "2026-07-02T00:00:00Z|1|3",
    });
  }),
);

it.effect("calls a transient viewer failure a failed operation, not a signed-out CLI", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "getViewer",
                reason: "failed",
                detail: "HTTP 500",
              }),
            ),
        }),
      ],
    });

    const error = yield* Effect.flip(service.list({ state: "open" }));

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("reports an unusable host over a merely failing one", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/c",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "getViewer",
                reason: "failed",
                detail: "HTTP 500",
              }),
            ),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          unavailableRequirement: {
            missing: "Install glab.",
            unauthenticated: "Run glab auth login.",
          },
          getViewer: () =>
            Effect.fail(unusable(SourceControlProviderKind.make("gitlab"), "missing-tool")),
        }),
      ],
    });

    const error = yield* Effect.flip(service.list({ state: "open" }));

    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    if (error._tag === "PullRequestUnavailableError") {
      assert.strictEqual(error.requirement, "Install glab.");
    }
    assert.strictEqual(error.message, "Install glab.");
  }),
);

it.effect("tells two hosts of one kind apart in the switcher and the filter", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "on github.com", workspaceRoot: "/a", repository: "ping/one" }),
        project({
          id: "p2",
          title: "on the enterprise install",
          workspaceRoot: "/b",
          repository: "ping/two",
          host: "ghe.example.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ host }) =>
            Effect.succeed({
              items: host === "ghe.example.com" ? [changeRequest(2, "2026-07-05T00:00:00Z")] : [],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const all = yield* service.list({ state: "open" });
    assert.deepStrictEqual(
      all.providers.map((summary) => [summary.host, summary.kind, summary.projectCount]),
      [
        ["github.com", "github", 1],
        ["ghe.example.com", "github", 1],
      ],
    );

    const scoped = yield* service.list({ state: "open", host: "ghe.example.com" });
    assert.deepStrictEqual(
      scoped.entries.map((entry) => [entry.host, entry.number]),
      [["ghe.example.com", 2]],
    );
  }),
);

it.effect("retains an unavailable host's summary when it is the only queried host", () =>
  Effect.gen(function* () {
    for (const reason of ["missing-tool", "unauthenticated"] as const) {
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "t3code",
            workspaceRoot: "/a",
            repository: "pingdotgg/t3code",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getViewer: () =>
              Effect.fail(unusable(SourceControlProviderKind.make("github"), reason)),
          }),
        ],
      });

      for (const filter of [{}, { host: "github.com" }]) {
        const error = yield* service.list({ state: "open", ...filter }).pipe(Effect.flip);
        assert.strictEqual(error._tag, "PullRequestUnavailableError");
        assert.strictEqual(
          error._tag === "PullRequestUnavailableError" ? error.reason : null,
          reason === "missing-tool" ? "cli-missing" : "cli-unauthenticated",
        );
        assert.isDefined(error.listResult);
        const result = error.listResult!;
        assert.deepStrictEqual(result.entries, []);
        assert.deepStrictEqual(result.viewers, {});
        assert.deepStrictEqual(
          result.providers.map(({ host, configured, projectIds }) => ({
            host,
            configured,
            projectIds: projectIds?.map(String),
          })),
          [{ host: "github.com", configured: false, projectIds: undefined }],
        );
        assert.strictEqual(result.providers[0]?.detail?.includes("github"), true);
        assert.deepStrictEqual(
          result.errors.map(({ projectId }) => projectId),
          ["p1"],
        );
      }
    }
  }),
);

it.effect("retains a Bitbucket host summary when the provider rejects saved credentials", () =>
  Effect.gen(function* () {
    const provider = fakePullRequestProvider(SourceControlProviderKind.make("bitbucket"), {
      getViewer: () =>
        Effect.fail(
          new PullRequestProviderError({
            provider: SourceControlProviderKind.make("bitbucket"),
            operation: "getViewer",
            reason: "failed",
            detail: "HTTP 403",
          }),
        ),
    });
    const service = yield* makeService({
      projects: [
        project({
          id: "bitbucket",
          title: "Widget",
          workspaceRoot: "/widget",
          repository: "acme/widget",
          provider: "bitbucket",
          host: "bitbucket.org",
        }),
      ],
      providers: [provider],
    });
    for (const filter of [{}, { host: "bitbucket.org" }]) {
      const error = yield* service.list({ state: "open", ...filter }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "PullRequestOperationError");
      assert.isDefined(error.listResult);
      const result = error.listResult!;
      assert.deepStrictEqual(
        result.providers.map(({ host, configured, projectIds }) => ({
          host,
          configured,
          projectIds: projectIds?.map(String),
        })),
        [{ host: "bitbucket.org", configured: false, projectIds: undefined }],
      );
      assert.deepStrictEqual(result.entries, []);
      assert.deepStrictEqual(
        result.errors.map(({ projectId }) => projectId),
        ["bitbucket"],
      );
    }
  }),
);

it.effect.each([
  {
    provider: "forgejo",
    host: "ssh.forge.example",
    remoteUrl: "ssh://git@ssh.forge.example:2222/team/repo.git",
  },
  {
    provider: "unknown",
    host: "forge.example",
    remoteUrl: "http://forge.example:3000/team/repo.git",
  },
])(
  "identifies every worktree behind an unavailable refined Forgejo authority",
  ({ provider, host, remoteUrl }) =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: ["ssh", "ssh-worktree"].map((id) =>
          project({
            id,
            title: id,
            workspaceRoot: `/${id}`,
            repository: "team/repo",
            provider,
            host,
            remoteUrl,
          }),
        ),
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("forgejo"), {
            getViewer: ({ host }) => {
              assert.strictEqual(host, "forge.example:3000");
              return Effect.fail(
                unusable(SourceControlProviderKind.make("forgejo"), "unauthenticated"),
              );
            },
            listChangeRequests: () => Effect.die("An unauthenticated host must not be queried"),
          }),
        ],
        resolveHandle: ({ context }) =>
          Effect.succeed({
            context: {
              ...context!,
              provider: {
                kind: SourceControlProviderKind.make("forgejo"),
                name: "Forgejo",
                baseUrl: "http://forge.example:3000",
              },
            },
            provider: undefined as never,
          }),
      });
      const error = yield* service.list({ state: "open" }).pipe(Effect.flip);
      assert.isDefined(error.listResult);
      const result = error.listResult!;
      assert.deepStrictEqual(
        result.providers.map(({ host, configured, projectIds }) => ({
          host,
          configured,
          projectIds: projectIds?.map(String),
        })),
        [{ host: "forge.example:3000", configured: false, projectIds: ["ssh", "ssh-worktree"] }],
      );
      assert.deepStrictEqual(result.entries, []);
      assert.deepStrictEqual(
        result.errors.map(({ projectId }) => projectId),
        ["ssh"],
      );
    }),
);

it.effect("reads a repository once when several worktrees share it", () =>
  Effect.gen(function* () {
    let calls = 0;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p2",
          title: "t3code worktree",
          workspaceRoot: "/b",
          repository: "PingDotGG/T3Code",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () => {
            calls += 1;
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(calls, 1);
    assert.strictEqual(result.entries.length, 1);
    assert.isUndefined(result.providers[0]?.projectIds);
  }),
);

it.effect("asks the host with one Unicode form of the query", () =>
  Effect.gen(function* () {
    const queries: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) => {
            queries.push(input.query);
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });

    yield* service.list({ state: "all", query: "cafe\u0301" });

    assert.deepStrictEqual(queries, ["caf\u00e9"]);
  }),
);

it.effect("keeps healthy repositories when one of them cannot be read", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "broken", workspaceRoot: "/b", repository: "pingdotgg/broken" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) =>
            input.repository === "pingdotgg/broken"
              ? Effect.fail(requestFailed)
              : Effect.succeed({
                  items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                  truncated: false,
                  continues: true,
                }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(result.entries.length, 1);
    assert.deepStrictEqual(
      result.errors.map((error) => error.projectTitle),
      ["broken"],
    );
  }),
);

it.effect("offers each label once across repositories, despite one that cannot be read", () =>
  Effect.gen(function* () {
    const reads: Array<string> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p5",
          title: "t3code worktree",
          workspaceRoot: "/e",
          repository: "pingdotgg/t3code",
        }),
        project({
          id: "p2",
          title: "uploadthing",
          workspaceRoot: "/b",
          repository: "pingdotgg/ut",
        }),
        project({ id: "p3", title: "broken", workspaceRoot: "/c", repository: "pingdotgg/broken" }),
        project({
          id: "p4",
          title: "elsewhere",
          workspaceRoot: "/d",
          repository: "group/app",
          provider: "gitlab",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listRepositoryLabels: (input) => {
            reads.push(input.repository);
            return input.repository === "pingdotgg/broken"
              ? Effect.fail(requestFailed)
              : Effect.succeed({
                  items:
                    input.repository === "pingdotgg/t3code"
                      ? [
                          { name: "size:XL", color: "d93f0b" },
                          { name: "bug", color: "d73a4a" },
                        ]
                      : [{ name: "Bug", color: "ee0701" }],
                  truncated: false,
                });
          },
        }),
        // A host with no repository labels is left out rather than failing the answer.
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab")),
      ],
    });

    const result = yield* service.filterOptions({ kind: "labels" });

    assert.deepStrictEqual(
      result.labels.map((label) => label.name),
      ["bug", "size:XL"],
    );
    assert.strictEqual(reads.filter((repository) => repository === "pingdotgg/t3code").length, 1);
    assert.strictEqual(result.truncated, false);
  }),
);

it.effect("puts the author a query names exactly ahead of those it only begins", () =>
  Effect.gen(function* () {
    const queries: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          searchRepositoryAuthors: (input) => {
            queries.push(input.query);
            return Effect.succeed({
              items: [
                { login: "theo-browne", name: null, avatarUrl: null },
                { login: "octocat", name: "Theo", avatarUrl: null },
                { login: "julius", name: "Julius", avatarUrl: null },
                { login: "t3dotgg", name: "theo", avatarUrl: null },
              ],
              truncated: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.filterOptions({ kind: "authors", query: "theo" });

    assert.deepStrictEqual(queries, ["theo"]);
    assert.deepStrictEqual(
      result.authors.map((author) => author.login),
      ["octocat", "t3dotgg", "theo-browne"],
    );
    assert.strictEqual(result.truncated, true);
  }),
);

it.effect("matches a typed capital sigma against a final sigma", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          searchRepositoryAuthors: () =>
            Effect.succeed({
              items: [{ login: "alex", name: "Νίκος", avatarUrl: null }],
              truncated: false,
            }),
        }),
      ],
    });

    const result = yield* service.filterOptions({ kind: "authors", query: "Σ" });

    assert.deepStrictEqual(
      result.authors.map((author) => author.login),
      ["alex"],
    );
  }),
);

it.effect("ranks references by number, keeping the host's recent-first order", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "tree", workspaceRoot: "/b", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          searchRepositoryReferences: () =>
            Effect.succeed({
              items: [
                { reference: "#129", kind: "issue", number: 129, title: "Newest", state: "open" },
                {
                  reference: "#7",
                  kind: "issue",
                  number: 7,
                  title: "Fix #12 again",
                  state: "open",
                },
                {
                  reference: "#12",
                  kind: "change-request",
                  number: 12,
                  title: "Exact",
                  state: "merged",
                },
                { reference: "#120", kind: "issue", number: 120, title: "Older", state: "closed" },
              ],
              truncated: false,
            }),
        }),
      ],
    });

    const result = yield* service.filterOptions({ kind: "references", query: "12" });

    assert.deepStrictEqual(
      result.references.map((candidate) => candidate.reference),
      ["#12", "#129", "#120", "#7"],
    );
  }),
);

it.effect("tries another workspace on the same host for the viewer", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "broken", workspaceRoot: "/broken", repository: "acme/one" }),
        project({ id: "p2", title: "healthy", workspaceRoot: "/healthy", repository: "acme/two" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: (input) =>
            input.cwd === "/healthy"
              ? Effect.succeed("bilal")
              : Effect.fail(unusable(SourceControlProviderKind.make("github"), "missing-tool")),
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(result.entries.length, 2);
    assert.strictEqual(result.viewers["github.com"], "bilal");
  }),
);

it.effect("routing verifies the current account on the requested host without caching it", () =>
  Effect.gen(function* () {
    let viewer = "first-account";
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          host: "github.example.test",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getRoutingIdentity: (input) => {
            assert.deepStrictEqual(input, { cwd: "/a", host: "github.example.test" });
            return Effect.succeed({
              viewer,
              accountId: viewer === "first-account" ? "123" : "456",
            });
          },
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    assert.deepStrictEqual(yield* service.routing(ref), {
      host: "github.example.test",
      provider: SourceControlProviderKind.make("github"),
      viewer: "first-account",
      accountId: "123",
      projectTitle: "web",
      workspaceRoot: "/a",
    });
    viewer = "second-account";
    assert.strictEqual((yield* service.routing(ref)).viewer, "second-account");
    viewer = " ";
    const failure = yield* service.routing(ref).pipe(Effect.flip);
    assert.strictEqual(failure._tag, "PullRequestOperationError");
    if (failure._tag === "PullRequestOperationError") {
      assert.strictEqual(failure.operation, "routeIdentity");
    }
  }),
);

it.effect("refuses an action the host never claimed it could run", () =>
  Effect.gen(function* () {
    let ran = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          runAction: () => {
            ran = true;
            return Effect.void;
          },
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.runAction({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        action: "reopen",
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.isFalse(ran);
  }),
);

it.effect(
  "asks to remove agent credits on merge only from a host that rewrites merge messages",
  () =>
    Effect.gen(function* () {
      const asked: Array<boolean | undefined> = [];
      const runAction: PullRequestProviderApi["runAction"] = (input) =>
        Effect.sync(() => {
          asked.push(input.removeAgentCreditsOnMerge);
        });
      for (const rewrites of [true, false]) {
        const service = yield* makeService({
          settings: { ...DEFAULT_SERVER_SETTINGS, removeAgentCreditsOnMerge: true },
          projects: [
            project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          ],
          providers: [
            fakePullRequestProvider(SourceControlProviderKind.make("github"), {
              runAction,
              getChangeRequestSummary: () =>
                Effect.succeed(changeRequest(1, "2026-09-03T00:00:00Z")),
              ...(rewrites ? { mergeMessageRewrite: (message: string) => message } : {}),
            }),
          ],
        });
        yield* service.runAction({
          projectId: "p1" as ProjectId,
          repository: "acme/web",
          number: 1,
          action: "merge",
        });
      }
      assert.deepStrictEqual(asked, [true, undefined]);
    }),
);

it.effect(
  "reads logs of the failing checks, or of the one named, and names the checks it lacks",
  () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<string>> = [];
      let failing = 0;
      const check = (name: string, status: "success" | "failure" | "cancelled") => ({
        name,
        status,
        description: null,
        url: `https://github.com/acme/web/runs/${name.length}`,
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestChecks: () =>
              Effect.succeed({
                state: "open",
                checks: [
                  check("Lint", "success"),
                  check("Test", "failure"),
                  check("E2E", "cancelled"),
                  ...Array.from({ length: failing }, (_, index) =>
                    check(`Shard ${index}`, "failure"),
                  ),
                ],
              }),
            getCheckLogs: (input) =>
              Effect.sync(() => {
                asked.push(input.checks.map((entry) => entry.name));
                return input.checks.map((entry) => ({
                  ...entry,
                  log: "boom",
                  truncated: false,
                  detail: null,
                }));
              }),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      yield* service.checkLogs({ ...reference, tailLines: 50 });
      yield* service.checkLogs({ ...reference, check: "lint", tailLines: 50 });
      const missing = yield* Effect.flip(
        service.checkLogs({ ...reference, check: "Deploy", tailLines: 50 }),
      );
      assert.deepStrictEqual(asked, [["Test", "E2E"], ["Lint"]]);
      assert.include(missing.message, "Lint, Test, E2E");

      failing = 6;
      asked.length = 0;
      const many = yield* service.checkLogs({ ...reference, tailLines: 50 });
      // The host is asked for five; the other three come back unread, by name.
      assert.lengthOf(asked[0] ?? [], 5);
      assert.deepStrictEqual(
        many.map((log) => [log.name, log.log]),
        [
          ["Test", "boom"],
          ["E2E", "boom"],
          ["Shard 0", "boom"],
          ["Shard 1", "boom"],
          ["Shard 2", "boom"],
          ["Shard 3", null],
          ["Shard 4", null],
          ["Shard 5", null],
        ],
      );
      assert.include(many.at(-1)?.detail ?? "", "Ask for this check by name");
    }),
);

it.effect.each([false, true])(
  "re-reads checks after a rerun instead of serving the failed ones (rerun fails: %s)",
  (failAfterRerun) =>
    Effect.gen(function* () {
      let rerun = false;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestChecks: () =>
              Effect.succeed({
                state: "open" as const,
                checks: [
                  {
                    name: "Test",
                    status: rerun ? ("pending" as const) : ("failure" as const),
                    description: null,
                    url: null,
                  },
                ],
              }),
            // A failure can come after one run already restarted.
            rerunChecks: (input) =>
              Effect.suspend(() => {
                rerun = true;
                return failAfterRerun
                  ? Effect.fail(requestFailed)
                  : Effect.succeed(
                      input.checks.map((check) => ({ ...check, rerun: true, detail: null })),
                    );
              }),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      assert.equal((yield* service.checks(reference))?.checks[0]?.status, "failure");
      yield* service.rerunChecks(reference).pipe(Effect.ignore);
      assert.equal((yield* service.checks(reference))?.checks[0]?.status, "pending");
    }),
);

it.effect(
  "refreshes provider-cached checks before retrying and forwards their native identity",
  () =>
    Effect.gen(function* () {
      let currentId = 11;
      let cachedId: number | undefined;
      const forgotten: Array<
        { readonly repository: string; readonly number?: number } | undefined
      > = [];
      const retried: Array<ProviderCheckReference> = [];
      const read: Array<ProviderCheckReference> = [];
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const check = (id: number) => ({
        name: "Test",
        url: `https://github.com/acme/web/jobs/${id}`,
        nativeId: `42/${id}`,
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestChecks: () =>
              Effect.sync(() => ({
                state: "open" as const,
                checks: [
                  {
                    ...check((cachedId ??= currentId)),
                    status: "failure" as const,
                    description: null,
                  },
                ],
              })),
            forgetChangeRequestReads: (scope) =>
              Effect.sync(() => {
                forgotten.push(scope);
                cachedId = undefined;
              }),
            getCheckLogs: ({ checks }) =>
              Effect.sync(() => {
                read.push(...checks);
                return checks.map(({ name, url }) => ({
                  name,
                  url,
                  log: "boom",
                  truncated: false,
                  detail: null,
                }));
              }),
            rerunChecks: ({ checks }) =>
              Effect.sync(() => {
                retried.push(...checks);
                return checks.map(({ name }) => ({ name, rerun: true, detail: null }));
              }),
          }),
        ],
      });
      const displayed = yield* service.checks(reference);
      assert.deepStrictEqual(displayed?.checks, [
        { name: "Test", url: check(11).url, status: "failure", description: null },
      ]);
      yield* service.checkLogs({ ...reference, tailLines: 50 });
      currentId = 12;
      yield* service.rerunChecks(reference);
      assert.deepStrictEqual(retried, [check(12)]);
      assert.deepStrictEqual(read, [check(11)]);
      assert.deepStrictEqual(forgotten[0], {
        repository: reference.repository,
        number: reference.number,
      });
    }),
);

it.effect("refuses a merge or review whose head moved past expectedHeadSha and pins the host", () =>
  Effect.gen(function* () {
    const head = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
    const pinned: Array<string | undefined> = [];
    const reviewed: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("Body"), headSha: head }),
          getChangeRequestSummary: () => Effect.succeed(changeRequest(1, "2026-09-03T00:00:00Z")),
          runAction: (input) => Effect.sync(() => void pinned.push(input.expectedHeadSha)),
          submitReview: (input) => Effect.sync(() => void reviewed.push(input.expectedHeadSha)),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const approval = { ...reference, verdict: "approve" as const, body: "", comments: [] };
    const unseen = yield* Effect.flip(
      service.submitReview({ ...approval, expectedHeadSha: "0a1b2c4" }),
    );
    assert.include(unseen.message, head);
    yield* service.submitReview({ ...approval, expectedHeadSha: "0a1b2c3d4" });
    assert.deepStrictEqual(reviewed, [head]);
    const refused = yield* Effect.flip(
      service.runAction({ ...reference, action: "merge", expectedHeadSha: "0a1b2c4" }),
    );
    assert.include(refused.message, head);
    const tooShort = yield* Effect.flip(
      service.runAction({ ...reference, action: "merge", expectedHeadSha: "0a1b2c" }),
    );
    assert.include(tooShort.message, head);
    yield* service.runAction({ ...reference, action: "merge", expectedHeadSha: head });
    yield* service.runAction({ ...reference, action: "merge", expectedHeadSha: "0A1B2C3D4" });
    assert.deepStrictEqual(pinned, [head, head]);
  }),
);

it.effect("publishes a merge for immediate settlement only after host confirmation", () =>
  Effect.gen(function* () {
    const mergedAt = "2026-09-03T02:00:00.000Z";
    let state: "open" | "merged" = "open";
    let confirmationFails = false;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            confirmationFails
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "getChangeRequestSummary",
                    reason: "failed",
                    detail: "HTTP 504",
                  }),
                )
              : Effect.succeed({ ...changeRequest(1, mergedAt), state, mergedAt }),
        }),
      ],
    });
    const merges = yield* service.subscribeMerges;
    const observedMerge = yield* Stream.runHead(merges).pipe(
      Effect.forkChild({ startImmediately: true }),
    );

    assert.isUndefined(yield* service.runAction({ ...reference, action: "merge" }));
    const queuedRefresh = Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes));
    confirmationFails = true;
    yield* service.runAction({ ...reference, action: "merge" });
    assert.isAbove(
      Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes)),
      queuedRefresh,
    );
    confirmationFails = false;
    state = "merged";
    // The event carries the host's merge time, not the moment the confirmation ran.
    yield* TestClock.setTime(Date.parse(mergedAt) + 60_000);
    yield* service.runAction({
      ...reference,
      repository: " ACME/WEB ",
      action: "merge",
      mergeMethod: "merge",
    });

    assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(observedMerge)), {
      ...reference,
      mergedAt,
    });
  }),
);

it.effect("returns the host's merged reply as a summary and trusts it without another read", () =>
  Effect.gen(function* () {
    const mergedAt = "2026-09-03T02:00:00.000Z";
    const merged = {
      number: 1,
      title: "Change request 1",
      url: "https://host/pull/1",
      headBranch: "feat/1",
      baseBranch: "main",
      state: "merged" as const,
      isDraft: false,
      updatedAt: mergedAt,
      mergedAt,
      headSha: "abc123",
      autoMergeEnabled: false,
    };
    let summaryReads = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          runAction: () => Effect.succeed(merged),
          getChangeRequestSummary: () =>
            Effect.sync(() => {
              summaryReads++;
              return { ...changeRequest(1, mergedAt), state: "merged" as const, mergedAt };
            }),
        }),
      ],
    });
    const merges = yield* service.subscribeMerges;
    const observedMerge = yield* Stream.runHead(merges).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const observedAt = Date.parse("2026-09-03T02:00:01.000Z");
    yield* TestClock.setTime(observedAt);

    // Clients that did not ask decode the success as void, so they must get nothing back.
    assert.isUndefined(yield* service.runAction({ ...reference, action: "merge" }));
    const result = yield* service.runAction({
      ...reference,
      action: "merge",
      replyWithSummary: true,
    });

    assert.deepStrictEqual(result, {
      ...merged,
      provider: SourceControlProviderKind.make("github"),
      projectId: reference.projectId,
      repository: reference.repository,
      observedAt,
    });
    assert.strictEqual(summaryReads, 0);
    assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(observedMerge)), {
      ...reference,
      mergedAt,
    });
  }),
);

it.effect("refreshes every reader before a queued merge confirmation finishes", () =>
  Effect.gen(function* () {
    const confirmationStarted = yield* Deferred.make<void>();
    const confirm = yield* Deferred.make<void>();
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(confirmationStarted, undefined);
              yield* Deferred.await(confirm);
              return changeRequest(1, "2026-09-16T00:00:00.000Z");
            }),
        }),
      ],
    });
    const merges = yield* service.subscribeMerges;
    const observedMerge = yield* Stream.runHead(merges).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const readers = yield* Effect.forEach([0, 1], () =>
      Stream.runHead(service.subscribeRefreshes).pipe(Effect.forkChild({ startImmediately: true })),
    );
    const action = yield* service
      .runAction({ ...reference, action: "merge" })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(confirmationStarted);
    const revisions = yield* Effect.forEach(readers, (reader) =>
      Fiber.join(reader).pipe(Effect.map(Option.getOrThrow)),
    );
    assert.isAbove(revisions[0]!, 0);
    assert.strictEqual(revisions[0], revisions[1]);
    assert.isUndefined(action.pollUnsafe());
    yield* Deferred.succeed(confirm, undefined);
    yield* Fiber.join(action);
    assert.isUndefined(observedMerge.pollUnsafe());
  }),
);

it.effect("runs branch deletion only when the host and viewer support it, never for a stack", () =>
  Effect.gen(function* () {
    let actions = 0;
    let supported = false;
    let allowed = true;
    const base = fakePullRequestProvider(SourceControlProviderKind.make("github"));
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        {
          ...base,
          capabilities: {
            ...base.capabilities,
            actions: ["delete-branch"],
            stackActions: true,
            get deleteBranch() {
              return supported;
            },
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: allowed ? ["delete-branch"] : [],
              comment: true,
              resolve: true,
              verdicts: [],
              requestReviewers: false,
            }),
          runAction: (input) =>
            Effect.sync(() => {
              assert.strictEqual(input.action, "delete-branch");
              actions++;
            }),
        },
      ],
    });
    const input = {
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      action: "delete-branch" as const,
    };
    assert.strictEqual(
      (yield* Effect.flip(service.runAction(input)))._tag,
      "PullRequestOperationError",
    );
    assert.strictEqual(actions, 0);
    supported = true;
    assert.strictEqual(
      (yield* Effect.flip(
        service.runAction({
          ...input,
          stackNumber: 2,
          expectedStackHeads: [{ number: 1, headSha: "abc123" }],
        }),
      ))._tag,
      "PullRequestOperationError",
    );
    assert.strictEqual(actions, 0);
    allowed = false;
    assert.strictEqual(
      (yield* Effect.flip(service.runAction(input)))._tag,
      "PullRequestOperationError",
    );
    assert.strictEqual(actions, 0);
    allowed = true;
    yield* service.runAction(input);
    assert.strictEqual(actions, 1);
  }),
);

it.effect("checks and deletes a branch inside one verified credential", () =>
  Effect.gen(function* () {
    let pinned = false;
    const calls: Array<string> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            ...fakePullRequestProvider("github").capabilities,
            actions: ["delete-branch"],
            deleteBranch: true,
          },
          withVerifiedCredential: (_, use) =>
            Effect.suspend(() => {
              pinned = true;
              return use({ accountId: "101", viewer: "bilal", credentialFingerprint: "a" });
            }).pipe(Effect.ensuring(Effect.sync(() => (pinned = false)))),
          getViewerPermissions: () =>
            Effect.sync(() => {
              calls.push(`permissions pinned=${pinned}`);
              return {
                actions: ["delete-branch"],
                comment: true,
                resolve: true,
                verdicts: [],
                requestReviewers: false,
              };
            }),
          runAction: (input) =>
            Effect.sync(() => {
              calls.push(`${input.action} pinned=${pinned}`);
            }),
        }),
      ],
    });
    yield* service.runAction({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      action: "delete-branch",
    });
    assert.deepStrictEqual(calls, ["permissions pinned=true", "delete-branch pinned=true"]);
  }),
);

it.effect("refuses an action this viewer may not take, and says what access it takes", () =>
  Effect.gen(function* () {
    let ran: string | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["ready", "draft", "close", "reopen"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
            }),
          runAction: (input) => {
            ran = input.action;
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    const error = yield* Effect.flip(service.runAction({ ...reference, action: "merge" }));
    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "You need write access on this repository to merge.");
    assert.strictEqual(ran, null);

    yield* service.runAction({ ...reference, action: "close" });
    assert.strictEqual(ran, "close");
  }),
);

it.effect("gates arming a merge for later exactly as it gates merging now", () =>
  Effect.gen(function* () {
    let ranWith: { readonly action: string; readonly mergeMethod?: string } | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close", "enable-auto-merge", "disable-auto-merge"],
            mergeMethods: ["merge", "squash"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["close"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
            }),
          runAction: (input) => {
            ranWith = {
              action: input.action,
              ...(input.mergeMethod === undefined ? {} : { mergeMethod: input.mergeMethod }),
            };
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    const refused = yield* Effect.flip(
      service.runAction({ ...reference, action: "enable-auto-merge", mergeMethod: "squash" }),
    );
    assert.strictEqual(refused._tag, "PullRequestOperationError");
    assert.include(refused.message, "the repository has to allow it");
    assert.strictEqual(ranWith, null);

    const wrongStrategy = yield* Effect.flip(
      service.runAction({ ...reference, action: "enable-auto-merge", mergeMethod: "rebase" }),
    );
    assert.strictEqual(wrongStrategy._tag, "PullRequestOperationError");
    assert.strictEqual(ranWith, null);
  }),
);

it.effect("keeps two hosts of one provider kind as two accounts", () =>
  Effect.gen(function* () {
    const viewerFor: Record<string, string> = { "/cloud": "bilal", "/enterprise": "b.hassan" };
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
        project({
          id: "p2",
          title: "enterprise",
          workspaceRoot: "/enterprise",
          repository: "acme/web",
          host: "github.acme.dev",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: (input) => Effect.succeed(viewerFor[input.cwd] ?? "unknown"),
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(result.entries.length, 2);
    assert.deepStrictEqual(result.viewers, {
      "github.com": "bilal",
      "github.acme.dev": "b.hassan",
    });
    assert.deepStrictEqual(result.entries.map((entry) => entry.host).toSorted(), [
      "github.acme.dev",
      "github.com",
    ]);
  }),
);

it.effect("stops new reads after a rate limit while leaving manual actions available", () =>
  Effect.gen(function* () {
    let listCalls = 0;
    let actionCalls = 0;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.sync(() => {
              listCalls += 1;
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "listChangeRequests",
                    reason: "rate-limited",
                    detail: "GitHub API rate limit exceeded.",
                  }),
                ),
              ),
            ),
          runAction: () =>
            Effect.sync(() => {
              actionCalls += 1;
            }),
        }),
      ],
    });

    const first = yield* service.list({ state: "open", involvement: "all" });
    const paused = yield* service.list({ state: "open", involvement: "authored" });
    yield* service.runAction({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      action: "close",
    });

    assert.strictEqual(listCalls, 1);
    assert.strictEqual(actionCalls, 1);
    assert.lengthOf(first.errors, 1);
    assert.lengthOf(paused.errors, 1);
  }),
);

it.effect(
  "opening a pull request during a rate-limit pause still reads its detail and activity",
  () =>
    Effect.gen(function* () {
      let detailReads = 0;
      let activityReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: ({ number }) =>
              Effect.suspend(() => {
                detailReads += 1;
                return number === 1
                  ? Effect.fail(
                      new PullRequestProviderError({
                        provider: SourceControlProviderKind.make("github"),
                        operation: "getChangeRequest",
                        reason: "rate-limited",
                        detail: "GitHub API rate limit exceeded.",
                      }),
                    )
                  : Effect.succeed({ ...hostedChangeRequest("Body"), number });
              }),
            getChangeRequestActivity: () =>
              Effect.sync(() => {
                activityReads += 1;
                return {
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                };
              }),
          }),
        ],
      });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 2 };

      yield* Effect.result(service.detail({ ...reference, number: 1 }));
      const background = yield* Effect.result(service.detail(reference));
      const opened = yield* Effect.result(
        service
          .detail(reference)
          .pipe(Effect.provideService(SourceControlRateLimit.Interactive, true)),
      );
      const timeline = yield* Effect.result(
        service
          .activity(reference)
          .pipe(Effect.provideService(SourceControlRateLimit.Interactive, true)),
      );

      expect(background).toMatchObject({ _tag: "Failure" });
      expect({ opened, timeline }).toMatchObject({
        opened: { _tag: "Success", success: { number: 2 } },
        timeline: { _tag: "Success", success: { commentCount: 0 } },
      });
      assert.strictEqual(detailReads, 2);
      assert.strictEqual(activityReads, 1);
    }),
);

it.effect("refuses a repository that does not belong to the requested project", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });

    const error = yield* service
      .diff({ projectId: "p1" as ProjectId, repository: "attacker/repo", number: 1 })
      .pipe(Effect.flip);

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("routes explicit Forgejo HTTP authorities through SSH checkouts after refinement", () =>
  Effect.gen(function* () {
    for (const provider of ["forgejo", "unknown"] as const) {
      const seen: string[] = [];
      const viewers: Array<string | undefined> = [];
      const service = yield* makeService({
        projects: [
          project({
            id: "ssh",
            title: "ssh",
            workspaceRoot: "/ssh",
            repository: "team/repo",
            provider,
            host: "ssh.code.example",
            remoteUrl: "git@ssh.code.example:team/repo.git",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("forgejo"), {
            getViewer: (input) => {
              viewers.push(input.host);
              assert.strictEqual(input.host, "code.example:3000");
              return Effect.succeed("bilal");
            },
            listChangeRequests: (input) => {
              assert.strictEqual(input.host, "code.example:3000");
              return Effect.succeed({ items: [], truncated: false, continues: true });
            },
            getChangeRequest: (input) => {
              assert.strictEqual(input.host, "code.example:3000");
              return Effect.succeed({ ...hostedChangeRequest("Forgejo detail"), number: 42 });
            },
            getChangeRequestSummary: (input) =>
              Effect.sync(() => {
                seen.push(input.host);
                return changeRequest(42, "2026-07-02T00:00:00Z");
              }),
          }),
        ],
        resolveHandle: ({ context }) => {
          if (context?.requestedHost === undefined) {
            return Effect.succeed({ context: context!, provider: undefined as never });
          }
          assert.strictEqual(context.requestedHost, "code.example:3000");
          return Effect.succeed({
            context: {
              ...context,
              provider: {
                kind: SourceControlProviderKind.make("forgejo"),
                name: "Forgejo",
                baseUrl: "http://code.example:3000",
              },
            },
            provider: undefined as never,
          });
        },
      });
      yield* service.summary(
        {
          projectId: "ssh" as ProjectId,
          host: "code.example:3000",
          repository: "team/repo",
          number: 42,
        },
        { recoverTransientFailure: false },
      );
      assert.deepStrictEqual(seen, ["code.example:3000"]);
      const listed = yield* service.list({
        projectId: "ssh" as ProjectId,
        host: "code.example:3000",
        state: "open",
      });
      assert.strictEqual(listed.viewers["code.example:3000"], "bilal");
      const preview = yield* service.preview({
        projectId: "ssh" as ProjectId,
        host: "code.example:3000",
        repository: "team/repo",
        number: 42,
      });
      assert.strictEqual(preview.number, 42);
      const detail = yield* service.detail({
        projectId: "ssh" as ProjectId,
        host: "code.example:3000",
        repository: "team/repo",
        number: 42,
      });
      assert.strictEqual(detail.body, "Forgejo detail");
      assert.deepStrictEqual(viewers, ["code.example:3000"]);
    }
  }),
);

it.effect("names an SSH remote's web host from a later checkout when the first cannot", () =>
  Effect.gen(function* () {
    const hosts: Array<string> = [];
    const service = yield* makeService({
      projects: ["/first", "/second"].map((workspaceRoot, index) =>
        project({
          id: `p${index}`,
          title: `checkout ${index}`,
          workspaceRoot,
          repository: "team/repo",
          provider: SourceControlProviderKind.make("forgejo"),
          host: "ssh.code.example",
          remoteUrl: "git@ssh.code.example:team/repo.git",
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("forgejo"), {
          listChangeRequests: (input) => {
            hosts.push(input.host);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
        }),
      ],
      resolveHandle: ({ cwd, context }) =>
        Effect.succeed({
          context:
            cwd === "/first"
              ? context!
              : {
                  ...context!,
                  provider: {
                    kind: SourceControlProviderKind.make("forgejo"),
                    name: "Forgejo",
                    baseUrl: "http://code.example:3000",
                  },
                },
          provider: undefined as never,
        }),
    });

    yield* service.list({ state: "open" });

    assert.deepStrictEqual(hosts, ["code.example:3000"]);
  }),
);

it.effect("rejects a different Forgejo HTTP port for an HTTP checkout", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "http",
          title: "http",
          workspaceRoot: "/http",
          repository: "team/repo",
          provider: SourceControlProviderKind.make("forgejo"),
          host: "code.example",
          remoteUrl: "http://code.example:4000/team/repo.git",
        }),
      ],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("forgejo"))],
    });
    const failure = yield* service
      .summary(
        {
          projectId: "http" as ProjectId,
          host: "code.example:3000",
          repository: "team/repo",
          number: 42,
        },
        { recoverTransientFailure: false },
      )
      .pipe(Effect.flip);
    assert.strictEqual(failure._tag, "PullRequestUnavailableError");
  }),
);

it.effect("resolves a project's repository identity when its shell has none cached", () =>
  Effect.gen(function* () {
    const resolved = project({
      id: "web",
      title: "web",
      workspaceRoot: "/web",
      repository: "acme/web",
    });
    const service = yield* makeService({
      projects: [{ ...resolved, repositoryIdentity: null }],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () => Effect.succeed(changeRequest(7, "2026-07-02T00:00:00Z")),
        }),
      ],
      resolveRepositoryIdentity: () => Effect.succeed(resolved.repositoryIdentity ?? null),
    });

    const summary = yield* service.summary(
      { projectId: "web" as ProjectId, host: "github.com", repository: "acme/web", number: 7 },
      { recoverTransientFailure: false },
    );

    assert.strictEqual(summary.number, 7);
  }),
);

it.effect("routes a hosted reference to another repository through a project on that host", () =>
  Effect.gen(function* () {
    const seen: Array<{ cwd: string; repository: string; host: string }> = [];
    let projectReads = 0;
    const service = yield* makeService({
      onProjectRead: () => {
        projectReads += 1;
      },
      projects: [
        project({ id: "frontend", title: "web", workspaceRoot: "/web", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push({ cwd: input.cwd, repository: input.repository, host: input.host });
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });

    const summary = yield* service.summary(
      { projectId: "frontend" as ProjectId, host: "github.com", repository: "acme/api", number: 7 },
      { recoverTransientFailure: false },
    );

    assert.strictEqual(summary.number, 7);
    assert.deepStrictEqual(seen, [{ cwd: "/web", repository: "acme/api", host: "github.com" }]);

    // A sync sweep resolves the project once for all of its references, then reads fresh again.
    const readsPerReference = projectReads;
    const read = (number: number) =>
      service.summary(
        { projectId: "frontend" as ProjectId, host: "github.com", repository: "acme/api", number },
        { recoverTransientFailure: false },
      );
    assert.isAbove(readsPerReference, 2);
    yield* service.withSharedProjectReads(Effect.all([read(8), read(9), read(10)]));
    // One read of the project and one of the host's projects, for all three references.
    assert.strictEqual(projectReads, readsPerReference + 2);
    yield* read(11);
    assert.strictEqual(projectReads, readsPerReference * 2 + 2);
  }),
);

it.effect("an uncached summary reaches the host despite a cached read in another project", () =>
  Effect.gen(function* () {
    const caller = project({
      id: "caller",
      title: "caller",
      workspaceRoot: "/caller",
      repository: "acme/other",
    });
    const target = project({
      id: "gitlab",
      title: "gitlab",
      workspaceRoot: "/gitlab",
      repository: "team/project",
      provider: "gitlab",
    });
    let missing = false;
    let reads = 0;
    const service = yield* makeService({
      projects: [caller, target],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github")),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequestSummary: (input) =>
            Effect.suspend(() => {
              reads++;
              assert.strictEqual(input.cwd, target.workspaceRoot);
              assert.strictEqual(input.repository, "team/project");
              assert.strictEqual(input.host, "gitlab.com");
              return missing
                ? Effect.fail(
                    new PullRequestProviderError({
                      provider: SourceControlProviderKind.make("gitlab"),
                      operation: "summary",
                      reason: "missing-tool",
                      detail: "The hosting CLI is unavailable.",
                    }),
                  )
                : Effect.succeed(changeRequest(42, "2026-07-02T00:00:00Z"));
            }),
        }),
      ],
    });
    const reference = {
      projectId: caller.id,
      host: "gitlab.com",
      repository: "team/project",
      number: 42,
      allowStale: false,
    };
    yield* service.summary(reference, { recoverTransientFailure: false });
    missing = true;
    yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual(reads, 1);

    const error = yield* service
      .summary(reference, { recoverTransientFailure: false, bypassCache: true })
      .pipe(Effect.flip);
    expect(error).toMatchObject({
      _tag: "PullRequestUnavailableError",
      reason: "cli-missing",
      provider: "gitlab",
    });
    assert.strictEqual(reads, 2);
  }),
);

it.effect("routes Azure reads and writes through the requested organization's checkout", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const service = yield* makeService({
      projects: ["org-a", "org-b"].map((organization) =>
        project({
          id: organization,
          title: organization,
          workspaceRoot: `/${organization}`,
          repository: `${organization}/project/_git/web`,
          provider: SourceControlProviderKind.make("azure-devops"),
          host: "dev.azure.com",
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push(`read ${input.cwd} ${input.repository}`);
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
          runAction: (input) =>
            Effect.sync(() => {
              seen.push(`write ${input.cwd} ${input.repository}`);
            }),
        }),
      ],
    });
    const reference = {
      projectId: "org-a" as ProjectId,
      host: "dev.azure.com",
      repository: "org-b/project/_git/web",
      number: 7,
    };
    yield* service.summary(reference, { recoverTransientFailure: false });
    yield* service.runAction({ ...reference, action: "merge" });
    assert.deepStrictEqual(seen, ["read /org-b web", "write /org-b web", "read /org-b web"]);
  }),
);

it.effect.each([
  {
    host: "ssh.dev.azure.com",
    repository: "v3/org-b/project/web",
    remoteUrl: "git@ssh.dev.azure.com:v3/org-b/project/web",
  },
  {
    host: "vs-ssh.visualstudio.com",
    repository: "v3/org-b/project/web",
    remoteUrl: "git@vs-ssh.visualstudio.com:v3/org-b/project/web",
  },
  {
    host: "org-b.visualstudio.com",
    repository: "DefaultCollection/project/_git/web",
    remoteUrl: "https://org-b.visualstudio.com/DefaultCollection/project/_git/web",
  },
])("routes Azure URL reads and writes through a $host checkout", (checkout) =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const target = project({
      id: "target",
      title: "target",
      workspaceRoot: "/target",
      provider: SourceControlProviderKind.make("azure-devops"),
      ...checkout,
    });
    const service = yield* makeService({
      projects: [
        ...["org-a/project/_git/web", "org-b/other-project/_git/web"].map((repository) =>
          project({
            id: repository,
            title: repository,
            workspaceRoot: `/${repository}`,
            provider: SourceControlProviderKind.make("azure-devops"),
            host: "dev.azure.com",
            repository,
          }),
        ),
        target,
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push(`read ${input.cwd} ${input.repository}`);
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
          runAction: (input) =>
            Effect.sync(() => {
              seen.push(`write ${input.cwd} ${input.repository}`);
            }),
        }),
      ],
    });
    const reference = {
      projectId: "org-a/project/_git/web" as ProjectId,
      host: "dev.azure.com",
      repository: "org-b/project/_git/web",
      number: 7,
    };
    yield* service.summary(reference, { recoverTransientFailure: false });
    yield* service.runAction({ ...reference, action: "merge" });
    assert.deepStrictEqual(seen, ["read /target web", "write /target web", "read /target web"]);
  }),
);

it.effect.each([
  { case: "another organization", repository: "org-b/project/_git/web" },
  { case: "a sibling repository", repository: "org-a/project/_git/web-e2e" },
])("refuses Azure reads and writes in $case without its checkout", ({ repository }) =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "org-a",
          title: "org-a",
          workspaceRoot: "/org-a",
          repository: "org-a/project/_git/web",
          provider: SourceControlProviderKind.make("azure-devops"),
          host: "dev.azure.com",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          getChangeRequestSummary: () => Effect.die("must not read the wrong organization"),
          runAction: () => Effect.die("must not modify the wrong organization"),
        }),
      ],
    });
    const reference = {
      projectId: "org-a" as ProjectId,
      host: "dev.azure.com",
      repository,
      number: 7,
    };
    const readError = yield* Effect.flip(
      service.summary(reference, { recoverTransientFailure: false }),
    );
    const writeError = yield* Effect.flip(service.runAction({ ...reference, action: "close" }));
    for (const error of [readError, writeError]) {
      expect(error).toMatchObject({
        _tag: "PullRequestUnavailableError",
        reason: "repository-without-project",
        message: `${repository} is not a project in T3 Code. Add it as a project to read its change requests.`,
      });
    }
  }),
);

// regression: #37633 any checkout on the host routes the read, so name the host, not the repository
it.effect("names the host when no project has a checkout on it for a host-routed read", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "wrapper", title: "Wrapper", workspaceRoot: "/work" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequestSummary: () => Effect.die("no checkout to read through"),
        }),
      ],
    });
    const error = yield* Effect.flip(
      service.summary(
        {
          projectId: "wrapper" as ProjectId,
          host: "gitlab.com",
          repository: "acme/web",
          number: 7,
        },
        { recoverTransientFailure: false },
      ),
    );
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    expect(error.message).not.toContain("acme/web is not a project");
    expect(error.message).toContain("gitlab.com");
  }),
);

it.effect("prefers a matching checkout over a non-repository project's directory", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "inbox", title: "Inbox", workspaceRoot: "/home/alex" }),
        project({ id: "repo", title: "API", workspaceRoot: "/api", repository: "acme/api" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push(input.cwd);
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });
    yield* service.summary(
      {
        projectId: "inbox" as ProjectId,
        host: "github.com",
        repository: "acme/api",
        number: 7,
      },
      { recoverTransientFailure: false },
    );
    assert.deepStrictEqual(seen, ["/api"]);
  }),
);

it.effect("requires an explicit host for a non-repository project's linked PR", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "inbox", title: "Inbox", workspaceRoot: "/home/alex" })],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });
    const error = yield* service
      .summary(
        {
          projectId: "inbox" as ProjectId,
          repository: "acme/api",
          number: 7,
        },
        { recoverTransientFailure: false },
      )
      .pipe(Effect.flip);
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
  }),
);

it.effect("refuses a review request this viewer may not make, and says what access it takes", () =>
  Effect.gen(function* () {
    let sent = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["ready", "draft", "close", "reopen"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
            }),
          setReviewerRequest: () => {
            sent = true;
            return Effect.void;
          },
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.requestReviewers({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        reviewers: [{ id: "octocat", kind: "user" }],
        requested: true,
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "You need write access on this repository to ask for a review.");
    assert.isFalse(sent);
  }),
);

it.effect.each(["list", "listStats"] as const)(
  "retries a replacement %s read that joins a canceled lookup",
  (operation) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const stopping = yield* Deferred.make<void>();
      const finishShutdown = yield* Deferred.make<void>();
      let hostCalls = 0;
      const lookup = Effect.gen(function* () {
        if (++hostCalls !== 1) return;
        yield* Deferred.succeed(started, undefined);
        return yield* Effect.never.pipe(
          Effect.onInterrupt(() =>
            Deferred.succeed(stopping, undefined).pipe(
              Effect.andThen(Deferred.await(finishShutdown)),
            ),
          ),
        );
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: () =>
              lookup.pipe(
                Effect.as({
                  items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                  truncated: false,
                  continues: false,
                }),
              ),
            listChangeRequestStats: () =>
              lookup.pipe(
                Effect.as([{ repository: "acme/web", number: 1, additions: 3, deletions: 1 }]),
              ),
          }),
        ],
      });
      const read =
        operation === "list"
          ? service
              .list({ state: "open" })
              .pipe(Effect.map((result) => result.entries.map((entry) => entry.number)))
          : service
              .listStats({
                refs: [{ projectId: "p1" as ProjectId, repository: "acme/web", number: 1 }],
              })
              .pipe(Effect.map((result) => result.stats.map((stat) => stat.number)));
      const original = yield* Effect.forkScoped(read);
      yield* Deferred.await(started);
      const cancellation = yield* Effect.forkScoped(Fiber.interrupt(original));
      yield* Deferred.await(stopping);
      const replacement = yield* Effect.forkScoped(read, { startImmediately: true });
      yield* Deferred.succeed(finishShutdown, undefined);
      yield* Fiber.join(cancellation);
      const canceled = yield* Fiber.await(original);
      assert.isTrue(Exit.isFailure(canceled));
      if (Exit.isFailure(canceled)) assert.isTrue(Cause.hasInterruptsOnly(canceled.cause));
      assert.deepStrictEqual(yield* Fiber.join(replacement), [1]);
      assert.strictEqual(hostCalls, 2);
    }),
);

it.effect("shares one cold viewer lookup across distinct concurrent lists", () =>
  Effect.gen(function* () {
    let viewerCalls = 0;
    let listCalls = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.sync(() => {
              viewerCalls += 1;
            }).pipe(Effect.andThen(Effect.yieldNow), Effect.as("bilal")),
          listChangeRequests: () =>
            Effect.sync(() => {
              listCalls += 1;
              return { items: [], truncated: false, continues: true };
            }),
        }),
      ],
    });

    yield* Effect.forEach(
      ["all", "authored", "reviewing"],
      (involvement) =>
        service.list({
          state: "open",
          involvement: involvement as "all" | "authored" | "reviewing",
        }),
      { concurrency: "unbounded" },
    );

    assert.strictEqual(viewerCalls, 1);
    assert.strictEqual(listCalls, 3);
  }),
);

it.effect("a listing narrowed to some projects is its own cache entry", () =>
  Effect.gen(function* () {
    const asked: ReadonlyArray<string>[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestsAcross: (input) => {
            asked.push(input.repositories);
            return Effect.succeed({
              items: input.repositories.map((repository, index) =>
                batchedChangeRequest(index + 1, repository, "2026-07-02T00:00:00Z"),
              ),
              truncated: false,
            });
          },
        }),
      ],
    });

    yield* service.list({ state: "open" });
    const narrowed = yield* service.list({ state: "open", projectIds: ["p2" as ProjectId] });

    assert.deepStrictEqual(asked, [["acme/web", "acme/docs"], ["acme/docs"]]);
    assert.deepStrictEqual(
      narrowed.entries.map((entry) => entry.repository),
      ["acme/docs"],
    );

    yield* service.list({ state: "open", projectIds: ["p2" as ProjectId] });
    assert.strictEqual(asked.length, 2);
  }),
);

it.effect(
  "keeps listing freshness tied to read start when filtered reads finish out of order",
  () =>
    Effect.gen(function* () {
      const olderStarted = yield* Deferred.make<void>();
      const releaseOlder = yield* Deferred.make<void>();
      let reads = 0;
      const updatedAt = "2026-07-02T00:00:00Z";
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequests: ({ filters }) =>
              Effect.gen(function* () {
                reads += 1;
                const older = filters?.checks === "failing";
                if (older) {
                  yield* Deferred.succeed(olderStarted, undefined);
                  yield* Deferred.await(releaseOlder);
                }
                return {
                  items: [
                    {
                      ...changeRequest(1, updatedAt),
                      checksState: older ? ("failing" as const) : ("passing" as const),
                      mergeability: older ? ("mergeable" as const) : ("conflicting" as const),
                    },
                  ],
                  truncated: false,
                  continues: false,
                };
              }),
          }),
        ],
      });
      const olderInput = { state: "open" as const, filters: { checks: "failing" as const } };
      const newerInput = { state: "open" as const, filters: { checks: "passing" as const } };

      const olderRead = yield* service.list(olderInput).pipe(Effect.forkChild());
      yield* Deferred.await(olderStarted);
      yield* TestClock.adjust("1 second");
      const newer = yield* service.list(newerInput);
      yield* Deferred.succeed(releaseOlder, undefined);
      const older = yield* Fiber.join(olderRead);

      assert.strictEqual(older.entries[0]?.checksState, "failing");
      assert.strictEqual(older.entries[0]?.mergeability, "mergeable");
      assert.strictEqual(newer.entries[0]?.checksState, "passing");
      assert.strictEqual(newer.entries[0]?.mergeability, "conflicting");
      assert.strictEqual(typeof older.entries[0]?.observedAt, "number");
      assert.strictEqual(typeof newer.entries[0]?.observedAt, "number");
      assert.isBelow(older.entries[0]!.observedAt!, newer.entries[0]!.observedAt!);

      const cachedOlder = yield* service.list(olderInput);
      assert.strictEqual(cachedOlder.entries[0]?.observedAt, older.entries[0]?.observedAt);
      assert.strictEqual(reads, 2);
    }),
);

it.effect("does not revive old summaries when project epochs are evicted", () =>
  Effect.gen(function* () {
    let title = "old";
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("body"), title }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    assert.strictEqual((yield* service.summary(ref))?.title, "old");
    title = "new";
    yield* service.refreshAfterTurn(ref.projectId);
    assert.strictEqual((yield* service.summary(ref))?.title, "new");
    for (let index = 0; index < 2048; index++)
      yield* service.refreshAfterTurn(`project-${index}` as ProjectId);
    assert.strictEqual((yield* service.summary(ref))?.title, "new");
  }),
);

it.effect("a finished turn leaves another project's cached listing in place", () =>
  Effect.gen(function* () {
    const reads: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "api", workspaceRoot: "/b", repository: "acme/api" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            reads.push(repository);
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });
    const webListing = { state: "open" as const, projectId: "p1" as ProjectId };
    const everyListing = { state: "open" as const };

    yield* service.list(webListing);
    yield* service.list(everyListing);
    reads.length = 0;
    yield* service.refreshAfterTurn("p2" as ProjectId);
    yield* service.list(webListing);
    yield* service.list(everyListing);
    assert.deepStrictEqual(reads, []);

    yield* service.refreshAfterTurn("p2" as ProjectId, { pushed: true });
    yield* service.list(everyListing);
    assert.deepStrictEqual(reads.toSorted(), ["acme/api", "acme/web"]);
  }),
);

it.effect("a refresh or a finished turn drops the provider's own change request reads", () =>
  Effect.gen(function* () {
    const forgotten: Array<{ readonly repository: string; readonly number?: number } | undefined> =
      [];
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: "gitlab",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          forgetChangeRequestReads: (scope) => Effect.sync(() => void forgotten.push(scope)),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    yield* service.invalidate({ reference });
    yield* service.refreshAfterTurn(reference.projectId);
    yield* service.invalidate({});

    assert.deepStrictEqual(forgotten, [
      { repository: "acme/web", number: 1 },
      undefined,
      undefined,
    ]);
  }),
);

it.effect("a read during a refresh cannot keep the provider's old change request", () =>
  Effect.gen(function* () {
    let hostTitle = "old";
    let held: string | undefined;
    let gate:
      | { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
      | undefined;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: "gitlab",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequest: () =>
            Effect.sync(() => {
              held ??= hostTitle;
              return { ...hostedChangeRequest("body"), title: held };
            }),
          forgetChangeRequestReads: () =>
            Effect.gen(function* () {
              if (gate !== undefined) {
                yield* Deferred.succeed(gate.entered, undefined);
                yield* Deferred.await(gate.release);
              }
              held = undefined;
            }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const refreshWithReadInBetween = (refresh: Effect.Effect<void>) =>
      Effect.gen(function* () {
        gate = { entered: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
        const running = yield* refresh.pipe(Effect.forkChild());
        yield* Deferred.await(gate.entered);
        yield* service.detail(reference);
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(running);
        gate = undefined;
      });

    assert.strictEqual((yield* service.detail(reference)).title, "old");
    hostTitle = "after turn";
    yield* refreshWithReadInBetween(service.refreshAfterTurn(reference.projectId));
    assert.strictEqual((yield* service.detail(reference)).title, "after turn");

    hostTitle = "after refresh";
    yield* refreshWithReadInBetween(service.invalidate({ reference }));
    assert.strictEqual((yield* service.detail(reference)).title, "after refresh");
  }),
);

it.effect("close and reopen notify subscribed readers after invalidating their cached state", () =>
  Effect.gen(function* () {
    let hostCalls = 0;
    let state: "open" | "closed" = "open";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.succeed({ ...changeRequest(1, "2026-09-16T00:00:00.000Z"), state }),
          runAction: (input) =>
            Effect.sync(() => {
              state = input.action === "close" ? "closed" : "open";
            }),
          listChangeRequests: () => {
            hostCalls += 1;
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });

    yield* service.refreshAfterTurn(reference.projectId);
    yield* service.list({ state: "open" });
    assert.strictEqual((yield* service.summary(reference)).state, "open");
    for (const action of ["close", "reopen"] as const) {
      const refreshed = yield* service.subscribeRefreshes.pipe(
        Stream.drop(1),
        Stream.take(1),
        Stream.mapEffect(() =>
          Effect.gen(function* () {
            yield* service.list({ state: "open" });
            return yield* service.summary(reference);
          }),
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* service.runAction({ ...reference, action });
      assert.strictEqual(
        Option.getOrThrow(yield* Fiber.join(refreshed)).state,
        action === "close" ? "closed" : "open",
      );
    }
    assert.strictEqual(hostCalls, 3);
  }),
);

it.effect("a refused merge notifies readers so they re-read the conflicting state", () =>
  Effect.gen(function* () {
    let mergeable = true;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.succeed({
              ...changeRequest(1, "2026-09-16T00:00:00.000Z"),
              mergeability: mergeable ? "mergeable" : "conflicting",
            }),
          runAction: () =>
            Effect.suspend(() => {
              mergeable = false;
              return Effect.fail(
                new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "runAction",
                  reason: "failed",
                  detail: "Pull Request has merge conflicts",
                }),
              );
            }),
        }),
      ],
    });

    assert.strictEqual((yield* service.summary(reference)).mergeability, "mergeable");
    const refreshed = yield* service.subscribeRefreshes.pipe(
      Stream.take(1),
      Stream.mapEffect(() => service.summary(reference)),
      Stream.runHead,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Effect.flip(service.runAction({ ...reference, action: "merge" }));
    assert.strictEqual(Option.getOrThrow(yield* Fiber.join(refreshed)).mergeability, "conflicting");
  }),
);

it.effect("reads a host's repositories in one search, and files the rows back under each", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const separately: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
        project({
          id: "p3",
          title: "on gitlab",
          workspaceRoot: "/c",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            separately.push(repository);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
          listChangeRequestsAcross: (input) => {
            asked.push(input.repositories);
            return Effect.succeed({
              items: [
                batchedChangeRequest(1, "acme/web", "2026-07-03T00:00:00Z"),
                batchedChangeRequest(2, "pingdotgg/t3code", "2026-07-02T00:00:00Z"),
              ],
              truncated: false,
            });
          },
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: ({ repository }) => {
            separately.push(repository);
            return Effect.succeed({
              items: [changeRequest(3, "2026-07-01T00:00:00Z")],
              truncated: false,
              continues: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(asked, [["pingdotgg/t3code", "acme/web"]]);
    assert.deepStrictEqual(separately, ["group/project"]);
    assert.deepStrictEqual(
      result.entries.map((entry) => [entry.projectId, entry.number]),
      [
        ["p2", 1],
        ["p1", 2],
        ["p3", 3],
      ],
    );
  }),
);

it.effect("carries every repository of a slice on from the oldest row in it", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
        project({ id: "p3", title: "docs", workspaceRoot: "/c", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestsAcross: () =>
            Effect.succeed({
              items: [
                batchedChangeRequest(1, "acme/web", "2026-07-03T00:00:00Z"),
                batchedChangeRequest(2, "pingdotgg/t3code", "2026-07-02T00:00:00Z"),
                batchedChangeRequest(3, "acme/web", "2026-07-02T00:00:00Z"),
              ],
              truncated: true,
              unresolved: ["acme/docs"],
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.isTrue(result.truncated);
    assert.deepStrictEqual(result.nextCursors, {
      "github.com pingdotgg/t3code": "2026-07-02T00:00:00Z|1|2",
      "github.com acme/web": "2026-07-02T00:00:00Z|2|3",
    });
  }),
);

it.effect("carries a slice on without sending the rows it already sent", () =>
  Effect.gen(function* () {
    const cursors: Array<unknown> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestsAcross: (input) => {
            cursors.push(input.cursor);
            return Effect.succeed({
              items: [
                batchedChangeRequest(3, "acme/web", "2026-07-02T00:00:00Z"),
                batchedChangeRequest(4, "acme/web", "2026-07-02T00:00:00Z"),
              ],
              truncated: true,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: { "github.com acme/web": "2026-07-02T00:00:00Z|1|3" },
    });

    assert.deepStrictEqual(cursors, [
      {
        updatedBefore: "2026-07-02T00:00:00Z",
        delivered: 1,
        seenAt: [{ repository: "acme/web", number: 3 }],
      },
    ]);
    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [4],
    );
    assert.deepStrictEqual(result.nextCursors, {
      "github.com acme/web": "2026-07-02T00:00:00Z|2|3,4",
    });
  }),
);

it.effect("reads a workspace larger than one search in chunks, and merges them", () =>
  Effect.gen(function* () {
    const asked: Array<number> = [];
    const service = yield* makeService({
      projects: Array.from({ length: 101 }, (_, index) =>
        project({
          id: `p${index}`,
          title: `repo ${index}`,
          workspaceRoot: `/w${index}`,
          repository: `acme/repo${index}`,
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestsAcross: (input) => {
            asked.push(input.repositories.length);
            return Effect.succeed({
              items: input.repositories.map((repository, index) =>
                batchedChangeRequest(index + 1, repository, "2026-07-02T00:00:00Z"),
              ),
              truncated: false,
            });
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(asked, [100, 1]);
    assert.strictEqual(result.entries.length, 101);
  }),
);

it.effect("asks on its own for a repository a search could not vouch for", () =>
  Effect.gen(function* () {
    const separately: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            separately.push(repository);
            return repository === "acme/docs"
              ? Effect.fail(requestFailed)
              : Effect.succeed({ items: [], truncated: false, continues: true });
          },
          listChangeRequestsAcross: () =>
            Effect.succeed({
              items: [batchedChangeRequest(1, "acme/web", "2026-07-03T00:00:00Z")],
              truncated: false,
              unresolved: ["acme/docs"],
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(separately, ["acme/docs"]);
    assert.deepStrictEqual(result.errors, [
      {
        projectId: "p2" as ProjectId,
        projectTitle: "docs",
        message: "acme/docs could not be read.",
      },
    ]);
    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [1],
    );
  }),
);

it.effect("believes a search's silence about a repository it vouches for", () =>
  Effect.gen(function* () {
    const separately: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            separately.push(repository);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
          listChangeRequestsAcross: () =>
            Effect.succeed({
              items: [batchedChangeRequest(1, "acme/web", "2026-07-03T00:00:00Z")],
              truncated: false,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(separately, []);
    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [1],
    );
  }),
);

it.effect("fills in the line counts for the rows it is given", () =>
  Effect.gen(function* () {
    const asked: Array<unknown> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/b",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestStats: (input) => {
            asked.push(input.changeRequests);
            return Effect.succeed([
              { repository: "acme/web", number: 1, additions: 12, deletions: 3 },
            ]);
          },
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab")),
      ],
    });

    const result = yield* service.listStats({
      refs: [
        { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 },
        { projectId: "p1" as ProjectId, repository: "acme/web", number: 2 },
        { projectId: "p2" as ProjectId, repository: "group/project", number: 3 },
        { projectId: "p1" as ProjectId, repository: "evil/repo", number: 4 },
      ],
    });

    assert.deepStrictEqual(asked, [
      [
        { repository: "acme/web", number: 1 },
        { repository: "acme/web", number: 2 },
      ],
    ]);
    assert.deepStrictEqual(result.stats, [
      {
        projectId: "p1" as ProjectId,
        host: "github.com",
        repository: "acme/web",
        number: 1,
        additions: 12,
        deletions: 3,
      },
    ]);
  }),
);

it.effect("reads the fresh diff when detail or summary discovers a changed revision", () =>
  Effect.gen(function* () {
    const summaryStarted = yield* Deferred.make<void>();
    const releaseSummary = yield* Deferred.make<void>();
    let revision = "2026-07-02T00:00:00Z";
    let patch = "old patch";
    let diffCalls = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sync(() => ({ ...hostedChangeRequest("body"), updatedAt: revision })),
          getChangeRequestSummary: () =>
            Effect.gen(function* () {
              const result = changeRequest(1, revision);
              yield* Deferred.succeed(summaryStarted, undefined);
              yield* Deferred.await(releaseSummary);
              return result;
            }),
          getDiff: () =>
            Effect.sync(() => {
              diffCalls += 1;
              return { patch, truncated: false, nextCursor: null };
            }),
        }),
      ],
    });

    const coldSummary = yield* service.summary(reference).pipe(Effect.forkChild());
    yield* Deferred.await(summaryStarted);
    yield* service.detail(reference);
    assert.strictEqual((yield* service.diff(reference)).patch, "old patch");
    revision = "2026-07-02T00:01:00Z";
    patch = "new patch";
    yield* TestClock.adjust("61 seconds");
    yield* service.detail(reference);
    yield* Effect.yieldNow;
    assert.strictEqual((yield* service.detail(reference)).updatedAt, revision);
    yield* Deferred.succeed(releaseSummary, undefined);
    yield* Fiber.join(coldSummary);
    yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual((yield* service.diff(reference)).patch, "new patch");
    assert.strictEqual(diffCalls, 2);

    revision = "2026-07-02T00:02:00Z";
    patch = "summary-discovered patch";
    yield* TestClock.adjust("61 seconds");
    yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual((yield* service.diff(reference)).patch, patch);
    assert.strictEqual(diffCalls, 3);
  }),
);

it.effect("keeps a withheld file's read out of the page's cached diff", () =>
  Effect.gen(function* () {
    const provider = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
      getDiff: (input) =>
        Effect.succeed({
          patch: input.path === undefined ? "page" : `file ${input.path}`,
          truncated: input.path === undefined,
          nextCursor: null,
        }),
    });
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [provider],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 10 };
    assert.strictEqual((yield* service.diff(ref)).patch, "page");
    assert.strictEqual(
      (yield* service.diff({ ...ref, path: "sdk.patch" })).patch,
      "file sdk.patch",
    );
    assert.strictEqual((yield* service.diff(ref)).patch, "page");

    // A host that would answer with its whole diff must not be cached as one file's.
    const wholeDiffOnly = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        { ...provider, capabilities: { ...provider.capabilities, withheldFileDiff: false } },
      ],
    });
    const error = yield* Effect.flip(wholeDiffOnly.diff({ ...ref, path: "sdk.patch" }));
    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("keeps routed reads separate when the GitHub account changes", () =>
  Effect.gen(function* () {
    for (const operation of ["summary", "detail", "checks", "diff", "filesViewed"] as const) {
      let failing = false;
      let calls = 0;
      const read = () =>
        Effect.suspend(() => {
          calls += 1;
          return failing
            ? Effect.fail(requestFailed)
            : Effect.succeed(hostedChangeRequest("account A content"));
        });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            capabilities: {
              ...fakePullRequestProvider(SourceControlProviderKind.make("github")).capabilities,
              viewedFiles: "host",
            },
            getFilesViewed: () =>
              read().pipe(
                Effect.as({
                  files: [{ path: "private.ts", state: "viewed" as const }],
                  truncated: false,
                }),
              ),
            withVerifiedCredential: (_, use) =>
              Effect.suspend(() => {
                const accountId = failing ? "202" : "101";
                return use({ accountId, viewer: accountId, credentialFingerprint: accountId });
              }),
            getChangeRequestSummary: read,
            getChangeRequestChecks: read,
            getChangeRequest: read,
            getDiff: () =>
              read().pipe(
                Effect.as({ patch: "private patch", truncated: false, nextCursor: null }),
              ),
          }),
        ],
      });
      const readOperation = (input: Parameters<typeof service.diff>[0]) =>
        // @effect-diagnostics-next-line unnecessaryEffectGen:off - the generator unifies the per-operation union of Effect types, which Effect.asVoid cannot infer through.
        Effect.gen(function* () {
          yield* service[operation](input);
        });
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      yield* readOperation({ ...reference, expectedAccountId: "101" });
      failing = true;

      for (const allowStale of [false, true]) {
        const error = yield* Effect.flip(
          readOperation({ ...reference, expectedAccountId: "202", allowStale }),
        );
        assert.strictEqual(error._tag, "PullRequestOperationError");
      }
      assert.strictEqual(calls, 3);
    }
  }),
);

it.effect("isolates routed caches for two credentials belonging to the same account", () =>
  Effect.gen(function* () {
    for (const operation of [
      "summary",
      "detail",
      "checks",
      "diff",
      "preview",
      "filesViewed",
    ] as const) {
      let credential = "broad";
      let calls = 0;
      const read = () =>
        Effect.suspend(() => {
          calls += 1;
          return credential === "broad"
            ? Effect.succeed(hostedChangeRequest("private content"))
            : Effect.fail(requestFailed);
        });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            capabilities: {
              ...fakePullRequestProvider(SourceControlProviderKind.make("github")).capabilities,
              viewedFiles: "host",
            },
            getFilesViewed: () =>
              read().pipe(
                Effect.as({
                  files: [{ path: "private.ts", state: "viewed" as const }],
                  truncated: false,
                }),
              ),
            withVerifiedCredential: (_, use) =>
              Effect.suspend(() =>
                use({
                  accountId: "101",
                  viewer: "octocat",
                  credentialFingerprint: credential,
                }),
              ),
            getChangeRequest: read,
            getChangeRequestChecks: read,
            getChangeRequestSummary: read,
            getDiff: () =>
              read().pipe(
                Effect.as({ patch: "private patch", truncated: false, nextCursor: null }),
              ),
            getChangeRequestPreview: read,
          }),
        ],
      });
      const readOperation = (input: Parameters<typeof service.diff>[0]) =>
        // @effect-diagnostics-next-line unnecessaryEffectGen:off - the generator unifies the per-operation union of Effect types, which Effect.asVoid cannot infer through.
        Effect.gen(function* () {
          yield* service[operation](input);
        });
      const reference = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        host: "github.com",
        expectedAccountId: "101",
      };
      if (operation === "checks") {
        yield* service.withRoutingCredential(reference, service.detail(reference));
      }
      yield* service.withRoutingCredential(reference, readOperation(reference));
      credential = "restricted";
      for (const allowStale of [false, true]) {
        const error = yield* Effect.flip(
          service.withRoutingCredential(reference, readOperation({ ...reference, allowStale })),
        );
        assert.strictEqual(error._tag, "PullRequestOperationError");
      }
      assert.strictEqual(calls, 3);
    }
  }),
);

it.effect("rejects mismatched routing credentials before use and preserves action errors", () =>
  Effect.gen(function* () {
    let operations = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getRoutingIdentity: () => Effect.succeed({ accountId: "101", viewer: "octocat" }),
          withVerifiedCredential: (_, use) =>
            use({
              accountId: "101",
              viewer: "octocat",
              credentialFingerprint: "credential-a",
            }),
        }),
      ],
    });
    const reference = {
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      host: "github.com",
      expectedAccountId: "202",
    };
    const actionError = new PullRequestOperationError({
      operation: "runAction",
      detail: "ambiguous",
    });
    const operation = Effect.sync(() => {
      operations += 1;
    }).pipe(Effect.andThen(Effect.fail(actionError)));
    const rejected = yield* Effect.flip(service.withRoutingCredential(reference, operation));
    assert.strictEqual(rejected._tag, "PullRequestOperationError");
    if (rejected._tag === "PullRequestOperationError")
      assert.strictEqual(rejected.operation, "routeIdentity");
    assert.strictEqual(operations, 0);
    assert.strictEqual(
      yield* Effect.flip(
        service.withRoutingCredential({ ...reference, expectedAccountId: "101" }, operation),
      ),
      actionError,
    );
    assert.strictEqual(operations, 1);
    assert.deepStrictEqual(yield* service.routingIdentity({ host: "github.com" }), {
      accountId: "101",
      viewer: "octocat",
      host: "github.com",
      provider: "github",
    });
  }),
);

it.effect(
  "opening detail preserves enriched linked summaries and updates draft and diff fields",
  () =>
    Effect.gen(function* () {
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestSummary: () =>
              Effect.succeed({
                ...changeRequest(1, "2026-07-02T00:00:00Z"),
                isDraft: true,
                rebaseRequired: false,
                reviewDecision: "approved",
                checksState: "passing",
              }),
            getChangeRequest: () =>
              Effect.succeed({
                ...hostedChangeRequest("body", 14),
                deletions: 3,
                changedFiles: 5,
                mergeability: "conflicting",
                rebaseRequired: true,
              }),
          }),
        ],
      });
      yield* service.summary(reference);
      const detail = yield* service.detail(reference);
      const summary = yield* service.summary(reference);
      assert.strictEqual(detail.rebaseRequired, true);
      assert.strictEqual(summary.rebaseRequired, true);
      assert.strictEqual(summary.isDraft, false);
      assert.deepStrictEqual(summary.author, detail.author);
      assert.strictEqual(summary.additions, 14);
      assert.strictEqual(summary.deletions, 3);
      assert.strictEqual(summary.changedFiles, 5);
      assert.strictEqual(summary.mergeability, "conflicting");
      assert.strictEqual(summary.reviewDecision, "approved");
      assert.strictEqual(summary.checksState, "passing");
    }),
);

it.effect("preserves merge queue removal details from the provider", () =>
  Effect.gen(function* () {
    const removal = { id: "RMQE_1", removedAt: "2026-07-02T00:00:00Z", reason: "CI failed" };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.succeed({ ...hostedChangeRequest("body"), mergeQueueRemoval: removal }),
        }),
      ],
    });
    const detail = yield* service.detail({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
    });
    assert.deepStrictEqual(detail.mergeQueueRemoval, removal);
  }),
);

it.effect("notifies linked threads when detail changes draft status in either direction", () =>
  Effect.gen(function* () {
    let isDraft = true;
    let updatedAt = "2026-07-02T00:00:00Z";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.sync(() => ({ ...hostedChangeRequest("body"), isDraft, updatedAt })),
        }),
      ],
    });
    const changes = yield* service.subscribeStateChanges;
    const read = () => service.detail({ ...reference, allowStale: false });
    yield* read();
    yield* read();
    isDraft = false;
    yield* service.invalidate({ reference });
    yield* read();
    yield* read();
    isDraft = true;
    yield* service.invalidate({ reference });
    yield* read();

    isDraft = false;
    updatedAt = "2026-07-01T00:00:00Z";
    yield* service.invalidate({ reference });
    yield* read();

    // A different PR ends collection after all the synchronous notifications above.
    yield* service.reportState({ reference: { ...reference, number: 2 }, state: "open" });
    const events = yield* Stream.runCollect(
      changes.pipe(Stream.takeUntil((event) => event.number === 2, { excludeLast: true })),
    );
    assert.deepStrictEqual(events, [
      { host: "github.com", repository: "acme/web", number: 1 },
      { host: "github.com", repository: "acme/web", number: 1 },
      { host: "github.com", repository: "acme/web", number: 1 },
    ]);
  }),
);

it.effect("deduplicates routed PR reports without dropping draft changes", () =>
  Effect.gen(function* () {
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });
    const changes = yield* service.subscribeStateChanges;
    for (const isDraft of [true, true, false, false, true]) {
      yield* service.reportState({ reference, state: "open", isDraft });
    }
    yield* service.reportState({ reference, state: "open" });
    yield* service.reportState({ reference, state: "open" });
    yield* service.reportState({ reference: { ...reference, number: 2 }, state: "open" });
    const events = yield* Stream.runCollect(
      changes.pipe(Stream.takeUntil((event) => event.number === 2, { excludeLast: true })),
    );
    assert.deepStrictEqual(
      events.map((event) => event.number),
      [1, 1, 1, 1],
    );
  }),
);

it.effect.each(["github", "azure-devops"])(
  "reuses fresh %s detail checks without extending their refresh interval on detail cache hits",
  (provider) =>
    Effect.gen(function* () {
      let reads = 0;
      const repository = provider === "azure-devops" ? "web" : "acme/web";
      const reference = { projectId: "p1" as ProjectId, repository, number: 1 };
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "web",
            workspaceRoot: "/a",
            repository,
            provider,
            ...(provider === "azure-devops" ? { host: "dev.azure.com" } : {}),
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make(provider), {
            getChangeRequest: () =>
              Effect.succeed({
                ...hostedChangeRequest("Description"),
                checks: [
                  {
                    name: "build",
                    status: provider === "github" ? "action-required" : "success",
                    description: null,
                    url: null,
                  },
                ],
                ...(provider === "github" ? { workflowApprovalsRequired: 1 } : {}),
              }),
            getChangeRequestChecks: () =>
              Effect.sync(() => {
                reads += 1;
                return { state: "closed" as const, checks: [] };
              }),
          }),
        ],
      });
      yield* TestClock.setTime(1_000);
      const detail = yield* service.detail(reference);
      expect(yield* service.checks(reference)).toEqual({
        state: detail.state,
        checks: detail.checks,
        observedAt: detail.observedAt,
        ...(provider === "github" ? { workflowApprovalsRequired: 1 } : {}),
      });
      expect(reads).toBe(0);
      yield* TestClock.adjust("16 seconds");
      yield* service.detail(reference);
      expect(yield* service.checks(reference)).toMatchObject({
        state: "closed",
        observedAt: 17_000,
      });
      expect(reads).toBe(1);
      yield* service.detail(reference);
      expect((yield* service.checks(reference))?.state).toBe("closed");
      expect(reads).toBe(1);
    }),
);

it.effect("asks Azure for checks when its detail came back with none", () =>
  Effect.gen(function* () {
    let reads = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "web", number: 1 };
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "web",
          provider: "azure-devops",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          getChangeRequest: () => Effect.succeed(hostedChangeRequest("Description")),
          getChangeRequestChecks: () =>
            Effect.sync(() => {
              reads += 1;
              return { state: "open" as const, checks: [] };
            }),
        }),
      ],
    });
    yield* service.detail(reference);
    yield* service.checks(reference);
    expect(reads).toBe(1);
  }),
);

it.effect("preserves check observation time on cache hits and advances it on refresh", () =>
  Effect.gen(function* () {
    let reads = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestChecks: () =>
            Effect.sync(() => {
              reads += 1;
              return { state: "open" as const, checks: [] };
            }),
        }),
      ],
    });
    yield* TestClock.setTime(1_000);
    const first = yield* service.checks(reference);
    expect(first).toMatchObject({ observedAt: 1_000 });
    yield* TestClock.adjust("1 second");
    expect(yield* service.checks(reference)).toEqual(first);
    expect(reads).toBe(1);
    yield* TestClock.adjust("15 seconds");
    expect(yield* service.checks(reference)).toMatchObject({ observedAt: 17_000 });
    expect(reads).toBe(2);
  }),
);

it.effect("reuses an observed merged state for strict settlement reads", () =>
  Effect.gen(function* () {
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.succeed({
              ...hostedChangeRequest("merged body", 4),
              state: "merged",
              updatedAt: "2026-07-03T00:00:00Z",
            }),
          getChangeRequestSummary: () => Effect.die("strict merged state must not refresh"),
        }),
      ],
    });

    yield* service.detail(reference);

    const summary = yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual(summary.state, "merged");
    assert.strictEqual(summary.updatedAt, "2026-07-03T00:00:00Z");
  }),
);

it.effect("does not let a stale detail reopen overwrite a fresher linked summary", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    let detailCalls = 0;
    let summaryTitle = "old title";
    let summaryState: "open" | "merged" = "open";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.gen(function* () {
              detailCalls += 1;
              if (detailCalls > 1) yield* Deferred.await(gate);
              return hostedChangeRequest("old body", 4);
            }),
          getChangeRequestSummary: () =>
            Effect.succeed({
              ...changeRequest(1, "2026-07-02T00:00:00Z"),
              title: summaryTitle,
              state: summaryState,
            }),
        }),
      ],
    });

    const first = yield* service.detail(reference);
    assert.strictEqual(first.title, "Change request 1");

    summaryTitle = "merged title";
    summaryState = "merged";
    yield* TestClock.adjust("61 seconds");
    const settled = yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual(settled.title, "merged title");
    assert.strictEqual(settled.state, "merged");

    yield* TestClock.adjust("16 seconds");
    const stale = yield* service.detail(reference);
    assert.strictEqual(stale.title, "Change request 1");
    yield* Effect.yieldNow;

    const display = yield* service.summary(reference);
    assert.strictEqual(display.title, "merged title");
    assert.strictEqual(display.state, "merged");
    assert.strictEqual(detailCalls, 2);

    summaryTitle = "updated after merge";
    yield* TestClock.adjust("61 seconds");
    assert.strictEqual((yield* service.summary(reference)).title, "merged title");
    const refreshed = yield* service.summary({ ...reference, allowStale: false });
    assert.strictEqual(refreshed.title, "updated after merge");
    assert.strictEqual(refreshed.state, "merged");
  }),
);

it.effect("keeps a row of a host that ignored the filters if any name of a label group holds", () =>
  Effect.gen(function* () {
    const sized = (number: number, updatedAt: string, ...names: ReadonlyArray<string>) => ({
      ...changeRequest(number, updatedAt),
      labels: names.map((name) => ({ name, color: null })),
    });
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                sized(1, "2026-07-04T00:00:00Z", "size:S", "bug"),
                sized(2, "2026-07-03T00:00:00Z", "size:XS", "bug"),
                sized(3, "2026-07-02T00:00:00Z", "size:L", "bug"),
                sized(4, "2026-07-01T00:00:00Z", "size:S"),
              ],
              truncated: false,
              continues: false,
            }),
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      filters: { labels: [["size:S", "size:XS"], ["bug"]] },
    });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [1, 2],
    );
  }),
);

it.effect.each([false, true])(
  "authorizes stack rebases and refreshes sibling layers (cross-host: %s)",
  (crossHost) =>
    Effect.gen(function* () {
      let taken = 0;
      let summaryReads = 0;
      let mutationFails = false;
      let stackRebase = true;
      let stackActions = true;
      const capabilities = {
        diff: true,
        comment: true,
        actions: ["update-branch"] as const,
        mergeMethods: ["merge"] as const,
        updateMethods: ["rebase"] as const,
        get stackActions() {
          return stackActions;
        },
        search: true,
        reactions: true,
        review: FULL_REVIEW,
        reviewers: FULL_REVIEWERS,
      };
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          project({
            id: "p2",
            title: "enterprise",
            workspaceRoot: "/b",
            repository: "acme/web",
            host: "enterprise.test",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            capabilities,
            getViewerPermissions: () =>
              Effect.succeed({
                actions: [],
                stackRebase,
                comment: true,
                resolve: false,
                verdicts: [],
                requestReviewers: false,
              }),
            getChangeRequestSummary: () =>
              Effect.sync(() => {
                summaryReads++;
                return changeRequest(8, "2026-07-01T00:00:00Z");
              }),
            runAction: () =>
              Effect.gen(function* () {
                taken++;
                if (mutationFails) return yield* requestFailed;
              }),
          }),
        ],
      });
      const input = {
        ...(crossHost ? { host: "enterprise.test" } : {}),
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 3,
        action: "update-branch" as const,
        updateMethod: "rebase" as const,
        stackNumber: 50,
        expectedStackHeads: [{ number: 3, headSha: "ccc" }],
      };
      yield* service.runAction(input);
      assert.strictEqual(taken, 1);
      const unrelated = { ...input, number: 8 };
      yield* service.summary(unrelated);
      assert.strictEqual(summaryReads, 1);
      stackRebase = false;
      assert.strictEqual(
        (yield* Effect.flip(service.runAction(input)))._tag,
        "PullRequestOperationError",
      );
      stackRebase = true;
      stackActions = false;
      assert.strictEqual(
        (yield* Effect.flip(service.runAction(input)))._tag,
        "PullRequestOperationError",
      );
      assert.strictEqual(taken, 1);
      yield* service.summary(unrelated);
      assert.strictEqual(summaryReads, 1);
      stackActions = true;
      mutationFails = true;
      yield* Effect.flip(service.runAction(input));
      assert.strictEqual(taken, 2);
      yield* service.summary(unrelated);
      assert.strictEqual(summaryReads, 2);
    }),
);

it.effect("refuses a way of updating a branch that the host or the viewer does not allow", () =>
  Effect.gen(function* () {
    let taken: string | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close", "update-branch"],
            mergeMethods: ["merge"],
            updateMethods: ["merge"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["close", "update-branch"],
              comment: true,
              resolve: true,
              verdicts: ["comment"],
              requestReviewers: false,
              updateMethods: ["merge"],
            }),
          runAction: (input) => {
            taken = input.updateMethod ?? "default";
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    const error = yield* Effect.flip(
      service.runAction({ ...reference, action: "update-branch", updateMethod: "rebase" }),
    );
    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.strictEqual(taken, null);

    yield* service.runAction({ ...reference, action: "update-branch", updateMethod: "merge" });
    assert.strictEqual(taken, "merge");
  }),
);

it.effect("keeps reading a host's thinned-out slices until a filtered page is full", () =>
  Effect.gen(function* () {
    const reads: Array<number> = [];
    const rows = Array.from({ length: 40 }, (_, index) => ({
      ...changeRequest(index + 1, `2026-07-${String(40 - index).padStart(2, "0")}T00:00:00Z`),
      labels: index % 2 === 0 ? [{ name: "bug", color: null }] : [],
    }));
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: (input) => {
            const delivered = input.cursor?.delivered ?? 0;
            reads.push(delivered);
            return Effect.succeed({
              items: rows.slice(delivered, delivered + input.limit),
              truncated: delivered + input.limit < rows.length,
              continues: true,
            });
          },
        }),
      ],
    });

    const bugs = yield* service.list({ state: "open", limit: 4, filters: { labels: [["bug"]] } });
    assert.deepStrictEqual(
      bugs.entries.map((entry) => entry.number),
      [1, 3, 5, 7],
    );
    assert.deepStrictEqual(reads, [0, 4]);

    reads.length = 0;
    const none = yield* service.list({
      state: "open",
      limit: 4,
      filters: { labels: [["missing"]] },
    });
    assert.deepStrictEqual(none.entries, []);
    assert.strictEqual(reads.length, 5);
    assert.match(Object.values(none.nextCursors)[0] ?? "", /\|20\|/);
  }),
);

it.effect("hands a host's own resume position back on the next read", () =>
  Effect.gen(function* () {
    const resumed: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: (input) => {
            resumed.push(input.cursor?.resumeAfter);
            return Effect.succeed({
              items: [changeRequest(resumed.length, "2026-07-02T00:00:00Z")],
              truncated: true,
              continues: true,
              resumeAfter: `2026-07-01T00:00:00.000Z~${resumed.length}`,
            });
          },
        }),
      ],
    });

    const first = yield* service.list({ state: "open", limit: 1 });
    yield* service.list({ state: "open", limit: 1, cursors: first.nextCursors });
    assert.deepStrictEqual(resumed, [undefined, "2026-07-01T00:00:00.000Z~1"]);
  }),
);

it.effect("judges review and checks filters only on a host that summarises them", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/b",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                {
                  ...changeRequest(1, "2026-07-02T00:00:00Z"),
                  reviewDecision: null,
                  checksState: "failing" as const,
                },
                {
                  ...changeRequest(2, "2026-07-02T00:00:00Z"),
                  reviewDecision: "approved" as const,
                  checksState: null,
                },
              ],
              truncated: false,
              continues: true,
            }),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(3, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const none = yield* service.list({ state: "open", filters: { review: "none" } });
    assert.deepStrictEqual(none.entries.map((entry) => entry.number).toSorted(), [1, 3]);

    const approved = yield* service.list({ state: "open", filters: { review: "approved" } });
    assert.deepStrictEqual(approved.entries.map((entry) => entry.number).toSorted(), [2, 3]);

    const failing = yield* service.list({ state: "open", filters: { checks: "failing" } });
    assert.deepStrictEqual(failing.entries.map((entry) => entry.number).toSorted(), [1, 3]);

    const passing = yield* service.list({ state: "open", filters: { checks: "passing" } });
    assert.deepStrictEqual(passing.entries.map((entry) => entry.number).toSorted(), [3]);
  }),
);

it.effect("partial host viewed writes invalidate marks but keep the diff cached", () =>
  Effect.gen(function* () {
    let diffReads = 0;
    const states = new Map<string, "viewed" | "unviewed">([
      ["a.ts", "unviewed"],
      ["b.ts", "unviewed"],
    ]);
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            ...fakePullRequestProvider(SourceControlProviderKind.make("github")).capabilities,
            viewedFiles: "host",
          },
          getDiff: () =>
            Effect.sync(() => {
              diffReads += 1;
              return { patch: "@@", truncated: false, nextCursor: null };
            }),
          getFilesViewed: () =>
            Effect.sync(() => ({
              files: [...states].map(([path, state]) => ({ path, state })),
              truncated: false,
            })),
          setFilesViewed: () =>
            Effect.gen(function* () {
              states.set("a.ts", "viewed");
              return yield* new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "setFilesViewed",
                reason: "failed",
                detail: "Second mutation refused",
              });
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 10 };
    yield* service.diff(ref);
    assert.deepStrictEqual((yield* service.filesViewed(ref)).files, [
      { path: "a.ts", state: "unviewed" },
      { path: "b.ts", state: "unviewed" },
    ]);
    yield* Effect.flip(
      service.setFilesViewed({
        ...ref,
        files: [...states.keys()].map((path) => ({ path, viewed: true })),
      }),
    );
    yield* service.diff(ref);
    assert.strictEqual(diffReads, 1);
    assert.deepStrictEqual((yield* service.filesViewed(ref)).files, [
      { path: "a.ts", state: "viewed" },
      { path: "b.ts", state: "unviewed" },
    ]);
  }),
);

it.effect("tracks environment viewed files by revision and refuses a baseline it cannot read", () =>
  Effect.gen(function* () {
    const revisions = new Map([
      ["alpha.ts", "b485fe5"],
      ["beta.ts", "5851425"],
      ["café notes.txt", "6dd9855"],
      ["deleted.txt", "0000000"],
      ["renamed.txt", ""],
    ]);
    let unreadable = false;
    let revisionReads = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        {
          ...environmentViewedProvider(revisions, []),
          getFileRevisions: (input) =>
            Effect.suspend(() => {
              revisionReads++;
              return unreadable
                ? Effect.fail(
                    new PullRequestProviderError({
                      provider: SourceControlProviderKind.make("gitlab"),
                      operation: "getFileRevisions",
                      reason: "failed",
                      detail: "The diff exceeded the output limit.",
                    }),
                  )
                : Effect.succeed({
                    revisions: new Map(
                      input.paths.map((path) => [path, revisions.get(path) ?? ""] as const),
                    ),
                    complete: true,
                  });
            }),
        },
      ],
    });
    const reference = GITLAB_REFERENCE;
    const paths = [...revisions.keys()];
    yield* service.setFilesViewed({
      ...reference,
      files: paths.map((path) => ({ path, viewed: true })),
    });
    assert.deepStrictEqual(
      new Map((yield* service.filesViewed(reference)).files.map((file) => [file.path, file.state])),
      new Map(paths.map((path) => [path, "viewed"])),
    );
    assert.strictEqual(revisionReads, 1);

    revisions.set("alpha.ts", "aabbccd");
    yield* service.invalidate({ reference });
    assert.deepStrictEqual(
      new Map((yield* service.filesViewed(reference)).files.map((file) => [file.path, file.state])),
      new Map(paths.map((path) => [path, path === "alpha.ts" ? "dismissed" : "viewed"])),
    );
    yield* service.setFilesViewed({
      ...reference,
      files: [{ path: "beta.ts", viewed: false }],
    });
    assert.isFalse(
      (yield* service.filesViewed(reference)).files.some((file) => file.path === "beta.ts"),
    );

    unreadable = true;
    yield* service.invalidate({ reference });
    yield* service.setFilesViewed({
      ...reference,
      files: [{ path: "beta.ts", viewed: true }],
    });
    unreadable = false;
    yield* service.invalidate({ reference });
    assert.deepStrictEqual(
      (yield* service.filesViewed(reference)).files.find((file) => file.path === "beta.ts"),
      { path: "beta.ts", state: "viewed" },
    );
  }),
);

it.effect("keeps hosted Forgejo marks with their repository instead of the serving checkout", () =>
  Effect.gen(function* () {
    const projects = [
      project({
        id: "p1",
        title: "first repository",
        workspaceRoot: "/first",
        repository: "reviewer/first",
        provider: SourceControlProviderKind.make("forgejo"),
        host: "forge.example",
        remoteUrl: "https://forge.example:3000/reviewer/first.git",
      }),
    ];
    const service = yield* makeService({
      projects,
      providers: [
        {
          ...environmentViewedProvider(new Map([["same.ts", "blob"]]), []),
          kind: SourceControlProviderKind.make("forgejo"),
        },
      ],
      resolveHandle: ({ context }) =>
        Effect.succeed({
          context: {
            ...context!,
            provider: {
              kind: SourceControlProviderKind.make("forgejo"),
              name: "Forgejo",
              baseUrl: "https://forge.example:3000",
            },
          },
          provider: undefined as never,
        }),
    });
    const first = {
      projectId: "p1" as ProjectId,
      host: "forge.example:3000",
      repository: "reviewer/first",
      number: 1,
    };
    const second = { ...first, repository: "reviewer/second" };
    const files = [{ path: "same.ts", viewed: true }];
    yield* service.setFilesViewed({ ...first, files });
    assert.deepStrictEqual((yield* service.filesViewed(second)).files, []);
    yield* service.setFilesViewed({ ...second, files });
    yield* service.setFilesViewed({ ...first, files: [{ path: "same.ts", viewed: false }] });
    assert.deepStrictEqual((yield* service.filesViewed(second)).files, [
      { path: "same.ts", state: "viewed" },
    ]);

    projects.push(
      project({
        id: "p2",
        title: "second repository",
        workspaceRoot: "/second",
        repository: "reviewer/second",
        provider: SourceControlProviderKind.make("forgejo"),
        host: "forge.example",
        remoteUrl: "https://forge.example:3000/reviewer/second.git",
      }),
    );
    assert.deepStrictEqual(
      (yield* service.filesViewed({ ...second, projectId: "p2" as ProjectId })).files,
      [{ path: "same.ts", state: "viewed" }],
    );
    projects.push(
      project({
        id: "ssh",
        title: "second repository over SSH",
        workspaceRoot: "/ssh",
        repository: "reviewer/second",
        provider: SourceControlProviderKind.make("forgejo"),
        host: "ssh.forge.example",
        remoteUrl: "git@ssh.forge.example:reviewer/second.git",
      }),
    );
    assert.deepStrictEqual(
      (yield* service.filesViewed({ ...second, projectId: "ssh" as ProjectId })).files,
      [{ path: "same.ts", state: "viewed" }],
    );
  }),
);

it.effect("keeps viewed files itself for a host that keeps none of its own", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const service = yield* environmentViewedService(
      new Map([
        ["src/a.ts", "blob-a"],
        ["src/b.ts", "blob-b"],
      ]),
      asked,
    );

    const empty = yield* service.filesViewed(GITLAB_REFERENCE);
    assert.deepStrictEqual(empty, { files: [], truncated: false });
    assert.deepStrictEqual(asked, []);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [
        { path: "src/a.ts", viewed: true },
        { path: "src/b.ts", viewed: true },
      ],
    });
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(
      [...marked.files].toSorted((left, right) => left.path.localeCompare(right.path)),
      [
        { path: "src/a.ts", state: "viewed" },
        { path: "src/b.ts", state: "viewed" },
      ],
    );
    assert.strictEqual(marked.truncated, false);
    assert.deepStrictEqual(
      asked.map((paths) => [...paths].toSorted()),
      [["src/a.ts", "src/b.ts"]],
    );
  }),
);

it.effect("records shown revisions until the reader ticks the pushed version", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const revisions = new Map([
      ["src/a.ts", "pushed-a"],
      ["src/b.ts", "current-b"],
    ]);
    const service = yield* environmentViewedService(revisions, asked);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [
        { path: "src/a.ts", viewed: true, revision: "shown-a" },
        { path: "src/b.ts", viewed: true },
      ],
    });
    assert.deepStrictEqual(asked, [["src/b.ts"]]);
    yield* service.invalidate({ reference: GITLAB_REFERENCE });
    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "dismissed" },
      { path: "src/b.ts", state: "viewed" },
    ]);

    const reads = asked.length;
    revisions.set("src/a.ts", "pushed-a-again");
    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true, revision: "pushed-a-again" }],
    });
    assert.strictEqual(asked.length, reads);
    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "viewed" },
      { path: "src/b.ts", state: "viewed" },
    ]);
  }),
);

it.effect("keeps a deleted file cleared, which the head has no version of at all", () =>
  Effect.gen(function* () {
    const service = yield* environmentViewedService(new Map(), []);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/gone.ts", viewed: true }],
    });
    yield* service.invalidate({ reference: GITLAB_REFERENCE });
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(marked.files, [{ path: "src/gone.ts", state: "viewed" }]);
  }),
);

it.effect("leaves a mark alone when the host could not say what the head has of it", () =>
  Effect.gen(function* () {
    const revisions = new Map([
      ["src/a.ts", "blob-a"],
      ["src/past-the-cut.ts", "blob-b"],
    ]);
    const service = yield* environmentViewedService(
      revisions,
      [],
      new Set(["src/past-the-cut.ts"]),
    );

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [
        { path: "src/a.ts", viewed: true },
        { path: "src/past-the-cut.ts", viewed: true },
      ],
    });
    revisions.set("src/a.ts", "blob-a-again");
    yield* service.invalidate({ reference: GITLAB_REFERENCE });
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(
      [...marked.files].toSorted((left, right) => left.path.localeCompare(right.path)),
      [
        { path: "src/a.ts", state: "dismissed" },
        { path: "src/past-the-cut.ts", state: "viewed" },
      ],
    );
  }),
);

it.effect("reports a file pushed to after the diff the reader ticked was drawn as changed", () =>
  Effect.gen(function* () {
    const revisions = new Map([["src/a.ts", "shown-a"]]);
    const service = yield* environmentViewedService(revisions, []);

    yield* service.filesViewed(GITLAB_REFERENCE);
    yield* TestClock.adjust("61 seconds");
    revisions.set("src/a.ts", "pushed-a");
    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true, revision: "shown-a" }],
    });
    yield* service.invalidate({ reference: GITLAB_REFERENCE });

    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "dismissed" },
    ]);
  }),
);

it.effect("forgets what the head had of a marked file once a mutation moves the head", () =>
  Effect.gen(function* () {
    const revisions = new Map([["src/a.ts", "blob-a"]]);
    const service = yield* environmentViewedService(revisions, []);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    revisions.set("src/a.ts", "blob-a-again");
    yield* service.runAction({ ...GITLAB_REFERENCE, action: "merge" });

    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "dismissed" },
    ]);
  }),
);

it.effect("finishes two presses on one file in the order they were made", () =>
  Effect.gen(function* () {
    const held = yield* Deferred.make<void>();
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            viewedFiles: "environment",
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getFilesViewed: () => Effect.die("the host keeps no marks of its own"),
          setFilesViewed: () => Effect.die("the host keeps no marks of its own"),
          getFileRevisions: (input) =>
            Deferred.await(held).pipe(
              Effect.as({ revisions: new Map(input.paths.map((path) => [path, "blob-a"])) }),
            ),
        }),
      ],
    });

    const tick = yield* service
      .setFilesViewed({
        ...GITLAB_REFERENCE,
        files: [{ path: "src/a.ts", viewed: true }],
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    const untick = yield* service
      .setFilesViewed({
        ...GITLAB_REFERENCE,
        files: [{ path: "src/a.ts", viewed: false }],
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed(held, undefined);
    yield* Fiber.join(tick);
    yield* Fiber.join(untick);

    const marked = yield* service.filesViewed(GITLAB_REFERENCE);
    assert.deepStrictEqual(marked.files, []);
  }),
);

it.effect("keeps the marks of two Azure repositories of the same name apart", () =>
  Effect.gen(function* () {
    const service = yield* azureViewedService(AZURE_PAIR);

    yield* service.setFilesViewed({
      ...AZURE_PLATFORM,
      files: [{ path: "src/a.ts", viewed: true }],
    });

    assert.deepStrictEqual((yield* service.filesViewed(AZURE_PLATFORM)).files, [
      { path: "src/a.ts", state: "viewed" },
    ]);
    assert.deepStrictEqual((yield* service.filesViewed(AZURE_OTHER)).files, []);
  }),
);

it.effect("keeps environment marks apart from another change request's", () =>
  Effect.gen(function* () {
    const service = yield* environmentViewedService(new Map([["src/a.ts", "blob-a"]]), []);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    const other = yield* service.filesViewed({ ...GITLAB_REFERENCE, number: 2 });

    assert.deepStrictEqual(other.files, []);
  }),
);

it.effect("keeps one reader's marks on a host that names nobody", () =>
  Effect.gen(function* () {
    const service = yield* environmentViewedServiceWithViewer(
      new Map([["src/a.ts", "blob-a"]]),
      () => Effect.succeed(""),
    );

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });

    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "viewed" },
    ]);
  }),
);

it.effect("carries a bounded number of its own marks and says it held more", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const paths = Array.from(
      { length: PullRequestFilesViewed.MAX_FILES_VIEWED_ROWS + 40 },
      (_, at) => `src/f${String(at).padStart(4, "0")}.ts`,
    );
    const service = yield* environmentViewedService(
      new Map(paths.map((path) => [path, "blob"] as const)),
      asked,
    );

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: paths.map((path) => ({ path, viewed: true })),
    });
    const read = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.lengthOf(read.files, PullRequestFilesViewed.MAX_FILES_VIEWED_ROWS);
    assert.strictEqual(read.truncated, true);
  }),
);

it.effect("keeps Azure continuation cursors separate for repositories with the same name", () =>
  Effect.gen(function* () {
    const seen: string[] = [];
    const service = yield* makeService({
      projects: ["org-a", "org-b"].map((organization) =>
        project({
          id: organization,
          title: organization,
          workspaceRoot: `/${organization}`,
          repository: `${organization}/project/_git/web`,
          provider: SourceControlProviderKind.make("azure-devops"),
          host: "dev.azure.com",
        }),
      ),
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          ...keyedByCanonicalKey,
          listChangeRequests: (input) =>
            Effect.sync(() => {
              seen.push(input.cwd);
              return {
                items: [changeRequest(7, "2026-07-02T00:00:00Z")],
                truncated: true,
                continues: true,
              };
            }),
        }),
      ],
    });
    const first = yield* service.list({ state: "open" });
    assert.lengthOf(Object.keys(first.nextCursors), 2);
    const key = Object.keys(first.nextCursors).find((key) => key.includes("org-b"))!;
    seen.length = 0;
    yield* service.list({ state: "open", cursors: { [key]: first.nextCursors[key]! } });
    assert.deepStrictEqual(seen, ["/org-b"]);
  }),
);

it.effect("pauses uncached activity on a host after one activity read is rate limited", () =>
  Effect.gen(function* () {
    let activityReads = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/repo",
          repository: "acme/web",
          provider: "gitlab",
          host: "gitlab.example.test",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequestActivity: () =>
            Effect.suspend(() => {
              activityReads++;
              return Effect.fail(
                new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("gitlab"),
                  operation: "getChangeRequestActivity",
                  reason: "rate-limited",
                  detail: "API rate limit exceeded.",
                }),
              );
            }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    expect(yield* Effect.result(service.activity(reference))).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "PullRequestOperationError",
        cause: { _tag: "PullRequestProviderError", reason: "rate-limited" },
      },
    });
    assert.strictEqual(activityReads, 1);

    // A different change request cannot reuse the first request's cached failure.
    expect(yield* Effect.result(service.activity({ ...reference, number: 2 }))).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "PullRequestOperationError",
        cause: {
          _tag: "PullRequestProviderError",
          reason: "rate-limited",
          cause: {
            _tag: "SourceControlRateLimitPausedError",
            host: "gitlab.example.test",
          },
        },
      },
    });
    assert.strictEqual(activityReads, 1);
  }),
);

it.effect("authorizes cold source reads with paginated paths without fetching patch hunks", () =>
  Effect.gen(function* () {
    const pages: Array<string | undefined> = [];
    const contents: Array<string> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getDiff: () => Effect.die("Membership must not fetch patch hunks"),
          getDiffFilePaths: (input) =>
            Effect.sync(() => {
              pages.push(input.cursor);
              return input.cursor === undefined
                ? { files: [{ oldPath: "before.ts", newPath: "after.ts" }], nextCursor: "next" }
                : { files: [{ oldPath: "gone.ts", newPath: "gone.ts" }], nextCursor: null };
            }),
          getDiffFileContents: (input) =>
            Effect.sync(() => {
              contents.push(`${input.oldPath}->${input.newPath}`);
              return { oldContents: "before", newContents: "after" };
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    yield* service.diffFileContents({
      ...ref,
      changeType: "rename-changed",
      oldPath: "before.ts",
      newPath: "after.ts",
    });
    yield* service.diffFileContents({
      ...ref,
      changeType: "deleted",
      oldPath: "gone.ts",
      newPath: "gone.ts",
    });
    for (const [oldPath, newPath] of [
      [".env", ".env"],
      ["../after.ts", "../after.ts"],
      ["secret.ts", "after.ts"],
    ] as const) {
      const error = yield* service
        .diffFileContents({ ...ref, changeType: "change", oldPath, newPath })
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "not-found");
    }
    assert.deepStrictEqual(pages, [undefined, "next"]);
    assert.deepStrictEqual(contents, ["before.ts->after.ts", "gone.ts->gone.ts"]);
  }),
);

const activityListing = (...oids: ReadonlyArray<string>) => ({
  getChangeRequestActivity: () =>
    Effect.succeed({
      comments: [],
      commentCount: 0,
      commentsTruncated: false,
      reviewThreads: [],
      commits: oids.map((oid) => ({
        oid,
        messageHeadline: "Change",
        committedDate: "2026-01-01T00:00:00.000Z",
      })),
    }),
});

it.effect("reads a commit's diff only for a commit the change request lists", () =>
  Effect.gen(function* () {
    const listed = "a".repeat(40);
    const read: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          ...activityListing(listed, "b".repeat(40)),
          getDiff: (input) =>
            Effect.sync(() => {
              read.push(input.commit);
              return {
                patch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n+x\n",
                truncated: false,
                nextCursor: null,
              };
            }),
          getDiffFileContents: (input) =>
            Effect.sync(() => {
              read.push(input.commit);
              return { oldContents: "old", newContents: "new" };
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const file = { changeType: "change" as const, oldPath: "a.ts", newPath: "a.ts" };

    for (const commit of ["c".repeat(40), "abcdef", "A".repeat(41), ""]) {
      const diff = yield* service.diff({ ...ref, commit }).pipe(Effect.flip);
      const contents = yield* service
        .diffFileContents({ ...ref, ...file, commit })
        .pipe(Effect.flip);
      assert.strictEqual(diff.reason, "not-found");
      assert.strictEqual(contents.reason, "not-found");
    }
    assert.deepStrictEqual(read, []);

    yield* service.diff({ ...ref, commit: "AAAAAAA" });
    yield* service.diffFileContents({ ...ref, ...file, commit: "aaaaaaa" });
    assert.deepStrictEqual(read, [listed, listed]);
  }),
);

it.effect.each(["commit", "credential", "expiry", "refresh"] as const)(
  "keeps cold metadata membership in its original scope through an in-flight %s",
  (boundary) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let credential = "broad";
      let pathReads = 0;
      let contentReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            withVerifiedCredential: (_, use) =>
              Effect.suspend(() =>
                use({ accountId: "101", viewer: "octocat", credentialFingerprint: credential }),
              ),
            ...activityListing("a".repeat(40)),
            getDiff: () => Effect.die("Membership must not fetch patch hunks"),
            getDiffFilePaths: (input) =>
              Effect.gen(function* () {
                assert.strictEqual(input.cwd, "/a");
                assert.strictEqual(input.host, "github.com");
                assert.strictEqual(input.repository, "acme/web");
                if (++pathReads !== 1) return { files: [], nextCursor: null };
                assert.strictEqual(
                  input.commit,
                  boundary === "commit" ? "a".repeat(40) : undefined,
                );
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                return {
                  files: [{ oldPath: "private.ts", newPath: "private.ts" }],
                  nextCursor: null,
                };
              }),
            getDiffFileContents: () =>
              Effect.sync(() => {
                contentReads += 1;
                return { oldContents: "old", newContents: "new" };
              }),
          }),
        ],
      });
      const input = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        host: "github.com",
        expectedAccountId: "101",
        changeType: "change" as const,
        oldPath: "private.ts",
        newPath: "private.ts",
      };
      const initial = boundary === "commit" ? { ...input, commit: "a".repeat(40) } : input;
      const loading = yield* Effect.forkChild(
        service.withRoutingCredential(initial, service.diffFileContents(initial)),
      );
      yield* Deferred.await(started);
      if (boundary === "expiry") yield* TestClock.adjust("61 seconds");
      if (boundary === "refresh") yield* service.invalidate({ reference: input });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(loading);
      if (boundary === "credential") credential = "restricted";
      const error = yield* service
        .withRoutingCredential(input, service.diffFileContents(input))
        .pipe(Effect.flip);
      assert.strictEqual(error.reason, "not-found");
      assert.strictEqual(pathReads, 2);
      assert.strictEqual(contentReads, 1);
    }),
);

it.effect(
  "reuses loaded oversized diff slices to expand only files the change request changes",
  () =>
    Effect.gen(function* () {
      const read: Array<string> = [];
      const diffReads: Array<string | undefined> = [];
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "t3code",
            workspaceRoot: "/a",
            repository: "pingdotgg/t3code",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getDiff: (input) =>
              Effect.sync(() => {
                diffReads.push(input.cursor);
                return input.cursor === undefined
                  ? {
                      patch: [
                        "diff --git a/src/old.ts b/src/new.ts",
                        "rename from src/old.ts",
                        "rename to src/new.ts",
                        "--- a/src/old.ts",
                        "+++ b/src/new.ts",
                        `+${"x".repeat(300_000)}`,
                        "",
                      ].join("\n"),
                      truncated: false,
                      nextCursor: "2",
                    }
                  : {
                      patch: [
                        "diff --git a/gone.md b/gone.md",
                        "deleted file mode 100644",
                        "--- a/gone.md",
                        "+++ /dev/null",
                        `-${"x".repeat(300_000)}`,
                        "",
                      ].join("\n"),
                      truncated: false,
                      nextCursor: null,
                    };
              }),
            getDiffFileContents: (input) =>
              Effect.sync(() => {
                read.push(`${input.oldPath}->${input.newPath}`);
                return { oldContents: "old", newContents: "new" };
              }),
          }),
        ],
      });
      const ref = { projectId: "p1" as ProjectId, repository: "pingdotgg/t3code", number: 1 };

      yield* service.diff(ref);
      yield* service.diff({ ...ref, cursor: "2" });

      yield* service.diffFileContents({
        ...ref,
        changeType: "rename-changed",
        oldPath: "src/old.ts",
        newPath: "src/new.ts",
      });
      yield* service.diffFileContents({
        ...ref,
        changeType: "deleted",
        oldPath: "gone.md",
        newPath: "gone.md",
      });
      const outside = yield* service
        .diffFileContents({ ...ref, changeType: "deleted", oldPath: ".env", newPath: ".env" })
        .pipe(Effect.flip);
      const halfRename = yield* service
        .diffFileContents({
          ...ref,
          changeType: "change",
          oldPath: "src/secret.ts",
          newPath: "src/new.ts",
        })
        .pipe(Effect.flip);

      assert.strictEqual(outside._tag, "PullRequestOperationError");
      assert.strictEqual(halfRename._tag, "PullRequestOperationError");
      assert.deepStrictEqual(read, ["src/old.ts->src/new.ts", "gone.md->gone.md"]);
      assert.deepStrictEqual(diffReads, [undefined, "2"]);
    }),
);

it.effect.each(["commit", "credential"] as const)(
  "does not reuse loaded diff membership after changing %s",
  (boundary) =>
    Effect.gen(function* () {
      let credential = "broad";
      let diffReads = 0;
      let contentReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            withVerifiedCredential: (_, use) =>
              Effect.suspend(() =>
                use({ accountId: "101", viewer: "octocat", credentialFingerprint: credential }),
              ),
            ...activityListing("a".repeat(40)),
            getDiff: () =>
              Effect.sync(() => ({
                patch:
                  ++diffReads === 1
                    ? `diff --git a/private.ts b/private.ts\n--- a/private.ts\n+++ b/private.ts\n+${"x".repeat(300_000)}\n`
                    : "",
                truncated: false,
                nextCursor: null,
              })),
            getDiffFileContents: () =>
              Effect.sync(() => {
                contentReads += 1;
                return { oldContents: "old", newContents: "new" };
              }),
          }),
        ],
      });
      const ref = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        host: "github.com",
        expectedAccountId: "101",
      };
      // Load at a commit and expand without one so the commit must be part of the membership key.
      const loaded = boundary === "commit" ? { ...ref, commit: "a".repeat(40) } : ref;
      yield* service.withRoutingCredential(loaded, service.diff(loaded));
      if (boundary === "credential") credential = "restricted";
      const input = {
        ...ref,
        changeType: "change" as const,
        oldPath: "private.ts",
        newPath: "private.ts",
      };
      const error = yield* service
        .withRoutingCredential(input, service.diffFileContents(input))
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "PullRequestOperationError");
      assert.strictEqual(error.reason, "not-found");
      assert.strictEqual(diffReads, 2);
      assert.strictEqual(contentReads, 0);
    }),
);

it.effect.each(["expiry", "commit expiry", "cache hit", "commit cache hit", "refresh"] as const)(
  "keeps a loaded diff's original membership scope through an in-flight %s",
  (boundary) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let diffReads = 0;
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            ...activityListing("a".repeat(40)),
            getDiff: () =>
              Effect.gen(function* () {
                if (++diffReads !== 1) return { patch: "", truncated: false, nextCursor: null };
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                return {
                  patch: `diff --git a/private.ts b/private.ts\n--- a/private.ts\n+++ b/private.ts\n+${"x".repeat(300_000)}\n`,
                  truncated: false,
                  nextCursor: null,
                };
              }),
            getDiffFileContents: () => Effect.succeed({ oldContents: "old", newContents: "new" }),
          }),
        ],
      });
      const ref = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        ...(boundary.includes("commit") ? { commit: "a".repeat(40) } : {}),
      };
      const loading = yield* Effect.forkChild(service.diff(ref));
      yield* Deferred.await(started);
      if (boundary === "expiry") yield* TestClock.adjust("61 seconds");
      else if (boundary === "commit expiry") yield* TestClock.adjust("11 minutes");
      else if (boundary.includes("cache hit")) yield* TestClock.adjust("30 seconds");
      else yield* service.invalidate({ reference: ref });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(loading);
      if (boundary.includes("cache hit")) {
        yield* service.diff(ref);
        yield* service.diff(ref);
        yield* TestClock.adjust(boundary.includes("commit") ? "9 minutes" : "29 seconds");
        assert.deepStrictEqual(
          yield* service.diffFileContents({
            ...ref,
            changeType: "change",
            oldPath: "private.ts",
            newPath: "private.ts",
          }),
          { oldContents: "old", newContents: "new" },
        );
        assert.strictEqual(diffReads, 1);
        yield* TestClock.adjust(boundary.includes("commit") ? "1 minute" : "2 seconds");
      }
      const error = yield* service
        .diffFileContents({
          ...ref,
          changeType: "change",
          oldPath: "private.ts",
          newPath: "private.ts",
        })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "PullRequestOperationError");
      assert.strictEqual(error.reason, "not-found");
      assert.strictEqual(diffReads, 2);
    }),
);

it.effect("caches narrow previews and invalidates them after refresh or mutation", () =>
  Effect.gen(function* () {
    let reads = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () => Effect.die("preview must not read the viewer"),
          getChangeRequestPreview: () =>
            Effect.sync(() => {
              reads += 1;
              return changeRequest(1, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const previews = yield* Effect.all([service.preview(ref), service.preview(ref)], {
      concurrency: 2,
    });
    assert.deepStrictEqual(previews[0], {
      ...ref,
      title: "Change request 1",
      url: "https://host/pull/1",
      author: { login: "octocat", name: null, avatarUrl: null },
      state: "open",
      isDraft: false,
      createdAt: "2026-07-01T00:00:00Z",
    });
    assert.strictEqual(reads, 1);
    yield* service.invalidate({ reference: ref });
    yield* service.preview(ref);
    assert.strictEqual(reads, 2);
    yield* service.runAction({ ...ref, action: "close" });
    yield* service.preview(ref);
    assert.strictEqual(reads, 3);
    yield* service.refreshAfterTurn(ref.projectId);
    yield* service.preview(ref);
    assert.strictEqual(reads, 4);
    const error = yield* Effect.flip(service.preview({ ...ref, repository: "another/repo" }));
    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.strictEqual(reads, 4);
  }),
);

it.effect("keeps cached previews available and pauses uncached previews until quota resets", () =>
  Effect.gen(function* () {
    let reads = 0;
    const retryAt = Date.parse("2099-08-13T14:00:00Z");
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestPreview: ({ number }) =>
            Effect.gen(function* () {
              reads++;
              if (reads === 2)
                return yield* new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "getChangeRequestPreview",
                  reason: "rate-limited",
                  detail: "GitHub requests are paused until the rate limit resets.",
                  retryAt,
                });
              return changeRequest(number, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    yield* service.preview(ref);
    const limited = yield* Effect.flip(service.preview({ ...ref, number: 2 }));
    assert.instanceOf(limited, PullRequestOperationError);
    if (limited._tag !== "PullRequestOperationError") return;
    assert.include(limited.detail, "paused");
    assert.strictEqual((yield* service.preview(ref)).number, 1);
    for (const number of [2, 3, 4]) {
      const paused = yield* Effect.flip(service.preview({ ...ref, number }));
      assert.instanceOf(paused, PullRequestOperationError);
      if (paused._tag !== "PullRequestOperationError") return;
      assert.include(paused.detail, "paused");
    }
    assert.strictEqual(reads, 2);
    yield* TestClock.setTime(retryAt);
    assert.strictEqual((yield* service.preview({ ...ref, number: 2 })).number, 2);
    assert.strictEqual(reads, 3);
  }),
);

it.effect("reuses only unexpired detail for previews", () =>
  Effect.gen(function* () {
    let previewReads = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.succeed(hostedChangeRequest("Description")),
          getChangeRequestPreview: () =>
            Effect.sync(() => {
              previewReads++;
              return {
                ...changeRequest(1, "2026-07-02T00:00:00Z"),
                title: "Updated title",
                state: "closed" as const,
              };
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    yield* service.detail(ref);
    assert.strictEqual((yield* service.preview(ref)).title, "Change request 1");
    assert.strictEqual(previewReads, 0);
    yield* TestClock.adjust("61 seconds");
    const preview = yield* service.preview(ref);
    assert.strictEqual(preview.title, "Updated title");
    assert.strictEqual(preview.state, "closed");
    assert.strictEqual(previewReads, 1);
  }),
);

it.effect("shares detail and activity for a minute, and for ten once merged", () =>
  Effect.gen(function* () {
    const reads: Array<string> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: ({ number }) =>
            Effect.sync(() => {
              reads.push(`detail #${number}`);
              return {
                ...hostedChangeRequest("Description"),
                number,
                state:
                  number === 1
                    ? ("open" as const)
                    : number === 2
                      ? ("merged" as const)
                      : ("closed" as const),
              };
            }),
          getChangeRequestActivity: ({ number }) =>
            Effect.sync(() => {
              reads.push(`activity #${number}`);
              return {
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
              };
            }),
        }),
      ],
    });
    const reread = Effect.forEach([1, 2, 3], (number) => {
      const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number };
      return Effect.andThen(service.detail(ref), service.activity(ref));
    }).pipe(
      Effect.andThen(Effect.yieldNow),
      Effect.andThen(Effect.sync(() => reads.splice(0).toSorted())),
    );

    const everything = [
      "activity #1",
      "activity #2",
      "activity #3",
      "detail #1",
      "detail #2",
      "detail #3",
    ];
    assert.deepStrictEqual(yield* reread, everything);
    yield* TestClock.adjust("59 seconds");
    assert.deepStrictEqual(yield* reread, []);
    yield* TestClock.adjust("2 seconds");
    assert.deepStrictEqual(yield* reread, ["activity #1", "activity #3", "detail #1", "detail #3"]);
    yield* TestClock.adjust("9 minutes");
    assert.deepStrictEqual(yield* reread, everything);
  }),
);

it.effect("re-reads an open pull request after a turn, but not a merged one", () =>
  Effect.gen(function* () {
    const reads: Array<string> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: ({ number }) =>
            Effect.sync(() => {
              reads.push(`detail #${number}`);
              return {
                ...hostedChangeRequest("Description"),
                number,
                state: number === 1 ? ("open" as const) : ("merged" as const),
              };
            }),
          getChangeRequestActivity: ({ number }) =>
            Effect.sync(() => {
              reads.push(`activity #${number}`);
              return {
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
              };
            }),
        }),
      ],
    });
    const merged = { projectId: "p1" as ProjectId, repository: "acme/web", number: 2 };
    const reread = Effect.forEach([1, 2], (number) => {
      const ref = { ...merged, number };
      return Effect.andThen(service.detail(ref), service.activity(ref));
    }).pipe(
      Effect.andThen(Effect.yieldNow),
      Effect.andThen(Effect.sync(() => reads.splice(0).toSorted())),
    );

    assert.deepStrictEqual(yield* reread, ["activity #1", "activity #2", "detail #1", "detail #2"]);
    for (let turn = 0; turn < 3; turn++) {
      yield* service.refreshAfterTurn(merged.projectId);
      assert.deepStrictEqual(yield* reread, ["activity #1", "detail #1"]);
    }
    yield* service.invalidate({ reference: merged });
    assert.deepStrictEqual(yield* reread, ["activity #2", "detail #2"]);
  }),
);

it.effect("keeps previews warm when another project finishes a turn", () =>
  Effect.gen(function* () {
    const reads: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/d", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestPreview: (input) =>
            Effect.sync(() => {
              reads.push(input.repository);
              return changeRequest(1, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });
    const web = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const docs = { projectId: "p2" as ProjectId, repository: "acme/docs", number: 1 };
    yield* service.preview(web);
    yield* service.preview(docs);
    yield* service.preview({ ...web, host: "github.com" });
    assert.deepStrictEqual(reads, ["acme/web", "acme/docs"]);
    yield* service.refreshAfterTurn(web.projectId);
    yield* service.preview(web);
    yield* service.preview(docs);
    assert.deepStrictEqual(reads, ["acme/web", "acme/docs", "acme/web"]);
  }),
);

it.effect("uses full detail for hosts without a narrow preview", () =>
  Effect.gen(function* () {
    let reads = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/w",
          repository: "acme/web",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getChangeRequest: () =>
            Effect.sync(() => {
              reads += 1;
              return hostedChangeRequest("Description");
            }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const preview = yield* service.preview(ref);
    assert.strictEqual(preview.title, "Change request 1");
    assert.strictEqual(reads, 1);
    assert.ok(!("body" in preview));
  }),
);

it.effect("reports each host's actions with its summary, so rows can offer them unread", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/repo",
          repository: "acme/web",
          provider: SourceControlProviderKind.make("bitbucket"),
          host: "bitbucket.org",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("bitbucket"), {
          capabilities: {
            ...fakePullRequestProvider(SourceControlProviderKind.make("bitbucket")).capabilities,
            actions: ["merge", "close"],
          },
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(result.providers[0]?.actions, ["merge", "close"]);
  }),
);

it.effect("refines unknown self-hosted GitLab projects before listing merge requests", () =>
  Effect.gen(function* () {
    let refinementCalls = 0;
    const selfHosted = project({
      id: "p1",
      title: "self-hosted",
      workspaceRoot: "/gitlab",
      repository: "group/project",
      provider: SourceControlProviderKind.make("unknown"),
      host: "code.example.test",
    });
    const service = yield* makeService({
      projects: [
        selfHosted,
        { ...selfHosted, id: "p2" as ProjectId, workspaceRoot: "/gitlab-worktree" },
      ],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("gitlab"))],
      resolveHandle: ({ context }) => {
        refinementCalls += 1;
        assert.strictEqual(context?.remoteUrl, "https://code.example.test/group/project.git");
        return Effect.succeed({
          context: {
            ...context!,
            provider: { ...context!.provider, kind: SourceControlProviderKind.make("gitlab") },
          },
          provider: undefined as never,
        });
      },
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(refinementCalls, 1);
    assert.strictEqual(result.providers[0]?.host, "code.example.test");
    assert.strictEqual(result.providers[0]?.kind, "gitlab");
  }),
);

it.effect("asks for a whole page of a host, and for the reader's own size when given one", () =>
  Effect.gen(function* () {
    const limits: number[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) => {
            limits.push(input.limit);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
        }),
      ],
    });

    yield* service.list({ state: "open" });
    yield* service.list({ state: "open", limit: 10 });

    assert.deepStrictEqual(limits, [99, 10]);
  }),
);

it.effect("offers no continuation for a host that cannot be carried on from", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: true,
              continues: false,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.isTrue(result.truncated);
    assert.deepStrictEqual(result.nextCursors, {});
  }),
);

it.effect("reads only the repositories it was asked to carry on with", () =>
  Effect.gen(function* () {
    const listed: string[] = [];
    const cursors: Array<unknown> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({ id: "p2", title: "web", workspaceRoot: "/b", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) => {
            listed.push(input.repository);
            cursors.push(input.cursor);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
        }),
      ],
    });

    const result = yield* service.list({
      state: "open",
      cursors: { "github.com acme/web": "2026-07-02T00:00:00Z|99|7" },
    });

    assert.deepStrictEqual(listed, ["acme/web"]);
    assert.deepStrictEqual(cursors, [
      { updatedBefore: "2026-07-02T00:00:00Z", delivered: 99, seenAt: [7], resumeAfter: undefined },
    ]);
    assert.strictEqual(result.providers.length, 1);
  }),
);

it.effect("refuses a continuation it did not issue, before asking any host anything", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () => Effect.die("should not be read"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.list({ state: "open", cursors: { "github.com pingdotgg/t3code": "yesterday" } }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.strictEqual(
      error.message,
      "Pull request operation list failed: The list could not be carried on from where it left off.",
    );
  }),
);

it.effect("lists every host that has an implementation", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/b",
          repository: "group/sub/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-01T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: (input) =>
            input.repository === "group/sub/project"
              ? Effect.succeed({
                  items: [changeRequest(2, "2026-07-05T00:00:00Z")],
                  truncated: false,
                  continues: true,
                })
              : Effect.die("wrong repository identity"),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(
      result.entries.map((entry) => [entry.provider, entry.number]),
      [
        ["gitlab", 2],
        ["github", 1],
      ],
    );
  }),
);

it.effect("narrows the listing to one host when asked", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/b",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () => Effect.die("should not be read"),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(2, "2026-07-05T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open", host: "gitlab.com" });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.provider),
      ["gitlab"],
    );
  }),
);

it.effect("keeps one host listed when another is not set up", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/b",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-01T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getViewer: () =>
            Effect.fail(unusable(SourceControlProviderKind.make("gitlab"), "missing-tool")),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.provider),
      ["github"],
    );
    assert.deepStrictEqual(
      result.providers.map((summary) => [summary.kind, summary.configured]),
      [
        ["github", true],
        ["gitlab", false],
      ],
    );
  }),
);

it.effect("fails as unavailable only when no host can be read", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.fail(unusable(SourceControlProviderKind.make("github"), "missing-tool")),
        }),
      ],
    });

    const error = yield* service.list({ state: "open" }).pipe(Effect.flip);

    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    assert.strictEqual(
      error._tag === "PullRequestUnavailableError" ? error.reason : null,
      "cli-missing",
    );
  }),
);

it.effect("hands the host the strategy an armed merge was asked for", () =>
  Effect.gen(function* () {
    let ranWith: { readonly action: string; readonly mergeMethod?: string } | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "enable-auto-merge", "disable-auto-merge"],
            mergeMethods: ["merge", "squash"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["merge", "enable-auto-merge", "disable-auto-merge"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: true,
            }),
          runAction: (input) => {
            ranWith = {
              action: input.action,
              ...(input.mergeMethod === undefined ? {} : { mergeMethod: input.mergeMethod }),
            };
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    yield* service.runAction({ ...reference, action: "enable-auto-merge", mergeMethod: "squash" });
    assert.deepStrictEqual(ranWith, { action: "enable-auto-merge", mergeMethod: "squash" });

    yield* service.runAction({ ...reference, action: "disable-auto-merge" });
    assert.deepStrictEqual(ranWith, { action: "disable-auto-merge" });
  }),
);

it.effect("refuses an auto-merge the host never claimed, without asking it", () =>
  Effect.gen(function* () {
    let ran = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          runAction: () => {
            ran = true;
            return Effect.void;
          },
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.runAction({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        action: "enable-auto-merge",
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.isFalse(ran);
  }),
);

it.effect("refuses to resolve a conversation this viewer may not, without asking the host", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["merge", "ready", "draft", "close", "reopen"],
              comment: true,
              resolve: false,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: true,
            }),
          setThreadResolution: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.setThreadResolution({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        threadId: "t1",
        resolved: true,
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "to resolve a review conversation.");
  }),
);

it.effect("asks nobody what the viewer may do when the host cannot do it at all", () =>
  Effect.gen(function* () {
    let asked = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getViewerPermissions: () => {
            asked = true;
            return Effect.die("must not be called");
          },
        }),
      ],
    });

    yield* Effect.flip(
      service.runAction({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        action: "reopen",
      }),
    );

    assert.isFalse(asked);
  }),
);

it.effect("refuses a comment on a host that cannot post one", () =>
  Effect.gen(function* () {
    let posted = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: false,
            comment: false,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          comment: () => {
            posted = true;
            return Effect.void;
          },
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.comment({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        body: "Looks good.",
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.isFalse(posted);
  }),
);

it.effect("reports repositories on a host that could not be read", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
        project({
          id: "p2",
          title: "enterprise",
          workspaceRoot: "/enterprise",
          repository: "acme/api",
          host: "github.acme.dev",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: (input) =>
            input.cwd === "/cloud"
              ? Effect.succeed("bilal")
              : Effect.fail(unusable(SourceControlProviderKind.make("github"), "unauthenticated")),
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.strictEqual(result.entries.length, 1);
    assert.deepStrictEqual(
      result.errors.map((error) => error.projectId),
      ["p2"],
    );
  }),
);

it.effect("does not fall back to full detail when checks are unsupported", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/repo", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.die("Unexpected full detail read"),
        }),
      ],
    });
    assert.isNull(
      yield* service.checks({ projectId: "p1" as ProjectId, repository: "acme/web", number: 1 }),
    );
  }),
);

it.effect("uses a manual rate limit to pause later reads", () =>
  Effect.gen(function* () {
    let listCalls = 0;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "cloud", workspaceRoot: "/cloud", repository: "acme/web" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.sync(() => {
              listCalls += 1;
              return { items: [], truncated: false, continues: true };
            }),
          runAction: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "runAction",
                reason: "rate-limited",
                detail: "GitHub API rate limit exceeded.",
              }),
            ),
        }),
      ],
    });

    yield* Effect.flip(
      service.runAction({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        action: "close",
      }),
    );
    const error = yield* Effect.flip(service.list({ state: "open", involvement: "all" }));

    assert.strictEqual(listCalls, 0);
    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("flags a review request for the viewer but not on their own change request", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                { ...changeRequest(1, "2026-07-02T00:00:00Z"), reviewRequestLogins: ["Bilal"] },
                {
                  ...changeRequest(2, "2026-07-02T00:00:00Z"),
                  author: { login: "bilal", name: null, avatarUrl: null },
                  reviewRequestLogins: ["bilal"],
                },
              ],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.viewerReviewRequested),
      [true, false],
    );
  }),
);

it.effect("caches stack membership separately from action details", () =>
  Effect.gen(function* () {
    const reads: Array<boolean> = [];
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestStack: (input) =>
            Effect.sync(() => {
              reads.push(input.includeDetails === true);
              return {
                id: "9",
                number: 3,
                url: "https://github.com/acme/web/stacks/3",
                base: "main",
                layers: [
                  {
                    number: 7,
                    headBranch: "a",
                    state: "open" as const,
                    ...(input.includeDetails ? { title: "First layer", headSha: "abc" } : {}),
                  },
                ],
              };
            }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 7 };
    yield* service.stack(reference, { includeDetails: false });
    yield* service.stack(reference, { includeDetails: false });
    const detail = yield* service.stack(reference);
    yield* service.stack(reference);
    assert.deepStrictEqual(reads, [false, true]);
    assert.strictEqual(detail?.layers[0]?.headSha, "abc");
    yield* service.invalidate({ reference });
    yield* service.stack(reference, { includeDetails: false });
    yield* service.stack(reference);
    assert.deepStrictEqual(reads, [false, true, false, true]);
  }),
);

it.effect("reads a host-native stack through the provider and null where it has none", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestStack: () =>
            Effect.succeed({
              id: "9",
              number: 3,
              url: "https://github.com/acme/web/stacks/3",
              base: "main",
              layers: [
                { number: 7, headBranch: "a", state: "open" as const },
                { number: 8, headBranch: "b", state: "open" as const },
              ],
            }),
        }),
      ],
    });

    const stack = yield* service.stack({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 7,
    });
    assert.deepStrictEqual(
      stack?.layers.map((layer) => layer.number),
      [7, 8],
    );

    const withoutStacks = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });
    assert.isNull(
      yield* withoutStacks.stack({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 7,
      }),
    );
  }),
);

it.effect.each([
  ["github.com", "github"],
  ["bitbucket.org", "bitbucket"],
  ["codeberg.org", "forgejo"],
] as const)("reads linked PR summaries and stacks on %s without a checkout", ([host, kind]) =>
  Effect.gen(function* () {
    const seen: Array<{ cwd: string; repository: string; host: string }> = [];
    const service = yield* makeService({
      projects: [project({ id: "inbox", title: "Inbox", workspaceRoot: "/home/alex" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make(kind), {
          readsPublicHostWithoutCheckout: true,
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push({ cwd: input.cwd, repository: input.repository, host: input.host });
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
          getChangeRequestStack: (input) =>
            Effect.sync(() => {
              seen.push({ cwd: input.cwd, repository: input.repository, host: input.host });
              return null;
            }),
        }),
      ],
    });
    const reference = {
      projectId: "inbox" as ProjectId,
      host,
      repository: "acme/api",
      number: 7,
    };
    const summary = yield* service.summary(reference, { recoverTransientFailure: false });
    const stack = yield* service.stack(reference, { includeDetails: false });
    assert.strictEqual(summary.title, "Change request 7");
    assert.strictEqual(summary.state, "open");
    assert.strictEqual(summary.projectId, reference.projectId);
    assert.strictEqual(stack, null);
    assert.deepStrictEqual(seen, [
      { cwd: "/home/alex", repository: "acme/api", host },
      { cwd: "/home/alex", repository: "acme/api", host },
    ]);
  }),
);

it.effect("refuses a public host reference without a selected project directory", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });
    const error = yield* service
      .summary(
        {
          projectId: "missing" as ProjectId,
          host: "github.com",
          repository: "acme/api",
          number: 7,
        },
        { recoverTransientFailure: false },
      )
      .pipe(Effect.flip);
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
  }),
);

it.effect(
  "requires a checkout for GitLab because its adapter does not explicitly target the host",
  () =>
    Effect.gen(function* () {
      const service = yield* makeService({
        projects: [project({ id: "inbox", title: "Inbox", workspaceRoot: "/home/alex" })],
        providers: [fakePullRequestProvider(SourceControlProviderKind.make("gitlab"))],
      });
      const error = yield* service
        .summary(
          {
            projectId: "inbox" as ProjectId,
            host: "gitlab.com",
            repository: "acme/api",
            number: 7,
          },
          { recoverTransientFailure: false },
        )
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "PullRequestUnavailableError");
    }),
);

it.effect("refuses a hosted reference when its provider is unavailable", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "frontend", title: "web", workspaceRoot: "/web", repository: "acme/web" }),
      ],
      providers: [fakePullRequestProvider(SourceControlProviderKind.make("github"))],
    });

    const error = yield* service
      .summary(
        {
          projectId: "frontend" as ProjectId,
          host: "gitlab.com",
          repository: "acme/api",
          number: 7,
        },
        { recoverTransientFailure: false },
      )
      .pipe(Effect.flip);

    assert.strictEqual(error._tag, "PullRequestUnavailableError");
  }),
);

it.effect("refuses a diff on a host that cannot produce one", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on azure",
          workspaceRoot: "/a",
          repository: "org/project",
          provider: SourceControlProviderKind.make("azure-devops"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("azure-devops"), {
          capabilities: {
            diff: false,
            comment: true,
            actions: ["merge", "close"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getDiff: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* service
      .diff({ projectId: "p1" as ProjectId, repository: "org/project", number: 1 })
      .pipe(Effect.flip);

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("rejects an empty comment before reaching the host", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          comment: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* service
      .comment({
        projectId: "p1" as ProjectId,
        repository: "pingdotgg/t3code",
        number: 1,
        body: "   ",
      })
      .pipe(Effect.flip);

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("refuses a verdict the host never claimed, without asking the provider", () =>
  Effect.gen(function* () {
    let submitted = false;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            review: {
              inlineComment: true,
              reply: true,
              resolve: true,
              verdicts: ["comment", "approve"],
            },
            reviewers: FULL_REVIEWERS,
          },
          submitReview: () => {
            submitted = true;
            return Effect.void;
          },
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.submitReview({
        projectId: "p1" as ProjectId,
        repository: "group/project",
        number: 1,
        verdict: "request-changes",
        body: "no",
        comments: [],
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.isFalse(submitted);
  }),
);

it.effect("refuses line comments on a host that takes only a summary", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            review: { inlineComment: false, reply: false, resolve: false, verdicts: ["comment"] },
            reviewers: FULL_REVIEWERS,
          },
          submitReview: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.submitReview({
        projectId: "p1" as ProjectId,
        repository: "pingdotgg/t3code",
        number: 1,
        verdict: "comment",
        body: "",
        comments: [{ path: "src/a.ts", position: { kind: "added", newLine: 1 }, body: "nit" }],
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect(
  "refuses a review with neither a summary nor a comment, but lets an approval through",
  () =>
    Effect.gen(function* () {
      let approved = false;
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "t3code",
            workspaceRoot: "/a",
            repository: "pingdotgg/t3code",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            submitReview: () => {
              approved = true;
              return Effect.void;
            },
          }),
        ],
      });
      const reference = {
        projectId: "p1" as ProjectId,
        repository: "pingdotgg/t3code",
        number: 1,
      };

      const error = yield* Effect.flip(
        service.submitReview({ ...reference, verdict: "comment", body: "   ", comments: [] }),
      );
      assert.strictEqual(error._tag, "PullRequestOperationError");

      yield* service.submitReview({ ...reference, verdict: "approve", body: "", comments: [] });
      assert.isTrue(approved);
    }),
);

it.effect("refuses to resolve a conversation on a host that cannot", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            review: { inlineComment: true, reply: false, resolve: false, verdicts: ["comment"] },
            reviewers: FULL_REVIEWERS,
          },
          setThreadResolution: () => Effect.die("must not be called"),
          replyToThread: () => Effect.die("must not be called"),
        }),
      ],
    });
    const reference = {
      projectId: "p1" as ProjectId,
      repository: "pingdotgg/t3code",
      number: 1,
    };

    const resolveError = yield* Effect.flip(
      service.setThreadResolution({ ...reference, threadId: "t1", resolved: true }),
    );
    const replyError = yield* Effect.flip(
      service.replyToThread({ ...reference, threadId: "t1", body: "hi" }),
    );

    assert.strictEqual(resolveError._tag, "PullRequestOperationError");
    assert.strictEqual(replyError._tag, "PullRequestOperationError");
  }),
);

it.effect("refuses to react on a host with no reactions", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: false,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          setReaction: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.setReaction({
        projectId: "p1" as ProjectId,
        repository: "pingdotgg/t3code",
        number: 1,
        content: "heart",
        reacted: true,
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("refuses to react on a host whose capabilities omit reactions entirely", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          setReaction: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.setReaction({
        projectId: "p1" as ProjectId,
        repository: "pingdotgg/t3code",
        number: 1,
        content: "heart",
        reacted: true,
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("passes a reaction through with its subject id on a host that has them", () =>
  Effect.gen(function* () {
    let received: {
      readonly subjectId: string | undefined;
      readonly content: string;
      readonly reacted: boolean;
    } | null = null;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          setReaction: (input) => {
            received = {
              subjectId: input.subjectId,
              content: input.content,
              reacted: input.reacted,
            };
            return Effect.void;
          },
        }),
      ],
    });

    yield* service.setReaction({
      projectId: "p1" as ProjectId,
      repository: "pingdotgg/t3code",
      number: 1,
      subjectId: "IC_1",
      content: "heart",
      reacted: true,
    });

    assert.deepStrictEqual(received, { subjectId: "IC_1", content: "heart", reacted: true });
  }),
);

it.effect("invalidates the cached activity after reacting, like the other mutations", () =>
  Effect.gen(function* () {
    let activityCalls = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestActivity: () => {
            activityCalls += 1;
            return Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            });
          },
        }),
      ],
    });

    yield* service.refreshAfterTurn(reference.projectId);
    const previousRefresh = Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes));
    yield* service.activity(reference);
    assert.strictEqual(activityCalls, 1);

    yield* service.setReaction({ ...reference, content: "heart", reacted: true });
    assert.isAbove(
      Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes)),
      previousRefresh,
    );
    yield* service.activity(reference);

    assert.strictEqual(activityCalls, 2);
  }),
);

it.effect("refuses an empty reply before it reaches the host", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          replyToThread: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.replyToThread({
        projectId: "p1" as ProjectId,
        repository: "pingdotgg/t3code",
        number: 1,
        threadId: "t1",
        body: "   ",
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
  }),
);

it.effect("refuses a merge strategy the host does not offer", () =>
  Effect.gen(function* () {
    let ranWith: string | null = null;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge", "squash"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getChangeRequestSummary: () => Effect.succeed(changeRequest(1, "2026-07-02T00:00:00Z")),
          runAction: (input) => {
            ranWith = input.mergeMethod ?? "merge";
            return Effect.void;
          },
        }),
      ],
    });
    const reference = {
      projectId: "p1" as ProjectId,
      repository: "pingdotgg/t3code",
      number: 1,
    };

    const error = yield* Effect.flip(
      service.runAction({ ...reference, action: "merge", mergeMethod: "rebase" }),
    );
    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.strictEqual(ranWith, null);

    yield* service.runAction({ ...reference, action: "merge", mergeMethod: "squash" });
    assert.strictEqual(ranWith, "squash");
  }),
);

it.effect("hands the provider the host its repository lives on", () =>
  Effect.gen(function* () {
    const hosts: string[] = [];
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "enterprise",
          workspaceRoot: "/a",
          repository: "acme/web",
          host: "github.acme.dev",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) => {
            hosts.push(input.host);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
        }),
      ],
    });

    yield* service.list({ state: "open" });

    assert.deepStrictEqual(hosts, ["github.acme.dev"]);
  }),
);

it.effect("asks every host the reader's search, rather than filtering what came back", () =>
  Effect.gen(function* () {
    const asked: Array<string | undefined> = [];
    const listing = (input: { readonly query?: string | undefined }) => {
      asked.push(input.query);
      return Effect.succeed({ items: [], truncated: false, continues: true });
    };
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
        project({
          id: "p2",
          title: "on gitlab",
          workspaceRoot: "/b",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: listing,
        }),
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: listing,
        }),
      ],
    });

    yield* service.list({ state: "open", query: "pull requests page" });

    assert.deepStrictEqual(asked, ["pull requests page", "pull requests page"]);
  }),
);

it.effect("asks for no search when the reader has typed nothing", () =>
  Effect.gen(function* () {
    const asked: Array<string | undefined> = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: (input) => {
            asked.push(input.query);
            return Effect.succeed({ items: [], truncated: false, continues: true });
          },
        }),
      ],
    });

    yield* service.list({ state: "open" });

    assert.deepStrictEqual(asked, [undefined]);
  }),
);

it.effect("asks another checkout who is signed in when the first one cannot answer", () =>
  Effect.gen(function* () {
    const asked: string[] = [];
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "t3code (stale worktree)",
          workspaceRoot: "/gone",
          repository: "pingdotgg/t3code",
        }),
        project({
          id: "p2",
          title: "t3code",
          workspaceRoot: "/healthy",
          repository: "pingdotgg/t3code",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: (input) => {
            asked.push(input.cwd);
            return input.cwd === "/gone"
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "getViewer",
                    reason: "failed",
                    detail: "not a git repository",
                  }),
                )
              : Effect.succeed("bilal");
          },
          listChangeRequests: () =>
            Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(asked, ["/gone", "/healthy"]);
    assert.strictEqual(result.entries.length, 1);
    assert.strictEqual(result.providers[0]?.configured, true);
  }),
);

it.effect("refuses to ask for a review on a host that cannot, before any call is made", () =>
  Effect.gen(function* () {
    let asked = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: { request: false, listCandidates: false },
          },
          getViewerPermissions: () => {
            asked = true;
            return Effect.die("must not be called");
          },
          setReviewerRequest: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.requestReviewers({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        reviewers: [{ id: "octocat", kind: "user" }],
        requested: true,
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "cannot ask somebody for a review.");
    assert.isFalse(asked);
  }),
);

it.effect("refuses the candidate list on a host that has no such list to give", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: false,
            comment: false,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: false,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: { request: true, listCandidates: false },
          },
          listReviewerCandidates: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.reviewerCandidates({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "cannot say who may review a change request.");
  }),
);

it.effect("keeps the menu from a viewer who may not ask, which is all it is for", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewerPermissions: () =>
            Effect.succeed({
              actions: [],
              comment: true,
              resolve: false,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
            }),
          listReviewerCandidates: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.reviewerCandidates({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
      }),
    );

    assert.include(error.message, "You need write access on this repository to ask for a review.");
  }),
);

it.effect("hands the host's own candidate list back, and asks for it with the change request", () =>
  Effect.gen(function* () {
    let askedFor: number | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listReviewerCandidates: (input) => {
            askedFor = input.number;
            return Effect.succeed({
              candidates: [
                {
                  id: "octocat",
                  kind: "user",
                  login: "octocat",
                  name: null,
                  avatarUrl: null,
                  isRequested: true,
                },
              ],
              truncated: false,
              continues: true,
            });
          },
        }),
      ],
    });

    const list = yield* service.reviewerCandidates({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 4,
    });

    assert.strictEqual(askedFor, 4);
    assert.deepStrictEqual(
      list.candidates.map((candidate) => candidate.login),
      ["octocat"],
    );
  }),
);

it.effect("refuses a label change on a host that has not said it takes one", () =>
  Effect.gen(function* () {
    let changed = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          setLabels: () => {
            changed = true;
            return Effect.void;
          },
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.setLabels({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        labels: ["bug"],
        applied: true,
      }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "cannot change the labels");
    assert.isFalse(changed);
  }),
);

it.effect("refuses a label change this viewer may not make, and says what access it takes", () =>
  Effect.gen(function* () {
    let changed = false;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            ...fakePullRequestProvider(SourceControlProviderKind.make("github")).capabilities,
            labels: true,
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: [],
              comment: true,
              resolve: false,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: false,
              labels: false,
            }),
          listLabelCandidates: () => Effect.die("must not be called"),
          setLabels: () => {
            changed = true;
            return Effect.void;
          },
        }),
      ],
    });

    const listError = yield* Effect.flip(
      service.labelCandidates({ projectId: "p1" as ProjectId, repository: "acme/web", number: 1 }),
    );
    assert.include(listError.message, "You need triage access on this repository");

    const error = yield* Effect.flip(
      service.setLabels({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        labels: ["bug"],
        applied: true,
      }),
    );
    assert.include(error.message, "You need triage access on this repository");
    assert.isFalse(changed);
  }),
);

it.effect("hands a label change to the host, and reads the labels back for the menu", () =>
  Effect.gen(function* () {
    let received: { labels: ReadonlyArray<string>; applied: boolean } | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            ...fakePullRequestProvider(SourceControlProviderKind.make("github")).capabilities,
            labels: true,
          },
          listLabelCandidates: () =>
            Effect.succeed({
              candidates: [{ name: "bug", color: null, description: null, isApplied: false }],
              truncated: false,
            }),
          setLabels: (input) => {
            received = { labels: input.labels, applied: input.applied };
            return Effect.void;
          },
        }),
      ],
    });

    const list = yield* service.labelCandidates({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 4,
    });
    assert.deepStrictEqual(
      list.candidates.map((label) => label.name),
      ["bug"],
    );

    yield* service.setLabels({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 4,
      labels: ["bug"],
      applied: false,
    });
    assert.deepStrictEqual(received, { labels: ["bug"], applied: false });
  }),
);

it.effect("answers a repeated listing from cache, and concurrent readers share one request", () =>
  Effect.gen(function* () {
    let hostCalls = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () => {
            hostCalls += 1;
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: false,
            });
          },
        }),
      ],
    });

    yield* Effect.all([service.list({ state: "open" }), service.list({ state: "open" })], {
      concurrency: "unbounded",
    });
    yield* service.list({ state: "open" });
    assert.strictEqual(hostCalls, 1);

    yield* service.list({ state: "all" });
    assert.strictEqual(hostCalls, 2);
  }),
);

it.effect("uses five host reads for the normal indexed-repository page workflow", () =>
  Effect.gen(function* () {
    let viewerCalls = 0;
    let searchCalls = 0;
    let fallbackCalls = 0;
    let statsCalls = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () =>
            Effect.sync(() => {
              viewerCalls += 1;
              return "bilal";
            }),
          listChangeRequestsAcross: (input) =>
            Effect.sync(() => {
              searchCalls += 1;
              return {
                items:
                  input.involvement === "all"
                    ? [batchedChangeRequest(1, "acme/web", "2026-07-02T00:00:00Z")]
                    : [],
                truncated: false,
              };
            }),
          listChangeRequests: () =>
            Effect.sync(() => {
              fallbackCalls += 1;
              return { items: [], truncated: false, continues: true };
            }),
          listChangeRequestStats: () =>
            Effect.sync(() => {
              statsCalls += 1;
              return [{ repository: "acme/web", number: 1, additions: 3, deletions: 1 }];
            }),
        }),
      ],
    });

    const baseline = yield* service.list({ state: "open", involvement: "all" });
    yield* Effect.all(
      [
        service.list({ state: "open", involvement: "authored" }),
        service.list({ state: "open", involvement: "reviewing" }),
      ],
      { concurrency: "unbounded" },
    );
    yield* service.listStats({
      refs: baseline.entries.map(({ projectId, repository, number }) => ({
        projectId,
        repository,
        number,
      })),
    });

    assert.deepStrictEqual(
      { viewerCalls, searchCalls, fallbackCalls, statsCalls },
      { viewerCalls: 1, searchCalls: 3, fallbackCalls: 0, statsCalls: 1 },
    );
  }),
);

it.effect("returns the refreshed listing on the first read after its cache expires", () =>
  Effect.gen(function* () {
    let hostCalls = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: () => {
            hostCalls += 1;
            return Effect.succeed({
              items: [changeRequest(hostCalls, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: false,
            });
          },
        }),
      ],
    });

    const first = yield* service.list({ state: "open" });
    assert.deepStrictEqual(
      first.entries.map((entry) => entry.number),
      [1],
    );

    yield* TestClock.adjust("31 seconds");
    const refreshed = yield* service.list({ state: "open" });

    assert.strictEqual(hostCalls, 2);
    assert.deepStrictEqual(
      refreshed.entries.map((entry) => entry.number),
      [2],
    );
  }),
);

it.effect("keeps unrelated PRs warm after a mutation, explicit refresh, and project turn", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: (input) =>
            Effect.sync(() => {
              calls.push(`${input.repository}/${input.number}`);
              return { ...hostedChangeRequest("body"), number: input.number };
            }),
        }),
      ],
    });
    const refs = [
      { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 },
      { projectId: "p1" as ProjectId, repository: "acme/web", number: 2 },
      { projectId: "p2" as ProjectId, repository: "acme/docs", number: 3 },
    ];
    const readAll = Effect.forEach(refs, (ref) => service.summary({ ...ref, allowStale: false }));
    yield* readAll;
    yield* service.invalidate({ reference: { ...refs[0]!, host: "github.com" } });
    yield* readAll;
    assert.deepStrictEqual(calls, ["acme/web/1", "acme/web/2", "acme/docs/3", "acme/web/1"]);
    yield* service.comment({ ...refs[0]!, body: "hello" });
    yield* readAll;
    assert.deepStrictEqual(calls.slice(4), ["acme/web/1"]);
    yield* service.refreshAfterTurn("p1" as ProjectId);
    yield* readAll;
    assert.deepStrictEqual(calls.slice(5), ["acme/web/1", "acme/web/2"]);
  }),
);

it.effect(
  "keeps matching PR numbers on different hosts separate and refreshes the serving project",
  () =>
    Effect.gen(function* () {
      const hosts: string[] = [];
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "public", workspaceRoot: "/a", repository: "acme/web" }),
          project({
            id: "p2",
            title: "enterprise",
            workspaceRoot: "/b",
            repository: "acme/web",
            host: "enterprise.test",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: (input) =>
              Effect.sync(() => {
                hosts.push(input.host);
                return hostedChangeRequest("body");
              }),
          }),
        ],
      });
      const own = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const other = { ...own, host: "enterprise.test" };
      const readBoth = Effect.all([service.summary(own), service.summary(other)]);
      yield* readBoth;
      yield* service.invalidate({ reference: { ...own, host: "github.com" } });
      yield* readBoth;
      assert.deepStrictEqual(hosts, ["github.com", "enterprise.test", "github.com"]);
      yield* service.invalidate({ reference: own });
      yield* readBoth;
      assert.deepStrictEqual(hosts.slice(3), ["github.com"]);
      yield* service.refreshAfterTurn("p2" as ProjectId);
      yield* readBoth;
      assert.deepStrictEqual(hosts.slice(4), ["enterprise.test"]);
    }),
);

it.effect("explicit and turn invalidations make the next listing ask the host again", () =>
  Effect.gen(function* () {
    let hostCalls = 0;
    let viewerCalls = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () => {
            viewerCalls += 1;
            return Effect.succeed("bilal");
          },
          listChangeRequests: () => {
            hostCalls += 1;
            return Effect.succeed({ items: [], truncated: false, continues: false });
          },
        }),
      ],
    });

    yield* service.list({ state: "open" });
    yield* service.invalidate({});
    yield* service.list({ state: "open" });
    assert.strictEqual(hostCalls, 2);
    assert.strictEqual(viewerCalls, 2);

    yield* service.invalidate({ reference });
    yield* service.list({ state: "open" });
    assert.strictEqual(hostCalls, 2);
    yield* service.refreshAfterTurn("p1" as ProjectId, { pushed: true });
    const refresh = Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes));
    yield* service.list({ state: "open" });
    assert.isAbove(refresh, 0);
    assert.strictEqual(hostCalls, 3);
  }),
);

it.effect("explicit invalidation refreshes origin readers after a routed host mutation", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let state: "open" | "closed" = "open";
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequestSummary: () =>
              Effect.succeed({ ...changeRequest(1, "2026-09-16T00:00:00.000Z"), state }),
          }),
        ],
      });
      yield* service.refreshAfterTurn(reference.projectId);
      let revision = Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes));
      yield* service.invalidate({ reference });
      assert.strictEqual(
        Option.getOrThrow(yield* Stream.runHead(service.subscribeRefreshes)),
        revision,
      );
      assert.strictEqual((yield* service.summary(reference)).state, "open");

      for (const nextState of ["closed", "open"] as const) {
        const refreshed = yield* service.subscribeRefreshes.pipe(
          Stream.drop(1),
          Stream.take(1),
          Stream.mapEffect((nextRevision) =>
            service
              .summary(reference)
              .pipe(Effect.map((summary) => ({ revision: nextRevision, state: summary.state }))),
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        state = nextState;
        yield* service.invalidate({ reference }, { notifyReaders: true });
        const result = Option.getOrThrow(yield* Fiber.join(refreshed));
        assert.strictEqual(result.state, nextState);
        assert.isAbove(result.revision, revision);
        revision = result.revision;
      }
    }),
  ),
);

it.effect("does not cache a failed listing", () =>
  Effect.gen(function* () {
    let hostCalls = 0;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getViewer: () => {
            hostCalls += 1;
            return hostCalls === 1 ? Effect.fail(requestFailed) : Effect.succeed("bilal");
          },
        }),
      ],
    });

    const error = yield* Effect.flip(service.list({ state: "open" }));
    assert.strictEqual(error._tag, "PullRequestOperationError");
    const second = yield* service.list({ state: "open" });
    assert.strictEqual(hostCalls, 2);
    assert.strictEqual(second.providers[0]?.configured, true);
  }),
);

it.effect("reads the repositories one at a time when the search itself fails", () =>
  Effect.gen(function* () {
    const separately: string[] = [];
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequests: ({ repository }) => {
            separately.push(repository);
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: true,
            });
          },
          listChangeRequestsAcross: () => Effect.fail(requestFailed),
        }),
      ],
    });

    const result = yield* service.list({ state: "open" });

    assert.deepStrictEqual(separately.toSorted(), ["acme/docs", "acme/web"]);
    assert.deepStrictEqual(result.errors, []);
    assert.strictEqual(result.entries.length, 2);
  }),
);

it.effect(
  "reuses counts across overlapping pages until expiry, explicit invalidation, or a reference changes",
  () =>
    Effect.gen(function* () {
      const asked: number[][] = [];
      const ref = (number: number) => ({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number,
      });
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequestStats: (input) => {
              asked.push(input.changeRequests.map((ref) => ref.number));
              return Effect.succeed(
                input.changeRequests.map((ref) => ({ ...ref, additions: 12, deletions: 3 })),
              );
            },
          }),
        ],
      });

      yield* service.listStats({ refs: [ref(1), ref(2)] });
      const overlapping = yield* service.listStats({ refs: [ref(2), ref(3)] });
      assert.deepStrictEqual(
        overlapping.stats.map((stat) => stat.number),
        [2, 3],
      );
      yield* service.listStats({ refs: [ref(1), ref(2), ref(3)] });
      assert.deepStrictEqual(asked, [[1, 2], [3]]);

      yield* service.invalidate({ reference: ref(2) });
      yield* service.listStats({ refs: [ref(1), ref(2), ref(3)] });
      assert.deepStrictEqual(asked, [[1, 2], [3], [2]]);

      yield* TestClock.adjust("61 seconds");
      yield* service.listStats({ refs: [ref(1), ref(2), ref(3)] });
      assert.deepStrictEqual(asked, [[1, 2], [3], [2], [1, 2, 3]]);

      yield* service.refreshAfterTurn("p1" as ProjectId);
      yield* service.listStats({ refs: [ref(1)] });
      assert.deepStrictEqual(asked, [[1, 2], [3], [2], [1, 2, 3], [1]]);

      yield* service.invalidate({});
      yield* service.listStats({ refs: [ref(1)] });
      assert.deepStrictEqual(asked, [[1, 2], [3], [2], [1, 2, 3], [1], [1]]);
    }),
);

it.effect("keeps the rows when the line counts cannot be read", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          listChangeRequestStats: () => Effect.fail(requestFailed),
        }),
      ],
    });

    const result = yield* service.listStats({
      refs: [{ projectId: "p1" as ProjectId, repository: "acme/web", number: 1 }],
    });

    assert.deepStrictEqual(result.stats, []);
  }),
);

it.effect(
  "serves core detail without waiting for activity, and shares activity between clients",
  () =>
    Effect.gen(function* () {
      let coreCalls = 0;
      let activityCalls = 0;
      let statsCalls = 0;
      const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            listChangeRequestStats: () => {
              statsCalls += 1;
              return Effect.succeed([]);
            },
            getChangeRequest: () => {
              coreCalls += 1;
              return Effect.succeed({
                ...changeRequest(1, "2026-07-02T00:00:00Z"),
                body: "Ready before the conversation",
                changedFiles: 2,
                mergedAt: null,
                closedAt: null,
                reviewers: [],
                checks: [],
                mergeCapabilities: { merge: true, squash: true, rebase: true },
                viewerPermissions: {
                  actions: ["merge"],
                  comment: true,
                  resolve: true,
                  verdicts: ["comment", "approve", "request-changes"],
                  requestReviewers: true,
                },
              });
            },
            getChangeRequestActivity: () => {
              activityCalls += 1;
              return Effect.succeed({
                comments: [],
                commentCount: 0,
                commentsTruncated: true,
                reviewThreadsTruncated: true,
                reviewThreads: [],
                commits: [],
              });
            },
          }),
        ],
      });

      const core = yield* service.detail(reference);
      assert.strictEqual(core.body, "Ready before the conversation");
      assert.strictEqual(coreCalls, 1);
      assert.strictEqual(activityCalls, 0);

      const counts = yield* service.listStats({ refs: [reference] });
      assert.strictEqual(statsCalls, 0);
      assert.deepStrictEqual(counts.stats, [
        {
          ...reference,
          host: "github.com",
          additions: core.additions,
          deletions: core.deletions,
        },
      ]);

      const activities = yield* Effect.all(
        [service.activity(reference), service.activity(reference)],
        {
          concurrency: 2,
        },
      );
      assert.strictEqual(activityCalls, 1);
      assert.isTrue(activities.every((activity) => activity.reviewThreadsTruncated === true));

      yield* service.invalidate({ reference });
      yield* service.activity(reference);
      assert.strictEqual(activityCalls, 2);
    }),
);

it.effect("shares linked summaries and reuses them for display without asking the host again", () =>
  Effect.gen(function* () {
    let calls = 0;
    let failing = false;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.sync(() => {
              calls += 1;
              return failing;
            }).pipe(
              Effect.tap(() => Effect.yieldNow),
              Effect.flatMap((shouldFail) =>
                shouldFail
                  ? Effect.fail(
                      new PullRequestProviderError({
                        provider: SourceControlProviderKind.make("github"),
                        operation: "getChangeRequestSummary",
                        reason: "failed",
                        detail: "HTTP 504",
                      }),
                    )
                  : Effect.succeed(changeRequest(1, "2026-07-02T00:00:00Z")),
              ),
            ),
        }),
      ],
    });

    yield* Effect.all(
      [
        service.summary(reference, { recoverTransientFailure: false }),
        service.summary(reference, { recoverTransientFailure: false }),
      ],
      { concurrency: "unbounded" },
    );
    assert.strictEqual(calls, 1);

    yield* TestClock.adjust("61 seconds");
    failing = true;
    const strict = yield* Effect.flip(service.summary({ ...reference, allowStale: false }));
    assert.strictEqual(strict._tag, "PullRequestOperationError");

    const stale = yield* service.summary(reference);
    assert.strictEqual(stale.updatedAt, "2026-07-02T00:00:00Z");
    assert.strictEqual(calls, 2);

    yield* service.invalidate({ reference });
    const invalidated = yield* Effect.flip(service.summary(reference));
    assert.strictEqual(invalidated._tag, "PullRequestOperationError");
  }),
);

it.effect("answers a known pull request immediately while the host refreshes", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    let calls = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.gen(function* () {
              calls += 1;
              if (calls > 1) yield* Deferred.await(gate);
              return hostedChangeRequest("cached body", 4);
            }),
        }),
      ],
    });

    const first = yield* service.detail(reference);
    assert.strictEqual(first.body, "cached body");
    assert.strictEqual(first.additions, 4);

    yield* TestClock.adjust("61 seconds");
    const second = yield* service.detail(reference);
    assert.strictEqual(second.body, "cached body");
    assert.strictEqual(second.additions, 4);
    yield* Effect.yieldNow;
    assert.strictEqual(calls, 2);
  }),
);

it.effect("does not ask the host again for a linked summary it already holds", () =>
  Effect.gen(function* () {
    let calls = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequestSummary: () =>
            Effect.sync(() => {
              calls += 1;
              return changeRequest(1, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });

    const first = yield* service.summary(reference);
    assert.strictEqual(first.title, "Change request 1");
    yield* TestClock.adjust("61 seconds");
    const second = yield* service.summary(reference);
    assert.strictEqual(second.title, "Change request 1");
    assert.strictEqual(calls, 1);
  }),
);

it.effect("announces state a detail read sees first or newly", () =>
  Effect.gen(function* () {
    let detail = {
      state: "open" as "open" | "closed" | "merged",
      updatedAt: "2026-07-02T00:00:00Z",
    };
    let summaryState: "open" | "merged" = "open";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("body"), ...detail }),
          getChangeRequestSummary: () =>
            Effect.succeed({
              ...changeRequest(1, "2026-07-04T00:00:00Z"),
              state: summaryState,
            }),
        }),
      ],
    });
    const announced: Array<string> = [];
    yield* Stream.runForEach(yield* service.subscribeStateChanges, (key) =>
      Effect.sync(() => announced.push(`${key.host}/${key.repository}#${key.number}`)),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    const readDetail = Effect.gen(function* () {
      yield* service.invalidate({ reference });
      yield* service.detail(reference);
      yield* Effect.yieldNow;
    });

    yield* readDetail;
    yield* readDetail;
    assert.deepStrictEqual(announced, ["github.com/acme/web#1"]);

    detail = { state: "closed", updatedAt: "2026-07-03T00:00:00Z" };
    yield* readDetail;
    assert.strictEqual(announced.length, 2);

    summaryState = "merged";
    yield* service.summary(reference, { recoverTransientFailure: false });
    yield* Effect.yieldNow;
    assert.strictEqual(announced.length, 2);
    detail = { state: "merged", updatedAt: "2026-07-04T00:00:00Z" };
    yield* readDetail;
    assert.strictEqual(announced.length, 3);

    detail = { state: "open", updatedAt: "2026-07-03T00:00:00Z" };
    yield* readDetail;
    assert.strictEqual(announced.length, 3);
  }),
);

it.effect("announces a reported state without trusting it", () =>
  Effect.gen(function* () {
    let detail = { state: "open" as "open" | "closed", updatedAt: "2026-07-02T00:00:00Z" };
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.succeed({ ...hostedChangeRequest("body"), ...detail }),
        }),
      ],
    });
    const announced: Array<string> = [];
    yield* Stream.runForEach(yield* service.subscribeStateChanges, (key) =>
      Effect.sync(() => announced.push(`${key.host}/${key.repository}#${key.number}`)),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    const note = (state: "open" | "closed" | "merged") =>
      service.reportState({ reference, state }).pipe(Effect.andThen(Effect.yieldNow));
    const readDetail = Effect.gen(function* () {
      yield* service.invalidate({ reference });
      yield* service.detail(reference);
      yield* Effect.yieldNow;
    });

    yield* readDetail;
    yield* note("closed");
    yield* note("closed");
    assert.strictEqual(announced.length, 2);
    yield* TestClock.adjust("5 minutes");
    yield* note("closed");
    assert.strictEqual(announced.length, 3);

    yield* note("open");
    assert.strictEqual(announced.length, 4);

    yield* note("merged");
    detail = { state: "closed", updatedAt: "2026-07-03T00:00:00Z" };
    yield* readDetail;
    assert.strictEqual(announced.length, 6);
  }),
);

it.effect("does not let a still-cached detail overwrite a fresher linked summary", () =>
  Effect.gen(function* () {
    let summaryTitle = "old title";
    let summaryState: "open" | "merged" = "open";
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => Effect.succeed(hostedChangeRequest("old body", 4)),
          getChangeRequestSummary: () =>
            Effect.succeed({
              ...changeRequest(1, "2026-07-02T00:00:00Z"),
              title: summaryTitle,
              state: summaryState,
            }),
        }),
      ],
    });

    const first = yield* service.detail(reference);
    assert.strictEqual(first.title, "Change request 1");

    summaryTitle = "merged title";
    summaryState = "merged";
    const settled = yield* service.summary(reference, { recoverTransientFailure: false });
    assert.strictEqual(settled.state, "merged");

    const cached = yield* service.detail(reference);
    assert.strictEqual(cached.title, "Change request 1");
    yield* Effect.yieldNow;

    const display = yield* service.summary(reference);
    assert.strictEqual(display.title, "merged title");
    assert.strictEqual(display.state, "merged");
  }),
);

it.effect("tells the client when the host has no pull request under that number", () =>
  Effect.gen(function* () {
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 121 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("github"),
                operation: "getChangeRequest",
                reason: "not-found",
                detail: "Pull request not found. Check the PR number or URL and try again.",
              }),
            ),
        }),
      ],
    });

    const error = yield* Effect.flip(service.detail(reference));

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.strictEqual(error._tag === "PullRequestOperationError" && error.reason, "not-found");
  }),
);

it.effect("keeps recent detail on a transient refresh failure but not after invalidation", () =>
  Effect.gen(function* () {
    let failing = false;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () =>
            failing
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "getChangeRequest",
                    reason: "failed",
                    detail: "spawn gh EAGAIN",
                  }),
                )
              : Effect.succeed({
                  ...changeRequest(1, "2026-07-02T00:00:00Z"),
                  body: "last good body",
                  changedFiles: 2,
                  mergedAt: null,
                  closedAt: null,
                  reviewers: [],
                  checks: [],
                  mergeCapabilities: { merge: true, squash: true, rebase: true },
                  viewerPermissions: {
                    actions: ["merge"],
                    comment: true,
                    resolve: true,
                    verdicts: ["comment", "approve", "request-changes"],
                    requestReviewers: true,
                  },
                }),
        }),
      ],
    });

    yield* service.detail(reference);
    yield* TestClock.adjust("61 seconds");
    failing = true;
    const strict = yield* Effect.flip(service.detail({ ...reference, allowStale: false }));
    assert.strictEqual(strict._tag, "PullRequestOperationError");
    const stale = yield* service.detail(reference);
    assert.strictEqual(stale.body, "last good body");

    yield* service.invalidate({ reference });
    const invalidated = yield* Effect.flip(service.detail(reference));
    assert.strictEqual(invalidated._tag, "PullRequestOperationError");
  }),
);

it.effect("carries an armed auto-merge through to the detail, and silence as silence", () =>
  Effect.gen(function* () {
    const detailWith = (autoMergeEnabled: boolean | undefined) =>
      Effect.gen(function* () {
        const service = yield* makeService({
          projects: [
            project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          ],
          providers: [
            fakePullRequestProvider(SourceControlProviderKind.make("github"), {
              getChangeRequest: () =>
                Effect.succeed({
                  ...changeRequest(1, "2026-07-02T00:00:00Z"),
                  body: "",
                  changedFiles: 0,
                  mergedAt: null,
                  closedAt: null,
                  reviewers: [],
                  checks: [],
                  mergeCapabilities: { merge: true, squash: true, rebase: true },
                  viewerPermissions: {
                    actions: ["merge"],
                    comment: true,
                    resolve: true,
                    verdicts: ["comment", "approve", "request-changes"],
                    requestReviewers: true,
                  },
                  ...(autoMergeEnabled === undefined ? {} : { autoMergeEnabled }),
                }),
            }),
          ],
        });
        return yield* service.detail({
          projectId: "p1" as ProjectId,
          repository: "acme/web",
          number: 1,
        });
      });

    assert.strictEqual((yield* detailWith(true)).autoMergeEnabled, true);
    assert.strictEqual((yield* detailWith(false)).autoMergeEnabled, false);
    assert.isUndefined((yield* detailWith(undefined)).autoMergeEnabled);
  }),
);

it.effect("narrows the rows of a host that ignored the filters it was handed", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                { ...changeRequest(1, "2026-07-02T00:00:00Z"), isDraft: true },
                changeRequest(2, "2026-07-01T00:00:00Z"),
              ],
              truncated: false,
              continues: false,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open", filters: { draft: "hide" } });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [2],
    );
  }),
);

it.effect('resolves an author filter of "me" to the viewer before narrowing a host\'s rows', () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "web",
          workspaceRoot: "/a",
          repository: "acme/web",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          listChangeRequests: () =>
            Effect.succeed({
              items: [
                changeRequest(1, "2026-07-02T00:00:00Z"),
                {
                  ...changeRequest(2, "2026-07-01T00:00:00Z"),
                  author: { login: "bilal", name: null, avatarUrl: null },
                },
              ],
              truncated: false,
              continues: false,
            }),
        }),
      ],
    });

    const result = yield* service.list({ state: "open", filters: { author: "me" } });

    assert.deepStrictEqual(
      result.entries.map((entry) => entry.number),
      [2],
    );
  }),
);

it.effect("refuses to merge a target branch into a source branch on a host that only rebases", () =>
  Effect.gen(function* () {
    let taken = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge", "close", "update-branch"],
            mergeMethods: ["merge"],
            updateMethods: ["rebase"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getViewerPermissions: () =>
            Effect.succeed({
              actions: ["close", "update-branch"],
              comment: true,
              resolve: true,
              verdicts: ["comment"],
              requestReviewers: false,
              updateMethods: ["rebase"],
            }),
          runAction: () => {
            taken += 1;
            return Effect.void;
          },
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "group/project", number: 1 };

    const error = yield* Effect.flip(
      service.runAction({ ...reference, action: "update-branch", updateMethod: "merge" }),
    );
    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.strictEqual(taken, 0);

    yield* service.runAction({ ...reference, action: "update-branch", updateMethod: "rebase" });
    assert.strictEqual(taken, 1);
  }),
);

it.effect("sends only the words a rewrite carries", () =>
  Effect.gen(function* () {
    const received: Array<{ title?: string | undefined; body?: string | undefined }> = [];
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          updateChangeRequest: (input) => {
            received.push({ title: input.title, body: input.body });
            return Effect.void;
          },
        }),
      ],
    });

    yield* service.update({ ...reference, title: "A better title" });
    yield* service.update({ ...reference, body: "" });
    yield* service.update({ ...reference, title: "Both", body: "at once" });

    assert.deepStrictEqual(received, [
      { title: "A better title", body: undefined },
      { title: undefined, body: "" },
      { title: "Both", body: "at once" },
    ]);
  }),
);

it.effect("refuses a rewrite that changes nothing, before any call is made", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          updateChangeRequest: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.update({ projectId: "p1" as ProjectId, repository: "acme/web", number: 1 }),
    );

    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.include(error.message, "Nothing was changed.");
  }),
);

it.effect("refuses to rewrite anything on a host that never claimed it", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          updateChangeRequest: () => Effect.die("must not be called"),
          updateComment: () => Effect.die("must not be called"),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };

    const rewriteRefused = yield* Effect.flip(service.update({ ...reference, title: "New" }));
    const commentRefused = yield* Effect.flip(
      service.updateComment({
        ...reference,
        commentId: "IC_1",
        kind: "issue-comment",
        body: "New",
      }),
    );

    assert.include(rewriteRefused.message, "cannot rewrite a change request.");
    assert.include(commentRefused.message, "cannot rewrite a comment.");
  }),
);

it.effect("passes a rewritten remark through with the id and kind it arrived under", () =>
  Effect.gen(function* () {
    let received: { id: string; kind: string; body: string } | null = null;
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          updateComment: (input) => {
            received = { id: input.commentId, kind: input.kind, body: input.body };
            return Effect.void;
          },
        }),
      ],
    });

    yield* service.updateComment({
      projectId: "p1" as ProjectId,
      repository: "acme/web",
      number: 1,
      commentId: "PRRC_1",
      kind: "review-comment",
      body: "Second thoughts",
    });

    assert.deepStrictEqual(received, {
      id: "PRRC_1",
      kind: "review-comment",
      body: "Second thoughts",
    });
  }),
);

it.effect("refuses a remark rewritten into nothing but whitespace", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          updateComment: () => Effect.die("must not be called"),
        }),
      ],
    });

    const error = yield* Effect.flip(
      service.updateComment({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        commentId: "IC_1",
        kind: "issue-comment",
        body: "   \n  ",
      }),
    );

    assert.include(error.message, "A comment cannot be empty.");
  }),
);

it.effect("forgets the cached detail after a rewrite or terminal turn", () =>
  Effect.gen(function* () {
    let coreCalls = 0;
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getChangeRequest: () => {
            coreCalls += 1;
            return Effect.succeed({
              ...changeRequest(1, "2026-07-02T00:00:00Z"),
              body: "",
              changedFiles: 0,
              mergedAt: null,
              closedAt: null,
              reviewers: [],
              checks: [],
              mergeCapabilities: { merge: true, squash: true, rebase: true },
              viewerPermissions: {
                actions: ["merge"],
                comment: true,
                resolve: true,
                verdicts: ["comment", "approve", "request-changes"],
                requestReviewers: true,
              },
            });
          },
        }),
      ],
    });

    yield* service.detail(reference);
    yield* service.update({ ...reference, title: "Renamed" });
    yield* service.detail(reference);
    assert.strictEqual(coreCalls, 2);

    yield* service.refreshAfterTurn("p1" as ProjectId);
    yield* service.detail(reference);
    assert.strictEqual(coreCalls, 3);
  }),
);

it.effect("names the signed-in account in the detail, and says nothing where the host cannot", () =>
  Effect.gen(function* () {
    const detailFrom = (provider: PullRequestProviderApi) =>
      Effect.gen(function* () {
        const service = yield* makeService({
          projects: [
            project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          ],
          providers: [provider],
        });
        return yield* service.detail({
          projectId: "p1" as ProjectId,
          repository: "acme/web",
          number: 1,
        });
      });
    const readable = fakePullRequestProvider(SourceControlProviderKind.make("github"), {
      getChangeRequest: () =>
        Effect.succeed({
          ...changeRequest(1, "2026-07-02T00:00:00Z"),
          body: "",
          changedFiles: 0,
          mergedAt: null,
          closedAt: null,
          reviewers: [],
          checks: [],
          mergeCapabilities: { merge: true, squash: true, rebase: true },
          viewerPermissions: {
            actions: ["merge"],
            comment: true,
            resolve: true,
            verdicts: ["comment", "approve", "request-changes"],
            requestReviewers: true,
          },
        }),
    });

    const named = yield* detailFrom(readable);
    const unnamed = yield* detailFrom({
      ...readable,
      getViewer: () =>
        Effect.fail(unusable(SourceControlProviderKind.make("github"), "unauthenticated")),
    });

    assert.strictEqual(named.viewer, "bilal");
    assert.strictEqual(unnamed.viewer, undefined);
  }),
);

it.effect("keeps the diff cached across a file being ticked off", () =>
  Effect.gen(function* () {
    let diffReads = 0;
    let viewedReads = 0;
    let state: "viewed" | "dismissed" = "viewed";
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            viewedFiles: "host",
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getDiff: () => {
            diffReads += 1;
            return Effect.succeed({ patch: "@@", truncated: false, nextCursor: null });
          },
          getFilesViewed: () => {
            viewedReads += 1;
            return Effect.succeed({
              files: [{ path: "src/a.ts", state }],
              truncated: false,
            });
          },
          setFilesViewed: () => Effect.void,
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "pingdotgg/t3code", number: 1 };

    yield* service.diff(reference);
    yield* service.filesViewed(reference);
    yield* service.setFilesViewed({ ...reference, files: [{ path: "src/a.ts", viewed: false }] });
    yield* service.diff(reference);
    yield* service.filesViewed(reference);

    assert.strictEqual(diffReads, 1);
    assert.strictEqual(viewedReads, 2);

    state = "dismissed";
    yield* service.invalidate({ reference, filesViewedOnly: true });
    yield* service.diff(reference);
    assert.deepStrictEqual((yield* service.filesViewed(reference)).files, [
      { path: "src/a.ts", state: "dismissed" },
    ]);
    assert.strictEqual(diffReads, 1);
    assert.strictEqual(viewedReads, 3);
  }),
);

it.effect("returns large diff slices intact without retaining them in either cache", () =>
  Effect.gen(function* () {
    let reads = 0;
    const patch = "\u{1f4bb}".repeat(9 * 1024 * 1024);
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          ...activityListing("a".repeat(40)),
          getDiff: () =>
            Effect.sync(() => {
              reads += 1;
              return { patch, truncated: false, nextCursor: "2" };
            }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    for (const input of [
      reference,
      { ...reference, cursor: "2" },
      { ...reference, commit: "a".repeat(40) },
    ]) {
      const before = reads;
      assert.deepStrictEqual(yield* service.diff(input), {
        patch,
        truncated: false,
        nextCursor: "2",
      });
      assert.deepStrictEqual(yield* service.diff(input), {
        patch,
        truncated: false,
        nextCursor: "2",
      });
      assert.strictEqual(reads, before + 2);
    }
  }),
);

it.effect("caches a small replacement after releasing a large diff", () =>
  Effect.gen(function* () {
    let reads = 0;
    const largePatch = "x".repeat(17 * 1024 * 1024);
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getDiff: () =>
            Effect.sync(() => {
              reads += 1;
              return {
                patch: reads === 1 ? largePatch : "@@ small replacement",
                truncated: false,
                nextCursor: null,
              };
            }),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    assert.strictEqual((yield* service.diff(reference)).patch, largePatch);
    assert.strictEqual((yield* service.diff(reference)).patch, "@@ small replacement");
    assert.strictEqual((yield* service.diff(reference)).patch, "@@ small replacement");
    assert.strictEqual(reads, 2);
  }),
);

it.effect("releases an expired diff nobody reads again", () =>
  Effect.gen(function* () {
    NodeV8.setFlagsFromString("--expose-gc");
    const collect = NodeVM.runInNewContext("gc") as () => void;
    const settle = Effect.promise(async () => {
      // A weak reference keeps its target for the rest of the job that created it.
      // WeakRef liveness lasts to the next event-loop job; this tests GC, not an effect milestone.
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests
      await new Promise((resolve) => setImmediate(resolve));
      collect();
    });
    const service = yield* makeService({
      projects: [project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          ...activityListing("a".repeat(40)),
          getDiff: () => Effect.sync(() => ({ patch: "@@", truncated: false, nextCursor: null })),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "acme/web", number: 1 };
    const read = (input: Parameters<typeof service.diff>[0]) =>
      Effect.map(service.diff(input), (result) => new WeakRef(result));
    const page = yield* read(reference);
    const commit = yield* read({ ...reference, commit: "a".repeat(40) });

    yield* TestClock.adjust("9 minutes");
    yield* settle;
    assert.isDefined(page.deref());
    assert.isDefined(commit.deref());

    yield* TestClock.adjust("2 minutes");
    yield* settle;
    assert.isUndefined(page.deref());
    assert.isUndefined(commit.deref());
  }),
);

it.effect("holds what a whole-change answer carried, so the next tick reads nothing", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const head = new Map([
      ["src/a.ts", "blob-a"],
      ["src/b.ts", "blob-b"],
    ]);
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        {
          ...environmentViewedProvider(head, []),
          getFileRevisions: (input) => {
            asked.push(input.paths);
            return Effect.succeed({ revisions: head, complete: true });
          },
        },
      ],
    });

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/b.ts", viewed: true }],
    });

    assert.deepStrictEqual(asked, [["src/a.ts"]]);
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);
    assert.deepStrictEqual(
      [...marked.files].toSorted((left, right) => left.path.localeCompare(right.path)),
      [
        { path: "src/a.ts", state: "viewed" },
        { path: "src/b.ts", state: "viewed" },
      ],
    );

    yield* TestClock.adjust("2 minutes");
    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/b.ts", viewed: true }],
    });
    assert.deepStrictEqual(asked, [["src/a.ts"], ["src/b.ts"]]);
  }),
);

it.effect("reads the marks without asking the host what the head has every time", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const service = yield* environmentViewedService(new Map([["src/a.ts", "blob-a"]]), asked);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    yield* TestClock.adjust("20 seconds");
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(marked.files, [{ path: "src/a.ts", state: "viewed" }]);
    assert.deepStrictEqual(asked, [["src/a.ts"]]);
  }),
);

it.effect("answers the marks from what it last heard while it asks the host again", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const revisions = new Map([["src/a.ts", "blob-a"]]);
    const service = yield* environmentViewedService(revisions, asked);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    revisions.set("src/a.ts", "blob-a-again");
    yield* TestClock.adjust("90 seconds");
    const held = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(held.files, [{ path: "src/a.ts", state: "viewed" }]);
    assert.strictEqual(asked.length, 2);

    yield* TestClock.adjust("20 seconds");
    const caught = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(caught.files, [{ path: "src/a.ts", state: "dismissed" }]);
    assert.strictEqual(asked.length, 2);
  }),
);

it.effect("asks the host about a file it has not been asked about before", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const service = yield* environmentViewedService(
      new Map([
        ["src/a.ts", "blob-a"],
        ["src/b.ts", "blob-b"],
      ]),
      asked,
    );

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    yield* TestClock.adjust("20 seconds");
    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/b.ts", viewed: true }],
    });
    yield* TestClock.adjust("20 seconds");
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(
      [...marked.files].toSorted((left, right) => left.path.localeCompare(right.path)),
      [
        { path: "src/a.ts", state: "viewed" },
        { path: "src/b.ts", state: "viewed" },
      ],
    );
    assert.deepStrictEqual(asked, [["src/a.ts"], ["src/b.ts"]]);
  }),
);

it.effect("does not let a press about one file keep another file's version alive", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const revisions = new Map([
      ["src/a.ts", "blob-a"],
      ["src/b.ts", "blob-b"],
    ]);
    const service = yield* environmentViewedService(revisions, asked);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    yield* TestClock.adjust("40 seconds");
    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/b.ts", viewed: true }],
    });
    assert.deepStrictEqual(asked, [["src/a.ts"], ["src/b.ts"]]);

    revisions.set("src/a.ts", "blob-a-again");
    yield* TestClock.adjust("30 seconds");
    yield* service.filesViewed(GITLAB_REFERENCE);
    assert.strictEqual(asked.length, 3);

    yield* TestClock.adjust("20 seconds");
    const caught = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(
      [...caught.files].toSorted((left, right) => left.path.localeCompare(right.path)),
      [
        { path: "src/a.ts", state: "dismissed" },
        { path: "src/b.ts", state: "viewed" },
      ],
    );
  }),
);

it.effect("clears a mark again when the file is put back", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const service = yield* environmentViewedService(new Map([["src/a.ts", "blob-a"]]), asked);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: false }],
    });
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(marked.files, []);
    assert.deepStrictEqual(asked, [["src/a.ts"]]);
  }),
);

it.effect("keeps a file cleared that the press could not learn a version for", () =>
  Effect.gen(function* () {
    const revisions = new Map([["src/past-the-cut.ts", "blob-b"]]);
    const unreadable = new Set(["src/past-the-cut.ts"]);
    const service = yield* environmentViewedService(revisions, [], unreadable);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/past-the-cut.ts", viewed: true }],
    });
    unreadable.delete("src/past-the-cut.ts");
    yield* service.invalidate({ reference: GITLAB_REFERENCE });

    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/past-the-cut.ts", state: "viewed" },
    ]);
  }),
);

it.effect("keeps the version it last heard when a later read of the head stops short", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const revisions = new Map([["src/a.ts", "blob-a"]]);
    const unreadable = new Set<string>();
    const service = yield* environmentViewedService(revisions, asked, unreadable);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    revisions.set("src/a.ts", "blob-a-again");
    yield* service.invalidate({ reference: GITLAB_REFERENCE });
    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "dismissed" },
    ]);

    unreadable.add("src/a.ts");
    yield* TestClock.adjust("90 seconds");
    yield* service.filesViewed(GITLAB_REFERENCE);
    yield* TestClock.adjust("20 seconds");

    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "dismissed" },
    ]);
  }),
);

it.effect("re-asks what the head has of a marked file after a whole-workspace refresh", () =>
  Effect.gen(function* () {
    const revisions = new Map([["src/a.ts", "blob-a"]]);
    const service = yield* environmentViewedService(revisions, []);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    revisions.set("src/a.ts", "blob-a-again");
    yield* service.invalidate({});

    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "dismissed" },
    ]);
  }),
);

it.effect("still reports its own marks when the host will not say what the head has", () =>
  Effect.gen(function* () {
    let answering = true;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          capabilities: {
            diff: true,
            comment: true,
            actions: ["merge"],
            mergeMethods: ["merge"],
            search: true,
            reactions: true,
            viewedFiles: "environment",
            review: FULL_REVIEW,
            reviewers: FULL_REVIEWERS,
          },
          getFilesViewed: () => Effect.die("the host keeps no marks of its own"),
          setFilesViewed: () => Effect.die("the host keeps no marks of its own"),
          getFileRevisions: (input) =>
            answering
              ? Effect.succeed({
                  revisions: new Map(input.paths.map((path) => [path, "blob-a"] as const)),
                })
              : Effect.fail(requestFailed),
        }),
      ],
    });

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    answering = false;
    yield* service.invalidate({ reference: GITLAB_REFERENCE });

    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "viewed" },
    ]);
  }),
);

it.effect("bounds the paths one change request's held revisions carry", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const service = yield* environmentViewedService(new Map(), asked);
    const batch = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({
        path: `${prefix}/${String(index).padStart(4, "0")}.ts`,
        viewed: true,
      }));
    const press = (prefix: string, count: number) =>
      service.setFilesViewed({ ...GITLAB_REFERENCE, files: batch(prefix, count) });

    yield* press("a", MAX_FILE_REVISION_PATHS / 2);
    yield* press("b", MAX_FILE_REVISION_PATHS / 2);
    yield* press("c", 1);
    const pressed = asked.length;

    yield* service.filesViewed(GITLAB_REFERENCE);

    assert.strictEqual(asked.length, pressed + 1);
    assert.ok(asked.at(-1)?.includes("a/0000.ts"));
  }),
);

it.effect("keeps the marked paths when a whole-change answer is wider than the cap", () =>
  Effect.gen(function* () {
    const head = new Map<string, string>(
      Array.from(
        { length: MAX_FILE_REVISION_PATHS + 178 },
        (_, index) =>
          [`src/f${String(index).padStart(4, "0")}.ts`, `blob-${String(index)}`] as const,
      ),
    );
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        {
          ...environmentViewedProvider(head, []),
          getFileRevisions: () => Effect.succeed({ revisions: head, complete: true }),
        },
      ],
    });
    const ticked = ["src/f0000.ts", "src/f0500.ts"];

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: ticked.map((path) => ({ path, viewed: true })),
    });
    for (const path of ticked) head.set(path, "blob-moved");
    yield* TestClock.adjust("11 minutes");
    const marked = yield* service.filesViewed(GITLAB_REFERENCE);

    assert.deepStrictEqual(
      [...marked.files].toSorted((left, right) => left.path.localeCompare(right.path)),
      [
        { path: "src/f0000.ts", state: "dismissed" },
        { path: "src/f0500.ts", state: "dismissed" },
      ],
    );
  }),
);

it.effect("keeps the change request being ticked through, not the one pressed first", () =>
  Effect.gen(function* () {
    const asked: Array<ReadonlyArray<string>> = [];
    const service = yield* environmentViewedService(new Map([["src/a.ts", "blob-a"]]), asked);
    const press = (number: number) =>
      service.setFilesViewed({
        ...GITLAB_REFERENCE,
        number,
        files: [{ path: "src/a.ts", viewed: true }],
      });

    yield* press(1);
    for (let filled = 0; filled < FILE_REVISIONS_CACHE_CAPACITY; filled += 1) {
      yield* press(2 + filled);
      yield* press(1);
    }

    assert.strictEqual(asked.length, 1 + FILE_REVISIONS_CACHE_CAPACITY);
  }),
);

it.effect("puts a listing and a press for one host on a single viewer lookup", () =>
  Effect.gen(function* () {
    let viewerLookups = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        {
          ...environmentViewedProvider(new Map([["src/a.ts", "blob-a"]]), []),
          getViewer: () =>
            Effect.gen(function* () {
              viewerLookups += 1;
              yield* Effect.yieldNow;
              return "bilal";
            }),
        },
      ],
    });

    yield* Effect.all([service.list({ state: "open" }), service.filesViewed(GITLAB_REFERENCE)], {
      concurrency: 2,
    });

    assert.strictEqual(viewerLookups, 1);
  }),
);

it.effect("records a press while the host is backing off", () =>
  Effect.gen(function* () {
    let viewerLookups = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        {
          ...environmentViewedProvider(new Map([["src/a.ts", "blob-a"]]), []),
          getViewer: () =>
            Effect.sync(() => {
              viewerLookups += 1;
              return "bilal";
            }),
          getFileRevisions: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("gitlab"),
                operation: "getFileRevisions",
                reason: "rate-limited",
                detail: "API rate limit exceeded.",
                retryAt: 60 * 60 * 1_000,
              }),
            ),
        },
      ],
    });

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    yield* TestClock.adjust("11 minutes");
    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/b.ts", viewed: true }],
    });

    assert.deepStrictEqual(
      [...(yield* service.filesViewed(GITLAB_REFERENCE)).files].toSorted((left, right) =>
        left.path.localeCompare(right.path),
      ),
      [
        { path: "src/a.ts", state: "viewed" },
        { path: "src/b.ts", state: "viewed" },
      ],
    );
    assert.strictEqual(viewerLookups, 2);
  }),
);

it.effect("asks who is reading through a pause only for the press that is waiting on it", () =>
  Effect.gen(function* () {
    let viewerLookups = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        {
          ...environmentViewedProvider(new Map([["src/a.ts", "blob-a"]]), []),
          getViewer: () =>
            Effect.sync(() => {
              viewerLookups += 1;
              return "bilal";
            }),
          listChangeRequests: () =>
            Effect.succeed({ items: [], truncated: false, continues: true }),
          getFileRevisions: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("gitlab"),
                operation: "getFileRevisions",
                reason: "rate-limited",
                detail: "API rate limit exceeded.",
                retryAt: 60 * 60 * 1_000,
              }),
            ),
        },
      ],
    });

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    assert.strictEqual(viewerLookups, 1);
    yield* TestClock.adjust("11 minutes");

    const listed = yield* Effect.flip(service.list({ state: "open", involvement: "all" }));
    assert.strictEqual(listed._tag, "PullRequestOperationError");
    assert.strictEqual(viewerLookups, 1);

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/b.ts", viewed: true }],
    });
    assert.strictEqual(viewerLookups, 2);
  }),
);

it.effect("does not ask a paused host who is reading again after the ask failed", () =>
  Effect.gen(function* () {
    let viewerLookups = 0;
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        {
          ...environmentViewedProvider(new Map([["src/a.ts", "blob-a"]]), []),
          getViewer: () =>
            Effect.suspend(() => {
              viewerLookups += 1;
              return Effect.fail(
                new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("gitlab"),
                  operation: "getViewer",
                  reason: "failed",
                  detail: "glab exited with status 1",
                }),
              );
            }),
          listChangeRequests: () =>
            Effect.succeed({ items: [], truncated: false, continues: true }),
          runAction: () =>
            Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("gitlab"),
                operation: "runAction",
                reason: "rate-limited",
                detail: "API rate limit exceeded.",
                retryAt: 60 * 60 * 1_000,
              }),
            ),
        },
      ],
    });

    yield* Effect.flip(service.filesViewed(GITLAB_REFERENCE));
    assert.strictEqual(viewerLookups, 1);
    yield* Effect.flip(service.runAction({ ...GITLAB_REFERENCE, action: "merge" }));

    yield* Effect.flip(service.list({ state: "open", involvement: "all" }));
    yield* TestClock.adjust("11 minutes");
    yield* Effect.flip(service.list({ state: "open", involvement: "all" }));
    assert.strictEqual(viewerLookups, 1);
  }),
);

it.effect("refuses the marks when the host could not be asked who is reading", () =>
  Effect.gen(function* () {
    let answering = true;
    const service = yield* environmentViewedServiceWithViewer(
      new Map([["src/a.ts", "blob-a"]]),
      () =>
        answering
          ? Effect.succeed("bilal")
          : Effect.fail(
              new PullRequestProviderError({
                provider: SourceControlProviderKind.make("gitlab"),
                operation: "getViewer",
                reason: "failed",
                detail: "glab exited with status 1",
              }),
            ),
    );

    yield* service.setFilesViewed({
      ...GITLAB_REFERENCE,
      files: [{ path: "src/a.ts", viewed: true }],
    });
    answering = false;
    yield* TestClock.adjust("11 minutes");

    const read = yield* Effect.flip(service.filesViewed(GITLAB_REFERENCE));
    const write = yield* Effect.flip(
      service.setFilesViewed({
        ...GITLAB_REFERENCE,
        files: [{ path: "src/b.ts", viewed: true }],
      }),
    );
    assert.strictEqual(read._tag, "PullRequestOperationError");
    assert.strictEqual(write._tag, "PullRequestOperationError");

    answering = true;
    assert.deepStrictEqual((yield* service.filesViewed(GITLAB_REFERENCE)).files, [
      { path: "src/a.ts", state: "viewed" },
    ]);
  }),
);

it.effect("refuses to track viewed files on a host that does not", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({
          id: "p1",
          title: "on gitlab",
          workspaceRoot: "/a",
          repository: "group/project",
          provider: SourceControlProviderKind.make("gitlab"),
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("gitlab"), {
          getFilesViewed: () => Effect.die("must not be called"),
          setFilesViewed: () => Effect.die("must not be called"),
        }),
      ],
    });
    const reference = { projectId: "p1" as ProjectId, repository: "group/project", number: 1 };

    const read = yield* Effect.flip(service.filesViewed(reference));
    const write = yield* Effect.flip(
      service.setFilesViewed({ ...reference, files: [{ path: "a.ts", viewed: true }] }),
    );

    assert.strictEqual(read._tag, "PullRequestOperationError");
    assert.strictEqual(write._tag, "PullRequestOperationError");
  }),
);

it.effect.each([
  { action: "merge", environmentValue: true, projectValue: false, expected: false },
  { action: "merge", environmentValue: false, projectValue: true, expected: true },
  { action: "merge", environmentValue: true, projectValue: undefined, expected: true },
  { action: "merge", environmentValue: false, projectValue: undefined, expected: false },
  { action: "enable-auto-merge", environmentValue: true, projectValue: false, expected: false },
  { action: "enable-auto-merge", environmentValue: false, projectValue: true, expected: true },
  { action: "enable-auto-merge", environmentValue: true, projectValue: undefined, expected: true },
] as const)(
  "resolves agent credits for $action with environment=$environmentValue and project=$projectValue",
  ({ action, environmentValue, projectValue, expected }) =>
    Effect.gen(function* () {
      const calls: boolean[] = [];
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/w", repository: "acme/web" }),
        ],
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          removeAgentCreditsOnMerge: environmentValue,
          projectSettingsOverrides:
            projectValue === undefined
              ? {}
              : {
                  ["p1" as ProjectId]: { removeAgentCreditsOnMerge: projectValue },
                },
        },
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            mergeMessageRewrite: (message) => message,
            capabilities: {
              ...fakePullRequestProvider(SourceControlProviderKind.make("github")).capabilities,
              actions: ["merge", "enable-auto-merge"],
            },
            getChangeRequestSummary: () => Effect.succeed(changeRequest(1, "2026-07-02T00:00:00Z")),
            getViewerPermissions: () =>
              Effect.succeed({
                actions: ["merge", "enable-auto-merge"],
                comment: true,
                resolve: true,
                verdicts: ["comment"],
                requestReviewers: false,
              }),
            runAction: (input) =>
              Effect.sync(() => {
                calls.push(input.removeAgentCreditsOnMerge === true);
              }),
          }),
        ],
      });
      yield* service.runAction({
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        action,
      });
      assert.deepStrictEqual(calls, [expected]);
    }),
);

it.effect("checks expanded files against a diff too large to cache without fetching it again", () =>
  Effect.gen(function* () {
    let diffReads = 0;
    const filler = `+${"x".repeat(300 * 1024)}`;
    const service = yield* makeService({
      projects: [
        project({ id: "p1", title: "t3code", workspaceRoot: "/a", repository: "pingdotgg/t3code" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getDiff: () =>
            Effect.sync(() => {
              diffReads += 1;
              return {
                patch: ["a.ts", "b.ts"]
                  .flatMap((name) => [
                    `diff --git a/${name} b/${name}`,
                    `--- a/${name}`,
                    `+++ b/${name}`,
                    "@@ -0,0 +1 @@",
                    filler,
                  ])
                  .join("\n"),
                truncated: false,
                nextCursor: null,
              };
            }),
          getDiffFileContents: () => Effect.succeed({ oldContents: "old", newContents: "new" }),
        }),
      ],
    });
    const ref = { projectId: "p1" as ProjectId, repository: "pingdotgg/t3code", number: 1 };
    for (const name of ["a.ts", "b.ts"]) {
      yield* service.diffFileContents({
        ...ref,
        changeType: "change",
        oldPath: name,
        newPath: name,
      });
    }
    assert.strictEqual(diffReads, 1);
  }),
);

it.effect.each(["repository", "batch"] as const)(
  "isolates repository viewers, %s listings, and listing caches by verified credential",
  (listing) =>
    Effect.gen(function* () {
      const account = Context.Reference<string>("test/listingAccount", {
        defaultValue: () => "unverified",
      });
      const selected = new Map([
        ["/personal", "personal"],
        ["/work", "work"],
        ["/work-copy", "work"],
      ]);
      const batches: Array<{ viewer: string; repositories: ReadonlyArray<string> }> = [];
      const read = (input: { viewer: string; repositories: ReadonlyArray<string> }) =>
        Effect.gen(function* () {
          const viewer = yield* account;
          assert.strictEqual(input.viewer, viewer);
          batches.push({ viewer, repositories: input.repositories });
          return {
            items: input.repositories.map((repository) => ({
              ...changeRequest(1, "2026-07-02T00:00:00Z"),
              repository,
              author: { login: viewer, name: null, avatarUrl: null },
            })),
            truncated: false,
            continues: false,
          };
        });
      const service = yield* makeService({
        projects: [
          project({
            id: "personal",
            title: "personal",
            workspaceRoot: "/personal",
            repository: "acme/shared",
          }),
          project({ id: "work", title: "work", workspaceRoot: "/work", repository: "acme/shared" }),
          project({
            id: "copy",
            title: "work copy",
            workspaceRoot: "/work-copy",
            repository: "acme/shared",
          }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getViewer: () =>
              Effect.die("a host-wide viewer must not replace a verified checkout identity"),
            withVerifiedCredential: ({ cwd }, use) =>
              Effect.suspend(() => {
                const viewer = selected.get(cwd)!;
                return use({
                  accountId: `id-${viewer}`,
                  viewer,
                  credentialFingerprint: `token-${viewer}`,
                }).pipe(Effect.provideService(account, viewer));
              }),
            listChangeRequests: (input) =>
              read({ viewer: input.viewer, repositories: [input.repository] }),
            ...(listing === "batch" ? { listChangeRequestsAcross: read } : {}),
          }),
        ],
      });
      const input = {
        state: "open" as const,
        involvement: "authored" as const,
        filters: { author: "me" },
      };
      const first = yield* service.list(input);
      assert.deepStrictEqual(
        first.entries.map((entry) => [
          entry.projectId,
          entry.viewer,
          entry.author?.login,
          entry.expectedAccountId,
        ]),
        [
          ["personal", "personal", "personal", "id-personal"],
          ["work", "work", "work", "id-work"],
        ],
      );
      assert.strictEqual(first.providers.length, 1);
      assert.strictEqual(batches.length, 2);
      yield* service.list(input);
      assert.strictEqual(batches.length, 2);
      selected.set("/personal", "new-personal");
      const switched = yield* service.list(input);
      assert.strictEqual(
        switched.entries.find((entry) => entry.projectId === "personal")?.viewer,
        "new-personal",
      );
      assert.strictEqual(
        switched.entries.find((entry) => entry.projectId === "personal")?.expectedAccountId,
        "id-new-personal",
      );
      assert.ok(!JSON.stringify(switched).includes("token-"));
      assert.strictEqual(batches.length, 4);
    }),
);

it.effect("keeps a failed checkout identity from hiding another account on the same host", () =>
  Effect.gen(function* () {
    const service = yield* makeService({
      projects: [
        project({ id: "bad", title: "bad", workspaceRoot: "/bad", repository: "acme/old" }),
        project({ id: "good", title: "good", workspaceRoot: "/good", repository: "acme/new" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          withVerifiedCredential: ({ cwd }, use) =>
            cwd === "/bad"
              ? Effect.fail(
                  new PullRequestProviderError({
                    provider: SourceControlProviderKind.make("github"),
                    operation: "routeIdentity",
                    reason: "unauthenticated",
                    detail: "The selected account is signed out.",
                  }),
                )
              : use({ accountId: "good", viewer: "good", credentialFingerprint: "good-token" }),
          listChangeRequests: ({ viewer }) => {
            assert.strictEqual(viewer, "good");
            return Effect.succeed({
              items: [changeRequest(1, "2026-07-02T00:00:00Z")],
              truncated: false,
              continues: false,
            });
          },
        }),
      ],
    });
    const result = yield* service.list({ state: "open" });
    assert.deepStrictEqual(
      result.entries.map((entry) => entry.projectId),
      ["good"],
    );
    assert.deepStrictEqual(
      result.errors.map((entry) => entry.projectId),
      ["bad"],
    );
    assert.strictEqual(result.providers[0]?.configured, true);
  }),
);

it.effect("does not reuse locally cached PR content after its checkout account changes", () =>
  Effect.gen(function* () {
    for (const operation of [
      "summary",
      "detail",
      "preview",
      "checks",
      "diff",
      "filesViewed",
    ] as const) {
      let selected = "broad";
      let reads = 0;
      const account = Context.Reference<string>(`test/localAccount/${operation}`, {
        defaultValue: () => "unverified",
      });
      const read = () =>
        Effect.gen(function* () {
          reads++;
          if ((yield* account) !== "broad")
            return yield* new PullRequestProviderError({
              provider: SourceControlProviderKind.make("github"),
              operation,
              reason: "failed",
              detail: "No access.",
            });
          return hostedChangeRequest("private content");
        });
      const service = yield* makeService({
        projects: [
          project({ id: "p", title: "repo", workspaceRoot: "/repo", repository: "acme/private" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            capabilities: {
              ...fakePullRequestProvider(SourceControlProviderKind.make("github")).capabilities,
              viewedFiles: "host",
            },
            withVerifiedCredential: (_, use) =>
              Effect.suspend(() =>
                use({
                  accountId: selected,
                  viewer: selected,
                  credentialFingerprint: selected,
                }).pipe(Effect.provideService(account, selected)),
              ),
            getChangeRequest: read,
            getChangeRequestSummary: read,
            getChangeRequestPreview: read,
            getChangeRequestChecks: read,
            getDiff: () =>
              read().pipe(
                Effect.as({ patch: "private patch", truncated: false, nextCursor: null }),
              ),
            getFilesViewed: () =>
              read().pipe(
                Effect.as({
                  files: [{ path: "private.ts", state: "viewed" as const }],
                  truncated: false,
                }),
              ),
          }),
        ],
      });
      const ref = { projectId: "p" as ProjectId, repository: "acme/private", number: 1 };
      const readOperation = Effect.fnUntraced(function* (allowStale: boolean) {
        yield* service[operation]({ ...ref, allowStale });
      });
      yield* readOperation(true);
      selected = "restricted";
      for (const allowStale of [true, false]) {
        assert.strictEqual(
          (yield* Effect.flip(readOperation(allowStale)))._tag,
          "PullRequestOperationError",
        );
      }
      assert.strictEqual(reads, 3);
    }
  }),
);

it.effect("scopes stats caches and mutations to the verified checkout account", () =>
  Effect.gen(function* () {
    const account = Context.Reference<string>("test/statsAccount", {
      defaultValue: () => "unverified",
    });
    const selected = new Map([
      ["/a", "a"],
      ["/b", "b"],
    ]);
    const statsCalls: string[] = [];
    let actedAs = "";
    const service = yield* makeService({
      projects: [
        project({ id: "a", title: "a", workspaceRoot: "/a", repository: "acme/a" }),
        project({ id: "b", title: "b", workspaceRoot: "/b", repository: "acme/b" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          withVerifiedCredential: ({ cwd }, use) =>
            Effect.suspend(() => {
              const viewer = selected.get(cwd)!;
              return use({ accountId: viewer, viewer, credentialFingerprint: viewer }).pipe(
                Effect.provideService(account, viewer),
              );
            }),
          listChangeRequestStats: ({ cwd, changeRequests }) =>
            Effect.gen(function* () {
              const viewer = yield* account;
              assert.strictEqual(viewer, selected.get(cwd));
              statsCalls.push(viewer);
              return changeRequests.map((ref) => ({
                ...ref,
                additions: viewer === "a" ? 1 : 2,
                deletions: 0,
              }));
            }),
          getViewerPermissions: () =>
            Effect.gen(function* () {
              assert.strictEqual(yield* account, "new-a");
              selected.set("/a", "changed-during-action");
              return {
                actions: ["close"] as const,
                comment: true,
                resolve: true,
                verdicts: ["comment"] as const,
                requestReviewers: true,
              };
            }),
          runAction: () =>
            Effect.gen(function* () {
              actedAs = yield* account;
            }),
        }),
      ],
    });
    const refs = [
      { projectId: "a" as ProjectId, repository: "acme/a", number: 1 },
      { projectId: "b" as ProjectId, repository: "acme/b", number: 1 },
    ];
    const firstStats = (yield* service.listStats({ refs })).stats;
    assert.deepStrictEqual(
      firstStats.map((stat) => [stat.projectId, stat.host, stat.expectedAccountId, stat.additions]),
      [
        ["a", "github.com", "a", 1],
        ["b", "github.com", "b", 2],
      ],
    );
    assert.deepStrictEqual((yield* service.listStats({ refs })).stats, firstStats);
    assert.deepStrictEqual(statsCalls.toSorted(), ["a", "b"]);
    selected.set("/a", "new-a");
    const switchedStats = (yield* service.listStats({ refs })).stats;
    assert.deepStrictEqual(
      switchedStats.map((stat) => [
        stat.projectId,
        stat.host,
        stat.expectedAccountId,
        stat.additions,
      ]),
      [
        ["a", "github.com", "new-a", 2],
        ["b", "github.com", "b", 2],
      ],
    );
    assert.deepStrictEqual(statsCalls.toSorted(), ["a", "b", "new-a"]);
    assert.deepStrictEqual(
      (yield* service.listStats({ refs: [{ ...refs[0]!, expectedAccountId: "a" }] })).stats,
      [],
    );
    yield* service.runAction({ ...refs[0]!, action: "close" });
    assert.strictEqual(actedAs, "new-a");
  }),
);

it.effect.each(["stale-first", "current-first"] as const)(
  "keeps mixed-account stats for one checkout isolated with %s ordering",
  (order) =>
    Effect.gen(function* () {
      const reads: number[][] = [];
      const service = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/web", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            withVerifiedCredential: (_, use) =>
              use({ accountId: "202", viewer: "work", credentialFingerprint: "work-token" }),
            listChangeRequestStats: ({ changeRequests }) =>
              Effect.sync(() => {
                reads.push(changeRequests.map((ref) => ref.number));
                return changeRequests.map((ref) => ({
                  ...ref,
                  additions: ref.number,
                  deletions: 0,
                }));
              }),
          }),
        ],
      });
      const reference = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        host: "github.com",
      };
      const stale = { ...reference, number: 1, expectedAccountId: "101" };
      const current = [
        { ...reference, number: 2, expectedAccountId: "202" },
        { ...reference, number: 3, expectedAccountId: "202" },
      ];
      const refs = order === "stale-first" ? [stale, ...current] : [...current, stale];
      const result = yield* service.listStats({ refs });
      assert.deepStrictEqual(reads, [[2, 3]]);
      assert.deepStrictEqual(
        result.stats,
        current.map((ref) => ({ ...ref, additions: ref.number, deletions: 0 })),
      );
      assert.deepStrictEqual((yield* service.listStats({ refs })).stats, result.stats);
      assert.deepStrictEqual(reads, [[2, 3]]);
    }),
);

it.effect("discovers a requested account across checkouts without exposing project metadata", () =>
  Effect.gen(function* () {
    const probes: Array<{ cwd: string; host: string }> = [];
    const service = yield* makeService({
      projects: [
        project({
          id: "personal",
          title: "private personal title",
          workspaceRoot: "/private/personal",
          repository: "personal/private",
        }),
        project({
          id: "work",
          title: "private work title",
          workspaceRoot: "/private/work",
          repository: "work/private",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getRoutingIdentity: (input) =>
            Effect.sync(() => {
              probes.push(input);
              const accountId = input.cwd === "/private/personal" ? "101" : "202";
              return { accountId, viewer: `viewer-${accountId}` };
            }),
          withVerifiedCredential: (_, use) =>
            use({ accountId: "unused", viewer: "unused", credentialFingerprint: "unused" }),
        }),
      ],
    });
    assert.deepStrictEqual(
      yield* service.routingIdentity({ host: "github.com", expectedAccountId: "202" }),
      {
        host: "github.com",
        provider: "github",
        accountId: "202",
        viewer: "viewer-202",
      },
    );
    assert.deepStrictEqual(probes, [
      { cwd: "/private/personal", host: "github.com" },
      { cwd: "/private/work", host: "github.com" },
    ]);
    assert.strictEqual((yield* service.routingIdentity({ host: "github.com" })).accountId, "101");
    const missing = yield* Effect.flip(
      service.routingIdentity({ host: "github.com", expectedAccountId: "303" }),
    );
    assert.strictEqual(missing._tag, "PullRequestOperationError");
    assert.ok(!missing.message.includes("private"));
  }),
);

it.effect("routes a foreign project through the matching checkout and keeps it pinned", () =>
  Effect.gen(function* () {
    const pinned = Context.Reference<string | null>("test/routedCheckoutAccount", {
      defaultValue: () => null,
    });
    const accounts = new Map([
      ["/personal", "101"],
      ["/work", "202"],
    ]);
    const verified: string[] = [];
    const actions: string[] = [];
    const service = yield* makeService({
      projects: [
        project({
          id: "personal",
          title: "personal",
          workspaceRoot: "/personal",
          repository: "acme/target",
        }),
        project({ id: "work", title: "work", workspaceRoot: "/work", repository: "acme/another" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getRoutingIdentity: ({ cwd }) =>
            Effect.gen(function* () {
              // A real GitHub identity read under a pinned token sees that token's account, so
              // reselecting a checkout after pinning would incorrectly make /personal match.
              const accountId = (yield* pinned) ?? accounts.get(cwd)!;
              return { accountId, viewer: `viewer-${accountId}` };
            }),
          withVerifiedCredential: ({ cwd }, use) =>
            Effect.suspend(() => {
              verified.push(cwd);
              const accountId = accounts.get(cwd)!;
              return use({
                accountId,
                viewer: `viewer-${accountId}`,
                credentialFingerprint: accountId,
              }).pipe(Effect.provideService(pinned, accountId));
            }),
          getViewerPermissions: ({ cwd, repository }) =>
            Effect.gen(function* () {
              assert.strictEqual(cwd, "/work");
              assert.strictEqual(repository, "acme/target");
              assert.strictEqual(yield* pinned, "202");
              accounts.set("/work", "changed-during-operation");
              return {
                actions: ["close"] as const,
                comment: true,
                resolve: true,
                verdicts: ["comment"] as const,
                requestReviewers: true,
              };
            }),
          runAction: ({ cwd, repository }) =>
            Effect.gen(function* () {
              assert.strictEqual(repository, "acme/target");
              assert.strictEqual(yield* pinned, "202");
              actions.push(cwd);
            }),
        }),
      ],
    });
    const ref = {
      projectId: "foreign-project" as ProjectId,
      repository: "acme/target",
      number: 1,
      host: "github.com",
      expectedAccountId: "202",
    };
    yield* service.withRoutingCredential(ref, service.runAction({ ...ref, action: "close" }));
    assert.deepStrictEqual(verified, ["/work"]);
    assert.deepStrictEqual(actions, ["/work"]);
  }),
);

it.effect(
  "rejects missing or mismatched accounts without substituting a selected own checkout",
  () =>
    Effect.gen(function* () {
      let actions = 0;
      const verified: string[] = [];
      const service = yield* makeService({
        projects: [
          project({
            id: "personal",
            title: "personal",
            workspaceRoot: "/personal",
            repository: "acme/target",
          }),
          project({ id: "work", title: "work", workspaceRoot: "/work", repository: "acme/target" }),
        ],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getRoutingIdentity: ({ cwd }) =>
              Effect.succeed({ accountId: cwd === "/personal" ? "101" : "202", viewer: cwd }),
            withVerifiedCredential: ({ cwd }, use) =>
              Effect.suspend(() => {
                verified.push(cwd);
                const accountId = cwd === "/personal" ? "101" : "202";
                return use({ accountId, viewer: accountId, credentialFingerprint: accountId });
              }),
            runAction: () =>
              Effect.sync(() => {
                actions++;
              }),
          }),
        ],
      });
      const own = {
        projectId: "personal" as ProjectId,
        repository: "acme/target",
        number: 1,
        host: "github.com",
        expectedAccountId: "202",
      };
      const action = { ...own, action: "close" as const };
      for (const effect of [
        service.withRoutingCredential(own, service.runAction(action)),
        service.runAction(action),
        service.withRoutingCredential(
          { ...own, projectId: "foreign" as ProjectId, expectedAccountId: "missing" },
          service.runAction(action),
        ),
      ]) {
        const error = yield* Effect.flip(effect);
        assert.strictEqual(error._tag, "PullRequestOperationError");
        if (error._tag === "PullRequestOperationError")
          assert.strictEqual(error.operation, "routeIdentity");
      }
      assert.strictEqual(actions, 0);
      assert.deepStrictEqual(verified, ["/personal", "/personal"]);
    }),
);

it.effect("rechecks the account selected for a foreign checkout before dispatch", () =>
  Effect.gen(function* () {
    let actions = 0;
    const service = yield* makeService({
      projects: [
        project({ id: "work", title: "work", workspaceRoot: "/work", repository: "acme/another" }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getRoutingIdentity: () => Effect.succeed({ accountId: "202", viewer: "work" }),
          withVerifiedCredential: (_, use) =>
            use({ accountId: "changed", viewer: "changed", credentialFingerprint: "changed" }),
          runAction: () =>
            Effect.sync(() => {
              actions++;
            }),
        }),
      ],
    });
    const ref = {
      projectId: "foreign" as ProjectId,
      repository: "acme/target",
      number: 1,
      host: "github.com",
      expectedAccountId: "202",
    };
    const error = yield* Effect.flip(
      service.withRoutingCredential(ref, service.runAction({ ...ref, action: "close" })),
    );
    assert.strictEqual(error._tag, "PullRequestOperationError");
    assert.strictEqual(actions, 0);
  }),
);

it.effect("finds a matching account while an earlier checkout is stalled", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    let interrupted = false;
    const service = yield* makeService({
      projects: [
        project({
          id: "stalled",
          title: "stalled",
          workspaceRoot: "/stalled",
          repository: "acme/one",
        }),
        project({
          id: "healthy",
          title: "healthy",
          workspaceRoot: "/healthy",
          repository: "acme/two",
        }),
      ],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          getRoutingIdentity: ({ cwd }) =>
            cwd === "/stalled"
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      interrupted = true;
                    }),
                  ),
                )
              : Deferred.await(started).pipe(Effect.as({ accountId: "202", viewer: "work" })),
          withVerifiedCredential: (_, use) =>
            use({ accountId: "202", viewer: "work", credentialFingerprint: "202" }),
        }),
      ],
    });
    assert.strictEqual(
      (yield* service.routingIdentity({ host: "github.com", expectedAccountId: "202" })).accountId,
      "202",
    );
    assert.strictEqual(interrupted, true);
  }),
);

it.effect("verifies and isolates expected accounts for linked PRs without a checkout", () =>
  Effect.gen(function* () {
    let accountId = "101";
    const seen: Array<{ cwd: string; repository: string; host: string; accountId: string }> = [];
    const verified: Array<{ cwd: string; host: string; repository?: string }> = [];
    const service = yield* makeService({
      projects: [project({ id: "inbox", title: "Inbox", workspaceRoot: "/home/alex" })],
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          readsPublicHostWithoutCheckout: true,
          withVerifiedCredential: (input, use) =>
            Effect.suspend(() => {
              verified.push(input);
              return use({ accountId, viewer: accountId, credentialFingerprint: accountId });
            }),
          getChangeRequestSummary: (input) =>
            Effect.sync(() => {
              seen.push({
                cwd: input.cwd,
                repository: input.repository,
                host: input.host,
                accountId,
              });
              return { ...changeRequest(7, "2026-07-02T00:00:00Z"), title: accountId };
            }),
        }),
      ],
    });
    const reference = {
      projectId: "inbox" as ProjectId,
      host: "github.com",
      repository: "acme/api",
      number: 7,
      expectedAccountId: "101",
    };
    const read = (ref: typeof reference) =>
      service.withRoutingCredential(ref, service.summary(ref, { recoverTransientFailure: false }));
    assert.strictEqual((yield* read(reference)).title, "101");
    assert.strictEqual((yield* read(reference)).title, "101");
    accountId = "202";
    const mismatch = yield* Effect.flip(read(reference));
    assert.strictEqual(mismatch._tag, "PullRequestOperationError");
    if (mismatch._tag === "PullRequestOperationError")
      assert.strictEqual(mismatch.operation, "routeIdentity");
    assert.strictEqual((yield* read({ ...reference, expectedAccountId: "202" })).title, "202");
    assert.deepStrictEqual(seen, [
      { cwd: "/home/alex", repository: "acme/api", host: "github.com", accountId: "101" },
      { cwd: "/home/alex", repository: "acme/api", host: "github.com", accountId: "202" },
    ]);
    assert.deepStrictEqual(
      verified,
      Array.from({ length: 4 }, () => ({
        cwd: "/home/alex",
        host: "github.com",
        repository: "acme/api",
      })),
    );
  }),
);

it.effect("rejects a deleted fallback project before serving its cached linked PR", () =>
  Effect.gen(function* () {
    const projects = [project({ id: "inbox", title: "Inbox", workspaceRoot: "/home/alex" })];
    let reads = 0;
    let verifications = 0;
    const service = yield* makeService({
      projects,
      providers: [
        fakePullRequestProvider(SourceControlProviderKind.make("github"), {
          readsPublicHostWithoutCheckout: true,
          withVerifiedCredential: (_, use) =>
            Effect.suspend(() => {
              verifications++;
              return use({ accountId: "101", viewer: "alex", credentialFingerprint: "101" });
            }),
          getChangeRequestSummary: () =>
            Effect.sync(() => {
              reads++;
              return changeRequest(7, "2026-07-02T00:00:00Z");
            }),
        }),
      ],
    });
    const reference = {
      projectId: "inbox" as ProjectId,
      host: "github.com",
      repository: "acme/api",
      number: 7,
      expectedAccountId: "101",
    };
    yield* service.summary(reference);
    projects.splice(0);
    const error = yield* Effect.flip(service.summary(reference));
    assert.strictEqual(error._tag, "PullRequestUnavailableError");
    assert.strictEqual(reads, 1);
    assert.strictEqual(verifications, 1);
  }),
);

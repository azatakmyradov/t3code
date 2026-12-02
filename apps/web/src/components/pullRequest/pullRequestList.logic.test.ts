import { rememberPullRequestListAnswer, restorePullRequestList } from "../../state/pullRequests";
import { SourceControlProviderKind } from "@t3tools/contracts";
import type {
  EnvironmentId,
  ProjectId,
  PullRequestAction,
  PullRequestListEntry,
  PullRequestSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  pullRequestHostActions,
  largestPullRequestReadCount,
  pullRequestQuickActions,
  filterPullRequestsByInvolvement,
  findProjectForRepository,
  findScopedProject,
  matchesPullRequestFilters,
  matchesPullRequestQuery,
  mergePullRequestLists,
  samePullRequestListCursors,
  pullRequestEntryKey,
  pullRequestEntryViewer,
  pullRequestEnvironmentSetKey,
  pullRequestListAnsweredEmpty,
  groupPullRequestsByInvolvement,
  pullRequestStatsBatches,
  hasPullRequestDiffStat,
  pullRequestStatsKeysToRequest,
  pullRequestStatsRefreshBatches,
  pullRequestStatsRequestBatches,
  mergePullRequestDiffStats,
  narrowPullRequestsToFilters,
  withDiffStat,
  partitionPullRequestsWithPriority,
  pullRequestAuthorChoices,
  selectedPullRequestAuthor,
  selectedPullRequestLabels,
  pullRequestLabelChoices,
  rememberPullRequestAuthors,
  rememberPullRequestLabels,
  rankPullRequestMatches,
  rankPullRequestsBlockedOnAuthor,
  rankPullRequestsBlockedOnReviewer,
  rankPullRequestsByMergeReadiness,
  scorePullRequestMatch,
  sortPullRequestGroups,
  retainVisiblePullRequestStatsBatches,
  resolveProjectScope,
  resolveQueryEnvironmentIds,
  resolveSelectedEnvironmentId,
  type EnvironmentPullRequestEntry,
  type PullRequestDiffStats,
  applyPullRequestOverrides,
  pullRequestOverrideAfterAction,
  reusePullRequestEntries,
  settlePullRequestOverrides,
} from "./pullRequestList.logic";
import {
  pullRequestListPreferences,
  readPullRequestListPreferences,
  writePullRequestListPreferences,
} from "./pullRequestListPreferences";

const VIEWERS = { "github.com": "Bilal" } as const;
const NO_VIEWERS = {} as const;

function entry(
  overrides: Partial<EnvironmentPullRequestEntry> & Pick<PullRequestListEntry, "number">,
) {
  return {
    environmentId: "env-1",
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: "project-1",
    projectTitle: "t3code",
    repository: "pingdotgg/t3code",
    title: "Add the pull requests page",
    url: `https://github.com/pingdotgg/t3code/pull/${overrides.number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `feat/branch-${overrides.number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
    ...overrides,
  } as EnvironmentPullRequestEntry;
}

describe("visible pull request line-count targets", () => {
  it("requests fresh counts after the same project's account changes, without reusing in-flight or cached counts", () => {
    const accountA = entry({
      number: 7,
      viewer: "same-login",
      expectedAccountId: "account-a",
      additions: 0,
      deletions: 0,
    });
    const accountB = { ...accountA, expectedAccountId: "account-b" };
    const keyA = pullRequestEntryKey(accountA);
    const keyB = pullRequestEntryKey(accountB);
    const active = pullRequestStatsBatches(new Map([[keyA, accountA]]), new Set([keyA]));
    const cached = mergePullRequestDiffStats(new Map(), [
      { ...accountA, additions: 42, deletions: 3 },
    ]);
    const next = pullRequestStatsRequestBatches({
      entriesByKey: new Map([[keyB, accountB]]),
      candidateKeys: new Set([keyB]),
      policy: "visible",
      activeBatches: active,
      statsByRow: cached,
    });

    expect(keyB).not.toBe(keyA);
    expect(next[0]?.input.refs).toEqual([
      {
        projectId: accountB.projectId,
        host: accountB.host,
        expectedAccountId: "account-b",
        repository: accountB.repository,
        number: 7,
      },
    ]);
    expect(hasPullRequestDiffStat(accountB, cached)).toBe(false);
    expect(withDiffStat(accountB, cached)).toBe(accountB);
    expect(withDiffStat(accountA, cached)).toMatchObject({ additions: 42, deletions: 3 });
    const answered = mergePullRequestDiffStats(cached, [
      { ...accountB, additions: 8, deletions: 1 },
    ]);
    expect(withDiffStat(accountB, answered)).toMatchObject({ additions: 8, deletions: 1 });
    expect(withDiffStat(accountA, answered)).toMatchObject({ additions: 42, deletions: 3 });
    expect(reusePullRequestEntries([accountA], [accountB], pullRequestEntryKey)[0]).toBe(accountB);
  });

  it("keeps host-scoped counts separate and only gives legacy counts to unguarded rows", () => {
    const publicRow = entry({ number: 7, additions: 0, deletions: 0 });
    const enterpriseRow = { ...publicRow, host: "github.example.com" };
    const scoped = mergePullRequestDiffStats(new Map(), [{ ...publicRow, additions: 12 }]);
    expect(withDiffStat(enterpriseRow, scoped)).toBe(enterpriseRow);
    expect(withDiffStat({ ...publicRow, host: "GITHUB.COM" }, scoped).additions).toBe(12);
    const legacy = mergePullRequestDiffStats(new Map(), [
      {
        environmentId: publicRow.environmentId,
        projectId: publicRow.projectId,
        repository: publicRow.repository,
        number: 7,
        additions: 20,
        deletions: 1,
      },
    ]);
    expect(withDiffStat(publicRow, legacy).additions).toBe(20);
    const guarded = { ...publicRow, expectedAccountId: "account-a" };
    expect(withDiffStat(guarded, legacy)).toBe(guarded);
    expect(withDiffStat(guarded, scoped)).toBe(guarded);
    expect(hasPullRequestDiffStat(guarded, legacy)).toBe(false);
  });

  it("reuses counts supplied by the listing and only requests missing counts", () => {
    const entries = [
      entry({ number: 1, additions: 12, deletions: 0 }),
      entry({ number: 2, additions: 0, deletions: 7 }),
      entry({ number: 3, additions: 0, deletions: 0 }),
    ];
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const keys = pullRequestStatsKeysToRequest(
      entriesByKey,
      new Set(entries.map(pullRequestEntryKey)),
      [],
      new Map(),
    );

    expect(pullRequestStatsBatches(entriesByKey, keys)[0]?.input.refs).toEqual([
      { projectId: "project-1", host: "github.com", repository: "pingdotgg/t3code", number: 3 },
    ]);
  });

  it("does not request a row again after its received batch is pruned", () => {
    const entries = [
      entry({ additions: 0, deletions: 0, number: 1 }),
      entry({ additions: 0, deletions: 0, number: 2 }),
    ];
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const firstKey = pullRequestEntryKey(entries[0]!);
    const secondKey = pullRequestEntryKey(entries[1]!);
    const completedStats = mergePullRequestDiffStats(new Map(), [
      {
        environmentId: ENV_1,
        projectId: "project-1",
        repository: "pingdotgg/t3code",
        number: 1,
        additions: 1,
        deletions: 1,
      },
    ]);

    const keys = pullRequestStatsKeysToRequest(
      entriesByKey,
      new Set([firstKey, secondKey]),
      [],
      completedStats,
    );
    expect([...keys]).toEqual([secondKey]);
    expect(pullRequestStatsBatches(entriesByKey, keys)[0]?.input.refs).toEqual([
      { projectId: "project-1", host: "github.com", repository: "pingdotgg/t3code", number: 2 },
    ]);
  });

  it("drops historical rows after a long scroll so refresh stays bounded to the viewport", () => {
    const entries = Array.from({ length: 500 }, (_, index) =>
      entry({ additions: 0, deletions: 0, number: index + 1 }),
    );
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const batches = entries.map(
      (item) => pullRequestStatsBatches(entriesByKey, new Set([pullRequestEntryKey(item)]))[0]!,
    );
    const visibleKeys = new Set(entries.slice(-12).map(pullRequestEntryKey));

    const retained = retainVisiblePullRequestStatsBatches(batches, visibleKeys);
    expect(retained).toHaveLength(12);
    expect(retained.flatMap((batch) => batch.input.refs.map((ref) => ref.number))).toEqual(
      entries.slice(-12).map((item) => item.number),
    );
  });

  it("keeps diff stats apart by host, and lets an older server's host-less stat stand in", () => {
    const own = entry({ additions: 0, deletions: 0, number: 42 });
    const stat = {
      environmentId: ENV_1,
      projectId: "project-1",
      repository: "pingdotgg/t3code",
      number: 42,
      deletions: 0,
    };
    const mirrored = mergePullRequestDiffStats(new Map(), [
      { ...stat, host: "gitlab.com", additions: 20 },
    ]);
    expect(withDiffStat(own, mirrored)).toEqual(own);
    expect(
      withDiffStat(
        own,
        mergePullRequestDiffStats(mirrored, [{ ...stat, host: "github.com", additions: 10 }]),
      ),
    ).toMatchObject({ additions: 10 });
    expect(
      withDiffStat(own, mergePullRequestDiffStats(new Map(), [{ ...stat, additions: 5 }])),
    ).toMatchObject({ additions: 5 });
  });

  it("matches diff stats by repository, ignoring case", () => {
    const own = entry({ additions: 0, deletions: 0, number: 42 });
    const stat = { environmentId: ENV_1, projectId: "project-1", number: 42, deletions: 2 };
    const stats = mergePullRequestDiffStats(new Map(), [
      { ...stat, repository: "other/lib", additions: 120 },
    ]);

    expect(withDiffStat(own, stats)).toEqual(own);
    expect(
      withDiffStat(
        own,
        mergePullRequestDiffStats(stats, [
          { ...stat, repository: "PingDotGG/T3Code", additions: 7 },
        ]),
      ),
    ).toMatchObject({ additions: 7, deletions: 2 });
  });

  it("keeps every per-environment batch within the stats contract limit", () => {
    const entries = Array.from({ length: 501 }, (_, index) =>
      entry({ additions: 0, deletions: 0, number: index + 1 }),
    );
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const batches = pullRequestStatsBatches(
      entriesByKey,
      new Set(entries.map(pullRequestEntryKey)),
    );

    expect(batches.map((batch) => batch.input.refs.length)).toEqual([500, 1]);
    expect(batches.flatMap((batch) => [...batch.keys])).toEqual(entries.map(pullRequestEntryKey));
  });

  it("selects visible rows for date modes and every uncached row for size modes", () => {
    const entries = [
      entry({ additions: 0, deletions: 0, number: 1 }),
      entry({ additions: 0, deletions: 0, number: 2 }),
      entry({ additions: 0, deletions: 0, number: 3, environmentId: "env-2" as EnvironmentId }),
    ];
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const [firstKey, secondKey] = entries.map(pullRequestEntryKey);
    const cachedStats = mergePullRequestDiffStats(new Map(), [
      {
        environmentId: ENV_1,
        projectId: "project-1",
        repository: "pingdotgg/t3code",
        number: 1,
        additions: 1,
        deletions: 1,
      },
    ]);

    const visible = pullRequestStatsRequestBatches({
      entriesByKey,
      candidateKeys: new Set([firstKey!, secondKey!]),
      policy: "visible",
      activeBatches: [],
      statsByRow: cachedStats,
    });
    expect(visible.flatMap((batch) => batch.input.refs.map((ref) => ref.number))).toEqual([2]);

    const eager = pullRequestStatsRequestBatches({
      entriesByKey,
      candidateKeys: new Set([firstKey!]),
      policy: "eager",
      activeBatches: [],
      statsByRow: cachedStats,
    });
    expect(eager.map((batch) => batch.environmentId)).toEqual([ENV_1, "env-2"]);
    expect(eager.flatMap((batch) => batch.input.refs.map((ref) => ref.number))).toEqual([2, 3]);
  });

  it("refreshes only visible rows unless size sorting needs every loaded row", () => {
    const entries = [
      entry({ additions: 0, deletions: 0, number: 1 }),
      entry({ additions: 0, deletions: 0, number: 2 }),
      entry({ additions: 0, deletions: 0, number: 3 }),
    ];
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const visibleKeys = new Set([pullRequestEntryKey(entries[1]!)]);
    const cachedStats = mergePullRequestDiffStats(
      new Map(),
      entries.map((item) => ({
        environmentId: ENV_1,
        projectId: item.projectId,
        repository: item.repository,
        number: item.number,
        additions: item.additions,
        deletions: item.deletions,
      })),
    );

    const visible = pullRequestStatsRequestBatches({
      entriesByKey,
      candidateKeys: visibleKeys,
      policy: "visible",
      activeBatches: [],
      statsByRow: cachedStats,
      refresh: true,
    });
    expect(visible[0]?.input.refs.map((ref) => ref.number)).toEqual([2]);

    const eager = pullRequestStatsRequestBatches({
      entriesByKey,
      candidateKeys: visibleKeys,
      policy: "eager",
      activeBatches: [],
      statsByRow: cachedStats,
      refresh: true,
    });
    expect(eager[0]?.input.refs.map((ref) => ref.number)).toEqual([1, 2, 3]);
  });

  it("ignores a late refresh after the filter or stats policy changes", () => {
    const entries = [
      entry({ additions: 0, deletions: 0, number: 1 }),
      entry({ additions: 0, deletions: 0, number: 2 }),
    ];
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const visibleKeys = new Set([pullRequestEntryKey(entries[1]!)]);
    const requestedScope = { key: "open", policy: "visible" } as const;
    const refresh = (currentScope: { key: string; policy: "visible" | "eager" }) =>
      pullRequestStatsRefreshBatches({
        requestedScope,
        currentScope,
        entriesByKey,
        candidateKeys: visibleKeys,
        statsByRow: new Map(),
      });

    expect(refresh(requestedScope)?.[0]?.input.refs.map((ref) => ref.number)).toEqual([2]);
    expect(refresh({ key: "closed", policy: "visible" })).toBeNull();
    expect(refresh({ key: "open", policy: "eager" })).toBeNull();
  });

  it("does not add request batches again while rows are active or cached", () => {
    const entries = [
      entry({ additions: 0, deletions: 0, number: 1 }),
      entry({ additions: 0, deletions: 0, number: 2 }),
    ];
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const first = pullRequestStatsRequestBatches({
      entriesByKey,
      candidateKeys: new Set(),
      policy: "eager",
      activeBatches: [],
      statsByRow: new Map(),
    });

    expect(
      pullRequestStatsRequestBatches({
        entriesByKey,
        candidateKeys: new Set(),
        policy: "eager",
        activeBatches: first,
        statsByRow: new Map(),
      }),
    ).toEqual([]);

    const cachedStats = mergePullRequestDiffStats(
      new Map(),
      entries.map((item) => ({
        environmentId: ENV_1,
        projectId: item.projectId,
        repository: item.repository,
        number: item.number,
        additions: item.additions,
        deletions: item.deletions,
      })),
    );
    expect(
      pullRequestStatsRequestBatches({
        entriesByKey,
        candidateKeys: new Set(entries.map(pullRequestEntryKey)),
        policy: "visible",
        activeBatches: [],
        statsByRow: cachedStats,
      }),
    ).toEqual([]);
  });
});

describe("pull request involvement filtering", () => {
  const entries = [
    entry({ number: 1, author: { login: "Bilal", name: null, avatarUrl: null } }),
    entry({ number: 2, viewerReviewRequested: true }),
    entry({ number: 3 }),
  ];

  it("matches the viewer's own pull requests case-insensitively", () => {
    expect(
      filterPullRequestsByInvolvement(entries, VIEWERS, "authored").map((item) => item.number),
    ).toEqual([1]);
  });

  it("returns nothing for Authored when the viewer is unknown", () => {
    expect(filterPullRequestsByInvolvement(entries, NO_VIEWERS, "authored")).toEqual([]);
  });

  it("uses the server-computed review-request flag for Reviewing", () => {
    expect(
      filterPullRequestsByInvolvement(entries, VIEWERS, "reviewing").map((item) => item.number),
    ).toEqual([2]);
  });

  it("does not treat a matching login on another host as the viewer", () => {
    const mixed = [
      entry({ number: 1, author: { login: "Bilal", name: null, avatarUrl: null } }),
      entry({
        number: 2,
        provider: SourceControlProviderKind.make("gitlab"),
        host: "gitlab.com",
        author: { login: "Bilal", name: null, avatarUrl: null },
      }),
    ];
    expect(
      filterPullRequestsByInvolvement(mixed, VIEWERS, "authored").map((item) => item.number),
    ).toEqual([1]);
  });

  it("leaves the superset untouched for All", () => {
    expect(filterPullRequestsByInvolvement(entries, VIEWERS, "all")).toHaveLength(3);
  });

  it("keeps two hosts of one provider kind as two accounts", () => {
    const mixed = [
      entry({ number: 1, author: { login: "Bilal", name: null, avatarUrl: null } }),
      entry({
        number: 2,
        host: "github.acme.dev",
        author: { login: "Bilal", name: null, avatarUrl: null },
      }),
    ];
    expect(
      filterPullRequestsByInvolvement(mixed, VIEWERS, "authored").map((item) => item.number),
    ).toEqual([1]);
  });
});

describe("pull request grouping", () => {
  it("buckets authored above review-requested and drops empty groups", () => {
    const groups = groupPullRequestsByInvolvement(
      [
        entry({ number: 1, author: { login: "bilal", name: null, avatarUrl: null } }),
        entry({ number: 2, viewerReviewRequested: true }),
      ],
      VIEWERS,
    );
    expect(groups.map((group) => [group.key, group.entries.length])).toEqual([
      ["authored", 1],
      ["reviewRequested", 1],
    ]);
  });

  it("puts everything in Others when the viewer is unknown", () => {
    const groups = groupPullRequestsByInvolvement([entry({ number: 1 })], NO_VIEWERS);
    expect(groups.map((group) => group.key)).toEqual(["others"]);
  });

  it("counts an authored pull request once, even with a review request on it", () => {
    const groups = groupPullRequestsByInvolvement(
      [
        entry({
          number: 1,
          author: { login: "bilal", name: null, avatarUrl: null },
          viewerReviewRequested: true,
        }),
      ],
      VIEWERS,
    );
    expect(groups.map((group) => group.key)).toEqual(["authored"]);
  });
});

describe("pull request search", () => {
  const target = entry({
    number: 4711,
    title: "Restore sidebar actions",
    headBranch: "fix/sidebar",
  });

  it("matches the number with or without the leading hash", () => {
    expect(matchesPullRequestQuery(target, "#4711")).toBe(true);
    expect(matchesPullRequestQuery(target, "4711")).toBe(true);
  });

  it("matches title, branch and author case-insensitively", () => {
    expect(matchesPullRequestQuery(target, "SIDEBAR")).toBe(true);
    expect(matchesPullRequestQuery(target, "fix/side")).toBe(true);
    expect(matchesPullRequestQuery(target, "octocat")).toBe(true);
  });

  it("ignores surrounding whitespace and rejects non-matches", () => {
    expect(matchesPullRequestQuery(target, "   ")).toBe(true);
    expect(matchesPullRequestQuery(target, "kanban")).toBe(false);
  });
});

describe("carrying rows already read into filters nothing has answered yet", () => {
  const rows = [
    entry({ number: 1 }),
    entry({ number: 2, state: "merged" }),
    entry({ number: 3, state: "closed" }),
    entry({ number: 4, host: "github.acme.dev" }),
    entry({ number: 5, projectId: "project-2" as PullRequestListEntry["projectId"] }),
  ];
  const everything = { state: "all", projectId: undefined, host: undefined } as const;

  it("never lets a merged pull request sit under Open", () => {
    expect(
      narrowPullRequestsToFilters(rows, { ...everything, state: "open" }).map((row) => row.number),
    ).toEqual([1, 4, 5]);
  });

  it("keeps only the state that was asked for", () => {
    expect(
      narrowPullRequestsToFilters(rows, { ...everything, state: "merged" }).map(
        (row) => row.number,
      ),
    ).toEqual([2]);
  });

  it("narrows to one host, which two installs of one kind cannot share", () => {
    expect(
      narrowPullRequestsToFilters(rows, { ...everything, host: "github.acme.dev" }).map(
        (row) => row.number,
      ),
    ).toEqual([4]);
  });

  it("narrows to one project", () => {
    expect(
      narrowPullRequestsToFilters(rows, { ...everything, projectId: "project-2" }).map(
        (row) => row.number,
      ),
    ).toEqual([5]);
  });

  it("holds on to everything when nothing narrows it", () => {
    expect(narrowPullRequestsToFilters(rows, everything)).toEqual(rows);
  });
});

describe("narrowing rows by the filters a host may not have applied", () => {
  const rows = [
    entry({ number: 1 }),
    entry({ number: 2, isDraft: true }),
    entry({ number: 3, reviewDecision: "approved" }),
    entry({
      number: 4,
      labels: [{ name: "Needs design", color: null }],
      author: { login: "Hubot", name: null, avatarUrl: null },
      reviewDecision: "changes-requested",
    }),
  ];
  const narrow = (filters: Parameters<typeof matchesPullRequestFilters>[1]) =>
    rows.filter((row) => matchesPullRequestFilters(row, filters)).map((row) => row.number);

  it("keeps or drops drafts as asked", () => {
    expect(narrow({ draft: "only" })).toEqual([2]);
    expect(narrow({ draft: "hide" })).toEqual([1, 3, 4]);
  });

  it("keeps the review state that was asked for, and no reviews means none at all", () => {
    expect(narrow({ review: "approved" })).toEqual([3]);
    expect(narrow({ review: "changes-requested" })).toEqual([4]);
    expect(narrow({ review: "none" })).toEqual([1, 2]);
  });

  it("matches labels and authors however either was capitalized", () => {
    expect(narrow({ labels: [["needs DESIGN"]] })).toEqual([4]);
    expect(narrow({ excludedLabels: ["needs design"] })).toEqual([1, 2, 3]);
    expect(narrow({ author: "hubot" })).toEqual([4]);
  });

  it("resolves author:me to the given viewer, case-insensitively", () => {
    const mine = entry({ number: 30, author: { login: "Bilal", name: null, avatarUrl: null } });
    const theirs = entry({ number: 31, author: { login: "Hubot", name: null, avatarUrl: null } });
    expect(matchesPullRequestFilters(mine, { author: "me" }, "bilal")).toBe(true);
    expect(matchesPullRequestFilters(theirs, { author: "me" }, "bilal")).toBe(false);
  });

  it("resolves author:@me the same way as author:me", () => {
    const mine = entry({ number: 32, author: { login: "Bilal", name: null, avatarUrl: null } });
    const theirs = entry({ number: 33, author: { login: "Hubot", name: null, avatarUrl: null } });
    expect(matchesPullRequestFilters(mine, { author: "@me" }, "Bilal")).toBe(true);
    expect(matchesPullRequestFilters(theirs, { author: "@me" }, "Bilal")).toBe(false);
  });

  it("resolves author:me with the row's account before the legacy viewer", () => {
    const mine = entry({
      number: 36,
      viewer: "Hubot",
      author: { login: "hubot", name: null, avatarUrl: null },
    });
    const theirs = entry({
      number: 37,
      viewer: "Hubot",
      author: { login: "Bilal", name: null, avatarUrl: null },
    });

    expect(matchesPullRequestFilters(mine, { author: "me" })).toBe(true);
    expect(matchesPullRequestFilters(mine, { author: "@me" }, "Bilal")).toBe(true);
    expect(matchesPullRequestFilters(theirs, { author: "me" }, "Bilal")).toBe(false);
  });

  it("compares author:me against the literal name when there is no viewer", () => {
    const literalMe = entry({ number: 34, author: { login: "me", name: null, avatarUrl: null } });
    const someoneElse = entry({
      number: 35,
      author: { login: "Bilal", name: null, avatarUrl: null },
    });
    expect(matchesPullRequestFilters(literalMe, { author: "me" })).toBe(true);
    expect(matchesPullRequestFilters(someoneElse, { author: "me" })).toBe(false);
  });

  it("takes a group of labels as an either-or", () => {
    const sized = [
      entry({ number: 10, labels: [{ name: "size:S", color: null }] }),
      entry({ number: 11, labels: [{ name: "size:XS", color: null }] }),
      entry({ number: 12, labels: [{ name: "size:L", color: null }] }),
    ];
    const kept = (labels: ReadonlyArray<ReadonlyArray<string>>) =>
      sized.filter((row) => matchesPullRequestFilters(row, { labels })).map((row) => row.number);

    expect(kept([["size:S", "size:XS"]])).toEqual([10, 11]);
    expect(kept([["size:XXL"]])).toEqual([]);
  });

  it("takes two groups as an and, each satisfied on its own", () => {
    const row = entry({
      number: 20,
      labels: [
        { name: "size:S", color: null },
        { name: "bug", color: null },
      ],
    });
    expect(matchesPullRequestFilters(row, { labels: [["size:S", "size:XS"], ["bug"]] })).toBe(true);
    expect(matchesPullRequestFilters(row, { labels: [["size:S"], ["wip"]] })).toBe(false);
  });

  it("holds on to every row for a filter no row carries the answer to", () => {
    expect(narrow({ checks: "passing" })).toEqual([1, 2, 3, 4]);
  });
});

describe("resolveProjectScope", () => {
  const projects = [{ id: "p1" }, { id: "p2" }];

  it("keeps an id the environment has", () => {
    expect(resolveProjectScope("p2", projects, true)).toBe("p2");
  });

  it("drops an id from another environment", () => {
    expect(resolveProjectScope("p9", projects, false)).toBe("p9");
    expect(resolveProjectScope("p9", projects, true)).toBeUndefined();
  });

  it("drops an id once the environment is known to have no projects", () => {
    expect(resolveProjectScope("p9", [], true)).toBeUndefined();
  });

  it("keeps an id while the projects are still unknown", () => {
    expect(resolveProjectScope("p9", [], false)).toBe("p9");
  });
});

describe("matchesPullRequestFilters", () => {
  it.each([
    ["passing", [1, 4]],
    ["failing", [2, 4]],
  ] as const)("narrows rows by checks:%s and keeps unknown check state", (checks, kept) => {
    const rows = [
      entry({ number: 1, checksState: "passing" }),
      entry({ number: 2, checksState: "failing" }),
      entry({ number: 3, checksState: "pending" }),
      entry({ number: 4 }),
    ];
    expect(
      rows.filter((row) => matchesPullRequestFilters(row, { checks })).map((row) => row.number),
    ).toEqual(kept);
  });
});

describe("ranking what a search found", () => {
  const row = (overrides: Partial<PullRequestListEntry> & { number?: number }) =>
    entry({ number: 1, ...overrides });

  it.each([
    ["welcome wizard", "Add the welcome wizard"],
    ["24", "Upgrade Node to 24"],
    ["cafe\u0301", "Fix caf\u00e9"],
    ["έλεγχοσ", "Έλεγχος σύνδεσης"],
  ])(
    "puts the pull request whose title says %j above one that merely mentions it",
    (query, title) => {
      const titled = row({ number: 1, title, updatedAt: "2026-07-01T00:00:00Z" });
      const mentioned = row({
        number: 2,
        title: "Unrelated work",
        updatedAt: "2026-08-01T00:00:00Z",
      });
      expect(
        rankPullRequestMatches([mentioned, titled], query).map((entry) => entry.number),
      ).toEqual([1, 2]);
    },
  );

  it("finds the words in any order, which is how people type them", () => {
    expect(
      scorePullRequestMatch(row({ title: "The wizard that welcomes" }), "welcome wizard"),
    ).toBe(70);
    expect(
      scorePullRequestMatch(row({ title: "Wizard for the welcome flow" }), "welcome wizard"),
    ).toBe(70);
    expect(scorePullRequestMatch(row({ title: "A wizard, of sorts" }), "welcome wizard")).toBe(30);
  });

  it.each([
    ["cafe\u0301", "Fix caf\u00e9"],
    ["caf\u00e9", "Fix cafe\u0301"],
    ["έλεγχοσ", "Έλεγχος σύνδεσης"],
  ])("matches a pull request title for query %s", (query, title) => {
    expect(matchesPullRequestQuery(row({ title }), query)).toBe(true);
  });

  it("answers a number with the pull request that has it, then titles holding it", () => {
    expect(scorePullRequestMatch(row({ number: 42 }), "#42")).toBe(100);
    expect(scorePullRequestMatch(row({ number: 42, title: "Bump to 43" }), "43")).toBe(80);
  });

  it("keeps recency where nothing tells two results apart", () => {
    const older = row({ number: 1, title: "no match here", updatedAt: "2026-07-01T00:00:00Z" });
    const newer = row({ number: 2, title: "none here either", updatedAt: "2026-08-01T00:00:00Z" });
    expect(rankPullRequestMatches([older, newer], "wizard").map((entry) => entry.number)).toEqual([
      2, 1,
    ]);
  });

  it("leaves a listing with no search in the order it arrived", () => {
    const first = row({ number: 1, updatedAt: "2026-07-01T00:00:00Z" });
    const second = row({ number: 2, updatedAt: "2026-08-01T00:00:00Z" });
    expect(rankPullRequestMatches([first, second], "  ")).toEqual([first, second]);
  });

  it("matches whitespace-separated terms anywhere in a pull request", () => {
    const pr = row({ number: 42, title: "Fix bitbucket pull request commit links" });
    expect(matchesPullRequestQuery(pr, "bitbucket comm")).toBe(true);
    expect(matchesPullRequestQuery(pr, "commit   octo")).toBe(true);
    expect(matchesPullRequestQuery(pr, "bitbucket missing")).toBe(false);
  });
});

describe("default merge-readiness ranking", () => {
  it("puts ready work first, finished work after open work, and every conflict last", () => {
    const conflict = entry({
      number: 1,
      mergeability: "conflicting",
      checksState: "passing",
      reviewDecision: "approved",
      updatedAt: "2026-09-01T00:00:00Z",
    });
    const other = entry({
      number: 2,
      checksState: "pending",
      updatedAt: "2026-08-01T00:00:00Z",
    });
    const green = entry({
      number: 3,
      checksState: "passing",
      reviewDecision: "review-required",
      updatedAt: "2026-07-01T00:00:00Z",
    });
    const approved = entry({
      number: 4,
      checksState: "passing",
      reviewDecision: "approved",
      additions: 1_000,
      updatedAt: "2026-06-01T00:00:00Z",
    });
    const draft = entry({
      number: 5,
      isDraft: true,
      checksState: "passing",
      reviewDecision: "approved",
      updatedAt: "2026-09-02T00:00:00Z",
    });
    const finished = entry({
      number: 6,
      state: "merged",
      checksState: "passing",
      reviewDecision: "approved",
      updatedAt: "2026-09-03T00:00:00Z",
    });

    expect(
      rankPullRequestsByMergeReadiness([conflict, other, green, approved, draft, finished]).map(
        (row) => row.number,
      ),
    ).toEqual([4, 3, 5, 2, 6, 1]);
  });

  it("uses recency when readiness and diff size tie", () => {
    const older = entry({ number: 1, checksState: "passing" });
    const newer = entry({
      number: 2,
      checksState: "passing",
      updatedAt: "2026-08-01T00:00:00Z",
    });

    expect(rankPullRequestsByMergeReadiness([older, newer]).map((row) => row.number)).toEqual([
      2, 1,
    ]);
  });

  it("ranks smaller measured diffs first within a readiness tier as counts arrive", () => {
    const larger = entry({
      number: 1,
      checksState: "passing",
      reviewDecision: "approved",
      additions: 1,
      deletions: 49,
      updatedAt: "2026-09-01T00:00:00Z",
    });
    const smaller = entry({
      number: 2,
      checksState: "passing",
      reviewDecision: "approved",
      additions: 3,
      deletions: 2,
      updatedAt: "2026-08-01T00:00:00Z",
    });
    const unknown = entry({
      number: 3,
      checksState: "passing",
      reviewDecision: "approved",
      additions: 0,
      deletions: 0,
      updatedAt: "2026-09-02T00:00:00Z",
    });

    expect(
      rankPullRequestsByMergeReadiness([larger, unknown, smaller]).map((row) => row.number),
    ).toEqual([2, 1, 3]);
    expect(
      rankPullRequestsByMergeReadiness([
        larger,
        { ...unknown, additions: 1, deletions: 0 },
        smaller,
      ]).map((row) => row.number),
    ).toEqual([3, 2, 1]);
  });

  it("distinguishes measured empty diffs from missing counts when sorting groups", () => {
    const unknown = entry({ number: 1, additions: 0, deletions: 0 });
    const measured = entry({ number: 2 });
    const empty = entry({ number: 3, additions: 0, deletions: 0 });
    const groups = [
      { key: "others", label: "Others", entries: [unknown, measured, empty] },
    ] as const;

    const sorted = sortPullRequestGroups(groups, "ready", "", (row) => row.number !== 1);

    expect(sorted[0]!.entries.map((row) => row.number)).toEqual([3, 2, 1]);
    expect(sortPullRequestGroups(groups, "ready", "sidebar", (row) => row.number !== 1)).toEqual(
      groups,
    );
  });

  it("keeps authored work first and ranks each group by readiness", () => {
    const authoredWaiting = entry({ number: 1, checksState: "pending" });
    const authoredReady = entry({
      number: 2,
      checksState: "passing",
      reviewDecision: "approved",
    });
    const otherReady = entry({
      number: 3,
      checksState: "passing",
      reviewDecision: "approved",
    });
    const sorted = sortPullRequestGroups(
      [
        { key: "authored", label: "Authored", entries: [authoredWaiting, authoredReady] },
        { key: "others", label: "Others", entries: [otherReady] },
      ],
      "ready",
      "",
    );

    expect(sorted.map((group) => group.key)).toEqual(["authored", "others"]);
    expect(sorted.flatMap((group) => group.entries).map((row) => row.number)).toEqual([2, 1, 3]);
  });

  it.each([
    ["updated", [1, 2]],
    ["newest", [2, 1]],
    ["oldest", [1, 2]],
    ["largest", [1, 2]],
    ["smallest", [2, 1]],
  ] as const)("keeps authored first while applying the %s sort inside groups", (sort, order) => {
    const olderLarger = entry({
      number: 1,
      additions: 20,
      createdAt: "2026-07-01T00:00:00Z",
      updatedAt: "2026-08-01T00:00:00Z",
    });
    const newerSmaller = entry({
      number: 2,
      additions: 2,
      createdAt: "2026-08-01T00:00:00Z",
      updatedAt: "2026-07-01T00:00:00Z",
    });
    const sorted = sortPullRequestGroups(
      [
        { key: "authored", label: "Authored", entries: [olderLarger, newerSmaller] },
        { key: "others", label: "Others", entries: [entry({ number: 3 })] },
      ],
      sort,
      "",
    );

    expect(sorted.map((group) => group.key)).toEqual(["authored", "others"]);
    expect(sorted[0]!.entries.map((row) => row.number)).toEqual(order);
  });
});

describe("blocked-on-me ranking", () => {
  it("ranks authored work by how surely it is the author's to unblock, newest first within a tier", () => {
    const conflict = entry({
      number: 1,
      mergeability: "conflicting",
      checksState: "failing",
      updatedAt: "2026-08-01T00:00:00Z",
    });
    const olderFailing = entry({
      number: 2,
      checksState: "failing",
      updatedAt: "2026-08-01T00:00:00Z",
    });
    const changesRequested = entry({
      number: 3,
      reviewDecision: "changes-requested",
      checksState: "failing",
      updatedAt: "2026-08-02T00:00:00Z",
    });
    const approved = entry({ number: 4, checksState: "passing", reviewDecision: "approved" });
    const draft = entry({ number: 5, isDraft: true, checksState: "passing" });
    const waiting = entry({ number: 6 });
    const merged = entry({ number: 7, state: "merged", updatedAt: "2026-08-01T00:00:00Z" });
    const newerClosed = entry({ number: 8, state: "closed", updatedAt: "2026-08-03T00:00:00Z" });
    const newerFailing = entry({
      number: 9,
      checksState: "failing",
      updatedAt: "2026-08-03T00:00:00Z",
    });

    expect(
      rankPullRequestsBlockedOnAuthor([
        waiting,
        merged,
        olderFailing,
        draft,
        approved,
        changesRequested,
        newerClosed,
        conflict,
        newerFailing,
      ]).map((row) => row.number),
    ).toEqual([1, 3, 9, 2, 5, 6, 4, 8, 7]);
  });

  it("ranks reviewer work with open rows first, newest first", () => {
    const olderOpen = entry({ number: 1, updatedAt: "2026-08-01T00:00:00Z" });
    const newerOpen = entry({ number: 2, updatedAt: "2026-08-02T00:00:00Z" });
    const olderFinished = entry({ number: 3, state: "merged", updatedAt: "2026-08-01T00:00:00Z" });
    const newerFinished = entry({ number: 4, state: "closed", updatedAt: "2026-08-03T00:00:00Z" });

    expect(
      rankPullRequestsBlockedOnReviewer([newerFinished, newerOpen, olderFinished, olderOpen]).map(
        (row) => row.number,
      ),
    ).toEqual([2, 1, 4, 3]);
  });

  it("ranks blocked groups according to their involvement", () => {
    const authored = [
      entry({ number: 1, isDraft: true }),
      entry({ number: 2, checksState: "failing" }),
    ];
    const reviewing = [
      entry({ number: 3, updatedAt: "2026-08-02T00:00:00Z" }),
      entry({ number: 4, updatedAt: "2026-08-01T00:00:00Z" }),
    ];
    const others = [
      entry({ number: 5, updatedAt: "2026-08-02T00:00:00Z" }),
      entry({ number: 6, isDraft: true }),
    ];
    const groups = [
      { key: "authored", label: "Authored", entries: authored },
      { key: "reviewRequested", label: "Review requested", entries: reviewing },
      { key: "others", label: "Others", entries: others },
    ] as const;

    expect(
      sortPullRequestGroups(groups, "blocked", "", undefined, "all").map((group) =>
        group.entries.map((row) => row.number),
      ),
    ).toEqual([
      [2, 1],
      [3, 4],
      [5, 6],
    ]);
    expect(
      sortPullRequestGroups([groups[2]], "blocked", "", undefined, "authored")[0]!.entries.map(
        (row) => row.number,
      ),
    ).toEqual([6, 5]);
    expect(
      sortPullRequestGroups([groups[2]], "blocked", "", undefined, "reviewing")[0]!.entries.map(
        (row) => row.number,
      ),
    ).toEqual([5, 6]);
    expect(sortPullRequestGroups(groups, "blocked", "needle", undefined, "authored")).toEqual(
      groups,
    );
  });
});

describe("line counts that arrive after the rows", () => {
  const stats = mergePullRequestDiffStats(new Map(), [
    {
      environmentId: "env-1",
      projectId: "project-1",
      repository: "pingdotgg/t3code",
      number: 7,
      additions: 42,
      deletions: 3,
    },
  ]);

  it("fills in a row whose host left the counts for later", () => {
    const row = entry({ number: 7, additions: 0, deletions: 0 });
    expect(withDiffStat(row, stats)).toEqual({ ...row, additions: 42, deletions: 3 });
  });

  it("leaves a row the host already counted alone", () => {
    const row = entry({ number: 7, additions: 1, deletions: 1 });
    expect(withDiffStat(row, stats)).toBe(row);
  });

  it("leaves a row whose counts have not arrived as it is", () => {
    const row = entry({ number: 9, additions: 0, deletions: 0 });
    expect(withDiffStat(row, stats)).toBe(row);
  });
});

describe("merging line counts across keyed stats queries", () => {
  const stat = (number: number, additions: number, deletions: number) => ({
    environmentId: "env-1",
    projectId: "project-1",
    repository: "pingdotgg/t3code",
    number,
    additions,
    deletions,
  });
  const counts = (stats: PullRequestDiffStats, number: number) => {
    const { additions, deletions } = withDiffStat(
      entry({ number, additions: 0, deletions: 0 }),
      stats,
    );
    return { additions, deletions };
  };

  it("keeps counts already held while a fresh batch says nothing about them", () => {
    const held = mergePullRequestDiffStats(new Map(), [stat(1, 10, 2), stat(2, 5, 1)]);
    const merged = mergePullRequestDiffStats(held, []);
    expect(counts(merged, 1)).toEqual({ additions: 10, deletions: 2 });
    expect(counts(merged, 2)).toEqual({ additions: 5, deletions: 1 });
  });

  it("replaces a count once its replacement arrives, keeping its neighbours", () => {
    const held = mergePullRequestDiffStats(new Map(), [stat(1, 10, 2)]);
    const merged = mergePullRequestDiffStats(held, [stat(1, 11, 2), stat(3, 7, 0)]);
    expect(counts(merged, 1)).toEqual({ additions: 11, deletions: 2 });
    expect(counts(merged, 3)).toEqual({ additions: 7, deletions: 0 });
  });

  it("does not mutate the map it was handed", () => {
    const held = mergePullRequestDiffStats(new Map(), [stat(1, 1, 1)]);
    mergePullRequestDiffStats(held, [stat(1, 2, 2)]);
    expect(counts(held, 1)).toEqual({ additions: 1, deletions: 1 });
  });
});

describe("partitioning with the hosts' own priority reads", () => {
  const authoredRow = (number: number, updatedAt: string) =>
    entry({ number, updatedAt, author: { login: "Bilal", name: null, avatarUrl: null } });

  it("keeps Others in feed order when a continuation lands an authored row already partitioned", () => {
    const older = entry({ number: 1, updatedAt: "2026-07-05T00:00:00Z" });
    const newer = entry({ number: 2, updatedAt: "2026-07-06T00:00:00Z" });
    const mine = authoredRow(3, "2026-07-04T00:00:00Z");
    const groups = partitionPullRequestsWithPriority([newer, older, mine], [mine], []);
    expect(groups.map((group) => group.key)).toEqual(["authored", "others"]);
    expect(groups[1]!.entries.map((item) => item.number)).toEqual([2, 1]);
    expect(groups[0]!.entries.map((item) => item.number)).toEqual([3]);
  });

  it("appends an authored row the partition page missed to Others rather than moving it up", () => {
    const shown = entry({ number: 1, updatedAt: "2026-07-06T00:00:00Z" });
    const olderMine = authoredRow(9, "2026-01-01T00:00:00Z");
    const groups = partitionPullRequestsWithPriority([shown, olderMine], [], []);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.entries.map((item) => item.number)).toEqual([1, 9]);
  });

  it("gives authored precedence over review-requested and orders partitions by recency", () => {
    const both = authoredRow(1, "2026-07-01T00:00:00Z");
    const requested = entry({
      number: 2,
      viewerReviewRequested: true,
      updatedAt: "2026-07-02T00:00:00Z",
    });
    const requestedOlder = entry({
      number: 3,
      viewerReviewRequested: true,
      updatedAt: "2026-06-02T00:00:00Z",
    });
    const groups = partitionPullRequestsWithPriority([], [both], [both, requestedOlder, requested]);
    expect(groups.map((group) => group.key)).toEqual(["authored", "reviewRequested"]);
    expect(groups[0]!.entries.map((item) => item.number)).toEqual([1]);
    expect(groups[1]!.entries.map((item) => item.number)).toEqual([2, 3]);
  });

  it("lets the feed's copy of a partitioned row replace the partition's", () => {
    const stale = authoredRow(1, "2026-07-01T00:00:00Z");
    const fresh = { ...stale, title: "Retitled" };
    const groups = partitionPullRequestsWithPriority([fresh], [stale], []);
    expect(groups[0]!.entries[0]!.title).toBe("Retitled");
  });

  it("lists a pull request once when another environment's authored read supplies it", () => {
    const mine = authoredRow(4, "2026-07-01T00:00:00Z");
    const groups = partitionPullRequestsWithPriority(
      [{ ...mine, environmentId: ENV_1 }],
      [{ ...mine, environmentId: ENV_2 }],
      [],
    );
    expect(groups.map((group) => [group.key, group.entries])).toEqual([
      ["authored", [{ ...mine, environmentId: ENV_1 }]],
    ]);
  });
});

describe("remembered pull request list controls", () => {
  const makeStorage = () => {
    const held = new Map<string, string>();
    return {
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => void held.set(key, value),
    };
  };

  it("restores every filter and the selected sort", () => {
    const storage = makeStorage();
    const preferences = {
      involvement: "reviewing",
      state: "merged",
      environmentId: "env-1" as EnvironmentId,
      projectId: "project-1" as ProjectId,
      host: "github.com",
      q: "workflow",
      draft: "hide",
      review: "approved",
      checks: "passing",
      author: "octocat",
      labels: ["bug", "priority"],
      sort: "largest",
    } as const;

    writePullRequestListPreferences(preferences, storage);
    expect(readPullRequestListPreferences(storage)).toEqual(preferences);
  });

  it("omits the default sort from storage", () => {
    expect(
      pullRequestListPreferences({
        involvement: "all",
        state: "open",
        sort: "ready",
      }),
    ).toEqual({ involvement: "all", state: "open" });
  });

  it("keeps an explicit recency sort", () => {
    expect(
      pullRequestListPreferences({ involvement: "all", state: "open", sort: "updated" }),
    ).toEqual({ involvement: "all", state: "open", sort: "updated" });
  });

  it("falls back to the default controls when storage is corrupt", () => {
    const storage = makeStorage();
    storage.setItem("t3.pullRequests.preferences", "{not json");
    expect(readPullRequestListPreferences(storage)).toEqual({ involvement: "all", state: "open" });
  });

  // regression: a pasted search over 200 characters reset every remembered control
  it("keeps every control when long text is remembered", () => {
    const storage = makeStorage();
    const [long, kept] = [`${"a".repeat(199)}${"😀".repeat(30)}`, "a".repeat(199)];
    const labels = Array.from({ length: 11 }, (_, index) => `label-${index}`);
    const text = (value: string) => ({ host: value, q: value, author: value });
    const controls = { involvement: "authored", state: "merged" } as const;
    writePullRequestListPreferences(
      { ...controls, ...text(long), labels: [long, ...labels] },
      storage,
    );
    expect(readPullRequestListPreferences(storage)).toEqual({
      ...controls,
      ...text(kept),
      labels: [kept, ...labels.slice(0, 9)],
    });
  });

  it("falls back when browser policy denies storage", () => {
    const denied = {
      getItem: () => {
        throw new Error("storage denied");
      },
      setItem: () => {
        throw new Error("storage denied");
      },
    };
    expect(readPullRequestListPreferences(denied)).toEqual({ involvement: "all", state: "open" });
    expect(() =>
      writePullRequestListPreferences({ involvement: "all", state: "open" }, denied),
    ).not.toThrow();
  });
});

const ENV_1 = "env-1" as EnvironmentId;
const ENV_2 = "env-2" as EnvironmentId;

describe("merging the environments' own listings", () => {
  const answer = (
    overrides: Partial<Parameters<typeof mergePullRequestLists>[0][number][1]> = {},
  ) =>
    ({
      viewers: { "github.com": "Bilal" },
      providers: [
        {
          host: "github.com",
          kind: "github",
          searchesOnHost: true,
          projectCount: 1,
          configured: true,
          detail: null,
        },
      ],
      entries: [],
      errors: [],
      truncated: false,
      nextCursors: {},
      ...overrides,
    }) as Parameters<typeof mergePullRequestLists>[0][number][1];

  it("answers nothing until an environment has", () => {
    expect(mergePullRequestLists([])).toBeNull();
  });

  it("orders host timestamps by instant across offsets and fractional seconds", () => {
    const entries = [
      entry({ number: 1, updatedAt: "2026-07-05T01:00:00+02:00" }),
      entry({ number: 2, updatedAt: "2026-07-05T00:30:00Z" }),
      entry({ number: 3, updatedAt: "2026-07-05T00:30:00.5Z" }),
    ];
    const merged = mergePullRequestLists([
      [ENV_1, answer({ entries: entries.slice(0, 2) })],
      [ENV_2, answer({ entries: entries.slice(2) })],
    ]);

    expect(merged?.entries.map((row) => row.number)).toEqual([3, 2, 1]);
  });

  it("tags every row with the environment that read it, newest first", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer({ entries: [entry({ number: 1, updatedAt: "2026-07-01T00:00:00Z" })] })],
      [ENV_2, answer({ entries: [entry({ number: 2, updatedAt: "2026-08-01T00:00:00Z" })] })],
    ]);
    expect(merged?.entries.map((row) => [row.environmentId, row.number])).toEqual([
      [ENV_2, 2],
      [ENV_1, 1],
    ]);
  });

  it("tells two environments' copies of one pull request apart", () => {
    const row = entry({ number: 4 });
    expect(pullRequestEntryKey({ ...row, environmentId: ENV_1 })).not.toBe(
      pullRequestEntryKey({ ...row, environmentId: ENV_2 }),
    );
  });

  it.each([false, true])(
    "merges worktree batches without duplicate rows (reversed: %s)",
    (reverse) => {
      const older = entry({
        projectId: "worktree-1" as ProjectId,
        number: 4,
        updatedAt: "2026-07-01T00:00:00Z",
      });
      const newer = entry({
        projectId: "worktree-101" as ProjectId,
        number: 4,
        updatedAt: "2026-07-02T00:00:00Z",
      });
      const rows = reverse ? [newer, older] : [older, newer];
      const merged = mergePullRequestLists([
        ...rows.map((row) => [ENV_1, answer({ entries: [row] })] as const),
        [ENV_2, answer({ entries: [older] })],
      ]);
      expect(merged?.entries).toEqual([{ ...newer, environmentId: ENV_1 }]);
    },
  );

  it("keeps a pull request two environments read on the first environment that answered", () => {
    const older = entry({ number: 4, updatedAt: "2026-07-01T00:00:00Z" });
    const newer = entry({ number: 4, updatedAt: "2026-07-02T00:00:00Z" });
    const merged = mergePullRequestLists([
      [ENV_1, answer({ entries: [older] })],
      [ENV_2, answer({ entries: [newer] })],
    ]);
    expect(merged?.entries).toEqual([{ ...older, environmentId: ENV_1 }]);
  });

  it("keeps Azure pull requests from distinct projects with the same repository name and number", () => {
    const first = entry({
      provider: SourceControlProviderKind.make("azure-devops"),
      host: "dev.azure.com",
      repository: "web",
      number: 4,
      projectId: "azure-first" as ProjectId,
      url: "https://dev.azure.com/acme/first/_git/web/pullrequest/4",
    });
    const second = {
      ...first,
      projectId: "azure-second" as ProjectId,
      url: "https://dev.azure.com/acme/second/_git/web/pullrequest/4",
    };
    const merged = mergePullRequestLists([[ENV_1, answer({ entries: [first, second] })]]);
    expect(merged?.entries).toEqual(
      [first, second].map((entry) => ({ ...entry, environmentId: ENV_1 })),
    );
  });

  // regression: #6490 one environment's error showed on every environment
  it("keeps project errors scoped to the environment that reported them", () => {
    const error = {
      projectId: "project-1" as ProjectId,
      projectTitle: "Web",
      message: "Not signed in",
    } as const;
    const merged = mergePullRequestLists([
      [ENV_1, answer({ errors: [error] })],
      [ENV_2, answer()],
    ]);

    expect(merged?.errors).toEqual([{ ...error, environmentId: ENV_1 }]);
  });

  it("counts a listing with no rows as empty even when a project could not be read", () => {
    const error = {
      projectId: "project-1" as ProjectId,
      projectTitle: "Web",
      message: "acme/web could not be read.",
    } as const;
    const data = mergePullRequestLists([[ENV_1, answer({ errors: [error] })]]);

    expect(pullRequestListAnsweredEmpty({ data, isPending: false, error: null })).toBe(true);
    expect(pullRequestListAnsweredEmpty({ data, isPending: true, error: null })).toBe(false);
  });

  it("folds a host reached from two environments into one switcher row", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer()],
      [
        ENV_2,
        answer({
          providers: [
            {
              host: "github.com",
              kind: SourceControlProviderKind.make("github"),
              searchesOnHost: false,
              projectCount: 2,
              configured: false,
              detail: "Not signed in.",
            },
          ],
        }),
      ],
    ]);
    expect(merged?.providers).toEqual([
      {
        host: "github.com",
        kind: "github",
        searchesOnHost: false,
        projectCount: 3,
        configured: true,
        detail: null,
      },
    ]);
  });

  it("keeps each environment's continuation to itself", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer({ nextCursors: { "github.com pingdotgg/t3code": "cursor-1" } })],
      [ENV_2, answer()],
    ]);
    expect(merged?.nextCursors).toEqual({
      [ENV_1]: { "github.com pingdotgg/t3code": "cursor-1" },
    });
  });

  it("reads the same key whichever order the environments connected in", () => {
    expect(pullRequestEnvironmentSetKey(["env-2", "env-1"])).toBe(
      pullRequestEnvironmentSetKey(["env-1", "env-2"]),
    );
  });

  it("tells a continuation answered with the cursors it asked with from one that moved on", () => {
    const asked = { [ENV_1]: { "github.com acme/docs": "a", "github.com acme/web": "b" } };

    expect(
      samePullRequestListCursors(
        { [ENV_1]: { "github.com acme/web": "b", "github.com acme/docs": "a" } },
        asked,
      ),
    ).toBe(true);
    expect(samePullRequestListCursors({ [ENV_1]: { "github.com acme/docs": "a" } }, asked)).toBe(
      false,
    );
    expect(
      samePullRequestListCursors(
        { [ENV_1]: { "github.com acme/docs": "a", "github.com acme/web": "c" } },
        asked,
      ),
    ).toBe(false);
    expect(samePullRequestListCursors(asked, null)).toBe(false);
  });

  it("keeps continuations from every project batch on the same environment", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer({ truncated: true, nextCursors: { "github.com acme/first": "cursor-1" } })],
      [ENV_1, answer({ truncated: true, nextCursors: { "github.com acme/second": "cursor-2" } })],
    ]);
    expect(merged?.nextCursors).toEqual({
      [ENV_1]: { "github.com acme/first": "cursor-1", "github.com acme/second": "cursor-2" },
    });
    expect(merged?.truncatedEnvironments).toEqual([ENV_1]);
  });
});

describe('who "I" am, per server', () => {
  const answer = (viewers: Record<string, string>, entries: ReadonlyArray<PullRequestListEntry>) =>
    ({
      viewers,
      providers: [],
      entries,
      errors: [],
      truncated: false,
      nextCursors: {},
    }) as Parameters<typeof mergePullRequestLists>[0][number][1];
  const byBilal = { login: "Bilal", name: null, avatarUrl: null };

  it("does not let one server's account decide who authored another server's rows", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer({ "github.com": "Bilal" }, [entry({ number: 1, author: byBilal })])],
      [ENV_2, answer({ "github.com": "Octocat" }, [entry({ number: 2, author: byBilal })])],
    ])!;

    const groups = groupPullRequestsByInvolvement(merged.entries, merged.viewers);
    expect(
      groups.find((group) => group.key === "authored")?.entries.map((row) => row.number),
    ).toEqual([1]);
    expect(
      filterPullRequestsByInvolvement(merged.entries, merged.viewers, "authored").map(
        (row) => row.number,
      ),
    ).toEqual([1]);
  });

  it("keeps repository accounts separate on one server and host through merging and reload", () => {
    const merged = mergePullRequestLists([
      [
        ENV_1,
        answer({ "github.com": "Bilal" }, [
          entry({ number: 1, viewer: "Bilal", author: byBilal }),
          entry({
            number: 2,
            projectId: "project-2" as ProjectId,
            repository: "octocat/work",
            viewer: "Octocat",
            author: { login: "octocat", name: null, avatarUrl: null },
          }),
          entry({
            number: 3,
            projectId: "project-2" as ProjectId,
            repository: "octocat/work",
            viewer: "Octocat",
            author: byBilal,
            viewerReviewRequested: true,
          }),
        ]),
      ],
    ])!;
    const held = new Map<string, string>();
    const storage = {
      getItem: (key: string) => held.get(key) ?? null,
      setItem: (key: string, value: string) => void held.set(key, value),
    };
    const answerStorage = {
      ...storage,
      removeItem: (key: string) => void held.delete(key),
      key: (index: number) => [...held.keys()][index] ?? null,
      get length() {
        return held.size;
      },
    };
    const target = { environmentId: ENV_1, input: { state: "open" as const } };
    rememberPullRequestListAnswer(answerStorage, target, {
      ...merged,
      viewers: { "github.com": "Bilal" },
      errors: [],
      nextCursors: {},
    });
    const restored = restorePullRequestList(answerStorage, [target])!;
    expect(restored).not.toBeNull();

    for (const { entries, viewers } of [merged, restored]) {
      expect(entries.map((row) => pullRequestEntryViewer(row, viewers))).toEqual([
        "bilal",
        "octocat",
        "octocat",
      ]);
      expect(
        filterPullRequestsByInvolvement(entries, viewers, "authored").map((row) => row.number),
      ).toEqual([1, 2]);
      expect(
        filterPullRequestsByInvolvement(entries, viewers, "reviewing").map((row) => row.number),
      ).toEqual([3]);
      expect(
        groupPullRequestsByInvolvement(entries, viewers).map((group) => [
          group.key,
          group.entries.map((row) => row.number),
        ]),
      ).toEqual([
        ["authored", [1, 2]],
        ["reviewRequested", [3]],
      ]);
      expect(
        entries
          .filter((row) =>
            matchesPullRequestFilters(row, { author: "me" }, pullRequestEntryViewer(row, viewers)),
          )
          .map((row) => row.number),
      ).toEqual([1, 2]);
    }
  });

  it("does not let another workspace replace the same pull request's account or priority group", () => {
    const mine = entry({ number: 1, viewer: "Bilal", author: byBilal });
    const reviewing = entry({
      number: 1,
      projectId: "project-2" as ProjectId,
      viewer: "Octocat",
      author: byBilal,
      viewerReviewRequested: true,
    });
    const entries = [mine, reviewing];
    const entriesByKey = new Map(entries.map((row) => [pullRequestEntryKey(row), row]));

    expect(entriesByKey.size).toBe(2);
    expect(partitionPullRequestsWithPriority(entries, [mine], [reviewing])).toEqual([
      { key: "authored", label: "Authored", entries: [mine] },
      { key: "reviewRequested", label: "Review requested", entries: [reviewing] },
    ]);
    expect(
      pullRequestStatsBatches(entriesByKey, new Set(entriesByKey.keys()))[0]?.input.refs,
    ).toEqual([
      { projectId: mine.projectId, host: mine.host, repository: mine.repository, number: 1 },
      {
        projectId: reviewing.projectId,
        host: reviewing.host,
        repository: reviewing.repository,
        number: 1,
      },
    ]);
  });

  it("still reads a single server's host-keyed viewers, which is what a snapshot carries", () => {
    expect(
      filterPullRequestsByInvolvement(
        [entry({ number: 1, author: byBilal })],
        { "github.com": "Bilal" },
        "authored",
      ).map((row) => row.number),
    ).toEqual([1]);
  });

  it("names the servers with more rows and no cursor to reach them by", () => {
    const merged = mergePullRequestLists([
      [
        ENV_1,
        { ...answer({}, []), truncated: true, nextCursors: { "github.com acme/web": "cursor-1" } },
      ],
      [ENV_2, { ...answer({}, []), truncated: true }],
    ])!;

    expect(merged.truncatedEnvironments).toEqual([ENV_1, ENV_2]);
    expect(Object.keys(merged.nextCursors)).toEqual([ENV_1]);
  });
});

describe("the project an id names", () => {
  const projects = [
    { id: "project-1", environmentId: ENV_1 },
    { id: "project-1", environmentId: ENV_2 },
    { id: "project-2", environmentId: ENV_2 },
  ];

  it("takes the server it was given", () => {
    expect(findScopedProject(projects, ENV_2, "project-1")?.environmentId).toBe(ENV_2);
  });

  it("answers a bare id only where one server has it", () => {
    expect(findScopedProject(projects, null, "project-2")?.environmentId).toBe(ENV_2);
    expect(findScopedProject(projects, null, "project-1")).toBeUndefined();
  });

  it("answers nothing for a server that does not have it", () => {
    expect(findScopedProject(projects, ENV_1, "project-2")).toBeUndefined();
  });
});

describe("which environments a listing should ask", () => {
  const ENV_3 = "env-3" as EnvironmentId;
  const environmentIds = [ENV_1, ENV_2, ENV_3];

  it("asks only the owning server once the project is unambiguous", () => {
    const projects = [{ id: "project-1", environmentId: ENV_2 }];
    expect(
      resolveQueryEnvironmentIds(
        environmentIds,
        projects,
        { environmentId: ENV_2 },
        "project-1",
        true,
      ),
    ).toEqual([ENV_2]);
  });

  it("asks every environment when there is no project narrowing at all", () => {
    expect(resolveQueryEnvironmentIds(environmentIds, [], undefined, undefined, true)).toEqual(
      environmentIds,
    );
  });

  it("asks only the environments that actually hold an ambiguous bare id, never a third that doesn't", () => {
    const projects = [
      { id: "project-1", environmentId: ENV_1 },
      { id: "project-1", environmentId: ENV_2 },
    ];
    expect(
      resolveQueryEnvironmentIds(environmentIds, projects, undefined, "project-1", true),
    ).toEqual([ENV_1, ENV_2]);
  });

  it("asks nothing for a bare id no environment holds", () => {
    const projects = [{ id: "project-1", environmentId: ENV_1 }];
    expect(
      resolveQueryEnvironmentIds(environmentIds, projects, undefined, "project-9", true),
    ).toEqual([]);
  });

  it("asks every environment while the servers have not said what they hold yet", () => {
    expect(resolveQueryEnvironmentIds(environmentIds, [], undefined, "project-1", false)).toEqual(
      environmentIds,
    );
  });

  it("keeps the single-environment case unchanged", () => {
    const projects = [{ id: "project-1", environmentId: ENV_1 }];
    expect(resolveQueryEnvironmentIds([ENV_1], projects, undefined, "project-1", true)).toEqual([
      ENV_1,
    ]);
  });
});

describe("the server a saved selection names", () => {
  const known = new Set([ENV_1, ENV_2]);

  it("resolves to nothing yet for a server that is known but not ready, rather than falling back", () => {
    expect(resolveSelectedEnvironmentId(ENV_2, known, ENV_1)).toBe(ENV_2);
  });

  it("falls back for a server the workspace genuinely no longer has", () => {
    const goneServer = "env-gone" as EnvironmentId;
    expect(resolveSelectedEnvironmentId(goneServer, known, ENV_1)).toBe(ENV_1);
  });

  it("falls back to nothing when no server names a fallback either", () => {
    const goneServer = "env-gone" as EnvironmentId;
    expect(resolveSelectedEnvironmentId(goneServer, known, null)).toBeNull();
  });

  it("uses the fallback outright when nothing was named", () => {
    expect(resolveSelectedEnvironmentId(undefined, known, ENV_1)).toBe(ENV_1);
    expect(resolveSelectedEnvironmentId(undefined, known, null)).toBeNull();
  });
});

describe("the priority groups against a paginated feed", () => {
  const authoredRow = (number: number, updatedAt: string) =>
    entry({ number, updatedAt, author: { login: "Bilal", name: null, avatarUrl: null } });

  it("shows every authored row the host reported, not only the ones the feed page holds", () => {
    const newest = authoredRow(6039, "2026-08-11T08:00:00Z");
    const older = [
      authoredRow(5499, "2026-08-10T17:00:00Z"),
      authoredRow(5544, "2026-08-10T16:00:00Z"),
    ];
    const feed = [newest, entry({ number: 6123, updatedAt: "2026-08-11T09:00:00Z" })];

    const groups = partitionPullRequestsWithPriority(feed, [newest, ...older], []);

    expect(
      groups.find((group) => group.key === "authored")?.entries.map((row) => row.number),
    ).toEqual([6039, 5499, 5544]);
    expect(
      groups.find((group) => group.key === "others")?.entries.map((row) => row.number),
    ).toEqual([6123]);
  });
});

describe("pull request list overrides", () => {
  const entry = (number: number, state: "open" | "closed" | "merged") =>
    ({
      host: "github.com",
      repository: "pingdotgg/t3code",
      number,
      state,
      isDraft: false,
      updatedAt: "2026-07-01T00:00:00Z",
      labels: [],
    }) as unknown as PullRequestListEntry;
  const key = (row: { number: number }) => `#${row.number}`;

  it("maps the actions that change a row's state and nothing else", () => {
    const now = new Date("2026-07-02T00:00:00Z");
    expect(pullRequestOverrideAfterAction(entry(1, "open"), "close", now, 7)).toEqual({
      state: "closed",
      updatedAt: "2026-07-02T00:00:00.000Z",
      token: 7,
      at: now.getTime(),
    });
    expect(pullRequestOverrideAfterAction(entry(1, "closed"), "reopen", now, 1)?.state).toBe(
      "open",
    );
    expect(pullRequestOverrideAfterAction(entry(1, "open"), "merge", now, 1)?.state).toBe("merged");
    expect(pullRequestOverrideAfterAction(entry(1, "open"), "draft", now, 1)?.isDraft).toBe(true);
    expect(pullRequestOverrideAfterAction(entry(1, "open"), "update-branch", now, 1)).toBeNull();
  });

  it("writes the override over the row and drops it from a list whose state it left", () => {
    const rows = [entry(1, "open"), entry(2, "open")];
    const overrides = new Map([
      ["#1", { state: "closed" as const, updatedAt: "2026-07-03T00:00:00Z", token: 1, at: 0 }],
    ]);
    expect(
      applyPullRequestOverrides(rows, overrides, key, "open").map((row) => row.number),
    ).toEqual([2]);
    const all = applyPullRequestOverrides(rows, overrides, key, "all");
    expect(all.map((row) => [row.number, row.state])).toEqual([
      [1, "closed"],
      [2, "open"],
    ]);
    expect(applyPullRequestOverrides(rows, new Map(), key, "open")).toBe(rows);
  });

  it.each([
    ["open", [1]],
    ["closed", [2]],
    ["merged", [3]],
    ["all", [1, 2, 3]],
  ] as const)("filters host rows by %s after pending actions settle", (state, expected) => {
    const rows = [entry(1, "open"), entry(2, "closed"), entry(3, "merged")];
    expect(applyPullRequestOverrides(rows, new Map(), key, state).map((row) => row.number)).toEqual(
      expected,
    );
  });

  it("shows a reply's queued merge as open and never un-merges a merged row", () => {
    const reply = { state: "open", updatedAt: "2026-07-03T00:00:00Z", observedAt: 300 } as const;
    const override = pullRequestOverrideAfterAction(
      entry(1, "open"),
      "merge",
      new Date(900),
      1,
      reply as unknown as PullRequestSummary,
    )!;
    const overrides = new Map([["#1", override]]);
    expect(applyPullRequestOverrides([entry(1, "open")], overrides, key, "open")).toMatchObject([
      { state: "open", updatedAt: reply.updatedAt, observedAt: 300 },
    ]);
    expect(
      applyPullRequestOverrides([entry(1, "merged")], overrides, key, "all").map(
        (row) => row.state,
      ),
    ).toEqual(["merged"]);
  });

  it("keeps a confirmed close hidden when its override is cleared", () => {
    const at = 1_000_000;
    const rows = [entry(1, "closed"), entry(2, "open"), entry(3, "merged")];
    const overrides = new Map([
      ["#1", { state: "closed" as const, updatedAt: "2026-07-03T00:00:00Z", token: 1, at }],
    ]);
    const settled = settlePullRequestOverrides(overrides, rows, key, at + 5_000);
    expect(settled.size).toBe(0);
    expect(applyPullRequestOverrides(rows, settled, key, "open").map((row) => row.number)).toEqual([
      2,
    ]);
  });

  it("hands back the held object for a row a refresh did not change", () => {
    const previous = [entry(1, "open"), entry(2, "open")];
    const next = [{ ...entry(1, "open") }, { ...entry(2, "open"), state: "merged" as const }];
    const reused = reusePullRequestEntries(previous, next, key);
    expect(reused[0]).toBe(previous[0]);
    expect(reused[1]).toBe(next[1]);
    expect(
      reusePullRequestEntries(previous, [{ ...entry(1, "open") }, { ...entry(2, "open") }], key),
    ).toBe(previous);
  });
});

describe("pull request list override settlement", () => {
  const entry = (number: number, state: "open" | "closed" | "merged") =>
    ({ number, state, isDraft: false, labels: [] }) as unknown as PullRequestListEntry;
  const key = (row: { number: number }) => `#${row.number}`;

  it("keeps an override until an answer agrees with it", () => {
    const at = 1_000_000;
    const closed = { state: "closed" as const, updatedAt: "2026-07-03T00:00:00Z", token: 1, at };
    const overrides = new Map([["#1", closed]]);
    expect(settlePullRequestOverrides(overrides, [entry(1, "open")], key, at + 5_000)).toBe(
      overrides,
    );
    expect(settlePullRequestOverrides(overrides, [entry(2, "open")], key, at + 5_000).size).toBe(1);
    expect(settlePullRequestOverrides(overrides, [entry(1, "closed")], key, at + 5_000).size).toBe(
      0,
    );
    expect(settlePullRequestOverrides(overrides, [entry(1, "open")], key, at + 90_000).size).toBe(
      0,
    );
  });

  it("does not hand back the old order when only the order changed", () => {
    const previous = [entry(1, "open"), entry(2, "open")];
    const swapped = reusePullRequestEntries(previous, [entry(2, "open"), entry(1, "open")], key);
    expect(swapped).not.toBe(previous);
    expect(swapped.map((row) => row.number)).toEqual([2, 1]);
  });
});

describe("pull request quick actions", () => {
  const summary = (host: string, kind: string, actions?: ReadonlyArray<PullRequestAction>) => ({
    host,
    kind: SourceControlProviderKind.make(kind),
    searchesOnHost: true,
    projectCount: 1,
    configured: true,
    detail: null,
    ...(actions === undefined ? {} : { actions }),
  });

  it("offers what each host reports, and the host's own set when a server reports none", () => {
    const actionsOf = pullRequestHostActions([
      summary("bitbucket.org", "bitbucket", ["merge", "close"]),
      summary("github.com", "github"),
      summary("gitlab.com", "gitlab"),
    ]);
    const bitbucket = actionsOf({
      host: "bitbucket.org",
      provider: SourceControlProviderKind.make("bitbucket"),
    });
    expect(pullRequestQuickActions({ state: "closed", isDraft: false }, bitbucket)).toEqual([]);
    const github = actionsOf({
      host: "github.com",
      provider: SourceControlProviderKind.make("github"),
    });
    expect(pullRequestQuickActions({ state: "open", isDraft: true }, github)).toEqual([
      "close",
      "ready",
    ]);
    const gitlab = actionsOf({
      host: "gitlab.com",
      provider: SourceControlProviderKind.make("gitlab"),
    });
    expect(pullRequestQuickActions({ state: "open", isDraft: false }, gitlab)).toEqual([]);
  });
});

describe("refresh page size", () => {
  const twoPagesAcrossFourRepositories = (provider: "github" | "gitlab") =>
    ["a", "b", "c", "d"].flatMap((name) =>
      Array.from({ length: 198 }, (_, index) =>
        entry({
          number: index + 1,
          provider: SourceControlProviderKind.make(provider),
          repository: `pingdotgg/${name}`,
        }),
      ),
    );

  it("asks each repository for its own rows where repositories are read one at a time", () => {
    expect(largestPullRequestReadCount(twoPagesAcrossFourRepositories("gitlab"))).toBe(198);
  });

  it("asks for the whole host where one search reads every repository", () => {
    expect(largestPullRequestReadCount(twoPagesAcrossFourRepositories("github"))).toBe(792);
  });
});

describe("findProjectForRepository", () => {
  it("resolves Azure bare names using matching project and environment scope", () => {
    const azure = (id: string, environmentId: string, path: string) => ({
      id,
      environmentId,
      repositoryIdentity: {
        canonicalKey: `dev.azure.com/${path}`,
        locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl: "" },
        provider: SourceControlProviderKind.make("azure-devops"),
        displayName: path,
        owner: "contoso",
        name: path.split("/").at(-1)!,
      },
    });
    const payments = azure("p1", ENV_1, "contoso/payments/_git/api");
    const billing = azure("p2", ENV_1, "contoso/billing/_git/api");
    const remoteBilling = azure("p2", ENV_2, "contoso/billing/_git/api");
    const unrelated = azure("p3", ENV_2, "contoso/billing/_git/web");
    const projects = [payments, billing, remoteBilling, unrelated];

    expect(findProjectForRepository(projects, { repository: "api" })).toBe(payments);
    expect(
      findProjectForRepository(projects, {
        repository: "api",
        scopedProjectId: "p2",
        scopedEnvironmentId: ENV_2,
      }),
    ).toBe(remoteBilling);
    expect(
      findProjectForRepository(projects, {
        repository: "api",
        scopedProjectId: "p3",
        scopedEnvironmentId: ENV_2,
      }),
    ).toBe(payments);
  });

  it("keeps repository matches on the selected environment when project IDs overlap", () => {
    const project = (id: string, environmentId: string, repository: string) => ({
      id,
      environmentId,
      repositoryIdentity: {
        canonicalKey: `github.com/${repository}`,
        locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl: "" },
        provider: SourceControlProviderKind.make("github"),
        displayName: repository,
      },
    });
    const unrelated = project("p1", ENV_1, "acme/web");
    const local = project("p2", ENV_1, "acme/api");
    const remote = project("p1", ENV_2, "acme/api");
    const projects = [unrelated, local, remote];

    expect(findProjectForRepository(projects, { repository: "acme/api" })).toBe(local);
    expect(
      findProjectForRepository(projects, {
        repository: "acme/api",
        selectedEnvironmentId: ENV_2,
      }),
    ).toBe(remote);
    expect(
      findProjectForRepository(projects, {
        repository: "acme/web",
        selectedEnvironmentId: ENV_2,
      }),
    ).toBeUndefined();
    expect(
      findProjectForRepository(projects, {
        repository: "acme/api",
        selectedEnvironmentId: "env-connecting",
      }),
    ).toBeUndefined();
  });

  it.each([
    ["gitlab", "t3tools/platform/t3code", "T3Tools/Platform/T3Code"],
    ["github", "t3tools/t3code", "T3Tools/T3Code"],
  ] as const)(
    "selects the %s repository on the requested host despite a scope on another host",
    (provider, repository, displayName) => {
      const project = (host: string) => ({
        id: host,
        environmentId: ENV_1,
        repositoryIdentity: {
          canonicalKey: `${host}/${repository}`,
          locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl: "" },
          provider: SourceControlProviderKind.make(provider),
          displayName,
          owner: "t3tools",
          name: "t3code",
        },
      });
      const publicProject = project(`${provider}.com`);
      const enterpriseProject = project(`${provider}.acme.test`);
      const projects = [publicProject, enterpriseProject];

      expect(
        findProjectForRepository(projects, {
          repository: repository.toUpperCase(),
          host: `${provider}.ACME.TEST`,
          scopedProjectId: publicProject.id,
          scopedEnvironmentId: ENV_1,
        }),
      ).toBe(enterpriseProject);
    },
  );
});

describe("filter picker choices", () => {
  const actor = (login: string, name: string | null = null) => ({ login, name, avatarUrl: null });

  it("offers authors the host found that no loaded row carries, after the loaded ones", () => {
    const loaded = [
      { actor: actor("julius", "Julius"), count: 4, mergedCount: 3 },
      { actor: actor("theo"), count: 1, mergedCount: 0 },
    ];

    const choices = pullRequestAuthorChoices(
      loaded,
      [actor("Julius"), actor("juliana", "Juliana")],
      "jul",
    );

    expect(choices.map((choice) => [choice.actor.login, choice.count])).toEqual([
      ["julius", 4],
      ["juliana", 0],
    ]);
  });

  it("keeps showing an author picked from the host's search once the search clears", () => {
    const loaded = [{ actor: actor("julius"), count: 4, mergedCount: 3 }];
    const hosted = [actor("Juliana", "Juliana")];

    expect(selectedPullRequestAuthor(loaded, hosted, "juliana")?.actor).toEqual(
      actor("Juliana", "Juliana"),
    );
    expect(selectedPullRequestAuthor(loaded, [], "juliana")?.actor.login).toBe("juliana");
    expect(selectedPullRequestAuthor(loaded, hosted, "JULIUS")?.count).toBe(4);
    expect(selectedPullRequestAuthor(loaded, hosted, undefined)).toBeUndefined();
  });

  it("puts the host's authors after the first loaded matches rather than after all of them", () => {
    const loaded = Array.from({ length: 40 }, (_, index) => ({
      actor: actor(`dev-${index}`),
      count: 1,
      mergedCount: 0,
    }));

    const choices = pullRequestAuthorChoices(loaded, [actor("dev-from-host")], "dev");

    expect(choices.slice(0, 30).map((choice) => choice.actor.login)).toContain("dev-from-host");
  });

  it("keeps a loaded label's count when only the host's search found it", () => {
    const loaded = [{ name: "size:XL", color: "d93f0b", count: 7 }];

    const choices = pullRequestLabelChoices(
      loaded,
      [
        { name: "size:XL", color: "d93f0b" },
        { name: "bug", color: null },
      ],
      "xl-ish",
    );

    expect(choices).toEqual([
      { name: "size:XL", color: "d93f0b", count: 7 },
      { name: "bug", color: null, count: 0 },
    ]);
  });

  it("restores a selected label's color and count from loaded facets or host labels", () => {
    const loaded = [{ name: "bug", color: "d73a4a", count: 5 }];
    const hosted = [{ name: "size:XL", color: "d93f0b" }];

    expect(selectedPullRequestLabels(loaded, hosted, ["BUG", "size:xl", "custom"])).toEqual([
      { name: "bug", color: "d73a4a", count: 5 },
      { name: "size:XL", color: "d93f0b", count: 0 },
      { name: "custom", color: null, count: 0 },
    ]);
  });

  it("keeps a host-only label's color after the host answers a new search without it", () => {
    const first = rememberPullRequestLabels([], [{ name: "release-blocker", color: "b60205" }]);
    const next = rememberPullRequestLabels(first, [{ name: "docs", color: "0075ca" }]);

    expect(selectedPullRequestLabels([], next, ["release-blocker"])).toEqual([
      { name: "release-blocker", color: "b60205", count: 0 },
    ]);
    expect(rememberPullRequestLabels(next, [{ name: "docs", color: "0075ca" }])).toBe(next);
  });

  it("keeps a host-only author's avatar after the host answers a new search without them", () => {
    const juliana = { login: "Juliana", name: "Juliana", avatarUrl: "https://host/juliana.png" };
    const first = rememberPullRequestAuthors([], [juliana]);
    const next = rememberPullRequestAuthors(first, [actor("theo")]);

    expect(selectedPullRequestAuthor([], next, "juliana")?.actor).toEqual(juliana);
    expect(rememberPullRequestAuthors(next, [actor("theo")])).toBe(next);
    expect(rememberPullRequestAuthors(next, [])).toBe(next);

    const moved = { ...juliana, avatarUrl: "https://host/juliana-new.png" };
    expect(
      selectedPullRequestAuthor([], rememberPullRequestAuthors(first, [moved]), "juliana")?.actor,
    ).toEqual(moved);
  });
});

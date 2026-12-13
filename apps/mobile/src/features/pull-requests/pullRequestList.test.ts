import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestListEntry,
  type PullRequestListResult,
} from "@t3tools/contracts";
import {
  appendPullRequestListPage,
  DEFAULT_PR_LIST_CONTROLS,
  filterPullRequestList,
  mergePullRequestListEntries,
  mergeEnvironmentPullRequestPages,
  nextPullRequestListInput,
  PR_LIST_PAGE_SIZE,
  pullRequestLabelColor,
  pullRequestListFacets,
  pullRequestListCoveredRepositories,
  pullRequestListHead,
  pullRequestListInput,
  pullRequestListReviewStatus,
  pullRequestListRowsAreEqual,
  scopedPullRequestListKey,
} from "./pullRequestList";

function entry(number: number, patch: Partial<PullRequestListEntry> = {}): PullRequestListEntry {
  const host = patch.host ?? "github.com";
  const repository = patch.repository ?? "org/repo";
  return {
    number,
    provider: SourceControlProviderKind.make("github"),
    host,
    repository,
    projectId: "project" as PullRequestListEntry["projectId"],
    projectTitle: "Project",
    title: `Change ${number}`,
    url: `https://${host}/${repository}/pull/${number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "unknown",
    additions: 0,
    deletions: 0,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: `2026-10-${String(number).padStart(2, "0")}T00:00:00Z`,
    observedAt: 1,
    viewerReviewRequested: false,
    labels: [],
    ...patch,
  };
}
function page(
  entries: readonly PullRequestListEntry[],
  nextCursors: PullRequestListResult["nextCursors"] = {},
): PullRequestListResult {
  return {
    entries,
    nextCursors,
    truncated: Object.keys(nextCursors).length > 0,
    viewers: { "github.com": "octocat" },
    providers: [],
    errors: [],
  };
}

describe("recycled PR list rows", () => {
  const scopedEntry = (patch: Partial<PullRequestListEntry> = {}) => ({
    ...entry(1, patch),
    environmentId: EnvironmentId.make("env-one"),
  });

  it("keeps an unchanged row through provider refreshes and newly allocated labels and authors", () => {
    const labels = [{ name: "bug", color: "ff0000" }];
    expect(
      pullRequestListRowsAreEqual(
        scopedEntry({ labels }),
        scopedEntry({ labels: labels.map((label) => ({ ...label })), observedAt: 20 }),
      ),
    ).toBe(true);
  });

  it.each([
    { title: "New title" },
    { additions: 8 },
    { deletions: 4 },
    { checksState: "failing" as const },
    { reviewDecision: "approved" as const },
    { viewerReviewRequested: true },
    { viewer: "another-account" },
    { expectedAccountId: "202" },
    { isDraft: true },
    { state: "closed" as const },
    { mergeability: "conflicting" as const },
    { baseBranch: "release" },
    { author: { login: "another", name: null, avatarUrl: null } },
    { author: { login: "octocat", name: null, avatarUrl: "https://example.com/avatar.png" } },
    { labels: [{ name: "bug", color: "ff0000" }] },
    { stack: { number: 1, position: 2, size: 3, base: "main" } },
  ])("updates the row when visible status or quick actions change: %j", (patch) => {
    expect(pullRequestListRowsAreEqual(scopedEntry(), scopedEntry(patch))).toBe(false);
  });
});

describe("mobile PR list pagination", () => {
  it("continues only the repositories that have more, preserving the query and filters", () => {
    const first = pullRequestListHead(
      null,
      page([entry(3)], { "github.com org/repo": "opaque-boundary" }),
    );
    expect(
      nextPullRequestListInput(first, {
        state: "open",
        query: "fix",
        filters: { draft: "hide" },
        limit: 30,
      }),
    ).toEqual({
      state: "open",
      query: "fix",
      filters: { draft: "hide" },
      limit: 30,
      cursors: { "github.com org/repo": "opaque-boundary" },
    });
    const next = appendPullRequestListPage(first, page([entry(2), entry(1)]), {
      state: "open",
      cursors: first.nextCursors,
    });
    expect(next.entries.map((row) => row.number)).toEqual([3, 2, 1]);
    expect(nextPullRequestListInput(next, { state: "open" })).toBeNull();
  });
  it("deduplicates page boundaries and never overwrites a fresh row with an older slice", () => {
    const current = entry(2, { title: "Retitled", observedAt: 20 });
    expect(
      mergePullRequestListEntries([current], [entry(2, { observedAt: 10 }), entry(1)]),
    ).toEqual([current, entry(1)]);
    expect(
      mergePullRequestListEntries([entry(1)], [entry(2, { host: "enterprise.test" }), entry(2)]),
    ).toHaveLength(3);
  });
  it("refreshes the head without dropping older loaded pages or rewinding their cursor", () => {
    const first = pullRequestListHead(null, page([entry(3)], { repo: "first" }));
    const continued = appendPullRequestListPage(first, page([entry(2)], { repo: "second" }), {
      state: "open",
      cursors: first.nextCursors,
    });
    const updated = pullRequestListHead(
      continued,
      page([entry(4), entry(3, { title: "New title", observedAt: 2 })], { repo: "first-new" }),
    );
    expect(updated.entries.map((row) => row.number)).toEqual([4, 3, 2]);
    expect(updated.entries[1]?.title).toBe("New title");
    expect(updated.nextCursors).toEqual({ repo: "second" });
    expect(pullRequestListHead(updated, updated.head)).toBe(updated);
  });
  it("keeps same-repository rows from two projects through pagination and viewer refreshes", () => {
    const personal = entry(1, {
      viewer: "personal",
      expectedAccountId: "101",
      projectId: ProjectId.make("personal"),
    });
    const work = entry(1, {
      viewer: "work",
      expectedAccountId: "202",
      projectId: ProjectId.make("work"),
    });
    const first = pullRequestListHead(
      null,
      page([personal], { personal: "next-personal", work: "next-work" }),
    );
    const continued = appendPullRequestListPage(first, page([work]), { state: "open" });
    const refreshed = { ...work, viewer: "new-work", expectedAccountId: "303", observedAt: 2 };
    const next = pullRequestListHead(continued, page([refreshed]));
    expect(next.entries).toEqual([personal, refreshed]);
    expect(nextPullRequestListInput(first, { state: "open" })?.cursors).toEqual({
      personal: "next-personal",
      work: "next-work",
    });
    expect(
      filterPullRequestList(next.entries, DEFAULT_PR_LIST_CONTROLS, {}, "", new Set()),
    ).toEqual([personal, refreshed]);
  });
});

describe("all-environment PR list", () => {
  const cups = EnvironmentId.make("cups");
  const mbp = EnvironmentId.make("mbp");
  it("combines independent pages while preserving each project and environment for navigation", () => {
    const first = pullRequestListHead(null, page([entry(3), entry(1)], { repo: "cups-next" }));
    const second = pullRequestListHead(null, page([entry(2), entry(1)], { repo: "mbp-next" }));
    const merged = mergeEnvironmentPullRequestPages([
      { environmentId: cups, pages: first },
      { environmentId: mbp, pages: second },
    ]);
    const rows = filterPullRequestList(
      merged.entries,
      DEFAULT_PR_LIST_CONTROLS,
      merged.viewers,
      "",
      merged.localSearchHosts,
    );
    expect(rows.map((row) => [row.number, row.environmentId])).toEqual([
      [3, cups],
      [2, mbp],
      [1, cups],
      [1, mbp],
    ]);
    expect(scopedPullRequestListKey(rows[1]!)).toBe('mbp:["project","github.com","org/repo",2,""]');
    expect(nextPullRequestListInput(first, { state: "open" })?.cursors).toEqual({
      repo: "cups-next",
    });
    expect(nextPullRequestListInput(second, { state: "open" })?.cursors).toEqual({
      repo: "mbp-next",
    });
    const continued = appendPullRequestListPage(first, page([entry(4)]), {
      state: "open",
      cursors: first.nextCursors,
    });
    expect(nextPullRequestListInput(continued, { state: "open" })).toBeNull();
    expect(nextPullRequestListInput(second, { state: "open" })?.cursors).toEqual({
      repo: "mbp-next",
    });
  });
  it("uses the viewer account and search support from each environment", () => {
    const remote = {
      ...page([entry(1, { author: { login: "other", name: null, avatarUrl: null } })]),
      viewers: { "github.com": "other" },
    };
    const local = page([entry(1), entry(2)]);
    const merged = mergeEnvironmentPullRequestPages([
      { environmentId: cups, pages: pullRequestListHead(null, remote) },
      { environmentId: mbp, pages: pullRequestListHead(null, local) },
    ]);
    const byMe = filterPullRequestList(
      merged.entries,
      { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" },
      merged.viewers,
      "",
      merged.localSearchHosts,
    );
    expect(byMe.map((row) => [row.number, row.environmentId])).toEqual([
      [2, mbp],
      [1, cups],
      [1, mbp],
    ]);
    const localOnlySearch = new Set([`${cups} github.com`]);
    const searched = filterPullRequestList(
      merged.entries,
      DEFAULT_PR_LIST_CONTROLS,
      merged.viewers,
      "body match",
      localOnlySearch,
    );
    expect(searched.map((row) => [row.number, row.environmentId])).toEqual([
      [2, mbp],
      [1, mbp],
    ]);
  });
});

describe("mobile PR scan and filters", () => {
  it("shows review verdicts separately from checks and prioritizes changes requested", () => {
    expect(
      pullRequestListReviewStatus({
        reviewDecision: "changes-requested",
        viewerReviewRequested: true,
      })?.accessibleLabel,
    ).toBe("Changes requested");
    expect(
      pullRequestListReviewStatus({ reviewDecision: "approved", viewerReviewRequested: false })
        ?.label,
    ).toBe("Approved");
    expect(pullRequestListReviewStatus({ viewerReviewRequested: true })?.label).toBe("Your review");
    expect(pullRequestListReviewStatus({ viewerReviewRequested: false })).toBeNull();
  });
  it("matches local-search rows typed without their accents", () => {
    const rows = [entry(1, { title: "Fix Ren\u00e9e" }), entry(2)];
    const filtered = filterPullRequestList(
      rows,
      DEFAULT_PR_LIST_CONTROLS,
      {},
      "Renee",
      new Set(["github.com"]),
    );
    expect(filtered.map((row) => row.number)).toEqual([1]);
  });
  it("resolves authored and author:me per host rather than mixing account identities", () => {
    const rows = [entry(1), entry(2, { host: "enterprise.test" })];
    const viewers = { "github.com": "Octocat", "enterprise.test": "someone-else" };
    expect(
      filterPullRequestList(
        rows,
        { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" },
        viewers,
        "",
        new Set(),
      ).map((row) => row.number),
    ).toEqual([1]);
    expect(
      filterPullRequestList(
        rows,
        { ...DEFAULT_PR_LIST_CONTROLS, filters: { author: "me" } },
        viewers,
        "",
        new Set(),
      ).map((row) => row.number),
    ).toEqual([1]);
    expect(
      filterPullRequestList(rows, DEFAULT_PR_LIST_CONTROLS, viewers, "author:@me", new Set()).map(
        (row) => row.number,
      ),
    ).toEqual([1]);
  });
  it("prefers each project's viewer for authored and author:me on the same host", () => {
    const personal = entry(1, {
      projectId: ProjectId.make("personal"),
      viewer: "personal",
      author: { login: "PERSONAL", name: null, avatarUrl: null },
    });
    const work = entry(1, {
      projectId: ProjectId.make("work"),
      viewer: "work",
      author: { login: "WORK", name: null, avatarUrl: null },
    });
    const other = entry(2, { viewer: "work" });
    for (const controls of [
      { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" as const },
      { ...DEFAULT_PR_LIST_CONTROLS, filters: { author: "me" } },
    ]) {
      expect(
        filterPullRequestList(
          [personal, work, other],
          controls,
          { "github.com": "octocat" },
          "",
          new Set(),
        ),
      ).toEqual([personal, work]);
    }
    const switched = { ...work, viewer: "other" };
    expect(
      filterPullRequestList(
        [personal, switched],
        { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" },
        { "github.com": "work" },
        "",
        new Set(),
      ),
    ).toEqual([personal]);
  });
  it("combines label groups, exclusions, draft and review filters", () => {
    const rows = [
      entry(1, {
        labels: [
          { name: "size:XS", color: null },
          { name: "bug", color: null },
        ],
        reviewDecision: "approved",
      }),
      entry(2, { isDraft: true, labels: [{ name: "bug", color: null }] }),
      entry(3, { labels: [{ name: "feature", color: null }] }),
    ];
    const filters = {
      draft: "hide" as const,
      review: "approved" as const,
      labels: [["SIZE:XS", "size:S"], ["bug"]],
      excludedLabels: ["feature"],
    };
    expect(
      filterPullRequestList(rows, { ...DEFAULT_PR_LIST_CONTROLS, filters }, {}, "", new Set()).map(
        (row) => row.number,
      ),
    ).toEqual([1]);
  });
  it("reads a typed draft qualifier as a filter and searches only the text left over", () => {
    expect(pullRequestListInput(DEFAULT_PR_LIST_CONTROLS, "draft:false fix")).toEqual({
      state: "open",
      involvement: "all",
      filters: { draft: "hide" },
      limit: PR_LIST_PAGE_SIZE,
      query: "fix",
    });
    const rows = [
      entry(1, { title: "Fix parser" }),
      entry(2, { title: "Fix drafts", isDraft: true }),
      entry(3),
    ];
    expect(
      filterPullRequestList(
        rows,
        DEFAULT_PR_LIST_CONTROLS,
        {},
        "draft:false fix",
        new Set(["github.com"]),
      ).map((row) => row.number),
    ).toEqual([1]);
  });
  it("keeps a shared repository's rows scoped to their environment, project, and account", () => {
    const personal = { ...entry(1, { expectedAccountId: "101" }), environmentId: "laptop" };
    const work = { ...entry(1, { expectedAccountId: "202" }), environmentId: "laptop" };
    const otherProject = {
      ...personal,
      projectId: ProjectId.make("other-project"),
    };
    const otherEnvironment = { ...personal, environmentId: "server" };
    expect(
      filterPullRequestList(
        [personal, work, otherProject, otherEnvironment, { ...personal }],
        DEFAULT_PR_LIST_CONTROLS,
        {},
        "",
        new Set(),
      ),
    ).toEqual([personal, work, otherProject, otherEnvironment]);
  });

  it("sorts loaded rows and builds unique author and label options", () => {
    const rows = [
      entry(1, { labels: [{ name: "bug", color: null }] }),
      entry(2, {
        labels: [
          { name: "bug", color: null },
          { name: "feature", color: null },
        ],
      }),
    ];
    expect(
      filterPullRequestList(
        rows,
        { ...DEFAULT_PR_LIST_CONTROLS, sort: "oldest" },
        {},
        "",
        new Set(),
      ).map((row) => row.number),
    ).toEqual([1, 2]);
    expect(pullRequestListFacets(rows)).toEqual({
      authors: ["octocat"],
      labels: ["bug", "feature"],
      labelColors: {},
    });
    expect(pullRequestLabelColor("ffab00")).toBe("#ffab00");
    expect(pullRequestLabelColor("not-a-color")).toBeNull();
  });

  it("lists a shared repository's row from a connected environment over an offline one", () => {
    const rows = [
      { ...entry(1), environmentId: "laptop" },
      { ...entry(1), environmentId: "server" },
    ];
    const pick = (connected: ReadonlySet<string>) =>
      filterPullRequestList(rows, DEFAULT_PR_LIST_CONTROLS, {}, "", new Set(), connected).map(
        (row) => row.environmentId,
      );
    expect(pick(new Set(["server"]))).toEqual(["server"]);
    expect(pick(new Set(["laptop", "server"]))).toEqual(["laptop"]);
    expect(pick(new Set())).toEqual(["laptop"]);

    // An offline environment's cached rows for a repository a connected environment listed are
    // stale (merged or closed PRs linger). Repositories that failed, live only offline, or sit in
    // another Azure DevOps organization under the same short name keep their offline rows.
    const connected = new Set(["desktop"]);
    const covered = pullRequestListCoveredRepositories(
      [
        {
          environmentId: "desktop",
          head: {
            viewers: { "github.com": "alice" },
            providers: [
              {
                host: "github.com",
                kind: SourceControlProviderKind.make("github"),
                searchesOnHost: true,
                projectCount: 2,
                configured: true,
                detail: null,
              },
              {
                host: "dev.azure.com",
                kind: SourceControlProviderKind.make("azure-devops"),
                searchesOnHost: false,
                projectCount: 1,
                configured: true,
                detail: null,
              },
            ],
            errors: [
              {
                projectId: "desktop-errored" as PullRequestListEntry["projectId"],
                projectTitle: "Errored",
                message: "Rate limited",
              },
            ],
          },
        },
      ],
      [
        {
          id: "desktop-shared",
          environmentId: "desktop",
          repositoryIdentity: { canonicalKey: "github.com/org/shared" },
        },
        {
          id: "desktop-errored",
          environmentId: "desktop",
          repositoryIdentity: { canonicalKey: "github.com/org/errored" },
        },
        {
          id: "desktop-azure",
          environmentId: "desktop",
          repositoryIdentity: { canonicalKey: "dev.azure.com/org-a/project/_git/web" },
        },
      ],
      connected,
    );
    const azure = (number: number, organization: string) => ({
      ...entry(number, {
        provider: SourceControlProviderKind.make("azure-devops"),
        host: "dev.azure.com",
        repository: "web",
        url: `https://dev.azure.com/${organization}/project/_git/web/pullrequest/${number}`,
      }),
      environmentId: "laptop",
    });
    const mixedRows = [
      { ...entry(1, { repository: "org/shared" }), environmentId: "desktop" },
      { ...entry(2, { repository: "org/shared" }), environmentId: "laptop" },
      { ...entry(3, { repository: "org/errored" }), environmentId: "laptop" },
      { ...entry(4, { repository: "org/only-laptop" }), environmentId: "laptop" },
      azure(5, "org-a"),
      azure(6, "org-b"),
    ];
    expect(
      filterPullRequestList(
        mixedRows,
        DEFAULT_PR_LIST_CONTROLS,
        {},
        "",
        new Set(),
        connected,
        covered,
      ).map((row) => row.number),
    ).toEqual([6, 4, 3, 1]);

    // "Authored by me" depends on who the offline environment is signed in as: only rows for the
    // same viewer are covered by the connected environment's answer.
    const authored = (number: number, login: string, environmentId: string) => ({
      ...entry(number, {
        repository: "org/shared",
        author: { login, name: null, avatarUrl: null },
      }),
      environmentId,
    });
    expect(
      filterPullRequestList(
        [authored(10, "alice", "laptop"), authored(11, "bob", "other-laptop")],
        { ...DEFAULT_PR_LIST_CONTROLS, involvement: "authored" },
        { "laptop github.com": "alice", "other-laptop github.com": "bob" },
        "",
        new Set(),
        connected,
        covered,
      ).map((row) => row.number),
    ).toEqual([11]);
  });
});

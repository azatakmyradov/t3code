import {
  pullRequestListKey,
  type PullRequestListControls,
} from "@t3tools/client-runtime/pull-request-list";
import {
  boundPullRequestFilters,
  combinePullRequestFilters,
  parsePullRequestQuery,
} from "@t3tools/client-runtime/pull-request-query";
import {
  ProjectId,
  type EnvironmentId,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListResult,
} from "@t3tools/contracts";
import { mSource, msg, plural, part } from "gt-react-native";
import { compareTimestamps } from "../../lib/time";
import type { MessageResolver } from "../../i18n/messages";

export const PR_LIST_PAGE_SIZE = 30;
export {
  DEFAULT_PR_LIST_CONTROLS,
  distinctIgnoringCase,
  filterPullRequestList,
  includesIgnoringCase,
  pullRequestFilterChoices,
  pullRequestLabelColor,
  pullRequestLabelColors,
  pullRequestListCoveredRepositories,
  pullRequestListFacets,
  pullRequestListKey,
  pullRequestListRowsAreEqual,
  pullRequestProjectChoices,
  toggledPullRequestLabels,
  withoutScratchProjectScope,
  type PullRequestListControls,
} from "@t3tools/client-runtime/pull-request-list";

export type EnvironmentPullRequestListEntry = PullRequestListEntry & {
  readonly environmentId: EnvironmentId;
};

export const scopedPullRequestListKey = (entry: EnvironmentPullRequestListEntry) =>
  `${entry.environmentId}:${pullRequestListKey(entry)}`;

export function mergeEnvironmentPullRequestPages(
  sources: readonly { environmentId: EnvironmentId; pages: PullRequestListPages }[],
) {
  const viewers: Record<string, string> = {};
  const localSearchHosts = new Set<string>();
  const entries: EnvironmentPullRequestListEntry[] = [];
  const errors = [];
  for (const { environmentId, pages } of sources) {
    entries.push(...pages.entries.map((entry) => ({ ...entry, environmentId })));
    for (const [host, viewer] of Object.entries(pages.head.viewers))
      viewers[`${environmentId} ${host}`] = viewer;
    for (const provider of pages.head.providers)
      if (!provider.searchesOnHost) localSearchHosts.add(`${environmentId} ${provider.host}`);
    errors.push(...pages.head.errors.map((error) => ({ ...error, environmentId })));
  }
  return {
    entries,
    viewers,
    localSearchHosts,
    errors,
    continued: sources.some(({ pages }) => pages.continued),
  };
}

export function mergePullRequestListEntries(
  previous: readonly PullRequestListEntry[],
  incoming: readonly PullRequestListEntry[],
) {
  // A refreshed workspace row replaces its old account snapshot, while the render/selection
  // key still changes with the account so retained row actions cannot target the old identity.
  const keyFor = (entry: PullRequestListEntry) =>
    pullRequestListKey({ ...entry, expectedAccountId: undefined });
  const entries = new Map(previous.map((entry) => [keyFor(entry), entry]));
  for (const entry of incoming) {
    const key = keyFor(entry);
    const held = entries.get(key);
    if (!held || (entry.observedAt ?? 0) >= (held.observedAt ?? 0)) entries.set(key, entry);
  }
  return [...entries.values()].sort((a, b) => compareTimestamps(b.updatedAt, a.updatedAt));
}

export interface PullRequestListPages {
  readonly head: PullRequestListResult;
  readonly entries: readonly PullRequestListEntry[];
  readonly nextCursors: PullRequestListResult["nextCursors"];
  readonly truncated: boolean;
  readonly limit: number;
  readonly continued: boolean;
}

export function pullRequestListHead(
  previous: PullRequestListPages | null,
  head: PullRequestListResult,
): PullRequestListPages {
  if (previous?.head === head) return previous;
  return previous?.continued
    ? { ...previous, head, entries: mergePullRequestListEntries(previous.entries, head.entries) }
    : {
        head,
        entries: head.entries,
        nextCursors: head.nextCursors,
        truncated: head.truncated,
        limit: PR_LIST_PAGE_SIZE,
        continued: false,
      };
}

/** The recorded pages with the current list head on top; before any answer is recorded, the head alone. */
export function shownPullRequestListPages(
  recorded: PullRequestListPages | null,
  head: PullRequestListResult | null,
): PullRequestListPages | null {
  return head ? pullRequestListHead(recorded, head) : recorded;
}

export function patchPullRequestListEntry(
  recorded: PullRequestListPages | null,
  head: PullRequestListResult | null,
  entry: PullRequestListEntry,
  patch: Partial<PullRequestListEntry>,
  observedAt: number,
): PullRequestListPages | null {
  const pages = shownPullRequestListPages(recorded, head);
  return (
    pages && {
      ...pages,
      entries: pages.entries.map((row) =>
        pullRequestListKey(row) === pullRequestListKey(entry)
          ? { ...row, ...patch, observedAt }
          : row,
      ),
    }
  );
}

export function pullRequestListInput(
  controls: PullRequestListControls,
  query: string,
): PullRequestListInput {
  const parsed = parsePullRequestQuery(query);
  return {
    state: controls.state,
    involvement: controls.involvement,
    filters: boundPullRequestFilters(combinePullRequestFilters(controls.filters, parsed.filters)),
    limit: PR_LIST_PAGE_SIZE,
    ...(controls.projectId ? { projectId: ProjectId.make(controls.projectId) } : {}),
    ...(parsed.text ? { query: parsed.text } : {}),
  };
}

export function nextPullRequestListInput(
  pages: PullRequestListPages,
  input: PullRequestListInput,
): PullRequestListInput | null {
  if (Object.keys(pages.nextCursors).length)
    return { ...input, limit: PR_LIST_PAGE_SIZE, cursors: pages.nextCursors };
  return pages.truncated && pages.limit < 500
    ? { ...input, limit: Math.min(pages.limit + PR_LIST_PAGE_SIZE, 500) }
    : null;
}

export function appendPullRequestListPage(
  previous: PullRequestListPages,
  page: PullRequestListResult,
  input: PullRequestListInput,
): PullRequestListPages {
  return {
    ...previous,
    entries: mergePullRequestListEntries(previous.entries, page.entries),
    nextCursors: page.nextCursors,
    truncated: page.truncated,
    limit: input.limit ?? PR_LIST_PAGE_SIZE,
    continued: true,
  };
}

export function pullRequestListReviewStatus(
  entry: Pick<PullRequestListEntry, "reviewDecision" | "viewerReviewRequested">,
  resolve: MessageResolver = mSource,
) {
  if (entry.reviewDecision === "changes-requested")
    return {
      label: resolve(msg({ context: "review status badge: changes requested" })`Changes`),
      accessibleLabel: resolve(msg("Changes requested")),
      icon: "person.fill.xmark",
      tint: "accent-danger-foreground",
    } as const;
  if (entry.reviewDecision === "approved")
    return {
      label: resolve(msg({ context: "review status badge" })`Approved`),
      accessibleLabel: resolve(msg("Reviews approved")),
      icon: "person.fill.checkmark",
      tint: "accent-adaptive-emerald-600-400",
    } as const;
  if (entry.viewerReviewRequested)
    return {
      label: resolve(msg("Your review")),
      accessibleLabel: resolve(msg("Your review requested")),
      icon: "person.badge.clock",
      tint: "accent-warning-foreground",
    } as const;
  if (entry.reviewDecision === "review-required")
    return {
      label: resolve(msg({ context: "review status badge: review required" })`Review`),
      accessibleLabel: resolve(msg("Review required")),
      icon: "person.badge.clock",
      tint: "accent-icon-muted",
    } as const;
  return null;
}

export function pullRequestListDiffStatsLabel(
  entry: Pick<PullRequestListEntry, "additions" | "deletions">,
  resolve: MessageResolver = mSource,
) {
  return resolve(
    msg`${plural(
      { additions: entry.additions },
      {
        one: part`${{ additions: entry.additions }} addition`,
        other: part`${{ additions: entry.additions }} additions`,
      },
    )}, ${plural(
      { deletions: entry.deletions },
      {
        one: part`${{ deletions: entry.deletions }} deletion`,
        other: part`${{ deletions: entry.deletions }} deletions`,
      },
    )}`,
  );
}

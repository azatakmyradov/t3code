import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import {
  reconciledV2PreviewHistory,
  reconcileV2PreviewMigration,
} from "./reconcileV2PreviewMigration.ts";

export const migrationEntries = [
  [1, "OrchestrationEvents", () => import("./Migrations/001_OrchestrationEvents.ts")],
  [
    2,
    "OrchestrationCommandReceipts",
    () => import("./Migrations/002_OrchestrationCommandReceipts.ts"),
  ],
  [3, "CheckpointDiffBlobs", () => import("./Migrations/003_CheckpointDiffBlobs.ts")],
  [4, "ProviderSessionRuntime", () => import("./Migrations/004_ProviderSessionRuntime.ts")],
  [5, "Projections", () => import("./Migrations/005_Projections.ts")],
  [
    6,
    "ProjectionThreadSessionRuntimeModeColumns",
    () => import("./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts"),
  ],
  [
    7,
    "ProjectionThreadMessageAttachments",
    () => import("./Migrations/007_ProjectionThreadMessageAttachments.ts"),
  ],
  [
    8,
    "ProjectionThreadActivitySequence",
    () => import("./Migrations/008_ProjectionThreadActivitySequence.ts"),
  ],
  [9, "ProviderSessionRuntimeMode", () => import("./Migrations/009_ProviderSessionRuntimeMode.ts")],
  [
    10,
    "ProjectionThreadsRuntimeMode",
    () => import("./Migrations/010_ProjectionThreadsRuntimeMode.ts"),
  ],
  [
    11,
    "OrchestrationThreadCreatedRuntimeMode",
    () => import("./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts"),
  ],
  [
    12,
    "ProjectionThreadsInteractionMode",
    () => import("./Migrations/012_ProjectionThreadsInteractionMode.ts"),
  ],
  [
    13,
    "ProjectionThreadProposedPlans",
    () => import("./Migrations/013_ProjectionThreadProposedPlans.ts"),
  ],
  [
    14,
    "ProjectionThreadProposedPlanImplementation",
    () => import("./Migrations/014_ProjectionThreadProposedPlanImplementation.ts"),
  ],
  [
    15,
    "ProjectionTurnsSourceProposedPlan",
    () => import("./Migrations/015_ProjectionTurnsSourceProposedPlan.ts"),
  ],
  [
    16,
    "CanonicalizeModelSelections",
    () => import("./Migrations/016_CanonicalizeModelSelections.ts"),
  ],
  [
    17,
    "ProjectionThreadsArchivedAt",
    () => import("./Migrations/017_ProjectionThreadsArchivedAt.ts"),
  ],
  [
    18,
    "ProjectionThreadsArchivedAtIndex",
    () => import("./Migrations/018_ProjectionThreadsArchivedAtIndex.ts"),
  ],
  [
    19,
    "ProjectionSnapshotLookupIndexes",
    () => import("./Migrations/019_ProjectionSnapshotLookupIndexes.ts"),
  ],
  [20, "AuthAccessManagement", () => import("./Migrations/020_AuthAccessManagement.ts")],
  [21, "AuthSessionClientMetadata", () => import("./Migrations/021_AuthSessionClientMetadata.ts")],
  [
    22,
    "AuthSessionLastConnectedAt",
    () => import("./Migrations/022_AuthSessionLastConnectedAt.ts"),
  ],
  [
    23,
    "ProjectionThreadShellSummary",
    () => import("./Migrations/023_ProjectionThreadShellSummary.ts"),
  ],
  [
    24,
    "BackfillProjectionThreadShellSummary",
    () => import("./Migrations/024_BackfillProjectionThreadShellSummary.ts"),
  ],
  [
    25,
    "CleanupInvalidProjectionPendingApprovals",
    () => import("./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts"),
  ],
  [
    26,
    "CanonicalizeModelSelectionOptions",
    () => import("./Migrations/026_CanonicalizeModelSelectionOptions.ts"),
  ],
  [
    27,
    "ProviderSessionRuntimeInstanceId",
    () => import("./Migrations/027_ProviderSessionRuntimeInstanceId.ts"),
  ],
  [
    28,
    "ProjectionThreadSessionInstanceId",
    () => import("./Migrations/028_ProjectionThreadSessionInstanceId.ts"),
  ],
  [
    29,
    "ProjectionThreadDetailOrderingIndexes",
    () => import("./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts"),
  ],
  [
    30,
    "ProjectionThreadShellArchiveIndexes",
    () => import("./Migrations/030_ProjectionThreadShellArchiveIndexes.ts"),
  ],
  [31, "AuthAuthorizationScopes", () => import("./Migrations/031_AuthAuthorizationScopes.ts")],
  [
    32,
    "AuthPairingProofKeyThumbprint",
    () => import("./Migrations/032_AuthPairingProofKeyThumbprint.ts"),
  ],
  [33, "ProjectionThreadsSettled", () => import("./Migrations/033_ProjectionThreadsSettled.ts")],
  [34, "ProjectionThreadsSnoozed", () => import("./Migrations/034_ProjectionThreadsSnoozed.ts")],
  [
    35,
    "ProjectionThreadTitleRegeneration",
    () => import("./Migrations/035_ProjectionThreadTitleRegeneration.ts"),
  ],
  [36, "ProjectionThreadsPinned", () => import("./Migrations/036_ProjectionThreadsPinned.ts")],
  [
    37,
    "ProjectionTurnsKeysetIndex",
    () => import("./Migrations/037_ProjectionTurnsKeysetIndex.ts"),
  ],
  [
    38,
    "ProjectionThreadsPinOrderKey",
    () => import("./Migrations/038_ProjectionThreadsPinOrderKey.ts"),
  ],
  [
    39,
    "ProjectionProjectsDefaultThreadEnvMode",
    () => import("./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts"),
  ],
  [
    40,
    "ProjectionProjectFaviconPath",
    () => import("./Migrations/040_ProjectionProjectFaviconPath.ts"),
  ],
  [
    41,
    "AuthSessionClientConnection",
    () => import("./Migrations/041_AuthSessionClientConnection.ts"),
  ],
  [
    42,
    "ProjectionThreadLinkedPullRequest",
    () => import("./Migrations/042_ProjectionThreadLinkedPullRequest.ts"),
  ],
  [
    43,
    "ProjectionThreadsUnsettledAt",
    () => import("./Migrations/043_ProjectionThreadsUnsettledAt.ts"),
  ],
  [
    44,
    "ClearAutomaticProjectModelDefaults",
    () => import("./Migrations/044_ClearAutomaticProjectModelDefaults.ts"),
  ],
  [
    45,
    "ProjectionProjectsAutoPull",
    () => import("./Migrations/045_ProjectionProjectsAutoPull.ts"),
  ],
  [
    46,
    "RepairAutomaticSettlementTimestamps",
    () => import("./Migrations/046_RepairAutomaticSettlementTimestamps.ts"),
  ],
  [47, "ProjectionProjectIcon", () => import("./Migrations/047_ProjectionProjectIcon.ts")],
  [
    48,
    "ProjectionThreadBranchPullRequest",
    () => import("./Migrations/048_ProjectionThreadBranchPullRequest.ts"),
  ],
  [
    49,
    "ProjectionThreadsActiveOrderKey",
    () => import("./Migrations/049_ProjectionThreadsActiveOrderKey.ts"),
  ],
  [
    50,
    "ProjectionThreadPullRequests",
    () => import("./Migrations/050_ProjectionThreadPullRequests.ts"),
  ],
  [
    51,
    "ProjectionThreadMessageContext",
    () => import("./Migrations/051_ProjectionThreadMessageContext.ts"),
  ],
  [
    52,
    "ProjectionThreadTitleState",
    () => import("./Migrations/052_ProjectionThreadTitleState.ts"),
  ],
  [53, "PullRequestFilesViewed", () => import("./Migrations/053_PullRequestFilesViewed.ts")],
  [
    54,
    "ProjectionThreadsAutoSettleDisabledAt",
    () => import("./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts"),
  ],
  // Preserve this migration's schema. Future V2 schema changes need new migrations.
  [55, "OrchestrationV2", () => import("./Migrations/055_OrchestrationV2.ts")],
  [
    56,
    "RemoveRedundantProjectionIndexes",
    () => import("./Migrations/056_RemoveRedundantProjectionIndexes.ts"),
  ],
  [57, "ScheduledTaskWebhooks", () => import("./Migrations/057_ScheduledTaskWebhooks.ts")],
  [58, "WebhookRelayDeliveries", () => import("./Migrations/058_WebhookRelayDeliveries.ts")],
  [59, "McpAppModelContext", () => import("./Migrations/059_McpAppModelContext.ts")],
  [
    60,
    "ThreadSnapshotWindowIndexes",
    () => import("./Migrations/060_ThreadSnapshotWindowIndexes.ts"),
  ],
  // Bots are disabled, but this released migration and stored data must survive upgrades.
  [61, "Bots", () => import("./Migrations/061_Bots.ts")],
  [62, "PullRequestReviewGuides", () => import("./Migrations/062_PullRequestReviewGuides.ts")],
  [63, "ThreadFailureLookupIndex", () => import("./Migrations/063_ThreadFailureLookupIndex.ts")],
  [64, "DropUnusedV1Projections", () => import("./Migrations/064_DropUnusedV1Projections.ts")],
  [
    65,
    "CanonicalizeThreadPullRequestLinks",
    () => import("./Migrations/065_CanonicalizeThreadPullRequestLinks.ts"),
  ],
  [66, "CodexUsageNativeTurnIndex", () => import("./Migrations/066_CodexUsageNativeTurnIndex.ts")],
  [
    67,
    "RepairClientSettlementTimestamps",
    () => import("./Migrations/067_RepairClientSettlementTimestamps.ts"),
  ],
  [68, "WebhookDedupe", () => import("./Migrations/068_WebhookDedupe.ts")],
  [69, "ShellStopRequestIndex", () => import("./Migrations/069_ShellStopRequestIndex.ts")],
  [70, "ThreadMessageSearch", () => import("./Migrations/070_ThreadMessageSearch.ts")],
  [71, "PeerLinks", () => import("./Migrations/071_PeerLinks.ts")],
  [72, "PeerLinkFence", () => import("./Migrations/072_PeerLinkFence.ts")],
  [73, "WaitingLinkRequestIndex", () => import("./Migrations/073_WaitingLinkRequestIndex.ts")],
  [74, "ActiveTurnItemIndexes", () => import("./Migrations/074_ActiveTurnItemIndexes.ts")],
  [
    75,
    "ExcludeAttachmentPlaceholdersFromSearch",
    () => import("./Migrations/075_ExcludeAttachmentPlaceholdersFromSearch.ts"),
  ],
  [76, "SubagentDeliveryState", () => import("./Migrations/076_SubagentDeliveryState.ts")],
  [
    77,
    "ProjectionProjectsPinArchive",
    () => import("./Migrations/077_ProjectionProjectsPinArchive.ts"),
  ],
  [
    78,
    "RepairBooleanSettledOverride",
    () => import("./Migrations/078_RepairBooleanSettledOverride.ts"),
  ],
  [
    79,
    "DropOrchestrationEventCorrelationIndex",
    () => import("./Migrations/079_DropOrchestrationEventCorrelationIndex.ts"),
  ],
  [80, "DelegatedRecoveryIndexes", () => import("./Migrations/080_DelegatedRecoveryIndexes.ts")],
  [81, "ScheduledTaskThreadMode", () => import("./Migrations/081_ScheduledTaskThreadMode.ts")],
  [
    82,
    "ProjectionMessageSearchText",
    () => import("./Migrations/082_ProjectionMessageSearchText.ts"),
  ],
  [83, "TurnItemConversationIndex", () => import("./Migrations/083_TurnItemConversationIndex.ts")],
  [84, "CommandReadIndexes", () => import("./Migrations/084_CommandReadIndexes.ts")],
  [85, "LastExecutedRunIndex", () => import("./Migrations/085_LastExecutedRunIndex.ts")],
  [86, "TurnItemCounts", () => import("./Migrations/086_TurnItemCounts.ts")],
  [87, "QueuedTurnInputIndex", () => import("./Migrations/087_QueuedTurnInputIndex.ts")],
  [
    88,
    "ProjectionProjectsCustomTitle",
    () => import("./Migrations/088_ProjectionProjectsCustomTitle.ts"),
  ],
  [89, "TurnItemTypeStatusIndex", () => import("./Migrations/089_TurnItemTypeStatusIndex.ts")],
  [90, "ShellThreadReadIndexes", () => import("./Migrations/090_ShellThreadReadIndexes.ts")],
  [91, "AuthConnectDevices", () => import("./Migrations/091_AuthConnectDevices.ts")],
  [92, "AuthConnectDeniedRequests", () => import("./Migrations/092_AuthConnectDeniedRequests.ts")],
  [
    93,
    "QueuedTurnInputIndexJsonValid",
    () => import("./Migrations/093_QueuedTurnInputIndexJsonValid.ts"),
  ],
  [94, "ProviderTurnAttemptIndex", () => import("./Migrations/094_ProviderTurnAttemptIndex.ts")],
  [
    95,
    "TurnItemMessageOrdinalIndex",
    () => import("./Migrations/095_TurnItemMessageOrdinalIndex.ts"),
  ],
  // Fork-only id for tracked folders shipped ahead of upstream; keep it after upstream ships its own.
  [
    96,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/096_ProjectionProjectsTrackedFolders.ts"),
  ],
  [97, "TurnItemInlineWorkOutput", () => import("./Migrations/097_TurnItemInlineWorkOutput.ts")],
  [
    98,
    "RepairStaleTitleRegeneration",
    () => import("./Migrations/098_RepairStaleTitleRegeneration.ts"),
  ],
  [99, "IssueTrackerBindings", () => import("./Migrations/099_IssueTrackerBindings.ts")],
  [100, "ActiveShellIndexIndexes", () => import("./Migrations/100_ActiveShellIndexIndexes.ts")],
  [101, "BackgroundRecoveryIndexes", () => import("./Migrations/101_BackgroundRecoveryIndexes.ts")],
  [102, "TurnStartReadIndexes", () => import("./Migrations/102_TurnStartReadIndexes.ts")],
  [103, "DelegatedTaskReadIndexes", () => import("./Migrations/103_DelegatedTaskReadIndexes.ts")],
  [104, "ThreadItemCounts", () => import("./Migrations/104_ThreadItemCounts.ts")],
  [
    105,
    "IssueTrackerAdditionalScopes",
    () => import("./Migrations/105_IssueTrackerAdditionalScopes.ts"),
  ],
  [106, "TaskFolders", () => import("./Migrations/106_TaskFolders.ts")],
  [107, "WorktreePathKeyIndex", () => import("./Migrations/107_WorktreePathKeyIndex.ts")],
  [108, "DeferredSlashCommandIndex", () => import("./Migrations/108_DeferredSlashCommandIndex.ts")],
  [109, "AgentFeedback", () => import("./Migrations/109_AgentFeedback.ts")],
  [110, "IssueTrackerAccounts", () => import("./Migrations/110_IssueTrackerAccounts.ts")],
  [111, "Workflows", () => import("./Migrations/111_Workflows.ts")],
  [112, "SupersededRunAttemptIndex", () => import("./Migrations/112_SupersededRunAttemptIndex.ts")],
  [113, "LayoutCommandApprovals", () => import("./Migrations/113_LayoutCommandApprovals.ts")],
  [114, "WorkflowSkippedRuns", () => import("./Migrations/114_WorkflowSkippedRuns.ts")],
  [115, "WorkflowRunIndexes", () => import("./Migrations/115_WorkflowRunIndexes.ts")],
  [116, "WorkflowRunTags", () => import("./Migrations/116_WorkflowRunTags.ts")],
  [117, "ForkHistoryMembership", () => import("./Migrations/117_ForkHistoryMembership.ts")],
  [118, "WorkflowMailSender", () => import("./Migrations/118_WorkflowMailSender.ts")],
  [119, "WorkflowPools", () => import("./Migrations/119_WorkflowPools.ts")],
  [120, "WorkflowRunSubject", () => import("./Migrations/120_WorkflowRunSubject.ts")],
  [
    121,
    "PeerLinkReachabilityErrors",
    () => import("./Migrations/121_PeerLinkReachabilityErrors.ts"),
  ],
  [122, "AgentFeedbackErrorCode", () => import("./Migrations/122_AgentFeedbackErrorCode.ts")],
  [123, "WorkflowOpenedRunReceipts", () => import("./Migrations/123_WorkflowOpenedRunReceipts.ts")],
  [124, "WorkflowRunTagIndex", () => import("./Migrations/124_WorkflowRunTagIndex.ts")],
  [125, "PullRequestThreadIndex", () => import("./Migrations/125_PullRequestThreadIndex.ts")],
  [
    126,
    "WorkflowRunReferenceLookup",
    () => import("./Migrations/126_WorkflowRunReferenceLookup.ts"),
  ],
  [
    127,
    "ScheduledTaskPendingOutcome",
    () => import("./Migrations/127_ScheduledTaskPendingOutcome.ts"),
  ],
  [128, "ScheduledRunPromptIndex", () => import("./Migrations/128_ScheduledRunPromptIndex.ts")],
  [
    129,
    "RunRestartContinuationIndex",
    () => import("./Migrations/129_RunRestartContinuationIndex.ts"),
  ],
  [130, "PendingSettleScripts", () => import("./Migrations/130_PendingSettleScripts.ts")],
  [131, "CleanMessageSearchIndex", () => import("./Migrations/131_CleanMessageSearchIndex.ts")],
  [132, "WorkflowRunResultPreviews", () => import("./Migrations/132_WorkflowRunResultPreviews.ts")],
  [
    133,
    "DropCommandReceiptSequenceIndex",
    () => import("./Migrations/133_DropCommandReceiptSequenceIndex.ts"),
  ],
  [
    134,
    "StripStoredToolOutputImageBytes",
    () => import("./Migrations/134_StripStoredToolOutputImageBytes.ts"),
  ],
  [
    135,
    "RefreshLinkLabelSearchText",
    () => import("./Migrations/135_RefreshLinkLabelSearchText.ts"),
  ],
  [136, "ScheduledTaskGateScript", () => import("./Migrations/136_ScheduledTaskGateScript.ts")],
  [
    137,
    "DropUnusedNodeAndTurnItemIndexes",
    () => import("./Migrations/137_DropUnusedNodeAndTurnItemIndexes.ts"),
  ],
  [138, "EffectClaimIndex", () => import("./Migrations/138_EffectClaimIndex.ts")],
  [
    139,
    "ActiveShellIndexDelegatedFrom",
    () => import("./Migrations/139_ActiveShellIndexDelegatedFrom.ts"),
  ],
  [
    140,
    "TurnItemFoldPlanningIndexes",
    () => import("./Migrations/140_TurnItemFoldPlanningIndexes.ts"),
  ],
  [141, "LimitRecoveryWakeIndex", () => import("./Migrations/141_LimitRecoveryWakeIndex.ts")],
  [142, "PendingHandoffIndex", () => import("./Migrations/142_PendingHandoffIndex.ts")],
  [143, "ThreadWorktreeLookupIndex", () => import("./Migrations/143_ThreadWorktreeLookupIndex.ts")],
  [144, "IssueThreadIndex", () => import("./Migrations/144_IssueThreadIndex.ts")],
  [145, "ScheduledTaskSendMode", () => import("./Migrations/145_ScheduledTaskSendMode.ts")],
  [
    146,
    "SubagentResultTransferIndex",
    () => import("./Migrations/146_SubagentResultTransferIndex.ts"),
  ],
  [147, "EffectOutboxPruneIndex", () => import("./Migrations/147_EffectOutboxPruneIndex.ts")],
  [148, "WorkflowStepThreadIndex", () => import("./Migrations/148_WorkflowStepThreadIndex.ts")],
  [149, "HomeWidgets", () => import("./Migrations/149_HomeWidgets.ts")],
  [
    150,
    "HomeWidgetInlineWorkOutput",
    () => import("./Migrations/150_HomeWidgetInlineWorkOutput.ts"),
  ],
  [151, "ActiveThreadGroupIndex", () => import("./Migrations/151_ActiveThreadGroupIndex.ts")],
  [152, "WebhookTaskDueIndex", () => import("./Migrations/152_WebhookTaskDueIndex.ts")],
  [153, "GuestShareLookupIndex", () => import("./Migrations/153_GuestShareLookupIndex.ts")],
  [154, "RunUpdatedEventIndex", () => import("./Migrations/154_RunUpdatedEventIndex.ts")],
  [
    155,
    "WorkflowRunsByWorkflowIndex",
    () => import("./Migrations/155_WorkflowRunsByWorkflowIndex.ts"),
  ],
  [156, "WorkflowExpiryIndexes", () => import("./Migrations/156_WorkflowExpiryIndexes.ts")],
  [157, "WorkflowRunningStepIndex", () => import("./Migrations/157_WorkflowRunningStepIndex.ts")],
  [158, "FreshContextRunIndex", () => import("./Migrations/158_FreshContextRunIndex.ts")],
  [
    159,
    "WorkflowRunsParentWaitIndex",
    () => import("./Migrations/159_WorkflowRunsParentWaitIndex.ts"),
  ],
  [160, "LiveRunForkIndex", () => import("./Migrations/160_LiveRunForkIndex.ts")],
  [
    161,
    "ProjectSettledThreadsIndex",
    () => import("./Migrations/161_ProjectSettledThreadsIndex.ts"),
  ],
  [
    162,
    "TimelineHistoryReadIndexes",
    () => import("./Migrations/162_TimelineHistoryReadIndexes.ts"),
  ],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Startup screens warn before steps that scan or rewrite every turn item, event, or message.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  60, 63, 65, 67, 69, 70, 73, 74, 82, 83, 86, 87, 89, 93, 95, 97, 101, 131, 134, 135, 140, 150, 154,
  162,
]);

// On cold APFS files, skipping overflow pages defeats read-ahead during the item and event scans.
// Read sequentially alongside SQLite. Closing a second descriptor in this process would release
// SQLite's POSIX locks, so a scoped child does the read and discards the bytes.
const prefetchMigrationPages = Effect.fn("prefetchMigrationPages")(function* () {
  if ((yield* HostProcess.Platform) !== "darwin") return;
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  if (Option.isNone(spawner)) return;
  const sql = yield* SqlClient.SqlClient;
  const [db] = yield* sql<{ file: string; bytes: number }>`
    SELECT file, page_count * page_size AS bytes
    FROM pragma_database_list, pragma_page_count, pragma_page_size
    WHERE name = 'main'
  `;
  const MiB = 1024 * 1024;
  if (!db?.file || db.bytes < 128 * MiB) return;
  const totalMemory = yield* HostProcess.TotalMemoryBytes;
  const blocks = Math.floor(totalMemory() / 2 / MiB);
  yield* spawner.value.spawn(
    ChildProcess.make("/bin/dd", [`if=${db.file}`, "of=/dev/null", "bs=1m", `count=${blocks}`], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }),
  );
}, Effect.ignore);

const makeMigrationLoader = (throughId?: number): Migrator.Loader<never> =>
  Effect.succeed(
    migrationEntries
      .filter(([id]) => throughId === undefined || id <= throughId)
      .map(([id, name, load]) => [id, name, Effect.promise(load)] as const),
  );

const FIRST_V2_MIGRATION_ID = 55;
const manifestNames = new Map<number, string>(migrationManifest);
export const BUILD_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));
type MigrationRow = { readonly id: number; readonly name: string };

// The fork released Bots at 61 and tracked folders at 96 ahead of upstream (which later shipped
// tracked folders at 104), so upstream's ids from 61 on map to this fork's ids by name. Shift only a known upstream history, preserving its
// schema, data, and migration timestamps, then record the fork-only migrations it would skip.
// Unknown later histories must fail untouched.
const UPSTREAM_MIGRATIONS_FROM_61 = [
  "PullRequestReviewGuides",
  "ThreadFailureLookupIndex",
  "DropUnusedV1Projections",
  "CanonicalizeThreadPullRequestLinks",
  "CodexUsageNativeTurnIndex",
  "RepairClientSettlementTimestamps",
  "WebhookDedupe",
  "ShellStopRequestIndex",
  "ThreadMessageSearch",
  "PeerLinks",
  "PeerLinkFence",
  "WaitingLinkRequestIndex",
  "ActiveTurnItemIndexes",
  "ExcludeAttachmentPlaceholdersFromSearch",
  "SubagentDeliveryState",
  "ProjectionProjectsPinArchive",
  "RepairBooleanSettledOverride",
  "DropOrchestrationEventCorrelationIndex",
  "DelegatedRecoveryIndexes",
  "ScheduledTaskThreadMode",
  "ProjectionMessageSearchText",
  "TurnItemConversationIndex",
  "CommandReadIndexes",
  "LastExecutedRunIndex",
  "TurnItemCounts",
  "QueuedTurnInputIndex",
  "ProjectionProjectsCustomTitle",
  "TurnItemTypeStatusIndex",
  "ShellThreadReadIndexes",
  "AuthConnectDevices",
  "AuthConnectDeniedRequests",
  "QueuedTurnInputIndexJsonValid",
  "ProviderTurnAttemptIndex",
  "TurnItemMessageOrdinalIndex",
  "TurnItemInlineWorkOutput",
  "RepairStaleTitleRegeneration",
  "IssueTrackerBindings",
  "ActiveShellIndexIndexes",
  "BackgroundRecoveryIndexes",
  "TurnStartReadIndexes",
  "DelegatedTaskReadIndexes",
  "ThreadItemCounts",
  "IssueTrackerAdditionalScopes",
  "ProjectionProjectsTrackedFolders",
  "TaskFolders",
  "WorktreePathKeyIndex",
  "DeferredSlashCommandIndex",
  "AgentFeedback",
  "IssueTrackerAccounts",
  "Workflows",
  "SupersededRunAttemptIndex",
  "LayoutCommandApprovals",
  "WorkflowSkippedRuns",
  "WorkflowRunIndexes",
  "WorkflowRunTags",
  "ForkHistoryMembership",
  "WorkflowMailSender",
  "WorkflowPools",
  "WorkflowRunSubject",
  "PeerLinkReachabilityErrors",
  "AgentFeedbackErrorCode",
  "WorkflowOpenedRunReceipts",
  "WorkflowRunTagIndex",
  "PullRequestThreadIndex",
  "WorkflowRunReferenceLookup",
  "ScheduledTaskPendingOutcome",
  "ScheduledRunPromptIndex",
  "RunRestartContinuationIndex",
  "PendingSettleScripts",
  "CleanMessageSearchIndex",
  "WorkflowRunResultPreviews",
  "DropCommandReceiptSequenceIndex",
  "StripStoredToolOutputImageBytes",
  "RefreshLinkLabelSearchText",
  "ScheduledTaskGateScript",
  "DropUnusedNodeAndTurnItemIndexes",
  "EffectClaimIndex",
  "ActiveShellIndexDelegatedFrom",
  "TurnItemFoldPlanningIndexes",
  "LimitRecoveryWakeIndex",
  "PendingHandoffIndex",
  "ThreadWorktreeLookupIndex",
  "IssueThreadIndex",
  "ScheduledTaskSendMode",
  "SubagentResultTransferIndex",
  "EffectOutboxPruneIndex",
  "WorkflowStepThreadIndex",
  "HomeWidgets",
  "HomeWidgetInlineWorkOutput",
  "ActiveThreadGroupIndex",
  "WebhookTaskDueIndex",
  "GuestShareLookupIndex",
  "RunUpdatedEventIndex",
  "WorkflowRunsByWorkflowIndex",
  "WorkflowExpiryIndexes",
  "WorkflowRunningStepIndex",
  "FreshContextRunIndex",
  "WorkflowRunsParentWaitIndex",
  "LiveRunForkIndex",
  "ProjectSettledThreadsIndex",
  "TimelineHistoryReadIndexes",
] as const;

const FORK_ONLY_MIGRATIONS = [
  [61, "Bots", () => import("./Migrations/061_Bots.ts")],
  [
    96,
    "ProjectionProjectsTrackedFolders",
    () => import("./Migrations/096_ProjectionProjectsTrackedFolders.ts"),
  ],
] as const;

const forkMigrationId = (upstreamId: number) => {
  const name = UPSTREAM_MIGRATIONS_FROM_61[upstreamId - 61];
  return migrationEntries.find(([, entryName]) => entryName === name)![0];
};

function reconciledUpstreamHistory(
  history: ReadonlyArray<MigrationRow>,
  throughId: number,
): ReadonlyArray<MigrationRow> | null {
  const later = history.filter(({ id }) => id >= 61);
  if (!later.some(({ id, name }) => id === 61 && name === "PullRequestReviewGuides")) {
    return history;
  }
  const earlier = new Map(
    history.filter(({ id }) => id < FIRST_V2_MIGRATION_ID).map(({ id, name }) => [id, name]),
  );
  if (
    !later.every(({ id, name }) => UPSTREAM_MIGRATIONS_FROM_61[id - 61] === name) ||
    earlier.size !== FIRST_V2_MIGRATION_ID - 1 ||
    migrationManifest.some(([id, name]) => id < FIRST_V2_MIGRATION_ID && earlier.get(id) !== name)
  ) {
    return null;
  }
  const shifted = later.map(({ id, name }) => ({ id: forkMigrationId(id), name }));
  const latest = Math.max(...shifted.map(({ id }) => id));
  // Shifting the latest entry would exceed a caller's requested migration limit.
  if (throughId < latest) return history;
  const recordedNames = new Set(later.map(({ name }) => name));
  // The Migrator skips ids below the highest recorded, so reconciliation applies these itself.
  const skipped = FORK_ONLY_MIGRATIONS.filter(
    ([id, name]) => id < latest && !recordedNames.has(name),
  ).map(([id, name]) => ({ id, name }));
  return [...history.filter(({ id }) => id < 61), ...shifted, ...skipped].toSorted(
    (a, b) => a.id - b.id,
  );
}

const reconcileUpstreamMigrations = Effect.fn("reconcileUpstreamMigrations")(function* (
  throughId = BUILD_MIGRATION_HEAD,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const recorded = yield* sql<MigrationRow>`
        SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      const history = reconciledUpstreamHistory(recorded, throughId);
      if (history === recorded) return [];
      if (history === null) {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "Cannot upgrade upstream migration history with unexpected later migrations.",
        });
      }
      const recordedNames = new Set(recorded.map(({ name }) => name));
      const skipped = FORK_ONLY_MIGRATIONS.filter(
        ([id, name]) =>
          !recordedNames.has(name) && history.some((row) => row.id === id && row.name === name),
      );
      for (const [, , load] of skipped)
        yield* Effect.promise(load).pipe(Effect.flatMap((m) => m.default));
      const upstream = recorded.filter(({ id }) => id >= 61).toReversed();
      // Upstream's tracked folders map below later upstream ids, so park ids negative first.
      for (const { id, name } of upstream) {
        yield* sql`UPDATE effect_sql_migrations SET migration_id = ${-forkMigrationId(id)}
          WHERE migration_id = ${id} AND name = ${name}`;
      }
      yield* sql`UPDATE effect_sql_migrations SET migration_id = -migration_id WHERE migration_id < 0`;
      for (const [id, name] of skipped) {
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
      }
      return skipped.map(([id, name]) => [id, name] as const);
    }),
  );
});

// A track switch is safe only when this build knows the recorded V2 history. Older
// databases can have site-local migrations before V2, so those remain warnings.
export function checkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  throughId = BUILD_MIGRATION_HEAD,
) {
  const unknown = recorded.findLast(
    ({ id }) => id >= FIRST_V2_MIGRATION_ID && !manifestNames.has(id),
  );
  if (unknown) {
    return {
      reason: `This T3 Code build does not support database migration ${unknown.id}_${unknown.name}. Its latest migration is ${BUILD_MIGRATION_HEAD}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  // Preview ids move before the migrator skips everything up to the highest recorded id.
  const previewHistory =
    throughId < FIRST_V2_MIGRATION_ID ? recorded : reconciledV2PreviewHistory(recorded);
  if (previewHistory === null) {
    return {
      reason:
        "Cannot upgrade V2 preview with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const history =
    throughId < FIRST_V2_MIGRATION_ID
      ? previewHistory
      : reconciledUpstreamHistory(previewHistory, throughId);
  if (history === null) {
    return {
      reason:
        "Cannot upgrade upstream migration history with unexpected later migrations. Start the build that wrote this database.",
    };
  }
  const latest = history.at(-1)?.id ?? 0;
  const names = new Map(history.map(({ id, name }) => [id, name]));
  for (const [id, name] of migrationManifest) {
    if (id < FIRST_V2_MIGRATION_ID || id > latest || id > throughId) continue;
    const actual = names.get(id);
    if (actual !== name) {
      return {
        reason: `This database's migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
      };
    }
  }
  return { history, latest, preview: history !== recorded };
}

export const checkMigrations = Effect.fn("checkMigrations")(function* (throughId?: number) {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return { latest: 0, preview: false };
  const recorded = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const result = checkMigrationHistory(recorded, throughId);
  if (result.reason !== undefined) {
    return yield* new Migrator.MigrationError({ kind: "BadState", message: result.reason });
  }
  const divergent = result.history.flatMap(({ id, name }) => {
    const expected = manifestNames.get(id);
    return expected === name ? [] : [`${id}:${name} (this build: ${expected ?? "unknown"})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return { latest: result.latest, preview: result.preview };
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: {
    readonly writerWorker?: boolean;
    readonly sqliteClientLayer?: typeof NodeSqliteClient.layer;
  },
) {
  const clientLayer = options?.sqliteClientLayer ?? NodeSqliteClient.layer;
  yield* checkMigrations().pipe(
    Effect.provide(
      clientLayer({
        ...(options?.writerWorker === undefined ? {} : { writerWorker: options.writerWorker }),
        filename,
        readonly: true,
      }),
    ),
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const { latest: latestRecordedId, preview } = yield* checkMigrations(toMigrationInclusive);
  // The desktop waits past its readiness budget until the finished line follows this one.
  if (preview || latestRecordedId < (toMigrationInclusive ?? BUILD_MIGRATION_HEAD)) {
    yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  }
  const previewMigrations = preview
    ? [
        ...(yield* reconcileV2PreviewMigration()),
        ...(yield* reconcileUpstreamMigrations(toMigrationInclusive)),
      ]
    : [];
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [...previewMigrations];
  yield* Effect.gen(function* () {
    if (latestRecordedId > 0 && pending.some(([id]) => id === 140 || id === 150 || id === 154)) {
      yield* prefetchMigrationPages();
    }
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) ? { long: true } : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  return executedMigrations;
});

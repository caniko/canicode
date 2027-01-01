//! Pure migration-history classifier and SI 1 schema-fingerprint verifier.
//!
//! Ported from `apps/server/src/persistence/MigrationHistoryClassifier.ts` (SI 1 frozen P0 bridge).
//! Rust P4A accepts fresh installs (`latest_id == 0`) and recognized `138`–`142` databases
//! (both 138 branches, both 141 gapped tails, interrupted upgrades, and the 069 no-FTS variant),
//! and rejects unknown, corrupt, drifted, or pre-138 histories with exit code 78 and zero mutation.

use std::collections::{BTreeMap, HashMap, HashSet};

use sha2::{Digest, Sha256};

/// Process exit code matching `EX_CONFIG` and `MigrationHistoryError` in the P0 bridge.
pub const MIGRATION_REJECT_EXIT_CODE: i32 = 78;

/// Target migration head frozen by SI 1.
pub const LATEST_MIGRATION_ID: i64 = 142;

/// Minimum existing migration ID supported for direct in-place convergence in Rust P4A.
/// Databases at `1..=137` must converge through the frozen P0 bridge before cutover.
pub const MIN_RUST_UPGRADE_MIGRATION_ID: i64 = 138;

/// Frozen SHA-256 schema fingerprint of SI 1's fresh 298-object v142 database.
pub const SI1_FROZEN_SCHEMA_FINGERPRINT: &str =
    "46e2a5de756b785a2092f5edec4bebd71f15fb46d7679ee5698ba49c2db80dde";

/// Frozen SHA-256 fingerprint of SI 1's 7-table Option B P5 bridge schema (tables, indexes, triggers).
pub const SI1_OPTION_B_SEVEN_TABLE_FINGERPRINT: &str =
    "34e01a1e5068727d84d2c7a5a7d60401c3f9a1d625a5059684419ca77616638a";

/// Frozen 7-table Option B P5 bridge schema.
pub const OPTION_B_P5_TABLES: [&str; 7] = [
    "execution_runs",
    "execution_run_nodes",
    "execution_run_events",
    "execution_run_inputs",
    "execution_run_revisions",
    "canicode_invocations",
    "canicode_execution_evidence",
];

/// Explicitly forbidden index that must never exist in Option B schema.
pub const FORBIDDEN_OPTION_B_INDEX: &str = "idx_execution_run_events_revision";

/// Exact SQL snapshot query shared by preflight, migrator, and audit-db.
pub const MIGRATION_SCHEMA_SQL: &str = "\
SELECT name, sql, tbl_name AS tableName FROM sqlite_schema \
WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' \
ORDER BY name";

pub const OPERATOR_MIGRATION_NAME: &str = "OperatorRequestAndShellIndex";
pub const WEB_PUSH_MIGRATION_ID: i64 = 131;
const STALE_WEB_PUSH_IDS: [i64; 7] = [73, 74, 78, 80, 86, 117, 127];

const SEARCH_TABLE: &str = "orchestration_v2_message_search";
const SHELL_INDEX: &str = "orchestration_v2_projection_threads_active_shell_idx";
const OPERATOR_INDEX: &str = "orchestration_v2_projection_turn_items_operator_request_idx";

// ServerActivity.ensureIndexes runs outside the ledger. These are normalized stored
// definitions, including the fallback for unreadable handoffs.
const NODE_RUNTIME_INDEXES: [(&str, &str, &str); 3] = [
    (
        "scheduled_tasks_busy_idx",
        "scheduled_tasks",
        "( task_id ) where enabled = 1 or last_run_status = 'running' \
         or pending_outcome_message_id is not null",
    ),
    (
        "orchestration_v2_projection_threads_pending_handoff_idx",
        "orchestration_v2_projection_threads",
        "( thread_id ) where deleted_at is null and case when json_valid ( payload_json ) \
         then json_extract ( payload_json , '$.handoff.state' ) in ( 'pending' , 'departing' ) \
         else 1 end",
    ),
    (
        "orchestration_v2_projection_provider_threads_invalid_json_idx",
        "orchestration_v2_projection_provider_threads",
        "( thread_id ) where not json_valid ( payload_json )",
    ),
];

const MIGRATION_LEDGER_DIGEST: &str =
    "60c6986048b88c8cab225c8b1790b013acbdb21e2bc48ce85db276b0ee951ab2";
const WEB_PUSH_DIGEST: &str = "eae7647a0d79cb89554068eaa0584363e5267dbad386f7a336566ba2d62e7011";
const PATCHED_JOURNAL_133_DIGEST: &str =
    "458ea40e1631811e98763e15a379fa806828307eb0fa061c3bfeef6705edd031";

/// Canonical 142-entry migration manifest matching `apps/server/src/persistence/Migrations.ts`.
pub const CANONICAL_MANIFEST: [(i64, &str); 142] = [
    (1, "OrchestrationEvents"),
    (2, "OrchestrationCommandReceipts"),
    (3, "CheckpointDiffBlobs"),
    (4, "ProviderSessionRuntime"),
    (5, "Projections"),
    (6, "ProjectionThreadSessionRuntimeModeColumns"),
    (7, "ProjectionThreadMessageAttachments"),
    (8, "ProjectionThreadActivitySequence"),
    (9, "ProviderSessionRuntimeMode"),
    (10, "ProjectionThreadsRuntimeMode"),
    (11, "OrchestrationThreadCreatedRuntimeMode"),
    (12, "ProjectionThreadsInteractionMode"),
    (13, "ProjectionThreadProposedPlans"),
    (14, "ProjectionThreadProposedPlanImplementation"),
    (15, "ProjectionTurnsSourceProposedPlan"),
    (16, "CanonicalizeModelSelections"),
    (17, "ProjectionThreadsArchivedAt"),
    (18, "ProjectionThreadsArchivedAtIndex"),
    (19, "ProjectionSnapshotLookupIndexes"),
    (20, "AuthAccessManagement"),
    (21, "AuthSessionClientMetadata"),
    (22, "AuthSessionLastConnectedAt"),
    (23, "ProjectionThreadShellSummary"),
    (24, "BackfillProjectionThreadShellSummary"),
    (25, "CleanupInvalidProjectionPendingApprovals"),
    (26, "CanonicalizeModelSelectionOptions"),
    (27, "ProviderSessionRuntimeInstanceId"),
    (28, "ProjectionThreadSessionInstanceId"),
    (29, "ProjectionThreadDetailOrderingIndexes"),
    (30, "ProjectionThreadShellArchiveIndexes"),
    (31, "AuthAuthorizationScopes"),
    (32, "AuthPairingProofKeyThumbprint"),
    (33, "ProjectionThreadsSettled"),
    (34, "ProjectionThreadsSnoozed"),
    (35, "ProjectionThreadTitleRegeneration"),
    (36, "ProjectionThreadsPinned"),
    (37, "ProjectionTurnsKeysetIndex"),
    (38, "ProjectionThreadsPinOrderKey"),
    (39, "ProjectionProjectsDefaultThreadEnvMode"),
    (40, "ProjectionProjectFaviconPath"),
    (41, "AuthSessionClientConnection"),
    (42, "ProjectionThreadLinkedPullRequest"),
    (43, "ProjectionThreadsUnsettledAt"),
    (44, "ClearAutomaticProjectModelDefaults"),
    (45, "ProjectionProjectsAutoPull"),
    (46, "RepairAutomaticSettlementTimestamps"),
    (47, "ProjectionProjectIcon"),
    (48, "ProjectionThreadBranchPullRequest"),
    (49, "ProjectionThreadsActiveOrderKey"),
    (50, "ProjectionThreadPullRequests"),
    (51, "ProjectionThreadMessageContext"),
    (52, "ProjectionThreadTitleState"),
    (53, "PullRequestFilesViewed"),
    (54, "ProjectionThreadsAutoSettleDisabledAt"),
    (55, "OrchestrationV2"),
    (56, "RemoveRedundantProjectionIndexes"),
    (57, "ScheduledTaskWebhooks"),
    (58, "WebhookRelayDeliveries"),
    (59, "McpAppModelContext"),
    (60, "ThreadSnapshotWindowIndexes"),
    (61, "PullRequestReviewGuides"),
    (62, "ThreadFailureLookupIndex"),
    (63, "DropUnusedV1Projections"),
    (64, "CanonicalizeThreadPullRequestLinks"),
    (65, "CodexUsageNativeTurnIndex"),
    (66, "RepairClientSettlementTimestamps"),
    (67, "WebhookDedupe"),
    (68, "ShellStopRequestIndex"),
    (69, "ThreadMessageSearch"),
    (70, "PeerLinks"),
    (71, "PeerLinkFence"),
    (72, "WaitingLinkRequestIndex"),
    (73, "ActiveTurnItemIndexes"),
    (74, "ExcludeAttachmentPlaceholdersFromSearch"),
    (75, "SubagentDeliveryState"),
    (76, "ProjectionProjectsPinArchive"),
    (77, "RepairBooleanSettledOverride"),
    (78, "DropOrchestrationEventCorrelationIndex"),
    (79, "DelegatedRecoveryIndexes"),
    (80, "ScheduledTaskThreadMode"),
    (81, "ProjectionMessageSearchText"),
    (82, "TurnItemConversationIndex"),
    (83, "CommandReadIndexes"),
    (84, "LastExecutedRunIndex"),
    (85, "TurnItemCounts"),
    (86, "QueuedTurnInputIndex"),
    (87, "ProjectionProjectsCustomTitle"),
    (88, "TurnItemTypeStatusIndex"),
    (89, "ShellThreadReadIndexes"),
    (90, "AuthConnectDevices"),
    (91, "AuthConnectDeniedRequests"),
    (92, "QueuedTurnInputIndexJsonValid"),
    (93, "ProviderTurnAttemptIndex"),
    (94, "TurnItemMessageOrdinalIndex"),
    (95, "TurnItemInlineWorkOutput"),
    (96, "RepairStaleTitleRegeneration"),
    (97, "IssueTrackerBindings"),
    (98, "ActiveShellIndexIndexes"),
    (99, "BackgroundRecoveryIndexes"),
    (100, "TurnStartReadIndexes"),
    (101, "DelegatedTaskReadIndexes"),
    (102, "ThreadItemCounts"),
    (103, "IssueTrackerAdditionalScopes"),
    (104, "ProjectionProjectsTrackedFolders"),
    (105, "TaskFolders"),
    (106, "WorktreePathKeyIndex"),
    (107, "DeferredSlashCommandIndex"),
    (108, "AgentFeedback"),
    (109, "IssueTrackerAccounts"),
    (110, "Workflows"),
    (111, "SupersededRunAttemptIndex"),
    (112, "LayoutCommandApprovals"),
    (113, "WorkflowSkippedRuns"),
    (114, "WorkflowRunIndexes"),
    (115, "WorkflowRunTags"),
    (116, "ForkHistoryMembership"),
    (117, "WorkflowMailSender"),
    (118, "WorkflowPools"),
    (119, "WorkflowRunSubject"),
    (120, "PeerLinkReachabilityErrors"),
    (121, "AgentFeedbackErrorCode"),
    (122, "WorkflowOpenedRunReceipts"),
    (123, "WorkflowRunTagIndex"),
    (124, "PullRequestThreadIndex"),
    (125, "WorkflowRunReferenceLookup"),
    (126, "ScheduledTaskPendingOutcome"),
    (127, "ScheduledRunPromptIndex"),
    (128, "RunRestartContinuationIndex"),
    (129, "PendingSettleScripts"),
    (130, "CleanMessageSearchIndex"),
    (131, "WebPushSubscriptions"),
    (132, "DeletedThreadResources"),
    (133, "FleetixClaimJournal"),
    (134, "FleetixClaimJournalAck"),
    (135, "core_orchestration"),
    (136, "policy_outcomes"),
    (137, "Autopilot"),
    (138, "ComposerDrafts"),
    (139, "ExecutionPlans"),
    (140, "ExecutionRuns"),
    (141, "android_share_wait_queue"),
    (142, "CanicodeCompatibility"),
];

const SERVER_TABLE_PREFIXES: [&str; 28] = [
    "agent_",
    "android_",
    "auth_",
    "autopilot_",
    "canicode_",
    "composer_",
    "core_",
    "deleted_",
    "execution_",
    "fleetix_",
    "idx_",
    "issue_",
    "layout_",
    "mcp_",
    "orchestration_",
    "peer_",
    "pending_",
    "policy_",
    "prepared_",
    "projection_",
    "provider_",
    "pull_",
    "purged_",
    "run_ext_",
    "scheduled_",
    "task_",
    "web_",
    "workflow_",
];

fn is_server_object(row: &MigrationSchemaRow) -> bool {
    // SQLite resolves names case-insensitively. An offline table must not occupy
    // a name a later migration will need, even with different casing.
    row.name != row.table_name
        || SERVER_TABLE_PREFIXES.iter().any(|prefix| {
            row.table_name
                .get(..prefix.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(prefix))
        })
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrationRow {
    pub id: i64,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrationSchemaRow {
    pub name: String,
    pub sql: String,
    pub table_name: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RejectionKind {
    RejectedUnknown,
    RejectedMissingObject,
    RejectedConflict,
}

impl RejectionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RejectedUnknown => "rejected_unknown",
            Self::RejectedMissingObject => "rejected_missing_object",
            Self::RejectedConflict => "rejected_conflict",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MigrationRejection {
    pub kind: RejectionKind,
    pub exit_code: i32,
    pub message: String,
}

impl MigrationRejection {
    pub fn new(kind: RejectionKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            exit_code: MIGRATION_REJECT_EXIT_CODE,
            message: message.into(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AcceptedHistory {
    pub latest_id: i64,
    pub preview: bool,
    pub stale_web_push: bool,
    pub operator: bool,
    pub has_plans: bool,
    pub has_runs: bool,
    pub has_search: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ClassificationResult {
    Accepted(AcceptedHistory),
    Rejected(MigrationRejection),
}

/// Normalizes `sqlite_schema.sql` tokens identically to `MigrationHistoryClassifier.ts`
/// (preserving single-quoted SQL string literals byte-for-byte, lowercasing identifiers/symbols)
/// and returns the lowercase hex SHA-256 digest.
pub fn migration_schema_fingerprint(rows: &[MigrationSchemaRow]) -> String {
    let mut joined = String::new();
    for (idx, row) in rows.iter().enumerate() {
        if idx > 0 {
            joined.push('\n');
        }
        normalize_sql_into(&row.sql, &mut joined);
    }
    let digest = Sha256::digest(joined.as_bytes());
    hex::encode(digest)
}

/// Tokenizes SQL identically to JS `/'(?:''|[^'])*'|[\w$]+|[^\s]/g`:
/// - Single-quoted literal `'(?:''|[^'])*'`: preserved byte-for-byte
/// - ASCII word/dollar sequence `[A-Za-z0-9_$]+`: lowercased
/// - Any single non-whitespace char: lowercased
fn normalize_sql_into(sql: &str, out: &mut String) {
    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    let mut first = true;

    while i < len {
        let ch = sql[i..].chars().next().expect("valid utf-8 boundary");
        if ch.is_whitespace() {
            i += ch.len_utf8();
            continue;
        }
        if !first {
            out.push(' ');
        }
        first = false;

        if ch == '\'' {
            // Try to match `'(?:''|[^'])*'`. If unterminated, fall back to single char `'`.
            let start = i;
            let mut j = i + 1;
            let mut closed = false;
            while j < len {
                if bytes[j] == b'\'' {
                    if j + 1 < len && bytes[j + 1] == b'\'' {
                        j += 2;
                    } else {
                        j += 1;
                        closed = true;
                        break;
                    }
                } else {
                    j += 1;
                }
            }
            if closed {
                out.push_str(&sql[start..j]);
                i = j;
            } else {
                out.push('\'');
                i += 1;
            }
        } else if is_js_word_or_dollar(bytes[i]) {
            let start = i;
            i += 1;
            while i < len && is_js_word_or_dollar(bytes[i]) {
                i += 1;
            }
            for &b in &bytes[start..i] {
                out.push((b as char).to_ascii_lowercase());
            }
        } else {
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
            i += ch.len_utf8();
        }
    }
}

pub(crate) fn validated_runtime_indexes(
    schema: &[MigrationSchemaRow],
) -> Result<Vec<&'static str>, MigrationRejection> {
    let mut validated = Vec::new();
    for row in schema {
        let Some(&(name, table, definition)) = NODE_RUNTIME_INDEXES
            .iter()
            .find(|(name, _, _)| row.name.eq_ignore_ascii_case(name))
        else {
            continue;
        };
        let mut sql = String::new();
        normalize_sql_into(&row.sql, &mut sql);
        if row.name != name
            || row.table_name != table
            || validated.contains(&name)
            || sql != format!("create index {name} on {table} {definition}")
        {
            return Err(MigrationRejection::new(
                RejectionKind::RejectedConflict,
                format!("Conflicting runtime index {name}."),
            ));
        }
        validated.push(name);
    }
    Ok(validated)
}

#[inline]
const fn is_js_word_or_dollar(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

struct SchemaGroup {
    label: &'static str,
    names: &'static [&'static str],
    digest: &'static str,
}

const GROUP_SEARCH: SchemaGroup = SchemaGroup {
    label: "search",
    names: &[
        SEARCH_TABLE,
        "orchestration_v2_message_search_config",
        "orchestration_v2_message_search_data",
        "orchestration_v2_message_search_docsize",
        "orchestration_v2_message_search_idx",
    ],
    digest: "e806c13b83f0d39fb32aab4f90335e4dcfa2e81380504dbad5c527997bc8ad80",
};

const GROUP_TRIGGERS: SchemaGroup = SchemaGroup {
    label: "triggers",
    names: &[
        "orchestration_v2_message_search_delete",
        "orchestration_v2_message_search_insert",
        "orchestration_v2_message_search_thread_exclude",
        "orchestration_v2_message_search_thread_include",
        "orchestration_v2_message_search_update",
    ],
    digest: "012ce1d9d79c5ec8c8d4c82df7ea8cdc7d13c1b70e419d810d73677b5a93d436",
};

const GROUP_ORIGINAL_SHELL: SchemaGroup = SchemaGroup {
    label: "originalShell",
    names: &[SHELL_INDEX],
    digest: "e471cf66dc04f014ec59c4fd4803a36e66a062528efd518bc8107ceaf4295c78",
};

const GROUP_OPERATOR: SchemaGroup = SchemaGroup {
    label: "operator",
    names: &[SHELL_INDEX, OPERATOR_INDEX],
    digest: "5326cc7e8d40922cbdb18eeb7ecf75d60a7acbeab9747518ff3e9b85204606e1",
};

const GROUP_COMPOSER: SchemaGroup = SchemaGroup {
    label: "composer",
    names: &[
        "composer_drafts",
        "idx_composer_drafts_deleted_at",
        "idx_composer_drafts_env_thread",
    ],
    digest: "55901cd7ec3ed4028bc0d70eab9ab28af91090a2d973f0bbc26754a49ba3188f",
};

const GROUP_PLANS: SchemaGroup = SchemaGroup {
    label: "plans",
    names: &[
        "execution_plan_role_defaults",
        "idx_prepared_execution_plans_list",
        "prepared_execution_plans",
    ],
    digest: "3deb8332c7d93dac041923253d03d6cc2e5266ec581ca2edb88d3302de984955",
};

const GROUP_RUNS: SchemaGroup = SchemaGroup {
    label: "runs",
    names: &[
        "execution_run_events",
        "execution_run_nodes",
        "execution_runs",
        "idx_execution_run_events_replay",
        "idx_execution_runs_list",
    ],
    digest: "672a09abbea60adcfba77d9e496ccd84eeb05d3aa1b100f30adb09bcc803e97b",
};

const GROUP_ANDROID: SchemaGroup = SchemaGroup {
    label: "android",
    names: &[
        "android_share_revoked_approvals",
        "android_share_wait_queue",
        "idx_android_share_exclusive",
        "idx_android_share_fifo",
    ],
    digest: "da8f72efef1fed4610b694af8dc455dbd8d78cc5a5e8ed105afe9ab79d2afa98",
};

const GROUP_COMPATIBILITY: SchemaGroup = SchemaGroup {
    label: "compatibility",
    names: &[
        "canicode_execution_evidence",
        "canicode_invocations",
        "execution_run_inputs",
        "execution_run_inputs_immutable",
        "execution_run_inputs_insert_once",
        "execution_run_revisions",
        "idx_canicode_evidence_child",
        "idx_canicode_evidence_pending",
        "idx_canicode_evidence_run",
        "idx_canicode_invocation_parent",
        "idx_canicode_invocation_project",
        "idx_execution_runs_prepared_plan",
    ],
    digest: "10fb26bc0f466a68a0090b44e00247b4cd010175b4684c71b9751da773e68030",
};

fn base_schema_digest(base_id: i64) -> Option<(usize, &'static str)> {
    match base_id {
        130 => Some((
            218,
            "3605c14dd1a86a96a769b24203531084f8ea4045fc18d508491ce9269fa907ba",
        )),
        131 => Some((
            219,
            "83943921afbb33b27fd99cef9975516fe68bcfb0e654b2a909ee1393184370d6",
        )),
        132 => Some((
            223,
            "c0482005e6abc1501086df95fe2b21c8ea5f2532b62bdb50d909e007c2dbe658",
        )),
        133 => Some((
            224,
            "568c0d04d93d3a2f2f98295aae4c656208a75cf9744be4fa2dec8814d1ef5c4a",
        )),
        134 => Some((
            224,
            "6adac09e3b6d8734a0b1a4d5acf4d3a17ece5d20edd7a430f8c762e0c87d0cba",
        )),
        135 => Some((
            250,
            "46ddfcaa5336674087f59d692788658c73a82cb3ea4b543f519372f29c1d5113",
        )),
        136 => Some((
            257,
            "9cbc1c99cd375f96d18541fcf2ce7e5b48e0db2158181fe8b0fc0620efb09602",
        )),
        137 => Some((
            258,
            "2bcbba8e8e01a0ebc967fe3c86cf2aabc13c53950d8fcf0a63800025b8d2fa66",
        )),
        _ => None,
    }
}

/// Reconciles legacy V2 preview ledger rows (`53`/`54` = `OrchestrationV2`) without touching the DB.
/// Returns `None` if an unexpected later migration was recorded on a V2 preview ledger.
fn reconciled_v2_preview_history(recorded: &[MigrationRow]) -> Option<(Vec<MigrationRow>, bool)> {
    let preview_row = recorded
        .iter()
        .find(|row| row.name == "OrchestrationV2" && (row.id == 53 || row.id == 54));
    let Some(preview) = preview_row else {
        return Some((recorded.to_vec(), false));
    };
    if recorded.iter().any(|row| row.id > preview.id) {
        return None;
    }
    let mut projected = Vec::with_capacity(recorded.len());
    for row in recorded {
        if row.id == preview.id && row.name == "OrchestrationV2" {
            continue;
        }
        projected.push(row.clone());
    }
    Some((projected, true))
}

#[derive(Clone, Debug)]
pub struct SchemaHistory {
    pub latest_id: i64,
    pub operator: bool,
    pub has_plans: bool,
    pub has_runs: bool,
}

fn classify_migration_ledger(
    recorded: &[MigrationRow],
    manifest: &[(i64, &str)],
) -> Result<AcceptedHistory, MigrationRejection> {
    let Some((projected, preview)) = reconciled_v2_preview_history(recorded) else {
        return Err(MigrationRejection::new(
            RejectionKind::RejectedUnknown,
            "Cannot upgrade V2 preview with unexpected later migrations.",
        ));
    };
    if preview
        && recorded
            .iter()
            .any(|row| row.id == 54 && row.name == "OrchestrationV2")
        && !recorded.iter().any(|row| row.id == 53)
    {
        return Err(MigrationRejection::new(
            RejectionKind::RejectedUnknown,
            "V2 preview 54 requires migration 53.",
        ));
    }

    let mut names: HashMap<i64, &str> = HashMap::new();
    let mut latest_id: i64 = 0;
    let mut web_push_id: Option<i64> = None;

    for row in &projected {
        if row.name == "WebPushSubscriptions"
            && row.id < WEB_PUSH_MIGRATION_ID
            && STALE_WEB_PUSH_IDS.contains(&row.id)
        {
            if projected.iter().any(|other| other.id > row.id) {
                return Err(MigrationRejection::new(
                    RejectionKind::RejectedUnknown,
                    format!(
                        "Cannot reconcile Web Push migration {} with later migrations.",
                        row.id
                    ),
                ));
            }
            web_push_id = Some(row.id);
            continue;
        }
        if row.id < 1 || row.id > manifest.len() as i64 {
            return Err(MigrationRejection::new(
                RejectionKind::RejectedUnknown,
                format!("Unknown migration {}_{}.", row.id, row.name),
            ));
        }
        if names.contains_key(&row.id) {
            return Err(MigrationRejection::new(
                RejectionKind::RejectedConflict,
                format!("Duplicate migration {}.", row.id),
            ));
        }
        names.insert(row.id, row.name.as_str());
        if row.id > latest_id {
            latest_id = row.id;
        }
    }

    if let Some(wp_id) = web_push_id
        && wp_id != latest_id + 1
    {
        return Err(MigrationRejection::new(
            RejectionKind::RejectedUnknown,
            format!("Cannot reconcile Web Push migration {wp_id} after a gap."),
        ));
    }

    let operator = names.get(&138).copied() == Some(OPERATOR_MIGRATION_NAME);
    for &(id, name) in manifest {
        if id > latest_id {
            break;
        }
        let actual = names.get(&id).copied();
        if actual == Some(name) || (id == 138 && operator) {
            continue;
        }
        if actual.is_none()
            && !operator
            && names.contains_key(&141)
            && (id == 140 || (id == 139 && !names.contains_key(&140)))
        {
            continue;
        }
        return Err(MigrationRejection::new(
            RejectionKind::RejectedUnknown,
            format!("{id}_{name} (recorded: {})", actual.unwrap_or("nothing")),
        ));
    }

    Ok(AcceptedHistory {
        latest_id,
        preview,
        stale_web_push: web_push_id.is_some(),
        operator,
        has_plans: names.contains_key(&139),
        has_runs: names.contains_key(&140),
        has_search: false,
    })
}

/// Verifies `sqlite_schema` objects and per-group/base digests against the expected history.
/// Mirrors `migrationSchemaProblem` in `MigrationHistoryClassifier.ts`.
pub fn migration_schema_problem(
    schema: &[MigrationSchemaRow],
    history: &SchemaHistory,
) -> Option<MigrationRejection> {
    let mut objects: BTreeMap<&str, &MigrationSchemaRow> = BTreeMap::new();
    for row in schema {
        if objects.insert(row.name.as_str(), row).is_some() {
            return Some(MigrationRejection::new(
                RejectionKind::RejectedConflict,
                "Ambiguous database object names.",
            ));
        }
    }
    let ledger = objects.remove("effect_sql_migrations");

    if history.latest_id == 0 && !objects.is_empty() {
        return Some(MigrationRejection::new(
            RejectionKind::RejectedConflict,
            "Existing schema without migration history.",
        ));
    }

    if history.latest_id >= MIN_RUST_UPGRADE_MIGRATION_ID {
        if ledger.is_none_or(|row| {
            migration_schema_fingerprint(std::slice::from_ref(row)) != MIGRATION_LEDGER_DIGEST
        }) {
            return Some(MigrationRejection::new(
                RejectionKind::RejectedConflict,
                "Conflicting migration ledger schema.",
            ));
        }
        let indexes = match validated_runtime_indexes(schema) {
            Ok(indexes) => indexes,
            Err(rejection) => return Some(rejection),
        };
        for name in indexes {
            objects.remove(name);
        }
    }

    let complete = history.latest_id >= 142;
    let has_search = schema.iter().any(|row| row.name.starts_with(SEARCH_TABLE));

    if history.latest_id >= 55 && history.latest_id < 130 {
        for name in [
            "orchestration_v2_legacy_imports",
            "orchestration_v2_projection_messages",
            "orchestration_v2_projection_threads",
        ] {
            if !objects.contains_key(name) {
                return Some(MigrationRejection::new(
                    RejectionKind::RejectedMissingObject,
                    format!("Missing {name}."),
                ));
            }
        }
        if has_search && history.latest_id >= 69 {
            for suffix in ["insert", "update", "delete"] {
                let name = format!("{SEARCH_TABLE}_{suffix}");
                if !objects.contains_key(name.as_str()) {
                    return Some(MigrationRejection::new(
                        RejectionKind::RejectedMissingObject,
                        format!("Missing {name}."),
                    ));
                }
            }
        }
    }

    let check_group = |objects: &mut BTreeMap<&str, &MigrationSchemaRow>,
                       group: &SchemaGroup,
                       required: bool|
     -> Option<MigrationRejection> {
        let mut rows: Vec<MigrationSchemaRow> = Vec::with_capacity(group.names.len());
        for &name in group.names {
            let row = objects.remove(name);
            match row {
                None if required => {
                    return Some(MigrationRejection::new(
                        RejectionKind::RejectedMissingObject,
                        format!("Missing {name}."),
                    ));
                }
                Some(_) if !required => {
                    return Some(MigrationRejection::new(
                        RejectionKind::RejectedConflict,
                        format!("Unexpected {name}."),
                    ));
                }
                Some(found) => rows.push(found.clone()),
                None => {}
            }
        }
        if required && migration_schema_fingerprint(&rows) != group.digest {
            return Some(MigrationRejection::new(
                RejectionKind::RejectedConflict,
                format!(
                    "Conflicting {} schema: {}.",
                    group.label,
                    group.names.join(", ")
                ),
            ));
        }
        None
    };

    if let Some(rej) = check_group(
        &mut objects,
        &GROUP_SEARCH,
        complete || (history.latest_id >= 69 && has_search),
    ) {
        return Some(rej);
    }
    if history.latest_id >= 130
        && let Some(rej) = check_group(&mut objects, &GROUP_TRIGGERS, complete || has_search)
    {
        return Some(rej);
    }
    if complete || history.operator {
        if let Some(rej) = check_group(&mut objects, &GROUP_OPERATOR, true) {
            return Some(rej);
        }
    } else if let Some(rej) =
        check_group(&mut objects, &GROUP_ORIGINAL_SHELL, history.latest_id >= 98)
    {
        return Some(rej);
    }
    if let Some(rej) = check_group(
        &mut objects,
        &GROUP_COMPOSER,
        complete || (history.latest_id >= 138 && !history.operator),
    ) {
        return Some(rej);
    }
    if let Some(rej) = check_group(&mut objects, &GROUP_PLANS, complete || history.has_plans) {
        return Some(rej);
    }
    if let Some(rej) = check_group(&mut objects, &GROUP_RUNS, complete || history.has_runs) {
        return Some(rej);
    }
    if let Some(rej) = check_group(&mut objects, &GROUP_ANDROID, history.latest_id >= 141) {
        return Some(rej);
    }
    if let Some(rej) = check_group(&mut objects, &GROUP_COMPATIBILITY, complete) {
        return Some(rej);
    }

    let base_id = if history.latest_id == 130 && objects.contains_key("web_push_subscriptions") {
        131
    } else {
        history.latest_id.min(137)
    };
    if let Some((expected_count, expected_digest)) = base_schema_digest(base_id) {
        // `objects` is a BTreeMap keyed by `name`, so iteration is in `sqlite_schema.name` order.
        let base: Vec<MigrationSchemaRow> = objects
            .values()
            .filter(|row| is_server_object(row))
            .map(|row| (*row).clone())
            .collect();
        if base.len() < expected_count {
            return Some(MigrationRejection::new(
                RejectionKind::RejectedMissingObject,
                format!("Incomplete schema through {base_id}."),
            ));
        }
        let digest = migration_schema_fingerprint(&base);
        if digest != expected_digest && !(base_id == 133 && digest == PATCHED_JOURNAL_133_DIGEST) {
            return Some(MigrationRejection::new(
                RejectionKind::RejectedConflict,
                format!("Conflicting schema through {base_id}."),
            ));
        }
    }

    None
}

/// Full P0-bridge-equivalent classifier (accepts 0 and 1..=142 histories if structurally valid).
pub fn classify_migration_history(
    recorded: &[MigrationRow],
    schema: &[MigrationSchemaRow],
    manifest: &[(i64, &str)],
) -> ClassificationResult {
    let mut ledger = match classify_migration_ledger(recorded, manifest) {
        Ok(accepted) => accepted,
        Err(rej) => return ClassificationResult::Rejected(rej),
    };
    if ledger.stale_web_push {
        let Some(table) = schema
            .iter()
            .find(|row| row.name == "web_push_subscriptions")
        else {
            return ClassificationResult::Rejected(MigrationRejection::new(
                RejectionKind::RejectedMissingObject,
                "Missing web_push_subscriptions.",
            ));
        };
        if migration_schema_fingerprint(std::slice::from_ref(table)) != WEB_PUSH_DIGEST {
            return ClassificationResult::Rejected(MigrationRejection::new(
                RejectionKind::RejectedConflict,
                "Conflicting web_push_subscriptions schema.",
            ));
        }
    }

    let history = SchemaHistory {
        latest_id: ledger.latest_id,
        operator: ledger.operator,
        has_plans: ledger.has_plans,
        has_runs: ledger.has_runs,
    };
    if let Some(problem) = migration_schema_problem(schema, &history) {
        return ClassificationResult::Rejected(problem);
    }

    ledger.has_search = schema.iter().any(|row| row.name == SEARCH_TABLE);
    ClassificationResult::Accepted(ledger)
}

/// Rust P4A startup gate: accepts fresh installs (`0`) and recognized `138..=142` histories only.
/// Pre-138 histories (`1..=137`) are rejected with exit code 78 and zero mutation.
pub fn classify_for_rust_startup(
    recorded: &[MigrationRow],
    schema: &[MigrationSchemaRow],
) -> ClassificationResult {
    match classify_migration_history(recorded, schema, &CANONICAL_MANIFEST) {
        ClassificationResult::Rejected(rej) => ClassificationResult::Rejected(rej),
        ClassificationResult::Accepted(accepted) => {
            if accepted.latest_id > 0 && accepted.latest_id < MIN_RUST_UPGRADE_MIGRATION_ID {
                return ClassificationResult::Rejected(MigrationRejection::new(
                    RejectionKind::RejectedUnknown,
                    format!(
                        "Pre-138 database history (latest migration {}) is unsupported by Rust server directly; upgrade via the P0 bridge first.",
                        accepted.latest_id
                    ),
                ));
            }
            ClassificationResult::Accepted(accepted)
        }
    }
}

/// Verifies exact schema-fingerprint parity against SI 1's frozen 7-table Option B bridge schema.
/// Halts loudly with `MigrationRejection` if SI 1 drifted or any Option B invariant was violated.
pub fn verify_si1_option_b_parity(schema: &[MigrationSchemaRow]) -> Result<(), MigrationRejection> {
    let names: HashSet<&str> = schema.iter().map(|r| r.name.as_str()).collect();

    if names.contains(FORBIDDEN_OPTION_B_INDEX) {
        return Err(MigrationRejection::new(
            RejectionKind::RejectedConflict,
            format!("Forbidden index {FORBIDDEN_OPTION_B_INDEX} must not exist in Option B schema."),
        ));
    }

    for table in OPTION_B_P5_TABLES {
        if !names.contains(table) {
            return Err(MigrationRejection::new(
                RejectionKind::RejectedMissingObject,
                format!("Missing frozen Option B P5 table {table}."),
            ));
        }
    }

    let runtime_indexes = validated_runtime_indexes(schema)?;
    let server_schema: Vec<MigrationSchemaRow> = schema
        .iter()
        .filter(|row| !runtime_indexes.contains(&row.name.as_str()))
        .filter(|row| row.name == "effect_sql_migrations" || is_server_object(row))
        .cloned()
        .collect();
    let actual_fp = migration_schema_fingerprint(&server_schema);
    if actual_fp != SI1_FROZEN_SCHEMA_FINGERPRINT {
        return Err(MigrationRejection::new(
            RejectionKind::RejectedConflict,
            format!(
                "SI 1 schema fingerprint drift detected: expected {SI1_FROZEN_SCHEMA_FINGERPRINT}, got {actual_fp}."
            ),
        ));
    }

    let p5_rows: Vec<MigrationSchemaRow> = server_schema
        .iter()
        .filter(|row| OPTION_B_P5_TABLES.contains(&row.table_name.as_str()))
        .cloned()
        .collect();
    let p5_fp = migration_schema_fingerprint(&p5_rows);
    if p5_fp != SI1_OPTION_B_SEVEN_TABLE_FINGERPRINT {
        return Err(MigrationRejection::new(
            RejectionKind::RejectedConflict,
            format!(
                "SI 1 7-table Option B schema fingerprint drift detected: expected {SI1_OPTION_B_SEVEN_TABLE_FINGERPRINT}, got {p5_fp}."
            ),
        ));
    }

    Ok(())
}

/// Returns the canonical set of all 298 object names in a fresh SI 1 v142 database.
pub fn canonical_schema_object_names() -> HashSet<String> {
    let conn = rusqlite::Connection::open_in_memory().expect("in-memory sqlite");
    conn.execute_batch("PRAGMA foreign_keys = OFF;")
        .expect("pragma");
    conn.execute_batch(include_str!("schema_142.sql"))
        .expect("canonical schema_142.sql must execute cleanly");
    let mut stmt = conn
        .prepare("SELECT name FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'")
        .expect("prepare");
    stmt.query_map([], |row| row.get::<_, String>(0))
        .expect("query")
        .map(|r| r.expect("row"))
        .collect()
}

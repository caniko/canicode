//! Additive execution-run storage. Install after the base execution-run migration.

use rusqlite::{Connection, TransactionBehavior};

use crate::storage::{
    MigrationRejection, MigrationSchemaRow, RejectionKind, migration_schema_fingerprint,
};

pub(crate) const ADDED: [&str; 5] = [
    "idx_run_ext_receipts_run",
    "run_ext_approval_receipts",
    "run_ext_external_gates",
    "run_ext_inputs",
    "run_ext_phase_states",
];

/// Before v142 classification and parity checks, verify the full extension and return
/// the original bridge view of the schema. Uses `run_ext_*` table names so the frozen
/// P0 Node bridge ignores them as unrelated offline tables while `execution_run_inputs`
/// stays byte-identical to v142.
pub fn verify_and_project_v142(rows: &mut Vec<MigrationSchemaRow>) -> Result<(), MigrationRejection> {
    const FINGERPRINT: &str = "6ef2b058280a00fbdad766534dc093464e3fd5c9cd5b3569eb3234bf13368cf9";
    if !rows.iter().any(|r| ADDED.contains(&r.name.as_str())) {
        return Ok(());
    }
    let group: Vec<_> = rows
        .iter()
        .filter(|r| ADDED.contains(&r.name.as_str()))
        .cloned()
        .collect();
    if group.len() != ADDED.len() || migration_schema_fingerprint(&group) != FINGERPRINT {
        return Err(MigrationRejection::new(
            RejectionKind::RejectedConflict,
            "Conflicting execution run extension schema.",
        ));
    }
    rows.retain(|row| !ADDED.contains(&row.name.as_str()));
    Ok(())
}

pub fn bootstrap(conn: &mut Connection) -> rusqlite::Result<()> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS run_ext_inputs (
            run_id TEXT PRIMARY KEY REFERENCES execution_runs(run_id) ON DELETE CASCADE,
            repo_bindings_json TEXT NOT NULL DEFAULT '[]',
            root_shas_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE IF NOT EXISTS run_ext_phase_states (
            run_id TEXT NOT NULL REFERENCES execution_runs(run_id) ON DELETE CASCADE,
            phase_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
            status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'halted', 'halted_unconfirmed_stop', 'approved')),
            approved_threads INTEGER NOT NULL CHECK (approved_threads BETWEEN 0 AND total_threads),
            total_threads INTEGER NOT NULL,
            halted_by_thread TEXT,
            halt_reason TEXT,
            unconfirmed_stop_threads_json TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (run_id, phase_id),
            UNIQUE (run_id, ordinal),
            CHECK (json_type(unconfirmed_stop_threads_json) = 'array' AND
                   (status = 'halted_unconfirmed_stop') = (json_array_length(unconfirmed_stop_threads_json) > 0))
        );
        CREATE TABLE IF NOT EXISTS run_ext_approval_receipts (
            receipt_id TEXT PRIMARY KEY NOT NULL,
            run_id TEXT NOT NULL REFERENCES execution_runs(run_id) ON DELETE CASCADE,
            thread_id TEXT NOT NULL,
            plan_revision TEXT NOT NULL,
            worker_attempt INTEGER NOT NULL,
            review_cycle INTEGER NOT NULL,
            repo_candidate_shas_json TEXT NOT NULL,
            diff_digest TEXT NOT NULL,
            verification_records_json TEXT NOT NULL,
            reviewer_identity TEXT NOT NULL,
            reviewer_model TEXT NOT NULL,
            reasoning_effort TEXT NOT NULL,
            verdict TEXT NOT NULL,
            issued_at TEXT NOT NULL,
            valid INTEGER NOT NULL,
            invalidated_reason TEXT,
            invalidated_at TEXT,
            FOREIGN KEY (run_id, thread_id) REFERENCES execution_run_nodes(run_id, plan_thread_id) ON DELETE CASCADE,
            CHECK ((valid = 1 AND invalidated_reason IS NULL AND invalidated_at IS NULL) OR
                   (valid = 0 AND invalidated_reason IS NOT NULL AND invalidated_at IS NOT NULL))
        );
        CREATE INDEX IF NOT EXISTS idx_run_ext_receipts_run
            ON run_ext_approval_receipts(run_id, issued_at, receipt_id);
        CREATE TABLE IF NOT EXISTS run_ext_external_gates (
            run_id TEXT NOT NULL REFERENCES execution_runs(run_id) ON DELETE CASCADE,
            gate_id TEXT NOT NULL,
            label TEXT NOT NULL,
            kind TEXT NOT NULL,
            human_only INTEGER NOT NULL CHECK (human_only IN (0, 1)),
            required_by_threads_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            resolved_by TEXT,
            actor_kind TEXT,
            evidence_ref TEXT,
            note TEXT,
            resolved_at TEXT,
            PRIMARY KEY (run_id, gate_id),
            CHECK ((status = 'pending' AND resolved_by IS NULL AND actor_kind IS NULL AND resolved_at IS NULL) OR
                   (status IN ('satisfied', 'revoked') AND resolved_by IS NOT NULL AND actor_kind IS NOT NULL
                    AND resolved_at IS NOT NULL AND (human_only = 0 OR actor_kind = 'human')))
        );",
    )?;
    tx.commit()
}

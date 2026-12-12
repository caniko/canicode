import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// 0002_policy_outcomes.sql, after the core ledger in the same database.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE policy_outcome (
      outcome_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL UNIQUE REFERENCES core_task(task_id),
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      work_item_id TEXT NOT NULL REFERENCES core_work_item(work_item_id),
      pack_id TEXT NOT NULL,
      pack_version TEXT NOT NULL,
      model_route TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('ok','capability_fail','infra_fail','thrash','regressed','cancelled','blocked')),
      baseline_revision_id TEXT,
      candidate_revision_id TEXT,
      evidence_ref TEXT NOT NULL,
      total_cost_usd_micros INTEGER CHECK (total_cost_usd_micros >= 0),
      cost_kind TEXT NOT NULL CHECK (cost_kind IN ('billed_actual','computed_from_usage','estimated','unknown')),
      created_at TEXT NOT NULL,
      CHECK ((cost_kind = 'unknown' AND total_cost_usd_micros IS NULL)
          OR (cost_kind != 'unknown' AND total_cost_usd_micros IS NOT NULL))
    )
  `;
  yield* sql`
    CREATE TABLE policy_escalation (
      escalation_id TEXT PRIMARY KEY,
      action_key TEXT NOT NULL UNIQUE,
      source_task_id TEXT NOT NULL UNIQUE REFERENCES core_task(task_id),
      replacement_task_id TEXT UNIQUE REFERENCES core_task(task_id),
      work_item_id TEXT NOT NULL REFERENCES core_work_item(work_item_id),
      failure_class TEXT NOT NULL CHECK (failure_class IN ('capability_failure','logic_failure','new_verification_failure')),
      baseline_evidence_ref TEXT NOT NULL,
      failure_evidence_ref TEXT NOT NULL,
      diff_ref TEXT NOT NULL,
      log_ref TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('reserved','launching','running','completed','blocked','cancelled')),
      CHECK (replacement_task_id IS NULL OR replacement_task_id != source_task_id)
    )
  `;
  yield* sql`
    CREATE TABLE policy_optimization (
      optimization_id TEXT PRIMARY KEY,
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      target_version INTEGER NOT NULL CHECK (target_version >= 0),
      metric_name TEXT NOT NULL,
      metric_unit TEXT NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('minimize','maximize')),
      metric_command_ref TEXT NOT NULL,
      behavior_check_command_ref TEXT NOT NULL,
      environment_fingerprint TEXT NOT NULL,
      baseline_revision_id TEXT NOT NULL,
      original_baseline REAL NOT NULL,
      target_value REAL NOT NULL,
      current_value REAL,
      minimum_improvement REAL NOT NULL CHECK (minimum_improvement >= 0),
      repetitions INTEGER NOT NULL CHECK (repetitions > 0),
      last_green_checkpoint_id TEXT REFERENCES core_checkpoint(checkpoint_id),
      iteration INTEGER NOT NULL DEFAULT 0 CHECK (iteration >= 0),
      max_iterations INTEGER NOT NULL CHECK (max_iterations > 0),
      plateau_patience INTEGER NOT NULL CHECK (plateau_patience > 0),
      per_iteration_budget_usd_micros INTEGER CHECK (per_iteration_budget_usd_micros >= 0),
      status TEXT NOT NULL CHECK (status IN ('running','target_met','partial_target_budget_exhausted','partial_target_plateau','blocked_behavior_constraint','blocked_environment','cancelled','failed')),
      UNIQUE (objective_id, target_version),
      CHECK (iteration <= max_iterations)
    )
  `;
  yield* sql`
    CREATE TABLE policy_iteration (
      iteration_id TEXT PRIMARY KEY,
      optimization_id TEXT NOT NULL REFERENCES policy_optimization(optimization_id),
      iteration_number INTEGER NOT NULL CHECK (iteration_number > 0),
      task_id TEXT NOT NULL REFERENCES core_task(task_id),
      candidate_revision_id TEXT NOT NULL,
      measured_value REAL,
      metric_evidence_ref TEXT NOT NULL,
      behavior_check_result_id TEXT NOT NULL REFERENCES core_check_result(check_result_id),
      outcome TEXT NOT NULL CHECK (outcome IN ('improved','target_met','no_significant_change','regressed','behavior_failed','measurement_invalid','cancelled')),
      rollback_checkpoint_id TEXT REFERENCES core_checkpoint(checkpoint_id),
      UNIQUE (optimization_id, iteration_number)
    )
  `;
  yield* sql`
    CREATE INDEX policy_outcomes_route ON policy_outcome(pack_id, model_route, outcome)
  `;
  yield* sql`
    CREATE INDEX policy_escalations_state ON policy_escalation(work_item_id, state)
  `;
  yield* sql`
    CREATE INDEX policy_iterations_target ON policy_iteration(optimization_id, iteration_number)
  `;
});

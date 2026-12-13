import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// 0001_core_orchestration.sql, executed statement by statement in the canonical migrator.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE core_objective (
      objective_id TEXT PRIMARY KEY,
      requirements_version TEXT NOT NULL,
      current_revision_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('open','executing','verifying','awaiting_gates','accepted','blocked','cancelled','partial')),
      budget_usd_micros INTEGER CHECK (budget_usd_micros >= 0),
      reserved_usd_micros INTEGER NOT NULL DEFAULT 0 CHECK (reserved_usd_micros >= 0),
      observed_usd_micros INTEGER CHECK (observed_usd_micros >= 0),
      quota_budget_json TEXT,
      version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
      accepted_event_id TEXT,
      CHECK (budget_usd_micros IS NULL OR reserved_usd_micros <= budget_usd_micros)
    )
  `;
  yield* sql`
    CREATE TABLE core_grant (
      grant_id TEXT PRIMARY KEY,
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      scope_type TEXT NOT NULL CHECK (scope_type IN ('objective','thread','setup','review_cycle')),
      scope_id TEXT NOT NULL,
      grant_kind TEXT NOT NULL CHECK (grant_kind IN ('effort','setup','review_extension')),
      effort_level TEXT CHECK (effort_level IN ('max','persistent')),
      model_route TEXT,
      binding_digest TEXT,
      capability_snapshot_ref TEXT NOT NULL,
      approved_by TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      spend_ceiling_usd_micros INTEGER CHECK (spend_ceiling_usd_micros >= 0),
      persistent_run_id TEXT,
      active_phase_limit_seconds INTEGER CHECK (active_phase_limit_seconds > 0),
      CHECK ((grant_kind = 'effort' AND effort_level IS NOT NULL AND model_route IS NOT NULL)
          OR (grant_kind != 'effort' AND effort_level IS NULL)),
      CHECK (effort_level IS NULL OR effort_level != 'persistent' OR persistent_run_id IS NOT NULL)
    )
  `;
  yield* sql`
    CREATE TABLE core_group (
      group_id TEXT PRIMARY KEY,
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      dispatch_key TEXT NOT NULL UNIQUE,
      request_sha256 TEXT NOT NULL CHECK (length(request_sha256) = 64),
      generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
      state TEXT NOT NULL CHECK (state IN ('reserved','running','cancelling','completed','blocked','failed','cancelled')),
      wake_policy TEXT NOT NULL CHECK (wake_policy IN ('group_all','per_child')),
      deadline_at TEXT NOT NULL,
      final_wake_key TEXT UNIQUE,
      final_bundle_ref TEXT
    )
  `;
  yield* sql`
    CREATE TABLE core_work_item (
      work_item_id TEXT PRIMARY KEY,
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      group_id TEXT REFERENCES core_group(group_id),
      child_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('reserved','running','replacing','verifying','completed','blocked','failed','cancelled')),
      active_task_id TEXT REFERENCES core_task(task_id) DEFERRABLE INITIALLY DEFERRED,
      lease_epoch INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
      write_scope_json TEXT NOT NULL,
      UNIQUE (group_id, child_key)
    )
  `;
  yield* sql`
    CREATE TABLE core_task (
      task_id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL REFERENCES core_work_item(work_item_id),
      parent_task_id TEXT REFERENCES core_task(task_id),
      replaces_task_id TEXT UNIQUE REFERENCES core_task(task_id),
      role TEXT NOT NULL CHECK (role IN ('main','coordinator','leaf','reviewer')),
      model_route TEXT NOT NULL,
      effort_level TEXT NOT NULL CHECK (effort_level IN ('low','medium','high','xhigh','max','persistent')),
      effort_grant_id TEXT REFERENCES core_grant(grant_id),
      persistent_run_id TEXT,
      authorization_expiry TEXT,
      tier_class TEXT NOT NULL CHECK (tier_class IN ('standard','deferred','accelerated')),
      execution_profile_ref TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('reserved','launching','running','verifying','checkpointed','cancelling','completed','blocked','failed','cancelled','replaced')),
      session_generation INTEGER NOT NULL DEFAULT 0 CHECK (session_generation >= 0),
      lease_epoch INTEGER NOT NULL CHECK (lease_epoch >= 0),
      policy_pack_id TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      capability_snapshot_ref TEXT NOT NULL,
      permission_snapshot_ref TEXT NOT NULL,
      CHECK (length(model_route) > 0),
      CHECK (effort_level NOT IN ('max','persistent') OR effort_grant_id IS NOT NULL),
      CHECK ((effort_level = 'persistent' AND persistent_run_id IS NOT NULL AND authorization_expiry IS NOT NULL)
          OR (effort_level != 'persistent' AND persistent_run_id IS NULL))
    )
  `;
  yield* sql`
    CREATE TABLE core_budget_reservation (
      reservation_id TEXT PRIMARY KEY,
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      task_id TEXT REFERENCES core_task(task_id),
      action_key TEXT NOT NULL UNIQUE,
      reserved_usd_micros INTEGER CHECK (reserved_usd_micros >= 0),
      reserved_tokens INTEGER CHECK (reserved_tokens >= 0),
      state TEXT NOT NULL CHECK (state IN ('reserved','consumed','released','uncertain')),
      expires_at TEXT,
      CHECK (reserved_usd_micros IS NOT NULL OR reserved_tokens IS NOT NULL)
    )
  `;
  yield* sql`
    CREATE TABLE core_operation (
      logical_operation_id TEXT PRIMARY KEY,
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      work_item_id TEXT NOT NULL REFERENCES core_work_item(work_item_id),
      operation_kind TEXT NOT NULL,
      request_sha256 TEXT NOT NULL CHECK (length(request_sha256) = 64),
      retry_limit INTEGER NOT NULL DEFAULT 1 CHECK (retry_limit BETWEEN 0 AND 1),
      transient_retries_used INTEGER NOT NULL DEFAULT 0 CHECK (transient_retries_used >= 0),
      effect_state TEXT NOT NULL CHECK (effect_state IN ('not_started','in_flight','succeeded','failed_no_effect','uncertain')),
      replay_evidence_kind TEXT CHECK (replay_evidence_kind IN ('provider_idempotency','verified_no_effect','confirmed_receipt')),
      replay_evidence_ref TEXT,
      evidence_adapter_id TEXT,
      version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
      CHECK (transient_retries_used <= retry_limit),
      CHECK ((replay_evidence_kind IS NULL AND replay_evidence_ref IS NULL AND evidence_adapter_id IS NULL)
          OR (replay_evidence_kind IS NOT NULL AND replay_evidence_ref IS NOT NULL AND evidence_adapter_id IS NOT NULL))
    )
  `;
  yield* sql`
    CREATE TABLE core_attempt (
      attempt_id TEXT PRIMARY KEY,
      logical_operation_id TEXT NOT NULL REFERENCES core_operation(logical_operation_id),
      task_id TEXT NOT NULL REFERENCES core_task(task_id),
      attempt_ordinal INTEGER NOT NULL CHECK (attempt_ordinal IN (0,1)),
      state TEXT NOT NULL CHECK (state IN ('reserved','sent','succeeded','failed','uncertain','cancelled')),
      provider_request_id TEXT,
      receipt_ref TEXT,
      UNIQUE (logical_operation_id, attempt_ordinal)
    )
  `;
  yield* sql`
    CREATE TABLE core_gate (
      gate_id TEXT PRIMARY KEY,
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      revision_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('human_approval','external_review','required_check','uncertain_operation')),
      authority_ref TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','satisfied','rejected','expired','stale')),
      substitutable_by_model INTEGER NOT NULL DEFAULT 0 CHECK (substitutable_by_model = 0),
      version INTEGER NOT NULL DEFAULT 0 CHECK (version >= 0),
      resolved_by TEXT,
      resolution_evidence_ref TEXT,
      CHECK (status != 'satisfied' OR (resolved_by IS NOT NULL AND resolution_evidence_ref IS NOT NULL))
    )
  `;
  yield* sql`
    CREATE TABLE core_review_cycle (
      review_cycle_id TEXT PRIMARY KEY,
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      change_set_id TEXT NOT NULL,
      cycle_generation INTEGER NOT NULL DEFAULT 0 CHECK (cycle_generation >= 0),
      additional_cycle_grant_id TEXT REFERENCES core_grant(grant_id),
      max_review_passes INTEGER NOT NULL DEFAULT 1 CHECK (max_review_passes >= 0),
      automatic_passes_consumed INTEGER NOT NULL DEFAULT 0 CHECK (automatic_passes_consumed >= 0),
      reviewed_revision_id TEXT,
      reviewer_task_id TEXT UNIQUE REFERENCES core_task(task_id),
      state TEXT NOT NULL CHECK (state IN ('reserved','running','completed','inconclusive','blocked')),
      finding_report_ref TEXT,
      policy_version TEXT NOT NULL,
      UNIQUE (objective_id, change_set_id, cycle_generation),
      CHECK (automatic_passes_consumed <= max_review_passes),
      CHECK (cycle_generation = 0 OR additional_cycle_grant_id IS NOT NULL)
    )
  `;
  yield* sql`
    CREATE TABLE core_check_result (
      check_result_id TEXT PRIMARY KEY,
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      check_id TEXT NOT NULL,
      check_version TEXT NOT NULL,
      revision_id TEXT NOT NULL,
      environment_sha256 TEXT NOT NULL,
      command_sha256 TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('passed','failed','unrun','blocked')),
      exit_code INTEGER,
      evidence_ref TEXT,
      CHECK (status NOT IN ('passed','failed') OR (evidence_ref IS NOT NULL AND length(evidence_ref) > 0)),
      CHECK (status != 'passed' OR (exit_code IS NOT NULL AND exit_code = 0))
    )
  `;
  yield* sql`
    CREATE TABLE core_setup_run (
      setup_run_id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL REFERENCES core_work_item(work_item_id),
      logical_operation_id TEXT NOT NULL REFERENCES core_operation(logical_operation_id),
      setup_grant_id TEXT REFERENCES core_grant(grant_id),
      closure_sha256 TEXT NOT NULL CHECK (length(closure_sha256) = 64),
      required INTEGER NOT NULL CHECK (required IN (0,1)),
      status TEXT NOT NULL CHECK (status IN ('not_required','pending','running','succeeded','skipped_unapproved','failed','cancelled','uncertain')),
      evidence_ref TEXT,
      CHECK (status NOT IN ('running','succeeded') OR setup_grant_id IS NOT NULL)
    )
  `;
  yield* sql`
    CREATE TABLE core_checkpoint (
      checkpoint_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES core_task(task_id),
      session_generation INTEGER NOT NULL CHECK (session_generation >= 0),
      revision_id TEXT NOT NULL,
      manifest_ref TEXT NOT NULL,
      semantic_ref TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('preparing','committed','invalid')),
      persistent_run_id TEXT,
      absolute_authorization_expiry TEXT,
      policy_version TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (task_id, session_generation)
    )
  `;
  yield* sql`
    CREATE TABLE core_artifact (
      artifact_id TEXT PRIMARY KEY,
      producer_task_id TEXT NOT NULL REFERENCES core_task(task_id),
      revision_id TEXT,
      relative_path TEXT NOT NULL,
      sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
      size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
      media_type TEXT NOT NULL,
      complete INTEGER NOT NULL CHECK (complete IN (0,1)),
      retention_state TEXT NOT NULL CHECK (retention_state IN ('available','pinned','expired','missing'))
    )
  `;
  yield* sql`
    CREATE TABLE core_usage (
      usage_id TEXT PRIMARY KEY,
      route_instance_id TEXT NOT NULL,
      provider_request_id TEXT NOT NULL,
      task_id TEXT NOT NULL REFERENCES core_task(task_id),
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      telemetry_json TEXT,
      input_tokens INTEGER CHECK (input_tokens >= 0),
      cached_input_tokens INTEGER CHECK (cached_input_tokens >= 0),
      output_tokens INTEGER CHECK (output_tokens >= 0),
      cost_usd_micros INTEGER CHECK (cost_usd_micros >= 0),
      cost_kind TEXT NOT NULL CHECK (cost_kind IN ('billed_actual','computed_from_usage','estimated','unknown')),
      rate_card_ref TEXT,
      raw_usage_ref TEXT,
      active_ms INTEGER CHECK (active_ms >= 0),
      queue_ms INTEGER CHECK (queue_ms >= 0),
      UNIQUE (route_instance_id, provider_request_id),
      CHECK ((cost_kind = 'unknown' AND cost_usd_micros IS NULL)
          OR (cost_kind != 'unknown' AND cost_usd_micros IS NOT NULL)),
      CHECK (cost_kind != 'computed_from_usage' OR rate_card_ref IS NOT NULL),
      CHECK (input_tokens IS NULL OR cached_input_tokens IS NULL OR cached_input_tokens <= input_tokens)
    )
  `;
  yield* sql`
    CREATE TABLE core_event (
      event_id TEXT PRIMARY KEY,
      aggregate_id TEXT NOT NULL,
      aggregate_sequence INTEGER NOT NULL CHECK (aggregate_sequence >= 0),
      event_type TEXT NOT NULL,
      objective_id TEXT NOT NULL REFERENCES core_objective(objective_id),
      occurred_at TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_type TEXT NOT NULL CHECK (actor_type IN ('user','core','adapter','policy')),
      causation_id TEXT,
      correlation_id TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      UNIQUE (aggregate_id, aggregate_sequence)
    )
  `;
  yield* sql`
    CREATE TABLE core_hook_audit (
      hook_audit_id TEXT PRIMARY KEY,
      hook_call_id TEXT NOT NULL UNIQUE,
      event_id TEXT NOT NULL REFERENCES core_event(event_id),
      hook_name TEXT NOT NULL CHECK (hook_name IN ('before_delegate_task','on_turn_completed','on_verification_result','before_thread_settle')),
      implementation_id TEXT NOT NULL,
      implementation_kind TEXT NOT NULL CHECK (implementation_kind IN ('declarative','builtin','stdio_rpc')),
      policy_version TEXT NOT NULL,
      request_sha256 TEXT NOT NULL CHECK (length(request_sha256) = 64),
      decision_kind TEXT NOT NULL CHECK (decision_kind IN ('allow','rewrite','deny','ack','follow_up','block','error')),
      decision_ref TEXT NOT NULL,
      duration_ms INTEGER CHECK (duration_ms >= 0),
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE core_outbox (
      action_key TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES core_event(event_id),
      action_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','in_flight','acknowledged','uncertain','dead')),
      delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
      receipt_ref TEXT,
      available_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE core_inbox (
      consumer_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      received_at TEXT NOT NULL,
      receipt_ref TEXT,
      PRIMARY KEY (consumer_id, message_id)
    )
  `;
  yield* sql`
    CREATE INDEX core_tasks_work_item ON core_task(work_item_id, state)
  `;
  yield* sql`
    CREATE INDEX core_reservations_objective ON core_budget_reservation(objective_id, state)
  `;
  yield* sql`
    CREATE INDEX core_operations_uncertain ON core_operation(objective_id, effect_state)
  `;
  yield* sql`
    CREATE INDEX core_gates_objective ON core_gate(objective_id, revision_id, status)
  `;
  yield* sql`
    CREATE INDEX core_outbox_pending ON core_outbox(state, available_at)
  `;
  yield* sql`
    CREATE INDEX core_usage_objective ON core_usage(objective_id)
  `;
  yield* sql`
    CREATE INDEX core_hooks_event ON core_hook_audit(event_id, hook_name)
  `;
});

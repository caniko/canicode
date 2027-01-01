-- Canonical fresh-install schema for Canicode SQLite v142 (SI 1 Option B bridge).
-- Frozen SI 1 schema fingerprint (SHA-256 over normalized sqlite_schema): 46e2a5de756b785a2092f5edec4bebd71f15fb46d7679ee5698ba49c2db80dde
-- Objects: 298 total (294 explicit DDL + 4 FTS5 shadow tables).
-- Generated directly from apps/server/src/persistence/Migrations.ts (migrations 001..142).
-- Do not add idx_execution_run_events_revision or P5 first-use migrations.

CREATE TABLE "effect_sql_migrations" (
  migration_id integer PRIMARY KEY NOT NULL,
  created_at datetime NOT NULL DEFAULT current_timestamp,
  name VARCHAR(255) NOT NULL
);

CREATE TABLE orchestration_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      aggregate_kind TEXT NOT NULL,
      stream_id TEXT NOT NULL,
      stream_version INTEGER NOT NULL,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      command_id TEXT,
      causation_event_id TEXT,
      correlation_id TEXT,
      actor_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      metadata_json TEXT NOT NULL
    , application_event_version INTEGER NOT NULL DEFAULT 1);

CREATE TABLE orchestration_command_receipts (
      command_id TEXT PRIMARY KEY,
      aggregate_kind TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      result_sequence INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    , command_type TEXT NOT NULL DEFAULT 'legacy');

CREATE TABLE provider_session_runtime (
      thread_id TEXT PRIMARY KEY,
      provider_name TEXT NOT NULL,
      adapter_key TEXT NOT NULL,
      runtime_mode TEXT NOT NULL DEFAULT 'full-access',
      status TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      resume_cursor_json TEXT,
      runtime_payload_json TEXT
    , provider_instance_id TEXT);

CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      scripts_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    , default_model_selection_json TEXT, default_thread_env_mode TEXT, favicon_path TEXT, auto_pull INTEGER NOT NULL DEFAULT 0, project_icon_json TEXT, pinned_at TEXT, archived_at TEXT, has_custom_title INTEGER NOT NULL DEFAULT 0, tracked_folders_json TEXT NOT NULL DEFAULT '[]');

CREATE TABLE projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      branch TEXT,
      worktree_path TEXT,
      latest_turn_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    , runtime_mode TEXT NOT NULL DEFAULT 'full-access', interaction_mode TEXT NOT NULL DEFAULT 'default', model_selection_json TEXT, archived_at TEXT, latest_user_message_at TEXT, pending_approval_count INTEGER NOT NULL DEFAULT 0, pending_user_input_count INTEGER NOT NULL DEFAULT 0, has_actionable_proposed_plan INTEGER NOT NULL DEFAULT 0, settled_override TEXT, settled_at TEXT, snoozed_until TEXT, snoozed_at TEXT, title_regeneration_request_id TEXT, title_regeneration_started_at TEXT, pinned_at TEXT, pin_order_key TEXT, linked_pull_request_json TEXT, unsettled_at TEXT, branch_pull_request_json TEXT, active_order_key TEXT, title_state_json TEXT, auto_settle_disabled_at TEXT);

CREATE TABLE projection_thread_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      is_streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    , attachments_json TEXT, context_json TEXT);

CREATE TABLE projection_thread_sessions (
      thread_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      provider_name TEXT,
      provider_session_id TEXT,
      provider_thread_id TEXT,
      active_turn_id TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    , runtime_mode TEXT NOT NULL DEFAULT 'full-access', provider_instance_id TEXT);

CREATE TABLE auth_pairing_links (
      id TEXT PRIMARY KEY,
      credential TEXT NOT NULL UNIQUE,
      method TEXT NOT NULL,
      scopes TEXT NOT NULL,
      subject TEXT NOT NULL,
      label TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      revoked_at TEXT
    , proof_key_thumbprint TEXT, requires_connect_approval INTEGER NOT NULL DEFAULT 0, requested_client_json TEXT, connect_denied INTEGER NOT NULL DEFAULT 0);

CREATE TABLE auth_sessions (
      session_id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      scopes TEXT NOT NULL,
      method TEXT NOT NULL,
      client_label TEXT,
      client_ip_address TEXT,
      client_user_agent TEXT,
      client_device_type TEXT NOT NULL DEFAULT 'unknown',
      client_os TEXT,
      client_browser TEXT,
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_connected_at TEXT,
      revoked_at TEXT
    , client_surface TEXT, client_app_version TEXT, proof_key_thumbprint TEXT);

CREATE TABLE projection_thread_pull_requests (
      thread_id TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      url TEXT NOT NULL,
      source TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      snapshot_json TEXT,
      stack_json TEXT,
      PRIMARY KEY (thread_id, host, repository, number)
    );

CREATE TABLE pull_request_files_viewed (
      provider TEXT NOT NULL,
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      viewer TEXT NOT NULL,
      path TEXT NOT NULL,
      revision TEXT,
      viewed_at TEXT NOT NULL,
      PRIMARY KEY (provider, host, repository, number, viewer, path)
    ) WITHOUT ROWID;

CREATE TABLE orchestration_v2_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      command_id TEXT,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider TEXT,
      raw_event_id TEXT,
      event_type TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , driver TEXT, provider_instance_id TEXT);

CREATE TABLE orchestration_v2_command_receipts (
      command_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      command_type TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      result_sequence INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    );

CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    , provider_instance_id TEXT, fork_run_ids_json TEXT);

CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    , provider_instance_id TEXT);

CREATE TABLE orchestration_v2_projection_run_attempts (
      attempt_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      attempt_ordinal INTEGER NOT NULL,
      root_node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      provider_turn_id TEXT,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , provider_instance_id TEXT);

CREATE TABLE orchestration_v2_projection_nodes (
      node_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      parent_node_id TEXT,
      root_node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      runtime_request_id TEXT,
      checkpoint_scope_id TEXT,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );

CREATE TABLE orchestration_v2_projection_provider_sessions (
      provider_session_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , driver TEXT, provider_instance_id TEXT);

CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      owner_node_id TEXT,
      provider TEXT NOT NULL,
      provider_session_id TEXT,
      status TEXT NOT NULL,
      first_run_ordinal INTEGER,
      last_run_ordinal INTEGER,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , driver TEXT, provider_instance_id TEXT);

CREATE TABLE orchestration_v2_projection_provider_turns (
      provider_turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      run_attempt_id TEXT,
      ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );

CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      provider_turn_id TEXT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      payload_json TEXT NOT NULL
    );

CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , search_text TEXT);

CREATE TABLE orchestration_v2_projection_plans (
      plan_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      parent_item_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , inline_work_output INTEGER NOT NULL DEFAULT 0);

CREATE TABLE orchestration_v2_projection_checkpoint_scopes (
      scope_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT NOT NULL,
      parent_scope_id TEXT,
      provider_thread_id TEXT,
      kind TEXT NOT NULL,
      ordinal_within_parent INTEGER NOT NULL,
      advances_app_run_count INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

CREATE TABLE orchestration_v2_projection_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT NOT NULL,
      parent_checkpoint_id TEXT,
      ordinal_within_scope INTEGER NOT NULL,
      app_run_ordinal INTEGER,
      status TEXT NOT NULL,
      captured_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

CREATE TABLE orchestration_v2_projection_context_handoffs (
      context_handoff_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      target_run_id TEXT NOT NULL,
      to_provider_thread_id TEXT NOT NULL,
      strategy TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

CREATE TABLE orchestration_v2_projection_context_transfers (
      context_transfer_id TEXT PRIMARY KEY,
      source_thread_id TEXT NOT NULL,
      target_thread_id TEXT NOT NULL,
      target_run_id TEXT,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      source_provider TEXT,
      target_provider TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , source_provider_instance_id TEXT, target_provider_instance_id TEXT);

CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      parent_node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      child_thread_id TEXT,
      origin TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , driver TEXT, provider_instance_id TEXT, completion_delivery_state TEXT);

CREATE TABLE orchestration_v2_turn_item_positions (
      thread_id TEXT NOT NULL,
      turn_item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      PRIMARY KEY (thread_id, turn_item_id),
      UNIQUE (thread_id, ordinal)
    );

CREATE TABLE orchestration_v2_projection_metadata (
      projection_name TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      last_sequence INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

CREATE TABLE orchestration_v2_projection_provider_session_bindings (
      provider_session_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      PRIMARY KEY (provider_session_id, thread_id)
    );

CREATE TABLE orchestration_v2_thread_launch_workflows (
      command_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      status TEXT NOT NULL,
      title TEXT NOT NULL,
      worktree_path TEXT,
      branch TEXT,
      setup_committed INTEGER NOT NULL DEFAULT 0,
      thread_committed INTEGER NOT NULL DEFAULT 0,
      message_committed INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

CREATE TABLE "orchestration_v2_effect_outbox" (
      effect_id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      effect_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (
        status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')
      ),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      available_at TEXT NOT NULL,
      lease_owner TEXT,
      lease_expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      last_error TEXT
    );

CREATE TABLE scheduled_tasks (
      task_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      schedule_json TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT,
      workspace_strategy_json TEXT NOT NULL,
      model_selection_json TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      created_by TEXT NOT NULL,
      creation_source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      next_run_at TEXT,
      last_run_at TEXT,
      last_run_status TEXT NOT NULL,
      last_run_error TEXT,
      run_count INTEGER NOT NULL
    , webhook_token TEXT, webhook_secret TEXT, last_run_webhook_delivery_id TEXT, thread_mode TEXT NOT NULL DEFAULT 'new_thread', pending_outcome_thread_id TEXT, pending_outcome_message_id TEXT);

CREATE TABLE orchestration_v2_legacy_imports (
      thread_id TEXT PRIMARY KEY,
      source_updated_at TEXT NOT NULL,
      shell_imported_at TEXT NOT NULL,
      transcript_imported_at TEXT,
      imported_message_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );

CREATE TABLE scheduled_task_webhook_deliveries (
      delivery_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      received_at TEXT NOT NULL,
      method TEXT NOT NULL,
      query TEXT NOT NULL,
      headers_json TEXT NOT NULL,
      body TEXT NOT NULL,
      body_bytes INTEGER NOT NULL,
      body_truncated INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      signature_verified INTEGER NOT NULL,
      missing_fields_json TEXT NOT NULL,
      rendered_prompt TEXT,
      error TEXT
    );

CREATE TABLE scheduled_task_webhook_relay_deliveries (
      relay_delivery_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      seen_at TEXT NOT NULL
    );

CREATE TABLE mcp_app_model_context (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      server TEXT NOT NULL,
      tool TEXT NOT NULL,
      text TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, item_id)
    );

CREATE TABLE pull_request_review_guides (
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      guide_json TEXT NOT NULL,
      PRIMARY KEY (host, repository, number)
    ) WITHOUT ROWID;

CREATE TABLE scheduled_task_webhook_replay_keys (
    task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    replay_key TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, replay_key)
  );

CREATE TABLE scheduled_task_webhook_pending (
    delivery_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    coalesce_key TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    task_json TEXT NOT NULL,
    request_json TEXT NOT NULL,
    delivery_ids_json TEXT NOT NULL
  );

CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    );

CREATE TABLE peer_environment_links (
      environment_id TEXT PRIMARY KEY,
      secret_name TEXT NOT NULL,
      label TEXT NOT NULL,
      urls_json TEXT NOT NULL,
      access TEXT NOT NULL,
      linked_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_reached_at TEXT,
      last_error TEXT
    , fenced INTEGER NOT NULL DEFAULT 0);

CREATE TABLE orchestration_v2_projection_turn_item_counts (
      thread_id TEXT NOT NULL,
      run_key TEXT NOT NULL,
      item_count INTEGER NOT NULL,
      PRIMARY KEY (thread_id, run_key)
    ) WITHOUT ROWID;

CREATE TABLE auth_connect_devices (
      proof_key_thumbprint TEXT PRIMARY KEY,
      client_json TEXT,
      approved_at TEXT NOT NULL
    );

CREATE TABLE issue_tracker_bindings (
      project_id TEXT PRIMARY KEY,
      tracker TEXT NOT NULL,
      scope TEXT NOT NULL,
      updated_at TEXT NOT NULL
    , additional_scopes TEXT NOT NULL DEFAULT '[]', account_id TEXT) WITHOUT ROWID;

CREATE TABLE orchestration_v2_projection_thread_item_counts (
      thread_id TEXT PRIMARY KEY,
      item_count INTEGER NOT NULL
    ) WITHOUT ROWID;

CREATE TABLE task_folders (
      root TEXT PRIMARY KEY,
      real_root TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      anchor TEXT NOT NULL,
      project_path TEXT NOT NULL,
      project_is_worktree INTEGER NOT NULL,
      repositories_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

CREATE TABLE agent_feedback (
    id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, created_at TEXT NOT NULL,
    kind TEXT NOT NULL, subject TEXT NOT NULL, expected TEXT NOT NULL,
    actual TEXT NOT NULL, workaround TEXT NOT NULL,
    user_requested INTEGER NOT NULL DEFAULT 0, trace TEXT, source TEXT NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0
  , error_code TEXT);

CREATE TABLE issue_tracker_accounts (
      tracker TEXT NOT NULL,
      account_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tracker, account_id)
    ) WITHOUT ROWID;

CREATE TABLE workflow_runs (
      run_id TEXT PRIMARY KEY,
      workflow TEXT NOT NULL,
      version INTEGER NOT NULL,
      engine_tag TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT,
      result_json TEXT,
      pauses INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      ended_at TEXT,
      -- What a run was started with, for the cleanup of a cancelled run whose body is gone.
      input_json TEXT,
      -- The run that invoked this one and the wait it sits in, so it hears how this one ended.
      parent_run_id TEXT,
      parent_wait TEXT,
      -- A run its agent gave up on waits for a person: resuming starts the agent's whole job again.
      held INTEGER NOT NULL DEFAULT 0,
      -- When an ended run's engine journal was deleted; the run's own rows stay.
      engine_pruned_at TEXT
    , tags_json TEXT NOT NULL DEFAULT '[]', subject_kind TEXT, subject_key TEXT, subject_url TEXT, subject_json TEXT);

CREATE TABLE workflow_steps (
      run_id TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      detail TEXT,
      thread_id TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      -- The linked environment an agent step's thread is in; null for this one.
      environment_id TEXT,
      -- What a step produced, for a person reading the run. The engine keeps its own copy to replay.
      result_json TEXT,
      -- An agent that returns data also says something at the end; a person reads that first.
      said TEXT,
      -- The agent step's own turn, so cancelling its run stops that turn and not the whole thread.
      turn_id TEXT,
      PRIMARY KEY (run_id, name)
    );

CREATE TABLE workflow_waits (
      run_id TEXT NOT NULL,
      name TEXT NOT NULL,
      workflow TEXT NOT NULL,
      token TEXT NOT NULL,
      key TEXT,
      schema_json TEXT NOT NULL,
      request_json TEXT,
      deadline TEXT,
      opened_at TEXT NOT NULL,
      signalled_at TEXT,
      -- What the engine itself looks at to end this wait, such as a pull request's checks.
      watch_json TEXT,
      -- What a wait was woken with, kept until the run is past it, so a wake lost to a crash is redone.
      woke_json TEXT,
      PRIMARY KEY (run_id, name)
    );

CREATE TABLE workflow_mail (
      signal_id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      value_json TEXT NOT NULL,
      expires_at TEXT NOT NULL
    , sender_json TEXT);

CREATE TABLE workflow_marks (
      run_id TEXT NOT NULL,
      name TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (run_id, name)
    );

CREATE TABLE workflow_signals (
      signal_id TEXT PRIMARY KEY,
      kept_until TEXT NOT NULL
    );

CREATE TABLE workflow_triggers (
      trigger_id TEXT PRIMARY KEY,
      next_at TEXT NOT NULL
    );

CREATE TABLE workflow_hooks (
      hook_id TEXT PRIMARY KEY,
      token TEXT NOT NULL
    );

CREATE TABLE workflow_store (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

CREATE TABLE workflow_run_references (
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      address_json TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT,
      state TEXT,
      steps_json TEXT NOT NULL,
      origin TEXT NOT NULL,
      noted_at TEXT NOT NULL,
      PRIMARY KEY (run_id, kind, key)
    );

CREATE TABLE layout_command_approvals (
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      command_hash TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      PRIMARY KEY (project_id, kind)
    );

CREATE TABLE workflow_pool_places (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      pool TEXT NOT NULL,
      size INTEGER NOT NULL,
      run_id TEXT NOT NULL,
      name TEXT NOT NULL,
      state TEXT NOT NULL,
      UNIQUE (run_id, name)
    );

CREATE TABLE workflow_opened_run_receipts (
      workflow TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      PRIMARY KEY (workflow, idempotency_key)
    ) WITHOUT ROWID;

CREATE TABLE pending_settle_scripts (
      thread_id TEXT PRIMARY KEY,
      settled_at TEXT NOT NULL
    );

CREATE TABLE web_push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

CREATE TABLE deleted_thread_worktrees (
      thread_id TEXT NOT NULL,
      resource_key TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      ownership_json TEXT NOT NULL,
      teardown_failed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, resource_key)
    );

CREATE TABLE deleted_thread_checkpoint_refs (
      thread_id TEXT NOT NULL,
      resource_key TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      worktree_path TEXT,
      workspace_root TEXT,
      cwd TEXT,
      teardown_failed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (thread_id, resource_key)
    );

CREATE TABLE deleted_thread_provider_logs (thread_id TEXT PRIMARY KEY);

CREATE TABLE purged_legacy_threads (thread_id TEXT PRIMARY KEY);

CREATE TABLE fleetix_claim_journal (
      claim_id TEXT PRIMARY KEY NOT NULL,
      parent_thread_id TEXT NOT NULL,
      host TEXT NOT NULL CHECK (host IN ('atlas', 'nomad')),
      holder TEXT NOT NULL,
      confirmed_stopped INTEGER NOT NULL DEFAULT 0
    , hub_acknowledged INTEGER NOT NULL DEFAULT 0, release_attempted INTEGER NOT NULL DEFAULT 0);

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
    );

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
    );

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
    );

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
    );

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
    );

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
    );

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
    );

CREATE TABLE core_attempt (
      attempt_id TEXT PRIMARY KEY,
      logical_operation_id TEXT NOT NULL REFERENCES core_operation(logical_operation_id),
      task_id TEXT NOT NULL REFERENCES core_task(task_id),
      attempt_ordinal INTEGER NOT NULL CHECK (attempt_ordinal IN (0,1)),
      state TEXT NOT NULL CHECK (state IN ('reserved','sent','succeeded','failed','uncertain','cancelled')),
      provider_request_id TEXT,
      receipt_ref TEXT,
      UNIQUE (logical_operation_id, attempt_ordinal)
    );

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
    );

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
    );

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
    );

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
    );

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
    );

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
    );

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
    );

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
    );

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
    );

CREATE TABLE core_outbox (
      action_key TEXT PRIMARY KEY,
      event_id TEXT NOT NULL REFERENCES core_event(event_id),
      action_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','in_flight','acknowledged','uncertain','dead')),
      delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
      receipt_ref TEXT,
      available_at TEXT NOT NULL
    );

CREATE TABLE core_inbox (
      consumer_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      received_at TEXT NOT NULL,
      receipt_ref TEXT,
      PRIMARY KEY (consumer_id, message_id)
    );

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
    );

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
    );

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
    );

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
    );

CREATE TABLE autopilot_shift (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      revision INTEGER NOT NULL,
      payload_json TEXT NOT NULL CHECK (json_valid(payload_json))
    );

CREATE TABLE composer_drafts (
      draft_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('thread', 'new')),
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      origin_client_id TEXT NOT NULL,
      deleted_at_ms INTEGER,
      deleted_reason TEXT CHECK (deleted_reason IS NULL OR deleted_reason IN ('executed', 'deleted')),
      promoted_to_json TEXT CHECK (promoted_to_json IS NULL OR json_valid(promoted_to_json)),
      payload_json TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
      attachment_ids_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(attachment_ids_json))
    );

CREATE TABLE execution_plan_role_defaults (
      project_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      roles_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

CREATE TABLE prepared_execution_plans (
      project_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      format_version INTEGER NOT NULL,
      title TEXT NOT NULL,
      source TEXT NOT NULL,
      compiled_json TEXT NOT NULL,
      prepared_at TEXT NOT NULL,
      deleted_at TEXT,
      PRIMARY KEY (project_id, plan_id),
      UNIQUE (project_id, request_id)
    );

CREATE TABLE execution_runs (
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE,
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      prepared_plan_id TEXT NOT NULL,
      base_branch_ref TEXT NOT NULL,
      max_concurrency INTEGER NOT NULL,
      status TEXT NOT NULL,
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (project_id, run_id),
      UNIQUE (project_id, request_id)
    );

CREATE TABLE execution_run_nodes (
      run_id TEXT NOT NULL REFERENCES execution_runs (run_id) ON DELETE CASCADE,
      plan_thread_id TEXT NOT NULL,
      state_json TEXT NOT NULL,
      PRIMARY KEY (run_id, plan_thread_id)
    );

CREATE TABLE execution_run_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES execution_runs (run_id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

CREATE TABLE android_share_wait_queue (
      fifo_order INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL UNIQUE,
      device_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      project_root TEXT NOT NULL,
      reason TEXT,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'claiming', 'claimed')),
      reservation_id TEXT UNIQUE,
      approval_id TEXT,
      session_expires_at INTEGER,
      claim_expires_at INTEGER,
      claimed_at INTEGER,
      UNIQUE (device_id, thread_id),
      CHECK (
        (status = 'waiting' AND reservation_id IS NULL AND approval_id IS NULL
          AND session_expires_at IS NULL AND claim_expires_at IS NULL AND claimed_at IS NULL)
        OR
        (status <> 'waiting' AND reservation_id IS NOT NULL AND approval_id IS NOT NULL
          AND session_expires_at IS NOT NULL AND (
            (status = 'claiming' AND claimed_at IS NULL AND claim_expires_at IS NOT NULL
              AND claim_expires_at > created_at AND claim_expires_at <= session_expires_at)
            OR
            (status = 'claimed' AND claimed_at IS NOT NULL AND claim_expires_at IS NULL
              AND claimed_at < session_expires_at)
          ))
      )
    );

CREATE TABLE android_share_revoked_approvals (
      device_id TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (device_id, approval_id)
    ) WITHOUT ROWID;

CREATE TABLE execution_run_inputs (
      run_id TEXT PRIMARY KEY REFERENCES execution_runs(run_id) ON DELETE CASCADE,
      compiled_json TEXT NOT NULL,
      root_sha TEXT NOT NULL,
      workspace_root TEXT NOT NULL
    );

CREATE TABLE execution_run_revisions (
      run_id TEXT NOT NULL REFERENCES execution_runs(run_id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      delta_json TEXT NOT NULL,
      PRIMARY KEY(run_id, revision)
    );

CREATE TABLE canicode_invocations (
      invocation_id TEXT PRIMARY KEY NOT NULL,
      version INTEGER NOT NULL,
      environment_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('thread', 'run_node')),
      scope_id TEXT NOT NULL CHECK (length(scope_id) > 0),
      request_id TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      requested_target_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (environment_id, project_id, scope_kind, scope_id, request_id)
    );

CREATE TABLE canicode_execution_evidence (
      invocation_id TEXT NOT NULL REFERENCES canicode_invocations(invocation_id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL CHECK (attempt >= 1),
      version INTEGER NOT NULL,
      run_id TEXT,
      plan_thread_id TEXT,
      child_thread_id TEXT,
      binding_json TEXT,
      bound_target_json TEXT,
      observed_target_json TEXT,
      packet_sha256 TEXT,
      state TEXT NOT NULL,
      outcome TEXT,
      reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (invocation_id, attempt),
      FOREIGN KEY (run_id, plan_thread_id) REFERENCES execution_run_nodes(run_id, plan_thread_id),
      CHECK ((run_id IS NULL) = (plan_thread_id IS NULL)),
      CHECK ((outcome IS NULL) = (completed_at IS NULL))
    );

CREATE UNIQUE INDEX idx_orch_events_stream_version
    ON orchestration_events(aggregate_kind, stream_id, stream_version);

CREATE INDEX idx_orch_events_stream_sequence
    ON orchestration_events(aggregate_kind, stream_id, sequence);

CREATE INDEX idx_orch_events_command_id
    ON orchestration_events(command_id);

CREATE INDEX idx_orch_command_receipts_aggregate
    ON orchestration_command_receipts(aggregate_kind, aggregate_id);

CREATE INDEX idx_orch_command_receipts_sequence
    ON orchestration_command_receipts(result_sequence);

CREATE INDEX idx_provider_session_runtime_status
    ON provider_session_runtime(status);

CREATE INDEX idx_provider_session_runtime_provider
    ON provider_session_runtime(provider_name);

CREATE INDEX idx_projection_projects_updated_at
    ON projection_projects(updated_at);

CREATE INDEX idx_projection_thread_sessions_provider_session
    ON projection_thread_sessions(provider_session_id);

CREATE INDEX idx_projection_threads_project_archived_at
    ON projection_threads(project_id, archived_at);

CREATE INDEX idx_projection_projects_workspace_root_deleted_at
    ON projection_projects(workspace_root, deleted_at);

CREATE INDEX idx_projection_threads_project_deleted_created
    ON projection_threads(project_id, deleted_at, created_at);

CREATE INDEX idx_provider_session_runtime_instance
    ON provider_session_runtime(provider_instance_id);

CREATE INDEX idx_projection_thread_sessions_instance
    ON projection_thread_sessions(provider_instance_id);

CREATE INDEX idx_projection_thread_messages_thread_created_id
    ON projection_thread_messages(thread_id, created_at, message_id);

CREATE INDEX idx_projection_threads_shell_active
    ON projection_threads(deleted_at, archived_at, project_id, created_at, thread_id);

CREATE INDEX idx_projection_threads_shell_archived
    ON projection_threads(deleted_at, archived_at, project_id, thread_id);

CREATE INDEX idx_auth_pairing_links_active
    ON auth_pairing_links(revoked_at, consumed_at, expires_at);

CREATE INDEX idx_auth_sessions_active
    ON auth_sessions(revoked_at, expires_at, issued_at);

CREATE INDEX idx_projection_thread_pull_requests_pr
    ON projection_thread_pull_requests(host, repository, number);

CREATE INDEX orchestration_v2_events_command_idx ON orchestration_v2_events(command_id, sequence);

CREATE INDEX orchestration_v2_events_thread_sequence_idx ON orchestration_v2_events(thread_id, sequence);

CREATE INDEX orchestration_v2_events_thread_type_sequence_idx ON orchestration_v2_events(thread_id, event_type, sequence);

CREATE INDEX orchestration_v2_events_run_sequence_idx ON orchestration_v2_events(run_id, sequence);

CREATE INDEX orchestration_v2_events_node_sequence_idx ON orchestration_v2_events(node_id, sequence);

CREATE INDEX orchestration_v2_events_raw_event_idx ON orchestration_v2_events(raw_event_id);

CREATE INDEX orchestration_v2_command_receipts_thread_sequence_idx ON orchestration_v2_command_receipts(thread_id, result_sequence);

CREATE INDEX orchestration_v2_projection_threads_project_updated_idx ON orchestration_v2_projection_threads(project_id, updated_at);

CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal);

CREATE INDEX orchestration_v2_projection_runs_provider_thread_idx ON orchestration_v2_projection_runs(provider_thread_id);

CREATE INDEX orchestration_v2_projection_runs_thread_status_idx ON orchestration_v2_projection_runs(thread_id, status);

CREATE UNIQUE INDEX orchestration_v2_projection_run_attempts_run_ordinal_idx ON orchestration_v2_projection_run_attempts(run_id, attempt_ordinal);

CREATE INDEX orchestration_v2_projection_run_attempts_thread_idx ON orchestration_v2_projection_run_attempts(thread_id, run_id);

CREATE INDEX orchestration_v2_projection_nodes_thread_run_idx ON orchestration_v2_projection_nodes(thread_id, run_id);

CREATE INDEX orchestration_v2_projection_nodes_parent_idx ON orchestration_v2_projection_nodes(parent_node_id);

CREATE INDEX orchestration_v2_projection_nodes_provider_turn_idx ON orchestration_v2_projection_nodes(provider_turn_id);

CREATE INDEX orchestration_v2_projection_provider_sessions_thread_idx ON orchestration_v2_projection_provider_sessions(thread_id);

CREATE INDEX orchestration_v2_projection_provider_sessions_provider_status_idx ON orchestration_v2_projection_provider_sessions(provider, status);

CREATE INDEX orchestration_v2_projection_provider_threads_thread_idx ON orchestration_v2_projection_provider_threads(thread_id);

CREATE INDEX orchestration_v2_projection_provider_threads_session_idx ON orchestration_v2_projection_provider_threads(provider_session_id);

CREATE INDEX orchestration_v2_projection_provider_threads_owner_idx ON orchestration_v2_projection_provider_threads(owner_node_id);

CREATE INDEX orchestration_v2_projection_provider_turns_thread_idx ON orchestration_v2_projection_provider_turns(thread_id);

CREATE UNIQUE INDEX orchestration_v2_projection_provider_turns_thread_ordinal_idx ON orchestration_v2_projection_provider_turns(provider_thread_id, ordinal);

CREATE INDEX orchestration_v2_projection_runtime_requests_thread_status_idx ON orchestration_v2_projection_runtime_requests(thread_id, status);

CREATE INDEX orchestration_v2_projection_runtime_requests_provider_turn_idx ON orchestration_v2_projection_runtime_requests(provider_turn_id);

CREATE INDEX orchestration_v2_projection_messages_thread_created_idx ON orchestration_v2_projection_messages(thread_id, created_at, message_id);

CREATE INDEX orchestration_v2_projection_messages_run_idx ON orchestration_v2_projection_messages(run_id);

CREATE INDEX orchestration_v2_projection_messages_node_idx ON orchestration_v2_projection_messages(node_id);

CREATE INDEX orchestration_v2_projection_plans_thread_idx ON orchestration_v2_projection_plans(thread_id);

CREATE INDEX orchestration_v2_projection_plans_run_idx ON orchestration_v2_projection_plans(run_id);

CREATE INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id);

CREATE INDEX orchestration_v2_projection_turn_items_run_ordinal_idx ON orchestration_v2_projection_turn_items(run_id, ordinal);

CREATE INDEX orchestration_v2_projection_turn_items_node_ordinal_idx ON orchestration_v2_projection_turn_items(node_id, ordinal);

CREATE INDEX orchestration_v2_projection_turn_items_provider_turn_idx ON orchestration_v2_projection_turn_items(provider_turn_id);

CREATE INDEX orchestration_v2_projection_checkpoint_scopes_thread_idx ON orchestration_v2_projection_checkpoint_scopes(thread_id);

CREATE INDEX orchestration_v2_projection_checkpoint_scopes_parent_idx ON orchestration_v2_projection_checkpoint_scopes(parent_scope_id);

CREATE UNIQUE INDEX orchestration_v2_projection_checkpoints_scope_ordinal_idx ON orchestration_v2_projection_checkpoints(scope_id, ordinal_within_scope);

CREATE INDEX orchestration_v2_projection_checkpoints_thread_idx ON orchestration_v2_projection_checkpoints(thread_id);

CREATE INDEX orchestration_v2_projection_checkpoints_parent_idx ON orchestration_v2_projection_checkpoints(parent_checkpoint_id);

CREATE INDEX orchestration_v2_projection_context_handoffs_thread_idx ON orchestration_v2_projection_context_handoffs(thread_id);

CREATE INDEX orchestration_v2_projection_context_handoffs_target_run_idx ON orchestration_v2_projection_context_handoffs(target_run_id);

CREATE INDEX orchestration_v2_projection_context_transfers_target_thread_idx ON orchestration_v2_projection_context_transfers(target_thread_id, status);

CREATE INDEX orchestration_v2_projection_context_transfers_target_run_idx ON orchestration_v2_projection_context_transfers(target_run_id);

CREATE INDEX orchestration_v2_projection_subagents_thread_idx ON orchestration_v2_projection_subagents(thread_id, started_at, subagent_id);

CREATE INDEX orchestration_v2_projection_subagents_parent_node_idx ON orchestration_v2_projection_subagents(parent_node_id);

CREATE INDEX orchestration_v2_projection_subagents_provider_thread_idx ON orchestration_v2_projection_subagents(provider_thread_id);

CREATE INDEX orchestration_v2_projection_subagents_child_thread_idx ON orchestration_v2_projection_subagents(child_thread_id);

CREATE INDEX orchestration_v2_events_instance_sequence_idx ON orchestration_v2_events(provider_instance_id, sequence);

CREATE INDEX orchestration_v2_projection_provider_sessions_instance_status_idx ON orchestration_v2_projection_provider_sessions(provider_instance_id, status);

CREATE INDEX orchestration_v2_projection_provider_threads_instance_status_idx ON orchestration_v2_projection_provider_threads(provider_instance_id, status);

CREATE INDEX orchestration_v2_projection_provider_session_bindings_thread_idx
    ON orchestration_v2_projection_provider_session_bindings(thread_id);

CREATE INDEX idx_orchestration_events_application_sequence
    ON orchestration_events(application_event_version, sequence);

CREATE INDEX orchestration_v2_effect_outbox_claim_idx
    ON orchestration_v2_effect_outbox(status, available_at, lease_expires_at, created_at);

CREATE INDEX orchestration_v2_effect_outbox_command_idx
    ON orchestration_v2_effect_outbox(command_id, effect_id);

CREATE INDEX orchestration_v2_effect_outbox_thread_status_idx
    ON orchestration_v2_effect_outbox(thread_id, status, effect_type);

CREATE INDEX idx_scheduled_tasks_due
    ON scheduled_tasks(enabled, next_run_at)
    WHERE enabled = 1 AND next_run_at IS NOT NULL;

CREATE INDEX idx_scheduled_tasks_project
    ON scheduled_tasks(project_id, updated_at);

CREATE INDEX orchestration_v2_legacy_imports_pending_transcript_idx
    ON orchestration_v2_legacy_imports(transcript_imported_at, shell_imported_at, thread_id);

CREATE INDEX idx_orchestration_events_application_high_water
    ON orchestration_events(sequence)
    WHERE aggregate_kind = 'project'
      OR (application_event_version = 2 AND aggregate_kind = 'thread');

CREATE INDEX idx_orchestration_events_agent_stream_sequence
    ON orchestration_events(stream_id, sequence)
    WHERE application_event_version = 2 AND aggregate_kind = 'thread';

CREATE INDEX orchestration_events_v2_created_threads_idx
    ON orchestration_events(stream_id)
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND event_type = 'thread.created';

CREATE INDEX orchestration_v2_projection_runs_recovery_idx
    ON orchestration_v2_projection_runs(status, thread_id)
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting');

CREATE INDEX orchestration_v2_projection_requests_recovery_idx
    ON orchestration_v2_projection_runtime_requests(thread_id)
    WHERE status = 'pending';

CREATE INDEX orchestration_v2_projection_turn_items_recovery_idx
    ON orchestration_v2_projection_turn_items(thread_id)
    WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND status IN ('pending', 'running', 'waiting');

CREATE INDEX orchestration_v2_projection_turn_items_thread_run_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id);

CREATE INDEX orchestration_v2_projection_turn_items_shell_pending_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND status NOT IN ('completed', 'interrupted', 'failed', 'cancelled');

CREATE INDEX orchestration_v2_projection_messages_latest_user_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user';

CREATE INDEX idx_scheduled_task_webhook_deliveries_task
    ON scheduled_task_webhook_deliveries(task_id, received_at);

CREATE INDEX idx_scheduled_task_webhook_relay_deliveries_seen
    ON scheduled_task_webhook_relay_deliveries(seen_at);

CREATE INDEX orchestration_v2_projection_turn_items_user_message_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)
    WHERE type = 'user_message';

CREATE INDEX orchestration_v2_projection_nodes_live_idx
    ON orchestration_v2_projection_nodes(thread_id)
    WHERE status IN ('pending', 'starting', 'running', 'waiting');

CREATE INDEX orchestration_v2_projection_turn_items_failed_error_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, run_id, node_id, updated_at DESC, ordinal DESC, turn_item_id DESC
    )
    WHERE type = 'error' AND status = 'failed';

CREATE INDEX orchestration_v2_provider_turns_codex_native_id_idx
    ON orchestration_v2_projection_provider_turns (
      json_extract(payload_json, '$.nativeTurnRef.nativeId')
    )
    WHERE json_extract(payload_json, '$.nativeTurnRef.driver') = 'codex';

CREATE INDEX idx_webhook_replay_expiry ON scheduled_task_webhook_replay_keys(expires_at);

CREATE INDEX idx_webhook_replay_delivery ON scheduled_task_webhook_replay_keys(delivery_id);

CREATE INDEX idx_webhook_pending_due ON scheduled_task_webhook_pending(state, due_at);

CREATE UNIQUE INDEX idx_webhook_pending_key
    ON scheduled_task_webhook_pending(task_id, coalesce_key) WHERE state = 'pending';

CREATE INDEX orchestration_v2_projection_turn_items_stop_request_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE type = 'run_interrupt_request';

CREATE INDEX orchestration_v2_projection_turn_items_waiting_link_idx
    ON orchestration_v2_projection_turn_items(thread_id, updated_at DESC, turn_item_id DESC)
    WHERE type = 'link_request' AND status = 'waiting';

CREATE INDEX orchestration_v2_projection_turn_items_active_ordinal_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)
    WHERE status IN ('pending', 'running', 'waiting');

CREATE INDEX orchestration_v2_projection_turn_items_active_run_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE status IN ('pending', 'running', 'waiting');

CREATE INDEX orchestration_v2_projection_subagents_settled_idx
    ON orchestration_v2_projection_subagents(thread_id, status, completion_delivery_state, run_id);

CREATE INDEX orchestration_v2_projection_threads_subagent_result_idx
    ON orchestration_v2_projection_threads(
      thread_id, json_extract(payload_json, '$.lineage.parentThreadId')
    )
    WHERE CASE WHEN json_valid(payload_json) THEN
      json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
      AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
      ELSE 0 END;

CREATE INDEX orchestration_v2_projection_runs_delegated_delivery_idx
    ON orchestration_v2_projection_runs(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
      ELSE 0 END;

CREATE INDEX orchestration_v2_projection_turn_items_conversation_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal, type, run_id)
    WHERE type NOT IN (
      'command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool'
    );

CREATE INDEX orchestration_v2_projection_nodes_settled_leaf_idx
    ON orchestration_v2_projection_nodes(
      thread_id,
      (kind IN ('tool_call', 'assistant_message', 'reasoning')
        AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
        AND run_id IS NOT NULL)
    );

CREATE INDEX orchestration_v2_projection_context_transfers_source_thread_status_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, status);

CREATE INDEX orchestration_v2_projection_runs_last_executed_idx
    ON orchestration_v2_projection_runs(
      thread_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
    )
    WHERE status <> 'queued'
      AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL);

CREATE INDEX orchestration_v2_projection_turn_items_thread_type_idx
    ON orchestration_v2_projection_turn_items(thread_id, type, status);

CREATE INDEX orchestration_v2_projection_threads_worktree_path_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
    );

CREATE INDEX orchestration_v2_projection_threads_root_thread_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END
    );

CREATE INDEX orchestration_v2_projection_runs_run_status_idx
    ON orchestration_v2_projection_runs(run_id, status);

CREATE INDEX orchestration_v2_projection_turn_items_queued_input_idx
    ON orchestration_v2_projection_turn_items(run_id)
    WHERE type = 'user_message'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.inputIntent') = 'queued_turn';

CREATE INDEX orchestration_v2_projection_provider_turns_attempt_idx
    ON orchestration_v2_projection_provider_turns(run_attempt_id);

CREATE INDEX orchestration_v2_projection_turn_items_message_ordinal_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, json_extract(payload_json, '$.messageId'), ordinal
    )
    WHERE type IN ('user_message', 'assistant_message') AND json_valid(payload_json);

CREATE INDEX orchestration_v2_projection_provider_threads_pending_tasks_idx
    ON orchestration_v2_projection_provider_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
      ELSE 0 END;

CREATE INDEX orchestration_v2_projection_turn_items_usage_limit_idx
    ON orchestration_v2_projection_turn_items(thread_id)
    WHERE type = 'error' AND status = 'failed'
      AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.failure.class') = 'usage_limit'
        ELSE 0 END;

CREATE INDEX orchestration_v2_projection_subagents_routable_idx
    ON orchestration_v2_projection_subagents(thread_id, subagent_id)
    WHERE origin = 'provider_native' AND status = 'completed';

CREATE INDEX orchestration_v2_projection_context_transfers_fork_idx
    ON orchestration_v2_projection_context_transfers(target_thread_id)
    WHERE type = 'fork';

CREATE INDEX orchestration_v2_projection_runs_delegated_task_idx
    ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.delegatedTaskId'))
    WHERE json_valid(payload_json) AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL;

CREATE INDEX orchestration_v2_projection_messages_delegated_task_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE role = 'user' AND json_valid(payload_json) AND (
  json_extract(payload_json, '$.notification.source.kind') = 'monitor'
  OR json_extract(payload_json, '$.delegatedCompletion') IS NOT NULL
);

CREATE INDEX orchestration_v2_projection_runs_hidden_items_idx
    ON orchestration_v2_projection_runs(thread_id, status, run_id)
    WHERE status IN ('rolled_back', 'queued', 'cancelled');

CREATE INDEX idx_task_folders_real_root ON task_folders (real_root);

CREATE INDEX orchestration_v2_projection_threads_worktree_path_key_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json)
        THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\', '/'), '/'))
      END
    );

CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE role = 'user' AND json_valid(payload_json) AND trim(json_extract(payload_json, '$.text'), ' 	
                 　﻿') GLOB '/*';

CREATE INDEX agent_feedback_run_idx ON agent_feedback(run_id, user_requested);

CREATE INDEX workflow_runs_parent ON workflow_runs (parent_run_id);

CREATE UNIQUE INDEX workflow_runs_key ON workflow_runs (workflow, idempotency_key);

CREATE INDEX workflow_runs_unpruned ON workflow_runs (ended_at)
    WHERE ended_at IS NOT NULL AND engine_pruned_at IS NULL;

CREATE INDEX workflow_waits_key ON workflow_waits (workflow, key);

CREATE INDEX workflow_mail_address ON workflow_mail (address);

CREATE INDEX orchestration_v2_projection_run_attempts_superseded_idx
    ON orchestration_v2_projection_run_attempts(thread_id, run_id, root_node_id)
    WHERE status = 'superseded';

CREATE INDEX workflow_runs_skipped
    ON workflow_runs (workflow, started_at)
    WHERE status = 'skipped' AND parent_run_id IS NULL;

CREATE INDEX workflow_runs_status_started ON workflow_runs (status, started_at);

CREATE INDEX workflow_runs_listed ON workflow_runs (started_at)
    WHERE NOT (status = 'skipped' AND parent_run_id IS NULL);

CREATE INDEX workflow_runs_unfinished ON workflow_runs (workflow, version)
    WHERE ended_at IS NULL;

CREATE INDEX workflow_pool_places_pool ON workflow_pool_places (pool, state, seq);

CREATE INDEX workflow_runs_subject ON workflow_runs (subject_key)
    WHERE subject_key IS NOT NULL;

CREATE INDEX workflow_runs_subject_url ON workflow_runs (subject_url)
    WHERE subject_url IS NOT NULL;

CREATE INDEX agent_feedback_problem_idx ON agent_feedback(subject, created_at);

CREATE INDEX workflow_runs_status_tags
    ON workflow_runs (status, started_at, tags_json);

CREATE INDEX orchestration_v2_projection_threads_pull_requests_idx
    ON orchestration_v2_projection_threads(updated_at, thread_id, archived_at)
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL;

CREATE INDEX workflow_run_references_key ON workflow_run_references (key);

CREATE INDEX workflow_run_references_url ON workflow_run_references (url)
    WHERE url IS NOT NULL;

CREATE INDEX orchestration_v2_projection_runs_scheduled_prompt_idx
    ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.userMessageId'), ordinal)
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.userMessageId') GLOB 'scheduled-task-message:*';

CREATE INDEX orchestration_v2_projection_runs_restart_continuation_idx
    ON orchestration_v2_projection_runs(
      thread_id, json_extract(payload_json, '$.restartContinuationOfRunId'), ordinal
    )
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL;

CREATE INDEX core_tasks_work_item ON core_task(work_item_id, state);

CREATE INDEX core_reservations_objective ON core_budget_reservation(objective_id, state);

CREATE INDEX core_operations_uncertain ON core_operation(objective_id, effect_state);

CREATE INDEX core_gates_objective ON core_gate(objective_id, revision_id, status);

CREATE INDEX core_outbox_pending ON core_outbox(state, available_at);

CREATE INDEX core_usage_objective ON core_usage(objective_id);

CREATE INDEX core_hooks_event ON core_hook_audit(event_id, hook_name);

CREATE INDEX policy_outcomes_route ON policy_outcome(pack_id, model_route, outcome);

CREATE INDEX policy_escalations_state ON policy_escalation(work_item_id, state);

CREATE INDEX policy_iterations_target ON policy_iteration(optimization_id, iteration_number);

CREATE INDEX idx_composer_drafts_env_thread
      ON composer_drafts (environment_id, thread_id)
      WHERE deleted_at_ms IS NULL;

CREATE INDEX idx_composer_drafts_deleted_at
      ON composer_drafts (deleted_at_ms)
      WHERE deleted_at_ms IS NOT NULL;

CREATE INDEX idx_prepared_execution_plans_list
    ON prepared_execution_plans (project_id, prepared_at DESC, plan_id DESC);

CREATE INDEX idx_execution_runs_list
    ON execution_runs (project_id, created_at DESC, run_id DESC);

CREATE INDEX idx_execution_run_events_replay
    ON execution_run_events (run_id, seq);

CREATE INDEX idx_android_share_fifo
      ON android_share_wait_queue (device_id, created_at, fifo_order);

CREATE UNIQUE INDEX idx_android_share_exclusive
      ON android_share_wait_queue (device_id) WHERE status <> 'waiting';

CREATE INDEX orchestration_v2_projection_turn_items_operator_request_idx
    ON orchestration_v2_projection_turn_items(status, thread_id, updated_at DESC, turn_item_id DESC)
    WHERE type = 'operator_request';

CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.title') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL;

CREATE INDEX idx_execution_runs_prepared_plan ON execution_runs(project_id, prepared_plan_id);

CREATE INDEX idx_canicode_invocation_parent
    ON canicode_invocations(scope_id, created_at, invocation_id) WHERE scope_kind = 'thread';

CREATE INDEX idx_canicode_invocation_project ON canicode_invocations(project_id);

CREATE INDEX idx_canicode_evidence_run
    ON canicode_execution_evidence(run_id, plan_thread_id);

CREATE INDEX idx_canicode_evidence_child ON canicode_execution_evidence(child_thread_id)
    WHERE child_thread_id IS NOT NULL;

CREATE INDEX idx_canicode_evidence_pending
    ON canicode_execution_evidence(state, updated_at) WHERE outcome IS NULL;

CREATE TRIGGER orchestration_v2_turn_item_counts_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    BEGIN
      INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
      VALUES (new.thread_id, COALESCE(new.run_id, ''), 1)
      ON CONFLICT (thread_id, run_key) DO UPDATE SET item_count = item_count + 1;
    END;

CREATE TRIGGER orchestration_v2_turn_item_counts_update
    AFTER UPDATE OF thread_id, run_id ON orchestration_v2_projection_turn_items
    WHEN old.thread_id IS NOT new.thread_id OR old.run_id IS NOT new.run_id
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_counts SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '');
      DELETE FROM orchestration_v2_projection_turn_item_counts
      WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '') AND item_count <= 0;
      INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
      VALUES (new.thread_id, COALESCE(new.run_id, ''), 1)
      ON CONFLICT (thread_id, run_key) DO UPDATE SET item_count = item_count + 1;
    END;

CREATE TRIGGER orchestration_v2_turn_item_counts_delete
    AFTER DELETE ON orchestration_v2_projection_turn_items
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_counts SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '');
      DELETE FROM orchestration_v2_projection_turn_item_counts
      WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '') AND item_count <= 0;
    END;

CREATE TRIGGER orchestration_v2_thread_item_counts_count_insert
    AFTER INSERT ON orchestration_v2_projection_turn_item_counts
    WHEN new.run_key = ''
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE run_id = new.run_key)
    BEGIN
      INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
      VALUES (new.thread_id, new.item_count)
      ON CONFLICT (thread_id) DO UPDATE SET item_count = item_count + excluded.item_count;
    END;

CREATE TRIGGER orchestration_v2_thread_item_counts_count_update
    AFTER UPDATE ON orchestration_v2_projection_turn_item_counts
    BEGIN
      UPDATE orchestration_v2_projection_thread_item_counts
      SET item_count = item_count - old.item_count
      WHERE thread_id = old.thread_id
        AND (old.run_key = ''
          OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE run_id = old.run_key));
      INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
      SELECT new.thread_id, new.item_count
      WHERE new.run_key = ''
        OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE run_id = new.run_key)
      ON CONFLICT (thread_id) DO UPDATE SET item_count = item_count + excluded.item_count;
      DELETE FROM orchestration_v2_projection_thread_item_counts
      WHERE thread_id = old.thread_id AND item_count <= 0;
    END;

CREATE TRIGGER orchestration_v2_thread_item_counts_count_delete
    AFTER DELETE ON orchestration_v2_projection_turn_item_counts
    WHEN old.run_key = ''
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE run_id = old.run_key)
    BEGIN
      UPDATE orchestration_v2_projection_thread_item_counts
      SET item_count = item_count - old.item_count
      WHERE thread_id = old.thread_id;
      DELETE FROM orchestration_v2_projection_thread_item_counts
      WHERE thread_id = old.thread_id AND item_count <= 0;
    END;

CREATE TRIGGER orchestration_v2_thread_item_counts_run_insert
    AFTER INSERT ON orchestration_v2_projection_runs
    BEGIN
      INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
      SELECT thread_id, COUNT(*)
      FROM orchestration_v2_projection_turn_items
      WHERE run_id = new.run_id
      GROUP BY thread_id
      ON CONFLICT (thread_id) DO UPDATE SET item_count = item_count + excluded.item_count;
    END;

CREATE TRIGGER orchestration_v2_thread_item_counts_run_delete
    AFTER DELETE ON orchestration_v2_projection_runs
    BEGIN
      UPDATE orchestration_v2_projection_thread_item_counts
      SET item_count = item_count - (
        SELECT COUNT(*)
        FROM orchestration_v2_projection_turn_items item
        WHERE item.run_id = old.run_id
          AND item.thread_id = orchestration_v2_projection_thread_item_counts.thread_id
      )
      WHERE thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE run_id = old.run_id
      );
      DELETE FROM orchestration_v2_projection_thread_item_counts
      WHERE item_count <= 0 AND thread_id IN (
        SELECT thread_id FROM orchestration_v2_projection_turn_items WHERE run_id = old.run_id
      );
    END;

CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN 
  
  new.streaming = 0
  AND json_valid(new.payload_json)
  AND (
    new.role = 'assistant'
    OR (
      new.role = 'user'
      AND COALESCE(json_extract(new.payload_json, '$.createdBy'), 'user') = 'user'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS excluded_threads
    WHERE excluded_threads.thread_id = new.thread_id
      AND (
  excluded_threads.deleted_at IS NOT NULL
  OR excluded_threads.archived_at IS NOT NULL
  OR (
    json_valid(excluded_threads.payload_json) IS 1
    AND (
      json_extract(excluded_threads.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(excluded_threads.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(excluded_threads.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(excluded_threads.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(excluded_threads.payload_json, '$.handoff.state') IS 'departed'
    )
  )
)
  )

  AND 
  CASE
    WHEN NOT json_valid(new.payload_json) THEN NULL
    WHEN substr(json_extract(new.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
      THEN ltrim(substr(json_extract(new.payload_json, '$.text'), 12), '	
                  　﻿')
    ELSE json_extract(new.payload_json, '$.text')
  END COLLATE BINARY <> '[User attached one or more files without additional text. Respond using the conversation context and the attached files.]'


      BEGIN
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, replace(replace(COALESCE(new.search_text, json_extract(new.payload_json, '$.text')), '’', ''''), '‘', '''')
        WHERE json_extract(new.payload_json, '$.text') IS NOT NULL;
      END;

CREATE TRIGGER orchestration_v2_message_search_update
      AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN (old.streaming = 0 OR new.streaming = 0)
        AND (
          old.streaming IS NOT new.streaming
          OR old.role IS NOT new.role
          OR NOT (json_valid(old.payload_json) AND json_valid(new.payload_json))
          OR replace(replace(COALESCE(old.search_text, json_extract(old.payload_json, '$.text')), '’', ''''), '‘', '''') IS NOT replace(replace(COALESCE(new.search_text, json_extract(new.payload_json, '$.text')), '’', ''''), '‘', '''')
          OR json_extract(old.payload_json, '$.createdBy')
            IS NOT json_extract(new.payload_json, '$.createdBy')
        )
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid AND old.streaming = 0;
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, replace(replace(COALESCE(new.search_text, json_extract(new.payload_json, '$.text')), '’', ''''), '‘', '''')
        WHERE 
  
  new.streaming = 0
  AND json_valid(new.payload_json)
  AND (
    new.role = 'assistant'
    OR (
      new.role = 'user'
      AND COALESCE(json_extract(new.payload_json, '$.createdBy'), 'user') = 'user'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS excluded_threads
    WHERE excluded_threads.thread_id = new.thread_id
      AND (
  excluded_threads.deleted_at IS NOT NULL
  OR excluded_threads.archived_at IS NOT NULL
  OR (
    json_valid(excluded_threads.payload_json) IS 1
    AND (
      json_extract(excluded_threads.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(excluded_threads.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(excluded_threads.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(excluded_threads.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(excluded_threads.payload_json, '$.handoff.state') IS 'departed'
    )
  )
)
  )

  AND 
  CASE
    WHEN NOT json_valid(new.payload_json) THEN NULL
    WHEN substr(json_extract(new.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
      THEN ltrim(substr(json_extract(new.payload_json, '$.text'), 12), '	
                  　﻿')
    ELSE json_extract(new.payload_json, '$.text')
  END COLLATE BINARY <> '[User attached one or more files without additional text. Respond using the conversation context and the attached files.]'


          AND json_extract(new.payload_json, '$.text') IS NOT NULL;
      END;

CREATE TRIGGER orchestration_v2_message_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.streaming = 0
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid;
      END;

CREATE TRIGGER orchestration_v2_message_search_thread_exclude
      AFTER UPDATE ON orchestration_v2_projection_threads
      WHEN NOT (
  old.deleted_at IS NOT NULL
  OR old.archived_at IS NOT NULL
  OR (
    json_valid(old.payload_json) IS 1
    AND (
      json_extract(old.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(old.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(old.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(old.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(old.payload_json, '$.handoff.state') IS 'departed'
    )
  )
)
        AND (
  new.deleted_at IS NOT NULL
  OR new.archived_at IS NOT NULL
  OR (
    json_valid(new.payload_json) IS 1
    AND (
      json_extract(new.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(new.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(new.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(new.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(new.payload_json, '$.handoff.state') IS 'departed'
    )
  )
)
      BEGIN
        DELETE FROM orchestration_v2_message_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.streaming = 0
        );
      END;

CREATE TRIGGER orchestration_v2_message_search_thread_include
      AFTER UPDATE ON orchestration_v2_projection_threads
      WHEN (
  old.deleted_at IS NOT NULL
  OR old.archived_at IS NOT NULL
  OR (
    json_valid(old.payload_json) IS 1
    AND (
      json_extract(old.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(old.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(old.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(old.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(old.payload_json, '$.handoff.state') IS 'departed'
    )
  )
)
        AND NOT (
  new.deleted_at IS NOT NULL
  OR new.archived_at IS NOT NULL
  OR (
    json_valid(new.payload_json) IS 1
    AND (
      json_extract(new.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(new.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(new.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(new.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(new.payload_json, '$.handoff.state') IS 'departed'
    )
  )
)
      BEGIN
        DELETE FROM orchestration_v2_message_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.streaming = 0
        );
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT messages.rowid, replace(replace(COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text')), '’', ''''), '‘', '''')
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id
          AND 
  
  messages.streaming = 0
  AND json_valid(messages.payload_json)
  AND (
    messages.role = 'assistant'
    OR (
      messages.role = 'user'
      AND COALESCE(json_extract(messages.payload_json, '$.createdBy'), 'user') = 'user'
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS excluded_threads
    WHERE excluded_threads.thread_id = messages.thread_id
      AND (
  excluded_threads.deleted_at IS NOT NULL
  OR excluded_threads.archived_at IS NOT NULL
  OR (
    json_valid(excluded_threads.payload_json) IS 1
    AND (
      json_extract(excluded_threads.payload_json, '$.lineage.relationshipToParent') IS 'subagent'
      OR json_extract(excluded_threads.payload_json, '$.lineage.sideChat') IS 1
      OR json_extract(excluded_threads.payload_json, '$.lineage.workflowStep') IS 1
      OR json_type(excluded_threads.payload_json, '$.delegatedFrom') IS 'object'
      OR json_extract(excluded_threads.payload_json, '$.handoff.state') IS 'departed'
    )
  )
)
  )

  AND 
  CASE
    WHEN NOT json_valid(messages.payload_json) THEN NULL
    WHEN substr(json_extract(messages.payload_json, '$.text'), 1, 11) = 'Ultrathink:' COLLATE NOCASE
      THEN ltrim(substr(json_extract(messages.payload_json, '$.text'), 12), '	
                  　﻿')
    ELSE json_extract(messages.payload_json, '$.text')
  END COLLATE BINARY <> '[User attached one or more files without additional text. Respond using the conversation context and the attached files.]'


          AND json_extract(messages.payload_json, '$.text') IS NOT NULL;
      END;

CREATE TRIGGER execution_run_inputs_immutable BEFORE UPDATE ON execution_run_inputs
    BEGIN SELECT RAISE(ABORT, 'Execution run inputs are immutable'); END;

CREATE TRIGGER execution_run_inputs_insert_once BEFORE INSERT ON execution_run_inputs
    WHEN new.run_id IS NULL OR EXISTS (SELECT 1 FROM execution_run_inputs WHERE run_id = new.run_id)
    BEGIN SELECT RAISE(ABORT, 'Expected a new execution run input'); END;

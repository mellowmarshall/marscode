-- GENERATED from apps/server/src/persistence/Migrations.ts
-- Do not edit by hand. Regenerate with: pnpm --filter t3 run schema-snapshot:write
-- @statement
CREATE TABLE "effect_sql_migrations" (
  migration_id integer PRIMARY KEY NOT NULL,
  created_at datetime NOT NULL DEFAULT current_timestamp,
  name VARCHAR(255) NOT NULL
);

-- @statement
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

-- @statement
CREATE TABLE orchestration_command_receipts (
      command_id TEXT PRIMARY KEY,
      aggregate_kind TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      result_sequence INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    , command_type TEXT NOT NULL DEFAULT 'legacy');

-- @statement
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

-- @statement
CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      scripts_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    , default_model_selection_json TEXT, default_thread_env_mode TEXT, favicon_path TEXT, auto_pull INTEGER NOT NULL DEFAULT 0, project_icon_json TEXT, pinned_at TEXT, archived_at TEXT, has_custom_title INTEGER NOT NULL DEFAULT 0, tracked_folders_json TEXT NOT NULL DEFAULT '[]');

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
CREATE TABLE orchestration_v2_command_receipts (
      command_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      command_type TEXT NOT NULL,
      accepted_at TEXT NOT NULL,
      result_sequence INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT
    );

-- @statement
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

-- @statement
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
    , provider_instance_id TEXT, model_anchor INTEGER NOT NULL DEFAULT 0);

-- @statement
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

-- @statement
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
    , payload_zstd BLOB);

-- @statement
CREATE TABLE orchestration_v2_projection_provider_sessions (
      provider_session_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      model TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , driver TEXT, provider_instance_id TEXT);

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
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
    , search_text TEXT, cjk_bigrams TEXT);

-- @statement
CREATE TABLE orchestration_v2_projection_plans (
      plan_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );

-- @statement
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
    , inline_work_output INTEGER NOT NULL DEFAULT 0, payload_zstd BLOB);

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
CREATE TABLE orchestration_v2_turn_item_positions (
      thread_id TEXT NOT NULL,
      turn_item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      PRIMARY KEY (thread_id, turn_item_id),
      UNIQUE (thread_id, ordinal)
    );

-- @statement
CREATE TABLE orchestration_v2_projection_metadata (
      projection_name TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      last_sequence INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

-- @statement
CREATE TABLE orchestration_v2_projection_provider_session_bindings (
      provider_session_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      PRIMARY KEY (provider_session_id, thread_id)
    );

-- @statement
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

-- @statement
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
    , deleted_thread_cleanup INTEGER NOT NULL DEFAULT 0);

-- @statement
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
    , webhook_token TEXT, webhook_secret TEXT, last_run_webhook_delivery_id TEXT, thread_mode TEXT NOT NULL DEFAULT 'new_thread', gate_script TEXT, pending_outcome_thread_id TEXT, pending_outcome_message_id TEXT, send_mode TEXT NOT NULL DEFAULT 'queue', last_run_queued INTEGER NOT NULL DEFAULT 0, created_from_json TEXT);

-- @statement
CREATE TABLE orchestration_v2_legacy_imports (
      thread_id TEXT PRIMARY KEY,
      source_updated_at TEXT NOT NULL,
      shell_imported_at TEXT NOT NULL,
      transcript_imported_at TEXT,
      imported_message_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );

-- @statement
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

-- @statement
CREATE TABLE scheduled_task_webhook_relay_deliveries (
      relay_delivery_id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      seen_at TEXT NOT NULL
    );

-- @statement
CREATE TABLE mcp_app_model_context (
      thread_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      server TEXT NOT NULL,
      tool TEXT NOT NULL,
      text TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (thread_id, item_id)
    );

-- @statement
CREATE TABLE pull_request_review_guides (
      host TEXT NOT NULL,
      repository TEXT NOT NULL,
      number INTEGER NOT NULL,
      guide_json TEXT NOT NULL,
      PRIMARY KEY (host, repository, number)
    ) WITHOUT ROWID;

-- @statement
CREATE TABLE scheduled_task_webhook_replay_keys (
    task_id TEXT NOT NULL REFERENCES scheduled_tasks(task_id) ON DELETE CASCADE,
    replay_key TEXT NOT NULL,
    delivery_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, replay_key)
  );

-- @statement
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

-- @statement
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

-- @statement
CREATE TABLE orchestration_v2_projection_turn_item_counts (
      thread_id TEXT NOT NULL,
      run_key TEXT NOT NULL,
      item_count INTEGER NOT NULL,
      PRIMARY KEY (thread_id, run_key)
    ) WITHOUT ROWID;

-- @statement
CREATE TABLE auth_connect_devices (
      proof_key_thumbprint TEXT PRIMARY KEY,
      client_json TEXT,
      approved_at TEXT NOT NULL
    );

-- @statement
CREATE TABLE issue_tracker_bindings (
      project_id TEXT PRIMARY KEY,
      tracker TEXT NOT NULL,
      scope TEXT NOT NULL,
      updated_at TEXT NOT NULL
    , additional_scopes TEXT NOT NULL DEFAULT '[]', account_id TEXT) WITHOUT ROWID;

-- @statement
CREATE TABLE orchestration_v2_projection_thread_item_counts (
      thread_id TEXT PRIMARY KEY,
      item_count INTEGER NOT NULL
    ) WITHOUT ROWID;

-- @statement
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
    , base_branch TEXT);

-- @statement
CREATE TABLE agent_feedback (
    id TEXT PRIMARY KEY, thread_id TEXT, run_id TEXT, created_at TEXT NOT NULL,
    kind TEXT NOT NULL, subject TEXT NOT NULL, expected TEXT NOT NULL,
    actual TEXT NOT NULL, workaround TEXT NOT NULL,
    user_requested INTEGER NOT NULL DEFAULT 0, trace TEXT, source TEXT NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0
  , error_code TEXT);

-- @statement
CREATE TABLE issue_tracker_accounts (
      tracker TEXT NOT NULL,
      account_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tracker, account_id)
    ) WITHOUT ROWID;

-- @statement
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

-- @statement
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
      turn_id TEXT, message_id TEXT,
      PRIMARY KEY (run_id, name)
    );

-- @statement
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

-- @statement
CREATE TABLE workflow_mail (
      signal_id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      value_json TEXT NOT NULL,
      expires_at TEXT NOT NULL
    , sender_json TEXT);

-- @statement
CREATE TABLE workflow_marks (
      run_id TEXT NOT NULL,
      name TEXT NOT NULL,
      count INTEGER NOT NULL,
      PRIMARY KEY (run_id, name)
    );

-- @statement
CREATE TABLE workflow_signals (
      signal_id TEXT PRIMARY KEY,
      kept_until TEXT NOT NULL
    );

-- @statement
CREATE TABLE workflow_triggers (
      trigger_id TEXT PRIMARY KEY,
      next_at TEXT NOT NULL
    );

-- @statement
CREATE TABLE workflow_hooks (
      hook_id TEXT PRIMARY KEY,
      token TEXT NOT NULL
    );

-- @statement
CREATE TABLE workflow_store (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

-- @statement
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

-- @statement
CREATE TABLE guard_grants (
      grant_id TEXT PRIMARY KEY,
      bundle_key TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      branch TEXT NOT NULL,
      worktree TEXT NOT NULL,
      pr_or_issue TEXT NOT NULL,
      guard TEXT NOT NULL,
      gate_ids_json TEXT NOT NULL,
      protected_paths_json TEXT NOT NULL,
      protected_diff_sha256 TEXT NOT NULL,
      body_sha256 TEXT NOT NULL,
      summary TEXT NOT NULL,
      reason TEXT NOT NULL,
      approved_via TEXT NOT NULL,
      signature TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT,
      revoked_via TEXT,
      use_count INTEGER NOT NULL DEFAULT 0,
      last_used_at TEXT
    );

-- @statement
CREATE TABLE guard_grant_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      event_type TEXT NOT NULL,
      request_id TEXT,
      grant_id TEXT,
      thread_id TEXT NOT NULL,
      guard TEXT NOT NULL,
      scope TEXT NOT NULL,
      argv_sha256 TEXT NOT NULL,
      command_json TEXT NOT NULL,
      summary TEXT NOT NULL,
      reason TEXT NOT NULL
    );

-- @statement
CREATE TABLE security_modal_events (
      event_key TEXT PRIMARY KEY,
      modal_kind TEXT NOT NULL,
      source_key TEXT NOT NULL,
      bundle_kind TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      field_names_json TEXT NOT NULL DEFAULT '[]',
      repo_or_cwd TEXT NOT NULL DEFAULT '',
      thread_id TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      requested_at TEXT NOT NULL,
      resolved_at TEXT,
      outcome TEXT NOT NULL DEFAULT 'pending'
    );

-- @statement
CREATE TABLE layout_command_approvals (
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      command_hash TEXT NOT NULL,
      approved_at TEXT NOT NULL,
      PRIMARY KEY (project_id, kind)
    );

-- @statement
CREATE TABLE workflow_pool_places (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      pool TEXT NOT NULL,
      size INTEGER NOT NULL,
      run_id TEXT NOT NULL,
      name TEXT NOT NULL,
      state TEXT NOT NULL,
      UNIQUE (run_id, name)
    );

-- @statement
CREATE TABLE workflow_opened_run_receipts (
      workflow TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      PRIMARY KEY (workflow, idempotency_key)
    ) WITHOUT ROWID;

-- @statement
CREATE TABLE pending_settle_scripts (
      thread_id TEXT PRIMARY KEY,
      settled_at TEXT NOT NULL
    );

-- @statement
CREATE TABLE workflow_run_result_previews (
      run_id TEXT PRIMARY KEY NOT NULL REFERENCES workflow_runs(run_id) ON DELETE CASCADE,
      preview_json TEXT NOT NULL
    ) WITHOUT ROWID;

-- @statement
CREATE TABLE home_widgets (
      widget_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      elements_json TEXT NOT NULL,
      thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

-- @statement
CREATE TABLE orchestration_v2_projection_turn_item_ordinal_buckets (
      thread_id TEXT NOT NULL,
      level INTEGER NOT NULL,
      bucket INTEGER NOT NULL,
      item_count INTEGER NOT NULL,
      PRIMARY KEY (thread_id, level, bucket)
    ) WITHOUT ROWID;

-- @statement
CREATE TABLE provider_auto_update_releases (
      installation TEXT PRIMARY KEY,
      version TEXT NOT NULL,
      install_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL
    );

-- @statement
CREATE TABLE launch_notices (
      notice_key TEXT PRIMARY KEY,
      caller_thread_id TEXT NOT NULL,
      environment_id TEXT,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      link TEXT,
      expires_at TEXT NOT NULL
    );

-- @statement
CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    );

-- @statement
CREATE VIRTUAL TABLE orchestration_v2_message_cjk_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'unicode61'
    );

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (1, '1970-01-01 00:00:00', 'OrchestrationEvents');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (10, '1970-01-01 00:00:00', 'ProjectionThreadsRuntimeMode');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (100, '1970-01-01 00:00:00', 'TurnStartReadIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (101, '1970-01-01 00:00:00', 'DelegatedTaskReadIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (102, '1970-01-01 00:00:00', 'ThreadItemCounts');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (103, '1970-01-01 00:00:00', 'IssueTrackerAdditionalScopes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (104, '1970-01-01 00:00:00', 'ProjectionProjectsTrackedFolders');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (105, '1970-01-01 00:00:00', 'TaskFolders');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (106, '1970-01-01 00:00:00', 'WorktreePathKeyIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (107, '1970-01-01 00:00:00', 'DeferredSlashCommandIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (108, '1970-01-01 00:00:00', 'AgentFeedback');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (109, '1970-01-01 00:00:00', 'IssueTrackerAccounts');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (11, '1970-01-01 00:00:00', 'OrchestrationThreadCreatedRuntimeMode');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (110, '1970-01-01 00:00:00', 'Workflows');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (111, '1970-01-01 00:00:00', 'SupersededRunAttemptIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (112, '1970-01-01 00:00:00', 'GuardGrants');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (113, '1970-01-01 00:00:00', 'SecurityModalEvents');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (114, '1970-01-01 00:00:00', 'ScheduledTaskGateScript');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (115, '1970-01-01 00:00:00', 'StripInheritedSubagentIssues');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (116, '1970-01-01 00:00:00', 'StartupRecoveryIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (117, '1970-01-01 00:00:00', 'ProjectionPayloadCompression');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (118, '1970-01-01 00:00:00', 'LayoutCommandApprovals');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (119, '1970-01-01 00:00:00', 'WorkflowSkippedRuns');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (12, '1970-01-01 00:00:00', 'ProjectionThreadsInteractionMode');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (120, '1970-01-01 00:00:00', 'WorkflowRunIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (121, '1970-01-01 00:00:00', 'WorkflowRunTags');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (122, '1970-01-01 00:00:00', 'ForkHistoryMembership');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (123, '1970-01-01 00:00:00', 'WorkflowMailSender');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (124, '1970-01-01 00:00:00', 'WorkflowPools');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (125, '1970-01-01 00:00:00', 'WorkflowRunSubject');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (126, '1970-01-01 00:00:00', 'PeerLinkReachabilityErrors');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (127, '1970-01-01 00:00:00', 'AgentFeedbackErrorCode');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (128, '1970-01-01 00:00:00', 'WorkflowOpenedRunReceipts');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (129, '1970-01-01 00:00:00', 'WorkflowRunTagIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (13, '1970-01-01 00:00:00', 'ProjectionThreadProposedPlans');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (130, '1970-01-01 00:00:00', 'PullRequestThreadIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (131, '1970-01-01 00:00:00', 'WorkflowRunReferenceLookup');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (132, '1970-01-01 00:00:00', 'ScheduledTaskPendingOutcome');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (133, '1970-01-01 00:00:00', 'ScheduledRunPromptIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (134, '1970-01-01 00:00:00', 'RunRestartContinuationIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (135, '1970-01-01 00:00:00', 'PendingSettleScripts');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (136, '1970-01-01 00:00:00', 'CleanMessageSearchIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (137, '1970-01-01 00:00:00', 'WorkflowRunResultPreviews');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (138, '1970-01-01 00:00:00', 'DropCommandReceiptSequenceIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (139, '1970-01-01 00:00:00', 'StripStoredToolOutputImageBytes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (14, '1970-01-01 00:00:00', 'ProjectionThreadProposedPlanImplementation');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (140, '1970-01-01 00:00:00', 'RefreshLinkLabelSearchText');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (141, '1970-01-01 00:00:00', 'DropUnusedNodeAndTurnItemIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (142, '1970-01-01 00:00:00', 'EffectClaimIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (143, '1970-01-01 00:00:00', 'ActiveShellIndexDelegatedFrom');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (144, '1970-01-01 00:00:00', 'TurnItemFoldPlanningIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (145, '1970-01-01 00:00:00', 'LimitRecoveryWakeIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (146, '1970-01-01 00:00:00', 'PendingHandoffIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (147, '1970-01-01 00:00:00', 'ThreadWorktreeLookupIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (148, '1970-01-01 00:00:00', 'IssueThreadIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (149, '1970-01-01 00:00:00', 'ScheduledTaskSendMode');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (15, '1970-01-01 00:00:00', 'ProjectionTurnsSourceProposedPlan');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (150, '1970-01-01 00:00:00', 'SubagentResultTransferIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (151, '1970-01-01 00:00:00', 'EffectOutboxPruneIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (152, '1970-01-01 00:00:00', 'WorkflowStepThreadIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (153, '1970-01-01 00:00:00', 'HomeWidgets');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (154, '1970-01-01 00:00:00', 'HomeWidgetInlineWorkOutput');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (155, '1970-01-01 00:00:00', 'ActiveThreadGroupIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (156, '1970-01-01 00:00:00', 'WebhookTaskDueIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (157, '1970-01-01 00:00:00', 'GuestShareLookupIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (158, '1970-01-01 00:00:00', 'RunUpdatedEventIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (159, '1970-01-01 00:00:00', 'WorkflowRunsByWorkflowIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (16, '1970-01-01 00:00:00', 'CanonicalizeModelSelections');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (160, '1970-01-01 00:00:00', 'WorkflowExpiryIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (161, '1970-01-01 00:00:00', 'WorkflowRunningStepIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (162, '1970-01-01 00:00:00', 'FreshContextRunIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (163, '1970-01-01 00:00:00', 'WorkflowRunsParentWaitIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (164, '1970-01-01 00:00:00', 'LiveRunForkIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (165, '1970-01-01 00:00:00', 'ProjectSettledThreadsIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (166, '1970-01-01 00:00:00', 'TimelineHistoryReadIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (167, '1970-01-01 00:00:00', 'LegacyCommandReceiptsIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (168, '1970-01-01 00:00:00', 'ThreadMessageCjkSearch');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (169, '1970-01-01 00:00:00', 'ProviderThreadNativeIdIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (17, '1970-01-01 00:00:00', 'ProjectionThreadsArchivedAt');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (170, '1970-01-01 00:00:00', 'ProviderTurnUsageIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (171, '1970-01-01 00:00:00', 'PendingMergeBackTransferIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (172, '1970-01-01 00:00:00', 'RemoteDelegatedTaskIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (173, '1970-01-01 00:00:00', 'TurnPlanningIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (174, '1970-01-01 00:00:00', 'LiveWindowReadIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (175, '1970-01-01 00:00:00', 'TaskFolderBaseBranch');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (176, '1970-01-01 00:00:00', 'DeletedThreadWorktreeIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (177, '1970-01-01 00:00:00', 'PullRequestWatchCandidateIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (178, '1970-01-01 00:00:00', 'RemoteResultIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (179, '1970-01-01 00:00:00', 'DeletedThreadIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (18, '1970-01-01 00:00:00', 'ProjectionThreadsArchivedAtIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (180, '1970-01-01 00:00:00', 'RunProviderInstanceIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (181, '1970-01-01 00:00:00', 'WorkflowStepThreadIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (182, '1970-01-01 00:00:00', 'ProviderAutoUpdateReleases');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (183, '1970-01-01 00:00:00', 'ScheduledTaskCreatedFrom');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (184, '1970-01-01 00:00:00', 'ContextHandoffWindowIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (185, '1970-01-01 00:00:00', 'ScopedMessageSearchThreadTriggers');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (186, '1970-01-01 00:00:00', 'RefreshEscapeSearchText');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (187, '1970-01-01 00:00:00', 'WorkflowStepMessage');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (188, '1970-01-01 00:00:00', 'DeletedThreadCleanupClaims');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (189, '1970-01-01 00:00:00', 'LatestAuthoredMessageIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (19, '1970-01-01 00:00:00', 'ProjectionSnapshotLookupIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (190, '1970-01-01 00:00:00', 'FewerEventIndexWrites');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (191, '1970-01-01 00:00:00', 'ResumingMessageIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (192, '1970-01-01 00:00:00', 'RunningNativeSubagentIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (193, '1970-01-01 00:00:00', 'RefreshMultilineInlineCodeSearchText');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (194, '1970-01-01 00:00:00', 'SharedSessionSubagentIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (195, '1970-01-01 00:00:00', 'LaunchNotices');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (196, '1970-01-01 00:00:00', 'SubagentThreadIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (197, '1970-01-01 00:00:00', 'RunInstanceExecutionOrder');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (2, '1970-01-01 00:00:00', 'OrchestrationCommandReceipts');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (20, '1970-01-01 00:00:00', 'AuthAccessManagement');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (21, '1970-01-01 00:00:00', 'AuthSessionClientMetadata');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (22, '1970-01-01 00:00:00', 'AuthSessionLastConnectedAt');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (23, '1970-01-01 00:00:00', 'ProjectionThreadShellSummary');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (24, '1970-01-01 00:00:00', 'BackfillProjectionThreadShellSummary');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (25, '1970-01-01 00:00:00', 'CleanupInvalidProjectionPendingApprovals');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (26, '1970-01-01 00:00:00', 'CanonicalizeModelSelectionOptions');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (27, '1970-01-01 00:00:00', 'ProviderSessionRuntimeInstanceId');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (28, '1970-01-01 00:00:00', 'ProjectionThreadSessionInstanceId');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (29, '1970-01-01 00:00:00', 'ProjectionThreadDetailOrderingIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (3, '1970-01-01 00:00:00', 'CheckpointDiffBlobs');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (30, '1970-01-01 00:00:00', 'ProjectionThreadShellArchiveIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (31, '1970-01-01 00:00:00', 'AuthAuthorizationScopes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (32, '1970-01-01 00:00:00', 'AuthPairingProofKeyThumbprint');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (33, '1970-01-01 00:00:00', 'ProjectionThreadsSettled');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (34, '1970-01-01 00:00:00', 'ProjectionThreadsSnoozed');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (35, '1970-01-01 00:00:00', 'ProjectionThreadTitleRegeneration');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (36, '1970-01-01 00:00:00', 'ProjectionThreadsPinned');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (37, '1970-01-01 00:00:00', 'ProjectionTurnsKeysetIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (38, '1970-01-01 00:00:00', 'ProjectionThreadsPinOrderKey');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (39, '1970-01-01 00:00:00', 'ProjectionProjectsDefaultThreadEnvMode');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (4, '1970-01-01 00:00:00', 'ProviderSessionRuntime');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (40, '1970-01-01 00:00:00', 'ProjectionProjectFaviconPath');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (41, '1970-01-01 00:00:00', 'AuthSessionClientConnection');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (42, '1970-01-01 00:00:00', 'ProjectionThreadLinkedPullRequest');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (43, '1970-01-01 00:00:00', 'ProjectionThreadsUnsettledAt');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (44, '1970-01-01 00:00:00', 'ClearAutomaticProjectModelDefaults');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (45, '1970-01-01 00:00:00', 'ProjectionProjectsAutoPull');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (46, '1970-01-01 00:00:00', 'RepairAutomaticSettlementTimestamps');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (47, '1970-01-01 00:00:00', 'ProjectionProjectIcon');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (48, '1970-01-01 00:00:00', 'ProjectionThreadBranchPullRequest');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (49, '1970-01-01 00:00:00', 'ProjectionThreadsActiveOrderKey');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (5, '1970-01-01 00:00:00', 'Projections');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (50, '1970-01-01 00:00:00', 'ProjectionThreadPullRequests');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (51, '1970-01-01 00:00:00', 'ProjectionThreadMessageContext');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (52, '1970-01-01 00:00:00', 'ProjectionThreadTitleState');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (53, '1970-01-01 00:00:00', 'PullRequestFilesViewed');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (54, '1970-01-01 00:00:00', 'ProjectionThreadsAutoSettleDisabledAt');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (55, '1970-01-01 00:00:00', 'OrchestrationV2');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (56, '1970-01-01 00:00:00', 'RemoveRedundantProjectionIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (57, '1970-01-01 00:00:00', 'ScheduledTaskWebhooks');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (58, '1970-01-01 00:00:00', 'WebhookRelayDeliveries');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (59, '1970-01-01 00:00:00', 'McpAppModelContext');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (6, '1970-01-01 00:00:00', 'ProjectionThreadSessionRuntimeModeColumns');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (60, '1970-01-01 00:00:00', 'ThreadSnapshotWindowIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (61, '1970-01-01 00:00:00', 'PullRequestReviewGuides');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (62, '1970-01-01 00:00:00', 'ThreadFailureLookupIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (63, '1970-01-01 00:00:00', 'DropUnusedV1Projections');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (64, '1970-01-01 00:00:00', 'CanonicalizeThreadPullRequestLinks');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (65, '1970-01-01 00:00:00', 'CodexUsageNativeTurnIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (66, '1970-01-01 00:00:00', 'RepairClientSettlementTimestamps');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (67, '1970-01-01 00:00:00', 'WebhookDedupe');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (68, '1970-01-01 00:00:00', 'ShellStopRequestIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (69, '1970-01-01 00:00:00', 'ThreadMessageSearch');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (7, '1970-01-01 00:00:00', 'ProjectionThreadMessageAttachments');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (70, '1970-01-01 00:00:00', 'PeerLinks');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (71, '1970-01-01 00:00:00', 'PeerLinkFence');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (72, '1970-01-01 00:00:00', 'WaitingLinkRequestIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (73, '1970-01-01 00:00:00', 'ActiveTurnItemIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (74, '1970-01-01 00:00:00', 'ExcludeAttachmentPlaceholdersFromSearch');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (75, '1970-01-01 00:00:00', 'SubagentDeliveryState');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (76, '1970-01-01 00:00:00', 'ProjectionProjectsPinArchive');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (77, '1970-01-01 00:00:00', 'RepairBooleanSettledOverride');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (78, '1970-01-01 00:00:00', 'DropOrchestrationEventCorrelationIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (79, '1970-01-01 00:00:00', 'DelegatedRecoveryIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (8, '1970-01-01 00:00:00', 'ProjectionThreadActivitySequence');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (80, '1970-01-01 00:00:00', 'ScheduledTaskThreadMode');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (81, '1970-01-01 00:00:00', 'ProjectionMessageSearchText');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (82, '1970-01-01 00:00:00', 'TurnItemConversationIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (83, '1970-01-01 00:00:00', 'CommandReadIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (84, '1970-01-01 00:00:00', 'LastExecutedRunIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (85, '1970-01-01 00:00:00', 'TurnItemCounts');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (86, '1970-01-01 00:00:00', 'QueuedTurnInputIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (87, '1970-01-01 00:00:00', 'ProjectionProjectsCustomTitle');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (88, '1970-01-01 00:00:00', 'TurnItemTypeStatusIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (89, '1970-01-01 00:00:00', 'ShellThreadReadIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (9, '1970-01-01 00:00:00', 'ProviderSessionRuntimeMode');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (90, '1970-01-01 00:00:00', 'AuthConnectDevices');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (91, '1970-01-01 00:00:00', 'AuthConnectDeniedRequests');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (92, '1970-01-01 00:00:00', 'QueuedTurnInputIndexJsonValid');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (93, '1970-01-01 00:00:00', 'ProviderTurnAttemptIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (94, '1970-01-01 00:00:00', 'TurnItemMessageOrdinalIndex');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (95, '1970-01-01 00:00:00', 'TurnItemInlineWorkOutput');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (96, '1970-01-01 00:00:00', 'RepairStaleTitleRegeneration');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (97, '1970-01-01 00:00:00', 'IssueTrackerBindings');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (98, '1970-01-01 00:00:00', 'ActiveShellIndexIndexes');

-- @statement
INSERT INTO "effect_sql_migrations" ("migration_id", "created_at", "name") VALUES (99, '1970-01-01 00:00:00', 'BackgroundRecoveryIndexes');

-- @statement
INSERT INTO "orchestration_v2_projection_metadata" ("projection_name", "schema_version", "last_sequence", "updated_at") VALUES ('thread-projections', 1, 0, '1970-01-01T00:00:00.000Z');

-- @statement
CREATE UNIQUE INDEX idx_orch_events_stream_version
    ON orchestration_events(aggregate_kind, stream_id, stream_version);

-- @statement
CREATE INDEX idx_orch_command_receipts_aggregate
    ON orchestration_command_receipts(aggregate_kind, aggregate_id);

-- @statement
CREATE INDEX idx_provider_session_runtime_status
    ON provider_session_runtime(status);

-- @statement
CREATE INDEX idx_provider_session_runtime_provider
    ON provider_session_runtime(provider_name);

-- @statement
CREATE INDEX idx_projection_projects_updated_at
    ON projection_projects(updated_at);

-- @statement
CREATE INDEX idx_projection_thread_sessions_provider_session
    ON projection_thread_sessions(provider_session_id);

-- @statement
CREATE INDEX idx_projection_threads_project_archived_at
    ON projection_threads(project_id, archived_at);

-- @statement
CREATE INDEX idx_projection_projects_workspace_root_deleted_at
    ON projection_projects(workspace_root, deleted_at);

-- @statement
CREATE INDEX idx_projection_threads_project_deleted_created
    ON projection_threads(project_id, deleted_at, created_at);

-- @statement
CREATE INDEX idx_provider_session_runtime_instance
    ON provider_session_runtime(provider_instance_id);

-- @statement
CREATE INDEX idx_projection_thread_sessions_instance
    ON projection_thread_sessions(provider_instance_id);

-- @statement
CREATE INDEX idx_projection_thread_messages_thread_created_id
    ON projection_thread_messages(thread_id, created_at, message_id);

-- @statement
CREATE INDEX idx_projection_threads_shell_active
    ON projection_threads(deleted_at, archived_at, project_id, created_at, thread_id);

-- @statement
CREATE INDEX idx_projection_threads_shell_archived
    ON projection_threads(deleted_at, archived_at, project_id, thread_id);

-- @statement
CREATE INDEX idx_auth_pairing_links_active
    ON auth_pairing_links(revoked_at, consumed_at, expires_at);

-- @statement
CREATE INDEX idx_auth_sessions_active
    ON auth_sessions(revoked_at, expires_at, issued_at);

-- @statement
CREATE INDEX idx_projection_thread_pull_requests_pr
    ON projection_thread_pull_requests(host, repository, number);

-- @statement
CREATE INDEX orchestration_v2_events_command_idx ON orchestration_v2_events(command_id, sequence);

-- @statement
CREATE INDEX orchestration_v2_events_thread_sequence_idx ON orchestration_v2_events(thread_id, sequence);

-- @statement
CREATE INDEX orchestration_v2_events_thread_type_sequence_idx ON orchestration_v2_events(thread_id, event_type, sequence);

-- @statement
CREATE INDEX orchestration_v2_events_run_sequence_idx ON orchestration_v2_events(run_id, sequence);

-- @statement
CREATE INDEX orchestration_v2_events_node_sequence_idx ON orchestration_v2_events(node_id, sequence);

-- @statement
CREATE INDEX orchestration_v2_events_raw_event_idx ON orchestration_v2_events(raw_event_id);

-- @statement
CREATE INDEX orchestration_v2_command_receipts_thread_sequence_idx ON orchestration_v2_command_receipts(thread_id, result_sequence);

-- @statement
CREATE INDEX orchestration_v2_projection_threads_project_updated_idx ON orchestration_v2_projection_threads(project_id, updated_at);

-- @statement
CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal);

-- @statement
CREATE INDEX orchestration_v2_projection_runs_provider_thread_idx ON orchestration_v2_projection_runs(provider_thread_id);

-- @statement
CREATE INDEX orchestration_v2_projection_runs_thread_status_idx ON orchestration_v2_projection_runs(thread_id, status);

-- @statement
CREATE UNIQUE INDEX orchestration_v2_projection_run_attempts_run_ordinal_idx ON orchestration_v2_projection_run_attempts(run_id, attempt_ordinal);

-- @statement
CREATE INDEX orchestration_v2_projection_run_attempts_thread_idx ON orchestration_v2_projection_run_attempts(thread_id, run_id);

-- @statement
CREATE INDEX orchestration_v2_projection_nodes_thread_run_idx ON orchestration_v2_projection_nodes(thread_id, run_id);

-- @statement
CREATE INDEX orchestration_v2_projection_provider_sessions_thread_idx ON orchestration_v2_projection_provider_sessions(thread_id);

-- @statement
CREATE INDEX orchestration_v2_projection_provider_sessions_provider_status_idx ON orchestration_v2_projection_provider_sessions(provider, status);

-- @statement
CREATE INDEX orchestration_v2_projection_provider_threads_thread_idx ON orchestration_v2_projection_provider_threads(thread_id);

-- @statement
CREATE INDEX orchestration_v2_projection_provider_threads_owner_idx ON orchestration_v2_projection_provider_threads(owner_node_id);

-- @statement
CREATE INDEX orchestration_v2_projection_provider_turns_thread_idx ON orchestration_v2_projection_provider_turns(thread_id);

-- @statement
CREATE UNIQUE INDEX orchestration_v2_projection_provider_turns_thread_ordinal_idx ON orchestration_v2_projection_provider_turns(provider_thread_id, ordinal);

-- @statement
CREATE INDEX orchestration_v2_projection_runtime_requests_thread_status_idx ON orchestration_v2_projection_runtime_requests(thread_id, status);

-- @statement
CREATE INDEX orchestration_v2_projection_runtime_requests_provider_turn_idx ON orchestration_v2_projection_runtime_requests(provider_turn_id);

-- @statement
CREATE INDEX orchestration_v2_projection_messages_thread_created_idx ON orchestration_v2_projection_messages(thread_id, created_at, message_id);

-- @statement
CREATE INDEX orchestration_v2_projection_messages_run_idx ON orchestration_v2_projection_messages(run_id);

-- @statement
CREATE INDEX orchestration_v2_projection_messages_node_idx ON orchestration_v2_projection_messages(node_id);

-- @statement
CREATE INDEX orchestration_v2_projection_plans_thread_idx ON orchestration_v2_projection_plans(thread_id);

-- @statement
CREATE INDEX orchestration_v2_projection_plans_run_idx ON orchestration_v2_projection_plans(run_id);

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id);

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_run_ordinal_idx ON orchestration_v2_projection_turn_items(run_id, ordinal);

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_node_ordinal_idx ON orchestration_v2_projection_turn_items(node_id, ordinal);

-- @statement
CREATE INDEX orchestration_v2_projection_checkpoint_scopes_thread_idx ON orchestration_v2_projection_checkpoint_scopes(thread_id);

-- @statement
CREATE INDEX orchestration_v2_projection_checkpoint_scopes_parent_idx ON orchestration_v2_projection_checkpoint_scopes(parent_scope_id);

-- @statement
CREATE UNIQUE INDEX orchestration_v2_projection_checkpoints_scope_ordinal_idx ON orchestration_v2_projection_checkpoints(scope_id, ordinal_within_scope);

-- @statement
CREATE INDEX orchestration_v2_projection_checkpoints_thread_idx ON orchestration_v2_projection_checkpoints(thread_id);

-- @statement
CREATE INDEX orchestration_v2_projection_checkpoints_parent_idx ON orchestration_v2_projection_checkpoints(parent_checkpoint_id);

-- @statement
CREATE INDEX orchestration_v2_projection_context_handoffs_thread_idx ON orchestration_v2_projection_context_handoffs(thread_id);

-- @statement
CREATE INDEX orchestration_v2_projection_context_handoffs_target_run_idx ON orchestration_v2_projection_context_handoffs(target_run_id);

-- @statement
CREATE INDEX orchestration_v2_projection_context_transfers_target_thread_idx ON orchestration_v2_projection_context_transfers(target_thread_id, status);

-- @statement
CREATE INDEX orchestration_v2_projection_context_transfers_target_run_idx ON orchestration_v2_projection_context_transfers(target_run_id);

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_thread_idx ON orchestration_v2_projection_subagents(thread_id, started_at, subagent_id);

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_parent_node_idx ON orchestration_v2_projection_subagents(parent_node_id);

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_child_thread_idx ON orchestration_v2_projection_subagents(child_thread_id);

-- @statement
CREATE INDEX orchestration_v2_events_instance_sequence_idx ON orchestration_v2_events(provider_instance_id, sequence);

-- @statement
CREATE INDEX orchestration_v2_projection_provider_sessions_instance_status_idx ON orchestration_v2_projection_provider_sessions(provider_instance_id, status);

-- @statement
CREATE INDEX orchestration_v2_projection_provider_threads_instance_status_idx ON orchestration_v2_projection_provider_threads(provider_instance_id, status);

-- @statement
CREATE INDEX orchestration_v2_projection_provider_session_bindings_thread_idx
    ON orchestration_v2_projection_provider_session_bindings(thread_id);

-- @statement
CREATE INDEX idx_orchestration_events_application_sequence
    ON orchestration_events(application_event_version, sequence);

-- @statement
CREATE INDEX orchestration_v2_effect_outbox_command_idx
    ON orchestration_v2_effect_outbox(command_id, effect_id);

-- @statement
CREATE INDEX orchestration_v2_effect_outbox_thread_status_idx
    ON orchestration_v2_effect_outbox(thread_id, status, effect_type);

-- @statement
CREATE INDEX idx_scheduled_tasks_due
    ON scheduled_tasks(enabled, next_run_at)
    WHERE enabled = 1 AND next_run_at IS NOT NULL;

-- @statement
CREATE INDEX idx_scheduled_tasks_project
    ON scheduled_tasks(project_id, updated_at);

-- @statement
CREATE INDEX orchestration_v2_legacy_imports_pending_transcript_idx
    ON orchestration_v2_legacy_imports(transcript_imported_at, shell_imported_at, thread_id);

-- @statement
CREATE INDEX idx_orchestration_events_application_high_water
    ON orchestration_events(sequence)
    WHERE aggregate_kind = 'project'
      OR (application_event_version = 2 AND aggregate_kind = 'thread');

-- @statement
CREATE INDEX idx_orchestration_events_agent_stream_sequence
    ON orchestration_events(stream_id, sequence)
    WHERE application_event_version = 2 AND aggregate_kind = 'thread';

-- @statement
CREATE INDEX orchestration_events_v2_created_threads_idx
    ON orchestration_events(stream_id)
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND event_type = 'thread.created';

-- @statement
CREATE INDEX orchestration_v2_projection_runs_recovery_idx
    ON orchestration_v2_projection_runs(status, thread_id)
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting');

-- @statement
CREATE INDEX orchestration_v2_projection_requests_recovery_idx
    ON orchestration_v2_projection_runtime_requests(thread_id)
    WHERE status = 'pending';

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_recovery_idx
    ON orchestration_v2_projection_turn_items(thread_id)
    WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND status IN ('pending', 'running', 'waiting');

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_thread_run_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id);

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_shell_pending_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND status NOT IN ('completed', 'interrupted', 'failed', 'cancelled');

-- @statement
CREATE INDEX orchestration_v2_projection_messages_latest_user_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user';

-- @statement
CREATE INDEX idx_scheduled_task_webhook_deliveries_task
    ON scheduled_task_webhook_deliveries(task_id, received_at);

-- @statement
CREATE INDEX idx_scheduled_task_webhook_relay_deliveries_seen
    ON scheduled_task_webhook_relay_deliveries(seen_at);

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_user_message_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)
    WHERE type = 'user_message';

-- @statement
CREATE INDEX orchestration_v2_projection_nodes_live_idx
    ON orchestration_v2_projection_nodes(thread_id)
    WHERE status IN ('pending', 'starting', 'running', 'waiting');

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_failed_error_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, run_id, node_id, updated_at DESC, ordinal DESC, turn_item_id DESC
    )
    WHERE type = 'error' AND status = 'failed';

-- @statement
CREATE INDEX orchestration_v2_provider_turns_codex_native_id_idx
    ON orchestration_v2_projection_provider_turns (
      json_extract(payload_json, '$.nativeTurnRef.nativeId')
    )
    WHERE json_extract(payload_json, '$.nativeTurnRef.driver') = 'codex';

-- @statement
CREATE INDEX idx_webhook_replay_expiry ON scheduled_task_webhook_replay_keys(expires_at);

-- @statement
CREATE INDEX idx_webhook_replay_delivery ON scheduled_task_webhook_replay_keys(delivery_id);

-- @statement
CREATE INDEX idx_webhook_pending_due ON scheduled_task_webhook_pending(state, due_at);

-- @statement
CREATE UNIQUE INDEX idx_webhook_pending_key
    ON scheduled_task_webhook_pending(task_id, coalesce_key) WHERE state = 'pending';

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_stop_request_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE type = 'run_interrupt_request';

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_waiting_link_idx
    ON orchestration_v2_projection_turn_items(thread_id, updated_at DESC, turn_item_id DESC)
    WHERE type = 'link_request' AND status = 'waiting';

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_active_ordinal_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)
    WHERE status IN ('pending', 'running', 'waiting');

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_active_run_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE status IN ('pending', 'running', 'waiting');

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_settled_idx
    ON orchestration_v2_projection_subagents(thread_id, status, completion_delivery_state, run_id);

-- @statement
CREATE INDEX orchestration_v2_projection_threads_subagent_result_idx
    ON orchestration_v2_projection_threads(
      thread_id, json_extract(payload_json, '$.lineage.parentThreadId')
    )
    WHERE CASE WHEN json_valid(payload_json) THEN
      json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
      AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
      ELSE 0 END;

-- @statement
CREATE INDEX orchestration_v2_projection_runs_delegated_delivery_idx
    ON orchestration_v2_projection_runs(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
      ELSE 0 END;

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_conversation_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal, type, run_id)
    WHERE type NOT IN (
      'command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool'
    );

-- @statement
CREATE INDEX orchestration_v2_projection_nodes_settled_leaf_idx
    ON orchestration_v2_projection_nodes(
      thread_id,
      (kind IN ('tool_call', 'assistant_message', 'reasoning')
        AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
        AND run_id IS NOT NULL)
    );

-- @statement
CREATE INDEX orchestration_v2_projection_context_transfers_source_thread_status_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, status);

-- @statement
CREATE INDEX orchestration_v2_projection_runs_last_executed_idx
    ON orchestration_v2_projection_runs(
      thread_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
    )
    WHERE status <> 'queued'
      AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL);

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_thread_type_idx
    ON orchestration_v2_projection_turn_items(thread_id, type, status);

-- @statement
CREATE INDEX orchestration_v2_projection_threads_worktree_path_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END
    );

-- @statement
CREATE INDEX orchestration_v2_projection_threads_root_thread_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END
    );

-- @statement
CREATE INDEX orchestration_v2_projection_runs_run_status_idx
    ON orchestration_v2_projection_runs(run_id, status);

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_queued_input_idx
    ON orchestration_v2_projection_turn_items(run_id)
    WHERE type = 'user_message'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.inputIntent') = 'queued_turn';

-- @statement
CREATE INDEX orchestration_v2_projection_provider_turns_attempt_idx
    ON orchestration_v2_projection_provider_turns(run_attempt_id);

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_message_ordinal_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, json_extract(payload_json, '$.messageId'), ordinal
    )
    WHERE type IN ('user_message', 'assistant_message') AND json_valid(payload_json);

-- @statement
CREATE INDEX orchestration_v2_projection_provider_threads_pending_tasks_idx
    ON orchestration_v2_projection_provider_threads(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
      ELSE 0 END;

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_usage_limit_idx
    ON orchestration_v2_projection_turn_items(thread_id)
    WHERE type = 'error' AND status = 'failed'
      AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.failure.class') = 'usage_limit'
        ELSE 0 END;

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_routable_idx
    ON orchestration_v2_projection_subagents(thread_id, subagent_id)
    WHERE origin = 'provider_native' AND status = 'completed';

-- @statement
CREATE INDEX orchestration_v2_projection_context_transfers_fork_idx
    ON orchestration_v2_projection_context_transfers(target_thread_id)
    WHERE type = 'fork';

-- @statement
CREATE INDEX orchestration_v2_projection_runs_delegated_task_idx
    ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.delegatedTaskId'))
    WHERE json_valid(payload_json) AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_messages_delegated_task_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE role = 'user' AND json_valid(payload_json) AND (
  json_extract(payload_json, '$.notification.source.kind') = 'monitor'
  OR json_extract(payload_json, '$.delegatedCompletion') IS NOT NULL
);

-- @statement
CREATE INDEX orchestration_v2_projection_runs_hidden_items_idx
    ON orchestration_v2_projection_runs(thread_id, status, run_id)
    WHERE status IN ('rolled_back', 'queued', 'cancelled');

-- @statement
CREATE INDEX idx_task_folders_real_root ON task_folders (real_root);

-- @statement
CREATE INDEX orchestration_v2_projection_threads_worktree_path_key_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json)
        THEN lower(rtrim(replace(trim(json_extract(payload_json, '$.worktreePath')), '\', '/'), '/'))
      END
    );

-- @statement
CREATE INDEX orchestration_v2_projection_messages_deferred_command_idx
    ON orchestration_v2_projection_messages(thread_id, created_at, message_id)
    WHERE role = 'user' AND json_valid(payload_json) AND trim(json_extract(payload_json, '$.text'), ' 	
                 　﻿') GLOB '/*';

-- @statement
CREATE INDEX agent_feedback_run_idx ON agent_feedback(run_id, user_requested);

-- @statement
CREATE UNIQUE INDEX workflow_runs_key ON workflow_runs (workflow, idempotency_key);

-- @statement
CREATE INDEX workflow_runs_unpruned ON workflow_runs (ended_at)
    WHERE ended_at IS NOT NULL AND engine_pruned_at IS NULL;

-- @statement
CREATE INDEX workflow_waits_key ON workflow_waits (workflow, key);

-- @statement
CREATE INDEX workflow_mail_address ON workflow_mail (address);

-- @statement
CREATE INDEX orchestration_v2_projection_run_attempts_superseded_idx
    ON orchestration_v2_projection_run_attempts(thread_id, run_id, root_node_id)
    WHERE status = 'superseded';

-- @statement
CREATE INDEX guard_grants_active_bundle_idx
    ON guard_grants(bundle_key)
    WHERE revoked_at IS NULL;

-- @statement
CREATE INDEX guard_grants_active_repo_branch_idx
    ON guard_grants(repo, branch)
    WHERE revoked_at IS NULL;

-- @statement
CREATE INDEX guard_grant_events_ts_idx
    ON guard_grant_events(ts DESC);

-- @statement
CREATE INDEX security_modal_events_requested_at_idx
    ON security_modal_events(requested_at DESC);

-- @statement
CREATE INDEX security_modal_events_kind_ts_idx
    ON security_modal_events(modal_kind, requested_at DESC);

-- @statement
CREATE INDEX orchestration_v2_projection_provider_sessions_active_idx
    ON orchestration_v2_projection_provider_sessions(provider_session_id, thread_id)
    WHERE status NOT IN ('stopped', 'error');

-- @statement
CREATE INDEX orchestration_v2_projection_provider_sessions_error_ext_idx
    ON orchestration_v2_projection_provider_sessions(provider_session_id)
    WHERE status = 'error'
      AND CASE WHEN json_valid(payload_json)
        THEN json_array_length(payload_json, '$.extensionStatuses') > 0
        ELSE 0 END;

-- @statement
CREATE INDEX orchestration_v2_projection_provider_threads_active_idx
    ON orchestration_v2_projection_provider_threads(thread_id, provider_thread_id, owner_node_id)
    WHERE status = 'active';

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_active_native_idx
    ON orchestration_v2_projection_subagents(thread_id)
    WHERE origin = 'provider_native'
      AND status IN ('pending', 'running', 'waiting');

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_pending_app_owned_idx
    ON orchestration_v2_projection_subagents(child_thread_id, subagent_id)
    WHERE child_thread_id IS NOT NULL
      AND origin = 'app_owned'
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.result') IS NULL
        ELSE 0 END;

-- @statement
CREATE INDEX orchestration_v2_projection_context_transfers_subagent_result_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, target_thread_id)
    WHERE type = 'subagent_result';

-- @statement
CREATE INDEX workflow_runs_skipped
    ON workflow_runs (workflow, started_at)
    WHERE status = 'skipped' AND parent_run_id IS NULL;

-- @statement
CREATE INDEX workflow_runs_status_started ON workflow_runs (status, started_at);

-- @statement
CREATE INDEX workflow_runs_listed ON workflow_runs (started_at)
    WHERE NOT (status = 'skipped' AND parent_run_id IS NULL);

-- @statement
CREATE INDEX workflow_runs_unfinished ON workflow_runs (workflow, version)
    WHERE ended_at IS NULL;

-- @statement
CREATE INDEX workflow_pool_places_pool ON workflow_pool_places (pool, state, seq);

-- @statement
CREATE INDEX workflow_runs_subject ON workflow_runs (subject_key)
    WHERE subject_key IS NOT NULL;

-- @statement
CREATE INDEX workflow_runs_subject_url ON workflow_runs (subject_url)
    WHERE subject_url IS NOT NULL;

-- @statement
CREATE INDEX agent_feedback_problem_idx ON agent_feedback(subject, created_at);

-- @statement
CREATE INDEX workflow_runs_status_tags
    ON workflow_runs (status, started_at, tags_json);

-- @statement
CREATE INDEX orchestration_v2_projection_threads_pull_requests_idx
    ON orchestration_v2_projection_threads(updated_at, thread_id, archived_at)
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL;

-- @statement
CREATE INDEX workflow_run_references_key ON workflow_run_references (key);

-- @statement
CREATE INDEX workflow_run_references_url ON workflow_run_references (url)
    WHERE url IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_runs_scheduled_prompt_idx
    ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.userMessageId'), ordinal)
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.userMessageId') GLOB 'scheduled-task-message:*';

-- @statement
CREATE INDEX orchestration_v2_projection_runs_restart_continuation_idx
    ON orchestration_v2_projection_runs(
      thread_id, json_extract(payload_json, '$.restartContinuationOfRunId'), ordinal
    )
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_effect_outbox_claim_idx
    ON orchestration_v2_effect_outbox(status, available_at, created_at, effect_id);

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_window_ordinal_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, ordinal, turn_item_id, run_id, type, status, node_id, inline_work_output
    )
    WHERE inline_work_output >= 0;

-- @statement
CREATE INDEX orchestration_v2_projection_turn_items_fold_run_idx
    ON orchestration_v2_projection_turn_items(
      run_id, ordinal, turn_item_id, thread_id, type, status, node_id, parent_item_id,
      inline_work_output
    )
    WHERE inline_work_output >= 0;

-- @statement
CREATE INDEX orchestration_v2_projection_nodes_root_idx
    ON orchestration_v2_projection_nodes(node_id, root_node_id)
    WHERE root_node_id IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_threads_limit_recovery_wake_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.resetAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.autoResume') END = 1;

-- @statement
CREATE INDEX orchestration_v2_projection_threads_pending_handoff_idx
    ON orchestration_v2_projection_threads(updated_at, thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.handoff.state') END)
        IN ('pending', 'departing');

-- @statement
CREATE INDEX orchestration_v2_projection_threads_worktree_lookup_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END,
      project_id,
      thread_id,
      archived_at
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_threads_issues_idx
    ON orchestration_v2_projection_threads(updated_at DESC, thread_id ASC)
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.issues[0]') END) IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_effect_outbox_prune_settled_idx
    ON orchestration_v2_effect_outbox(status, completed_at)
    WHERE status IN ('succeeded', 'cancelled');

-- @statement
CREATE INDEX workflow_steps_thread
    ON workflow_steps (run_id, started_at)
    WHERE thread_id IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_threads_active_group_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END,
      updated_at, thread_id
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.group.id') END IS NOT NULL;

-- @statement
CREATE INDEX idx_webhook_pending_task_due
    ON scheduled_task_webhook_pending(task_id, due_at);

-- @statement
CREATE INDEX orchestration_v2_projection_threads_guest_share_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END
    )
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END IS NOT NULL;

-- @statement
CREATE INDEX orchestration_events_v2_run_updated_idx
    ON orchestration_events(stream_id, sequence)
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND event_type = 'run.updated';

-- @statement
CREATE INDEX workflow_runs_workflow_started
    ON workflow_runs (workflow, started_at);

-- @statement
CREATE INDEX workflow_mail_expires_at
    ON workflow_mail (expires_at);

-- @statement
CREATE INDEX workflow_signals_kept_until
    ON workflow_signals (kept_until);

-- @statement
CREATE INDEX workflow_steps_running
    ON workflow_steps (run_id, started_at)
    WHERE status = 'running';

-- @statement
CREATE INDEX orchestration_v2_projection_runs_fresh_context_idx
    ON orchestration_v2_projection_runs(thread_id, ordinal)
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.freshContext') = 1;

-- @statement
CREATE INDEX workflow_runs_parent_wait
    ON workflow_runs (parent_run_id, parent_wait);

-- @statement
CREATE INDEX orchestration_v2_projection_threads_live_run_fork_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.threadId') END
    )
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run';

-- @statement
CREATE INDEX orchestration_v2_projection_run_attempts_root_latest_idx
    ON orchestration_v2_projection_run_attempts(
      run_id, root_node_id, attempt_ordinal DESC, attempt_id, status
    );

-- @statement
CREATE INDEX orchestration_command_receipts_legacy_thread_idx
    ON orchestration_command_receipts(command_type)
    WHERE command_type = 'legacy'
      AND aggregate_kind = 'thread';

-- @statement
CREATE INDEX orchestration_v2_projection_provider_threads_native_id_idx
    ON orchestration_v2_projection_provider_threads(
      driver,
      provider_instance_id,
      CASE
        WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
      END,
      thread_id
    )
    WHERE (
      CASE
        WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
      END
    ) IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_provider_turns_usage_idx
    ON orchestration_v2_projection_provider_turns(
      provider_thread_id,
      (CASE
        WHEN lower(json_extract(payload_json, '$.tokenUsage.updatedAt')) = 'now' THEN NULL
        ELSE julianday(json_extract(payload_json, '$.tokenUsage.updatedAt'))
      END) DESC,
      ordinal
    )
    WHERE json_extract(payload_json, '$.tokenUsage') IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_context_transfers_pending_merge_back_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, target_thread_id)
    WHERE type = 'merge_back' AND status = 'pending';

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_remote_idx
    ON orchestration_v2_projection_subagents((
  json_type(payload_json, '$.result') = 'null'
  OR (
    json_extract(payload_json, '$.status') IN ('cancelled', 'interrupted')
    AND json_type(payload_json, '$.remoteChild.stoppedThere') IS NOT 'true'
  )
  OR json_type(payload_json, '$.remoteChild.stoppedThere') = 'false'
), thread_id)
    WHERE origin = 'app_owned' AND child_thread_id IS NULL
  AND json_valid(payload_json) AND json_type(payload_json, '$.remoteChild') = 'object';

-- @statement
CREATE INDEX orchestration_v2_projection_runs_model_anchor_idx
    ON orchestration_v2_projection_runs(thread_id, (completed_at IS NULL), completed_at, ordinal)
    WHERE status = 'completed' AND model_anchor = 1;

-- @statement
CREATE INDEX orchestration_v2_projection_runs_started_idx
    ON orchestration_v2_projection_runs(thread_id, json_extract(payload_json, '$.startedAt'), ordinal)
    WHERE status = 'completed' AND json_valid(payload_json);

-- @statement
CREATE INDEX orchestration_v2_projection_runs_turn_start_idx
    ON orchestration_v2_projection_runs(thread_id, ordinal)
    WHERE status <> 'completed' OR (json_valid(payload_json) AND (
      json_extract(payload_json, '$.freshContext') = 1
      OR json_extract(payload_json, '$.restartCancelledBackgroundWork') IS NOT NULL
      OR json_extract(payload_json, '$.delegatedCompletion.disposition') = 'stopped'
      OR json_extract(payload_json, '$.delegatedCompletion.reopenedAfterStop') = 1
    ));

-- @statement
CREATE INDEX orchestration_v2_projection_run_attempts_live_idx
    ON orchestration_v2_projection_run_attempts(thread_id, root_node_id)
    WHERE status IN ('pending','starting','running','waiting');

-- @statement
CREATE INDEX orchestration_v2_projection_provider_turns_live_idx
    ON orchestration_v2_projection_provider_turns(thread_id, node_id)
    WHERE status IN ('starting','running','waiting');

-- @statement
CREATE INDEX orchestration_v2_projection_provider_turns_node_idx
    ON orchestration_v2_projection_provider_turns(node_id);

-- @statement
CREATE INDEX orchestration_v2_projection_checkpoints_live_idx
    ON orchestration_v2_projection_checkpoints(thread_id)
    WHERE status IN ('pending','capturing');

-- @statement
CREATE INDEX orchestration_v2_projection_checkpoints_baseline_idx
    ON orchestration_v2_projection_checkpoints(thread_id)
    WHERE run_id IS NULL AND ordinal_within_scope = 0 AND status = 'ready';

-- @statement
CREATE INDEX orchestration_v2_projection_checkpoints_latest_ready_idx
    ON orchestration_v2_projection_checkpoints(thread_id, app_run_ordinal)
    WHERE status = 'ready' AND app_run_ordinal IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_checkpoints_run_idx
    ON orchestration_v2_projection_checkpoints(run_id);

-- @statement
CREATE INDEX orchestration_v2_projection_checkpoints_node_idx
    ON orchestration_v2_projection_checkpoints(node_id);

-- @statement
CREATE INDEX orchestration_v2_projection_threads_deleted_worktree_idx
    ON orchestration_v2_projection_threads(project_id)
    WHERE deleted_at IS NOT NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_threads_pull_request_watch_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NULL AND archived_at IS NULL
  AND (instr(payload_json, '"watch"') > 0 OR instr(payload_json, char(92) || 'u00') > 0);

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_remote_result_idx
    ON orchestration_v2_projection_subagents(
      thread_id,
      json_extract(payload_json, '$.remoteResultRunId'),
      json_extract(payload_json, '$.completionDelivery.sharedRemoteResult')
    )
    WHERE json_valid(payload_json) AND json_extract(payload_json, '$.remoteResultRunId') IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_threads_deleted_idx
    ON orchestration_v2_projection_threads(thread_id)
    WHERE deleted_at IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END,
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

-- @statement
CREATE INDEX orchestration_v2_projection_threads_project_settled_idx
    ON orchestration_v2_projection_threads(
      project_id,
      deleted_at,
      archived_at,
      thread_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.workflowStep') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END
    );

-- @statement
CREATE INDEX orchestration_v2_projection_context_handoffs_window_idx
    ON orchestration_v2_projection_context_handoffs(
      thread_id,
      status,
      context_handoff_id,
      CASE WHEN json_valid(payload_json) THEN json_replace(
        json_remove(payload_json, '$.history', '$.delivery.omittedItemIds', '$.delivery.runId'),
        '$.summaryText', '', '$.delivery.itemIds', json('[]')
      ) END
    );

-- @statement
CREATE INDEX orchestration_v2_effect_outbox_claim_live_idx
    ON orchestration_v2_effect_outbox(status, available_at, created_at, effect_id)
    WHERE status = 'pending' AND deleted_thread_cleanup = 0;

-- @statement
CREATE INDEX orchestration_v2_projection_messages_latest_authored_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.createdBy') = 'user'
      AND json_extract(payload_json, '$.scheduledTaskId') IS NULL;

-- @statement
CREATE INDEX idx_orch_events_command_id
    ON orchestration_events(command_id)
    WHERE command_id IS NOT NULL;

-- @statement
CREATE INDEX orchestration_v2_projection_messages_resuming_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user' AND CASE WHEN json_valid(payload_json) THEN
    json_extract(payload_json, '$.createdBy') = 'user'
    OR (json_extract(payload_json, '$.createdBy') = 'agent'
      AND json_extract(payload_json, '$.creationSource') = 'mcp')
  END;

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_running_native_idx
    ON orchestration_v2_projection_subagents(thread_id)
    WHERE origin = 'provider_native' AND status = 'running';

-- @statement
CREATE INDEX orchestration_v2_projection_provider_threads_session_idx
    ON orchestration_v2_projection_provider_threads(provider_session_id, provider_thread_id);

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_provider_thread_idx
    ON orchestration_v2_projection_subagents(provider_thread_id, thread_id);

-- @statement
CREATE INDEX orchestration_v2_projection_subagents_id_thread_idx
    ON orchestration_v2_projection_subagents(subagent_id, thread_id);

-- @statement
CREATE INDEX orchestration_v2_projection_runs_thread_instance_idx
    ON orchestration_v2_projection_runs(
      thread_id, provider_instance_id, (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
    );

-- @statement
CREATE TRIGGER orchestration_v2_turn_item_counts_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    BEGIN
      INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
      VALUES (new.thread_id, COALESCE(new.run_id, ''), 1)
      ON CONFLICT (thread_id, run_key) DO UPDATE SET item_count = item_count + 1;
    END;

-- @statement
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

-- @statement
CREATE TRIGGER orchestration_v2_turn_item_counts_delete
    AFTER DELETE ON orchestration_v2_projection_turn_items
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_counts SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '');
      DELETE FROM orchestration_v2_projection_turn_item_counts
      WHERE thread_id = old.thread_id AND run_key = COALESCE(old.run_id, '') AND item_count <= 0;
    END;

-- @statement
CREATE TRIGGER orchestration_v2_thread_item_counts_count_insert
    AFTER INSERT ON orchestration_v2_projection_turn_item_counts
    WHEN new.run_key = ''
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE run_id = new.run_key)
    BEGIN
      INSERT INTO orchestration_v2_projection_thread_item_counts (thread_id, item_count)
      VALUES (new.thread_id, new.item_count)
      ON CONFLICT (thread_id) DO UPDATE SET item_count = item_count + excluded.item_count;
    END;

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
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

-- @statement
CREATE TRIGGER orchestration_v2_turn_item_ordinal_buckets_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    BEGIN
      INSERT INTO orchestration_v2_projection_turn_item_ordinal_buckets (
        thread_id, level, bucket, item_count
      )
      VALUES
        (new.thread_id, 1, new.ordinal >> 26, 1),
        (new.thread_id, 2, new.ordinal >> 10, 1)
      ON CONFLICT (thread_id, level, bucket) DO UPDATE SET item_count = item_count + 1;
    END;

-- @statement
CREATE TRIGGER orchestration_v2_turn_item_ordinal_buckets_update
    AFTER UPDATE OF thread_id, ordinal ON orchestration_v2_projection_turn_items
    WHEN old.thread_id IS NOT new.thread_id OR old.ordinal IS NOT new.ordinal
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26 AND item_count <= 0;
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10 AND item_count <= 0;
      INSERT INTO orchestration_v2_projection_turn_item_ordinal_buckets (
        thread_id, level, bucket, item_count
      )
      VALUES
        (new.thread_id, 1, new.ordinal >> 26, 1),
        (new.thread_id, 2, new.ordinal >> 10, 1)
      ON CONFLICT (thread_id, level, bucket) DO UPDATE SET item_count = item_count + 1;
    END;

-- @statement
CREATE TRIGGER orchestration_v2_turn_item_ordinal_buckets_delete
    AFTER DELETE ON orchestration_v2_projection_turn_items
    BEGIN
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 1 AND bucket = old.ordinal >> 26 AND item_count <= 0;
      UPDATE orchestration_v2_projection_turn_item_ordinal_buckets
      SET item_count = item_count - 1
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10;
      DELETE FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = old.thread_id AND level = 2 AND bucket = old.ordinal >> 10 AND item_count <= 0;
    END;

-- @statement
CREATE TRIGGER orchestration_v2_run_anchor_insert
      AFTER INSERT ON orchestration_v2_projection_runs WHEN NEW.status = 'completed'
      BEGIN
        UPDATE orchestration_v2_projection_runs SET model_anchor = CASE WHEN json_valid(payload_json) THEN
    json_extract(payload_json, '$.contextHandoffId') IS NOT NULL OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
      WHERE item.thread_id = orchestration_v2_projection_runs.thread_id
        AND item.type IN ('user_message', 'assistant_message') AND json_valid(item.payload_json)
        AND json_extract(item.payload_json, '$.messageId') = json_extract(orchestration_v2_projection_runs.payload_json, '$.userMessageId')
        AND item.type = 'user_message'
        AND NOT (json_extract(item.payload_json, '$.inputIntent') IS 'queued_turn' AND item.status = 'pending')
        AND json_extract(item.payload_json, '$.messageId') NOT GLOB 'async-answer:*'
        AND (lower(trim(json_extract(item.payload_json, '$.text'), ' 	
                 　﻿')) <> '/compact'
          OR json_array_length(item.payload_json, '$.attachments') > 0)
    ) ELSE 0 END WHERE run_id = NEW.run_id;
      END;

-- @statement
CREATE TRIGGER orchestration_v2_run_anchor_update
      AFTER UPDATE OF status, payload_json ON orchestration_v2_projection_runs WHEN NEW.status = 'completed'
      BEGIN
        UPDATE orchestration_v2_projection_runs SET model_anchor = CASE WHEN json_valid(payload_json) THEN
    json_extract(payload_json, '$.contextHandoffId') IS NOT NULL OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
      WHERE item.thread_id = orchestration_v2_projection_runs.thread_id
        AND item.type IN ('user_message', 'assistant_message') AND json_valid(item.payload_json)
        AND json_extract(item.payload_json, '$.messageId') = json_extract(orchestration_v2_projection_runs.payload_json, '$.userMessageId')
        AND item.type = 'user_message'
        AND NOT (json_extract(item.payload_json, '$.inputIntent') IS 'queued_turn' AND item.status = 'pending')
        AND json_extract(item.payload_json, '$.messageId') NOT GLOB 'async-answer:*'
        AND (lower(trim(json_extract(item.payload_json, '$.text'), ' 	
                 　﻿')) <> '/compact'
          OR json_array_length(item.payload_json, '$.attachments') > 0)
    ) ELSE 0 END WHERE run_id = NEW.run_id;
      END;

-- @statement
CREATE TRIGGER orchestration_v2_prompt_anchor_insert
      AFTER INSERT ON orchestration_v2_projection_turn_items
      WHEN NEW.type = 'user_message'
      BEGIN
        UPDATE orchestration_v2_projection_runs SET model_anchor = CASE WHEN json_valid(payload_json) THEN
    json_extract(payload_json, '$.contextHandoffId') IS NOT NULL OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
      WHERE item.thread_id = orchestration_v2_projection_runs.thread_id
        AND item.type IN ('user_message', 'assistant_message') AND json_valid(item.payload_json)
        AND json_extract(item.payload_json, '$.messageId') = json_extract(orchestration_v2_projection_runs.payload_json, '$.userMessageId')
        AND item.type = 'user_message'
        AND NOT (json_extract(item.payload_json, '$.inputIntent') IS 'queued_turn' AND item.status = 'pending')
        AND json_extract(item.payload_json, '$.messageId') NOT GLOB 'async-answer:*'
        AND (lower(trim(json_extract(item.payload_json, '$.text'), ' 	
                 　﻿')) <> '/compact'
          OR json_array_length(item.payload_json, '$.attachments') > 0)
    ) ELSE 0 END
        WHERE run_id IN (NEW.run_id) AND status = 'completed';
      END;

-- @statement
CREATE TRIGGER orchestration_v2_prompt_anchor_update
      AFTER UPDATE ON orchestration_v2_projection_turn_items
      WHEN OLD.type = 'user_message' OR NEW.type = 'user_message'
      BEGIN
        UPDATE orchestration_v2_projection_runs SET model_anchor = CASE WHEN json_valid(payload_json) THEN
    json_extract(payload_json, '$.contextHandoffId') IS NOT NULL OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
      WHERE item.thread_id = orchestration_v2_projection_runs.thread_id
        AND item.type IN ('user_message', 'assistant_message') AND json_valid(item.payload_json)
        AND json_extract(item.payload_json, '$.messageId') = json_extract(orchestration_v2_projection_runs.payload_json, '$.userMessageId')
        AND item.type = 'user_message'
        AND NOT (json_extract(item.payload_json, '$.inputIntent') IS 'queued_turn' AND item.status = 'pending')
        AND json_extract(item.payload_json, '$.messageId') NOT GLOB 'async-answer:*'
        AND (lower(trim(json_extract(item.payload_json, '$.text'), ' 	
                 　﻿')) <> '/compact'
          OR json_array_length(item.payload_json, '$.attachments') > 0)
    ) ELSE 0 END
        WHERE run_id IN (OLD.run_id, NEW.run_id) AND status = 'completed';
      END;

-- @statement
CREATE TRIGGER orchestration_v2_prompt_anchor_delete
      AFTER DELETE ON orchestration_v2_projection_turn_items
      WHEN OLD.type = 'user_message'
      BEGIN
        UPDATE orchestration_v2_projection_runs SET model_anchor = CASE WHEN json_valid(payload_json) THEN
    json_extract(payload_json, '$.contextHandoffId') IS NOT NULL OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
      WHERE item.thread_id = orchestration_v2_projection_runs.thread_id
        AND item.type IN ('user_message', 'assistant_message') AND json_valid(item.payload_json)
        AND json_extract(item.payload_json, '$.messageId') = json_extract(orchestration_v2_projection_runs.payload_json, '$.userMessageId')
        AND item.type = 'user_message'
        AND NOT (json_extract(item.payload_json, '$.inputIntent') IS 'queued_turn' AND item.status = 'pending')
        AND json_extract(item.payload_json, '$.messageId') NOT GLOB 'async-answer:*'
        AND (lower(trim(json_extract(item.payload_json, '$.text'), ' 	
                 　﻿')) <> '/compact'
          OR json_array_length(item.payload_json, '$.attachments') > 0)
    ) ELSE 0 END
        WHERE run_id IN (OLD.run_id) AND status = 'completed';
      END;

-- @statement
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

-- @statement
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

-- @statement
CREATE TRIGGER orchestration_v2_message_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.streaming = 0
      BEGIN
        DELETE FROM orchestration_v2_message_search WHERE rowid = old.rowid;
      END;

-- @statement
CREATE TRIGGER orchestration_v2_message_search_thread_exclude
      AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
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

-- @statement
CREATE TRIGGER orchestration_v2_message_search_thread_include
      AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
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

-- @statement
CREATE TRIGGER orchestration_v2_message_cjk_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN new.cjk_bigrams IS NOT NULL AND 
  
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
        INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
        VALUES (new.rowid, new.cjk_bigrams);
      END;

-- @statement
CREATE TRIGGER orchestration_v2_message_cjk_search_update
      AFTER UPDATE ON orchestration_v2_projection_messages
      WHEN (old.cjk_bigrams IS NOT NULL OR new.cjk_bigrams IS NOT NULL)
        AND (
          old.cjk_bigrams IS NOT new.cjk_bigrams
          OR old.streaming IS NOT new.streaming
          OR old.role IS NOT new.role
          OR NOT (json_valid(old.payload_json) AND json_valid(new.payload_json))
          OR json_extract(old.payload_json, '$.createdBy')
            IS NOT json_extract(new.payload_json, '$.createdBy')
        )
      BEGIN
        DELETE FROM orchestration_v2_message_cjk_search
        WHERE rowid = old.rowid AND old.cjk_bigrams IS NOT NULL;
        INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
        SELECT new.rowid, new.cjk_bigrams
        WHERE new.cjk_bigrams IS NOT NULL AND 
  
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

;
      END;

-- @statement
CREATE TRIGGER orchestration_v2_message_cjk_search_delete
      AFTER DELETE ON orchestration_v2_projection_messages
      WHEN old.cjk_bigrams IS NOT NULL
      BEGIN
        DELETE FROM orchestration_v2_message_cjk_search WHERE rowid = old.rowid;
      END;

-- @statement
CREATE TRIGGER orchestration_v2_message_cjk_search_thread_exclude
      AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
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
        DELETE FROM orchestration_v2_message_cjk_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.cjk_bigrams IS NOT NULL
        );
      END;

-- @statement
CREATE TRIGGER orchestration_v2_message_cjk_search_thread_include
      AFTER UPDATE OF deleted_at, archived_at, payload_json ON orchestration_v2_projection_threads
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
        DELETE FROM orchestration_v2_message_cjk_search
        WHERE rowid IN (
          SELECT messages.rowid
          FROM orchestration_v2_projection_messages AS messages
          WHERE messages.thread_id = new.thread_id
            AND messages.cjk_bigrams IS NOT NULL
        );
        INSERT INTO orchestration_v2_message_cjk_search (rowid, text)
        SELECT messages.rowid, messages.cjk_bigrams
        FROM orchestration_v2_projection_messages AS messages
        WHERE messages.thread_id = new.thread_id
          AND messages.cjk_bigrams IS NOT NULL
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

;
      END;

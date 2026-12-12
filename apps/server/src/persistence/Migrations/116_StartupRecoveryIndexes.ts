import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Startup recovery scans these small-cardinality live sets; without partial indexes
  // SQLite walks every historical session, provider thread, subagent, and transfer row.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_sessions_active_idx
    ON orchestration_v2_projection_provider_sessions(provider_session_id, thread_id)
    WHERE status NOT IN ('stopped', 'error')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_sessions_error_ext_idx
    ON orchestration_v2_projection_provider_sessions(provider_session_id)
    WHERE status = 'error'
      AND CASE WHEN json_valid(payload_json)
        THEN json_array_length(payload_json, '$.extensionStatuses') > 0
        ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_active_idx
    ON orchestration_v2_projection_provider_threads(thread_id, provider_thread_id, owner_node_id)
    WHERE status = 'active'
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_active_native_idx
    ON orchestration_v2_projection_subagents(thread_id)
    WHERE origin = 'provider_native'
      AND status IN ('pending', 'running', 'waiting')
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_subagents_pending_app_owned_idx
    ON orchestration_v2_projection_subagents(child_thread_id, subagent_id)
    WHERE child_thread_id IS NOT NULL
      AND origin = 'app_owned'
      AND CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.result') IS NULL
        ELSE 0 END
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_transfers_subagent_result_idx
    ON orchestration_v2_projection_context_transfers(source_thread_id, target_thread_id)
    WHERE type = 'subagent_result'
  `;
});

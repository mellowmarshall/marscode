import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS security_modal_events (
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
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS security_modal_events_requested_at_idx
    ON security_modal_events(requested_at DESC)
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS security_modal_events_kind_ts_idx
    ON security_modal_events(modal_kind, requested_at DESC)
  `;
});

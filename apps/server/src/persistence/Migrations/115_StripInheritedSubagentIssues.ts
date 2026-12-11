import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const PAGE_SIZE = 500;
const UnknownJsonArray = Schema.fromJsonString(Schema.Array(Schema.Unknown));
const decodeIssues = Schema.decodeUnknownOption(UnknownJsonArray);
const encodeIssues = Schema.encodeSync(UnknownJsonArray);

function filterOwnSubagentIssues(
  issuesJson: string,
  createdAt: string,
): { readonly changed: boolean; readonly nextIssuesJson: string | null } {
  const createdMs = Date.parse(createdAt);
  if (Number.isNaN(createdMs)) {
    return { changed: false, nextIssuesJson: null };
  }
  const decoded = decodeIssues(issuesJson);
  if (decoded._tag === "None" || decoded.value.length === 0) {
    return { changed: false, nextIssuesJson: null };
  }
  const kept = decoded.value.filter((entry) => {
    if (typeof entry !== "object" || entry === null) return false;
    const linkedAt = (entry as { readonly linkedAt?: unknown }).linkedAt;
    if (typeof linkedAt !== "string") return false;
    const linkedMs = Date.parse(linkedAt);
    return !Number.isNaN(linkedMs) && linkedMs >= createdMs;
  });
  return {
    changed: kept.length !== decoded.value.length,
    nextIssuesJson: kept.length === 0 ? null : encodeIssues(kept),
  };
}

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const subagentCreatedAt = new Map<string, string>();

  let afterThreadId = "";
  while (true) {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly created_at: string;
      readonly issues_json: string;
    }>`
      SELECT thread_id, created_at, json_extract(payload_json, '$.issues') AS issues_json
      FROM orchestration_v2_projection_threads
      WHERE thread_id > ${afterThreadId}
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.issues') = 'array'
        AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      ORDER BY thread_id
      LIMIT ${PAGE_SIZE}
    `;
    for (const row of rows) {
      subagentCreatedAt.set(row.thread_id, row.created_at);
      const filtered = filterOwnSubagentIssues(row.issues_json, row.created_at);
      if (!filtered.changed) continue;
      if (filtered.nextIssuesJson === null) {
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_remove(payload_json, '$.issues')
          WHERE thread_id = ${row.thread_id}
        `;
      } else {
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.issues', json(${filtered.nextIssuesJson}))
          WHERE thread_id = ${row.thread_id}
        `;
      }
    }
    if (rows.length < PAGE_SIZE) break;
    afterThreadId = rows.at(-1)!.thread_id;
  }

  let afterCreatedStreamId = "";
  while (true) {
    const rows = yield* sql<{
      readonly stream_id: string;
      readonly created_at: string | null;
    }>`
      SELECT stream_id, json_extract(payload_json, '$.createdAt') AS created_at
      FROM orchestration_events
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND event_type = 'thread.created'
        AND stream_id > ${afterCreatedStreamId}
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.issues') = 'array'
        AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      ORDER BY stream_id
      LIMIT ${PAGE_SIZE}
    `;
    for (const row of rows) {
      if (!subagentCreatedAt.has(row.stream_id) && typeof row.created_at === "string") {
        subagentCreatedAt.set(row.stream_id, row.created_at);
      }
    }
    if (rows.length < PAGE_SIZE) break;
    afterCreatedStreamId = rows.at(-1)!.stream_id;
  }

  for (const [threadId, createdAt] of subagentCreatedAt) {
    const events = yield* sql<{
      readonly sequence: number;
      readonly event_type: string;
      readonly issues_json: string;
    }>`
      SELECT sequence, event_type, json_extract(payload_json, '$.issues') AS issues_json
      FROM orchestration_events
      WHERE application_event_version = 2
        AND aggregate_kind = 'thread'
        AND stream_id = ${threadId}
        AND event_type LIKE 'thread.%'
        AND json_valid(payload_json)
        AND json_type(payload_json, '$.issues') = 'array'
      ORDER BY sequence
    `;
    for (const event of events) {
      if (event.event_type === "thread.created") {
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_remove(payload_json, '$.issues')
          WHERE sequence = ${event.sequence}
        `;
        continue;
      }
      const filtered = filterOwnSubagentIssues(event.issues_json, createdAt);
      if (!filtered.changed) continue;
      if (filtered.nextIssuesJson === null) {
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_remove(payload_json, '$.issues')
          WHERE sequence = ${event.sequence}
        `;
      } else {
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_set(payload_json, '$.issues', json(${filtered.nextIssuesJson}))
          WHERE sequence = ${event.sequence}
        `;
      }
    }
  }
});

import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Adds nullable zstd-compressed payload columns to the two largest projection tables
 * (`orchestration_v2_projection_turn_items` and `orchestration_v2_projection_nodes`).
 * Metadata-only DDL avoids startup migration scans; historical rows compact in background
 * maintenance and offline `t3 doctor` passes without deleting old records.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    ALTER TABLE orchestration_v2_projection_turn_items
    ADD COLUMN payload_zstd BLOB
  `;

  yield* sql`
    ALTER TABLE orchestration_v2_projection_nodes
    ADD COLUMN payload_zstd BLOB
  `;
});

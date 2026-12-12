import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  COMPRESSIBLE_TURN_ITEM_TYPES,
  type EncodedStoredPayload,
  MIN_COMPRESSED_PAYLOAD_BYTES,
  SETTLED_PROJECTION_STATUSES,
  encodeNodeStoragePayload,
  encodeTurnItemStoragePayload,
} from "./ProjectionPayloadCodec.ts";
import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "./ProjectionStore.ts";

const TURN_ITEMS_CURSOR_NAME = "payload-compaction-turn-items-rowid";
const NODES_CURSOR_NAME = "payload-compaction-nodes-rowid";
const ROWID_SCAN_WINDOW = 2_000;
const BATCH_LIMIT = 25;
const COMPRESSION_SLICE_BYTES = 2 * 1024 * 1024;
const CURSOR_CHECKPOINT_BATCHES = 10;

export interface CompactPayloadsResult {
  readonly compactedTurnItemCount: number;
  readonly compactedNodeCount: number;
  readonly savedBytes: number;
  readonly reclaimableBytes: number;
}

type TableInfoRow = {
  readonly name: string;
};

type MetadataRow = {
  readonly projection_name: string;
  readonly last_sequence: number;
};

type TurnItemCandidateRow = {
  readonly row_id: number;
  readonly turn_item_id: string;
  readonly type: string;
  readonly status: string;
  readonly payload_json: string;
};

type NodeCandidateRow = {
  readonly row_id: number;
  readonly node_id: string;
  readonly status: string;
  readonly payload_json: string;
};

const hasColumn = (sql: SqlClient.SqlClient, table: string, column: string) =>
  sql<TableInfoRow>`PRAGMA table_info(${sql.literal(table)})`.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.some((row) => row.name === column)),
  );

const writeCursor = (sql: SqlClient.SqlClient, name: string, rowId: number, at: DateTime.Utc) =>
  sql`
    INSERT INTO orchestration_v2_projection_metadata (
      projection_name, schema_version, last_sequence, updated_at
    )
    VALUES (
      ${name},
      ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
      ${rowId},
      ${DateTime.formatIso(at)}
    )
    ON CONFLICT(projection_name) DO UPDATE SET
      last_sequence = excluded.last_sequence,
      updated_at = excluded.updated_at
  `;

const readReclaimableBytes = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const freelistRows = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
  const pageSizeRows = yield* sql<{ readonly page_size: number }>`PRAGMA page_size`;
  return (freelistRows[0]?.freelist_count ?? 0) * (pageSizeRows[0]?.page_size ?? 0);
});

export const compactProjectionPayloads = Effect.fn("ProjectionPayloadCompaction.compact")(
  function* (betweenPages: Effect.Effect<void> = Effect.void) {
    const sql = yield* SqlClient.SqlClient;
    const [hasTurnItemColumn, hasNodeColumn] = yield* Effect.all([
      hasColumn(sql, "orchestration_v2_projection_turn_items", "payload_zstd"),
      hasColumn(sql, "orchestration_v2_projection_nodes", "payload_zstd"),
    ]);
    if (!hasTurnItemColumn || !hasNodeColumn) {
      return {
        compactedTurnItemCount: 0,
        compactedNodeCount: 0,
        savedBytes: 0,
        reclaimableBytes: yield* readReclaimableBytes(sql),
      } satisfies CompactPayloadsResult;
    }

    const [metadataRows, boundsRows] = yield* Effect.all([
      sql<MetadataRow>`
        SELECT projection_name, last_sequence
        FROM orchestration_v2_projection_metadata
        WHERE projection_name IN (${TURN_ITEMS_CURSOR_NAME}, ${NODES_CURSOR_NAME})
      `.pipe(NodeSqliteClient.readOnly),
      sql<{
        readonly max_turn_item_rowid: number;
        readonly max_node_rowid: number;
      }>`
        SELECT
          COALESCE((SELECT MAX(rowid) FROM orchestration_v2_projection_turn_items), 0) AS max_turn_item_rowid,
          COALESCE((SELECT MAX(rowid) FROM orchestration_v2_projection_nodes), 0) AS max_node_rowid
      `.pipe(NodeSqliteClient.readOnly),
    ]);

    const savedTurnItemCursor = metadataRows.find(
      (row) => row.projection_name === TURN_ITEMS_CURSOR_NAME,
    )?.last_sequence;
    const savedNodeCursor = metadataRows.find(
      (row) => row.projection_name === NODES_CURSOR_NAME,
    )?.last_sequence;

    const initialCursor = (saved: number | undefined, maxRowId: number) =>
      // VACUUM can renumber rowids downward; restart from 0 if the saved cursor now lies past EOF.
      saved === undefined || saved > maxRowId ? 0 : saved;

    const maxTurnItemRowId = boundsRows[0]?.max_turn_item_rowid ?? 0;
    const maxNodeRowId = boundsRows[0]?.max_node_rowid ?? 0;
    let turnItemCursor = initialCursor(savedTurnItemCursor, maxTurnItemRowId);
    let nodeCursor = initialCursor(savedNodeCursor, maxNodeRowId);
    let lastWrittenTurnItemCursor = savedTurnItemCursor;
    let lastWrittenNodeCursor = savedNodeCursor;
    let compactedTurnItemCount = 0;
    let compactedNodeCount = 0;
    let savedBytes = 0;
    let batchesSinceCheckpoint = 0;

    while (turnItemCursor < maxTurnItemRowId) {
      const windowEnd = Math.min(turnItemCursor + ROWID_SCAN_WINDOW, maxTurnItemRowId);
      const rows = yield* sql<TurnItemCandidateRow>`
        SELECT rowid AS row_id, turn_item_id, type, status, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE rowid > ${turnItemCursor}
          AND rowid <= ${windowEnd}
          AND payload_zstd IS NULL
          AND status IN ${sql.in(SETTLED_PROJECTION_STATUSES)}
          AND type IN ${sql.in(COMPRESSIBLE_TURN_ITEM_TYPES)}
          AND octet_length(payload_json) >= ${MIN_COMPRESSED_PAYLOAD_BYTES}
        ORDER BY rowid ASC
        LIMIT ${BATCH_LIMIT}
      `.pipe(NodeSqliteClient.readOnly);

      const updates: Array<{
        readonly row: TurnItemCandidateRow;
        readonly encoded: EncodedStoredPayload;
      }> = [];
      let sliceRawBytes = 0;
      for (const row of rows) {
        const encoded = encodeTurnItemStoragePayload({
          type: row.type,
          status: row.status,
          payloadJson: row.payload_json,
        });
        if (encoded.payloadZstd !== null) {
          updates.push({ row, encoded });
        }
        // Bound synchronous compression work per event-loop slice on large tool outputs.
        sliceRawBytes += encoded.rawBytes;
        if (sliceRawBytes >= COMPRESSION_SLICE_BYTES) {
          sliceRawBytes = 0;
          yield* Effect.yieldNow;
          yield* betweenPages;
        }
      }
      // Never hold a write lock across compression or pacing yields.
      yield* Effect.yieldNow;

      if (updates.length > 0) {
        const applied = yield* sql.withTransaction(
          Effect.gen(function* () {
            let appliedCount = 0;
            let appliedSavedBytes = 0;
            for (const { row, encoded } of updates) {
              // Compare-and-swap prevents overwriting a row modified concurrently on a live server.
              yield* sql`
                UPDATE orchestration_v2_projection_turn_items
                SET payload_json = ${encoded.payloadJson}, payload_zstd = ${encoded.payloadZstd}
                WHERE turn_item_id = ${row.turn_item_id}
                  AND payload_zstd IS NULL
                  AND status = ${row.status}
                  AND payload_json = ${row.payload_json}
              `;
              const [changed] = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
              if ((changed?.count ?? 0) > 0) {
                appliedCount += 1;
                appliedSavedBytes += encoded.savedBytes;
              }
            }
            return { appliedCount, appliedSavedBytes };
          }),
        );
        compactedTurnItemCount += applied.appliedCount;
        savedBytes += applied.appliedSavedBytes;
        yield* Effect.yieldNow;
      }

      turnItemCursor = rows.length === BATCH_LIMIT ? (rows.at(-1)?.row_id ?? windowEnd) : windowEnd;
      batchesSinceCheckpoint += 1;
      if (batchesSinceCheckpoint >= CURSOR_CHECKPOINT_BATCHES) {
        yield* writeCursor(sql, TURN_ITEMS_CURSOR_NAME, turnItemCursor, yield* DateTime.now);
        lastWrittenTurnItemCursor = turnItemCursor;
        batchesSinceCheckpoint = 0;
      }
      yield* betweenPages;
    }
    if (turnItemCursor !== (lastWrittenTurnItemCursor ?? 0)) {
      yield* writeCursor(sql, TURN_ITEMS_CURSOR_NAME, turnItemCursor, yield* DateTime.now);
    }

    batchesSinceCheckpoint = 0;
    while (nodeCursor < maxNodeRowId) {
      const windowEnd = Math.min(nodeCursor + ROWID_SCAN_WINDOW, maxNodeRowId);
      const rows = yield* sql<NodeCandidateRow>`
        SELECT rowid AS row_id, node_id, status, payload_json
        FROM orchestration_v2_projection_nodes
        WHERE rowid > ${nodeCursor}
          AND rowid <= ${windowEnd}
          AND payload_zstd IS NULL
          AND status IN ${sql.in(SETTLED_PROJECTION_STATUSES)}
          AND octet_length(payload_json) >= ${MIN_COMPRESSED_PAYLOAD_BYTES}
        ORDER BY rowid ASC
        LIMIT ${BATCH_LIMIT}
      `.pipe(NodeSqliteClient.readOnly);

      const updates: Array<{
        readonly row: NodeCandidateRow;
        readonly encoded: EncodedStoredPayload;
      }> = [];
      let sliceRawBytes = 0;
      for (const row of rows) {
        const encoded = encodeNodeStoragePayload({
          status: row.status,
          payloadJson: row.payload_json,
        });
        if (encoded.payloadZstd !== null) {
          updates.push({ row, encoded });
        }
        sliceRawBytes += encoded.rawBytes;
        if (sliceRawBytes >= COMPRESSION_SLICE_BYTES) {
          sliceRawBytes = 0;
          yield* Effect.yieldNow;
          yield* betweenPages;
        }
      }
      yield* Effect.yieldNow;

      if (updates.length > 0) {
        const applied = yield* sql.withTransaction(
          Effect.gen(function* () {
            let appliedCount = 0;
            let appliedSavedBytes = 0;
            for (const { row, encoded } of updates) {
              yield* sql`
                UPDATE orchestration_v2_projection_nodes
                SET payload_json = ${encoded.payloadJson}, payload_zstd = ${encoded.payloadZstd}
                WHERE node_id = ${row.node_id}
                  AND payload_zstd IS NULL
                  AND status = ${row.status}
                  AND payload_json = ${row.payload_json}
              `;
              const [changed] = yield* sql<{ readonly count: number }>`SELECT changes() AS count`;
              if ((changed?.count ?? 0) > 0) {
                appliedCount += 1;
                appliedSavedBytes += encoded.savedBytes;
              }
            }
            return { appliedCount, appliedSavedBytes };
          }),
        );
        compactedNodeCount += applied.appliedCount;
        savedBytes += applied.appliedSavedBytes;
        yield* Effect.yieldNow;
      }

      nodeCursor = rows.length === BATCH_LIMIT ? (rows.at(-1)?.row_id ?? windowEnd) : windowEnd;
      batchesSinceCheckpoint += 1;
      if (batchesSinceCheckpoint >= CURSOR_CHECKPOINT_BATCHES) {
        yield* writeCursor(sql, NODES_CURSOR_NAME, nodeCursor, yield* DateTime.now);
        lastWrittenNodeCursor = nodeCursor;
        batchesSinceCheckpoint = 0;
      }
      yield* betweenPages;
    }
    if (nodeCursor !== (lastWrittenNodeCursor ?? 0)) {
      yield* writeCursor(sql, NODES_CURSOR_NAME, nodeCursor, yield* DateTime.now);
    }

    return {
      compactedTurnItemCount,
      compactedNodeCount,
      savedBytes,
      reclaimableBytes: yield* readReclaimableBytes(sql),
    } satisfies CompactPayloadsResult;
  },
);

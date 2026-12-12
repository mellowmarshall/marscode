// oxlint-disable effecttsgo/node-builtin-import -- Deterministic SQLite schema snapshot generation, worker template serialization, and test-DB bootstrap (PLAYBOOK §14.2, §7.2).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "./Migrations.ts";

const STATEMENT_DELIMITER = "-- @statement";
const DETERMINISTIC_ISO_TIMESTAMP = "1970-01-01T00:00:00.000Z";
const DETERMINISTIC_SQLITE_TIMESTAMP = "1970-01-01 00:00:00";
const FTS5_SHADOW_SUFFIXES = ["_data", "_idx", "_content", "_docsize", "_config"] as const;

export const SCHEMA_SNAPSHOT_PATH = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "schema.snapshot.sql",
);

const SNAPSHOT_HEADER = [
  "-- GENERATED from apps/server/src/persistence/Migrations.ts",
  "-- Do not edit by hand. Regenerate with: pnpm --filter t3 run schema-snapshot:write",
  "",
].join("\n");

interface SqliteSchemaRow {
  readonly rowid: number;
  readonly type: "table" | "index" | "trigger" | "view";
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string | null;
}

function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "string") return `'${value.replace(/'/gu, "''")}'`;
  if (value instanceof Uint8Array) {
    return `X'${Buffer.from(value).toString("hex")}'`;
  }
  return `'${String(value).replace(/'/gu, "''")}'`;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/gu, '""')}"`;
}

function normalizeSeedValue(tableName: string, columnName: string, value: unknown): unknown {
  if (tableName === "effect_sql_migrations" && columnName === "created_at") {
    return DETERMINISTIC_SQLITE_TIMESTAMP;
  }
  if (tableName === "orchestration_v2_projection_metadata" && columnName === "updated_at") {
    return DETERMINISTIC_ISO_TIMESTAMP;
  }
  return value;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function ddlPhase(row: SqliteSchemaRow): number {
  if (row.type === "table") {
    const isVirtual = /^\s*CREATE\s+VIRTUAL\s+TABLE\b/iu.test(row.sql ?? "");
    return isVirtual ? 1 : 0;
  }
  if (row.type === "index") return 2;
  if (row.type === "trigger") return 3;
  return 4;
}

/**
 * Extracts a canonical, byte-for-byte deterministic SQL snapshot (DDL + seed rows)
 * from an already-migrated SqlClient.
 */
export const dumpSchemaSnapshotFromClient = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const schemaRows = yield* sql<SqliteSchemaRow>`
    SELECT rowid, type, name, tbl_name, sql
    FROM sqlite_schema
    WHERE sql IS NOT NULL
      AND name NOT LIKE 'sqlite_%'
    ORDER BY rowid ASC
  `;

  const virtualTables = new Set<string>();
  for (const row of schemaRows) {
    if (row.type === "table" && /^\s*CREATE\s+VIRTUAL\s+TABLE\b/iu.test(row.sql ?? "")) {
      virtualTables.add(row.name);
    }
  }
  const shadowTables = new Set<string>();
  for (const vtable of virtualTables) {
    for (const suffix of FTS5_SHADOW_SUFFIXES) {
      shadowTables.add(`${vtable}${suffix}`);
    }
  }

  // Preserve sqlite_schema rowid (migration creation) order within each DDL phase:
  // SQLite's query planner walks a table's indexes in reverse creation order when stats are absent,
  // so alphabetical reordering can cause a general index to shadow a partial index.
  const filteredDdl = schemaRows
    .filter((row) => !shadowTables.has(row.name) && !shadowTables.has(row.tbl_name))
    .toSorted((a, b) => {
      const pa = ddlPhase(a);
      const pb = ddlPhase(b);
      return pa !== pb ? pa - pb : a.rowid - b.rowid;
    });

  const tableDdl = filteredDdl.filter((row) => row.type === "table");
  const postSeedDdl = filteredDdl.filter((row) => row.type !== "table");

  const statements: string[] = [];
  for (const row of tableDdl) {
    const trimmed = (row.sql ?? "").trim().replace(/;+\s*$/u, "");
    if (trimmed) statements.push(`${trimmed};`);
  }

  // Dump any seed rows written by migrations (e.g. effect_sql_migrations, projection metadata)
  // before creating triggers so seed inserts never trigger user-data triggers.
  const realTables = tableDdl.filter((row) => !virtualTables.has(row.name)).map((row) => row.name);

  for (const tableName of realTables) {
    const rows = yield* sql.unsafe<Record<string, unknown>>(
      `SELECT * FROM ${quoteIdent(tableName)}`,
    );
    if (rows.length === 0) continue;
    const columns = Object.keys(rows[0]!);
    const colList = columns.map(quoteIdent).join(", ");
    const inserts = rows
      .map((row) => {
        const vals = columns
          .map((col) => sqlLiteral(normalizeSeedValue(tableName, col, row[col])))
          .join(", ");
        return `INSERT INTO ${quoteIdent(tableName)} (${colList}) VALUES (${vals});`;
      })
      .toSorted(compareCodeUnits);
    statements.push(...inserts);
  }

  for (const row of postSeedDdl) {
    const trimmed = (row.sql ?? "").trim().replace(/;+\s*$/u, "");
    if (trimmed) statements.push(`${trimmed};`);
  }

  return `${SNAPSHOT_HEADER}${statements.map((stmt) => `${STATEMENT_DELIMITER}\n${stmt}`).join("\n\n")}\n`;
});

/** Runs the full migration chain on a fresh `:memory:` DB and renders its canonical SQL snapshot. */
export const generateSchemaSnapshotSql = Effect.gen(function* () {
  yield* runMigrations();
  return yield* dumpSchemaSnapshotFromClient;
}).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" })));

interface SerializableDatabaseSync extends NodeSqlite.DatabaseSync {
  serialize?(): Uint8Array;
}

let cachedTemplateBytes: Uint8Array | null = null;

/**
 * Builds and serializes an in-memory SQLite template from the committed schema snapshot once
 * per worker process so each test DB deserializes in microseconds without replaying DDL and
 * stays isolated from writes in other tests (PLAYBOOK §14.2).
 */
export function getSchemaSnapshotBytes(snapshotPath: string = SCHEMA_SNAPSHOT_PATH): Uint8Array {
  if (snapshotPath === SCHEMA_SNAPSHOT_PATH && cachedTemplateBytes !== null) {
    return cachedTemplateBytes;
  }
  const raw = NodeFS.readFileSync(snapshotPath, "utf8");
  const db: SerializableDatabaseSync = new NodeSqlite.DatabaseSync(":memory:");
  try {
    if (typeof db.serialize !== "function") {
      throw new Error(
        `Node.js ${process.version} DatabaseSync is missing serialize() for schema snapshots`,
      );
    }
    db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(raw);
    const bytes = db.serialize();
    if (snapshotPath === SCHEMA_SNAPSHOT_PATH) {
      cachedTemplateBytes = bytes;
    }
    return bytes;
  } finally {
    db.close();
  }
}

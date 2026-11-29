// @effect-diagnostics nodeBuiltinImport:off - Verifies committed SQLite schema snapshot parity with full migrations (PLAYBOOK §14.2, §7.2).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest } from "./Migrations.ts";
import {
  dumpSchemaSnapshotFromClient,
  generateSchemaSnapshotSql,
  SCHEMA_SNAPSHOT_PATH,
} from "./schemaSnapshot.ts";
import * as SqlitePersistence from "./Sqlite.ts";

describe("schema snapshot (PLAYBOOK §14.2)", () => {
  it.effect("matches the schema produced by replaying all migrations from empty", () =>
    Effect.gen(function* () {
      const committed = NodeFS.readFileSync(SCHEMA_SNAPSHOT_PATH, "utf8");
      const generated = yield* generateSchemaSnapshotSql;
      assert.strictEqual(
        committed,
        generated,
        "schema.snapshot.sql drifted from Migrations.ts; run `pnpm --filter t3 run schema-snapshot:write`",
      );
    }),
  );

  it.effect(
    "boots layerMemory with equivalent schema and seed rows to layerMemoryFromMigrations",
    () =>
      Effect.gen(function* () {
        const fromSnapshot = yield* dumpSchemaSnapshotFromClient.pipe(
          Effect.provide(SqlitePersistence.layerMemory),
        );
        const fromMigrations = yield* dumpSchemaSnapshotFromClient.pipe(
          Effect.provide(SqlitePersistence.layerMemoryFromMigrations),
        );
        assert.strictEqual(fromSnapshot, fromMigrations);

        const recorded = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
        `;
          return rows.map((r) => [r.migration_id, r.name] as const);
        }).pipe(Effect.provide(SqlitePersistence.layerMemory));

        assert.deepStrictEqual(recorded, migrationManifest);
      }),
  );

  it("passes the CLI --check verification script", () => {
    const serverDir = NodePath.resolve(NodePath.dirname(SCHEMA_SNAPSHOT_PATH), "../..");
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      ["scripts/schema-snapshot.ts", "--check"],
      {
        cwd: serverDir,
        encoding: "utf8",
      },
    );
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
  });
});

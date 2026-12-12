// oxlint-disable effecttsgo/node-builtin-import -- Verifies committed SQLite schema snapshot parity with full migrations (PLAYBOOK §14.2, §7.2).
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest } from "./Migrations.ts";
import { dumpSchemaSnapshotFromClient, SCHEMA_SNAPSHOT_PATH } from "./schemaSnapshot.ts";
import * as SqlitePersistence from "./Sqlite.ts";

describe("schema snapshot (PLAYBOOK §14.2)", () => {
  it.effect(
    "boots isolated layerMemory databases from the worker-cached image matching layerMemoryFromMigrations",
    () =>
      Effect.gen(function* () {
        const fromSnapshot = yield* dumpSchemaSnapshotFromClient.pipe(
          Effect.provide(SqlitePersistence.layerMemory),
        );
        const fromMigrations = yield* dumpSchemaSnapshotFromClient.pipe(
          Effect.provide(SqlitePersistence.layerMemoryFromMigrations),
        );
        assert.strictEqual(fromSnapshot, fromMigrations);

        // Mutate one deserialized DB and verify a second layerMemory starts completely isolated.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO effect_sql_migrations (migration_id, name)
            VALUES (999999, 'isolation_probe')
          `;
        }).pipe(Effect.provide(SqlitePersistence.layerMemory));

        const recorded = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
            SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
          `;
          return rows.map((r) => [r.migration_id, r.name] as const);
        }).pipe(Effect.provide(SqlitePersistence.layerMemory));

        assert.deepStrictEqual(recorded, migrationManifest);

        // Index creation order must match migrations so SQLite's reverse-creation-order
        // tie-breaker keeps partial indexes (migration 107) preferred over general ones.
        const indexOrder = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_schema
            WHERE type = 'index' AND tbl_name = 'orchestration_v2_projection_messages'
            ORDER BY rowid ASC
          `;
        }).pipe(Effect.provide(SqlitePersistence.layerMemory));
        const names = indexOrder.map((r) => r.name);
        const deferredIdx = names.indexOf(
          "orchestration_v2_projection_messages_deferred_command_idx",
        );
        const threadCreatedIdx = names.indexOf(
          "orchestration_v2_projection_messages_thread_created_idx",
        );
        assert.isAtLeast(deferredIdx, 0);
        assert.isAtLeast(threadCreatedIdx, 0);
        assert.isAbove(deferredIdx, threadCreatedIdx);
      }),
  );

  it("matches full migration replay via the CLI --check verification script", () => {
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

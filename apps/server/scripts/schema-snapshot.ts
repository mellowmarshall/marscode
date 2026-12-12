// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- CLI for generating (--write) or verifying (--check) the committed SQLite schema snapshot.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import {
  generateSchemaSnapshotSql,
  SCHEMA_SNAPSHOT_PATH,
} from "../src/persistence/schemaSnapshot.ts";

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode !== "--write" && mode !== "--check") {
    console.error("Usage: node scripts/schema-snapshot.ts <--write|--check>");
    process.exit(2);
  }

  const generated = await Effect.runPromise(
    generateSchemaSnapshotSql.pipe(Effect.provide(Logger.layer([]))),
  );

  if (mode === "--write") {
    NodeFS.mkdirSync(NodePath.dirname(SCHEMA_SNAPSHOT_PATH), { recursive: true });
    NodeFS.writeFileSync(SCHEMA_SNAPSHOT_PATH, generated, "utf8");
    console.log(`Wrote ${SCHEMA_SNAPSHOT_PATH} (${generated.split("\n").length - 1} lines)`);
    return;
  }

  if (!NodeFS.existsSync(SCHEMA_SNAPSHOT_PATH)) {
    console.error(
      `Missing schema snapshot: ${SCHEMA_SNAPSHOT_PATH}. Run: pnpm --filter t3 run schema-snapshot:write`,
    );
    process.exit(1);
  }

  const committed = NodeFS.readFileSync(SCHEMA_SNAPSHOT_PATH, "utf8");
  if (committed !== generated) {
    console.error(
      `Schema snapshot drift detected in ${SCHEMA_SNAPSHOT_PATH}. Run: pnpm --filter t3 run schema-snapshot:write`,
    );
    process.exit(1);
  }
  console.log(`Schema snapshot matches migrations (${SCHEMA_SNAPSHOT_PATH})`);
}

await main();

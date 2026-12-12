// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- The host's storage config (`owner`, roots) moves once from the legacy queue's path to MarsCode's host overlay, ~/.local/lib/marscode/storage.json.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { legacyStorageConfigPath } from "@t3tools/runlog";

type Env = Readonly<Record<string, string | undefined>>;

/** MarsCode's storage config: ~/.local/lib/marscode/storage.json. */
export function storageConfigPath(env: Env): string {
  return NodePath.join(env.HOME || NodeOS.homedir(), ".local", "lib", "marscode", "storage.json");
}

/**
 * Once per host: when MarsCode's file is missing, the legacy one (same config-home rule, XDG first)
 * is copied to it; then a marker beside it says the move is done, and the legacy path is never read
 * again. Returns MarsCode's path.
 */
export function migrateStorageConfig(env: Env, log: (line: string) => void): string {
  const target = storageConfigPath(env);
  const marker = `${target}.migrated`;
  if (NodeFS.existsSync(marker)) return target;
  let from = "none";
  if (!NodeFS.existsSync(target)) {
    const legacy = legacyStorageConfigPath(env);
    if (NodeFS.existsSync(legacy)) {
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.copyFileSync(legacy, target, NodeFS.constants.COPYFILE_EXCL);
      from = legacy;
      log(`ship-queue: migrated the storage config from ${legacy} to ${target}`);
    }
  }
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(marker, `${new Date().toISOString()} from=${from}\n`);
  return target;
}

// @effect-diagnostics nodeBuiltinImport:off - The storage config's one-time move to MarsCode's host overlay, under a temporary HOME.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { legacyStorageConfigPath } from "@t3tools/runlog";

import { nodeProcessRunner } from "./nodeProcess.ts";
import { migrateStorageConfig, storageConfigPath } from "./storageConfigMigration.ts";
import { resolveSweepOwner } from "./sweepScope.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) NodeFS.rmSync(d, { recursive: true, force: true });
});

function home(): Record<string, string> {
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-storage-")),
  );
  dirs.push(dir);
  return { HOME: dir, PATH: process.env.PATH ?? "" };
}

describe("storage config migration", () => {
  it("copies the legacy config once, marks it, and never reads the legacy path again", async () => {
    const env = home();
    const legacy = legacyStorageConfigPath(env);
    NodeFS.mkdirSync(NodePath.dirname(legacy), { recursive: true });
    NodeFS.writeFileSync(legacy, '{"owner":"acme-owner"}\n');
    const log: string[] = [];

    const target = migrateStorageConfig(env, (l) => log.push(l));
    expect(target).toBe(NodePath.join(env.HOME!, ".local/lib/marscode/storage.json"));
    expect(NodeFS.readFileSync(target, "utf8")).toBe('{"owner":"acme-owner"}\n');
    expect(NodeFS.readFileSync(`${target}.migrated`, "utf8")).toContain(`from=${legacy}`);
    expect(log).toEqual([`ship-queue: migrated the storage config from ${legacy} to ${target}`]);

    // A later change to the legacy file, or MarsCode's file gone, never brings the legacy back.
    NodeFS.writeFileSync(legacy, '{"owner":"someone-else"}\n');
    NodeFS.rmSync(target);
    migrateStorageConfig(env, (l) => log.push(l));
    expect(NodeFS.existsSync(target)).toBe(false);
    expect(log).toHaveLength(1);
    expect(await resolveSweepOwner(nodeProcessRunner, env, env.HOME!)).not.toBe("someone-else");
  });

  it("keeps an existing MarsCode file, follows XDG_CONFIG_HOME, and moves nothing into an explicit path", async () => {
    const env = { ...home() };
    env.XDG_CONFIG_HOME = NodePath.join(env.HOME!, "xdg");
    const legacy = legacyStorageConfigPath(env);
    expect(legacy.startsWith(env.XDG_CONFIG_HOME)).toBe(true);
    NodeFS.mkdirSync(NodePath.dirname(legacy), { recursive: true });
    NodeFS.writeFileSync(legacy, '{"owner":"from-legacy"}\n');
    const target = storageConfigPath(env);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, '{"owner":"already-here"}\n');
    expect(await resolveSweepOwner(nodeProcessRunner, env, env.HOME!)).toBe("already-here");
    expect(NodeFS.existsSync(`${target}.migrated`)).toBe(true);

    const explicit = NodePath.join(env.HOME!, "explicit.json");
    const fresh = { ...home(), MARSCODE_STORAGE_CONFIG: explicit };
    NodeFS.mkdirSync(NodePath.dirname(legacyStorageConfigPath(fresh)), { recursive: true });
    NodeFS.writeFileSync(legacyStorageConfigPath(fresh), '{"owner":"from-legacy"}\n');
    expect(migrateStorageConfig(fresh, () => {})).toBe(explicit);
    expect(NodeFS.existsSync(explicit)).toBe(false);
  });
});

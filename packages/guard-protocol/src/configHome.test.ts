// oxlint-disable effecttsgo/node-builtin-import -- Temporary-HOME tests for the MarsCode config-home loader and its one-time migration, local and remote (real sh).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  marscodeConfigDir,
  marscodeConfigDisplayPath,
  marscodeConfigPath,
  migrateLegacyMarscodeConfig,
  remoteMarscodeConfigShell,
} from "./configHome.ts";

const tempDirs: string[] = [];

function mkHome(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "marscode-home-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function writeLegacy(home: string, name: string, text: string): string {
  const legacy = NodePath.join(home, ".local", "lib", "ship-queue", name);
  NodeFS.mkdirSync(NodePath.dirname(legacy), { recursive: true });
  NodeFS.writeFileSync(legacy, text);
  return legacy;
}

const HOST_CONFIG = '{"review":{"provider":"codex"},"unknown":{"kept":true}}\n';

describe("marscodeConfigPath and migrateLegacyMarscodeConfig", () => {
  it("returns ~/.local/lib/marscode/<name>; reading never migrates", () => {
    const home = mkHome();
    writeLegacy(home, "host-config.json", HOST_CONFIG);
    const p = marscodeConfigPath("host-config.json", { homeDir: home });
    expect(p).toBe(NodePath.join(home, ".local", "lib", "marscode", "host-config.json"));
    expect(marscodeConfigDir(home)).toBe(NodePath.dirname(p));
    expect(NodeFS.existsSync(NodePath.dirname(p))).toBe(false);
    expect(marscodeConfigDisplayPath("ci-hosts.json")).toBe("~/.local/lib/marscode/ci-hosts.json");
  });

  it("migrates nothing when no old file exists", () => {
    const home = mkHome();
    const logs: string[] = [];
    expect(migrateLegacyMarscodeConfig({ homeDir: home, log: (m) => logs.push(m) })).toEqual([]);
    expect(logs).toEqual([]);
    expect(NodeFS.existsSync(marscodeConfigDir(home))).toBe(false);
  });

  it("copies host-config.json once, as it is, with owner-only mode, logs it, and never reads the old file again", () => {
    const home = mkHome();
    const legacy = writeLegacy(home, "host-config.json", HOST_CONFIG);
    const logs: string[] = [];
    const log = (m: string) => logs.push(m);

    expect(migrateLegacyMarscodeConfig({ homeDir: home, log })).toEqual(["host-config.json"]);
    const p = marscodeConfigPath("host-config.json", { homeDir: home });
    expect(NodeFS.readFileSync(p, "utf8")).toBe(HOST_CONFIG);
    expect(NodeFS.statSync(p).mode & 0o777).toBe(0o600);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(`migrated ${legacy} to ${p}`);
    expect(NodeFS.readdirSync(NodePath.dirname(p)).filter((f) => f.includes("migrating"))).toEqual(
      [],
    );

    // A second call is a no-op: the new file wins, and a changed old file is ignored.
    NodeFS.writeFileSync(legacy, '{"changed":true}');
    expect(migrateLegacyMarscodeConfig({ homeDir: home, log })).toEqual([]);
    expect(NodeFS.readFileSync(p, "utf8")).toBe(HOST_CONFIG);

    // After migration, removing the new file does not bring the old one back.
    NodeFS.rmSync(p);
    expect(migrateLegacyMarscodeConfig({ homeDir: home, log })).toEqual([]);
    expect(NodeFS.existsSync(p)).toBe(false);
    expect(logs).toHaveLength(1);
    expect(NodeFS.existsSync(legacy)).toBe(true);
  });

  it("never replaces a file that already exists in the new folder", () => {
    const home = mkHome();
    writeLegacy(home, "host-config.json", HOST_CONFIG);
    const target = NodePath.join(home, ".local", "lib", "marscode", "host-config.json");
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, '{"mine":true}');
    const logs: string[] = [];
    expect(migrateLegacyMarscodeConfig({ homeDir: home, log: (m) => logs.push(m) })).toEqual([]);
    expect(NodeFS.readFileSync(target, "utf8")).toBe('{"mine":true}');
    expect(logs).toEqual([]);
  });

  it("keeps only schema and hosts from the old ci-hosts.json (the toolchain comes from the tracked catalog)", () => {
    const home = mkHome();
    const hosts = [{ name: "local", ssh: null, data_root: "/data/Dev" }];
    writeLegacy(
      home,
      "ci-hosts.json",
      JSON.stringify({ schema: 1, note: "old", hosts, toolchain: { node: {} }, guards: {} }),
    );
    migrateLegacyMarscodeConfig({ homeDir: home, log: () => {} });
    const p = marscodeConfigPath("ci-hosts.json", { homeDir: home });
    expect(JSON.parse(NodeFS.readFileSync(p, "utf8"))).toEqual({ schema: 1, hosts });
  });

  it("does not migrate, and writes no marker, while the old file does not parse; logs why and migrates once it does", () => {
    const home = mkHome();
    for (const name of ["ci-hosts.json", "host-config.json"] as const) {
      const legacy = writeLegacy(home, name, '{"hosts": [');
      const logs: string[] = [];
      expect(migrateLegacyMarscodeConfig({ homeDir: home, log: (m) => logs.push(m) })).toEqual([]);
      const target = marscodeConfigPath(name, { homeDir: home });
      expect(NodeFS.existsSync(target)).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(NodePath.dirname(target), `.${name}.migrated`))).toBe(
        false,
      );
      expect(logs.join("\n")).toContain(`did not migrate ${legacy}`);
      expect(logs.join("\n")).toContain("not valid JSON");
      NodeFS.writeFileSync(legacy, '["not an object"]');
      logs.length = 0;
      expect(migrateLegacyMarscodeConfig({ homeDir: home, log: (m) => logs.push(m) })).toEqual([]);
      expect(logs.join("\n")).toContain("not a JSON object");
      NodeFS.rmSync(legacy);
    }
    writeLegacy(home, "host-config.json", HOST_CONFIG);
    expect(migrateLegacyMarscodeConfig({ homeDir: home, log: () => {} })).toEqual([
      "host-config.json",
    ]);
  });

  it("refuses, with a logged reason, a new path that is a dangling symbolic link or a folder", () => {
    for (const make of [
      (target: string) =>
        NodeFS.symlinkSync(NodePath.join(NodePath.dirname(target), "gone"), target),
      (target: string) => NodeFS.mkdirSync(target),
    ]) {
      const home = mkHome();
      const legacy = writeLegacy(home, "host-config.json", HOST_CONFIG);
      const target = marscodeConfigPath("host-config.json", { homeDir: home });
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      make(target);
      const logs: string[] = [];
      expect(migrateLegacyMarscodeConfig({ homeDir: home, log: (m) => logs.push(m) })).toEqual([]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain(`did not migrate ${legacy}`);
      expect(logs[0]).toMatch(/symbolic link|not a regular file/);
      expect(
        NodeFS.existsSync(NodePath.join(NodePath.dirname(target), ".host-config.json.migrated")),
      ).toBe(false);
    }
  });

  it("removes a temporary file a dead process left, and keeps one a live process holds", () => {
    const home = mkHome();
    writeLegacy(home, "host-config.json", HOST_CONFIG);
    const dir = marscodeConfigDir(home);
    NodeFS.mkdirSync(dir, { recursive: true });
    const deadPid = NodeChildProcess.spawnSync(process.execPath, ["-e", "0"]).pid!;
    const stale = NodePath.join(dir, `.host-config.json.migrating.${deadPid}`);
    const live = NodePath.join(dir, `.host-config.json.migrating.${process.ppid}`);
    NodeFS.writeFileSync(stale, "half");
    NodeFS.writeFileSync(live, "busy");
    expect(migrateLegacyMarscodeConfig({ homeDir: home, log: () => {} })).toEqual([
      "host-config.json",
    ]);
    expect(NodeFS.existsSync(stale)).toBe(false);
    expect(NodeFS.existsSync(live)).toBe(true);
    expect(NodeFS.readFileSync(NodePath.join(dir, "host-config.json"), "utf8")).toBe(HOST_CONFIG);
  });

  it("uses $HOME when no home directory is given", () => {
    const home = mkHome();
    writeLegacy(home, "host-config.json", HOST_CONFIG);
    const saved = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(migrateLegacyMarscodeConfig({ log: () => {} })).toEqual(["host-config.json"]);
      const p = marscodeConfigPath("host-config.json");
      expect(p.startsWith(home)).toBe(true);
      expect(NodeFS.readFileSync(p, "utf8")).toBe(HOST_CONFIG);
    } finally {
      process.env.HOME = saved;
    }
  });
});

describe("remoteMarscodeConfigShell (run with sh and a temporary HOME)", () => {
  const read = (home: string) =>
    NodeChildProcess.spawnSync(
      "sh",
      [
        "-c",
        `${remoteMarscodeConfigShell("host-config.json")}; if [ -f "$p" ]; then cat "$p"; else printf "{}"; fi`,
      ],
      { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home } },
    );

  it("migrates the old remote file once, logs to stderr, and keeps stdout to the config only", () => {
    const home = mkHome();
    const legacy = writeLegacy(home, "host-config.json", HOST_CONFIG);
    const first = read(home);
    expect(first.status).toBe(0);
    expect(first.stdout).toBe(HOST_CONFIG);
    expect(first.stderr).toContain("marscode: migrated");
    const target = NodePath.join(home, ".local", "lib", "marscode", "host-config.json");
    expect(NodeFS.statSync(target).mode & 0o777).toBe(0o600);
    expect(
      NodeFS.readdirSync(NodePath.dirname(target)).filter((f) => f.includes("migrating")),
    ).toEqual([]);

    NodeFS.writeFileSync(legacy, '{"changed":true}');
    const second = read(home);
    expect(second.stdout).toBe(HOST_CONFIG);
    expect(second.stderr).toBe("");

    NodeFS.rmSync(target);
    const third = read(home);
    expect(third.stdout).toBe("{}");
    expect(third.stderr).toBe("");
  });

  it("reads nothing when the host has neither file", () => {
    const home = mkHome();
    const res = read(home);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("{}");
    expect(res.stderr).toBe("");
    expect(NodeFS.existsSync(NodePath.join(home, ".local", "lib", "marscode"))).toBe(false);
  });

  it("shares the migration marker with the local loader", () => {
    const home = mkHome();
    writeLegacy(home, "host-config.json", HOST_CONFIG);
    migrateLegacyMarscodeConfig({ homeDir: home, log: () => {} });
    NodeFS.rmSync(marscodeConfigPath("host-config.json", { homeDir: home }));
    expect(read(home).stdout).toBe("{}");
  });

  it("refuses a symlink legacy file and replaces a symlink marker without following it", () => {
    const home = mkHome();
    const secret = NodePath.join(home, "secret.json");
    NodeFS.writeFileSync(secret, '{"secret":true}\n');
    const legacyDir = NodePath.join(home, ".local", "lib", "ship-queue");
    NodeFS.mkdirSync(legacyDir, { recursive: true });
    NodeFS.symlinkSync(secret, NodePath.join(legacyDir, "host-config.json"));
    expect(migrateLegacyMarscodeConfig({ homeDir: home, log: () => {} })).toEqual([]);
    expect(NodeFS.existsSync(marscodeConfigPath("host-config.json", { homeDir: home }))).toBe(
      false,
    );

    const home2 = mkHome();
    const decoy = NodePath.join(home2, "decoy.txt");
    NodeFS.writeFileSync(decoy, "untouched\n");
    const targetDir = NodePath.join(home2, ".local", "lib", "marscode");
    NodeFS.mkdirSync(targetDir, { recursive: true });
    NodeFS.symlinkSync(decoy, NodePath.join(targetDir, ".host-config.json.migrated"));
    writeLegacy(home2, "host-config.json", HOST_CONFIG);
    expect(migrateLegacyMarscodeConfig({ homeDir: home2, log: () => {} })).toEqual([
      "host-config.json",
    ]);
    expect(NodeFS.readFileSync(decoy, "utf8")).toBe("untouched\n");
  });
});

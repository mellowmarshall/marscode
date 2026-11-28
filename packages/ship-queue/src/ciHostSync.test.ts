// @effect-diagnostics nodeBuiltinImport:off - Tests for MarsCode CI host sync, payload SHA stamping, and pre-route lag reconciliation.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  ensureRemoteHostCurrent,
  readRemotePayloadSha,
  reconcileMarscodeToolsOnHost,
  runHostsSyncSubcommand,
} from "./ciHostSync.ts";
import type { CiHostEntry, CiHostsManifest } from "./ciHosts.ts";
import type { HostExecDeps } from "./hostProbe.ts";
import { REMOTE_PAYLOAD_SHA_FILE } from "./hostProvision.ts";
import { PAYLOAD_BUNDLE_PATHS } from "./payloadBundles.ts";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync("git", [...args], { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function makeFakeMarscodeRepo(): { readonly root: string; readonly sha: string } {
  const root = mkTempDir("sq-ci-host-sync-repo-");
  gitSync(root, ["init", "-q", "-b", "main"]);
  gitSync(root, ["config", "user.email", "test@example.com"]);
  gitSync(root, ["config", "user.name", "Test"]);
  for (const rel of [
    "infra/ci-host/ci-hosts.json",
    "infra/ci-host/ci-marscode-cli.sh",
    "packages/runlog/package.json",
    "packages/playbook/package.json",
    "packages/host-guards/package.json",
    "packages/guard-protocol/package.json",
  ]) {
    const full = NodePath.join(root, rel);
    NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
    NodeFS.writeFileSync(full, "{}\n", "utf8");
  }
  gitSync(root, ["add", "."]);
  gitSync(root, ["commit", "-q", "-m", "init"]);
  const sha = gitSync(root, ["rev-parse", "HEAD"]);
  gitSync(root, ["update-ref", "refs/remotes/origin/main", sha]);
  return { root, sha };
}

function seedPayloadCache(dataRoot: string, sha: string): void {
  const dir = NodePath.join(dataRoot, "ship-queue-ci", "payload-bundles", sha);
  for (const rel of PAYLOAD_BUNDLE_PATHS) {
    const full = NodePath.join(dir, rel);
    NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
    NodeFS.writeFileSync(full, "// bundle\n", "utf8");
  }
  NodeFS.writeFileSync(NodePath.join(dir, ".complete"), "", "utf8");
}

function writeManifest(filePath: string, dataRoot: string): CiHostsManifest {
  const manifest: CiHostsManifest = {
    schema: 1,
    hosts: [
      { name: "local-box", priority: 2, ssh: null, role: "ci", data_root: dataRoot },
      { name: "remote-a", priority: 1, ssh: "remote-a-ssh", role: "ci", data_root: "/srv/ci" },
      { name: "remote-b", priority: 1, ssh: "remote-b-ssh", role: "ci", data_root: "/srv/ci" },
    ],
    toolchain: {
      playbook: {
        version: ">=6",
        probe: "playbook version",
        install: "install-playbook",
        refresh: true,
      },
      runlog: { version: "*", base: true, probe: "runlog", install: "install-runlog" },
      "playwright-chromium": {
        version: "*",
        probe: "pw",
        install: "install-playwright",
        refresh: true,
      },
    },
    guards: { install: "install-guards" },
  };
  NodeFS.writeFileSync(filePath, JSON.stringify({ schema: 1, hosts: manifest.hosts }), "utf8");
  return manifest;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ciHostSync", () => {
  it("reconcileMarscodeToolsOnHost installs only playbook, runlog, and guards, tolerating skipped CLIs", async () => {
    const manifest = writeManifest(
      NodePath.join(mkTempDir("sq-manifest-"), "ci-hosts.json"),
      "/tmp",
    );
    const host = manifest.hosts[1]!;
    const scripts: string[] = [];
    const progress: string[] = [];
    const deps: HostExecDeps = {
      runRemote: async (_ssh, script) => {
        scripts.push(script);
        if (script.includes("install-runlog")) {
          return {
            exitCode: 0,
            stdout: "ci-marscode-cli.sh: warning: skipped runlog: foreign install\n",
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "ok\n", stderr: "" };
      },
    };
    const res = await reconcileMarscodeToolsOnHost({
      host,
      manifest,
      onProgress: (line) => progress.push(line),
      deps,
    });
    expect(res.ok).toBe(true);
    expect(res.installedTools).toEqual(["playbook", "guards"]);
    expect(res.skippedTools).toEqual(["runlog"]);
    expect(scripts.some((s) => s.includes("install-playwright"))).toBe(false);
    expect(progress.some((l) => l.includes("tool=runlog result=skipped:"))).toBe(true);
  });

  it("readRemotePayloadSha parses a valid commit SHA and ignores junk", async () => {
    const host: CiHostEntry = {
      name: "remote-a",
      priority: 1,
      ssh: "remote-a-ssh",
      role: "ci",
      data_root: "/srv/ci",
    };
    const sha = "a".repeat(40);
    expect(
      await readRemotePayloadSha(host, {
        runRemote: async () => ({ exitCode: 0, stdout: `${sha}\n`, stderr: "" }),
      }),
    ).toBe(sha);
    expect(
      await readRemotePayloadSha(host, {
        runRemote: async () => ({ exitCode: 0, stdout: "not-a-sha\n", stderr: "" }),
      }),
    ).toBeNull();
  });

  it("ensureRemoteHostCurrent syncs a lagging host once per commit and stamps .marscode-payload-sha", async () => {
    const { root: marscodeRoot, sha } = makeFakeMarscodeRepo();
    const work = mkTempDir("sq-lag-sync-");
    const queueRoot = NodePath.join(work, "queue");
    const dataRoot = NodePath.join(work, "data");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    seedPayloadCache(dataRoot, sha);
    writeManifest(manifestPath, dataRoot);
    const host: CiHostEntry & { readonly ssh: string } = {
      name: "remote-a",
      priority: 1,
      ssh: "remote-a-ssh",
      role: "ci",
      data_root: "/srv/ci",
    };

    const remoteCalls: string[] = [];
    const logs: string[] = [];
    const deps: HostExecDeps = {
      runRemote: async (_ssh, script) => {
        remoteCalls.push(script);
        if (script.includes(`cat `) && script.includes(REMOTE_PAYLOAD_SHA_FILE)) {
          return { exitCode: 0, stdout: "b".repeat(40), stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const first = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: (text) => logs.push(text),
      manifestPath,
      marscodeRoot,
      deps,
    });
    expect(first).toEqual({ status: "synced", sha });
    expect(logs.some((l) => l.includes("MarsCode tools behind"))).toBe(true);
    expect(logs.some((l) => l.includes(`MarsCode tools synced to ${sha.slice(0, 10)}`))).toBe(true);
    // Unpack command must atomically stamp the payload SHA.
    expect(remoteCalls.some((s) => s.includes(REMOTE_PAYLOAD_SHA_FILE) && s.includes(sha))).toBe(
      true,
    );

    const callsAfterFirst = remoteCalls.length;
    const second = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: (text) => logs.push(text),
      manifestPath,
      marscodeRoot,
      deps,
    });
    expect(second).toEqual({ status: "already_checked", sha });
    expect(remoteCalls.length).toBe(callsAfterFirst);
  });

  it("runHostsSyncSubcommand supports --all --reconcile-marscode with per-host failure isolation", async () => {
    const { root: marscodeRoot, sha } = makeFakeMarscodeRepo();
    const work = mkTempDir("sq-sync-all-");
    const queueRoot = NodePath.join(work, "queue");
    const dataRoot = NodePath.join(work, "data");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    seedPayloadCache(dataRoot, sha);
    writeManifest(manifestPath, dataRoot);

    const out: string[] = [];
    const err: string[] = [];
    const syncedHosts: string[] = [];
    const code = await runHostsSyncSubcommand({
      root: queueRoot,
      rest: ["--all", "--source", marscodeRoot, "--ref", sha, "--reconcile-marscode"],
      manifestPath,
      usage: "usage\n",
      io: {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        env: {},
        cwd: marscodeRoot,
      },
      hostDeps: {
        runRemote: async (ssh, script) => {
          if (ssh === "remote-a-ssh") {
            return { exitCode: 255, stdout: "", stderr: "ssh unreachable" };
          }
          if (script.includes("tar -x")) syncedHosts.push(ssh);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    expect(code).toBe(1);
    expect(err.join("")).toContain("remote-a");
    expect(syncedHosts).toEqual(["remote-b-ssh"]);
    expect(out.join("")).toContain("synced remote-b:");
  });
});

// oxlint-disable effecttsgo/node-builtin-import -- Tests for MarsCode CI host sync, payload SHA stamping, and pre-route lag reconciliation.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  ensureRemoteHostCurrent,
  makeRemoteHostSyncChecker,
  reconcileMarscodeToolsOnHost,
  resolveMarscodePrimary,
} from "./ciHostSync.ts";
import { runHostsSyncSubcommand } from "./ciHostSyncCli.ts";
import { runCiSteps } from "./ciSteps.ts";
import type { CiHostEntry, CiHostsManifest } from "./ciHosts.ts";
import { parseShipDeclaration } from "./declaration.ts";
import { execOnHost, type HostExecDeps } from "./hostProbe.ts";
import { provisionCiHost } from "./hostProvision.ts";
import {
  FAILED_RETRY_COOLDOWN_MS,
  PAYLOAD_BUNDLE_PATHS,
  readRemotePayloadSha,
  readRemoteReconciledSha,
  recordHostSyncSuccessStamp,
  REMOTE_PAYLOAD_SHA_FILE,
  REMOTE_RECONCILED_SHA_FILE,
  writeRemoteReconciledSha,
} from "./payloadBundles.ts";
import { fixtureCleanups, makeFixture } from "./testing/shipStepsFixture.ts";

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
    const content =
      rel === "infra/ci-host/ci-hosts.json"
        ? `${JSON.stringify({
            schema: 1,
            toolchain: {
              playbook: {
                version: ">=6",
                probe: "playbook version",
                install: "install-playbook",
                refresh: true,
              },
              runlog: { version: "*", base: true, probe: "runlog", install: "install-runlog" },
            },
            guards: { install: "install-guards" },
          })}\n`
        : "{}\n";
    NodeFS.writeFileSync(full, content, "utf8");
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
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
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

  it("runHostsSyncSubcommand supports --all --reconcile-marscode with per-host failure isolation and syncs exceptions.json", async () => {
    const { root: marscodeRoot, sha } = makeFakeMarscodeRepo();
    const work = mkTempDir("sq-sync-all-");
    const localHome = mkTempDir("sq-sync-all-home-");
    const queueRoot = NodePath.join(work, "queue");
    const dataRoot = NodePath.join(work, "data");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    seedPayloadCache(dataRoot, sha);
    writeManifest(manifestPath, dataRoot);
    const localExc = NodePath.join(localHome, ".local", "lib", "exceptions.json");
    NodeFS.mkdirSync(NodePath.dirname(localExc), { recursive: true });
    NodeFS.writeFileSync(localExc, '{"repos":{"demo":{"playbook":{"*":"waived"}}}}\n', "utf8");

    const out: string[] = [];
    const err: string[] = [];
    const syncedHosts: string[] = [];
    const excSyncedHosts: string[] = [];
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
        homeDir: localHome,
        runRemote: async (ssh, script) => {
          if (ssh === "remote-a-ssh") {
            return { exitCode: 255, stdout: "", stderr: "ssh unreachable" };
          }
          if (script.includes("tar -x")) syncedHosts.push(ssh);
          if (script.includes("MARSCODE_EXCEPTIONS_SYNC=")) {
            excSyncedHosts.push(ssh);
            return { exitCode: 0, stdout: "MARSCODE_EXCEPTIONS_SYNC=synced\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    expect(code).toBe(1);
    expect(err.join("")).toContain("remote-a");
    expect(syncedHosts).toEqual(["remote-b-ssh"]);
    expect(excSyncedHosts).toEqual(["remote-b-ssh"]);
    expect(out.join("")).toContain("synced remote-b:");
    expect(out.join("")).toContain("~/.local/lib/exceptions.json");
  });

  it("runHostsSyncSubcommand supports --all --exceptions-only against real remote homes", async () => {
    const work = mkTempDir("sq-sync-exc-only-");
    const localHome = mkTempDir("sq-sync-exc-local-");
    const remoteHomeA = mkTempDir("sq-sync-exc-rem-a-");
    const remoteHomeB = mkTempDir("sq-sync-exc-rem-b-");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    writeManifest(manifestPath, work);

    const localExc = NodePath.join(localHome, ".local", "lib", "exceptions.json");
    NodeFS.mkdirSync(NodePath.dirname(localExc), { recursive: true });
    const doc = '{"repos":{"sample":{"playbook":{"*":"waived"}}}}\n';
    NodeFS.writeFileSync(localExc, doc, "utf8");

    const homes: Record<string, string> = {
      "remote-a-ssh": remoteHomeA,
      "remote-b-ssh": remoteHomeB,
    };
    const out: string[] = [];
    const err: string[] = [];
    const code = await runHostsSyncSubcommand({
      root: NodePath.join(work, "queue"),
      rest: ["--all", "--exceptions-only"],
      manifestPath,
      usage: "usage\n",
      io: {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        env: {},
        cwd: work,
      },
      hostDeps: {
        homeDir: localHome,
        runRemote: async (ssh, script, opts) => {
          const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
            cwd: homes[ssh]!,
            env: { ...process.env, HOME: homes[ssh]! },
            input: opts?.stdin ?? "",
            encoding: "utf8",
          });
          return { exitCode: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
        },
      },
    });
    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(out.join("")).toContain("synced remote-a: ~/.local/lib/exceptions.json");
    expect(out.join("")).toContain("synced remote-b: ~/.local/lib/exceptions.json");
    expect(
      NodeFS.readFileSync(NodePath.join(remoteHomeA, ".local", "lib", "exceptions.json"), "utf8"),
    ).toBe(doc);
    expect(
      NodeFS.readFileSync(NodePath.join(remoteHomeB, ".local", "lib", "exceptions.json"), "utf8"),
    ).toBe(doc);
  });

  it("skips payload sync when remote SHA already matches target (current path)", async () => {
    const { root: marscodeRoot, sha } = makeFakeMarscodeRepo();
    const work = mkTempDir("sq-current-");
    const queueRoot = NodePath.join(work, "queue");
    const dataRoot = NodePath.join(work, "data");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    writeManifest(manifestPath, dataRoot);
    const host: CiHostEntry & { readonly ssh: string } = {
      name: "remote-a",
      priority: 1,
      ssh: "remote-a-ssh",
      role: "ci",
      data_root: "/srv/ci",
    };

    const calls: string[] = [];
    const logs: string[] = [];
    const res = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: (t) => logs.push(t),
      manifestPath,
      marscodeRoot,
      deps: {
        runRemote: async (_ssh, script) => {
          calls.push(script);
          return { exitCode: 0, stdout: `${sha}\n`, stderr: "" };
        },
      },
    });
    expect(res).toEqual({ status: "current", sha });
    expect(calls).toHaveLength(1);
    expect(logs).toEqual([]);
  });

  it("catches thrown SSH errors without failing the job, enforces cooldown, and retries after expiry", async () => {
    const { root: marscodeRoot, sha } = makeFakeMarscodeRepo();
    const work = mkTempDir("sq-throw-cooldown-");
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

    let shouldThrow = true;
    let attempts = 0;
    const logs: string[] = [];
    const deps: HostExecDeps = {
      runRemote: async (_ssh, script) => {
        if (
          script.includes("cat ") &&
          (script.includes(REMOTE_PAYLOAD_SHA_FILE) || script.includes(REMOTE_RECONCILED_SHA_FILE))
        ) {
          return { exitCode: 0, stdout: "c".repeat(40), stderr: "" };
        }
        attempts += 1;
        if (shouldThrow) throw new Error("boom ssh socket");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const t0 = 1_700_000_000_000;
    const failed = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: (t) => logs.push(t),
      manifestPath,
      marscodeRoot,
      nowMs: t0,
      deps,
    });
    expect(failed).toMatchObject({ status: "failed", sha });
    expect(logs.join("\n")).toContain("boom ssh socket");

    // Inside cooldown: skipped without hitting SSH again.
    const duringCooldown = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: (t) => logs.push(t),
      manifestPath,
      marscodeRoot,
      nowMs: t0 + FAILED_RETRY_COOLDOWN_MS - 1_000,
      deps,
    });
    expect(duringCooldown).toEqual({ status: "already_checked", sha });
    expect(attempts).toBe(1);

    // Past cooldown: retries and succeeds.
    shouldThrow = false;
    const afterCooldown = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: (t) => logs.push(t),
      manifestPath,
      marscodeRoot,
      nowMs: t0 + FAILED_RETRY_COOLDOWN_MS + 1_000,
      deps,
    });
    expect(afterCooldown).toEqual({ status: "synced", sha });

    // Wrapper never throws even when a host runner throws.
    const checker = makeRemoteHostSyncChecker(mkTempDir("sq-wrap-"), {
      manifestPath,
      marscodeRoot,
      deps: {
        runRemote: async () => {
          throw new Error("wrapper boom");
        },
      },
    });
    await expect(checker({ host, log: () => {} })).resolves.toBeUndefined();
  });

  it("runCiSteps calls ensureRemoteHostCurrent only for remote placement, not local", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/194-placement", { "a.txt": "a\n" });
    const id = await fx.submit(wt, "feat/194-placement");
    const baseSha = gitSync(wt, ["rev-parse", "HEAD"]);
    const decl = parseShipDeclaration("ship_repo=demo\nship_gh_repo=o/demo\nship_ci=true\n");
    const checkedHosts: string[] = [];

    const baseCtx = {
      queueRoot: fx.root,
      dataRoot: "",
      jobId: id,
      repo: "demo",
      ghRepo: "o/demo",
      worktree: wt,
      primary: fx.primary,
      baseRef: "origin/main",
      baseSha,
      ontoSha: baseSha,
      tipSha: baseSha,
      branch: "feat/194-placement",
      bodyFile: NodePath.join(fx.root, "jobs", id, "body.md"),
      stepTree: wt,
    };

    // Local placement must NOT call ensureRemoteHostCurrent.
    await runCiSteps({
      deps: {
        ...fx.deps,
        ciPlacer: async () => ({ kind: "local", host: "local", dataRoot: "", note: "" }),
        ensureRemoteHostCurrent: async ({ host }) => {
          checkedHosts.push(host.name);
        },
      },
      job: {
        id,
        repo: "o/demo",
        primary: fx.primary,
        worktree: wt,
        branch: "feat/194-placement",
        base_branch: "main",
        remote: "origin",
        title: "t",
        head_sha: baseSha,
        state: "running",
        submitted_at: fx.deps.clock.now(),
        key: `1-j${id}`,
      },
      decl,
      ctx: baseCtx,
      steps: [{ name: "ship_ci", cmdline: "true", withholdSecrets: false, timeoutMs: 30_000 }],
      remoteAllowed: true,
      timings: [],
    });
    expect(checkedHosts).toEqual([]);

    // Remote placement MUST call ensureRemoteHostCurrent before runRemoteCi.
    await runCiSteps({
      deps: {
        ...fx.deps,
        ciPlacer: async () => ({
          kind: "remote",
          host: {
            name: "remote-a",
            priority: 1,
            ssh: "remote-a-ssh",
            role: "ci",
            data_root: "/srv/ci",
          },
          note: "",
        }),
        ensureRemoteHostCurrent: async ({ host }) => {
          checkedHosts.push(host.name);
        },
        runRemote: async () => ({ exitCode: 255, stdout: "", stderr: "offline" }),
      },
      job: {
        id,
        repo: "o/demo",
        primary: fx.primary,
        worktree: wt,
        branch: "feat/194-placement",
        base_branch: "main",
        remote: "origin",
        title: "t",
        head_sha: baseSha,
        state: "running",
        submitted_at: fx.deps.clock.now(),
        key: `1-j${id}`,
      },
      decl,
      ctx: baseCtx,
      steps: [{ name: "ship_ci", cmdline: "true", withholdSecrets: false, timeoutMs: 30_000 }],
      remoteAllowed: true,
      timings: [],
    });
    expect(checkedHosts).toEqual(["remote-a"]);
  });

  it("ignores forged HOME in resolveMarscodePrimary and ensureRemoteHostCurrent, and honors --ref alone from cwd in hosts sync", async () => {
    const fakeHome = mkTempDir("sq-forged-home-");
    const evilMarscode = NodePath.join(fakeHome, "Dev", "marscode");
    NodeFS.mkdirSync(NodePath.join(evilMarscode, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(evilMarscode, "infra", "ci-host"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(evilMarscode, "infra", "ci-host", "ci-hosts.json"),
      JSON.stringify({ schema: 1, toolchain: {} }),
      "utf8",
    );

    // Forged HOME must never redirect resolveMarscodePrimary (uses canonicalConfigHomeDir, not env.HOME).
    const outsideVitest = resolveMarscodePrimary({ HOME: fakeHome });
    expect(outsideVitest).not.toBe(evilMarscode);
    expect(outsideVitest?.startsWith(fakeHome) ?? false).toBe(false);
    expect(resolveMarscodePrimary({ HOME: fakeHome, VITEST: "true" })).toBeNull();

    const prevHome = process.env.HOME;
    const prevRoot = process.env.MARSCODE_ROOT;
    process.env.HOME = fakeHome;
    delete process.env.MARSCODE_ROOT;
    try {
      const outcome = await ensureRemoteHostCurrent({
        queueRoot: mkTempDir("sq-forged-queue-"),
        host: {
          name: "remote-a",
          priority: 1,
          ssh: "remote-a-ssh",
          role: "ci",
          data_root: "/srv/ci",
        },
        log: () => {},
      });
      expect(outcome).toEqual({ status: "skipped", reason: "no local marscode checkout" });
    } finally {
      if (prevHome !== undefined) process.env.HOME = prevHome;
      else delete process.env.HOME;
      if (prevRoot !== undefined) process.env.MARSCODE_ROOT = prevRoot;
    }

    // `hosts sync --ref <sha>` without `--source` resolves `<sha>` in `io.cwd`.
    const { root: marscodeRoot, sha } = makeFakeMarscodeRepo();
    const work = mkTempDir("sq-ref-only-");
    const dataRoot = NodePath.join(work, "data");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    seedPayloadCache(dataRoot, sha);
    writeManifest(manifestPath, dataRoot);
    const out: string[] = [];
    const err: string[] = [];
    const rc = await runHostsSyncSubcommand({
      root: NodePath.join(work, "queue"),
      rest: ["remote-a", "--ref", sha, "--reconcile-marscode"],
      manifestPath,
      usage: "usage\n",
      io: {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        env: {},
        cwd: marscodeRoot,
      },
      hostDeps: {
        homeDir: work,
        runRemote: async (_ssh, script) => {
          if (script.includes("MARSCODE_EXCEPTIONS_SYNC=")) {
            return { exitCode: 0, stdout: "MARSCODE_EXCEPTIONS_SYNC=removed\n", stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    expect(err).toEqual([]);
    expect(rc).toBe(0);
    expect(out.join("")).toContain("synced remote-a:");
  });

  it("retries failed remote MarsCode tool installs after cooldown instead of marking unpacked payload current", async () => {
    const { root: marscodeRoot, sha } = makeFakeMarscodeRepo();
    const work = mkTempDir("sq-reconcile-retry-");
    const queueRoot = NodePath.join(work, "queue");
    const dataRoot = NodePath.join(work, "data");
    const remoteHome = mkTempDir("sq-reconcile-remote-");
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

    let failPlaybook = true;
    let unpackCalls = 0;
    let playbookCalls = 0;
    const deps: HostExecDeps = {
      homeDir: work,
      runRemote: async (_ssh, script, opts) => {
        if (script.includes("tar -x")) unpackCalls += 1;
        if (script.includes("install-playbook")) {
          playbookCalls += 1;
          if (failPlaybook) {
            return { exitCode: 1, stdout: "", stderr: "transient install failure" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (script.includes("install-runlog") || script.includes("install-guards")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
          cwd: remoteHome,
          env: { ...process.env, HOME: remoteHome },
          input: opts?.stdin ?? "",
          encoding: "utf8",
        });
        return { exitCode: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      },
    };

    const t0 = 1_798_000_000_000;
    const first = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: () => {},
      manifestPath,
      marscodeRoot,
      nowMs: t0,
      deps,
    });
    expect(first.status).toBe("failed");
    expect(unpackCalls).toBe(1);
    expect(playbookCalls).toBe(1);
    // Payload SHA was stamped on unpack, but reconciled SHA must remain absent after failed install.
    expect(await readRemotePayloadSha(host, deps)).toBe(sha);
    expect(await readRemoteReconciledSha(host, deps)).toBeNull();
    expect(
      NodeFS.existsSync(
        NodePath.join(
          remoteHome,
          ".local/share/ship-queue-ci/marscode-ci-host",
          REMOTE_PAYLOAD_SHA_FILE,
        ),
      ),
    ).toBe(true);
    expect(
      NodeFS.existsSync(
        NodePath.join(
          remoteHome,
          ".local/share/ship-queue-ci/marscode-ci-host",
          REMOTE_RECONCILED_SHA_FILE,
        ),
      ),
    ).toBe(false);

    // After cooldown expires, retry must NOT return "current"; it skips re-unpacking and retries reconcile.
    failPlaybook = false;
    const second = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: () => {},
      manifestPath,
      marscodeRoot,
      nowMs: t0 + FAILED_RETRY_COOLDOWN_MS + 1,
      deps,
    });
    expect(second).toEqual({ status: "synced", sha });
    expect(unpackCalls).toBe(1);
    expect(playbookCalls).toBe(2);
    expect(await readRemoteReconciledSha(host, deps)).toBe(sha);

    // Next check after reconciled stamp is written returns "current" on a fresh queue stamp.
    const third = await ensureRemoteHostCurrent({
      queueRoot: mkTempDir("sq-reconcile-fresh-q-"),
      host,
      log: () => {},
      manifestPath,
      marscodeRoot,
      nowMs: t0 + FAILED_RETRY_COOLDOWN_MS + 2,
      deps,
    });
    expect(third).toEqual({ status: "current", sha });
  });

  it("forwards timeoutMs to local execOnHost and pins provisionCiHost payload sync to catalog origin/main SHA", async () => {
    let seenTimeout: number | undefined;
    const localHost: CiHostEntry = {
      name: "local",
      priority: 1,
      ssh: null,
      role: "ci",
      data_root: "/srv/ci",
    };
    await execOnHost(
      localHost,
      "echo ok",
      {
        runLocal: async (req) => {
          seenTimeout = req.timeoutMs;
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        },
      },
      { timeoutMs: 42_000 },
    );
    expect(seenTimeout).toBe(42_000);

    // When marscodeRoot has HEAD ahead of origin/main and sourceRef is omitted, provisionCiHost
    // must sync payload from the exact same origin/main SHA that loaded the catalog.
    const { root: marscodeRoot, sha: originSha } = makeFakeMarscodeRepo();
    NodeFS.writeFileSync(NodePath.join(marscodeRoot, "infra", "ci-host", "extra.txt"), "ahead\n");
    gitSync(marscodeRoot, ["add", "."]);
    gitSync(marscodeRoot, ["commit", "-q", "-m", "ahead commit on HEAD"]);
    const headSha = gitSync(marscodeRoot, ["rev-parse", "HEAD"]);
    expect(headSha).not.toBe(originSha);

    const work = mkTempDir("sq-prov-single-sha-");
    const queueRoot = NodePath.join(work, "queue");
    const dataRoot = NodePath.join(work, "data");
    const remoteHome = mkTempDir("sq-prov-single-remote-");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    seedPayloadCache(dataRoot, originSha);
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "local", ssh: null, role: "ci", data_root: dataRoot },
          { name: "remote-a", ssh: "remote-a-ssh", role: "ci", data_root: dataRoot },
        ],
      }),
      "utf8",
    );

    const prov = await provisionCiHost({
      queueRoot,
      hostName: "remote-a",
      manifestPath,
      marscodeRoot,
      allowRoot: false,
      onlyTools: ["git"],
      deps: {
        homeDir: work,
        runRemote: async (_ssh, script, opts) => {
          if (script.includes("__os")) {
            return {
              exitCode: 0,
              stdout: "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tok\ngit\t2.45.0\n",
              stderr: "",
            };
          }
          const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
            cwd: remoteHome,
            env: { ...process.env, HOME: remoteHome },
            input: opts?.stdin ?? "",
            encoding: "utf8",
          });
          return { exitCode: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
        },
      },
    });
    expect(prov.ok).toBe(true);
    const stampedSha = NodeFS.readFileSync(
      NodePath.join(
        remoteHome,
        ".local/share/ship-queue-ci/marscode-ci-host",
        REMOTE_PAYLOAD_SHA_FILE,
      ),
      "utf8",
    ).trim();
    expect(stampedSha).toBe(originSha);
  });

  it("invalidates prior local success stamp when a repeat hosts sync fails at the same SHA and refuses mismatched remote reconcile stamps", async () => {
    const { root: marscodeRoot, sha } = makeFakeMarscodeRepo();
    const work = mkTempDir("sq-repeat-sync-fail-");
    const queueRoot = NodePath.join(work, "queue");
    const dataRoot = NodePath.join(work, "data");
    const remoteHome = mkTempDir("sq-repeat-sync-remote-");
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

    let failPlaybook = false;
    let nowMs = 1_798_000_000_000;
    const hostDeps: HostExecDeps = {
      homeDir: work,
      nowMs: () => nowMs,
      runRemote: async (_ssh, script, opts) => {
        if (script.includes("MARSCODE_EXCEPTIONS_SYNC=")) {
          return { exitCode: 0, stdout: "MARSCODE_EXCEPTIONS_SYNC=removed\n", stderr: "" };
        }
        if (script.includes("install-playbook")) {
          return failPlaybook
            ? { exitCode: 1, stdout: "", stderr: "playbook install boom" }
            : { exitCode: 0, stdout: "", stderr: "" };
        }
        if (script.includes("install-runlog") || script.includes("install-guards")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (script.includes("__os")) {
          return {
            exitCode: 0,
            stdout:
              "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tok\nplaybook\t6.0.0\nrunlog\tpresent\n",
            stderr: "",
          };
        }
        const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
          cwd: remoteHome,
          env: { ...process.env, HOME: remoteHome },
          input: opts?.stdin ?? "",
          encoding: "utf8",
        });
        return { exitCode: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      },
    };

    // 1. Initial hosts sync succeeds and writes both local success stamp and remote reconciled SHA.
    const rc1 = await runHostsSyncSubcommand({
      root: queueRoot,
      rest: ["remote-a", "--source", marscodeRoot, "--ref", sha, "--reconcile-tools"],
      manifestPath,
      usage: "usage\n",
      io: { stdout: () => {}, stderr: () => {}, env: {}, cwd: marscodeRoot },
      hostDeps,
    });
    expect(rc1).toBe(0);
    expect(await readRemoteReconciledSha(host, hostDeps)).toBe(sha);

    // 2. Repeat hosts sync at the same SHA swaps payload (clearing remote reconciled SHA) then fails.
    failPlaybook = true;
    const rc2 = await runHostsSyncSubcommand({
      root: queueRoot,
      rest: ["remote-a", "--source", marscodeRoot, "--ref", sha, "--reconcile-tools"],
      manifestPath,
      usage: "usage\n",
      io: { stdout: () => {}, stderr: () => {}, env: {}, cwd: marscodeRoot },
      hostDeps,
    });
    expect(rc2).toBe(1);
    expect(await readRemoteReconciledSha(host, hostDeps)).toBeNull();

    // 3. After cooldown, pre-route check must NOT return already_checked; it recovers cleanly.
    failPlaybook = false;
    nowMs += FAILED_RETRY_COOLDOWN_MS + 1;
    const recovered = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: () => {},
      manifestPath,
      marscodeRoot,
      nowMs,
      deps: hostDeps,
    });
    expect(recovered).toEqual({ status: "synced", sha });
    expect(await readRemoteReconciledSha(host, hostDeps)).toBe(sha);

    // 4. Concurrent sync safety: refuse to stamp a SHA that disagrees with .marscode-payload-sha.
    const otherSha = "b".repeat(40);
    expect(await writeRemoteReconciledSha(host, otherSha, hostDeps)).toBe(false);
    expect(await readRemoteReconciledSha(host, hostDeps)).toBe(sha);

    // Manually corrupting .marscode-reconciled-sha to mismatch .marscode-payload-sha yields null.
    NodeFS.writeFileSync(
      NodePath.join(
        remoteHome,
        ".local/share/ship-queue-ci/marscode-ci-host",
        REMOTE_RECONCILED_SHA_FILE,
      ),
      `${otherSha}\n`,
      "utf8",
    );
    expect(await readRemoteReconciledSha(host, hostDeps)).toBeNull();
  });

  it("terminates nested timeout child process groups on SIGTERM and SIGINT, while preserving graceful host shutdown handlers", async () => {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX process-group signal test outside Effect runtime.
    if (NodeOS.platform() === "win32") return;
    const runnerPath = NodePath.resolve(import.meta.dirname, "nodeProcess.ts");

    const runParentUntilReadyAndSignal = (
      helperPath: string,
      workDir: string,
      signal: "SIGTERM" | "SIGINT",
    ) =>
      new Promise<{
        readonly code: number | null;
        readonly stdout: string;
        readonly stderr: string;
      }>((resolve, reject) => {
        const child = NodeChildProcess.spawn(process.execPath, [helperPath], {
          cwd: workDir,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        let signaled = false;
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          if (!signaled && stdout.includes("READY\n")) {
            signaled = true;
            child.kill(signal);
          }
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const work = mkTempDir(`sq-nested-${signal.toLowerCase()}-`);
      const readyFile = NodePath.join(work, "ready");
      const lateMarker = NodePath.join(work, "late-write");
      const helper = NodePath.join(work, "parent.mjs");
      const nestedScript =
        'timeout 30 bash -c \'trap "" TERM INT; printf ready > "$1"; sleep 0.6; printf escaped > "$2"\' -- "$1" "$2"';
      NodeFS.writeFileSync(
        helper,
        `import * as NodeFS from "node:fs";
import { nodeProcessRunner } from ${JSON.stringify(`file://${runnerPath}`)};
const readyFile = ${JSON.stringify(readyFile)};
const watcher = NodeFS.watch(${JSON.stringify(work)}, () => {
  if (NodeFS.existsSync(readyFile)) {
    watcher.close();
    process.stdout.write("READY\\n");
  }
});
await nodeProcessRunner({
  command: "bash",
  args: [
    "-c",
    ${JSON.stringify(nestedScript)},
    "--",
    readyFile,
    ${JSON.stringify(lateMarker)},
  ],
  cwd: ${JSON.stringify(work)},
  timeoutMs: 60000,
});
`,
        "utf8",
      );

      const res = await runParentUntilReadyAndSignal(helper, work, signal);
      expect(res.code).toBe(signal === "SIGINT" ? 130 : 143);
      expect(NodeFS.existsSync(readyFile)).toBe(true);
      expect(NodeFS.readFileSync(readyFile, "utf8")).toBe("ready");
      expect(NodeFS.existsSync(NodePath.join(work, "$1"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(work, "$2"))).toBe(false);
      // Wait past the nested timeout child's 600ms sleep to prove SIGKILL killed the nested group.
      const wait = NodeChildProcess.spawnSync("sleep", ["0.75"], { encoding: "utf8" });
      expect(wait.status).toBe(0);
      expect(NodeFS.existsSync(lateMarker)).toBe(false);
    }

    // Existing shutdown handler (like workerLoop.ts drain) must NOT have its child killed by nodeProcessRunner.
    const drainWork = mkTempDir("sq-worker-drain-");
    const drainReady = NodePath.join(drainWork, "ready");
    const drainDone = NodePath.join(drainWork, "done");
    const drainHelper = NodePath.join(drainWork, "drain-parent.mjs");
    NodeFS.writeFileSync(
      drainHelper,
      `import * as NodeFS from "node:fs";
import { nodeProcessRunner } from ${JSON.stringify(`file://${runnerPath}`)};
let sawSigterm = false;
process.on("SIGTERM", () => {
  sawSigterm = true;
});
const readyFile = ${JSON.stringify(drainReady)};
const watcher = NodeFS.watch(${JSON.stringify(drainWork)}, () => {
  if (NodeFS.existsSync(readyFile)) {
    watcher.close();
    process.stdout.write("READY\\n");
  }
});
const out = await nodeProcessRunner({
  command: "bash",
  args: [
    "-c",
    'printf ready > "$1"; sleep 0.25; printf completed > "$2"',
    "--",
    readyFile,
    ${JSON.stringify(drainDone)},
  ],
  cwd: ${JSON.stringify(drainWork)},
  timeoutMs: 60000,
});
process.stdout.write(JSON.stringify({ exitCode: out.exitCode, sawSigterm }) + "\\n");
`,
      "utf8",
    );

    const drainRes = await runParentUntilReadyAndSignal(drainHelper, drainWork, "SIGTERM");
    expect(drainRes.code).toBe(0);
    expect(drainRes.stdout).toContain('{"exitCode":0,"sawSigterm":true}');
    expect(NodeFS.readFileSync(drainDone, "utf8")).toBe("completed");

    // Cancelling installer #1 must NEVER allow installer #2 to launch during the shutdown window.
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const seqWork = mkTempDir(`sq-no-second-${signal.toLowerCase()}-`);
      const firstReady = NodePath.join(seqWork, "first-ready");
      const secondRan = NodePath.join(seqWork, "second-ran");
      const seqHelper = NodePath.join(seqWork, "seq-parent.mjs");
      NodeFS.writeFileSync(
        seqHelper,
        `import * as NodeFS from "node:fs";
import { nodeProcessRunner } from ${JSON.stringify(`file://${runnerPath}`)};
const readyFile = ${JSON.stringify(firstReady)};
const watcher = NodeFS.watch(${JSON.stringify(seqWork)}, () => {
  if (NodeFS.existsSync(readyFile)) {
    watcher.close();
    process.stdout.write("READY\\n");
  }
});
await nodeProcessRunner({
  command: "bash",
  args: ["-c", 'printf ready > "$1"; sleep 10', "--", readyFile],
  cwd: ${JSON.stringify(seqWork)},
  timeoutMs: 60000,
});
await nodeProcessRunner({
  command: "bash",
  args: ["-c", 'printf ran > "$1"', "--", ${JSON.stringify(secondRan)}],
  cwd: ${JSON.stringify(seqWork)},
  timeoutMs: 60000,
});
`,
        "utf8",
      );
      const seqRes = await runParentUntilReadyAndSignal(seqHelper, seqWork, signal);
      expect(seqRes.code).toBe(signal === "SIGINT" ? 130 : 143);
      expect(NodeFS.existsSync(firstReady)).toBe(true);
      expect(NodeFS.existsSync(secondRan)).toBe(false);
    }
  });

  it("direct provisionCiHost pins moving sourceRef to the loaded catalog SHA and clears stale local and remote stamps on both swap and same-SHA refresh failures", async () => {
    const { root: marscodeRoot, sha: sha1 } = makeFakeMarscodeRepo();
    const work = mkTempDir("sq-direct-prov-stamp-");
    const queueRoot = NodePath.join(work, "queue");
    const dataRoot = NodePath.join(work, "data");
    const remoteHome = mkTempDir("sq-direct-prov-remote-");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    seedPayloadCache(dataRoot, sha1);
    writeManifest(manifestPath, dataRoot);
    const host: CiHostEntry & { readonly ssh: string } = {
      name: "remote-a",
      priority: 1,
      ssh: "remote-a-ssh",
      role: "ci",
      data_root: "/srv/ci",
    };

    // Seed an earlier local success stamp for sha1.
    recordHostSyncSuccessStamp(queueRoot, host.name, sha1);

    // Prepare a second commit sha2 on a branch, and advance `main` to sha2 right before syncCiHostPayload runs rev-parse.
    gitSync(marscodeRoot, ["checkout", "-q", "-b", "other"]);
    NodeFS.writeFileSync(NodePath.join(marscodeRoot, "infra", "ci-host", "moved.txt"), "moved\n");
    gitSync(marscodeRoot, ["add", "."]);
    gitSync(marscodeRoot, ["commit", "-q", "-m", "moved main"]);
    const sha2 = gitSync(marscodeRoot, ["rev-parse", "HEAD"]);
    gitSync(marscodeRoot, ["checkout", "-q", "main"]);
    expect(sha2).not.toBe(sha1);

    let advancedMain = false;
    let failPlaybook = true;
    let nowMs = 1_798_000_000_000;
    const deps: HostExecDeps = {
      homeDir: work,
      nowMs: () => nowMs,
      runLocal: async (req) => {
        // Simulate moving `main` right after catalog load, before syncCiHostPayload invokes git rev-parse.
        if (!advancedMain && req.command === "git" && req.args.includes("rev-parse")) {
          advancedMain = true;
          gitSync(marscodeRoot, ["update-ref", "refs/heads/main", sha2]);
        }
        const res = NodeChildProcess.spawnSync(req.command, [...req.args], {
          cwd: req.cwd,
          env: req.replaceEnv ? { ...req.env } : { ...process.env, ...req.env },
          input: req.stdin ?? "",
          encoding: "utf8",
        });
        return { exitCode: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      },
      runRemote: async (_ssh, script, opts) => {
        if (script.includes("install-playbook")) {
          return failPlaybook
            ? { exitCode: 1, stdout: "", stderr: "playbook failed" }
            : { exitCode: 0, stdout: "", stderr: "" };
        }
        if (script.includes("install-runlog") || script.includes("install-guards")) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (script.includes("__os")) {
          return {
            exitCode: 0,
            stdout:
              "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tok\nplaybook\t6.0.0\nrunlog\tpresent\n",
            stderr: "",
          };
        }
        const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
          cwd: remoteHome,
          env: { ...process.env, HOME: remoteHome },
          input: opts?.stdin ?? "",
          encoding: "utf8",
        });
        return { exitCode: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      },
    };

    const prov = await provisionCiHost({
      queueRoot,
      hostName: "remote-a",
      manifestPath,
      marscodeRoot,
      sourceRef: "main",
      allowRoot: false,
      deps,
    });
    expect(prov.ok).toBe(false);
    expect(advancedMain).toBe(true);
    // Payload must have unpacked sha1 (resolved catalog SHA), NOT sha2 (moved ref)!
    expect(await readRemotePayloadSha(host, deps)).toBe(sha1);
    expect(await readRemoteReconciledSha(host, deps)).toBeNull();

    // After cooldown expires, pre-route check must recover instead of returning already_checked.
    failPlaybook = false;
    nowMs += FAILED_RETRY_COOLDOWN_MS + 1;
    const recovered = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: () => {},
      manifestPath,
      marscodeRoot,
      sourceRef: sha1,
      nowMs,
      deps,
    });
    expect(recovered).toEqual({ status: "synced", sha: sha1 });
    expect(await readRemoteReconciledSha(host, deps)).toBe(sha1);

    // Same-SHA refresh (`syncPayloadIfStale: true`) skips payload upload, yet a failed tool refresh
    // must still clear BOTH the local success stamp and remote .marscode-reconciled-sha.
    failPlaybook = true;
    const sameShaRefresh = await provisionCiHost({
      queueRoot,
      hostName: "remote-a",
      manifestPath,
      marscodeRoot,
      sourceRef: sha1,
      syncPayloadIfStale: true,
      allowRoot: false,
      deps,
    });
    expect(sameShaRefresh.ok).toBe(false);
    expect(await readRemotePayloadSha(host, deps)).toBe(sha1);
    expect(await readRemoteReconciledSha(host, deps)).toBeNull();

    // Fresh queue must NOT see "current", and original queue must recover after cooldown.
    failPlaybook = false;
    nowMs += FAILED_RETRY_COOLDOWN_MS + 1;
    const freshRecovery = await ensureRemoteHostCurrent({
      queueRoot: mkTempDir("sq-same-sha-fresh-q-"),
      host,
      log: () => {},
      manifestPath,
      marscodeRoot,
      sourceRef: sha1,
      nowMs,
      deps,
    });
    expect(freshRecovery).toEqual({ status: "synced", sha: sha1 });
    expect(await readRemoteReconciledSha(host, deps)).toBe(sha1);

    // Clear remote reconciled SHA again to prove the original queue's stamp is NOT stuck at already_checked.
    NodeFS.rmSync(
      NodePath.join(
        remoteHome,
        ".local/share/ship-queue-ci/marscode-ci-host",
        REMOTE_RECONCILED_SHA_FILE,
      ),
      { force: true },
    );
    const origRecovery = await ensureRemoteHostCurrent({
      queueRoot,
      host,
      log: () => {},
      manifestPath,
      marscodeRoot,
      sourceRef: sha1,
      nowMs,
      deps,
    });
    expect(origRecovery).toEqual({ status: "synced", sha: sha1 });
    expect(await readRemoteReconciledSha(host, deps)).toBe(sha1);
  });
});

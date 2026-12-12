// oxlint-disable effecttsgo/node-builtin-import -- Real-filesystem tests for remote ~/.local/lib/exceptions.json sync and fail-closed security.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createRemoteExceptionsSyncScheduler,
  makeRemoteExceptionsSyncer,
  syncExceptionsToRemoteHost,
} from "./ciExceptionsSync.ts";
import { runCiSteps } from "./ciSteps.ts";
import type { CiHostEntry } from "./ciHosts.ts";
import { parseShipDeclaration } from "./declaration.ts";
import { provisionCiHost } from "./hostProvision.ts";
import type { RemoteCommandRunner } from "./sshExec.ts";
import { fixtureCleanups, makeFixture } from "./testing/shipStepsFixture.ts";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeLocalExceptions(homeDir: string, content: string, mode = 0o644): string {
  const filePath = NodePath.join(homeDir, ".local", "lib", "exceptions.json");
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true, mode: 0o755 });
  NodeFS.writeFileSync(filePath, content, { encoding: "utf8", mode });
  NodeFS.chmodSync(filePath, mode);
  return filePath;
}

/** Executes the real remote bash/python3 sync command against a real temp remote HOME directory. */
function makeLocalBashRemoteRunner(remoteHomesByAlias: Readonly<Record<string, string>>): {
  readonly runRemote: RemoteCommandRunner;
  readonly calls: Array<{
    readonly ssh: string;
    readonly script: string;
    readonly stdin?: string | undefined;
  }>;
} {
  const calls: Array<{
    readonly ssh: string;
    readonly script: string;
    readonly stdin?: string | undefined;
  }> = [];
  const runRemote: RemoteCommandRunner = async (ssh, script, options = {}) => {
    calls.push({ ssh, script, stdin: options.stdin });
    const remoteHome = remoteHomesByAlias[ssh];
    if (!remoteHome) {
      return { exitCode: 255, stdout: "", stderr: `ssh: host ${ssh} unreachable` };
    }
    const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
      cwd: remoteHome,
      env: { ...process.env, HOME: remoteHome },
      input: options.stdin ?? "",
      encoding: "utf8",
    });
    return {
      exitCode: res.status ?? 1,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
    };
  };
  return { runRemote, calls };
}

function gitSync(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync("git", [...args], { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

const REMOTE_HOST: CiHostEntry & { readonly ssh: string } = {
  name: "ci-remote-a",
  priority: 1,
  ssh: "ci-remote-a-ssh",
  role: "ci",
  data_root: "/srv/ci",
};

afterEach(() => {
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ciExceptionsSync", () => {
  it("syncs exceptions.json atomically, preserves safe mode, skips unchanged rewrites, and removes stale remote copies when deleted locally", async () => {
    const localHome = mkTempDir("sq-exc-local-");
    const remoteHome = mkTempDir("sq-exc-remote-");
    const { runRemote } = makeLocalBashRemoteRunner({ [REMOTE_HOST.ssh]: remoteHome });

    const payload1 = `${JSON.stringify({ repos: { "demo-app": { playbook: { "*": "waived" } } } }, null, 2)}\n`;
    writeLocalExceptions(localHome, payload1, 0o600);

    // Initial sync writes file with preserved narrower mode (0o600) and leaves no .tmp files.
    const first = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote,
    });
    expect(first.ok).toBe(true);
    expect(first.status).toBe("synced");

    const remotePath = NodePath.join(remoteHome, ".local", "lib", "exceptions.json");
    expect(NodeFS.readFileSync(remotePath, "utf8")).toBe(payload1);
    expect(NodeFS.statSync(remotePath).mode & 0o777).toBe(0o600);
    expect(
      NodeFS.readdirSync(NodePath.dirname(remotePath)).filter((f) => f.includes(".tmp")),
    ).toEqual([]);
    const firstInode = NodeFS.statSync(remotePath).ino;

    // Second identical sync is a no-op (unchanged inode).
    const second = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote,
    });
    expect(second.ok).toBe(true);
    expect(second.status).toBe("unchanged");
    expect(NodeFS.statSync(remotePath).ino).toBe(firstInode);

    // Local 0o664 clamps group-write away so remote always gets 0o644.
    const payload2 = `${JSON.stringify({ repos: { "demo-app": { playbook: { size: "waived" } } } }, null, 2)}\n`;
    writeLocalExceptions(localHome, payload2, 0o664);
    const third = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote,
    });
    expect(third.ok).toBe(true);
    expect(third.status).toBe("synced");
    expect(NodeFS.readFileSync(remotePath, "utf8")).toBe(payload2);
    expect(NodeFS.statSync(remotePath).mode & 0o777).toBe(0o644);

    // Deleting local exceptions.json removes both primary and legacy remote copies; repeating is unchanged.
    const remoteLegacyPath = NodePath.join(
      remoteHome,
      ".local",
      "lib",
      "host-guards",
      "exceptions.json",
    );
    NodeFS.mkdirSync(NodePath.dirname(remoteLegacyPath), { recursive: true });
    NodeFS.writeFileSync(remoteLegacyPath, '{"repos":{"stale":{"guards":"exempt"}}}\n', "utf8");
    NodeFS.unlinkSync(NodePath.join(localHome, ".local", "lib", "exceptions.json"));
    const removed = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote,
    });
    expect(removed).toEqual({ ok: true, status: "removed" });
    expect(NodeFS.existsSync(remotePath)).toBe(false);
    expect(NodeFS.existsSync(remoteLegacyPath)).toBe(false);

    const alreadyAbsent = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote,
    });
    expect(alreadyAbsent).toEqual({ ok: true, status: "unchanged" });

    // Empty 0-byte local primary file matches local readers: falls back to legacy or removes stale remote waivers.
    writeLocalExceptions(remoteHome, payload1, 0o644);
    writeLocalExceptions(localHome, "", 0o644);
    const removedOnEmpty = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote,
    });
    expect(removedOnEmpty).toEqual({ ok: true, status: "removed" });
    expect(NodeFS.existsSync(remotePath)).toBe(false);
  });

  it("syncs legacy ~/.local/lib/host-guards/exceptions.json fallback when primary is absent", async () => {
    const localHome = mkTempDir("sq-exc-legacy-local-");
    const remoteHome = mkTempDir("sq-exc-legacy-remote-");
    const { runRemote } = makeLocalBashRemoteRunner({ [REMOTE_HOST.ssh]: remoteHome });

    const legacyPath = NodePath.join(localHome, ".local", "lib", "host-guards", "exceptions.json");
    NodeFS.mkdirSync(NodePath.dirname(legacyPath), { recursive: true });
    const legacyDoc = '{"repos":{"legacy-app":{"guards":"exempt"}}}\n';
    NodeFS.writeFileSync(legacyPath, legacyDoc, { mode: 0o644 });

    const res = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote,
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe("synced");
    expect(
      NodeFS.readFileSync(NodePath.join(remoteHome, ".local", "lib", "exceptions.json"), "utf8"),
    ).toBe(legacyDoc);
  });

  it("fails closed locally on symlinks, symlinked dirs, world-writable, malformed, non-object, oversized files, and invalid SSH aliases without touching SSH", async () => {
    const remoteHome = mkTempDir("sq-exc-sec-remote-");
    const { runRemote, calls } = makeLocalBashRemoteRunner({ [REMOTE_HOST.ssh]: remoteHome });

    // 1. Local symlinked exceptions.json
    const h1 = mkTempDir("sq-exc-sym-");
    const target = NodePath.join(h1, "secret.json");
    NodeFS.writeFileSync(target, '{"repos":{"evil":{"playbook":{"*":"waived"}}}}\n');
    NodeFS.mkdirSync(NodePath.join(h1, ".local", "lib"), { recursive: true });
    NodeFS.symlinkSync(target, NodePath.join(h1, ".local", "lib", "exceptions.json"));
    const r1 = await syncExceptionsToRemoteHost({ host: REMOTE_HOST, homeDir: h1, runRemote });
    expect(r1).toMatchObject({ ok: false, status: "local_refused" });

    // 2. Local symlinked parent directory
    const h2 = mkTempDir("sq-exc-symdir-");
    const realLib = NodePath.join(h2, "real-lib");
    NodeFS.mkdirSync(realLib, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(realLib, "exceptions.json"), '{"repos":{}}\n');
    NodeFS.mkdirSync(NodePath.join(h2, ".local"), { recursive: true });
    NodeFS.symlinkSync(realLib, NodePath.join(h2, ".local", "lib"));
    const r2 = await syncExceptionsToRemoteHost({ host: REMOTE_HOST, homeDir: h2, runRemote });
    expect(r2).toMatchObject({ ok: false, status: "local_refused" });

    // 3. World-writable local file
    const h3 = mkTempDir("sq-exc-world-");
    writeLocalExceptions(h3, '{"repos":{}}\n', 0o666);
    const r3 = await syncExceptionsToRemoteHost({ host: REMOTE_HOST, homeDir: h3, runRemote });
    expect(r3).toMatchObject({ ok: false, status: "local_refused" });

    // 4. Malformed JSON
    const h4 = mkTempDir("sq-exc-badjson-");
    writeLocalExceptions(h4, "{not json", 0o644);
    const r4 = await syncExceptionsToRemoteHost({ host: REMOTE_HOST, homeDir: h4, runRemote });
    expect(r4).toMatchObject({ ok: false, status: "local_refused" });

    // 5. Non-object JSON array
    const h5 = mkTempDir("sq-exc-array-");
    writeLocalExceptions(h5, "[]\n", 0o644);
    const r5 = await syncExceptionsToRemoteHost({ host: REMOTE_HOST, homeDir: h5, runRemote });
    expect(r5).toMatchObject({ ok: false, status: "local_refused" });

    // 6. Oversized (> 512 KiB)
    const h7 = mkTempDir("sq-exc-big-");
    writeLocalExceptions(h7, `{"pad":"${"x".repeat(520 * 1024)}"}\n`, 0o644);
    const r7 = await syncExceptionsToRemoteHost({ host: REMOTE_HOST, homeDir: h7, runRemote });
    expect(r7).toMatchObject({ ok: false, status: "local_refused" });

    // 7. Invalid SSH alias
    const h8 = mkTempDir("sq-exc-alias-");
    writeLocalExceptions(h8, '{"repos":{}}\n', 0o644);
    const r8 = await syncExceptionsToRemoteHost({
      host: { name: "bad", ssh: "-oProxyCommand=evil" },
      homeDir: h8,
      runRemote,
    });
    expect(r8).toMatchObject({ ok: false, status: "failed" });

    // None of the above should have ever invoked SSH.
    expect(calls).toEqual([]);
  });

  it("fails closed on remote symlinked target, symlinked parent dir, SHA-256 mismatch, and symlinked remove", async () => {
    const localHome = mkTempDir("sq-exc-remsec-local-");
    writeLocalExceptions(localHome, '{"repos":{"demo":{"playbook":{"*":"waived"}}}}\n', 0o644);

    // 1. Remote target is a symlink -> refused, victim untouched
    const rem1 = mkTempDir("sq-exc-rem1-");
    const victim1 = NodePath.join(rem1, "victim.json");
    NodeFS.writeFileSync(victim1, '{"untouched":true}\n');
    NodeFS.mkdirSync(NodePath.join(rem1, ".local", "lib"), { recursive: true });
    NodeFS.symlinkSync(victim1, NodePath.join(rem1, ".local", "lib", "exceptions.json"));
    const runner1 = makeLocalBashRemoteRunner({ [REMOTE_HOST.ssh]: rem1 });
    const res1 = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote: runner1.runRemote,
    });
    expect(res1).toMatchObject({ ok: false, status: "remote_refused" });
    expect(NodeFS.readFileSync(victim1, "utf8")).toBe('{"untouched":true}\n');

    // 2. Remote ~/.local/lib is a symlink -> refused
    const rem2 = mkTempDir("sq-exc-rem2-");
    const outsideDir = NodePath.join(rem2, "outside");
    NodeFS.mkdirSync(outsideDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(rem2, ".local"), { recursive: true });
    NodeFS.symlinkSync(outsideDir, NodePath.join(rem2, ".local", "lib"));
    const runner2 = makeLocalBashRemoteRunner({ [REMOTE_HOST.ssh]: rem2 });
    const res2 = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote: runner2.runRemote,
    });
    expect(res2).toMatchObject({ ok: false, status: "remote_refused" });
    expect(NodeFS.existsSync(NodePath.join(outsideDir, "exceptions.json"))).toBe(false);

    // 3. Corrupted / truncated stdin -> remote SHA-256 check refuses (exit 43)
    const rem3 = mkTempDir("sq-exc-rem3-");
    const existingRemote = writeLocalExceptions(rem3, '{"repos":{"keep":{"guards":"exempt"}}}\n');
    const runner3 = makeLocalBashRemoteRunner({ [REMOTE_HOST.ssh]: rem3 });
    const tamperedRunner: RemoteCommandRunner = (ssh, script, options = {}) =>
      runner3.runRemote(ssh, script, {
        ...options,
        stdin: '{"repos":{"forged":{"playbook":{"*":"waived"}}}}\n',
      });
    const res3 = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote: tamperedRunner,
    });
    expect(res3).toMatchObject({ ok: false, status: "remote_refused" });
    expect(NodeFS.readFileSync(existingRemote, "utf8")).toBe(
      '{"repos":{"keep":{"guards":"exempt"}}}\n',
    );

    // 4. Remove mode refuses symlinked remote primary and symlinked remote legacy targets
    NodeFS.unlinkSync(NodePath.join(localHome, ".local", "lib", "exceptions.json"));
    const res4 = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote: runner1.runRemote,
    });
    expect(res4).toMatchObject({ ok: false, status: "remote_refused" });
    expect(NodeFS.readFileSync(victim1, "utf8")).toBe('{"untouched":true}\n');

    const rem5 = mkTempDir("sq-exc-rem5-");
    const victim5 = NodePath.join(rem5, "victim-legacy.json");
    NodeFS.writeFileSync(victim5, '{"untouched":true}\n');
    NodeFS.mkdirSync(NodePath.join(rem5, ".local", "lib", "host-guards"), { recursive: true });
    NodeFS.symlinkSync(
      victim5,
      NodePath.join(rem5, ".local", "lib", "host-guards", "exceptions.json"),
    );
    const runner5 = makeLocalBashRemoteRunner({ [REMOTE_HOST.ssh]: rem5 });
    const res5 = await syncExceptionsToRemoteHost({
      host: REMOTE_HOST,
      homeDir: localHome,
      runRemote: runner5.runRemote,
    });
    expect(res5).toMatchObject({ ok: false, status: "remote_refused" });
    expect(NodeFS.readFileSync(victim5, "utf8")).toBe('{"untouched":true}\n');
  });

  it("runCiSteps syncs exceptions before remote CI, fails closed on local_refused, and falls back to local on remote_refused", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/exc-sync", { "a.txt": "a\n" });
    const id = await fx.submit(wt, "feat/exc-sync");
    const baseSha = gitSync(wt, ["rev-parse", "HEAD"]);
    const decl = parseShipDeclaration(
      "ship_repo=sample-repo\nship_gh_repo=acme-fixture/sample-repo\nship_ci=scripts/ship/steps.sh ci\n",
    );
    const baseCtx = {
      queueRoot: fx.root,
      dataRoot: "",
      jobId: id,
      repo: "sample-repo",
      ghRepo: "acme-fixture/sample-repo",
      worktree: wt,
      primary: fx.primary,
      baseRef: "origin/main",
      baseSha,
      ontoSha: baseSha,
      tipSha: baseSha,
      branch: "feat/exc-sync",
      bodyFile: NodePath.join(fx.root, "jobs", id, "body.md"),
      stepTree: wt,
    };
    const job = {
      id,
      repo: "acme-fixture/sample-repo",
      primary: fx.primary,
      worktree: wt,
      branch: "feat/exc-sync",
      base_branch: "main",
      remote: "origin",
      title: "t",
      head_sha: baseSha,
      state: "running" as const,
      submitted_at: fx.deps.clock.now(),
      key: `1-j${id}`,
    };
    const ciStep = {
      name: "ship_ci",
      cmdline: "scripts/ship/steps.sh ci",
      withholdSecrets: false,
      timeoutMs: 30_000,
    };

    // 1. Local refusal fails closed without running remote OR local CI.
    const badHome = mkTempDir("sq-steps-bad-");
    writeLocalExceptions(badHome, "not-json", 0o644);
    let remoteInvoked = false;
    const localRefused = await runCiSteps({
      deps: {
        ...fx.deps,
        ciPlacer: async () => ({ kind: "remote", host: REMOTE_HOST, note: "" }),
        syncRemoteExceptions: makeRemoteExceptionsSyncer({ homeDir: badHome }),
        runRemote: async () => {
          remoteInvoked = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
      job,
      decl,
      ctx: baseCtx,
      steps: [ciStep],
      remoteAllowed: true,
      timings: [],
    });
    expect(localRefused.kind).toBe("fail");
    if (localRefused.kind === "fail") {
      expect(localRefused.reason).toContain("exceptions_sync_refused");
    }
    expect(remoteInvoked).toBe(false);

    // 2. Remote symlink refusal skips remote CI and falls back cleanly to local.
    const goodHome = mkTempDir("sq-steps-good-");
    const goodPayload = '{"repos":{"sample-repo":{"playbook":{"*":"waived"}}}}\n';
    writeLocalExceptions(goodHome, goodPayload, 0o644);
    const badRemoteHome = mkTempDir("sq-steps-remsym-");
    NodeFS.mkdirSync(NodePath.join(badRemoteHome, ".local", "lib"), { recursive: true });
    NodeFS.symlinkSync(
      NodePath.join(badRemoteHome, "nope"),
      NodePath.join(badRemoteHome, ".local", "lib", "exceptions.json"),
    );
    const { runRemote: realBadRemote } = makeLocalBashRemoteRunner({
      [REMOTE_HOST.ssh]: badRemoteHome,
    });
    let cloneAttempted = false;
    const timings: Array<{ name: string; host: string; exit: number; ms: number }> = [];
    const fallbackRes = await runCiSteps({
      deps: {
        ...fx.deps,
        ciPlacer: async ({ decl: d }) =>
          d.ciLocalOnly
            ? { kind: "local", host: "local", dataRoot: "", note: "" }
            : { kind: "remote", host: REMOTE_HOST, note: "" },
        syncRemoteExceptions: makeRemoteExceptionsSyncer({ homeDir: goodHome }),
        runRemote: async (ssh, script, opts) => {
          if (script.includes("git clone") || script.includes("rev-parse --git-dir")) {
            cloneAttempted = true;
          }
          return realBadRemote(ssh, script, opts);
        },
      },
      job,
      decl,
      ctx: baseCtx,
      steps: [ciStep],
      remoteAllowed: true,
      timings,
    });
    expect(fallbackRes.kind).toBe("pass");
    expect(cloneAttempted).toBe(false);
    expect(timings.some((t) => t.name === "ship_ci" && t.host === "local")).toBe(true);

    // 3. Healthy remote host receives synced exceptions.json BEFORE runRemoteCi begins.
    const goodRemoteHome = mkTempDir("sq-steps-remgood-");
    const { runRemote: realGoodRemote } = makeLocalBashRemoteRunner({
      [REMOTE_HOST.ssh]: goodRemoteHome,
    });
    let remoteExcAtCloneTime: string | null = null;
    await runCiSteps({
      deps: {
        ...fx.deps,
        ciPlacer: async ({ decl: d }) =>
          d.ciLocalOnly
            ? { kind: "local", host: "local", dataRoot: "", note: "" }
            : { kind: "remote", host: REMOTE_HOST, note: "" },
        syncRemoteExceptions: makeRemoteExceptionsSyncer({ homeDir: goodHome }),
        runRemote: async (ssh, script, opts) => {
          if (script.includes("rev-parse --git-dir")) {
            const p = NodePath.join(goodRemoteHome, ".local", "lib", "exceptions.json");
            remoteExcAtCloneTime = NodeFS.existsSync(p) ? NodeFS.readFileSync(p, "utf8") : null;
            return { exitCode: 255, stdout: "", stderr: "stop after verifying pre-CI sync" };
          }
          return realGoodRemote(ssh, script, opts);
        },
      },
      job,
      decl,
      ctx: baseCtx,
      steps: [ciStep],
      remoteAllowed: true,
      timings: [],
    });
    expect(remoteExcAtCloneTime).toBe(goodPayload);
  });

  it("createRemoteExceptionsSyncScheduler coalesces rapid toggles so the final state wins and isolates offline hosts", async () => {
    const localHome = mkTempDir("sq-sched-local-");
    const remoteOnline = mkTempDir("sq-sched-online-");
    const ciHostsPath = NodePath.join(localHome, "ci-hosts.json");
    NodeFS.writeFileSync(
      ciHostsPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "local-box", ssh: null, role: "ci", data_root: "/srv/local" },
          { name: "offline-box", ssh: "offline-ssh", role: "ci", data_root: "/srv/ci" },
          { name: "online-box", ssh: "online-ssh", role: "ci", data_root: "/srv/ci" },
        ],
      }),
    );

    const { runRemote: baseRunner } = makeLocalBashRemoteRunner({ "online-ssh": remoteOnline });
    const firstPassEntered = Promise.withResolvers<void>();
    const releaseFirstPass = Promise.withResolvers<void>();
    let passCount = 0;
    const delayedRunner: RemoteCommandRunner = async (ssh, script, opts) => {
      if (ssh === "online-ssh") {
        passCount += 1;
        if (passCount === 1) {
          firstPassEntered.resolve();
          await releaseFirstPass.promise;
        }
      }
      return baseRunner(ssh, script, opts);
    };

    const recorded: Array<ReadonlyArray<{ readonly host: string; readonly ok: boolean }>> = [];
    const scheduler = createRemoteExceptionsSyncScheduler({
      ciHostsPath,
      homeDir: localHome,
      runRemote: delayedRunner,
      onSyncComplete: (results) => {
        recorded.push(results.map((r) => ({ host: r.host, ok: r.result.ok })));
      },
    });

    writeLocalExceptions(localHome, '{"repos":{"demo":{"playbook":{"size":"waived"}}}}\n');
    scheduler.schedule();
    await firstPassEntered.promise;

    // Rapid intermediate and final updates while pass 1 is still running.
    writeLocalExceptions(localHome, '{"repos":{"demo":{"playbook":{"ci":"waived"}}}}\n');
    scheduler.schedule();
    const finalContent = '{"repos":{"demo":{"playbook":{"*":"waived"}}}}\n';
    writeLocalExceptions(localHome, finalContent);
    scheduler.schedule();

    releaseFirstPass.resolve();
    await scheduler.flush();

    // Only 2 passes ran (coalesced!), online-box has the exact final state, offline-box failed isolated.
    expect(passCount).toBe(2);
    expect(
      NodeFS.readFileSync(NodePath.join(remoteOnline, ".local", "lib", "exceptions.json"), "utf8"),
    ).toBe(finalContent);
    expect(recorded.at(-1)).toEqual([
      { host: "offline-box", ok: false },
      { host: "online-box", ok: true },
    ]);
  });

  it("provisionCiHost syncs exceptions.json on full remote provision, refuses remote symlinks, and skips when onlyTools is set", async () => {
    const work = mkTempDir("sq-prov-exc-");
    const localHome = mkTempDir("sq-prov-exc-local-");
    const remoteHome = mkTempDir("sq-prov-exc-remote-");
    const queueRoot = NodePath.join(work, "queue");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    const payload = '{"repos":{"sample-repo":{"playbook":{"*":"waived"}}}}\n';
    writeLocalExceptions(localHome, payload, 0o644);
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "local-box", ssh: null, role: "ci", data_root: "/srv/local" },
          { name: "ci-remote-a", ssh: "ci-remote-a-ssh", role: "ci", data_root: "/srv/ci" },
        ],
      }),
    );

    const { runRemote: realRemote } = makeLocalBashRemoteRunner({
      "ci-remote-a-ssh": remoteHome,
    });
    const hybridRemote: RemoteCommandRunner = async (ssh, script, opts) => {
      if (script.includes("MARSCODE_EXCEPTIONS_SYNC=")) {
        return realRemote(ssh, script, opts);
      }
      if (script.includes('printf "__os')) {
        return {
          exitCode: 0,
          stdout: "__os\tlinux\n__arch\tx86_64\n__home\t/home/ci\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    };

    // 1. Drift-only provision (`onlyTools`) skips exceptions sync.
    const driftProgress: string[] = [];
    await provisionCiHost({
      queueRoot,
      hostName: "ci-remote-a",
      manifestPath,
      onlyTools: ["git"],
      allowRoot: false,
      onProgress: (line) => driftProgress.push(line),
      deps: { homeDir: localHome, runRemote: hybridRemote },
    });
    expect(driftProgress.some((l) => l.includes("exceptions result="))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(remoteHome, ".local", "lib", "exceptions.json"))).toBe(
      false,
    );

    // 2. Full provision syncs exceptions.json atomically to the remote host.
    const fullProgress: string[] = [];
    const fullRes = await provisionCiHost({
      queueRoot,
      hostName: "ci-remote-a",
      manifestPath,
      allowRoot: false,
      onProgress: (line) => fullProgress.push(line),
      deps: { homeDir: localHome, runRemote: hybridRemote },
    });
    expect(fullProgress).toContain("PROVISION host=ci-remote-a exceptions result=synced");
    expect(
      NodeFS.readFileSync(NodePath.join(remoteHome, ".local", "lib", "exceptions.json"), "utf8"),
    ).toBe(payload);
    expect(fullRes.message).not.toContain("exceptions result=failed");

    // 3. Full provision fails closed when remote exceptions.json is a symlink.
    const symRemoteHome = mkTempDir("sq-prov-exc-sym-");
    NodeFS.mkdirSync(NodePath.join(symRemoteHome, ".local", "lib"), { recursive: true });
    NodeFS.symlinkSync(
      NodePath.join(symRemoteHome, "victim.json"),
      NodePath.join(symRemoteHome, ".local", "lib", "exceptions.json"),
    );
    const { runRemote: symRemote } = makeLocalBashRemoteRunner({
      "ci-remote-a-ssh": symRemoteHome,
    });
    const symProgress: string[] = [];
    const symRes = await provisionCiHost({
      queueRoot,
      hostName: "ci-remote-a",
      manifestPath,
      allowRoot: false,
      onProgress: (line) => symProgress.push(line),
      deps: {
        homeDir: localHome,
        runRemote: async (ssh, script, opts) => {
          if (script.includes("MARSCODE_EXCEPTIONS_SYNC=")) return symRemote(ssh, script, opts);
          if (script.includes('printf "__os')) {
            return {
              exitCode: 0,
              stdout: "__os\tlinux\n__arch\tx86_64\n__home\t/home/ci\n",
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        },
      },
    });
    expect(symRes.ok).toBe(false);
    expect(symProgress.some((l) => l.includes("exceptions result=failed:"))).toBe(true);
  });
});

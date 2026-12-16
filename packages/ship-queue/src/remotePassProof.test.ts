// oxlint-disable effecttsgo/node-builtin-import -- Real git/bash verification for remote pass proof capture and pass-record reuse.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { runRemoteCi } from "./ciRemote.ts";
import { parseShipDeclaration } from "./declaration.ts";
import { jobPassRecord, jobPassReuse } from "./jobPassRecords.ts";
import { appendLog, createJob, readLog } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { isProcessAlive } from "./processIdentity.ts";
import {
  buildRemotePassProofScript,
  parseRemotePassProof,
  remotePassProbeScriptFor,
} from "./remotePassProof.ts";
import type { RemoteCommandRunner } from "./sshExec.ts";
import { SELF, sh } from "./testing/shipStepsFixture.ts";
import type { ShipQueueDeps } from "./types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const HOST_LOCAL = NodeOS.hostname().split(".")[0]!;

function mkRemotePassFixture() {
  const tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-rproof-")));
  cleanups.push(() => NodeFS.rmSync(tmp, { recursive: true, force: true }));

  const remoteBare = NodePath.join(tmp, "origin.git");
  NodeFS.mkdirSync(remoteBare, { recursive: true });
  sh(remoteBare, ["init", "-q", "--bare", "-b", "main"]);

  const primary = NodePath.join(tmp, "repo");
  sh(tmp, ["clone", "-q", remoteBare, primary]);
  sh(primary, ["config", "user.name", "Fixture Lane"]);
  sh(primary, ["config", "user.email", "lane@example.invalid"]);
  NodeFS.mkdirSync(NodePath.join(primary, "scripts", "ship"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(primary, "evidence"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(primary, "evidence", "r.txt"), "0\n");
  NodeFS.writeFileSync(
    NodePath.join(primary, ".tree-guard.conf"),
    [
      "base_ref=origin/main",
      "ship_repo=sample-repo",
      "ship_gh_repo=acme-fixture/sample-repo",
      "ship_ci=scripts/ship/ci.sh",
      "ship_pass_record=ci",
      "ship_pass_exclude=evidence/",
      "ship_ci_tool=node",
      "",
    ].join("\n"),
  );
  NodeFS.writeFileSync(
    NodePath.join(primary, "scripts", "ship", "ci.sh"),
    "#!/usr/bin/env bash\necho ok\necho pass-record: complete\n",
    { mode: 0o755 },
  );
  sh(primary, ["add", "-A"]);
  sh(primary, ["commit", "-q", "-m", "base"]);
  sh(primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  const baseSha = sh(primary, ["rev-parse", "HEAD"]);

  const worktree = NodePath.join(tmp, "wt");
  sh(primary, ["worktree", "add", "-q", "-b", "feat/remote-pass", worktree, baseSha]);
  sh(worktree, ["config", "user.name", "Fixture Lane"]);
  sh(worktree, ["config", "user.email", "lane@example.invalid"]);
  NodeFS.writeFileSync(NodePath.join(worktree, "app.ts"), "export const x = 1;\n");
  sh(worktree, ["add", "app.ts"]);
  sh(worktree, ["commit", "-q", "-m", "feat"]);
  const tipSha = sh(worktree, ["rev-parse", "HEAD"]);

  const root = NodePath.join(tmp, "queue");
  const manifest = NodePath.join(tmp, "ci-hosts.json");
  NodeFS.writeFileSync(
    manifest,
    JSON.stringify({
      schema: 1,
      hosts: [
        { name: HOST_LOCAL, ssh: null, role: "ci", data_root: NodePath.join(tmp, "data-local") },
        {
          name: "ci-remote",
          ssh: "ci-remote.example",
          role: "ci",
          data_root: NodePath.join(tmp, "data-remote"),
        },
      ],
      toolchain: {
        node: { version: ">=20", probe: "node -v", install: null, base: true },
      },
    }),
  );

  const decl = parseShipDeclaration(
    NodeFS.readFileSync(NodePath.join(primary, ".tree-guard.conf"), "utf8"),
  );
  const clock = { now: () => "2026-12-04T00:00:00.000Z" };
  const job = createJob(
    root,
    {
      repo: "sample-repo",
      primary,
      worktree,
      branch: "feat/remote-pass",
      base_branch: "main",
      remote: "origin",
      title: "feat: remote pass",
      head_sha: tipSha,
    },
    "Closes #1\n",
    clock,
  ).record;

  const deps: ShipQueueDeps = {
    root,
    run: nodeProcessRunner,
    forge: {} as ShipQueueDeps["forge"],
    guard: { inspect: () => undefined, check: async () => ({ ok: false }) },
    secretScan: async () => [],
    hygieneScan: async () => ({ kind: "skip", log: "" }),
    commentHygieneScan: async () => ({ ok: true }),
    clock,
    isProcessAlive,
    self: SELF,
    watcherWaitMs: 0,
  };

  const bashEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) bashEnv[k] = v;
  }

  return { tmp, primary, worktree, baseSha, tipSha, root, manifest, decl, job, deps, bashEnv };
}

describe("remote pass-record proof and reuse", () => {
  it("buildRemotePassProofScript checks real git HEAD, clean status with passExcludes, and tools", async () => {
    const fx = mkRemotePassFixture();
    const probeScript = [
      'printf "__os\\tlinux\\n"',
      'printf "__arch\\tx86_64\\n"',
      'printf "node\\t24.22.3\\n"',
    ].join("\n");

    const script = buildRemotePassProofScript({
      setup: "",
      worktree: fx.worktree,
      excludes: fx.decl.passExcludes,
      probeScript,
    });

    // Modifications strictly inside excluded path keep clean === true.
    NodeFS.writeFileSync(NodePath.join(fx.worktree, "evidence", "r.txt"), "changed-in-ci\n");
    const cleanRes = await nodeProcessRunner({
      command: "bash",
      args: ["-c", script],
      cwd: fx.tmp,
      env: fx.bashEnv,
    });
    expect(cleanRes.exitCode, cleanRes.stderr).toBe(0);
    expect(parseRemotePassProof(cleanRes.stdout)).toEqual({
      head: fx.tipSha,
      clean: true,
      tools: { __os: "linux", __arch: "x86_64", node: "24.22.3" },
    });

    // Uncommitted file outside excluded path marks clean === false.
    NodeFS.writeFileSync(NodePath.join(fx.worktree, "stray.txt"), "dirty\n");
    const dirtyRes = await nodeProcessRunner({
      command: "bash",
      args: ["-c", script],
      cwd: fx.tmp,
      env: fx.bashEnv,
    });
    expect(parseRemotePassProof(dirtyRes.stdout)).toEqual({
      head: fx.tipSha,
      clean: false,
      tools: { __os: "linux", __arch: "x86_64", node: "24.22.3" },
    });

    expect(parseRemotePassProof("plain stdout without sentinel")).toBeUndefined();
  });

  it("runRemoteCi captures passProof before dropScript releases the remote slot", async () => {
    const fx = mkRemotePassFixture();
    const remoteHome = NodePath.join(fx.tmp, "remote-home");
    const remoteDevDir = NodePath.join(remoteHome, "Dev");
    const remoteClone = NodePath.join(remoteDevDir, "sample-repo");
    const remoteDataRoot = NodePath.join(fx.tmp, "data-remote");
    NodeFS.mkdirSync(remoteDevDir, { recursive: true });
    sh(remoteDevDir, ["clone", "-q", fx.primary, remoteClone]);
    sh(remoteClone, ["checkout", "-q", "--detach", fx.baseSha]);

    const wrappedRun: typeof nodeProcessRunner = (proc) => {
      if (proc.command === "git" && proc.args.includes("push")) {
        return nodeProcessRunner({
          ...proc,
          args: proc.args.map((a) => (a.startsWith("ssh://") ? remoteClone : a)),
        });
      }
      return nodeProcessRunner(proc);
    };
    const mkCtx = (jobId: string, tipSha: string) => ({
      repo: fx.job.repo,
      ghRepo: "acme-fixture/sample-repo",
      branch: fx.job.branch,
      baseRef: "origin/main",
      baseSha: fx.baseSha,
      ontoSha: fx.baseSha,
      tipSha,
      jobId,
      queueRoot: fx.root,
      primary: fx.primary,
      worktree: fx.worktree,
      stepTree: fx.worktree,
      dataRoot: NodePath.join(fx.tmp, "data-local"),
    });
    const probeScript = remotePassProbeScriptFor(fx.decl, {
      manifestPath: fx.manifest,
      env: fx.bashEnv,
    });
    expect(probeScript).toBeDefined();

    const commands: string[] = [];
    const realRemoteRun: RemoteCommandRunner = async (_ssh, script, options) => {
      commands.push(script);
      return nodeProcessRunner({
        command: "bash",
        args: ["-c", script],
        cwd: remoteHome,
        env: { ...fx.bashEnv, HOME: remoteHome },
        stdin: options?.stdin,
      });
    };

    const remoteWt = NodePath.join(
      remoteDataRoot,
      "ci-slots",
      "acme-fixture_sample-repo",
      "slot-0",
    );
    const remoteLease = NodePath.join(
      remoteDataRoot,
      "ci-slots",
      "acme-fixture_sample-repo",
      "slot-0.lease",
    );
    let sawWorktreeDuringStep = false;
    const seenProof = await runRemoteCi({
      host: {
        name: "ci-remote",
        ssh: "ci-remote.example",
        role: "ci",
        data_root: remoteDataRoot,
      },
      decl: fx.decl,
      ctx: mkCtx(fx.job.id, fx.tipSha),
      body: "",
      steps: [
        {
          name: "ship_ci",
          cmdline: "scripts/ship/ci.sh",
          withholdSecrets: false,
          timeoutMs: 60_000,
        },
      ],
      secrets: {},
      passProbeScript: probeScript,
      run: wrappedRun,
      runRemote: realRemoteRun,
      log: (text) => appendLog(fx.root, fx.job.id, text),
      nowMs: () => 1_760_000_000_000,
      onStep: (_step, res) => {
        sawWorktreeDuringStep = NodeFS.existsSync(remoteWt) && NodeFS.existsSync(remoteLease);
        return res.exitCode === 0;
      },
    });

    expect(sawWorktreeDuringStep).toBe(true);
    expect(NodeFS.existsSync(remoteWt)).toBe(true);
    expect(NodeFS.existsSync(remoteLease)).toBe(false);
    expect(seenProof.kind).toBe("ran");
    if (seenProof.kind === "ran") {
      expect(seenProof.passProof?.head).toBe(fx.tipSha);
      expect(seenProof.passProof?.clean).toBe(true);
      expect(seenProof.passProof?.tools.node).toMatch(/^\d+\./);
    }
    const proofIdx = commands.findIndex((c) => c.includes("---SQ-REMOTE-PASS-PROOF---"));
    const dropIdx = commands.findLastIndex(
      (c) => c.includes("release_lease") && c.includes("git update-ref -d"),
    );
    expect(proofIdx).toBeGreaterThan(-1);
    expect(dropIdx).toBeGreaterThan(proofIdx);

    // Failed step stops before proof capture, releases the remote slot lease, and returns no passProof.
    NodeFS.writeFileSync(
      NodePath.join(fx.worktree, "scripts", "ship", "ci.sh"),
      "#!/usr/bin/env bash\necho fail\nexit 1\n",
      { mode: 0o755 },
    );
    sh(fx.worktree, ["add", "scripts/ship/ci.sh"]);
    sh(fx.worktree, ["commit", "-q", "-m", "fail ci"]);
    const failTipSha = sh(fx.worktree, ["rev-parse", "HEAD"]);
    const failJobId = `${fx.job.id}-fail`;
    const failCommands: string[] = [];
    const failedRun = await runRemoteCi({
      host: {
        name: "ci-remote",
        ssh: "ci-remote.example",
        role: "ci",
        data_root: remoteDataRoot,
      },
      decl: fx.decl,
      ctx: mkCtx(failJobId, failTipSha),
      body: "",
      steps: [
        {
          name: "ship_ci",
          cmdline: "scripts/ship/ci.sh",
          withholdSecrets: false,
          timeoutMs: 60_000,
        },
      ],
      secrets: {},
      passProbeScript: probeScript,
      run: wrappedRun,
      runRemote: async (_ssh, script, options) => {
        failCommands.push(script);
        return nodeProcessRunner({
          command: "bash",
          args: ["-c", script],
          cwd: remoteHome,
          env: { ...fx.bashEnv, HOME: remoteHome },
          stdin: options?.stdin,
        });
      },
      log: (text) => appendLog(fx.root, fx.job.id, text),
      nowMs: () => 1_760_000_001_000,
      onStep: (_step, res) => res.exitCode === 0,
    });
    expect(failedRun).toEqual({ kind: "ran" });
    expect(NodeFS.existsSync(remoteLease)).toBe(false);
    expect(failCommands.some((c) => c.includes("---SQ-REMOTE-PASS-PROOF---"))).toBe(false);
  });

  it("jobPassRecord stores a proven remote pass under the remote host and refuses unproven/dirty/moved runs", async () => {
    const fx = mkRemotePassFixture();
    const prevManifestEnv = process.env.SHIP_QUEUE_CI_HOSTS;
    const prevGuardTestEnv = process.env.HOST_GUARDS_TEST;
    process.env.SHIP_QUEUE_CI_HOSTS = fx.manifest;
    process.env.HOST_GUARDS_TEST = "1";
    cleanups.push(() => {
      if (prevManifestEnv === undefined) delete process.env.SHIP_QUEUE_CI_HOSTS;
      else process.env.SHIP_QUEUE_CI_HOSTS = prevManifestEnv;
      if (prevGuardTestEnv === undefined) delete process.env.HOST_GUARDS_TEST;
      else process.env.HOST_GUARDS_TEST = prevGuardTestEnv;
    });

    const baseRef = {
      deps: fx.deps,
      job: fx.job,
      decl: fx.decl,
      stage: "ci" as const,
      onto: fx.baseSha,
      rev: fx.tipSha,
      host: "ci-remote",
      output: "all ok\npass-record: complete\n",
    };

    // Unproven / moved / dirty / missing-tools cases never store a pass record.
    await jobPassRecord(baseRef);
    await jobPassRecord({
      ...baseRef,
      remoteProof: { head: "0".repeat(40), clean: true, tools: { node: "24.22.3" } },
    });
    await jobPassRecord({
      ...baseRef,
      remoteProof: { head: fx.tipSha, clean: false, tools: { node: "24.22.3" } },
    });
    await jobPassRecord({
      ...baseRef,
      remoteProof: { head: fx.tipSha, clean: true, tools: {} },
    });
    expect(NodeFS.existsSync(NodePath.join(fx.root, "pass-records"))).toBe(false);

    const logBefore = readLog(fx.root, fx.job.id);
    expect(logBefore).toContain("did not prove");
    expect(logBefore).toContain("HEAD moved during the run");
    expect(logBefore).toContain("uncommitted files outside the excluded paths");
    expect(logBefore).toContain("cannot probe ci-remote's tools");

    // Proven remote run records under ci-remote and is reused on subsequent jobPassReuse.
    await jobPassRecord({
      ...baseRef,
      remoteProof: {
        head: fx.tipSha,
        clean: true,
        tools: { __os: "linux", __arch: "x86_64", node: "24.22.3" },
      },
    });
    const logAfter = readLog(fx.root, fx.job.id);
    expect(logAfter).toMatch(/pass-record ci: recorded \(ci-remote, tree [0-9a-f]{12}\)/);

    const reused = await jobPassReuse({
      deps: fx.deps,
      job: fx.job,
      decl: fx.decl,
      stage: "ci",
      onto: fx.baseSha,
      rev: fx.tipSha,
    });
    expect(reused).toBe(true);
    expect(readLog(fx.root, fx.job.id)).toMatch(/pass-record ci: reused \(ci-remote, /);
  });
});

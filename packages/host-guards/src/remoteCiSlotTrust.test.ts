// oxlint-disable effecttsgo/node-builtin-import -- Security and behavior tests for remote ship-queue CI slot trust in tree-guard.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { isCleanNonAgentBatchCaller } from "./ciSlotGitOps.ts";
import { loadHostConfig, type HostGuardsConfig } from "./hostConfig.ts";
import type { ProcFsReader, ProcStatMeta } from "./procFs.ts";
import { decideTreeGuard } from "./treeGuard.ts";

const REAL_GIT = "/usr/bin/git";
const NOW_SEC = 1_798_000_000;
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync(REAL_GIT, args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

interface FakeProcEntry {
  readonly ppid: number;
  readonly comm: string;
  readonly exe: string;
  readonly argv: ReadonlyArray<string>;
  readonly uid?: number;
  readonly ttyNr?: number;
  readonly cgroup?: string;
  readonly env?: Readonly<Record<string, string>> | null;
}

function makeBatchProcFs(options?: {
  readonly selfCgroup?: string;
  readonly selfEnv?: Readonly<Record<string, string>> | null;
  readonly ttyNr?: number;
  readonly sshdUid?: number;
  readonly ancestor?: FakeProcEntry;
  readonly uid?: number;
}): ProcFsReader {
  const uid = options?.uid ?? 1000;
  const procs: Record<number, FakeProcEntry> = {
    10: {
      ppid: 1,
      comm: "sshd-session",
      exe: "/usr/sbin/sshd",
      argv: ["sshd: testuser@notty"],
      uid: options?.sshdUid ?? 0,
      ttyNr: 0,
    },
    20: options?.ancestor ?? {
      ppid: 10,
      comm: "bash",
      exe: "/usr/bin/bash",
      argv: ["bash", "-c", "ci-local.sh"],
    },
    30: {
      ppid: 20,
      comm: "node",
      exe: "/usr/bin/node",
      argv: ["node", "/home/testuser/.local/lib/marscode/host-guards/bin.mjs", "tree-check"],
      env: options?.selfEnv === undefined ? { PATH: "/usr/bin:/bin" } : options.selfEnv,
      cgroup:
        options?.selfCgroup ??
        "0::/user.slice/user-1000.slice/user@1000.service/app.slice/sq-ci-4326-1797999900-1958932.scope\n",
      ttyNr: options?.ttyNr ?? 0,
    },
  };
  return {
    hasProc: () => true,
    selfPid: () => 30,
    currentUid: () => uid,
    readText: (filePath) => {
      const m = /^\/proc\/([^/]+)\/(stat|cmdline|environ|cgroup)$/.exec(filePath);
      if (!m) {
        try {
          return NodeFS.readFileSync(filePath, "utf8");
        } catch {
          return null;
        }
      }
      const pid = m[1] === "self" ? 30 : Number.parseInt(m[1]!, 10);
      const entry = procs[pid];
      if (!entry) return null;
      if (m[2] === "stat") {
        const rest = `S ${entry.ppid} ${pid} ${pid} ${entry.ttyNr ?? 0} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 12345`;
        return `${pid} (${entry.comm}) ${rest}\n`;
      }
      if (m[2] === "cmdline") return `${entry.argv.join("\0")}\0`;
      if (m[2] === "environ") {
        if (entry.env === null) return null;
        const env = entry.env ?? { PATH: "/usr/bin:/bin" };
        return Object.entries(env)
          .map(([k, v]) => `${k}=${v}`)
          .join("\0");
      }
      return entry.cgroup ?? "0::/user.slice/user-1000.slice/session-1.scope\n";
    },
    readLink: (filePath) => {
      const m = /^\/proc\/([^/]+)\/exe$/.exec(filePath);
      if (!m) return null;
      const pid = m[1] === "self" ? 30 : Number.parseInt(m[1]!, 10);
      return procs[pid]?.exe ?? null;
    },
    readDir: () => null,
    stat: (filePath): ProcStatMeta | null => {
      const m = /^\/proc\/([^/]+)$/.exec(filePath);
      if (!m) return null;
      const pid = m[1] === "self" ? 30 : Number.parseInt(m[1]!, 10);
      const entry = procs[pid];
      if (!entry) return null;
      return { dev: 1, ino: pid, uid: entry.uid ?? uid, mode: 0o040555, isFile: false };
    },
    lstat: () => null,
    realpath: (p) => p,
    canonicalHome: () => "/home/testuser",
  };
}

function makeFixture(
  root: string,
  opts?: { readonly symlinkDataRoot?: boolean },
): {
  readonly config: HostGuardsConfig;
  readonly primaryDir: string;
  readonly slotWt: string;
  readonly slotLease: string;
  readonly ephWt: string;
  readonly highLoadFile: string;
} {
  const sourceRoot = NodePath.join(root, "Dev");
  const realDataRoot = NodePath.join(root, "srv-ci");
  const queueRoot = NodePath.join(root, "queue");
  const bareDir = NodePath.join(root, "origin.git");
  const primaryDir = NodePath.join(sourceRoot, "sample-repo");
  NodeFS.mkdirSync(sourceRoot, { recursive: true });
  NodeFS.mkdirSync(realDataRoot, { recursive: true });
  NodeFS.mkdirSync(queueRoot, { recursive: true });
  NodeFS.mkdirSync(bareDir, { recursive: true });

  let configuredDataRoot = realDataRoot;
  if (opts?.symlinkDataRoot) {
    configuredDataRoot = NodePath.join(root, "Dev-data");
    NodeFS.symlinkSync(realDataRoot, configuredDataRoot);
  }

  git(bareDir, ["init", "--bare", "-b", "main"]);
  git(root, ["clone", bareDir, primaryDir]);
  NodeFS.writeFileSync(
    NodePath.join(primaryDir, ".tree-guard.conf"),
    "ship_repo=acme-org/sample-repo\nshared_db_run=ci-local.sh\n",
  );
  git(primaryDir, ["add", ".tree-guard.conf"]);
  git(primaryDir, ["commit", "-m", "init"]);
  git(primaryDir, ["push", "-u", "origin", "main"]);
  git(primaryDir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);

  const headSha = git(primaryDir, ["rev-parse", "HEAD"]);
  const slotRoot = NodePath.join(realDataRoot, "ci-slots", "acme-org_sample-repo");
  const slotWt = NodePath.join(slotRoot, "slot-0");
  const slotLease = NodePath.join(slotRoot, "slot-0.lease");
  const ephWt = NodePath.join(realDataRoot, "ci", "acme-org_sample-repo", "4326");
  NodeFS.mkdirSync(slotRoot, { recursive: true });
  NodeFS.mkdirSync(NodePath.dirname(ephWt), { recursive: true });
  git(primaryDir, ["worktree", "add", "--detach", slotWt, headSha]);
  git(primaryDir, ["worktree", "add", "-B", "ship-queue-ci-4326", ephWt, headSha]);
  NodeFS.writeFileSync(slotLease, `4326 ${NOW_SEC - 10}\n`);

  // Advance origin/main so slot worktrees are stale unless trusted as active remote CI.
  NodeFS.writeFileSync(NodePath.join(primaryDir, "upstream.txt"), "new\n");
  git(primaryDir, ["add", "upstream.txt"]);
  git(primaryDir, ["commit", "-m", "advance"]);
  git(primaryDir, ["push", "origin", "main"]);
  git(primaryDir, ["fetch", "origin"]);
  git(primaryDir, ["remote", "set-url", "origin", "https://github.com/acme-org/sample-repo.git"]);

  const highLoadFile = NodePath.join(root, "loadavg");
  NodeFS.writeFileSync(highLoadFile, "13.50 10.00 8.00 2/100 999\n");

  const configPath = NodePath.join(root, "host-guards.json");
  NodeFS.writeFileSync(
    configPath,
    JSON.stringify({
      orgs: ["acme-org"],
      sourceRoot,
      dataRoot: configuredDataRoot,
      queueRoot,
      realGit: REAL_GIT,
    }),
  );
  const config = loadHostConfig({ configPath, homeDir: root });
  return { config, primaryDir, slotWt, slotLease, ephWt, highLoadFile };
}

const VALID_ENV: NodeJS.ProcessEnv = {
  PATH: "/usr/bin:/bin",
  SHIP_QUEUE_CI: "1",
  SHIP_QUEUE_JOB: "4326",
  SHIP_QUEUE_REPO: "acme-org/sample-repo",
};

describe("remote ship-queue CI slot trust in treeGuard", () => {
  it("allows verified slot-0 and ephemeral CI runs under high load, dirty fixtures, and symlinked dataRoot", () => {
    const tmpRoot = NodeFS.existsSync("/tmp") ? "/tmp" : NodeOS.tmpdir();
    const root = NodeFS.mkdtempSync(NodePath.join(tmpRoot, "hg-remci-"));
    tempDirs.push(root);
    const fx = makeFixture(root, { symlinkDataRoot: true });
    const procFs = makeBatchProcFs();

    // Concurrent gate test temp file + stale base + load1=13.5 all pass for verified slot-0 run.
    NodeFS.writeFileSync(NodePath.join(fx.slotWt, "zz-gatetest-sourced.sh"), "echo temp\n");
    const subDir = NodePath.join(fx.slotWt, "apps", "api");
    NodeFS.mkdirSync(subDir, { recursive: true });
    expect(
      decideTreeGuard(
        {
          kind: "auto",
          args: ["./ci-local.sh"],
          cwd: subDir,
          loadavgPath: fx.highLoadFile,
          nowSec: NOW_SEC,
        },
        fx.config,
        VALID_ENV,
        procFs,
      ).verdict,
    ).toBe("allow");

    // Plain SSH session cgroup (hosts without systemd-run --user) also passes when lease + batch match.
    expect(
      decideTreeGuard(
        {
          kind: "gate",
          cwd: fx.slotWt,
          loadavgPath: fx.highLoadFile,
          nowSec: NOW_SEC,
        },
        fx.config,
        VALID_ENV,
        makeBatchProcFs({ selfCgroup: "0::/user.slice/user-1000.slice/session-51408.scope\n" }),
      ).verdict,
    ).toBe("allow");

    // Ephemeral checkout matching jobId and branch passes.
    expect(
      decideTreeGuard(
        {
          kind: "gate",
          cwd: fx.ephWt,
          loadavgPath: fx.highLoadFile,
          nowSec: NOW_SEC,
        },
        fx.config,
        VALID_ENV,
        procFs,
      ).verdict,
    ).toBe("allow");

    // Exported bash functions from parallel CI stages pass tree-guard while staying rejected for
    // default callers (such as git hook overrides).
    const bashFuncEnv = {
      ...VALID_ENV,
      "BASH_FUNC_run_stage%%": "() { echo stage; }",
    };
    const bashFuncProc = makeBatchProcFs({
      selfEnv: {
        PATH: "/usr/bin:/bin",
        "BASH_FUNC_run_stage%%": "() { echo stage; }",
      },
    });
    expect(
      decideTreeGuard(
        { kind: "gate", cwd: fx.slotWt, loadavgPath: fx.highLoadFile, nowSec: NOW_SEC },
        fx.config,
        bashFuncEnv,
        bashFuncProc,
      ).verdict,
    ).toBe("allow");
    expect(isCleanNonAgentBatchCaller(bashFuncEnv, bashFuncProc)).toBe(false);

    // Non-plain jobId verifies hashed sq-ci-<safe>_<sha256_8>- scope prefix.
    const dottedJob = "job-4326.a";
    const digest = NodeCrypto.createHash("sha256").update(dottedJob).digest("hex").slice(0, 8);
    NodeFS.writeFileSync(fx.slotLease, `${dottedJob} ${NOW_SEC - 5}\n`);
    expect(
      decideTreeGuard(
        { kind: "gate", cwd: fx.slotWt, loadavgPath: fx.highLoadFile, nowSec: NOW_SEC },
        fx.config,
        { ...VALID_ENV, SHIP_QUEUE_JOB: dottedJob },
        makeBatchProcFs({
          selfCgroup: `0::/user.slice/user-1000.slice/user@1000.service/app.slice/sq-ci-job_4326_a_${digest}-1797999900-42.scope\n`,
        }),
      ).verdict,
    ).toBe("allow");
  });

  it("fails closed on missing/stale/symlinked leases, mismatched job/repo/scope, agent callers, or unsafe env", () => {
    const tmpRoot = NodeFS.existsSync("/tmp") ? "/tmp" : NodeOS.tmpdir();
    const root = NodeFS.mkdtempSync(NodePath.join(tmpRoot, "hg-remci-deny-"));
    tempDirs.push(root);
    const fx = makeFixture(root);
    const okProc = makeBatchProcFs();
    const check = (
      env: NodeJS.ProcessEnv,
      procFs: ProcFsReader = okProc,
      cwd: string = fx.slotWt,
    ) =>
      decideTreeGuard(
        { kind: "gate", cwd, loadavgPath: fx.highLoadFile, nowSec: NOW_SEC },
        fx.config,
        env,
        procFs,
      ).verdict;

    // Missing or invalid env markers.
    expect(check({ ...VALID_ENV, SHIP_QUEUE_CI: "0" })).toBe("deny");
    expect(check({ ...VALID_ENV, SHIP_QUEUE_JOB: "../4326" })).toBe("deny");
    expect(check({ ...VALID_ENV, SHIP_QUEUE_REPO: "acme-org/other" })).toBe("deny");
    expect(check(VALID_ENV, okProc, fx.primaryDir)).toBe("deny");

    // Lease mismatches: wrong job, expired, future-dated, malformed, symlinked, missing.
    NodeFS.writeFileSync(fx.slotLease, `9999 ${NOW_SEC - 10}\n`);
    expect(check(VALID_ENV)).toBe("deny");
    NodeFS.writeFileSync(fx.slotLease, `4326 ${NOW_SEC - 7200}\n`);
    expect(check(VALID_ENV)).toBe("deny");
    NodeFS.writeFileSync(fx.slotLease, `4326 ${NOW_SEC + 120}\n`);
    expect(check(VALID_ENV)).toBe("deny");
    NodeFS.writeFileSync(fx.slotLease, "4326 not-a-ts\n");
    expect(check(VALID_ENV)).toBe("deny");
    NodeFS.unlinkSync(fx.slotLease);
    expect(check(VALID_ENV)).toBe("deny");
    const realLease = NodePath.join(root, "fake-lease");
    NodeFS.writeFileSync(realLease, `4326 ${NOW_SEC - 5}\n`);
    NodeFS.symlinkSync(realLease, fx.slotLease);
    expect(check(VALID_ENV)).toBe("deny");
    NodeFS.unlinkSync(fx.slotLease);
    NodeFS.writeFileSync(fx.slotLease, `4326 ${NOW_SEC - 5}\n`);

    // Ephemeral directory mismatch and branch mismatch.
    expect(check({ ...VALID_ENV, SHIP_QUEUE_JOB: "4327" }, okProc, fx.ephWt)).toBe("deny");
    git(fx.ephWt, ["checkout", "-B", "ship-queue-ci-other"]);
    expect(check(VALID_ENV, okProc, fx.ephWt)).toBe("deny");
    git(fx.ephWt, ["checkout", "-B", "ship-queue-ci-4326"]);

    // Mismatched and malformed sq-ci scopes.
    expect(
      check(
        VALID_ENV,
        makeBatchProcFs({
          selfCgroup:
            "0::/user.slice/user-1000.slice/user@1000.service/app.slice/sq-ci-9999-1797999900-1.scope\n",
        }),
      ),
    ).toBe("deny");
    expect(
      check(
        VALID_ENV,
        makeBatchProcFs({
          selfCgroup: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/sq-ci-4326-bad\n",
        }),
      ),
    ).toBe("deny");

    // Non-batch / agent / unsafe callers fail closed.
    expect(check(VALID_ENV, makeBatchProcFs({ ttyNr: 34816 }))).toBe("deny");
    expect(check(VALID_ENV, makeBatchProcFs({ sshdUid: 1000 }))).toBe("deny");
    expect(check({ ...VALID_ENV, TERM_PROGRAM: "t3code" })).toBe("deny");
    expect(check({ ...VALID_ENV, NODE_OPTIONS: "--require /tmp/x.js" })).toBe("deny");
    expect(check(VALID_ENV, makeBatchProcFs({ selfEnv: { GIT_DIR: "/tmp/g" } }))).toBe("deny");
    expect(
      check(
        VALID_ENV,
        makeBatchProcFs({
          selfCgroup:
            "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-t3code-agents-abc.slice/t3code-codex-1.scope\n",
        }),
      ),
    ).toBe("deny");
    expect(
      check(
        VALID_ENV,
        makeBatchProcFs({
          ancestor: {
            ppid: 10,
            comm: "tmux",
            exe: "/usr/bin/tmux",
            argv: ["tmux"],
          },
        }),
      ),
    ).toBe("deny");
  });
});

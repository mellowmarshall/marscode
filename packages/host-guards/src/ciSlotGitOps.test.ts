// oxlint-disable effecttsgo/node-builtin-import -- Behavioral and security boundary tests for remote CI slot git hook overrides, scratch GIT_INDEX_FILE, direct ship-queue deploy plumbing, and real git-shim routing.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { runHostGuardCli } from "./cli.ts";
import { decideGit } from "./gitGuard.ts";
import { loadHostConfig, type HostGuardsConfig } from "./hostConfig.ts";
import type { ProcFsReader, ProcStatMeta } from "./procFs.ts";

const PKG_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
const REAL_GIT = "/usr/bin/git";
const SHIM_HEADER = "#!/bin/bash -p\n# MarsCode host `git` shim.\n";
const SHA40_A = "a".repeat(40);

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
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function setupCiRepoFixture(root: string): {
  readonly configPath: string;
  readonly config: HostGuardsConfig;
  readonly sourceRoot: string;
  readonly dataRoot: string;
  readonly queueRoot: string;
  readonly primaryDir: string;
  readonly headSha: string;
  readonly headBlob: string;
} {
  const sourceRoot = NodePath.join(root, "Dev");
  const dataRoot = NodePath.join(root, "data");
  const queueRoot = NodePath.join(root, "queue");
  const bareDir = NodePath.join(root, "origin.git");
  const primaryDir = NodePath.join(sourceRoot, "sample-repo");
  NodeFS.mkdirSync(sourceRoot, { recursive: true });
  NodeFS.mkdirSync(dataRoot, { recursive: true });
  NodeFS.mkdirSync(queueRoot, { recursive: true });
  NodeFS.mkdirSync(bareDir, { recursive: true });

  git(bareDir, ["init", "--bare", "-b", "main"]);
  git(root, ["clone", bareDir, primaryDir]);
  NodeFS.writeFileSync(NodePath.join(primaryDir, "README.md"), "hello\n");
  git(primaryDir, ["add", "README.md"]);
  git(primaryDir, ["commit", "-m", "init"]);
  git(primaryDir, ["push", "-u", "origin", "main"]);
  git(primaryDir, ["remote", "set-url", "origin", "https://github.com/acme-org/sample-repo.git"]);
  git(primaryDir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);

  const headSha = git(primaryDir, ["rev-parse", "HEAD"]);
  const headBlob = git(primaryDir, ["rev-parse", "HEAD:README.md"]);
  git(primaryDir, ["update-ref", "refs/ci/101/active", headSha]);
  git(primaryDir, ["update-ref", "refs/ci/102/active", headSha]);
  git(primaryDir, ["update-ref", "refs/ci/102/steps", headSha]);

  const configPath = NodePath.join(root, "host-guards.json");
  NodeFS.writeFileSync(
    configPath,
    JSON.stringify({
      orgs: ["acme-org"],
      sourceRoot,
      dataRoot,
      queueRoot,
      stateDir: NodePath.join(root, "state"),
      realGit: REAL_GIT,
    }),
  );
  return {
    configPath,
    config: loadHostConfig({ configPath }),
    sourceRoot,
    dataRoot,
    queueRoot,
    primaryDir,
    headSha,
    headBlob,
  };
}

interface FakeProcEntry {
  readonly ppid: number;
  readonly comm: string;
  readonly exe: string;
  readonly argv: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>> | null | undefined;
  readonly cgroup?: string | undefined;
  readonly ttyNr?: number | undefined;
  readonly uid?: number | undefined;
}

function makeFakeProcFs(options: {
  readonly selfPid: number;
  readonly hasProc?: boolean | undefined;
  readonly canonicalHome?: string | undefined;
  readonly files?: Readonly<Record<string, string>> | undefined;
  readonly fileStats?: Readonly<Record<string, ProcStatMeta>> | undefined;
  readonly procs: Readonly<Record<number, FakeProcEntry>>;
}): ProcFsReader {
  const uid = 1000;
  const canonicalHome = options.canonicalHome ?? "/home/testuser";
  const files = options.files ?? {};
  const fileStats = options.fileStats ?? {};
  const resolvePid = (raw: string): number | null => {
    if (raw === "self") return options.selfPid;
    const n = Number.parseInt(raw, 10);
    return Number.isInteger(n) ? n : null;
  };
  return {
    hasProc: () => options.hasProc ?? true,
    selfPid: () => options.selfPid,
    currentUid: () => uid,
    readText: (filePath) => {
      if (filePath in files) return files[filePath]!;
      const m = /^\/proc\/([^/]+)\/(stat|cmdline|environ|cgroup)$/.exec(filePath);
      if (!m) return null;
      const pid = resolvePid(m[1]!);
      if (pid === null) return null;
      const entry = options.procs[pid];
      if (!entry) return null;
      if (m[2] === "stat") {
        return `${pid} (${entry.comm}) S ${entry.ppid} 1 1 ${entry.ttyNr ?? 0} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 12345`;
      }
      if (m[2] === "cmdline") {
        return entry.argv.length > 0 ? `${entry.argv.join("\0")}\0` : "";
      }
      if (m[2] === "environ") {
        if (entry.env === null) return null;
        const kv = Object.entries(entry.env ?? {}).map(([k, v]) => `${k}=${v}`);
        return kv.length > 0 ? `${kv.join("\0")}\0` : "";
      }
      if (m[2] === "cgroup") {
        return entry.cgroup ?? "0::/user.slice/user-1000.slice/session-1.scope\n";
      }
      return null;
    },
    readLink: (linkPath) => {
      const m = /^\/proc\/([^/]+)\/exe$/.exec(linkPath);
      if (!m) return null;
      const pid = resolvePid(m[1]!);
      return pid !== null ? (options.procs[pid]?.exe ?? null) : null;
    },
    readDir: () => null,
    stat: (filePath) => {
      if (filePath in fileStats) return fileStats[filePath]!;
      const procMatch = /^\/proc\/([^/]+)$/.exec(filePath);
      if (procMatch) {
        const pid = resolvePid(procMatch[1]!);
        const entry = pid !== null ? options.procs[pid] : undefined;
        if (!entry) return null;
        return { dev: 1, ino: pid!, uid: entry.uid ?? uid, mode: 0o040555, isFile: false };
      }
      return null;
    },
    lstat: (filePath) => fileStats[filePath] ?? null,
    realpath: (filePath) => filePath,
    canonicalHome: () => canonicalHome,
  };
}

function makeCleanSshBatchProcFs(overrides?: {
  readonly hasProc?: boolean;
  readonly selfEnv?: Readonly<Record<string, string>> | null;
  readonly selfCgroup?: string;
  readonly ttyNr?: number;
  readonly sshdTtyNr?: number;
  readonly sshdUid?: number;
  readonly ancestor?: FakeProcEntry;
}): ProcFsReader {
  const procs: Record<number, FakeProcEntry> = {
    10: {
      ppid: 1,
      comm: "sshd-session",
      exe: "/usr/sbin/sshd",
      argv: ["sshd: testuser@notty"],
      uid: overrides?.sshdUid ?? 0,
      ttyNr: overrides?.sshdTtyNr ?? 0,
    },
    20: overrides?.ancestor ?? {
      ppid: 10,
      comm: "bash",
      exe: "/usr/bin/bash",
      argv: ["bash", "-c", "git worktree add ..."],
    },
    30: {
      ppid: 20,
      comm: "node",
      exe: "/usr/bin/node",
      argv: ["node", "/home/testuser/.local/lib/marscode/host-guards/bin.mjs", "git-check"],
      env: overrides?.selfEnv === undefined ? { PATH: "/usr/bin:/bin" } : overrides.selfEnv,
      cgroup: overrides?.selfCgroup ?? "0::/user.slice/user-1000.slice/session-1.scope\n",
      ttyNr: overrides?.ttyNr ?? 0,
    },
  };
  return makeFakeProcFs({ hasProc: overrides?.hasProc, selfPid: 30, procs });
}

describe("remote CI slot git hook-override allowlist", () => {
  it("allows every remote CI slot-0 and ephemeral command on real git worktrees", async () => {
    const tmpRoot = NodeFS.existsSync("/tmp") ? "/tmp" : NodeOS.tmpdir();
    const dir = NodeFS.mkdtempSync(NodePath.join(tmpRoot, "hg-cislot-"));
    tempDirs.push(dir);
    const fx = setupCiRepoFixture(dir);
    const procFs = makeCleanSshBatchProcFs();
    const batchEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: "/home/testuser" };

    const slotWt = NodePath.join(fx.dataRoot, "ci-slots", "acme-org_sample-repo", "slot-0");
    const ephWt = NodePath.join(fx.dataRoot, "ci", "acme-org_sample-repo", "102");
    NodeFS.mkdirSync(NodePath.dirname(slotWt), { recursive: true });
    NodeFS.mkdirSync(NodePath.dirname(ephWt), { recursive: true });

    const assertAllowed = (args: ReadonlyArray<string>, cwd: string) => {
      const res = decideGit(args, batchEnv, cwd, fx.config, { procFs });
      expect(res.verdict, `${args.join(" ")} -> ${res.verdict === "deny" ? res.reason : ""}`).toBe(
        "allow",
      );
    };

    // 1. slot-0 creation (`worktree add --no-checkout`) + real git execution
    const slotAdd = [
      "-c",
      "core.hooksPath=/dev/null",
      "worktree",
      "add",
      "-q",
      "-f",
      "--detach",
      "--no-checkout",
      slotWt,
      "refs/ci/101/active",
    ];
    assertAllowed(slotAdd, fx.primaryDir);
    git(fx.primaryDir, slotAdd);

    // 2. slot-0 reuse checkout, reset --hard, clean -ffdx, and archive
    const slotCheckout = [
      "-C",
      slotWt,
      "-c",
      "core.hooksPath=/dev/null",
      "checkout",
      "-q",
      "--force",
      "--detach",
      "refs/ci/101/active",
    ];
    assertAllowed(slotCheckout, fx.primaryDir);
    git(fx.primaryDir, slotCheckout);

    const slotReset = [
      "-c",
      "core.hooksPath=/dev/null",
      "reset",
      "-q",
      "--hard",
      "--no-recurse-submodules",
    ];
    assertAllowed(slotReset, slotWt);
    git(slotWt, slotReset);

    const slotClean = ["-c", "core.hooksPath=/dev/null", "clean", "-ffdx"];
    assertAllowed(slotClean, slotWt);
    git(slotWt, slotClean);

    assertAllowed(["-c", "core.hooksPath=/dev/null", "archive", "HEAD"], fx.primaryDir);

    // 3. ephemeral slot create, reset, worktree remove, prune, branch -D, update-ref -d
    const ephAdd = [
      "-c",
      "core.hooksPath=/dev/null",
      "worktree",
      "add",
      "-q",
      "-f",
      "--no-checkout",
      "-B",
      "ship-queue-ci-102",
      ephWt,
      "refs/ci/102/active",
    ];
    assertAllowed(ephAdd, fx.primaryDir);
    git(fx.primaryDir, ephAdd);
    assertAllowed(slotReset, ephWt);
    git(ephWt, slotReset);
    assertAllowed(
      ["-c", "core.hooksPath=/dev/null", "worktree", "remove", "--force", ephWt],
      fx.primaryDir,
    );
    git(fx.primaryDir, ["-c", "core.hooksPath=/dev/null", "worktree", "remove", "--force", ephWt]);
    assertAllowed(["-c", "core.hooksPath=/dev/null", "worktree", "prune"], fx.primaryDir);
    assertAllowed(
      ["-c", "core.hooksPath=/dev/null", "branch", "-D", "-q", "ship-queue-ci-102"],
      fx.primaryDir,
    );
    git(fx.primaryDir, [
      "-c",
      "core.hooksPath=/dev/null",
      "branch",
      "-D",
      "-q",
      "ship-queue-ci-102",
    ]);
    assertAllowed(
      ["-c", "core.hooksPath=/dev/null", "update-ref", "-d", "refs/ci/102/active"],
      fx.primaryDir,
    );

    // 4. real CLI runHostGuardCli with clean batch ProcFs returns 0
    const out: string[] = [];
    const err: string[] = [];
    const cliCode = await runHostGuardCli(
      [
        "git-check",
        "--",
        "-c",
        "core.hooksPath=/dev/null",
        "reset",
        "-q",
        "--hard",
        "--no-recurse-submodules",
      ],
      {
        cwd: slotWt,
        env: batchEnv,
        procFs,
        configPath: fx.configPath,
        out: (s) => out.push(s),
        err: (s) => err.push(s),
      },
    );
    expect(cliCode, err.join("\n")).toBe(0);
  });

  it("allows worktree list and /tmp scratch GIT_INDEX_FILE update-index, while rejecting relative/symlink/repo indexes", () => {
    const tmpRoot = NodeFS.existsSync("/tmp") ? "/tmp" : NodeOS.tmpdir();
    const dir = NodeFS.mkdtempSync(NodePath.join(tmpRoot, "hg-scratch-idx-"));
    tempDirs.push(dir);
    const fx = setupCiRepoFixture(dir);
    const agentEnv: NodeJS.ProcessEnv = { CLAUDECODE: "1", PATH: "/usr/bin:/bin" };

    expect(
      decideGit(
        ["-c", "core.hooksPath=/dev/null", "worktree", "list", "--porcelain"],
        agentEnv,
        fx.primaryDir,
        fx.config,
      ).verdict,
    ).toBe("allow");

    const scratchIdx = NodePath.join(dir, "scratch.index");
    expect(
      decideGit(
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-index",
          "--add",
          "--cacheinfo",
          `100644,${fx.headBlob},README.md`,
        ],
        { ...agentEnv, GIT_INDEX_FILE: scratchIdx },
        fx.primaryDir,
        fx.config,
      ).verdict,
    ).toBe("allow");

    // Relative path, symlink escape, dangling parent symlink, separate GIT_DIR, and real repo index MUST be refused.
    const symlinkIdx = NodePath.join(dir, "link.index");
    NodeFS.symlinkSync(NodePath.join(fx.primaryDir, ".git", "index"), symlinkIdx);
    const danglingParent = NodePath.join(dir, "dangling-dir");
    NodeFS.symlinkSync(NodePath.join(dir, "missing-target"), danglingParent);
    const separateGitDir = NodePath.join(dir, "alt-git-dir");
    git(fx.primaryDir, ["rev-parse", "--git-dir"]);
    NodeFS.mkdirSync(separateGitDir, { recursive: true });
    for (const badIdx of [
      "tmp/relative.index",
      symlinkIdx,
      NodePath.join(danglingParent, "scratch.index"),
      NodePath.join(fx.primaryDir, ".git", "index"),
      NodePath.join(fx.primaryDir, "repo-scratch.index"),
      undefined,
    ]) {
      const env = badIdx === undefined ? agentEnv : { ...agentEnv, GIT_INDEX_FILE: badIdx };
      const res = decideGit(
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-index",
          "--add",
          "--cacheinfo",
          `100644,${fx.headBlob},README.md`,
        ],
        env,
        fx.primaryDir,
        fx.config,
      );
      expect(res.verdict, `index=${String(badIdx)}`).toBe("deny");
    }
    // Separate GIT_DIR under /tmp (without a `.git` path segment) also cannot receive scratch GIT_INDEX_FILE writes.
    const sepRepo = NodePath.join(dir, "sep-wt");
    NodeFS.mkdirSync(sepRepo, { recursive: true });
    git(fx.primaryDir, ["--git-dir", separateGitDir, "init"]);
    git(separateGitDir, [
      "config",
      "remote.origin.url",
      "https://github.com/acme-org/sample-repo.git",
    ]);
    expect(
      decideGit(
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-index",
          "--add",
          "--cacheinfo",
          `100644,${fx.headBlob},README.md`,
        ],
        {
          ...agentEnv,
          GIT_DIR: separateGitDir,
          GIT_WORK_TREE: sepRepo,
          GIT_INDEX_FILE: NodePath.join(separateGitDir, "alt.index"),
        },
        sepRepo,
        fx.config,
      ).verdict,
    ).toBe("deny");
  });

  it("refuses hook-overridden commit/push/rebase/config, agent callers, custom hooksPath, symlinks, and path/ref escapes", async () => {
    const tmpRoot = NodeFS.existsSync("/tmp") ? "/tmp" : NodeOS.tmpdir();
    const dir = NodeFS.mkdtempSync(NodePath.join(tmpRoot, "hg-cislot-deny-"));
    tempDirs.push(dir);
    const fx = setupCiRepoFixture(dir);
    const slotWt = NodePath.join(fx.dataRoot, "ci-slots", "acme-org_sample-repo", "slot-0");
    NodeFS.mkdirSync(NodePath.dirname(slotWt), { recursive: true });
    git(fx.primaryDir, ["worktree", "add", "-q", "-f", "--detach", slotWt, fx.headSha]);

    const cleanProcFs = makeCleanSshBatchProcFs();
    const cleanEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: "/home/testuser" };

    // Mutating / hook-bearing subcommands inside slot-0 MUST remain refused.
    for (const badArgs of [
      ["-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "x"],
      ["-c", "core.hooksPath=/dev/null", "push", "origin", "HEAD"],
      ["-c", "core.hooksPath=/dev/null", "rebase", "origin/main"],
      ["-c", "core.hooksPath=/dev/null", "merge", "origin/main"],
      ["-c", "core.hooksPath=/dev/null", "pull"],
      ["-c", "core.hooksPath=/dev/null", "cherry-pick", fx.headSha],
      ["-c", "core.hooksPath=/dev/null", "revert", "--no-edit", fx.headSha],
      ["-c", "core.hooksPath=/dev/null", "am"],
      ["-c", "core.hooksPath=/dev/null", "config", "core.hooksPath", "/tmp/evil"],
    ]) {
      const res = decideGit(badArgs, cleanEnv, slotWt, fx.config, { procFs: cleanProcFs });
      expect(res.verdict, badArgs.join(" ")).toBe("deny");
    }

    // Non-/dev/null hooksPath MUST be refused.
    const customHooks = decideGit(
      [
        "-c",
        "core.hooksPath=/tmp/evil-hooks",
        "worktree",
        "add",
        "-d",
        "--no-checkout",
        slotWt,
        "refs/ci/101/active",
      ],
      cleanEnv,
      fx.primaryDir,
      fx.config,
      { procFs: cleanProcFs },
    );
    expect(customHooks.verdict).toBe("deny");

    // Agent envs, cgroups, agent ancestors, TTY, and unsafe injection vars MUST be refused.
    const slotReset = [
      "-c",
      "core.hooksPath=/dev/null",
      "reset",
      "-q",
      "--hard",
      "--no-recurse-submodules",
    ];
    for (const badCase of [
      { label: "CLAUDECODE", env: { ...cleanEnv, CLAUDECODE: "1" }, procFs: cleanProcFs },
      {
        label: "T3CODE_THREAD_ID",
        env: { ...cleanEnv, T3CODE_THREAD_ID: "thread-1" },
        procFs: cleanProcFs,
      },
      { label: "TERM_PROGRAM", env: { ...cleanEnv, TERM_PROGRAM: "t3code" }, procFs: cleanProcFs },
      {
        label: "NODE_OPTIONS",
        env: { ...cleanEnv, NODE_OPTIONS: "--require=/tmp/e.js" },
        procFs: cleanProcFs,
      },
      { label: "LD_PRELOAD", env: { ...cleanEnv, LD_PRELOAD: "/tmp/e.so" }, procFs: cleanProcFs },
      {
        label: "T3_WORKTREE_ROOT",
        env: { ...cleanEnv, T3_WORKTREE_ROOT: "/tmp/w" },
        procFs: cleanProcFs,
      },
      {
        label: "agent-cgroup",
        env: cleanEnv,
        procFs: makeCleanSshBatchProcFs({
          selfCgroup:
            "0::/user.slice/user-1000.slice/app-t3code-agents-1.slice/t3code-codex-a.scope\n",
        }),
      },
      {
        label: "transient-scope",
        env: cleanEnv,
        procFs: makeCleanSshBatchProcFs({
          selfCgroup: "0::/user.slice/user-1000.slice/app.slice/run-r123.scope\n",
        }),
      },
      {
        label: "agent-ancestor",
        env: cleanEnv,
        procFs: makeCleanSshBatchProcFs({
          ancestor: { ppid: 10, comm: "claude", exe: "/usr/local/bin/claude", argv: ["claude"] },
        }),
      },
      {
        label: "tmux-ancestor",
        env: cleanEnv,
        procFs: makeCleanSshBatchProcFs({
          ancestor: { ppid: 10, comm: "tmux", exe: "/usr/bin/tmux", argv: ["tmux"] },
        }),
      },
      {
        label: "systemd-user-service",
        env: cleanEnv,
        procFs: makeCleanSshBatchProcFs({
          selfCgroup: "0::/user.slice/user-1000.slice/user@1000.service/app.slice/custom.service\n",
        }),
      },
      {
        label: "non-sshd-detached",
        env: cleanEnv,
        procFs: makeCleanSshBatchProcFs({
          ancestor: { ppid: 1, comm: "bash", exe: "/usr/bin/bash", argv: ["bash"] },
        }),
      },
      {
        label: "sshd-with-tty",
        env: cleanEnv,
        procFs: makeCleanSshBatchProcFs({ sshdTtyNr: 34816 }),
      },
      {
        label: "non-proc-host",
        env: cleanEnv,
        procFs: makeCleanSshBatchProcFs({ hasProc: false }),
      },
      {
        label: "GIT_INDEX_FILE-in-slot",
        env: { ...cleanEnv, GIT_INDEX_FILE: NodePath.join(fx.primaryDir, ".git", "index") },
        procFs: cleanProcFs,
      },
      {
        label: "GIT_CONFIG_COUNT-in-slot",
        env: {
          ...cleanEnv,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.fsmonitor",
          GIT_CONFIG_VALUE_0: "/tmp/e.sh",
        },
        procFs: cleanProcFs,
      },
      {
        label: "GIT_CONFIG_PARAMETERS-in-slot",
        env: { ...cleanEnv, GIT_CONFIG_PARAMETERS: "'core.sshCommand=/tmp/e.sh'" },
        procFs: cleanProcFs,
      },
      { label: "tty", env: cleanEnv, procFs: makeCleanSshBatchProcFs({ ttyNr: 34816 }) },
    ]) {
      const res = decideGit(slotReset, badCase.env, slotWt, fx.config, { procFs: badCase.procFs });
      expect(res.verdict, badCase.label).toBe("deny");
    }
    expect(
      decideGit(
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.sshCommand=/tmp/e.sh",
          "reset",
          "-q",
          "--hard",
          "--no-recurse-submodules",
        ],
        cleanEnv,
        slotWt,
        fx.config,
        { procFs: cleanProcFs },
      ).verdict,
    ).toBe("deny");
    const leafSlotAlias = NodePath.join(dir, "leaf-slot-alias");
    NodeFS.symlinkSync(slotWt, leafSlotAlias);
    expect(
      decideGit(
        ["-c", "core.hooksPath=/dev/null", "worktree", "remove", "--force", leafSlotAlias],
        cleanEnv,
        fx.primaryDir,
        fx.config,
        { procFs: cleanProcFs },
      ).verdict,
    ).toBe("deny");

    // Path, symlink, slug, ref, and jobId mismatches MUST be refused.
    const symlinkSlots = NodePath.join(fx.dataRoot, "ci-slots", "other-org_sample-repo");
    NodeFS.mkdirSync(symlinkSlots, { recursive: true });
    const symlinkSlot0 = NodePath.join(fx.dataRoot, "ci-slots", "acme-org_sample-repo", "sym-wt");
    NodeFS.symlinkSync(fx.primaryDir, symlinkSlot0);
    const badEscapeRoot = NodePath.join(dir, "outside");
    NodeFS.mkdirSync(badEscapeRoot, { recursive: true });
    const evilSlotsParent = NodePath.join(dir, "evil-slots");
    NodeFS.symlinkSync(badEscapeRoot, evilSlotsParent);

    for (const [label, args, cwd] of [
      [
        "wrong-slug",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--detach",
          "--no-checkout",
          NodePath.join(fx.dataRoot, "ci-slots", "other-org_other-repo", "slot-0"),
          "refs/ci/101/active",
        ],
        fx.primaryDir,
      ],
      [
        "outside-dataRoot",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--detach",
          "--no-checkout",
          NodePath.join(dir, "outside-wt"),
          "refs/ci/101/active",
        ],
        fx.primaryDir,
      ],
      [
        "missing-no-checkout",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--detach",
          slotWt,
          "refs/ci/101/active",
        ],
        fx.primaryDir,
      ],
      [
        "non-ci-ref",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--detach",
          "--no-checkout",
          slotWt,
          "HEAD",
        ],
        fx.primaryDir,
      ],
      [
        "jobId-mismatch",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--no-checkout",
          "-B",
          "ship-queue-ci-999",
          NodePath.join(fx.dataRoot, "ci", "acme-org_sample-repo", "102"),
          "refs/ci/102/active",
        ],
        fx.primaryDir,
      ],
      [
        "primary-reset",
        ["-c", "core.hooksPath=/dev/null", "reset", "-q", "--hard", "--no-recurse-submodules"],
        fx.primaryDir,
      ],
      [
        "primary-checkout",
        ["-c", "core.hooksPath=/dev/null", "checkout", "--force", "--detach", "refs/ci/101/active"],
        fx.primaryDir,
      ],
      [
        "symlink-target",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--detach",
          "--no-checkout",
          NodePath.join(evilSlotsParent, "acme-org_sample-repo", "slot-0"),
          "refs/ci/101/active",
        ],
        fx.primaryDir,
      ],
    ] as const) {
      const res = decideGit(args, cleanEnv, cwd, fx.config, { procFs: cleanProcFs });
      expect(res.verdict, label).toBe("deny");
    }

    // CLI exits REFUSED_EXIT_CODE (2) for commit in slot-0
    const refusedCode = await runHostGuardCli(
      ["git-check", "--", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "bad"],
      {
        cwd: slotWt,
        env: cleanEnv,
        procFs: cleanProcFs,
        configPath: fx.configPath,
        out: () => {},
        err: () => {},
      },
    );
    expect(refusedCode).toBe(2);
  });

  it("allows direct installed ship-queue deploy plumbing (0 or 1 shim hop) and denies grandchild deploy scripts", () => {
    const tmpRoot = NodeFS.existsSync("/tmp") ? "/tmp" : NodeOS.tmpdir();
    const dir = NodeFS.mkdtempSync(NodePath.join(tmpRoot, "hg-deploy-"));
    tempDirs.push(dir);
    const fx = setupCiRepoFixture(dir);
    const deployTree = NodePath.join(
      fx.queueRoot,
      "repos",
      "acme-org",
      "sample-repo",
      "deploy-tree",
    );
    const shortDeployTree = NodePath.join(fx.queueRoot, "repos", "sample-repo", "deploy-tree");
    NodeFS.mkdirSync(NodePath.dirname(deployTree), { recursive: true });
    git(fx.primaryDir, ["worktree", "add", "--detach", "--force", deployTree, fx.headSha]);

    const nodeBin = "/usr/bin/node";
    const wrapper = "/home/testuser/.local/bin/ship-queue";
    const installedScript = "/home/testuser/.local/lib/marscode-tools/ship-queue/dist/bin.mjs";
    const stagedEntry = NodePath.join(fx.queueRoot, "versions", "v-1", "bin.mjs");
    const pointer = JSON.stringify({ version: "v-1", entryPath: stagedEntry });
    const shimPath = "/home/testuser/.local/bin/git";

    const makeDeployProcFs = (
      mode: "direct" | "one-shim" | "grandchild" | "wrong-sub" | "bad-env",
    ) => {
      const files: Record<string, string> = {
        [wrapper]: `#!/bin/sh\nnode_bin='${nodeBin}'\nexec "$node_bin" '${installedScript}' "$@"\n`,
        [NodePath.join(fx.queueRoot, "versions", "current.json")]: pointer,
        [installedScript]: "// staged ship-queue bundle v1\n",
        [stagedEntry]: "// staged ship-queue bundle v1\n",
        [shimPath]: SHIM_HEADER,
      };
      const fileStats: Record<string, ProcStatMeta> = {
        "/usr/bin/bash": { dev: 1, ino: 99, uid: 0, mode: 0o100755, isFile: true },
        [wrapper]: { dev: 1, ino: 100, uid: 1000, mode: 0o100755, isFile: true },
        [shimPath]: { dev: 1, ino: 101, uid: 1000, mode: 0o100755, isFile: true },
      };
      const sub = mode === "wrong-sub" ? "submit" : "deploy";
      const procs: Record<number, FakeProcEntry> = {
        1: { ppid: 0, comm: "systemd", exe: "/sbin/init", argv: ["init"] },
        50: {
          ppid: 1,
          comm: "node",
          exe: nodeBin,
          argv: ["node", installedScript, sub, "sample-repo"],
          env: mode === "bad-env" ? { NODE_OPTIONS: "--require=/tmp/x.js" } : { PATH: "/usr/bin" },
        },
        60: {
          ppid: 50,
          comm: "bash",
          exe: "/usr/bin/bash",
          argv: ["bash", "-p", shimPath, "-c", "core.hooksPath=/dev/null", "fetch", "-q", "origin"],
          env: { PATH: "/usr/bin" },
        },
        70: {
          ppid: 50,
          comm: "bash",
          exe: "/usr/bin/bash",
          argv: ["bash", "scripts/ship/deploy.sh"],
          env: { PATH: "/usr/bin" },
        },
        90: {
          ppid:
            mode === "direct" || mode === "wrong-sub" || mode === "bad-env"
              ? 50
              : mode === "one-shim"
                ? 60
                : 70,
          comm: "node",
          exe: nodeBin,
          argv: ["node", "/home/testuser/.local/lib/marscode/host-guards/bin.mjs", "git-check"],
          env: { PATH: "/usr/bin" },
        },
      };
      return makeFakeProcFs({ selfPid: 90, files, fileStats, procs });
    };

    const deployEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin", HOME: "/home/testuser" };
    for (const mode of ["direct", "one-shim"] as const) {
      const procFs = makeDeployProcFs(mode);
      expect(
        decideGit(
          ["-c", "core.hooksPath=/dev/null", "fetch", "-q", "origin"],
          deployEnv,
          fx.primaryDir,
          fx.config,
          {
            procFs,
          },
        ).verdict,
      ).toBe("allow");
      expect(
        decideGit(
          ["-c", "core.hooksPath=/dev/null", "worktree", "prune"],
          deployEnv,
          fx.primaryDir,
          fx.config,
          {
            procFs,
          },
        ).verdict,
      ).toBe("allow");
      expect(
        decideGit(
          [
            "-c",
            "core.hooksPath=/dev/null",
            "worktree",
            "add",
            "--detach",
            "--force",
            deployTree,
            fx.headSha,
          ],
          deployEnv,
          fx.primaryDir,
          fx.config,
          { procFs },
        ).verdict,
      ).toBe("allow");
      expect(
        decideGit(
          ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--force", fx.headSha],
          deployEnv,
          deployTree,
          fx.config,
          { procFs },
        ).verdict,
      ).toBe("allow");
      expect(
        decideGit(
          ["-c", "core.hooksPath=/dev/null", "clean", "-fdx", "-e", "node_modules"],
          deployEnv,
          deployTree,
          fx.config,
          { procFs },
        ).verdict,
      ).toBe("allow");
    }

    // Also allow 3-segment `<queueRoot>/repos/<repo>/deploy-tree` validation on worktree add.
    expect(
      decideGit(
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--detach",
          "--force",
          shortDeployTree,
          fx.headSha,
        ],
        deployEnv,
        fx.primaryDir,
        fx.config,
        { procFs: makeDeployProcFs("direct") },
      ).verdict,
    ).toBe("allow");

    // Grandchild deploy script, wrong subcommand, bad env, mutating git ops, and wrong target path MUST fail.
    for (const [label, args, cwd, mode] of [
      [
        "grandchild",
        ["-c", "core.hooksPath=/dev/null", "fetch", "-q", "origin"],
        fx.primaryDir,
        "grandchild",
      ],
      [
        "wrong-subcommand",
        ["-c", "core.hooksPath=/dev/null", "fetch", "-q", "origin"],
        fx.primaryDir,
        "wrong-sub",
      ],
      [
        "unsafe-env",
        ["-c", "core.hooksPath=/dev/null", "fetch", "-q", "origin"],
        fx.primaryDir,
        "bad-env",
      ],
      [
        "commit-denied",
        ["-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "x"],
        deployTree,
        "direct",
      ],
      [
        "wrong-tree",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--detach",
          NodePath.join(dir, "other"),
          SHA40_A,
        ],
        fx.primaryDir,
        "direct",
      ],
      [
        "deploy-wrong-slug",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--detach",
          "--force",
          NodePath.join(fx.queueRoot, "repos", "other-org", "other-repo", "deploy-tree"),
          fx.headSha,
        ],
        fx.primaryDir,
        "direct",
      ],
      [
        "deploy-non-sha40",
        ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--force", "main"],
        deployTree,
        "direct",
      ],
      [
        "deploy-ssh-config-smuggle",
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.sshCommand=/tmp/e.sh",
          "fetch",
          "-q",
          "origin",
        ],
        fx.primaryDir,
        "direct",
      ],
    ] as const) {
      expect(
        decideGit(args, deployEnv, cwd, fx.config, { procFs: makeDeployProcFs(mode) }).verdict,
        label,
      ).toBe("deny");
    }
    const leafDeployAlias = NodePath.join(dir, "leaf-deploy-alias");
    NodeFS.symlinkSync(deployTree, leafDeployAlias);
    expect(
      decideGit(
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--detach",
          "--force",
          leafDeployAlias,
          fx.headSha,
        ],
        deployEnv,
        fx.primaryDir,
        fx.config,
        { procFs: makeDeployProcFs("direct") },
      ).verdict,
    ).toBe("deny");
    expect(
      decideGit(
        ["-c", "core.hooksPath=/dev/null", "fetch", "-q", "origin"],
        { ...deployEnv, SHIP_QUEUE_JOB: "deploy" },
        fx.primaryDir,
        fx.config,
        { procFs: makeDeployProcFs("one-shim") },
      ).verdict,
    ).toBe("deny");
    expect(
      decideGit(
        ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--force", fx.headSha],
        { ...deployEnv, GIT_INDEX_FILE: NodePath.join(fx.primaryDir, ".git", "index") },
        deployTree,
        fx.config,
        { procFs: makeDeployProcFs("direct") },
      ).verdict,
    ).toBe("deny");
  });

  it("routes remote CI worktree, checkout, reset, worktree list, and commit through real git-shim.sh to marscode-host-guard", () => {
    const tmpRoot = NodeFS.existsSync("/tmp") ? "/tmp" : NodeOS.tmpdir();
    const dir = NodeFS.mkdtempSync(NodePath.join(tmpRoot, "hg-cishim-"));
    tempDirs.push(dir);
    const fx = setupCiRepoFixture(dir);
    const slotWt = NodePath.join(fx.dataRoot, "ci-slots", "acme-org_sample-repo", "slot-0");
    NodeFS.mkdirSync(NodePath.dirname(slotWt), { recursive: true });
    git(fx.primaryDir, ["worktree", "add", "-q", "-f", "--detach", slotWt, fx.headSha]);

    const binDir = NodePath.join(dir, "bin");
    NodeFS.mkdirSync(binDir, { recursive: true });
    const guardLog = NodePath.join(dir, "guard.log");
    const fakeGuard = NodePath.join(binDir, "marscode-host-guard");
    NodeFS.writeFileSync(fakeGuard, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${guardLog}'\nexit 0\n`, {
      mode: 0o755,
    });
    const renderedShim = NodePath.join(binDir, "git");
    const shimSrc = NodeFS.readFileSync(NodePath.join(PKG_ROOT, "shims", "git-shim.sh"), "utf8");
    NodeFS.writeFileSync(
      renderedShim,
      shimSrc
        .replaceAll("@REAL_GIT@", REAL_GIT)
        .replaceAll("@HOST_GUARD@", fakeGuard)
        .replaceAll("@SHIM_DEPTH@", NodePath.join(PKG_ROOT, "shims", "shim-depth.sh")),
      { mode: 0o755 },
    );

    const runShim = (args: ReadonlyArray<string>, cwd: string) =>
      NodeChildProcess.spawnSync(renderedShim, [...args], {
        cwd,
        encoding: "utf8",
        env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: dir },
      });

    expect(
      runShim(["-c", "core.hooksPath=/dev/null", "worktree", "list", "--porcelain"], fx.primaryDir)
        .status,
    ).toBe(0);
    expect(
      runShim(
        [
          "-c",
          "core.hooksPath=/dev/null",
          "checkout",
          "-q",
          "--force",
          "--detach",
          "refs/ci/101/active",
        ],
        slotWt,
      ).status,
    ).toBe(0);
    expect(
      runShim(
        ["-c", "core.hooksPath=/dev/null", "reset", "-q", "--hard", "--no-recurse-submodules"],
        slotWt,
      ).status,
    ).toBe(0);

    const logged = NodeFS.readFileSync(guardLog, "utf8").trim().split("\n");
    expect(logged.some((l) => l.includes("worktree list --porcelain"))).toBe(true);
    expect(logged.some((l) => l.includes("checkout -q --force --detach refs/ci/101/active"))).toBe(
      true,
    );
    expect(logged.some((l) => l.includes("reset -q --hard --no-recurse-submodules"))).toBe(true);

    // Real `runHostGuardCli` subprocess behind real `git-shim.sh` refuses agent-env hook override (exit 2)
    // and permits `-c core.hooksPath=/dev/null worktree list --porcelain` (exit 0).
    const realGuardWrapper = NodePath.join(binDir, "real-host-guard");
    const cliHref = NodeURL.pathToFileURL(NodePath.join(PKG_ROOT, "src", "cli.ts")).href;
    NodeFS.writeFileSync(
      realGuardWrapper,
      [
        `#!${process.execPath}`,
        `import { runHostGuardCli } from ${JSON.stringify(cliHref)};`,
        "const code = await runHostGuardCli(process.argv.slice(2), {",
        "  cwd: process.cwd(),",
        "  env: process.env,",
        `  configPath: ${JSON.stringify(fx.configPath)},`,
        "  out: (s) => process.stdout.write(`${s}\\n`),",
        "  err: (s) => process.stderr.write(`${s}\\n`),",
        "});",
        "process.exit(code);",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const realShim = NodePath.join(binDir, "git-real");
    NodeFS.writeFileSync(
      realShim,
      shimSrc
        .replaceAll("@REAL_GIT@", REAL_GIT)
        .replaceAll("@HOST_GUARD@", realGuardWrapper)
        .replaceAll("@SHIM_DEPTH@", NodePath.join(PKG_ROOT, "shims", "shim-depth.sh")),
      { mode: 0o755 },
    );
    const agentAttempt = NodeChildProcess.spawnSync(
      realShim,
      ["-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "bypass"],
      {
        cwd: slotWt,
        encoding: "utf8",
        env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: dir, CLAUDECODE: "1" },
      },
    );
    expect(agentAttempt.status).toBe(2);
    expect(agentAttempt.stderr).toContain("hooks directory is overridden");

    const wtList = NodeChildProcess.spawnSync(
      realShim,
      ["-c", "core.hooksPath=/dev/null", "worktree", "list", "--porcelain"],
      {
        cwd: fx.primaryDir,
        encoding: "utf8",
        env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: dir, CLAUDECODE: "1" },
      },
    );
    expect(wtList.status, wtList.stderr).toBe(0);
    expect(wtList.stdout).toContain(slotWt);
  });
});

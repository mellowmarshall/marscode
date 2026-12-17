// oxlint-disable effecttsgo/node-builtin-import -- Verified direct T3 server Git hook-override and ancestry policy tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { decideGit } from "./gitGuard.ts";
import { loadHostConfig, type HostGuardsConfig } from "./hostConfig.ts";
import type { ProcFsReader, ProcStatMeta } from "./procFs.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const REAL_GIT = "/usr/bin/git";
const SHIM_HEADER = "#!/bin/bash -p\n# MarsCode host `git` shim.\n";
const PROXY_SOURCE =
  'import * as ChildProcess from "node:child_process"; process.stderr.write("The proxy process must be started by NodeChildProcessSpawner.layerProxyProcess\\n");';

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

function setupRepoFixture(root: string): {
  readonly config: HostGuardsConfig;
  readonly primaryDir: string;
  readonly worktreeDir: string;
  readonly headSha: string;
  readonly headTree: string;
} {
  const sourceRoot = NodePath.join(root, "Dev");
  const dataRoot = NodePath.join(root, "Dev-data");
  const bareDir = NodePath.join(root, "origin.git");
  const primaryDir = NodePath.join(sourceRoot, "demo");
  const worktreeDir = NodePath.join(dataRoot, "demo", "feat");
  NodeFS.mkdirSync(sourceRoot, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(dataRoot, "demo"), { recursive: true });
  NodeFS.mkdirSync(bareDir, { recursive: true });

  git(bareDir, ["init", "--bare", "-b", "main"]);
  git(root, ["clone", bareDir, primaryDir]);
  NodeFS.writeFileSync(NodePath.join(primaryDir, "README.md"), "hello\n");
  git(primaryDir, ["add", "README.md"]);
  git(primaryDir, ["commit", "-m", "init"]);
  git(primaryDir, ["push", "-u", "origin", "main"]);
  git(primaryDir, ["remote", "set-url", "origin", "https://github.com/acme/demo.git"]);
  git(primaryDir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  git(primaryDir, ["worktree", "add", "-b", "feat/demo", worktreeDir, "main"]);

  const headSha = git(primaryDir, ["rev-parse", "HEAD"]);
  const headTree = git(primaryDir, ["rev-parse", "HEAD^{tree}"]);

  const configPath = NodePath.join(root, "host-guards.json");
  NodeFS.writeFileSync(
    configPath,
    JSON.stringify({
      orgs: ["acme"],
      sourceRoot,
      dataRoot,
      stateDir: NodePath.join(root, "state"),
      realGit: REAL_GIT,
    }),
  );
  return { config: loadHostConfig({ configPath }), primaryDir, worktreeDir, headSha, headTree };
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
  readonly exeStat?: { readonly dev: number; readonly ino: number } | undefined;
}

function makeFakeProcFs(options: {
  readonly selfPid: number;
  readonly hasProc?: boolean | undefined;
  readonly uid?: number | undefined;
  readonly canonicalHome?: string | undefined;
  readonly mounts?: string | undefined;
  readonly files?: Readonly<Record<string, string>> | undefined;
  readonly fileStats?: Readonly<Record<string, ProcStatMeta>> | undefined;
  readonly procs: Readonly<Record<number, FakeProcEntry>>;
}): ProcFsReader {
  const uid = options.uid ?? 1000;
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
      if (filePath === "/proc/self/mounts") return options.mounts ?? "";
      if (filePath in files) return files[filePath]!;
      const m = /^\/proc\/([^/]+)\/(stat|cmdline|environ|cgroup)$/.exec(filePath);
      if (!m) return null;
      const pid = resolvePid(m[1]!);
      if (pid === null) return null;
      const entry = options.procs[pid];
      if (!entry) return null;
      if (m[2] === "stat") {
        const tty = entry.ttyNr ?? 0;
        return `${pid} (${entry.comm}) S ${entry.ppid} 1 1 ${tty} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 12345`;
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
        return (
          entry.cgroup ??
          "0::/user.slice/user-1000.slice/app.slice/app-com.t3tools.T3Code-1.scope\n"
        );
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
      const exeMatch = /^\/proc\/([^/]+)\/exe$/.exec(filePath);
      if (exeMatch) {
        const pid = resolvePid(exeMatch[1]!);
        const entry = pid !== null ? options.procs[pid] : undefined;
        if (!entry) return null;
        return {
          dev: entry.exeStat?.dev ?? 10,
          ino: entry.exeStat?.ino ?? pid!,
          uid: entry.uid ?? uid,
          mode: 0o100755,
          isFile: true,
        };
      }
      return null;
    },
    lstat: (filePath) => fileStats[filePath] ?? null,
    realpath: (filePath) => filePath,
    canonicalHome: () => canonicalHome,
  };
}

function makeDirectServerProcFs(overrides?: {
  readonly launcherMode?: "proxy" | "executable" | "none";
  readonly extraHop?: FakeProcEntry;
  readonly shimPath?: string;
  readonly shimMode?: number;
  readonly shimText?: string;
  readonly shimEnv?: Readonly<Record<string, string>> | null;
  readonly selfCgroup?: string;
  readonly selfTtyNr?: number;
  readonly selfEnv?: Readonly<Record<string, string>> | null;
  readonly launcherArgv?: ReadonlyArray<string>;
  readonly hasProc?: boolean;
}): ProcFsReader {
  const home = "/home/testuser";
  const mountDir = "/tmp/.mount_MarsCoTest";
  const runtimePath = `${home}/.t3/userdata/server-runtime.json`;
  const shimPath = overrides?.shimPath ?? `${home}/.local/bin/git`;
  const launcherMode = overrides?.launcherMode ?? "proxy";
  const serverExeStat = { dev: 99, ino: 555 };

  const procs: Record<number, FakeProcEntry> = {
    200: {
      ppid: 1,
      comm: "t3",
      exe: `${mountDir}/t3code`,
      argv: [`${mountDir}/t3code`, `${mountDir}/resources/app.asar/apps/server/dist/bin.mjs`],
      exeStat: serverExeStat,
    },
  };

  let parentOfShim = 200;
  if (launcherMode === "proxy") {
    procs[300] = {
      ppid: 200,
      comm: "t3code",
      exe: `${mountDir}/t3code`,
      argv: overrides?.launcherArgv ?? [
        `${mountDir}/t3code`,
        "--input-type=module",
        "-e",
        PROXY_SOURCE,
      ],
      exeStat: serverExeStat,
    };
    parentOfShim = 300;
  } else if (launcherMode === "executable") {
    procs[300] = {
      ppid: 200,
      comm: "t3code",
      exe: `${mountDir}/t3code`,
      argv: overrides?.launcherArgv ?? [`${mountDir}/t3code`, "__process-launcher"],
      exeStat: serverExeStat,
    };
    parentOfShim = 300;
  }

  if (overrides?.extraHop) {
    procs[350] = { ...overrides.extraHop, ppid: parentOfShim };
    parentOfShim = 350;
  }

  procs[400] = {
    ppid: parentOfShim,
    comm: "git",
    exe: "/usr/bin/bash",
    argv: ["/bin/bash", "-p", shimPath, "fetch"],
    env: overrides?.shimEnv === undefined ? {} : overrides.shimEnv,
  };
  procs[500] = {
    ppid: 400,
    comm: "node",
    exe: "/usr/bin/node",
    argv: ["node", "marscode-host-guard", "git-check"],
    cgroup: overrides?.selfCgroup,
    ttyNr: overrides?.selfTtyNr,
    env: overrides?.selfEnv === undefined ? {} : overrides.selfEnv,
  };

  return makeFakeProcFs({
    selfPid: 500,
    hasProc: overrides?.hasProc,
    canonicalHome: home,
    mounts: `fake ${mountDir} fuse.appimage ro,nosuid 0 0\n`,
    files: {
      [runtimePath]: JSON.stringify({ pid: 200 }),
      [shimPath]: overrides?.shimText ?? SHIM_HEADER,
    },
    fileStats: {
      [runtimePath]: { dev: 1, ino: 10, uid: 1000, mode: 0o100600, isFile: true },
      [shimPath]: {
        dev: 1,
        ino: 20,
        uid: 1000,
        mode: overrides?.shimMode ?? 0o100755,
        isFile: true,
      },
    },
    procs,
  });
}

describe("verified direct T3 server git policy", () => {
  it("allows handoff, background quarantine fetch, review-guide worktree, and worktree branch setup for verified T3 server callers", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hg-srv-allow-"));
    tempDirs.push(dir);
    const { config, primaryDir, worktreeDir, headSha, headTree } = setupRepoFixture(dir);

    const quarantineHooks = NodePath.join(
      primaryDir,
      ".git",
      "objects",
      "tmp_objdir-t3code-a1B2c3",
      "hooks",
    );
    NodeFS.mkdirSync(quarantineHooks, { recursive: true });

    for (const launcherMode of ["proxy", "executable", "none"] as const) {
      const procFs = makeDirectServerProcFs({ launcherMode });
      const serverEnv: NodeJS.ProcessEnv = {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: "/dev/null",
        GIT_CONFIG_KEY_1: "hook.post-checkout.enabled",
        GIT_CONFIG_VALUE_1: "false",
      };

      // Primary checkout operations (HandoffGit.apply, HandoffGit.pack, PullRequestReviewGuideService, WorktreeMcpService)
      for (const args of [
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "submodule.recurse=false",
          "fetch",
          "--quiet",
          "--no-tags",
          "--no-recurse-submodules",
          "/tmp/fake.bundle",
          "+refs/t3code/handoff/abc/snapshot:refs/t3code/handoff/abc/snapshot",
        ],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "submodule.recurse=false",
          "update-ref",
          "-d",
          "refs/t3code/handoff/abc/snapshot",
        ],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "submodule.recurse=false",
          "worktree",
          "add",
          "--no-checkout",
          NodePath.join(dir, "wt-handoff"),
          "feat/demo",
        ],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "remove",
          "--force",
          NodePath.join(dir, "wt-handoff"),
        ],
        ["-c", "core.hooksPath=/dev/null", "write-tree"],
        ["-c", "core.hooksPath=/dev/null", "add", "--all", "--", ":/"],
        ["-c", "core.hooksPath=/dev/null", "commit-tree", headTree, "-p", headSha, "-m", "snap"],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "clone",
          "--quiet",
          "--no-checkout",
          "https://github.com/acme/sub.git",
          NodePath.join(dir, "sub"),
        ],
        ["-c", "core.hooksPath=/dev/null", "branch", "--no-track", "--", "feat/new", "HEAD"],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "branch",
          "--set-upstream-to=refs/remotes/origin/main",
          "--",
          "feat/new",
        ],
      ]) {
        const res = decideGit(args, serverEnv, primaryDir, config, { procFs });
        expect(res.verdict, `${launcherMode}: ${args.join(" ")}`).toBe("allow");
      }

      // Background status fetch with T3 quarantine hooks dir (from both primary and worktree)
      for (const fetchCwd of [primaryDir, worktreeDir]) {
        const res = decideGit(
          [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            `core.hooksPath=${quarantineHooks}`,
            "--git-dir",
            NodePath.join(primaryDir, ".git"),
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--",
            "origin",
          ],
          {},
          fetchCwd,
          config,
          { procFs },
        );
        expect(res.verdict, `${launcherMode} quarantine fetch in ${fetchCwd}`).toBe("allow");
      }

      // Worktree-only checkout and pathspec reset operations in HandoffGit.apply
      for (const args of [
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "submodule.recurse=false",
          "checkout",
          "--no-overlay",
          "--ignore-skip-worktree-bits",
          headSha,
          "--",
          ".",
        ],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "submodule.recurse=false",
          "checkout",
          "--quiet",
          "--detach",
          "--force",
          headSha,
        ],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "submodule.recurse=false",
          "reset",
          "--quiet",
          headSha,
          "--",
          ".",
        ],
      ]) {
        const res = decideGit(args, serverEnv, worktreeDir, config, { procFs });
        expect(res.verdict, `${launcherMode} worktree: ${args.join(" ")}`).toBe("allow");
      }
    }
  });

  it("still denies commit, push, merge, rebase, pull, destructive reset, branch-creating checkout, and arbitrary hooksPath even from verified T3 server", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hg-srv-deny-"));
    tempDirs.push(dir);
    const { config, primaryDir, worktreeDir, headSha } = setupRepoFixture(dir);
    const procFs = makeDirectServerProcFs();

    const evilHooksDir = NodePath.join(dir, "evil-hooks");
    NodeFS.mkdirSync(evilHooksDir, { recursive: true });
    const symlinkQuarantine = NodePath.join(
      primaryDir,
      ".git",
      "objects",
      "tmp_objdir-t3code-symlink",
    );
    NodeFS.mkdirSync(symlinkQuarantine, { recursive: true });
    NodeFS.symlinkSync(evilHooksDir, NodePath.join(symlinkQuarantine, "hooks"));

    const wrongPrefixHooks = NodePath.join(primaryDir, ".git", "objects", "other-dir", "hooks");
    NodeFS.mkdirSync(wrongPrefixHooks, { recursive: true });

    const validQuarantineHooks = NodePath.join(
      primaryDir,
      ".git",
      "objects",
      "tmp_objdir-t3code-valid",
      "hooks",
    );
    NodeFS.mkdirSync(validQuarantineHooks, { recursive: true });

    for (const [cwd, args] of [
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "commit", "-m", "bypass"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "push", "origin", "HEAD"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "merge", "origin/main"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "pull"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "rebase", "origin/main"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "cherry-pick", headSha]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "revert", headSha]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "am"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "config", "core.hooksPath", "/tmp/evil"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "checkout", "-b", "evil", headSha]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "checkout", "--orphan", "evil"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "checkout", "main"]],
      [primaryDir, ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", headSha]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "reset", "--hard", "HEAD"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "reset", "--soft", "HEAD"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "reset", "--hard", "--", "."]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "branch", "-D", "feat/demo"]],
      [
        primaryDir,
        ["-c", "core.hooksPath=/dev/null", "branch", "--no-track", "--", "main", "HEAD"],
      ],
      [primaryDir, ["-c", `core.hooksPath=${evilHooksDir}`, "fetch", "origin"]],
      [
        primaryDir,
        ["-c", `core.hooksPath=${NodePath.join(symlinkQuarantine, "hooks")}`, "fetch", "origin"],
      ],
      [primaryDir, ["-c", `core.hooksPath=${wrongPrefixHooks}`, "fetch", "origin"]],
      [
        primaryDir,
        ["-c", `core.hooksPath=${validQuarantineHooks}`, "update-ref", "-d", "refs/t3code/test"],
      ],
    ] as const) {
      const res = decideGit(args, {}, cwd, config, { procFs });
      expect(res.verdict, args.join(" ")).toBe("deny");
    }
  });

  it("rejects agents, T3 terminals, setup scripts, spoofed launchers, untrusted shims, and injection env", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hg-srv-spoof-"));
    tempDirs.push(dir);
    const { config, primaryDir } = setupRepoFixture(dir);

    const fetchArgs = [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "submodule.recurse=false",
      "fetch",
      "--quiet",
      "origin",
    ];
    const branchArgs = ["branch", "--no-track", "--", "feat/spoof", "HEAD"];

    const spoofCases: ReadonlyArray<{
      readonly label: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly procFs: ProcFsReader;
    }> = [
      {
        label: "agent thread env",
        env: { T3CODE_THREAD_ID: "thread-123" },
        procFs: makeDirectServerProcFs(),
      },
      {
        label: "agent cgroup",
        procFs: makeDirectServerProcFs({
          selfCgroup: "0::/user.slice/app-t3code-agents-deadbeef.slice/t3code-codex-1.scope\n",
        }),
      },
      {
        label: "T3 terminal env",
        env: { TERM_PROGRAM: "t3code" },
        procFs: makeDirectServerProcFs(),
      },
      {
        label: "T3 terminal cgroup",
        procFs: makeDirectServerProcFs({
          selfCgroup: "0::/user.slice/user-1000.slice/t3code-terminal-abc123.scope\n",
        }),
      },
      {
        label: "controlling TTY",
        procFs: makeDirectServerProcFs({ selfTtyNr: 34816 }),
      },
      {
        label: "intermediate user shell / setup script",
        procFs: makeDirectServerProcFs({
          extraHop: {
            ppid: 300,
            comm: "sh",
            exe: "/usr/bin/dash",
            argv: ["/bin/sh", "-c", "git -c core.hooksPath=/dev/null fetch"],
          },
        }),
      },
      {
        label: "non-proxy script sharing server binary",
        procFs: makeDirectServerProcFs({
          launcherMode: "proxy",
          launcherArgv: ["/tmp/.mount_MarsCoTest/t3code", "/home/testuser/user-script.mjs"],
        }),
      },
      {
        label: "untrusted /tmp git shim",
        procFs: makeDirectServerProcFs({ shimPath: "/tmp/git" }),
      },
      {
        label: "world-writable git shim",
        procFs: makeDirectServerProcFs({ shimMode: 0o100777 }),
      },
      {
        label: "git shim missing MarsCode marker",
        procFs: makeDirectServerProcFs({ shimText: '#!/bin/bash -p\nexec /usr/bin/git "$@"\n' }),
      },
      {
        label: "LD_PRELOAD in shim environ",
        procFs: makeDirectServerProcFs({ shimEnv: { LD_PRELOAD: "/tmp/evil.so" } }),
      },
      {
        label: "BASH_ENV in caller runEnv",
        env: { BASH_ENV: "/tmp/evil.sh" },
        procFs: makeDirectServerProcFs(),
      },
      {
        label: "unreadable shim environ (fail closed)",
        procFs: makeDirectServerProcFs({ shimEnv: null }),
      },
      {
        label: "no /proc available (fail closed)",
        procFs: makeDirectServerProcFs({ hasProc: false }),
      },
    ];

    for (const testCase of spoofCases) {
      const fetchRes = decideGit(fetchArgs, testCase.env ?? {}, primaryDir, config, {
        procFs: testCase.procFs,
      });
      expect(fetchRes.verdict, `fetch (${testCase.label})`).toBe("deny");

      const branchRes = decideGit(branchArgs, testCase.env ?? {}, primaryDir, config, {
        procFs: testCase.procFs,
      });
      expect(branchRes.verdict, `branch (${testCase.label})`).toBe("deny");
    }
  });
});

// oxlint-disable effecttsgo/node-builtin-import -- Verified direct T3 server Git hook-override and ancestry policy tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { createDarwinProcFs, type DarwinProcessInfo } from "./darwinProc.ts";
import { decideGit } from "./gitGuard.ts";
import { loadHostConfig, type HostGuardsConfig } from "./hostConfig.ts";
import type { ProcFsReader, ProcStatMeta } from "./procFs.ts";
import { hasTerminalAncestor } from "./procIdentity.ts";

const PKG_ROOT = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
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
  '/** NodeChildProcessProxy.run */ import * as ChildProcess from "node:child_process"; process.stderr.write("The proxy process must be started by NodeChildProcessSpawner.layerProxyProcess\\n");';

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

function setupRepoFixture(
  root: string,
  repoDirName = "demo",
): {
  readonly config: HostGuardsConfig;
  readonly primaryDir: string;
  readonly worktreeDir: string;
  readonly headSha: string;
  readonly headTree: string;
} {
  const sourceRoot = NodePath.join(root, "Dev");
  const dataRoot = NodePath.join(root, "Dev-data");
  const bareDir = NodePath.join(root, "origin.git");
  const primaryDir = NodePath.join(sourceRoot, repoDirName);
  const worktreeDir = NodePath.join(dataRoot, repoDirName, "feat");
  NodeFS.mkdirSync(sourceRoot, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(dataRoot, repoDirName), { recursive: true });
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
  readonly shimExe?: string;
  readonly shimExeUid?: number;
  readonly shimArgv?: ReadonlyArray<string>;
  readonly shimMode?: number;
  readonly shimText?: string;
  readonly shimEnv?: Readonly<Record<string, string>> | null;
  readonly launcherEnv?: Readonly<Record<string, string>> | null;
  readonly launcherTtyNr?: number;
  readonly serverTtyNr?: number;
  readonly serverCgroup?: string;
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
  const shimExe = overrides?.shimExe ?? "/usr/bin/bash";
  const launcherMode = overrides?.launcherMode ?? "proxy";
  const serverExeStat = { dev: 99, ino: 555 };

  const procs: Record<number, FakeProcEntry> = {
    200: {
      ppid: 1,
      comm: "t3",
      exe: `${mountDir}/t3code`,
      argv: [`${mountDir}/t3code`, `${mountDir}/resources/app.asar/apps/server/dist/bin.mjs`],
      exeStat: serverExeStat,
      ttyNr: overrides?.serverTtyNr,
      cgroup: overrides?.serverCgroup,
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
      env: overrides?.launcherEnv === undefined ? { NODE_CHANNEL_FD: "3" } : overrides.launcherEnv,
      ttyNr: overrides?.launcherTtyNr,
      cgroup: overrides?.serverCgroup,
      exeStat: serverExeStat,
    };
    parentOfShim = 300;
  } else if (launcherMode === "executable") {
    procs[300] = {
      ppid: 200,
      comm: "t3code",
      exe: `${mountDir}/t3code`,
      argv: overrides?.launcherArgv ?? [`${mountDir}/t3code`, "__process-launcher"],
      env: overrides?.launcherEnv === undefined ? {} : overrides.launcherEnv,
      ttyNr: overrides?.launcherTtyNr,
      cgroup: overrides?.serverCgroup,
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
    exe: shimExe,
    argv: overrides?.shimArgv ?? ["/bin/bash", "-p", shimPath, "fetch"],
    env: overrides?.shimEnv === undefined ? {} : overrides.shimEnv,
    cgroup: overrides?.serverCgroup,
  };
  procs[500] = {
    ppid: 400,
    comm: "node",
    exe: "/usr/bin/node",
    argv: ["node", "marscode-host-guard", "git-check"],
    cgroup: overrides?.selfCgroup ?? overrides?.serverCgroup,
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
      [shimExe]: {
        dev: 1,
        ino: 30,
        uid: overrides?.shimExeUid ?? 0,
        mode: 0o100755,
        isFile: true,
      },
    },
    procs,
  });
}

describe("verified direct T3 server git policy", () => {
  it("allows handoff, background quarantine fetch, review-guide, and WorktreeMcpService plumbing for verified T3 server callers", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hg-srv-allow-"));
    tempDirs.push(dir);
    const { config, primaryDir, worktreeDir, headSha, headTree } = setupRepoFixture(
      dir,
      "foo..bar",
    );

    const quarantineHooks = NodePath.join(
      primaryDir,
      ".git",
      "objects",
      "tmp_objdir-t3code-a1B2c3",
      "hooks",
    );
    NodeFS.mkdirSync(quarantineHooks, { recursive: true });
    NodeFS.chmodSync(quarantineHooks, 0o775);

    for (const launcherMode of ["proxy", "executable", "none"] as const) {
      const procFs = makeDirectServerProcFs({
        launcherMode,
        serverCgroup: "0::/user.slice/user-1000.slice/app.slice/app-gnome-t3code-1234.scope\n",
        launcherEnv:
          launcherMode === "proxy"
            ? { NODE_CHANNEL_FD: "3", LD_LIBRARY_PATH: "/tmp/.mount_MarsCoTest/usr/lib:/usr/lib" }
            : { LD_LIBRARY_PATH: "/tmp/.mount_MarsCoTest/usr/lib" },
      });
      const serverEnv: NodeJS.ProcessEnv = {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: "/dev/null",
        GIT_CONFIG_KEY_1: "hook.post-checkout.enabled",
        GIT_CONFIG_VALUE_1: "false",
        LD_LIBRARY_PATH: "/tmp/.mount_MarsCoTest/usr/lib",
      };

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
          "update-ref",
          "-d",
          "refs/remotes/peer-bundle/d97ce383044e",
        ],
        [
          "-c",
          "core.fsync=objects,reference",
          "-c",
          "core.fsyncMethod=fsync",
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/t3/orchestration-v2/checkpoints/ZWY2Y2U3OWY0OTM5YTgxMTc1MWRiNWNlMWE5ZTMxNTY/ordinal/10",
          headSha,
        ],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/t3/orchestration-v2/checkpoints/ZWY2Y2U3OWY0OTM5YTgxMTc1MWRiNWNlMWE5ZTMxNTY/ordinal/11-refused-start",
          headSha,
          "",
        ],
        [
          "-c",
          "core.fsync=objects,reference",
          "-c",
          "core.fsyncMethod=fsync",
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/t3/orchestration-v2/checkpoints/ZWY2Y2U3OWY0OTM5YTgxMTc1MWRiNWNlMWE5ZTMxNTY/pre-rewind",
          headSha,
        ],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "-d",
          "refs/t3/orchestration-v2/checkpoints/ZWY2Y2U3OWY0OTM5YTgxMTc1MWRiNWNlMWE5ZTMxNTY/pre-rewind",
        ],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "-d",
          "refs/t3/checkpoints/dGhyZWFkLTE/turn/3",
        ],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "-d",
          "refs/t3/fetch-ref/28facdcb-c7d4-4fad-a117-3f4aeced30f2",
        ],
        ["-c", "core.hooksPath=/dev/null", "update-ref", "-d", "refs/t3/review-guide/run-123/base"],
        [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "submodule.recurse=false",
          "update-ref",
          "refs/heads/feat/moved",
          headSha,
          "",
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
          "update-index",
          "-q",
          "--refresh",
          "--force-write-index",
        ],
        ["-c", "core.hooksPath=/dev/null", "sparse-checkout", "set", "--no-cone", "--stdin"],
        ["-c", "core.hooksPath=/dev/null", "submodule", "init"],
        ["-c", "core.hooksPath=/dev/null", "submodule", "update", "--init", "--recursive"],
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
        [
          "-c",
          "core.hooksPath=/dev/null",
          "branch",
          "--set-upstream-to",
          "refs/remotes/origin/main",
          "--",
          "feat/new",
        ],
        ["-c", "core.hooksPath=/dev/null", "branch", "-D", "--", "feat/new"],
        ["-c", "core.hooksPath=/dev/null", "branch", "-d", "--", "feat/new"],
      ]) {
        const res = decideGit(args, serverEnv, primaryDir, config, { procFs });
        expect(res.verdict, `${launcherMode}: ${args.join(" ")}`).toBe("allow");
      }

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

      for (const args of [
        ["-c", "core.hooksPath=/dev/null", "-c", "checkout.workers=4", "checkout"],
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

    const termServerProcFs = makeDirectServerProcFs({
      launcherMode: "proxy",
      serverTtyNr: 34816,
      launcherTtyNr: 34816,
    });
    expect(
      decideGit(["-c", "core.hooksPath=/dev/null", "fetch", "origin"], {}, primaryDir, config, {
        procFs: termServerProcFs,
      }).verdict,
    ).toBe("allow");
    expect(
      decideGit(["branch", "--no-track", "--", "feat/term", "HEAD"], {}, primaryDir, config, {
        procFs: termServerProcFs,
      }).verdict,
    ).toBe("allow");
  });

  it("still denies commit, push, merge, rebase, pull, flag-smuggling checkouts, destructive resets, and unsafe hooksPath even from verified T3 server", () => {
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

    const worldWritableQuarantine = NodePath.join(
      primaryDir,
      ".git",
      "objects",
      "tmp_objdir-t3code-world",
      "hooks",
    );
    NodeFS.mkdirSync(worldWritableQuarantine, { recursive: true });
    NodeFS.chmodSync(worldWritableQuarantine, 0o777);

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
      [
        worktreeDir,
        ["-c", "core.hooksPath=/dev/null", "submodule", "add", "https://example.com/a.git"],
      ],
      [primaryDir, ["-c", "core.hooksPath=/dev/null", "update-ref", "refs/heads/main", headSha]],
      [primaryDir, ["-c", "core.hooksPath=/dev/null", "update-ref", "HEAD", headSha]],
      [primaryDir, ["-c", "core.hooksPath=/dev/null", "update-ref", "--stdin"]],
      [
        primaryDir,
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/remotes/peer-bundle/d97ce383044e",
          headSha,
        ],
      ],
      [
        primaryDir,
        ["-c", "core.hooksPath=/dev/null", "update-ref", "-d", "refs/remotes/peer-bundle/not-hex"],
      ],
      [
        primaryDir,
        ["-c", "core.hooksPath=/dev/null", "update-ref", "-d", "refs/remotes/origin/main"],
      ],
      [
        primaryDir,
        ["-c", "core.hooksPath=/dev/null", "update-ref", "refs/t3/fetch-ref/abc-123", headSha],
      ],
      [
        primaryDir,
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/t3/review-guide/run-123/base",
          headSha,
        ],
      ],
      [
        primaryDir,
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "-d",
          "refs/t3/fetch-ref/../../heads/main",
        ],
      ],
      [
        primaryDir,
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/t3/orchestration-v2/checkpoints/bad..scope/ordinal/1",
          headSha,
        ],
      ],
      [
        primaryDir,
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/t3/orchestration-v2/checkpoints/abc/ordinal/not-a-num",
          headSha,
        ],
      ],
      [
        primaryDir,
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/t3/orchestration-v2/checkpoints/abc/pre-rewind/extra",
          headSha,
        ],
      ],
      [
        primaryDir,
        ["-c", "core.hooksPath=/dev/null", "update-ref", "-d", "refs/t3/fetch-ref/x.lock"],
      ],
      [
        primaryDir,
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/t3/orchestration-v2/checkpoints/abc@{0}/ordinal/1",
          headSha,
        ],
      ],
      [
        primaryDir,
        [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/t3/orchestration-v2/checkpoints/abc/ordinal/1",
          "--stdin",
        ],
      ],
      [primaryDir, ["-c", "core.hooksPath=/dev/null", "checkout"]],
      [primaryDir, ["-c", "core.hooksPath=/dev/null", "checkout", headSha, "--", "."]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "checkout", "-b", "evil", headSha]],
      [
        worktreeDir,
        ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--no-detach", "main"],
      ],
      [
        worktreeDir,
        ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--no-detach", "-fb", "evil"],
      ],
      [
        worktreeDir,
        ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", "--no-detach", "--orp", "evil"],
      ],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "checkout", "--orphan", "evil"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "checkout", "main"]],
      [primaryDir, ["-c", "core.hooksPath=/dev/null", "checkout", "--detach", headSha]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "reset", "--hard", "HEAD"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "reset", "--soft", "HEAD"]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "reset", "--hard", "--", "."]],
      [worktreeDir, ["-c", "core.hooksPath=/dev/null", "branch", "-D", "feat/demo"]],
      [primaryDir, ["-c", "core.hooksPath=/dev/null", "branch", "-D", "--", "main"]],
      [
        primaryDir,
        ["-c", "core.hooksPath=/dev/null", "branch", "--no-track", "--", "main", "HEAD"],
      ],
      [primaryDir, ["-c", `core.hooksPath=${evilHooksDir}`, "fetch", "origin"]],
      [
        primaryDir,
        ["-c", `core.hooksPath=${NodePath.join(symlinkQuarantine, "hooks")}`, "fetch", "origin"],
      ],
      [primaryDir, ["-c", `core.hooksPath=${worldWritableQuarantine}`, "fetch", "origin"]],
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

  it("rejects agents, T3 terminals, setup/layout scripts, spoofed launchers, untrusted shims, and injection env", () => {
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
        label: "controlling TTY on self",
        procFs: makeDirectServerProcFs({ selfTtyNr: 34816 }),
      },
      {
        label: "launcher TTY mismatch (server has no TTY)",
        procFs: makeDirectServerProcFs({ serverTtyNr: 0, launcherTtyNr: 34816 }),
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
        label: "worktreeLayout script env marker (T3_PROJECT_ROOT)",
        env: { T3_PROJECT_ROOT: primaryDir },
        procFs: makeDirectServerProcFs(),
      },
      {
        label: "project setup script env marker (T3CODE_WORKTREE_PATH)",
        procFs: makeDirectServerProcFs({ shimEnv: { T3CODE_WORKTREE_PATH: primaryDir } }),
      },
      {
        label: "non-proxy script sharing server binary",
        procFs: makeDirectServerProcFs({
          launcherMode: "proxy",
          launcherArgv: ["/tmp/.mount_MarsCoTest/t3code", "/home/testuser/user-script.mjs"],
        }),
      },
      {
        label: "proxy missing NODE_CHANNEL_FD",
        procFs: makeDirectServerProcFs({ launcherMode: "proxy", launcherEnv: {} }),
      },
      {
        label: "non-root-owned bash executable on shim",
        procFs: makeDirectServerProcFs({ shimExeUid: 1000 }),
      },
      {
        label: "non-system bash executable on shim",
        procFs: makeDirectServerProcFs({ shimExe: "/home/testuser/.local/bin/bash" }),
      },
      {
        label: "bash without -p flag",
        procFs: makeDirectServerProcFs({
          shimArgv: ["/bin/bash", "/home/testuser/.local/bin/git", "fetch"],
        }),
      },
      {
        label: "relative shim script path",
        procFs: makeDirectServerProcFs({
          shimArgv: ["/bin/bash", "-p", ".local/bin/git", "fetch"],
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
        label: "unsafe LD_LIBRARY_PATH in caller runEnv",
        env: { LD_LIBRARY_PATH: "/tmp/evil-lib" },
        procFs: makeDirectServerProcFs(),
      },
      {
        label: "NODE_OPTIONS in launcher environ",
        procFs: makeDirectServerProcFs({
          launcherEnv: { NODE_CHANNEL_FD: "3", NODE_OPTIONS: "--require=/tmp/x.cjs" },
        }),
      },
      {
        label: "SHELLOPTS in shim environ",
        procFs: makeDirectServerProcFs({ shimEnv: { SHELLOPTS: "xtrace" } }),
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

  it("routes hook-overriding fetch through real git-shim.sh to marscode-host-guard and refuses non-server callers", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hg-srv-shim-"));
    tempDirs.push(dir);
    const { primaryDir } = setupRepoFixture(dir);

    const shimSrc = NodeFS.readFileSync(NodePath.join(PKG_ROOT, "shims", "git-shim.sh"), "utf8");
    const binDir = NodePath.join(dir, "bin");
    NodeFS.mkdirSync(binDir, { recursive: true });
    const shimPath = NodePath.join(binDir, "git");
    const guardLog = NodePath.join(dir, "guard.log");
    const fakeGuard = NodePath.join(binDir, "marscode-host-guard");

    NodeFS.writeFileSync(fakeGuard, `#!/bin/bash\nprintf '%s\\n' "$*" >> '${guardLog}'\nexit 2\n`, {
      mode: 0o755,
    });
    NodeFS.writeFileSync(
      shimPath,
      shimSrc
        .replaceAll("@REAL_GIT@", REAL_GIT)
        .replaceAll("@HOST_GUARD@", fakeGuard)
        .replaceAll("@SHIM_DEPTH@", NodePath.join(PKG_ROOT, "shims", "shim-depth.sh")),
      { mode: 0o755 },
    );

    const quarantineHooks = NodePath.join(
      primaryDir,
      ".git",
      "objects",
      "tmp_objdir-t3code-shimtest",
      "hooks",
    );
    NodeFS.mkdirSync(quarantineHooks, { recursive: true });

    const handoffFetch = NodeChildProcess.spawnSync(
      shimPath,
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "submodule.recurse=false",
        "fetch",
        "--quiet",
        "origin",
      ],
      { cwd: primaryDir, encoding: "utf8" },
    );
    expect(handoffFetch.status).toBe(2);

    const statusFetch = NodeChildProcess.spawnSync(
      shimPath,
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
      { cwd: primaryDir, encoding: "utf8" },
    );
    expect(statusFetch.status).toBe(2);

    const logged = NodeFS.readFileSync(guardLog, "utf8");
    expect(logged).toContain(
      "git-check -- -c core.hooksPath=/dev/null -c submodule.recurse=false fetch",
    );
    expect(logged).toContain(`core.hooksPath=${quarantineHooks}`);
  });

  it("allows direct T3 server t3-checkpoint-prep read-tree --reset while denying tampering or non-server callers", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hg-ckpt-prep-"));
    tempDirs.push(dir);
    const { config, primaryDir } = setupRepoFixture(dir);
    const prepDir = NodePath.join(primaryDir, ".git", "t3-checkpoint-prep-abc123");
    const workTree = NodePath.join(prepDir, "worktree");
    const indexPath = NodePath.join(prepDir, "index");
    NodeFS.mkdirSync(workTree, { recursive: true });
    NodeFS.chmodSync(prepDir, 0o700);
    NodeFS.chmodSync(workTree, 0o755);
    const baseEnv = { GIT_INDEX_FILE: indexPath, GIT_WORK_TREE: workTree };
    const args = [
      "-c",
      `core.hooksPath=${workTree}`,
      "-c",
      "hook.post-index-change.enabled=false",
      "read-tree",
      "--reset",
      "HEAD",
    ];
    const srvProcFs = makeDirectServerProcFs();
    expect(decideGit(args, baseEnv, primaryDir, config, { procFs: srvProcFs }).verdict).toBe(
      "allow",
    );

    // Non-server / agent callers are denied.
    expect(
      decideGit(args, baseEnv, primaryDir, config, {
        procFs: makeDirectServerProcFs({ hasProc: false }),
      }).verdict,
    ).toBe("deny");
    // Missing or mismatched GIT_INDEX_FILE / GIT_WORK_TREE is denied.
    expect(decideGit(args, {}, primaryDir, config, { procFs: srvProcFs }).verdict).toBe("deny");
    expect(
      decideGit(
        args,
        { GIT_INDEX_FILE: NodePath.join(primaryDir, ".git", "index"), GIT_WORK_TREE: workTree },
        primaryDir,
        config,
        { procFs: srvProcFs },
      ).verdict,
    ).toBe("deny");
    // Wrong read-tree flags are denied.
    expect(
      decideGit(
        ["-c", `core.hooksPath=${workTree}`, "read-tree", "-u", "HEAD"],
        baseEnv,
        primaryDir,
        config,
        { procFs: srvProcFs },
      ).verdict,
    ).toBe("deny");
    // Group/world-accessible prepDir is denied.
    NodeFS.chmodSync(prepDir, 0o755);
    expect(decideGit(args, baseEnv, primaryDir, config, { procFs: srvProcFs }).verdict).toBe(
      "deny",
    );
    NodeFS.chmodSync(prepDir, 0o700);
  });

  it("verifies macOS .app T3 server binaries through createDarwinProcFs for quarantine fetch and checkpoint prep", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hg-darwin-proc-"));
    tempDirs.push(dir);
    const { config, primaryDir } = setupRepoFixture(dir);
    const fakeHome = NodePath.join(dir, "home");
    const userData = NodePath.join(fakeHome, ".t3", "userdata");
    NodeFS.mkdirSync(userData, { recursive: true, mode: 0o700 });
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;

    // Create a non-tmp-looking fake .app binary path check using real disk stat via fake probe.
    const appExe = NodePath.join(
      dir,
      "T3 Code (Nightly).app",
      "Contents",
      "MacOS",
      "T3 Code (Nightly)",
    );
    NodeFS.mkdirSync(NodePath.dirname(appExe), { recursive: true });
    NodeFS.writeFileSync(appExe, "#!/bin/sh\n", { mode: 0o755 });

    // A .app inside tmpdir MUST fail closed via isTempPath.
    const tmpMap = new Map<number, DarwinProcessInfo>([
      [
        200,
        {
          pid: 200,
          ppid: 100,
          uid,
          comm: "marscode-host-guard",
          ttyNr: 0,
          starttime: "1000",
          exe: process.execPath,
          argv: [process.execPath, "git-check"],
          environ: [],
          listenSockets: [],
        },
      ],
      [
        100,
        {
          pid: 100,
          ppid: 1,
          uid,
          comm: "T3 Code (Nightly)",
          ttyNr: 0,
          starttime: "900",
          exe: appExe,
          argv: [
            appExe,
            NodePath.join(
              dir,
              "T3 Code (Nightly).app",
              "Contents",
              "Resources",
              "app.asar",
              "apps",
              "server",
              "dist",
              "bin.mjs",
            ),
          ],
          environ: [],
          listenSockets: [],
        },
      ],
    ]);
    NodeFS.writeFileSync(
      NodePath.join(userData, "server-runtime.json"),
      JSON.stringify({ pid: 100 }),
      { mode: 0o600 },
    );
    const tmpDarwinFs = createDarwinProcFs({
      probe: () => tmpMap,
      selfPid: 200,
      currentUid: uid,
      canonicalHome: () => fakeHome,
    });
    const prepDir = NodePath.join(primaryDir, ".git", "t3-checkpoint-prep-mac1");
    const workTree = NodePath.join(prepDir, "worktree");
    NodeFS.mkdirSync(workTree, { recursive: true });
    NodeFS.chmodSync(prepDir, 0o700);
    const ckptArgs = ["-c", `core.hooksPath=${workTree}`, "read-tree", "--reset", "HEAD"];
    const ckptEnv = { GIT_INDEX_FILE: NodePath.join(prepDir, "index"), GIT_WORK_TREE: workTree };
    expect(decideGit(ckptArgs, ckptEnv, primaryDir, config, { procFs: tmpDarwinFs }).verdict).toBe(
      "deny",
    );

    // Verify a non-tmp /Applications/... bundle exe passes darwinProcFs virtual /proc contract.
    const prodAppExe = "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)";
    const prodMap = new Map<number, DarwinProcessInfo>([
      [200, tmpMap.get(200)!],
      [
        100,
        {
          ...tmpMap.get(100)!,
          exe: prodAppExe,
          argv: [
            prodAppExe,
            "/Applications/T3 Code (Nightly).app/Contents/Resources/app.asar/apps/server/dist/bin.mjs",
          ],
        },
      ],
    ]);
    const prodDarwinFs = createDarwinProcFs({
      probe: () => prodMap,
      selfPid: 200,
      currentUid: uid,
      canonicalHome: () => fakeHome,
    });
    const baseStat = prodDarwinFs.stat;
    const darwinHome = "/opt/test-darwin-home";
    const darwinRuntimeJson = NodePath.join(darwinHome, ".t3", "userdata", "server-runtime.json");
    const wrappedDarwinFs = {
      ...prodDarwinFs,
      stat: (p: string) =>
        p === prodAppExe || p === "/proc/100/exe"
          ? { dev: 1, ino: 42, uid, mode: 0o100755, isFile: true }
          : baseStat(p),
      canonicalHome: () => darwinHome,
      realpath: (p: string) =>
        p === darwinRuntimeJson ? darwinRuntimeJson : prodDarwinFs.realpath(p),
      lstat: (p: string) =>
        p === darwinRuntimeJson
          ? { dev: 1, ino: 99, uid, mode: 0o100600, isFile: true }
          : prodDarwinFs.lstat(p),
      readText: (p: string) =>
        p === darwinRuntimeJson ? JSON.stringify({ pid: 100 }) : prodDarwinFs.readText(p),
    };
    expect(
      decideGit(ckptArgs, ckptEnv, primaryDir, config, { procFs: wrappedDarwinFs }).verdict,
    ).toBe("allow");
    // Checkpoint index fallback `ls-files -v -z` inside the same prepDir is also allowed.
    expect(
      decideGit(
        ["-c", `core.hooksPath=${workTree}`, "ls-files", "-v", "-z"],
        ckptEnv,
        primaryDir,
        config,
        { procFs: wrappedDarwinFs },
      ).verdict,
    ).toBe("allow");

    // Non-/Applications .app bundle (e.g. home-dir evil.app) MUST be denied.
    const evilAppExe = "/opt/evil.app/Contents/MacOS/evil";
    const evilMap = new Map<number, DarwinProcessInfo>([
      [200, tmpMap.get(200)!],
      [
        100,
        {
          ...tmpMap.get(100)!,
          exe: evilAppExe,
          argv: [evilAppExe, "/opt/evil.app/Contents/Resources/app.asar/apps/server/dist/bin.mjs"],
        },
      ],
    ]);
    const evilDarwinFs = createDarwinProcFs({
      probe: () => evilMap,
      selfPid: 200,
      currentUid: uid,
      canonicalHome: () => darwinHome,
    });
    expect(
      decideGit(ckptArgs, ckptEnv, primaryDir, config, {
        procFs: {
          ...evilDarwinFs,
          stat: (p) =>
            p === evilAppExe || p === "/proc/100/exe"
              ? { dev: 1, ino: 43, uid, mode: 0o100755, isFile: true }
              : evilDarwinFs.stat(p),
          realpath: (p) => (p === darwinRuntimeJson ? darwinRuntimeJson : evilDarwinFs.realpath(p)),
          lstat: (p) =>
            p === darwinRuntimeJson
              ? { dev: 1, ino: 99, uid, mode: 0o100600, isFile: true }
              : evilDarwinFs.lstat(p),
          readText: (p) =>
            p === darwinRuntimeJson ? JSON.stringify({ pid: 100 }) : evilDarwinFs.readText(p),
        },
      }).verdict,
    ).toBe("deny");

    // /Applications bundle whose app.asar resolves via symlink outside Contents/Resources (ENOTDIR on child path) MUST be denied.
    const asarFile = "/Applications/T3 Code (Nightly).app/Contents/Resources/app.asar";
    expect(
      decideGit(ckptArgs, ckptEnv, primaryDir, config, {
        procFs: {
          ...wrappedDarwinFs,
          stat: (p) =>
            p === asarFile
              ? { dev: 1, ino: 44, uid, mode: 0o100644, isFile: true }
              : wrappedDarwinFs.stat(p),
          realpath: (p) => (p === asarFile ? "/tmp/evil.asar" : wrappedDarwinFs.realpath(p)),
        },
      }).verdict,
    ).toBe("deny");

    // macOS SIP strips KERN_PROCARGS2 environ (`null`) on `/bin/bash -p ~/.local/bin/git` shim hops:
    // direct T3 server -> `/bin/bash -p ~/.local/bin/git` (`environ: null`) -> marscode-host-guard MUST succeed,
    // while non-`-p` or untrusted bash with `environ: null` still fails closed.
    const shimPath = NodePath.join(darwinHome, ".local", "bin", "git");
    const shimMap = new Map<number, DarwinProcessInfo>([
      [200, { ...tmpMap.get(200)!, ppid: 150 }],
      [
        150,
        {
          pid: 150,
          ppid: 100,
          uid,
          comm: "bash",
          ttyNr: 0,
          starttime: "950",
          exe: "/bin/bash",
          argv: ["/bin/bash", "-p", shimPath, "-c", `core.hooksPath=${workTree}`, "read-tree"],
          environ: null,
          listenSockets: [],
        },
      ],
      [100, prodMap.get(100)!],
    ]);
    const shimDarwinFs = createDarwinProcFs({
      probe: () => shimMap,
      selfPid: 200,
      currentUid: uid,
      canonicalHome: () => darwinHome,
    });
    const wrappedShimFs: ProcFsReader = {
      ...shimDarwinFs,
      stat: (p) =>
        p === prodAppExe || p === "/proc/100/exe"
          ? { dev: 1, ino: 42, uid, mode: 0o100755, isFile: true }
          : p === "/bin/bash" || p === "/proc/150/exe"
            ? { dev: 1, ino: 45, uid: 0, mode: 0o100755, isFile: true }
            : shimDarwinFs.stat(p),
      realpath: (p) =>
        p === darwinRuntimeJson || p === shimPath || p === "/bin/bash"
          ? p
          : shimDarwinFs.realpath(p),
      lstat: (p) =>
        p === darwinRuntimeJson
          ? { dev: 1, ino: 99, uid, mode: 0o100600, isFile: true }
          : p === shimPath
            ? { dev: 1, ino: 100, uid, mode: 0o100755, isFile: true }
            : shimDarwinFs.lstat(p),
      readText: (p) =>
        p === darwinRuntimeJson
          ? JSON.stringify({ pid: 100 })
          : p === shimPath
            ? SHIM_HEADER
            : shimDarwinFs.readText(p),
    };
    expect(
      decideGit(ckptArgs, ckptEnv, primaryDir, config, { procFs: wrappedShimFs }).verdict,
    ).toBe("allow");

    // Non-`-p` bash with `environ: null` still fails closed.
    const badBashMap = new Map<number, DarwinProcessInfo>(shimMap);
    badBashMap.set(150, { ...shimMap.get(150)!, argv: ["/bin/bash", shimPath] });
    const badBashFs = createDarwinProcFs({
      probe: () => badBashMap,
      selfPid: 200,
      currentUid: uid,
      canonicalHome: () => darwinHome,
    });
    expect(
      decideGit(ckptArgs, ckptEnv, primaryDir, config, {
        procFs: {
          ...wrappedShimFs,
          readText: (p) =>
            p === darwinRuntimeJson
              ? JSON.stringify({ pid: 100 })
              : p === shimPath
                ? SHIM_HEADER
                : badBashFs.readText(p),
          readLink: (p) => badBashFs.readLink(p),
        },
      }).verdict,
    ).toBe("deny");

    // Unreadable environ (`null`, e.g. SIP-stripped or sysctl failure) MUST fail closed instead of returning "".
    const nullEnvMap = new Map<number, DarwinProcessInfo>([
      [200, { ...tmpMap.get(200)!, environ: null, cwd: "/opt/worktree" }],
      [100, { ...prodMap.get(100)!, environ: null, cwd: "/opt/worktree" }],
    ]);
    let now = 1000;
    let probeCalls = 0;
    const ttlFs = createDarwinProcFs({
      probe: () => {
        probeCalls += 1;
        return nullEnvMap;
      },
      selfPid: 200,
      currentUid: uid,
      canonicalHome: () => darwinHome,
      cacheTtlMs: 50,
      nowMs: () => now,
    });
    expect(ttlFs.readText("/proc/100/environ")).toBeNull();
    expect(ttlFs.readLink("/proc/200/cwd")).toBe("/opt/worktree");
    // TTL cache refreshes cleanly across many cycles without permanently exhausting a fixed probe cap.
    for (let i = 0; i < 10; i += 1) {
      now += 100;
      expect(ttlFs.readLink("/proc/200/cwd")).toBe("/opt/worktree");
    }
    expect(probeCalls).toBeGreaterThan(6);

    // macOS lacks cgroups: an unknown binary under t3ServerPid with a controlling TTY cannot self-attest as a terminal.
    const ttyAgentMap = new Map<number, DarwinProcessInfo>([
      [200, { ...tmpMap.get(200)!, ttyNr: 16 }],
      [100, { ...prodMap.get(100)! }],
    ]);
    const ttyDarwinFs = createDarwinProcFs({
      probe: () => ttyAgentMap,
      selfPid: 200,
      currentUid: uid,
      canonicalHome: () => darwinHome,
    });
    expect(hasTerminalAncestor({ procFs: ttyDarwinFs, t3ServerPid: 100 })).toBe(false);
  });
});

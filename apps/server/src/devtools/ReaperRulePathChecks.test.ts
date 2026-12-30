// oxlint-disable effecttsgo/node-builtin-import -- Real temp checkouts and bare repos for the git and /data rule checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, expect, it } from "@effect/vitest";

import { validateReaperPolicyRules } from "./ReaperPolicy.ts";
import { sweepApprovedPolicy } from "./reaper/ReaperEphemeralSweep.ts";
import { PathGuard } from "./reaper/ReaperPathGuard.ts";
import { gitCannotAnswer, realGitTracksFiles } from "./ReaperRulePathChecks.testkit.ts";

const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rules-")));
const home = NodePath.join(root, "home");
const repo = NodePath.join(home, "Dev", "repo");
const git = (...args: string[]) =>
  NodeChildProcess.execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, ...args], {
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
NodeFS.mkdirSync(NodePath.join(repo, "src"), { recursive: true });
NodeFS.mkdirSync(NodePath.join(repo, "build"), { recursive: true });
NodeFS.writeFileSync(NodePath.join(repo, "build", "checked-in.txt"), "kept by git\n");
git("init", "-q");
git("add", "build/checked-in.txt");
const mirror = NodePath.join(home, "Dev", "mirrors", "foo.git");
NodeFS.mkdirSync(NodePath.join(mirror, "objects"), { recursive: true });
const bare = NodePath.join(home, "Dev", "mirrors", "plain");
for (const dir of ["objects", "refs"]) {
  NodeFS.mkdirSync(NodePath.join(bare, dir), { recursive: true });
}
NodeFS.writeFileSync(NodePath.join(bare, "HEAD"), "ref: refs/heads/main\n");
afterAll(() => NodeFS.rmSync(root, { recursive: true, force: true }));
const tracksFiles = await realGitTracksFiles();

const check = async (path: string, agentProposal = true, git = tracksFiles) => {
  const result = await validateReaperPolicyRules(
    [{ path, maxAgeDays: 7, keepLatest: 0, enabled: false }],
    [],
    home,
    git,
    { agentProposal },
  );
  return result.ok ? null : result.error;
};

it("refuses git data, bare repos, and checkout contents, and allows untracked build output", async () => {
  expect(await check(NodePath.join(repo, ".git"))).toContain("git repository data");
  expect(await check(NodePath.join(repo, ".git", "objects"))).toContain("git repository data");
  expect(await check(NodePath.join(repo, ".GIT", "worktrees", "build"))).toContain(
    "git repository data",
  );
  expect(await check(mirror)).toContain("git repository data");
  expect(await check(NodePath.join(mirror, "objects"))).toContain("git repository data");
  expect(await check(NodePath.join(bare, "objects"))).toContain("git repository data");
  expect(await check(NodePath.join(repo, "src"))).toContain("inside git checkout");
  expect(await check(`${repo}/target/../src`)).toContain("inside git checkout");
  expect(await check(repo)).toContain("checkout/worktree root");
  expect(await check(NodePath.join(repo, "build"))).toContain("contains tracked files");
  expect(await check(NodePath.join(repo, "target"))).toBeNull();
  expect(await check(NodePath.join(repo, "node_modules"))).toBeNull();
  expect(await check(NodePath.join(repo, "deploy-target"))).toContain("inside git checkout");
  expect(await check(NodePath.join(repo, "cargo-target", "debug"))).toBeNull();
  expect(await check(NodePath.join(repo, "cargo-target", "secrets"))).toContain(
    "inside git checkout",
  );
  expect(await check(NodePath.join(repo, "target", "debug", "deps"))).toBeNull();
  expect(await check(NodePath.join(repo, "cargo-target", ".git"))).toContain("git repository data");
  expect(await check(NodePath.join(repo, "src"), false)).toContain("inside git checkout");
});

it("allows custom *-target / target-* dirs in Cargo checkouts with Cargo.toml", async () => {
  const cargoRepo = NodePath.join(home, "Dev", "cargo-app");
  NodeFS.mkdirSync(NodePath.join(cargoRepo, "rust-target"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(cargoRepo, "target-linux", "debug"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(cargoRepo, "Cargo.toml"), '[package]\nname = "app"\n');
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-C", cargoRepo, "init", "-q"],
    { env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } },
  );
  expect(await check(NodePath.join(cargoRepo, "rust-target"))).toBeNull();
  expect(await check(NodePath.join(cargoRepo, "target-linux", "debug"))).toBeNull();
  expect(await check(NodePath.join(cargoRepo, "target-linux", "secrets"))).toContain(
    "inside git checkout",
  );
});

it("refuses tracked files inside scoped cargo-target subpaths", async () => {
  const trackedDebug = NodePath.join(repo, "cargo-target", "debug");
  NodeFS.mkdirSync(trackedDebug, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(trackedDebug, "checked-in.bin"), "tracked\n");
  git("add", "-f", "cargo-target/debug/checked-in.bin");
  expect(await check(trackedDebug)).toContain("contains tracked files");
  git("rm", "--cached", "-q", "cargo-target/debug/checked-in.bin");
  NodeFS.rmSync(NodePath.join(trackedDebug, "checked-in.bin"));
});

it("refuses build output in a checkout when git cannot answer", async () => {
  expect(await check(NodePath.join(repo, "target"), true, gitCannotAnswer)).toContain(
    "could not check it for tracked files",
  );
});

it("holds agent proposals under /data to a final build output, tmp, or cache name", async () => {
  const devDataRoot = NodePath.join("/data", "Dev");
  expect(await check("/data/postgres/main")).toContain("not build output, tmp, or cache");
  expect(await check("/data/acme/tmp/main")).toContain("not build output, tmp, or cache");
  expect(await check("/data/postgres/main", false)).toBeNull();
  expect(await check("/data/acme/tmp")).toBeNull();
  expect(await check("/data/acme/web/dist")).toBeNull();
  expect(await check(NodePath.join(devDataRoot, "repo"))).toContain("repository root");
  expect(await check(NodePath.join(devDataRoot, "npm-cache"))).toBeNull();
  expect(await check(NodePath.join(devDataRoot, "uv-cache", "archive-v0"))).toBeNull();
  expect(await check("/data/acme/tools/cert-cache")).toBeNull();
  expect(await check("/data/acme/app/cargo-target")).toBeNull();
  expect(await check("/data/acme/app/cargo-target/debug")).toBeNull();
  expect(await check("/data/acme/app/cargo-target/secrets")).toContain(
    "not build output, tmp, or cache",
  );
  expect(await check("/data/acme/app/rust-target")).toBeNull();
  expect(await check("/data/acme/app/target-x86_64/debug")).toBeNull();
  expect(await check("/data/acme/proofs/w1/.lake")).toBeNull();
  expect(await check("/data/acme/app/browser-cache")).toBeNull();
  expect(await check(NodePath.join(devDataRoot, "myrepo", "cache", "gradle"))).toBeNull();
  expect(await check("/data/project/cache/huggingface")).toBeNull();
  expect(await check("/data/project/cache/go-build")).toBeNull();
  expect(await check("/data/project/caches/ep_compiled")).toBeNull();
  expect(await check(NodePath.join(devDataRoot, "myrepo", "scratch", "hf_cache"))).toBeNull();
  expect(await check("/data/cache")).toBeNull();
  expect(await check("/data/cache/pip")).toBeNull();
  expect(await check("/data/postgres")).toContain("outside allowed roots");
  expect(await check("/data/backups/daily")).toContain("not build output, tmp, or cache");
});

it("allows dedicated tool cache dirs under ~/.local/share and refuses non-cache or file targets", async () => {
  const renovateCache = NodePath.join(
    home,
    ".local",
    "share",
    "ship-queue",
    "dependencies",
    "renovate-cache",
  );
  const toolHfCache = NodePath.join(home, ".local", "share", "mltool", "hf_cache");
  const keyrings = NodePath.join(home, ".local", "share", "keyrings");
  const toolData = NodePath.join(home, ".local", "share", "ship-queue", "database");
  const cacheDb = NodePath.join(home, ".local", "share", "ship-queue", "cache_db");
  const keyringCache = NodePath.join(home, ".local", "share", "keyrings", "my-cache");
  const nestedUnderShareCache = NodePath.join(renovateCache, "sub");
  const topLevelShareCache = NodePath.join(home, ".local", "share", "cache");
  const liveDbFile = NodePath.join(renovateCache, "state.sqlite");
  for (const dir of [
    renovateCache,
    toolHfCache,
    keyrings,
    toolData,
    cacheDb,
    keyringCache,
    nestedUnderShareCache,
    topLevelShareCache,
  ]) {
    NodeFS.mkdirSync(dir, { recursive: true });
  }
  NodeFS.writeFileSync(liveDbFile, "sqlite");

  expect(await check(renovateCache)).toBeNull();
  expect(await check(toolHfCache)).toBeNull();
  expect(await check(keyrings)).toContain("outside allowed cache/Dev subpaths");
  expect(await check(toolData)).toContain("outside allowed cache/Dev subpaths");
  expect(await check(cacheDb)).toContain("outside allowed cache/Dev subpaths");
  expect(await check(keyringCache)).toContain("outside allowed cache/Dev subpaths");
  expect(await check(nestedUnderShareCache)).toContain("outside allowed cache/Dev subpaths");
  expect(await check(topLevelShareCache)).toContain("outside allowed cache/Dev subpaths");
  expect(await check(NodePath.join(home, "Documents"))).toContain(
    "outside allowed cache/Dev subpaths",
  );
  expect(await check(liveDbFile)).toContain("must be a directory");

  const protectedCheck = await validateReaperPolicyRules(
    [{ path: renovateCache, maxAgeDays: 7, keepLatest: 0, enabled: true }],
    [renovateCache],
    home,
    tracksFiles,
    { agentProposal: true },
  );
  expect(protectedCheck.ok ? null : protectedCheck.error).toContain("hard-protected T3 history");
});

it("allows untracked home caches even when $HOME holds a .git directory or dotfiles repo", async () => {
  const dotfilesHome = NodePath.join(root, "dotfiles-home");
  const uvArchive = NodePath.join(dotfilesHome, ".cache", "uv", "archive-v0");
  const gradleCaches = NodePath.join(dotfilesHome, ".gradle", "caches");
  const tritonCache = NodePath.join(dotfilesHome, ".triton", "cache");
  const stateCache = NodePath.join(dotfilesHome, ".local", "state", "playbook", "cache", "tools");
  const statePrivate = NodePath.join(dotfilesHome, ".local", "state", "host-guards");
  for (const dir of [uvArchive, gradleCaches, tritonCache, stateCache, statePrivate]) {
    NodeFS.mkdirSync(dir, { recursive: true });
  }
  const checkHome = async (path: string, git = tracksFiles) => {
    const result = await validateReaperPolicyRules(
      [{ path, maxAgeDays: 7, keepLatest: 0, enabled: false }],
      [],
      dotfilesHome,
      git,
      { agentProposal: true },
    );
    return result.ok ? null : result.error;
  };

  // Stray empty $HOME/.git directory (not a real repository).
  NodeFS.mkdirSync(NodePath.join(dotfilesHome, ".git"), { recursive: true });
  expect(await checkHome(uvArchive)).toBeNull();
  expect(await checkHome(gradleCaches)).toBeNull();
  expect(await checkHome(tritonCache)).toBeNull();
  expect(await checkHome(stateCache)).toBeNull();
  expect(await checkHome(statePrivate)).toContain("inside git checkout");

  // Real dotfiles repository at $HOME: untracked caches pass, tracked files fail.
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-C", dotfilesHome, "init", "-q"],
    {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    },
  );
  expect(await checkHome(uvArchive)).toBeNull();
  expect(await checkHome(gradleCaches)).toBeNull();
  expect(await checkHome(uvArchive, gitCannotAnswer)).toContain(
    "could not check it for tracked files",
  );

  const trackedFile = NodePath.join(tritonCache, "kept.txt");
  NodeFS.writeFileSync(trackedFile, "tracked\n");
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-C", dotfilesHome, "add", trackedFile],
    { env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } },
  );
  expect(await checkHome(tritonCache)).toContain("contains tracked files");

  // Symlinked $HOME/.git still runs the tracked-file check (never skipped).
  const symlinkHome = NodePath.join(root, "symlink-home");
  const symlinkCache = NodePath.join(symlinkHome, ".gradle", "caches");
  NodeFS.mkdirSync(symlinkCache, { recursive: true });
  NodeFS.symlinkSync(NodePath.join(dotfilesHome, ".git"), NodePath.join(symlinkHome, ".git"));
  const symlinkRes = await validateReaperPolicyRules(
    [{ path: symlinkCache, maxAgeDays: 7, keepLatest: 0, enabled: false }],
    [],
    symlinkHome,
    gitCannotAnswer,
    { agentProposal: true },
  );
  expect(symlinkRes.ok ? null : symlinkRes.error).toContain("could not check it for tracked files");

  const cacheRepo = NodePath.join(home, "Dev", "build-cache");
  NodeFS.mkdirSync(cacheRepo, { recursive: true });
  expect(await check(NodePath.join("/data", "Dev", "build-cache"))).toContain("repository root");
  expect(await check(NodePath.join("/data", "Dev", "build-cache", "secrets"))).toContain(
    "not build output, tmp, or cache",
  );
});

it("skips a saved rule at sweep time once its parent has become a repo", async () => {
  const parent = NodePath.join(root, "later-repo");
  const output = NodePath.join(parent, "reports");
  NodeFS.mkdirSync(output, { recursive: true });
  const old = NodePath.join(output, "old.txt");
  NodeFS.writeFileSync(old, "old\n");
  const nowMs = 1_767_225_600_000;
  const longAgo = (nowMs - 90 * 86_400_000) / 1000;
  NodeFS.utimesSync(old, longAgo, longAgo);
  const rule = { path: output, maxAgeDays: 7, keepLatest: 0, enabled: true };
  const logs: string[] = [];
  const ctx = {
    uid: process.getuid?.() ?? -1,
    nowMs,
    guard: new PathGuard([]),
    dryRun: true,
    log: (line: string) => void logs.push(line),
    homeDir: home,
    historyRoots: [],
  };
  expect((await sweepApprovedPolicy([rule], ctx, tracksFiles)).removed).toBe(1);

  NodeFS.mkdirSync(NodePath.join(parent, ".git"));
  expect((await sweepApprovedPolicy([rule], { ...ctx, dryRun: false }, tracksFiles)).removed).toBe(
    0,
  );
  expect(NodeFS.existsSync(old)).toBe(true);
  expect(logs.at(-1)).toContain("Skipped approved rule");
});

it("refuses and skips cleanup rules overlapping ~/.local/share/ship-queue-ci or its symlinked tool runtimes", async () => {
  const ciHome = NodePath.join(root, "ci-home");
  const ciDir = NodePath.join(ciHome, ".local", "share", "ship-queue-ci");
  const ciBinDir = NodePath.join(ciDir, "bin");
  const runtimeDir = NodePath.join(ciHome, "Dev", "devtools", "renovate-pilot-runtime");
  const runtimeNodeModules = NodePath.join(runtimeDir, "node_modules");
  const runtimePkg = NodePath.join(runtimeNodeModules, "renovate");
  const ktlintDir = NodePath.join(ciHome, "Dev", "ship-queue-ci", "ktlint-1.8.0");
  const ktlintBin = NodePath.join(ktlintDir, "ktlint");
  const unrelatedNodeModules = NodePath.join(ciHome, "Dev", "other", "node_modules");
  NodeFS.mkdirSync(ciBinDir, { recursive: true });
  NodeFS.mkdirSync(runtimePkg, { recursive: true });
  NodeFS.mkdirSync(ktlintDir, { recursive: true });
  NodeFS.writeFileSync(ktlintBin, "#!/bin/sh\n");
  NodeFS.mkdirSync(unrelatedNodeModules, { recursive: true });
  NodeFS.symlinkSync(runtimeDir, NodePath.join(ciDir, "renovate"));
  NodeFS.symlinkSync(ktlintBin, NodePath.join(ciBinDir, "ktlint"));
  // Broad/misconfigured symlinks must not over-block unrelated cleanup rules.
  NodeFS.symlinkSync(ciHome, NodePath.join(ciDir, "bad-home"));
  NodeFS.symlinkSync("..", NodePath.join(ciDir, "bad-parent"));
  NodeFS.symlinkSync(NodePath.join(ciHome, "Dev"), NodePath.join(ciDir, "bad-dev"));
  NodeFS.symlinkSync("/data/Dev", NodePath.join(ciDir, "bad-data-dev"));
  NodeFS.symlinkSync("/", NodePath.join(ciDir, "bad-root"));

  const pkgFile = NodePath.join(runtimePkg, "index.js");
  NodeFS.writeFileSync(pkgFile, "module.exports = {};\n");
  const nowMs = 1_767_225_600_000;
  const longAgo = (nowMs - 90 * 86_400_000) / 1000;
  NodeFS.utimesSync(pkgFile, longAgo, longAgo);
  NodeFS.utimesSync(runtimePkg, longAgo, longAgo);

  const checkCi = async (path: string, agentProposal = true) => {
    const res = await validateReaperPolicyRules(
      [{ path, maxAgeDays: 14, keepLatest: 0, enabled: true }],
      [],
      ciHome,
      tracksFiles,
      { agentProposal },
    );
    return res.ok ? null : res.error;
  };

  expect(await checkCi(NodePath.join(ciDir, "node-cache"))).toContain(
    "installed CI tool runtime directory",
  );
  expect(await checkCi(runtimeNodeModules, true)).toContain("installed CI tool runtime renovate");
  expect(await checkCi(runtimeNodeModules, false)).toContain("installed CI tool runtime renovate");
  expect(await checkCi(ktlintDir, false)).toContain("installed CI tool runtime ktlint");
  expect(await checkCi(unrelatedNodeModules, true)).toBeNull();

  const logs: string[] = [];
  const sweep = await sweepApprovedPolicy(
    [{ path: runtimeNodeModules, maxAgeDays: 14, keepLatest: 0, enabled: true }],
    {
      uid: process.getuid?.() ?? -1,
      nowMs,
      guard: new PathGuard([]),
      dryRun: false,
      log: (line: string) => void logs.push(line),
      homeDir: ciHome,
      historyRoots: [],
    },
    tracksFiles,
  );
  expect(sweep.removed).toBe(0);
  expect(NodeFS.existsSync(pkgFile)).toBe(true);
  expect(logs.at(-1)).toContain("Skipped approved rule");
});

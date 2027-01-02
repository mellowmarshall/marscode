// oxlint-disable effecttsgo/node-builtin-import -- Real-Git and real-symlink tests for the native fleet worktrees panel and async root prober.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { defaultRootFsOps, type RootFsOps, type RootStatInfo } from "./FleetWorktreeRootFs.ts";
import { createFleetWorktreeRootProber } from "./FleetWorktreeRoots.ts";
import {
  makeFleetWorktreesCollector,
  makeFleetWorktreesCollectorWithOptions,
  parseWorktreeListPorcelainZ,
} from "./FleetWorktrees.ts";

const NOW = "2026-11-27T12:00:00Z";
const NOW_MS = Date.parse(NOW);
const RECENT = "2026-11-27T11:00:00Z";
const MONTH_AGO = "2026-10-27T12:00:00Z";

const mergedHeads = new Map<string, string>();
let branchPullRequestCalls = 0;

const platformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const testLayer = GitWorkflowService.layer.pipe(
  Layer.provide(
    Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
      resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
      detect: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
    }),
  ),
  Layer.provideMerge(
    Layer.mock(GitManager.GitManager)({
      // Stands in for the GitHub host: the branch's pull request merged at a recorded head.
      branchPullRequest: ({ branch }) => {
        branchPullRequestCalls += 1;
        const headSha = mergedHeads.get(branch);
        return Effect.succeed(
          headSha === undefined
            ? null
            : ({
                state: "merged",
                headRef: branch,
                baseRef: "main",
                headSha,
              } as GitManager.GitBranchPullRequest),
        );
      },
    }),
  ),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-fleet-worktrees-" }).pipe(
      Layer.provide(platformLayer),
    ),
  ),
  Layer.provideMerge(platformLayer),
);

it.layer(platformLayer)("FleetWorktrees", (it) => {
  it.effect(
    "reports dirty, merged, stale, and stuck linked worktrees of each project repository",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const tmp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fleet-wt-" });
        const upstream = `${tmp}/upstream`;
        const primary = `${tmp}/primary`;
        yield* fileSystem.makeDirectory(upstream);

        const git = (cwd: string, args: ReadonlyArray<string>, date = RECENT) =>
          driver.execute({
            operation: "test.fleetWorktrees",
            cwd,
            args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
            env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
          });
        const head = (cwd: string) =>
          git(cwd, ["rev-parse", "HEAD"]).pipe(Effect.map((r) => r.stdout.trim()));

        yield* git(upstream, ["init", "-b", "main"]);
        yield* git(upstream, ["commit", "--allow-empty", "-m", "init"]);
        yield* git(tmp, ["clone", upstream, primary]);

        // Merged: its pull request merged at this exact head (squash merge, so not integrated).
        yield* git(primary, ["worktree", "add", "-b", "feat/merged", `${tmp}/wt-merged`]);
        yield* git(`${tmp}/wt-merged`, ["commit", "--allow-empty", "-m", "merged work"]);
        mergedHeads.set("feat/merged", yield* head(`${tmp}/wt-merged`));

        // Dirty: an uncommitted file in a fresh worktree.
        yield* git(primary, ["worktree", "add", "-b", "feat/dirty", `${tmp}/wt-dirty`]);
        yield* fileSystem.writeFileString(`${tmp}/wt-dirty/notes.txt`, "wip\n");

        // Stale and stuck: a month-old commit that never reached origin.
        yield* git(primary, ["worktree", "add", "-b", "feat/old", `${tmp}/wt-old`]);
        yield* git(`${tmp}/wt-old`, ["commit", "--allow-empty", "-m", "old work"], MONTH_AGO);

        const collector = yield* makeFleetWorktreesCollector;
        // The primary and one of its worktrees are both projects; the repository counts once.
        const panel = yield* collector.collect({
          projectRoots: [primary, `${tmp}/wt-dirty`, `${tmp}/not-a-repo`],
          nowMs: NOW_MS,
        });

        assert.strictEqual(panel.repos.length, 1);
        const repo = panel.repos[0]!;
        assert.strictEqual(repo.repo, "primary");
        const byBranch = new Map(repo.items.map((item) => [item.branch, item]));
        assert.deepEqual([...byBranch.keys()].toSorted(), [
          "feat/dirty",
          "feat/merged",
          "feat/old",
        ]);

        const merged = byBranch.get("feat/merged")!;
        assert.strictEqual(merged.merged, true);
        assert.strictEqual(merged.ahead, 1);
        assert.strictEqual(merged.stale, false);
        assert.strictEqual(merged.stuck, undefined);

        const dirty = byBranch.get("feat/dirty")!;
        assert.strictEqual(dirty.dirty, true);
        assert.strictEqual(dirty.merged, undefined);
        assert.strictEqual(dirty.stale, false);
        assert.strictEqual(dirty.stuck, undefined);
        assert.strictEqual(dirty.last_commit_at.slice(0, 10), "2026-11-27");

        const old = byBranch.get("feat/old")!;
        assert.strictEqual(old.stale, true);
        assert.strictEqual(old.stuck, true);
        assert.strictEqual(old.unpushed, 1);
        assert.strictEqual(old.dirty, undefined);

        assert.deepEqual(
          { total: panel.total, dirty: panel.dirty, merged: panel.merged, stale: panel.stale },
          { total: 3, dirty: 1, merged: 1, stale: 1 },
        );
        assert.strictEqual(panel.stuck, 1);

        // Repeat collect reuses cached PR/commit facts without re-querying GitHub, while still seeing new dirty edits.
        const prCallsAfterFirst = branchPullRequestCalls;
        yield* fileSystem.writeFileString(`${tmp}/wt-old/new-edit.txt`, "changed\n");
        const panel2 = yield* collector.collect({
          projectRoots: [primary, `${tmp}/wt-dirty`, `${tmp}/not-a-repo`],
          nowMs: NOW_MS + 10_000,
        });
        assert.strictEqual(branchPullRequestCalls, prCallsAfterFirst);
        assert.strictEqual(panel2.dirty, 2);
        assert.strictEqual(panel2.merged, 1);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "parses NUL-delimited worktree porcelain output including detached and prunable entries",
    () =>
      Effect.sync(() => {
        const sample = [
          "worktree /repo/primary",
          "HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "branch refs/heads/main",
          "",
          "worktree /repo/wt with spaces",
          "HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "detached",
          "",
          "worktree /repo/wt-gone",
          "HEAD cccccccccccccccccccccccccccccccccccccccc",
          "branch refs/heads/feat/gone",
          "prunable gitdir file points to non-existent location",
          "",
        ].join("\0");
        assert.deepEqual(parseWorktreeListPorcelainZ(sample), [
          {
            path: "/repo/primary",
            headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            branch: "main",
            prunable: false,
          },
          {
            path: "/repo/wt with spaces",
            headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            branch: "",
            prunable: false,
          },
          {
            path: "/repo/wt-gone",
            headSha: "cccccccccccccccccccccccccccccccccccccccc",
            branch: "feat/gone",
            prunable: true,
          },
        ]);
      }),
  );

  it.effect("returns an empty panel when no project has linked worktrees", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fleet-wt-solo-" });
      yield* driver.execute({ operation: "test.init", cwd, args: ["init", "-b", "main"] });
      const collector = yield* makeFleetWorktreesCollector;
      const panel = yield* collector.collect({ projectRoots: [cwd], nowMs: NOW_MS });
      assert.deepEqual(panel, { total: 0, dirty: 0, stale: 0, merged: 0, stuck: 0, repos: [] });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("refuses symlinks along project roots without descending into the symlink target", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const tmp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fleet-wt-sym-" });
      const realParent = NodePath.join(tmp, "real-mount");
      const realPrimary = NodePath.join(realParent, "repo");
      const realWorktree = NodePath.join(realParent, "wt-1");
      const symlinkParent = NodePath.join(tmp, "symlink-mount");
      const symlinkedRoot = NodePath.join(symlinkParent, "repo");

      yield* fileSystem.makeDirectory(realPrimary, { recursive: true });
      const git = (cwd: string, args: ReadonlyArray<string>) =>
        driver.execute({
          operation: "test.fleetWorktreesSymlink",
          cwd,
          args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
          env: { ...process.env, GIT_AUTHOR_DATE: RECENT, GIT_COMMITTER_DATE: RECENT },
        });
      yield* git(realPrimary, ["init", "-b", "main"]);
      yield* git(realPrimary, ["commit", "--allow-empty", "-m", "init"]);
      yield* git(realPrimary, ["worktree", "add", "-b", "feat/one", realWorktree]);
      yield* Effect.promise(() => NodeFSP.symlink(realParent, symlinkParent));

      const statCalls: string[] = [];
      const spyingFs: RootFsOps = {
        ...defaultRootFsOps,
        lstat: (path) => {
          statCalls.push(path);
          return defaultRootFsOps.lstat(path);
        },
      };

      const collector = yield* makeFleetWorktreesCollectorWithOptions({ fs: spyingFs });
      const panel = yield* collector.collect({
        projectRoots: [symlinkedRoot],
        nowMs: NOW_MS,
      });

      assert.strictEqual(panel.total, 0);
      assert.deepEqual(panel.repos, []);
      // Must stop at symlink-mount and never descend into symlink-mount/repo or symlink-mount/repo/.git.
      const descendedIntoTarget = statCalls.some(
        (p) => p.endsWith("/symlink-mount/repo") || p.includes("/symlink-mount/repo/"),
      );
      assert.strictEqual(descendedIntoTarget, false);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "refuses symlinked .git, commondir, worktrees dir, and linked worktree paths while keeping real worktrees",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const tmp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fleet-wt-sym-parts-" });
        const git = (cwd: string, args: ReadonlyArray<string>) =>
          driver.execute({
            operation: "test.fleetWorktreesSymlinkParts",
            cwd,
            args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
            env: { ...process.env, GIT_AUTHOR_DATE: RECENT, GIT_COMMITTER_DATE: RECENT },
          });

        // Repo A: symlinked .git directory.
        const realGitHost = NodePath.join(tmp, "real-git-host");
        const symlinkedDotGitRepo = NodePath.join(tmp, "sym-dotgit-repo");
        yield* fileSystem.makeDirectory(realGitHost, { recursive: true });
        yield* fileSystem.makeDirectory(symlinkedDotGitRepo, { recursive: true });
        yield* git(realGitHost, ["init", "-b", "main"]);
        yield* git(realGitHost, ["commit", "--allow-empty", "-m", "init"]);
        yield* git(realGitHost, ["worktree", "add", "-b", "feat/a", NodePath.join(tmp, "wt-a")]);
        yield* Effect.promise(() =>
          NodeFSP.symlink(
            NodePath.join(realGitHost, ".git"),
            NodePath.join(symlinkedDotGitRepo, ".git"),
          ),
        );

        // Repo B: symlinked .git/worktrees directory.
        const symlinkedWorktreesRepo = NodePath.join(tmp, "sym-worktrees-repo");
        const externalWorktreesDir = NodePath.join(tmp, "external-worktrees-meta");
        yield* fileSystem.makeDirectory(symlinkedWorktreesRepo, { recursive: true });
        yield* git(symlinkedWorktreesRepo, ["init", "-b", "main"]);
        yield* git(symlinkedWorktreesRepo, ["commit", "--allow-empty", "-m", "init"]);
        yield* git(symlinkedWorktreesRepo, [
          "worktree",
          "add",
          "-b",
          "feat/b",
          NodePath.join(tmp, "wt-b"),
        ]);
        yield* Effect.promise(() =>
          NodeFSP.rename(
            NodePath.join(symlinkedWorktreesRepo, ".git", "worktrees"),
            externalWorktreesDir,
          ),
        );
        yield* Effect.promise(() =>
          NodeFSP.symlink(
            externalWorktreesDir,
            NodePath.join(symlinkedWorktreesRepo, ".git", "worktrees"),
          ),
        );

        // Repo C: symlinked commondir inside linked worktree metadata.
        const symlinkedCommondirRepo = NodePath.join(tmp, "sym-commondir-repo");
        const wtC = NodePath.join(tmp, "wt-c");
        yield* fileSystem.makeDirectory(symlinkedCommondirRepo, { recursive: true });
        yield* git(symlinkedCommondirRepo, ["init", "-b", "main"]);
        yield* git(symlinkedCommondirRepo, ["commit", "--allow-empty", "-m", "init"]);
        yield* git(symlinkedCommondirRepo, ["worktree", "add", "-b", "feat/c", wtC]);
        const wtCMeta = NodePath.join(symlinkedCommondirRepo, ".git", "worktrees", "wt-c");
        const commondirTarget = NodePath.join(tmp, "commondir-real");
        yield* Effect.promise(() =>
          NodeFSP.rename(NodePath.join(wtCMeta, "commondir"), commondirTarget),
        );
        yield* Effect.promise(() =>
          NodeFSP.symlink(commondirTarget, NodePath.join(wtCMeta, "commondir")),
        );

        // Repo D: real repo with one real linked worktree and one linked worktree replaced by a symlink.
        const repoD = NodePath.join(tmp, "repo-d");
        const wtDReal = NodePath.join(tmp, "wt-d-real");
        const wtDSymTarget = NodePath.join(tmp, "wt-d-sym-target");
        const wtDSym = NodePath.join(tmp, "wt-d-sym");
        yield* fileSystem.makeDirectory(repoD, { recursive: true });
        yield* git(repoD, ["init", "-b", "main"]);
        yield* git(repoD, ["commit", "--allow-empty", "-m", "init"]);
        yield* git(repoD, ["worktree", "add", "-b", "feat/d-real", wtDReal]);
        yield* git(repoD, ["worktree", "add", "-b", "feat/d-sym", wtDSym]);
        yield* Effect.promise(() => NodeFSP.rename(wtDSym, wtDSymTarget));
        yield* Effect.promise(() => NodeFSP.symlink(wtDSymTarget, wtDSym));

        const collector = yield* makeFleetWorktreesCollector;
        const panel = yield* collector.collect({
          projectRoots: [symlinkedDotGitRepo, symlinkedWorktreesRepo, wtC, repoD],
          nowMs: NOW_MS,
        });

        assert.strictEqual(panel.repos.length, 1);
        assert.strictEqual(panel.repos[0]?.repo, "repo-d");
        assert.deepEqual(
          panel.repos[0]?.items.map((item) => item.branch),
          ["feat/d-real"],
        );
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect(
    "allows darwin /var system symlink only on darwin and rejects network/dotdot paths",
    () =>
      Effect.gen(function* () {
        const dirStat: RootStatInfo = {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          size: 0,
        };
        const symStat: RootStatInfo = {
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => true,
          size: 0,
        };
        const validPaths = new Set([
          "/private",
          "/private/var",
          "/private/var/folders",
          "/private/var/folders/repo",
          "/private/var/folders/repo/.git",
          "/private/var/folders/repo/.git/worktrees",
        ]);
        const statCalls: string[] = [];
        const mockFs: RootFsOps = {
          lstat: async (p) => {
            statCalls.push(p);
            if (p === "/var") return symStat;
            if (validPaths.has(p)) return dirStat;
            const err = new Error("ENOENT") as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          },
          readlink: async (p) => (p === "/var" ? "private/var" : "/elsewhere"),
          readFile: async () => "",
        };

        const darwinProber = createFleetWorktreeRootProber({
          fs: mockFs,
          platform: "darwin",
          jitter: () => 0,
        });
        const darwinCandidates = yield* darwinProber.filterCandidateRoots(
          [
            "/var/folders/repo",
            "//server/share/repo",
            "\\\\server\\share\\repo",
            "/private/var/folders/../folders/repo",
          ],
          darwinProber.startSweep(NOW_MS),
        );
        assert.deepEqual(darwinCandidates, ["/var/folders/repo"]);
        assert.strictEqual(
          statCalls.some((p) => p.includes("server")),
          false,
        );

        const linuxProber = createFleetWorktreeRootProber({
          fs: mockFs,
          platform: "linux",
          jitter: () => 0,
        });
        const linuxCandidates = yield* linuxProber.filterCandidateRoots(
          ["/var/folders/repo"],
          linuxProber.startSweep(NOW_MS),
        );
        assert.deepEqual(linuxCandidates, []);
      }),
  );

  it.effect(
    "bounds concurrency below libuv threadpool, keeps event loop responsive, and quarantines timed-out roots with single-flight recovery",
    () =>
      Effect.gen(function* () {
        const dirStat: RootStatInfo = {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          size: 0,
        };

        // 1. Concurrency bound <= 2 across 6 distinct roots using deterministic Queue gates.
        let inFlight = 0;
        let maxInFlight = 0;
        const gateQueue = yield* Queue.unbounded<() => void>();
        const concurrencyFs: RootFsOps = {
          lstat: async (p) => {
            if (p.endsWith("/.git/worktrees")) {
              inFlight += 1;
              maxInFlight = Math.max(maxInFlight, inFlight);
              await new Promise<void>((resolve) => {
                Queue.offerUnsafe(gateQueue, resolve);
              });
              inFlight -= 1;
            }
            return dirStat;
          },
          readlink: async () => "",
          readFile: async () => "",
        };
        const concurrencyProber = createFleetWorktreeRootProber({
          fs: concurrencyFs,
          platform: "linux",
          concurrency: 2,
          probeTimeoutMs: 500,
          jitter: () => 0,
        });
        const roots = ["/r1", "/r2", "/r3", "/r4", "/r5", "/r6"];
        const concurrencyFiber = yield* Effect.forkChild(
          concurrencyProber.filterCandidateRoots(roots, concurrencyProber.startSweep(NOW_MS)),
        );
        // Drain each batch deterministically via Queue.take, verifying <= 2 concurrent probes.
        const firstGate = yield* Queue.take(gateQueue);
        const secondGate = yield* Queue.take(gateQueue);
        assert.strictEqual(maxInFlight, 2);
        firstGate();
        secondGate();
        for (let i = 2; i < roots.length; i += 1) {
          const release = yield* Queue.take(gateQueue);
          assert.strictEqual(maxInFlight <= 2, true);
          release();
        }
        const found = yield* Fiber.join(concurrencyFiber);
        assert.strictEqual(found.length, 6);
        assert.strictEqual(maxInFlight, 2);

        // 2. Hung mount prefix: sibling fibers keep executing (non-blocking), sibling roots share
        //    single-flight and fail fast on prefix cooldown, stuck OS call is never duplicated
        //    after cooldown, and recovery succeeds once the stuck OS call settles.
        let slowMountCalls = 0;
        const slowMountEntered = yield* Deferred.make<void>();
        const hungMountResolvers: Array<() => void> = [];
        let mountHealthy = false;
        const faultFs: RootFsOps = {
          lstat: async (p) => {
            if (p === "/mnt/slow") {
              slowMountCalls += 1;
              if (!mountHealthy) {
                Deferred.doneUnsafe(slowMountEntered, Exit.void);
                await new Promise<void>((resolve) => {
                  hungMountResolvers.push(resolve);
                });
              }
              return dirStat;
            }
            return dirStat;
          },
          readlink: async () => "",
          readFile: async () => "",
        };
        const faultProber = createFleetWorktreeRootProber({
          fs: faultFs,
          platform: "linux",
          concurrency: 2,
          probeTimeoutMs: 60,
          cacheTtlMs: 30_000,
          slowCooldownMs: 60_000,
          jitter: () => 0,
        });

        const firstFiber = yield* Effect.forkChild(
          faultProber.filterCandidateRoots(
            ["/mnt/slow/repo-a", "/mnt/slow/repo-b", "/mnt/slow/repo-c", "/local/healthy"],
            faultProber.startSweep(NOW_MS),
          ),
        );
        yield* Deferred.await(slowMountEntered);
        // Sibling fiber runs freely while /mnt/slow is pending (proves event loop is unblocked).
        let siblingRuns = 0;
        const siblingFiber = yield* Effect.forkChild(
          Effect.gen(function* () {
            for (let i = 0; i < 3; i += 1) {
              siblingRuns += 1;
              yield* Effect.yieldNow;
            }
          }),
        );
        yield* Fiber.join(siblingFiber);
        assert.strictEqual(siblingRuns, 3);

        yield* TestClock.adjust("60 millis");
        const first = yield* Fiber.join(firstFiber);
        assert.deepEqual(first, ["/local/healthy"]);
        // Single-flight deduplicated repo-a & repo-b, and prefix cooldown stopped repo-c.
        assert.strictEqual(slowMountCalls, 1);

        // Within cooldown: zero new calls to /mnt/slow.
        const second = yield* faultProber.filterCandidateRoots(
          ["/mnt/slow/repo-a", "/local/healthy"],
          faultProber.startSweep(NOW_MS + 10_000),
        );
        assert.deepEqual(second, ["/local/healthy"]);
        assert.strictEqual(slowMountCalls, 1);

        // Past cooldown, but original OS promise is STILL pending: must NOT pile a 2nd libuv call.
        const third = yield* faultProber.filterCandidateRoots(
          ["/mnt/slow/repo-a"],
          faultProber.startSweep(NOW_MS + 70_000),
        );
        assert.deepEqual(third, []);
        assert.strictEqual(slowMountCalls, 1);

        // Once the hung OS call settles, recovery succeeds IMMEDIATELY after the single cooldown
        // (no 2x cooldown doubling from the fast-fail probe during `third`).
        mountHealthy = true;
        while (hungMountResolvers.length > 0) {
          hungMountResolvers.shift()?.();
        }
        yield* Effect.forEach([1, 2, 3, 4, 5], () => Effect.promise(() => Promise.resolve()));
        const recovered = yield* faultProber.filterCandidateRoots(
          ["/mnt/slow/repo-a"],
          faultProber.startSweep(NOW_MS + 70_001),
        );
        assert.deepEqual(recovered, ["/mnt/slow/repo-a"]);
        assert.strictEqual(slowMountCalls, 2);
      }),
  );

  it.effect(
    "enforces OS-level bulkhead across >2 distinct hung mounts without poisoning shed roots",
    () =>
      Effect.gen(function* () {
        const dirStat: RootStatInfo = {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          size: 0,
        };
        const flushMicrotasks = Effect.forEach([1, 2, 3, 4, 5], () =>
          Effect.promise(() => Promise.resolve()),
        );

        let unsettledOsCalls = 0;
        let maxUnsettledOsCalls = 0;
        const nas1Entered = yield* Deferred.make<void>();
        const nas2Entered = yield* Deferred.make<void>();
        const hungByMount = new Map<string, () => void>();
        const bulkheadFs: RootFsOps = {
          lstat: async (p) => {
            if (/^\/mnt\/nas[1-4]$/.test(p)) {
              unsettledOsCalls += 1;
              maxUnsettledOsCalls = Math.max(maxUnsettledOsCalls, unsettledOsCalls);
              if (p === "/mnt/nas1" || p === "/mnt/nas2") {
                await new Promise<void>((resolve) => {
                  hungByMount.set(p, resolve);
                  Deferred.doneUnsafe(p === "/mnt/nas1" ? nas1Entered : nas2Entered, Exit.void);
                });
              }
              unsettledOsCalls -= 1;
            }
            return dirStat;
          },
          readlink: async () => "",
          readFile: async () => "",
        };
        const bulkheadProber = createFleetWorktreeRootProber({
          fs: bulkheadFs,
          platform: "linux",
          concurrency: 2,
          probeTimeoutMs: 60,
          slowCooldownMs: 60_000,
          jitter: () => 0,
        });

        const sweep1Fiber = yield* Effect.forkChild(
          bulkheadProber.filterCandidateRoots(
            ["/mnt/nas1/a", "/mnt/nas2/b", "/mnt/nas3/c", "/mnt/nas4/d"],
            bulkheadProber.startSweep(NOW_MS),
          ),
        );
        yield* Deferred.await(nas1Entered);
        yield* Deferred.await(nas2Entered);
        yield* TestClock.adjust("60 millis");
        const sweep1 = yield* Fiber.join(sweep1Fiber);
        assert.deepEqual(sweep1, []);
        assert.strictEqual(maxUnsettledOsCalls, 2);
        assert.strictEqual(hungByMount.size, 2);

        hungByMount.get("/mnt/nas1")?.();
        yield* flushMicrotasks;
        const sweep2 = yield* bulkheadProber.filterCandidateRoots(
          ["/mnt/nas3/c", "/mnt/nas4/d"],
          bulkheadProber.startSweep(NOW_MS + 1_000),
        );
        assert.deepEqual(sweep2, ["/mnt/nas3/c", "/mnt/nas4/d"]);
        assert.strictEqual(maxUnsettledOsCalls, 2);
        hungByMount.get("/mnt/nas2")?.();
        yield* flushMicrotasks;
      }),
  );

  it.effect("does not poison fast shared prefixes on cumulative probe timeout", () =>
    Effect.gen(function* () {
      const dirStat: RootStatInfo = {
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
        size: 0,
      };
      const fileStat: RootStatInfo = {
        isDirectory: () => false,
        isFile: () => true,
        isSymbolicLink: () => false,
        size: 64,
      };
      const flushMicrotasks = Effect.forEach([1, 2, 3, 4, 5], () =>
        Effect.promise(() => Promise.resolve()),
      );

      const slowGitEntered = yield* Deferred.make<void>();
      const usersStatEntered = yield* Deferred.make<void>();
      let releaseSlowGit: (() => void) | null = null;
      let releaseUsersStat: (() => void) | null = null;
      let slowRun = true;
      const prefixFs: RootFsOps = {
        lstat: async (p) => {
          if (p === "/mnt/slow/wt/.git") {
            if (slowRun) {
              await new Promise<void>((resolve) => {
                releaseSlowGit = resolve;
                Deferred.doneUnsafe(slowGitEntered, Exit.void);
              });
            }
            return fileStat;
          }
          if (p === "/Users" && slowRun) {
            await new Promise<void>((resolve) => {
              releaseUsersStat = resolve;
              Deferred.doneUnsafe(usersStatEntered, Exit.void);
            });
            return dirStat;
          }
          return dirStat;
        },
        readlink: async () => "",
        readFile: async () => "gitdir: /Users/dev/repo/.git/worktrees/wt\n",
      };
      const prefixProber = createFleetWorktreeRootProber({
        fs: prefixFs,
        platform: "linux",
        concurrency: 2,
        probeTimeoutMs: 60,
        slowCooldownMs: 60_000,
        jitter: () => 0,
      });

      const slowFiber = yield* Effect.forkChild(
        prefixProber.filterCandidateRoots(["/mnt/slow/wt"], prefixProber.startSweep(NOW_MS)),
      );
      yield* Deferred.await(slowGitEntered);
      yield* TestClock.adjust("50 millis");
      (releaseSlowGit as (() => void) | null)?.();
      yield* Deferred.await(usersStatEntered);
      yield* TestClock.adjust("10 millis");
      assert.deepEqual(yield* Fiber.join(slowFiber), []);

      slowRun = false;
      (releaseUsersStat as (() => void) | null)?.();
      yield* flushMicrotasks;
      const healthy = yield* prefixProber.filterCandidateRoots(
        ["/Users/dev/repo"],
        prefixProber.startSweep(NOW_MS + 1_000),
      );
      assert.deepEqual(healthy, ["/Users/dev/repo"]);
    }),
  );

  it.effect("does not double root cooldown when fast-failing on an active prefix cooldown", () =>
    Effect.gen(function* () {
      const dirStat: RootStatInfo = {
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
        size: 0,
      };
      const flushMicrotasks = Effect.forEach([1, 2, 3, 4, 5], () =>
        Effect.promise(() => Promise.resolve()),
      );

      const jitterMountEntered = yield* Deferred.make<void>();
      let jitterStep = 0;
      let mountStalled = true;
      let releaseJitterMount: (() => void) | null = null;
      const jitterFs: RootFsOps = {
        lstat: async (p) => {
          if (p === "/mnt/jitter" && mountStalled) {
            await new Promise<void>((resolve) => {
              releaseJitterMount = resolve;
              Deferred.doneUnsafe(jitterMountEntered, Exit.void);
            });
          }
          return dirStat;
        },
        readlink: async () => "",
        readFile: async () => "",
      };
      const jitterProber = createFleetWorktreeRootProber({
        fs: jitterFs,
        platform: "linux",
        concurrency: 2,
        probeTimeoutMs: 60,
        slowCooldownMs: 60_000,
        jitter: () => (jitterStep++ === 0 ? 0 : 1),
      });
      const jFiber = yield* Effect.forkChild(
        jitterProber.filterCandidateRoots(["/mnt/jitter/repo"], jitterProber.startSweep(NOW_MS)),
      );
      yield* Deferred.await(jitterMountEntered);
      yield* TestClock.adjust("60 millis");
      assert.deepEqual(yield* Fiber.join(jFiber), []);
      mountStalled = false;
      (releaseJitterMount as (() => void) | null)?.();
      yield* flushMicrotasks;

      assert.deepEqual(
        yield* jitterProber.filterCandidateRoots(
          ["/mnt/jitter/repo"],
          jitterProber.startSweep(NOW_MS + 62_000),
        ),
        [],
      );
      assert.deepEqual(
        yield* jitterProber.filterCandidateRoots(
          ["/mnt/jitter/repo"],
          jitterProber.startSweep(NOW_MS + 67_000),
        ),
        ["/mnt/jitter/repo"],
      );
    }),
  );

  it.effect(
    "never leaks OS bulkhead slots when interrupted across every yield point under MaxOpsBeforeYield=1",
    () =>
      Effect.gen(function* () {
        const dirStat: RootStatInfo = {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          size: 0,
        };
        const prober = createFleetWorktreeRootProber({
          fs: {
            lstat: async () => dirStat,
            readlink: async () => "",
            readFile: async () => "",
          },
          platform: "linux",
          concurrency: 1,
          probeTimeoutMs: 60,
          jitter: () => 0,
        });

        for (let yieldStep = 0; yieldStep < 25; yieldStep += 1) {
          const fiber = yield* Effect.forkChild(
            prober.verifyDirectory("/a", prober.startSweep(NOW_MS + yieldStep)),
          );
          for (let i = 0; i < yieldStep; i += 1) {
            yield* Effect.yieldNow;
          }
          yield* Fiber.interrupt(fiber);
          // Flush any settled in-flight promise before checking the healthy probe.
          yield* Effect.forEach([1, 2, 3, 4], () => Effect.promise(() => Promise.resolve()));
          const healthy = yield* prober.verifyDirectory(
            "/healthy",
            prober.startSweep(NOW_MS + 10_000 + yieldStep),
          );
          assert.strictEqual(healthy, "/healthy");
        }
      }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 1)),
  );

  it.effect(
    "sheds immediately in O(1) when abandoned OS syscalls fill the bulkhead even below slowOpThresholdMs",
    () =>
      Effect.gen(function* () {
        const dirStat: RootStatInfo = {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          size: 0,
        };
        const flushMicrotasks = Effect.forEach([1, 2, 3, 4, 5], () =>
          Effect.promise(() => Promise.resolve()),
        );

        const nas1Step1 = yield* Deferred.make<void>();
        const nas2Step1 = yield* Deferred.make<void>();
        const nas1Hang = yield* Deferred.make<void>();
        const nas2Hang = yield* Deferred.make<void>();
        const step1Releases = new Map<string, () => void>();
        const hangReleases = new Map<string, () => void>();
        let healthyStatCalls = 0;

        const prober = createFleetWorktreeRootProber({
          fs: {
            lstat: async (p) => {
              if (p === "/mnt/nas1" || p === "/mnt/nas2") {
                await new Promise<void>((resolve) => {
                  step1Releases.set(p, resolve);
                  Deferred.doneUnsafe(p === "/mnt/nas1" ? nas1Step1 : nas2Step1, Exit.void);
                });
                return dirStat;
              }
              if (p === "/mnt/nas1/repo" || p === "/mnt/nas2/repo") {
                await new Promise<void>((resolve) => {
                  hangReleases.set(p, resolve);
                  Deferred.doneUnsafe(p === "/mnt/nas1/repo" ? nas1Hang : nas2Hang, Exit.void);
                });
                return dirStat;
              }
              if (p.startsWith("/h")) {
                healthyStatCalls += 1;
              }
              return dirStat;
            },
            readlink: async () => "",
            readFile: async () => "",
          },
          platform: "linux",
          concurrency: 2,
          probeTimeoutMs: 60,
          slowCooldownMs: 60_000,
          jitter: () => 0,
        });

        // Step 1: /mnt/nas1 and /mnt/nas2 consume 40ms of the 60ms timeout.
        const firstSweep = yield* Effect.forkChild(
          prober.filterCandidateRoots(
            ["/mnt/nas1/repo", "/mnt/nas2/repo"],
            prober.startSweep(NOW_MS),
          ),
        );
        yield* Deferred.await(nas1Step1);
        yield* Deferred.await(nas2Step1);
        yield* TestClock.adjust("40 millis");
        step1Releases.get("/mnt/nas1")?.();
        step1Releases.get("/mnt/nas2")?.();

        // Step 2: /mnt/nas1/repo and /mnt/nas2/repo hang for only 20ms (< 30ms slowOpThresholdMs).
        yield* Deferred.await(nas1Hang);
        yield* Deferred.await(nas2Hang);
        yield* TestClock.adjust("20 millis");
        assert.deepEqual(yield* Fiber.join(firstSweep), []);

        // Next sweep must shed immediately WITHOUT advancing TestClock (0ms, zero healthy OS calls).
        const shedResult = yield* prober.filterCandidateRoots(
          ["/h1", "/h2", "/h3", "/h4"],
          prober.startSweep(NOW_MS + 1_000),
        );
        assert.deepEqual(shedResult, []);
        assert.strictEqual(healthyStatCalls, 0);

        // Once one abandoned syscall settles, shedding lifts and healthy roots probe cleanly.
        hangReleases.get("/mnt/nas1/repo")?.();
        yield* flushMicrotasks;
        const recovered = yield* prober.filterCandidateRoots(
          ["/h1"],
          prober.startSweep(NOW_MS + 2_000),
        );
        assert.deepEqual(recovered, ["/h1"]);
        hangReleases.get("/mnt/nas2/repo")?.();
        yield* flushMicrotasks;
      }),
  );

  it.effect(
    "discovers worktrees from a lone linked worktree root or repo subdirectory, refuses unsafe .. pointers, and verifies bare darwin system roots",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const tmp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-fleet-wt-sub-" });
        const primary = NodePath.join(tmp, "repo");
        const subdir = NodePath.join(primary, "packages", "sub");
        const linkedWt = NodePath.join(tmp, "wt-lone");
        yield* fileSystem.makeDirectory(subdir, { recursive: true });
        const git = (cwd: string, args: ReadonlyArray<string>) =>
          driver.execute({
            operation: "test.fleetWorktreesSubdir",
            cwd,
            args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
            env: { ...process.env, GIT_AUTHOR_DATE: RECENT, GIT_COMMITTER_DATE: RECENT },
          });
        yield* git(primary, ["init", "-b", "main"]);
        yield* git(primary, ["commit", "--allow-empty", "-m", "init"]);
        yield* git(primary, ["worktree", "add", "-b", "feat/lone", linkedWt]);

        const collector = yield* makeFleetWorktreesCollector;
        // 1. Linked worktree root passed alone (without primary).
        const fromLoneWt = yield* collector.collect({ projectRoots: [linkedWt], nowMs: NOW_MS });
        assert.strictEqual(fromLoneWt.total, 1);
        assert.strictEqual(fromLoneWt.repos[0]?.items[0]?.branch, "feat/lone");

        // 2. Nested subdirectory inside primary repo.
        const fromSubdir = yield* collector.collect({ projectRoots: [subdir], nowMs: NOW_MS });
        assert.strictEqual(fromSubdir.total, 1);
        assert.strictEqual(fromSubdir.repos[0]?.items[0]?.branch, "feat/lone");

        // 3. Finding 4 regression: crafted gitdir/commondir containing non-leading `..` is rejected.
        const craftedWt = NodePath.join(tmp, "crafted-wt");
        yield* fileSystem.makeDirectory(craftedWt, { recursive: true });
        yield* fileSystem.writeFileString(
          NodePath.join(craftedWt, ".git"),
          `gitdir: ${tmp}/sym-bypass/../repo/.git/worktrees/wt-lone\n`,
        );
        const craftedRelWt = NodePath.join(tmp, "crafted-rel-wt");
        yield* fileSystem.makeDirectory(craftedRelWt, { recursive: true });
        yield* fileSystem.writeFileString(
          NodePath.join(craftedRelWt, ".git"),
          `gitdir: ./sym-bypass/../repo/.git/worktrees/wt-lone\n`,
        );
        const craftedDriveRelWt = NodePath.join(tmp, "crafted-drive-rel-wt");
        yield* fileSystem.makeDirectory(craftedDriveRelWt, { recursive: true });
        yield* fileSystem.writeFileString(
          NodePath.join(craftedDriveRelWt, ".git"),
          `gitdir: D:../repo/.git/worktrees/wt-lone\n`,
        );
        const fromCrafted = yield* collector.collect({
          projectRoots: [craftedWt, craftedRelWt, craftedDriveRelWt],
          nowMs: NOW_MS,
        });
        assert.strictEqual(fromCrafted.total, 0);

        // 4. Finding 5 regression: bare `/var` on darwin verifies `/private` and `/private/var`.
        const dirStat: RootStatInfo = {
          isDirectory: () => true,
          isFile: () => false,
          isSymbolicLink: () => false,
          size: 0,
        };
        const symStat: RootStatInfo = {
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => true,
          size: 0,
        };
        const badDarwinProber = createFleetWorktreeRootProber({
          platform: "darwin",
          jitter: () => 0,
          fs: {
            lstat: async (p) => {
              if (p === "/var") return symStat;
              if (p === "/private") return dirStat;
              if (p === "/private/var") return symStat;
              const err = new Error("ENOENT") as NodeJS.ErrnoException;
              err.code = "ENOENT";
              throw err;
            },
            readlink: async (p) => (p === "/var" ? "private/var" : "/bad"),
            readFile: async () => "",
          },
        });
        const verifiedBare = yield* badDarwinProber.verifyDirectory(
          "/var",
          badDarwinProber.startSweep(NOW_MS),
        );
        assert.strictEqual(verifiedBare, null);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("caches probe results within TTL and bounds cache capacity", () =>
    Effect.gen(function* () {
      const dirStat: RootStatInfo = {
        isDirectory: () => true,
        isFile: () => false,
        isSymbolicLink: () => false,
        size: 0,
      };
      let lstatCount = 0;
      const countingFs: RootFsOps = {
        lstat: async () => {
          lstatCount += 1;
          return dirStat;
        },
        readlink: async () => "",
        readFile: async () => "",
      };
      const prober = createFleetWorktreeRootProber({
        fs: countingFs,
        platform: "linux",
        cacheTtlMs: 45_000,
        maxCacheEntries: 2,
        jitter: () => 0,
      });

      assert.deepEqual(
        yield* prober.filterCandidateRoots(["/a", "/b"], prober.startSweep(NOW_MS)),
        ["/a", "/b"],
      );
      const afterFirst = lstatCount;
      assert.strictEqual(afterFirst > 0, true);

      // Inside TTL: served entirely from cache.
      assert.deepEqual(
        yield* prober.filterCandidateRoots(["/a", "/b"], prober.startSweep(NOW_MS + 20_000)),
        ["/a", "/b"],
      );
      assert.strictEqual(lstatCount, afterFirst);

      // Exceeding maxCacheEntries=2 evicts oldest (/a), forcing /a to re-probe while /b stays cached.
      assert.deepEqual(
        yield* prober.filterCandidateRoots(["/c"], prober.startSweep(NOW_MS + 21_000)),
        ["/c"],
      );
      const afterC = lstatCount;
      assert.deepEqual(
        yield* prober.filterCandidateRoots(["/a"], prober.startSweep(NOW_MS + 22_000)),
        ["/a"],
      );
      assert.strictEqual(lstatCount > afterC, true);

      // After TTL expiry: re-probes cleanly.
      const beforeExpiry = lstatCount;
      assert.deepEqual(
        yield* prober.filterCandidateRoots(["/a"], prober.startSweep(NOW_MS + 100_000)),
        ["/a"],
      );
      assert.strictEqual(lstatCount > beforeExpiry, true);
    }),
  );
});

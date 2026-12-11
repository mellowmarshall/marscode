// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Real git/SQLite behavioral tests for Renovate ecosystems, age/major policy, concurrency, preparation, and worker gate.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  buildSafeRenovateEnv,
  DEP_ECOSYSTEMS,
  detectActiveManagers,
  ensureRenovateCacheDir,
  isTrackedDepPath,
  normalizeDepRepoKey,
  resolveSafeTmpDir,
} from "./depsEcosystems.ts";
import { runDepsSubcommand } from "./depsCli.ts";
import { decideShipQueueDeps, listShipQueueDeps } from "./depsEngine.ts";
import { isDepsExemptRepo, resolveDepsException } from "./depsExceptions.ts";
import { runDepPatchExport } from "./depsExportPatch.ts";
import { bindSubmittedDepAttempt, checkJobDepsGate, recordDepAttemptOutcome } from "./depsGate.ts";
import { evaluateDepsGate } from "./depsGateEval.ts";
import { DEFAULT_DEPS_WAIT_MS, isDepsHoldIdle } from "./depsWaitDeadline.ts";
import { prepareApprovedDepAttempt, processPendingDepAttempts } from "./depsPrepare.ts";
import { parseRenovateLookupLog } from "./depsRenovate.ts";
import {
  buildApprovedTargetRules,
  resolveExporterCommand,
  runRenovatePrepare,
} from "./depsRenovateRun.ts";
import { readRepoDependencyFilesAtRef } from "./depsRepoFiles.ts";
import { scanDueDepsRepos, scanShipQueueDepsRepo } from "./depsScan.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import { DEP_DAY_S, type DepReportRecord } from "./depsTypes.ts";
import { createJob, mark, readJob, readLog, updateJob, writeRegistration } from "./jobStore.ts";
import { isMarkerLine } from "./markers.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import type { ShipQueueDeps } from "./types.ts";
import { WATCH_EXIT, watchJob } from "./watcher.ts";

const tempDirs: string[] = [];

function mkTemp(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function initGitRepo(dir: string, files: Readonly<Record<string, string>>): string {
  git(dir, ["init", "-b", "main"]);
  for (const [rel, content] of Object.entries(files)) {
    const abs = NodePath.join(dir, rel);
    NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
    NodeFS.writeFileSync(abs, content);
  }
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "initial"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("depsEcosystems", () => {
  it("covers all 15 ecosystems and prunes inactive managers per repo", () => {
    expect(DEP_ECOSYSTEMS.map((e) => e.manager)).toEqual([
      "npm",
      "pep621",
      "pip_requirements",
      "cargo",
      "rust-toolchain",
      "gomod",
      "gradle",
      "gradle-wrapper",
      "dockerfile",
      "docker-compose",
      "github-actions",
      "mise",
      "asdf",
      "nvm",
      "pyenv",
    ]);

    expect(detectActiveManagers(["package.json", "pnpm-lock.yaml"], false)).toEqual(["npm"]);
    expect(
      detectActiveManagers(
        [
          "package.json",
          "Cargo.toml",
          "pyproject.toml",
          "requirements-dev.txt",
          "go.mod",
          "Dockerfile",
          "docker-compose.yml",
          ".github/workflows/ci.yml",
          ".nvmrc",
          ".python-version",
          ".tool-versions",
          "mise.toml",
          "rust-toolchain.toml",
          "android/build.gradle.kts",
          "gradle/wrapper/gradle-wrapper.properties",
        ],
        true,
      ),
    ).toHaveLength(16);

    expect(isTrackedDepPath("apps/api/package.json")).toBe(true);
    expect(isTrackedDepPath(".github/workflows/ci.yml")).toBe(true);
    expect(isTrackedDepPath("Dockerfile.prod")).toBe(true);
    expect(isTrackedDepPath(".repos/alchemy/package.json")).toBe(false);
    expect(isTrackedDepPath("apps/web/node_modules/foo/package.json")).toBe(false);
    expect(isTrackedDepPath("tests/fixtures/Cargo.toml")).toBe(false);
    expect(normalizeDepRepoKey("acme-org/app-one")).toBe("acme-org_app-one");
  });
});

describe("depsRenovate age and major holding", () => {
  it("separates mature updates from waiting (<7d) and held (major, 0.x minor, catalog)", () => {
    const log = [
      JSON.stringify({
        level: 20,
        msg: "packageFiles with updates",
        config: {
          npm: [
            {
              packageFile: "package.json",
              deps: [
                {
                  depName: "safe-minor",
                  currentValue: "2.1.0",
                  currentVersion: "2.1.0",
                  updates: [
                    {
                      newValue: "2.2.0",
                      newVersion: "2.2.0",
                      updateType: "minor",
                      releaseTimestamp: "2026-11-10T00:00:00Z",
                      pendingVersions: ["2.2.1"],
                    },
                  ],
                },
                {
                  depName: "too-young",
                  currentValue: "1.0.0",
                  currentVersion: "1.0.0",
                  updates: [
                    {
                      newValue: "1.0.1",
                      newVersion: "1.0.1",
                      updateType: "patch",
                      releaseTimestamp: "2026-11-29T00:00:00Z",
                      pendingChecks: ["minimumReleaseAge"],
                    },
                  ],
                },
                {
                  depName: "major-bump",
                  currentValue: "1.4.0",
                  currentVersion: "1.4.0",
                  updates: [
                    {
                      newValue: "2.0.0",
                      newVersion: "2.0.0",
                      updateType: "major",
                      releaseTimestamp: "2026-11-01T00:00:00Z",
                    },
                  ],
                },
                {
                  depName: "zero-minor",
                  currentValue: "^0.12.1",
                  currentVersion: "0.12.1",
                  updates: [
                    {
                      newValue: "^0.13.0",
                      newVersion: "0.13.0",
                      updateType: "minor",
                      releaseTimestamp: "2026-11-01T00:00:00Z",
                    },
                  ],
                },
              ],
            },
            {
              packageFile: "pnpm-workspace.yaml",
              deps: [
                {
                  depName: "catalog-dep",
                  currentValue: "3.0.0",
                  currentVersion: "3.0.0",
                  updates: [
                    {
                      newValue: "3.1.0",
                      newVersion: "3.1.0",
                      updateType: "minor",
                      releaseTimestamp: "2026-11-01T00:00:00Z",
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
      JSON.stringify({ level: 30, msg: "Repository finished" }),
    ].join("\n");

    const parsed = parseRenovateLookupLog(log);
    expect(parsed.incomplete).toEqual([]);
    expect(parsed.updates.map((u) => `${u.depName}@${u.newValue}`)).toEqual(["safe-minor@2.2.0"]);
    expect(parsed.waiting).toHaveLength(2);
    expect(parsed.held).toHaveLength(3);
    expect(parsed.managers).toEqual({ "npm/pnpm": "pending" });
  });

  it("treats non-npm declaration skips as deliberate while keeping warnings and internal-error incomplete", () => {
    const queueRoot = mkTemp("sq-cache-iso-");
    const cacheA = ensureRenovateCacheDir(queueRoot, undefined, "acme/repo-a");
    const cacheB = ensureRenovateCacheDir(queueRoot, undefined, "acme/repo-b");
    expect(cacheA).toBe(NodePath.join(queueRoot, "dependencies", "renovate-cache", "acme_repo-a"));
    expect(cacheB).toBe(NodePath.join(queueRoot, "dependencies", "renovate-cache", "acme_repo-b"));
    expect(cacheA).not.toBe(cacheB);

    const log = [
      JSON.stringify({
        level: 20,
        msg: "packageFiles with updates",
        config: {
          cargo: [
            {
              packageFile: "crates/a/Cargo.toml",
              deps: [{ depName: "serde", skipReason: "inherited-dependency", updates: [] }],
            },
          ],
          dockerfile: [
            {
              packageFile: "Dockerfile",
              deps: [
                { depName: "curl", skipReason: "unspecified-version", updates: [] },
                { depName: "brotli-libs", skipReason: "unknown-registry", updates: [] },
              ],
            },
          ],
          "docker-compose": [
            {
              packageFile: "compose.yml",
              deps: [{ depName: "unknown", skipReason: "contains-variable", updates: [] }],
            },
          ],
          "github-actions": [
            {
              packageFile: ".github/workflows/ci.yml",
              deps: [
                { depName: "ubuntu", skipReason: "invalid-version", updates: [] },
                { depName: "broken-action", skipReason: "internal-error", updates: [] },
              ],
            },
          ],
          gomod: [
            {
              packageFile: "go.mod",
              deps: [{ depName: "local/mod", skipReason: "local-dependency", updates: [] }],
            },
          ],
          npm: [
            {
              packageFile: "package.json",
              deps: [{ depName: "patchedDependencies", skipReason: "invalid-value", updates: [] }],
            },
          ],
        },
      }),
      JSON.stringify({ level: 30, msg: "Repository finished" }),
    ].join("\n");

    const parsed = parseRenovateLookupLog(log);
    expect(parsed.incomplete).toEqual([".github/workflows/ci.yml: broken-action (internal-error)"]);
  });
});

describe("depsScan concurrency and priority", () => {
  it("scans due repos concurrently in priority order and normalizes owner/repo keys", async () => {
    const queueRoot = mkTemp("sq-concurrent-");
    const repoA = mkTemp("repo-a-");
    const repoB = mkTemp("repo-b-");
    const repoC = mkTemp("repo-c-");
    writeRegistration(queueRoot, "org/alpha", { primary: repoA, remoteUrl: "" });
    writeRegistration(queueRoot, "org/beta", { primary: repoB, remoteUrl: "" });
    writeRegistration(queueRoot, "org/gamma", { primary: repoC, remoteUrl: "" });

    const now = 1_800_000_000;
    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "org_alpha",
          holding: false,
          report: {
            id: "org_alpha:old",
            status: "clean",
            created: now - 100_000,
            files: { "package.json": "a" },
            updates: [],
            lookup: "renovate",
          },
        },
        now - 100_000,
      );
    } finally {
      store.close();
    }

    const startedOrder: string[] = [];
    let active = 0;
    let maxActive = 0;
    let releasePair: (() => void) | undefined;
    const bothEntered = new Promise<void>((resolve) => {
      releasePair = resolve;
    });

    const result = await scanDueDepsRepos({
      queueRoot,
      nowEpochSec: () => now,
      concurrency: 2,
      runRepoScan: async (repo) => {
        startedOrder.push(repo);
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (startedOrder.length <= 2) {
          if (active === 2) releasePair?.();
          await bothEntered;
        }
        active -= 1;
        return {
          id: `${repo}:fresh`,
          status: "clean",
          created: now,
          files: { "package.json": "ok" },
          updates: [],
          lookup: "renovate",
        };
      },
    });

    expect(result.scanned).toEqual(["org_alpha", "org_beta", "org_gamma"]);
    expect(maxActive).toBe(2);
    expect(startedOrder.slice(0, 2).toSorted()).toEqual(["org_beta", "org_gamma"]);

    expect(
      evaluateDepsGate({
        queueRoot,
        repo: "org/alpha",
        jobId: "j1",
        worktree: repoA,
        files: { "package.json": "ok" },
        nowEpochSec: () => now + 10,
      }),
    ).toEqual({ allowed: true, reason: "clean_report" });
  });
});

describe("depsExportPatch, depsPrepare, and depsGate lifecycle", () => {
  it("exports verified patch, prepares isolated worktree, enforces hold, and unblocks after updater merge", async () => {
    const queueRoot = mkTemp("sq-prep-root-");
    const worktreeBase = mkTemp("sq-prep-wt-");
    const repoDir = mkTemp("sq-prep-repo-");

    git(repoDir, ["init", "-b", "main"]);
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      `ship_worktree_root=${worktreeBase}\n`,
    );
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "package.json"),
      JSON.stringify({ name: "demo", dependencies: { foo: "1.0.0" } }, null, 2) + "\n",
    );
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);
    const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);

    writeRegistration(queueRoot, "acme/demo", {
      primary: repoDir,
      remoteUrl: "https://github.com/acme/demo.git",
    });

    const baseRead = await readRepoDependencyFilesAtRef({
      repoDir,
      ref: "HEAD",
      run: nodeProcessRunner,
    });
    const now = 1_800_000_000;
    const report: DepReportRecord = {
      id: "acme_demo:rep1",
      status: "pending",
      created: now,
      files: baseRead.files,
      updates: [
        {
          manager: "npm",
          packageFile: "package.json",
          depName: "foo",
          currentValue: "1.0.0",
          newValue: "1.1.0",
          currentVersion: "1.0.0",
          newVersion: "1.1.0",
          updateType: "minor",
          releaseTimestamp: "2026-11-01T00:00:00Z",
        },
      ],
      source: { kind: "main", commit: baseCommit },
      lookup: "renovate",
    };

    const rules = buildApprovedTargetRules(report.updates);
    expect(rules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ matchPackageNames: ["*"], enabled: false }),
        expect.objectContaining({
          matchDepNames: ["foo"],
          matchFileNames: ["package.json"],
          enabled: true,
          allowedVersions: "/^1\\.1\\.0$/",
        }),
      ]),
    );

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_demo",
          holding: true,
          holdingSince: now,
          report,
          attempt: {
            id: "acme_demo:tok12345",
            status: "preparing",
            created: now,
            report,
          },
        },
        now,
      );
    } finally {
      store.close();
    }

    const prepRes = await processPendingDepAttempts({
      queueRoot,
      nowEpochSec: () => now + 5,
      runPrepare: async ({ bundleDir }) => {
        const scratch = mkTemp("sq-export-scratch-");
        git(scratch, ["clone", "--quiet", repoDir, "."]);
        NodeFS.mkdirSync(bundleDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(bundleDir, "approved.json"), JSON.stringify(report));
        NodeFS.writeFileSync(
          NodePath.join(scratch, "package.json"),
          JSON.stringify({ name: "demo", dependencies: { foo: "1.1.0" } }, null, 2) + "\n",
        );
        const dataDir = mkTemp("sq-export-data-");
        const dataFile = NodePath.join(dataDir, "renovate-data.json");
        NodeFS.writeFileSync(
          dataFile,
          JSON.stringify({
            errors: [],
            updates: report.updates,
            output: bundleDir,
          }),
        );
        return runDepPatchExport(scratch, dataFile);
      },
    });

    expect(prepRes.failed).toEqual([]);
    expect(prepRes.prepared).toEqual(["acme_demo:tok12345"]);

    const readyStore = new SqliteDepsStore(queueRoot);
    let attemptWorktree = "";
    try {
      const state = readyStore.getRepoState("acme_demo");
      expect(state?.attempt?.status).toBe("ready");
      expect(state?.attempt?.branch).toBe("deps-tok12345");
      attemptWorktree = state?.attempt?.worktree ?? "";
    } finally {
      readyStore.close();
    }

    expect(NodeFS.readFileSync(NodePath.join(attemptWorktree, "package.json"), "utf8")).toContain(
      '"foo": "1.1.0"',
    );

    git(attemptWorktree, ["add", "package.json"]);
    git(attemptWorktree, ["commit", "-m", "chore(deps): bump foo to 1.1.0"]);
    const updaterSha = git(attemptWorktree, ["rev-parse", "HEAD"]);

    const fakeClock = { now: () => "2027-01-15T08:00:20.000Z" };
    const normalJob = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: repoDir,
        worktree: repoDir,
        branch: "main",
        base_branch: "main",
        remote: "origin",
        title: "normal feature",
        head_sha: baseCommit,
      },
      "body",
      fakeClock,
    );
    const updaterJob = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: repoDir,
        worktree: attemptWorktree,
        branch: "deps-tok12345",
        base_branch: "main",
        remote: "origin",
        title: "chore(deps): bump foo",
        head_sha: updaterSha,
      },
      "body",
      fakeClock,
    );

    await bindSubmittedDepAttempt({
      queueRoot,
      jobId: updaterJob.id,
      repo: "acme/demo",
      worktree: attemptWorktree,
      headSha: updaterSha,
      run: nodeProcessRunner,
      nowEpochSec: () => now + 20,
    });

    const minDeps = {
      root: queueRoot,
      run: nodeProcessRunner,
      clock: fakeClock,
    } as ShipQueueDeps;

    expect(await checkJobDepsGate(minDeps, normalJob.record, baseCommit)).toBe("blocked");
    expect(readJob(queueRoot, normalJob.id)?.waiting_for).toBe("dependencies");

    expect(await checkJobDepsGate(minDeps, updaterJob.record, updaterSha)).toBe("go");

    recordDepAttemptOutcome({
      queueRoot,
      repo: "acme/demo",
      jobId: updaterJob.id,
      outcome: "merged",
      nowEpochSec: () => now + 30,
    });

    expect(await checkJobDepsGate(minDeps, readJob(queueRoot, normalJob.id)!, updaterSha)).toBe(
      "go",
    );
    expect(
      evaluateDepsGate({
        queueRoot,
        repo: "acme/demo",
        jobId: normalJob.id,
        worktree: attemptWorktree,
        files: (
          await readRepoDependencyFilesAtRef({
            repoDir: attemptWorktree,
            ref: updaterSha,
            run: nodeProcessRunner,
          })
        ).files,
        nowEpochSec: () => now + 31,
      }),
    ).toEqual({ allowed: true, reason: "decision:updated" });

    // Clean up extra worktree before temp removal.
    git(repoDir, ["worktree", "remove", "--force", attemptWorktree]);
  });

  it("refuses non-dependency file edits during patch export", () => {
    const scratch = mkTemp("sq-export-bad-");
    const bundleDir = mkTemp("sq-export-bundle-");
    git(scratch, ["init", "-b", "main"]);
    NodeFS.writeFileSync(NodePath.join(scratch, "README.md"), "hello\n");
    git(scratch, ["add", "."]);
    git(scratch, ["commit", "-m", "init"]);
    NodeFS.writeFileSync(NodePath.join(scratch, "README.md"), "tampered\n");
    NodeFS.writeFileSync(
      NodePath.join(bundleDir, "approved.json"),
      JSON.stringify({ id: "r:1", status: "pending", created: 1, files: {}, updates: [] }),
    );
    const dataDir = mkTemp("sq-export-bad-data-");
    const dataFile = NodePath.join(dataDir, "data.json");
    NodeFS.writeFileSync(dataFile, JSON.stringify({ errors: [], updates: [], output: bundleDir }));
    expect(() => runDepPatchExport(scratch, dataFile)).toThrow("non-dependency file changed");
  });

  it("marks attempt failed with error when preparation fails", async () => {
    const queueRoot = mkTemp("sq-prep-fail-");
    const repoDir = mkTemp("sq-prep-fail-repo-");
    git(repoDir, ["init", "-b", "main"]);
    writeRegistration(queueRoot, "acme/broken", { primary: repoDir, remoteUrl: "" });
    const now = 1_800_000_000;
    const report: DepReportRecord = {
      id: "acme_broken:r1",
      status: "pending",
      created: now,
      files: {},
      updates: [],
      lookup: "renovate",
    };
    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_broken",
          holding: true,
          report,
          attempt: { id: "acme_broken:bad1", status: "preparing", created: now, report },
        },
        now,
      );
    } finally {
      store.close();
    }
    const res = await prepareApprovedDepAttempt(
      {
        queueRoot,
        nowEpochSec: () => now + 2,
        runPrepare: async () => {
          throw new Error("simulated renovate failure");
        },
      },
      "acme_broken:bad1",
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain("simulated renovate failure");
    const check = new SqliteDepsStore(queueRoot);
    try {
      expect(check.getRepoState("acme_broken")?.attempt?.status).toBe("failed");
      expect(check.getRepoState("acme_broken")?.attempt?.error).toContain(
        "simulated renovate failure",
      );
    } finally {
      check.close();
    }
  });

  it("quotes exporter command safely and skips attempts already claimed by an alive pid", async () => {
    const dirWithSpace = mkTemp("sq bin space ");
    const fakeBin = NodePath.join(dirWithSpace, "ship-queue");
    NodeFS.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(resolveExporterCommand(fakeBin)).toBe(`'${fakeBin}' deps export-patch`);

    const queueRoot = mkTemp("sq-claim-");
    const now = 1_800_000_000;
    const report: DepReportRecord = {
      id: "acme_race:r1",
      status: "pending",
      created: now,
      files: {},
      updates: [],
      lookup: "renovate",
    };
    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_race",
          holding: true,
          report,
          attempt: {
            id: "acme_race:tok1",
            status: "preparing",
            created: now,
            claimPid: 424242,
            claimedAt: now - 10,
            report,
          },
        },
        now,
      );
    } finally {
      store.close();
    }
    const skipped = await prepareApprovedDepAttempt(
      { queueRoot, nowEpochSec: () => now, isPidAlive: (pid) => pid === 424242 },
      "acme_race:tok1",
    );
    expect(skipped.ok).toBe(true);
    expect(skipped.skipped).toBe(true);
  });

  it("cleans up created worktree and branch when patch apply fails", async () => {
    const queueRoot = mkTemp("sq-cleanup-root-");
    const worktreeBase = mkTemp("sq-cleanup-wt-");
    const repoDir = mkTemp("sq-cleanup-repo-");
    git(repoDir, ["init", "-b", "main"]);
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      `ship_worktree_root=${worktreeBase}\n`,
    );
    NodeFS.writeFileSync(NodePath.join(repoDir, "package.json"), '{"name":"x"}\n');
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "init"]);
    const baseCommit = git(repoDir, ["rev-parse", "HEAD"]);
    writeRegistration(queueRoot, "acme/clean", { primary: repoDir, remoteUrl: "" });
    const now = 1_800_000_000;
    const report: DepReportRecord = {
      id: "acme_clean:r1",
      status: "pending",
      created: now,
      files: {},
      updates: [],
      lookup: "renovate",
    };
    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_clean",
          holding: true,
          report,
          attempt: { id: "acme_clean:tokbad", status: "preparing", created: now, report },
        },
        now,
      );
    } finally {
      store.close();
    }
    const res = await prepareApprovedDepAttempt(
      {
        queueRoot,
        nowEpochSec: () => now,
        runPrepare: async ({ bundleDir }) => {
          NodeFS.mkdirSync(bundleDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(bundleDir, "changes.patch"), "not a valid patch\n");
          return { base: baseCommit, files: {}, patch: "unused", updates: [] };
        },
      },
      "acme_clean:tokbad",
    );
    expect(res.ok).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(worktreeBase, "deps-tokbad"))).toBe(false);
    expect(git(repoDir, ["branch", "--list", "deps-tokbad"])).toBe("");
  });

  it("honors per-repo dependencies/guards exceptions and host exemptRepos across gate, scan, and status", async () => {
    const root = mkTemp("sq-deps-exc-");
    const excFile = NodePath.join(root, "exceptions.json");
    NodeFS.writeFileSync(
      excFile,
      JSON.stringify({
        repos: {
          "upstream-fork": { dependencies: "upstream fork" },
          "acme/full-exempt": { guards: "exempt" },
        },
      }),
    );
    const exceptionOptions = {
      exceptionsPaths: [excFile],
      exemptRepos: new Set(["host-exempt"]),
    };

    expect(resolveDepsException("acme_upstream-fork", exceptionOptions)).toBe("upstream fork");
    expect(isDepsExemptRepo("acme/upstream-fork", exceptionOptions)).toBe(true);
    expect(isDepsExemptRepo("acme_full-exempt", exceptionOptions)).toBe(true);
    expect(isDepsExemptRepo("acme_host-exempt", exceptionOptions)).toBe(true);
    expect(isDepsExemptRepo("acme_normal-app", exceptionOptions)).toBe(false);

    // Symlinked exceptions.json is refused.
    const symPath = NodePath.join(root, "sym-exceptions.json");
    NodeFS.symlinkSync(excFile, symPath);
    expect(
      isDepsExemptRepo("acme_upstream-fork", {
        exceptionsPaths: [symPath],
        exemptRepos: new Set(),
      }),
    ).toBe(false);

    const queueRoot = NodePath.join(root, "queue");
    const forkRepo = mkTemp("sq-fork-");
    const normalRepo = mkTemp("sq-normal-");
    writeRegistration(queueRoot, "acme/upstream-fork", { primary: forkRepo, remoteUrl: "" });
    writeRegistration(queueRoot, "acme/normal-app", { primary: normalRepo, remoteUrl: "" });

    const now = 1_800_000_000;
    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_upstream-fork",
          holding: true,
          holdingSince: now - 100,
          report: {
            id: "acme_upstream-fork:r1",
            status: "pending",
            created: now - 50,
            files: { "package.json": "h1" },
            updates: [
              {
                packageFile: "package.json",
                depName: "zod",
                currentValue: "3.22.0",
                newValue: "3.23.0",
              },
            ],
            lookup: "renovate",
          },
        },
        now,
      );
    } finally {
      store.close();
    }

    // Gate admits exempt repo even while holding=true with undecided report.
    const gate = evaluateDepsGate({
      queueRoot,
      repo: "acme/upstream-fork",
      jobId: "j-exc",
      worktree: forkRepo,
      files: { "package.json": "h1" },
      nowEpochSec: () => now,
      exceptionOptions,
    });
    expect(gate).toEqual({ allowed: true, reason: "exempt" });

    // Real worker merge gate clears a previously held exempt job and restores state to running.
    const fakeClock = { now: () => "2026-11-30T00:00:00.000Z" };
    const heldJob = createJob(
      queueRoot,
      {
        repo: "acme/upstream-fork",
        primary: forkRepo,
        worktree: forkRepo,
        branch: "feat/fork-change",
        base_branch: "main",
        remote: "origin",
        title: "fork change",
        head_sha: "0000000000000000000000000000000000000002",
      },
      "body",
      fakeClock,
    );
    updateJob(queueRoot, heldJob.id, { state: "waiting", waiting_for: "dependencies" });
    const fakeDeps = {
      root: queueRoot,
      clock: fakeClock,
      run: nodeProcessRunner,
    } as unknown as ShipQueueDeps;
    const gateOutcome = await checkJobDepsGate(
      fakeDeps,
      readJob(queueRoot, heldJob.id)!,
      "HEAD",
      exceptionOptions,
    );
    expect(gateOutcome).toBe("go");
    const clearedJob = readJob(queueRoot, heldJob.id)!;
    expect(clearedJob.state).toBe("running");
    expect(clearedJob.waiting_for).toBeUndefined();
    expect(readLog(queueRoot, heldJob.id)).toContain(
      `DEPENDENCIES_CLEARED job=${heldJob.id} repo=acme_upstream-fork reason=exempt`,
    );

    // Summary marks exempt repo as non-holding and exempt=true.
    const listed = listShipQueueDeps(queueRoot, () => now, exceptionOptions);
    const forkSummary = listed.repos.find((r) => r.repo === "acme_upstream-fork");
    expect(forkSummary?.exempt).toBe(true);
    expect(forkSummary?.holding).toBe(false);
    expect(forkSummary?.active).toBe(false);

    // Scheduled fleet scan skips exempt repos without running Renovate on them.
    const scannedRepos: string[] = [];
    const batch = await scanDueDepsRepos({
      queueRoot,
      nowEpochSec: () => now,
      exceptionOptions,
      runRepoScan: async (repo) => {
        scannedRepos.push(repo);
        return {
          id: `${repo}:clean`,
          status: "clean",
          created: now,
          files: {},
          updates: [],
          lookup: "renovate",
        };
      },
    });
    expect(scannedRepos).toEqual(["acme_normal-app"]);
    expect(batch.scanned).toEqual(["acme_normal-app"]);
    expect(batch.skipped).toEqual(["acme_upstream-fork"]);
  });

  it("surfaces DEPENDENCIES_HOLD in markers and exits watchJob with actionRequired on first sighting", async () => {
    expect(isMarkerLine("DEPENDENCIES_HOLD job=j1 repo=acme_app reason=decision_required")).toBe(
      true,
    );
    expect(isMarkerLine("DEPENDENCIES_CLEARED job=j1 repo=acme_app reason=exempt")).toBe(true);

    const queueRoot = mkTemp("sq-deps-watch-");
    const worktree = mkTemp("sq-deps-wt-");
    const job = createJob(
      queueRoot,
      {
        repo: "acme/app",
        primary: worktree,
        worktree,
        branch: "feat/demo",
        base_branch: "main",
        remote: "origin",
        title: "Demo",
        head_sha: "0000000000000000000000000000000000000001",
      },
      "Demo body",
      { now: () => "2026-11-30T00:00:00.000Z" },
    );
    mark(
      queueRoot,
      job.id,
      `DEPENDENCIES_HOLD job=${job.id} repo=acme_app reason=decision_required`,
    );
    updateJob(queueRoot, job.id, { state: "waiting", waiting_for: "dependencies" });

    const seenLines: string[] = [];
    const exitCode = await watchJob({
      root: queueRoot,
      id: job.id,
      self: { pid: process.pid, startTicks: null },
      clock: { now: () => "2026-11-30T00:00:00.000Z" },
      quietMs: 60_000,
      write: (line) => seenLines.push(line),
      waitForChange: async () => undefined,
    });
    expect(exitCode).toBe(WATCH_EXIT.actionRequired);
    expect(seenLines.some((l) => l.startsWith(`DEPENDENCIES_HOLD job=${job.id} `))).toBe(true);
    expect(seenLines.some((l) => l.includes("waits on the dependency gate"))).toBe(true);

    // Re-arming watch while still held on the same hold stays attached instead of exiting 3 again.
    let rearmPolls = 0;
    const secondWatchExit = await watchJob({
      root: queueRoot,
      id: job.id,
      self: { pid: process.pid, startTicks: null },
      clock: { now: () => "2026-11-30T00:00:01.000Z" },
      quietMs: 60_000,
      write: () => undefined,
      waitForChange: async () => {
        rearmPolls += 1;
        if (rearmPolls === 1) {
          mark(
            queueRoot,
            job.id,
            `DEPENDENCIES_CLEARED job=${job.id} repo=acme_app reason=decision`,
          );
          updateJob(queueRoot, job.id, { state: "running", waiting_for: undefined });
        } else {
          // A second hold with the exact same reason text must still exit with actionRequired (3).
          mark(
            queueRoot,
            job.id,
            `DEPENDENCIES_HOLD job=${job.id} repo=acme_app reason=decision_required`,
          );
          updateJob(queueRoot, job.id, { state: "waiting", waiting_for: "dependencies" });
        }
      },
    });
    expect(rearmPolls).toBe(2);
    expect(secondWatchExit).toBe(WATCH_EXIT.actionRequired);
  });

  it("falls back to /tmp when TMPDIR points to a removed directory", () => {
    const ghostDir = NodePath.join(mkTemp("sq-ghost-parent-"), "deleted-tmpdir");
    const env = buildSafeRenovateEnv({}, { TMPDIR: ghostDir, PATH: "/usr/bin" });
    expect(env.TMPDIR).not.toBe(ghostDir);
    expect(NodeFS.statSync(env.TMPDIR!).isDirectory()).toBe(true);
    expect(NodeFS.statSync(resolveSafeTmpDir()).isDirectory()).toBe(true);
  });

  it("auto-scans PR checkout when clean main differs from branch deps and clears immediately if clean", async () => {
    const queueRoot = mkTemp("sq-checkout-clean-q-");
    const repo = initGitRepo(mkTemp("sq-checkout-clean-repo-"), {
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
    });
    const baseCommit = git(repo, ["rev-parse", "HEAD"]);
    writeRegistration(queueRoot, "acme/demo", { primary: repo, remoteUrl: "" });
    git(repo, ["checkout", "-b", "feat/add-crate"]);
    NodeFS.writeFileSync(
      NodePath.join(repo, "Cargo.toml"),
      '[package]\nname = "demo"\nversion = "0.1.0"\n[dependencies]\nserde = "1.0.210"\n',
    );
    git(repo, ["add", "Cargo.toml"]);
    git(repo, ["commit", "-m", "add serde"]);
    const branchSha = git(repo, ["rev-parse", "HEAD"]);
    const baseFiles = (await readRepoDependencyFilesAtRef({ repoDir: repo, ref: baseCommit }))
      .files;
    const branchFiles = (await readRepoDependencyFilesAtRef({ repoDir: repo, ref: branchSha }))
      .files;
    const now = 1_800_000_000;

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_demo",
          holding: true,
          holdingSince: now - 60,
          report: {
            id: "acme_demo:cleanmain",
            status: "clean",
            created: now - 30,
            files: baseFiles,
            updates: [],
            source: { kind: "main", commit: baseCommit },
            lookup: "renovate",
          },
        },
        now,
      );
    } finally {
      store.close();
    }

    expect(
      evaluateDepsGate({
        queueRoot,
        repo: "acme/demo",
        jobId: "j-clean",
        worktree: repo,
        files: branchFiles,
        nowEpochSec: () => now,
      }),
    ).toEqual({ allowed: false, reason: "checkout_scan_required" });

    const clock = { now: () => new Date(now * 1000).toISOString() };
    const job = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: repo,
        worktree: repo,
        branch: "feat/add-crate",
        base_branch: "main",
        remote: "origin",
        head_sha: branchSha,
        title: "Add crate",
      },
      "Body",
      clock,
    );
    const fakeDeps = {
      root: queueRoot,
      run: nodeProcessRunner,
      clock,
    } as ShipQueueDeps;

    let scanCalls = 0;
    const outcome = await checkJobDepsGate(fakeDeps, job.record, branchSha, undefined, {
      lookup: async () => {
        scanCalls += 1;
        return { updates: [], incomplete: [] };
      },
    });
    expect(outcome).toBe("go");
    expect(scanCalls).toBe(1);
    expect(readJob(queueRoot, job.id)?.waiting_for).toBeUndefined();
    const summary = listShipQueueDeps(queueRoot, () => now).repos.find(
      (r) => r.repo === "acme_demo",
    );
    expect(summary?.holding).toBe(false);
  });

  it("surfaces checkout hold with checkout report ID on outdated branch deps and unblocks on reject", async () => {
    const queueRoot = mkTemp("sq-checkout-hold-q-");
    const repo = initGitRepo(mkTemp("sq-checkout-hold-repo-"), {
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
    });
    const baseCommit = git(repo, ["rev-parse", "HEAD"]);
    writeRegistration(queueRoot, "acme/demo", { primary: repo, remoteUrl: "" });
    git(repo, ["checkout", "-b", "feat/outdated-crate"]);
    NodeFS.writeFileSync(
      NodePath.join(repo, "Cargo.toml"),
      '[package]\nname = "demo"\nversion = "0.1.0"\n[dependencies]\nserde = "1.0.100"\n',
    );
    git(repo, ["add", "Cargo.toml"]);
    git(repo, ["commit", "-m", "add older serde"]);
    const branchSha = git(repo, ["rev-parse", "HEAD"]);
    const baseFiles = (await readRepoDependencyFilesAtRef({ repoDir: repo, ref: baseCommit }))
      .files;
    const now = 1_800_000_000;

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_demo",
          holding: true,
          holdingSince: now - 60,
          report: {
            id: "acme_demo:cleanmain",
            status: "clean",
            created: now - 30,
            files: baseFiles,
            updates: [],
            source: { kind: "main", commit: baseCommit },
            lookup: "renovate",
          },
        },
        now,
      );
    } finally {
      store.close();
    }

    const clock = { now: () => new Date(now * 1000).toISOString() };
    const job = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: repo,
        worktree: repo,
        branch: "feat/outdated-crate",
        base_branch: "main",
        remote: "origin",
        head_sha: branchSha,
        title: "Add outdated crate",
      },
      "Body",
      clock,
    );
    const fakeDeps = {
      root: queueRoot,
      run: nodeProcessRunner,
      clock,
    } as ShipQueueDeps;

    let scanCalls = 0;
    const first = await checkJobDepsGate(fakeDeps, job.record, branchSha, undefined, {
      lookup: async () => {
        scanCalls += 1;
        return {
          updates: [
            {
              manager: "cargo",
              packageFile: "Cargo.toml",
              depName: "serde",
              currentValue: "1.0.100",
              newValue: "1.0.210",
            },
          ],
          incomplete: [],
        };
      },
    });
    expect(first).toBe("blocked");
    expect(scanCalls).toBe(1);
    expect(readJob(queueRoot, job.id)?.waiting_for).toBe("dependencies");

    const listed = listShipQueueDeps(queueRoot, () => now).repos.find(
      (r) => r.repo === "acme_demo",
    );
    expect(listed?.holding).toBe(true);
    expect(listed?.reportScope).toBe("checkout");
    expect(listed?.checkoutPath).toBe(NodePath.resolve(repo));
    expect(listed?.reportId).not.toBe("acme_demo:cleanmain");
    expect(listed?.updates).toHaveLength(1);
    expect(readLog(queueRoot, job.id)).toContain(`decision_required:${listed?.reportId}`);

    // Subsequent worker tick must reuse the recorded checkout report without re-scanning.
    const second = await checkJobDepsGate(
      fakeDeps,
      readJob(queueRoot, job.id)!,
      branchSha,
      undefined,
      {
        lookup: async () => {
          scanCalls += 1;
          return { updates: [], incomplete: [] };
        },
      },
    );
    expect(second).toBe("blocked");
    expect(scanCalls).toBe(1);

    // Owner rejects the checkout report (24h); summary clears and the held job resumes.
    const decided = await decideShipQueueDeps(
      {
        queueRoot,
        run: nodeProcessRunner,
        nowEpochSec: () => now + 5,
        requestOwnerApproval: async () => ({
          ok: true,
          approved: true,
          actor: "owner",
          reason: "allow branch dep",
        }),
      },
      {
        reportId: listed!.reportId!,
        decision: "reject",
        cwd: repo,
        reason: "allow branch dep",
      },
    );
    expect(decided.ok).toBe(true);
    const afterReject = listShipQueueDeps(queueRoot, () => now + 5).repos.find(
      (r) => r.repo === "acme_demo",
    );
    expect(afterReject?.holding).toBe(false);

    const resumed = await checkJobDepsGate(fakeDeps, readJob(queueRoot, job.id)!, branchSha);
    expect(resumed).toBe("go");
    expect(readJob(queueRoot, job.id)?.waiting_for).toBeUndefined();
  });

  it("caches a failed checkout scan without looping and exposes the checkout error hold", async () => {
    const queueRoot = mkTemp("sq-checkout-err-q-");
    const repo = initGitRepo(mkTemp("sq-checkout-err-repo-"), {
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
    });
    const baseCommit = git(repo, ["rev-parse", "HEAD"]);
    writeRegistration(queueRoot, "acme/demo", { primary: repo, remoteUrl: "" });
    git(repo, ["checkout", "-b", "feat/err-crate"]);
    NodeFS.writeFileSync(
      NodePath.join(repo, "Cargo.toml"),
      '[package]\nname = "demo"\nversion = "0.1.0"\n[dependencies]\ntokio = "1.0"\n',
    );
    git(repo, ["add", "Cargo.toml"]);
    git(repo, ["commit", "-m", "add tokio"]);
    const branchSha = git(repo, ["rev-parse", "HEAD"]);
    const baseFiles = (await readRepoDependencyFilesAtRef({ repoDir: repo, ref: baseCommit }))
      .files;
    const now = 1_800_000_000;

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_demo",
          holding: true,
          holdingSince: now - 60,
          report: {
            id: "acme_demo:cleanmain",
            status: "clean",
            created: now - 30,
            files: baseFiles,
            updates: [],
            source: { kind: "main", commit: baseCommit },
            lookup: "renovate",
          },
        },
        now,
      );
    } finally {
      store.close();
    }

    const clock = { now: () => new Date(now * 1000).toISOString() };
    const job = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: repo,
        worktree: repo,
        branch: "feat/err-crate",
        base_branch: "main",
        remote: "origin",
        head_sha: branchSha,
        title: "Err crate",
      },
      "Body",
      clock,
    );
    const fakeDeps = {
      root: queueRoot,
      run: nodeProcessRunner,
      clock,
    } as ShipQueueDeps;

    let scanCalls = 0;
    const first = await checkJobDepsGate(fakeDeps, job.record, branchSha, undefined, {
      lookup: async () => {
        scanCalls += 1;
        throw new Error("renovate offline");
      },
    });
    expect(first).toBe("blocked");
    expect(scanCalls).toBe(1);

    const listed = listShipQueueDeps(queueRoot, () => now).repos.find(
      (r) => r.repo === "acme_demo",
    );
    expect(listed?.holding).toBe(true);
    expect(listed?.reportScope).toBe("checkout");
    expect(listed?.status).toBe("unknown");
    expect(listed?.error).toContain("renovate offline");

    const second = await checkJobDepsGate(
      fakeDeps,
      readJob(queueRoot, job.id)!,
      branchSha,
      undefined,
      {
        lookup: async () => {
          scanCalls += 1;
          return { updates: [], incomplete: [] };
        },
      },
    );
    expect(second).toBe("blocked");
    expect(scanCalls).toBe(1);

    // After DEP_RETRY_FAILED_S (45m), a transient checkout scan error retries automatically.
    const laterDeps = {
      root: queueRoot,
      run: nodeProcessRunner,
      clock: { now: () => new Date((now + 46 * 60) * 1000).toISOString() },
    } as ShipQueueDeps;
    const retried = await checkJobDepsGate(
      laterDeps,
      readJob(queueRoot, job.id)!,
      branchSha,
      undefined,
      {
        lookup: async () => {
          scanCalls += 1;
          return { updates: [], incomplete: [] };
        },
      },
    );
    expect(retried).toBe("go");
    expect(scanCalls).toBe(2);
  });

  it("surfaces multiple simultaneous blocking checkout holds for open jobs and ignores stale ended worktrees", async () => {
    const queueRoot = mkTemp("sq-multi-checkout-q-");
    const repoA = initGitRepo(mkTemp("sq-multi-checkout-a-"), {
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
    });
    const repoB = initGitRepo(mkTemp("sq-multi-checkout-b-"), {
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
    });
    const endedDir = mkTemp("sq-multi-checkout-ended-");
    const now = 1_800_000_000;
    const clock = { now: () => new Date(now * 1000).toISOString() };

    const jobA = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: repoA,
        worktree: repoA,
        branch: "feat/a",
        base_branch: "main",
        remote: "origin",
        head_sha: "1".repeat(40),
        title: "Branch A",
      },
      "Body",
      clock,
    );
    const jobB = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: repoA,
        worktree: repoB,
        branch: "feat/b",
        base_branch: "main",
        remote: "origin",
        head_sha: "2".repeat(40),
        title: "Branch B",
      },
      "Body",
      clock,
    );
    expect(jobA.id).not.toBe(jobB.id);

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_demo",
          holding: true,
          holdingSince: now - 100,
          report: {
            id: "acme_demo:cleanmain",
            status: "clean",
            created: now - 50,
            files: { "Cargo.toml": "base" },
            updates: [],
            source: { kind: "main", commit: "0".repeat(40) },
            lookup: "renovate",
          },
          checkouts: {
            [NodePath.resolve(repoA)]: {
              id: "acme_demo:wt-a",
              status: "pending",
              created: now - 30,
              files: { "Cargo.toml": "a" },
              updates: [
                {
                  packageFile: "Cargo.toml",
                  depName: "serde",
                  currentValue: "1.0.100",
                  newValue: "1.0.210",
                },
              ],
              source: { kind: "checkout", commit: "1".repeat(40) },
              lookup: "renovate",
            },
            [NodePath.resolve(repoB)]: {
              id: "acme_demo:wt-b",
              status: "pending",
              created: now - 20,
              files: { "Cargo.toml": "b" },
              updates: [
                {
                  packageFile: "Cargo.toml",
                  depName: "tokio",
                  currentValue: "1.0.0",
                  newValue: "1.40.0",
                },
              ],
              source: { kind: "checkout", commit: "2".repeat(40) },
              lookup: "renovate",
            },
            [NodePath.resolve(endedDir)]: {
              id: "acme_demo:wt-ended",
              status: "pending",
              created: now - 10,
              files: { "Cargo.toml": "ended" },
              updates: [
                {
                  packageFile: "Cargo.toml",
                  depName: "anyhow",
                  currentValue: "1.0.0",
                  newValue: "1.0.95",
                },
              ],
              source: { kind: "checkout", commit: "3".repeat(40) },
              lookup: "renovate",
            },
          },
        },
        now,
      );
    } finally {
      store.close();
    }

    const summary = listShipQueueDeps(queueRoot, () => now).repos.find(
      (r) => r.repo === "acme_demo",
    );
    expect(summary?.holding).toBe(true);
    expect(summary?.reportId).toBe("acme_demo:wt-b");
    expect(summary?.checkoutHolds?.map((h) => h.reportId)).toEqual([
      "acme_demo:wt-b",
      "acme_demo:wt-a",
    ]);
  });

  it("stamps deps_expires_at on dependency holds, extends during rescan, and expires past deadline", async () => {
    const queueRoot = mkTemp("sq-deps-expiry-q-");
    const repoDir = initGitRepo(mkTemp("sq-deps-expiry-repo-"), {
      "Cargo.toml":
        '[package]\nname = "demo"\nversion = "0.1.0"\n[dependencies]\nserde = "1.0.229"\n',
    });
    const headSha = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    const t0Sec = 1_800_000_000;
    const t0Iso = new Date(t0Sec * 1000).toISOString();
    const { files } = await readRepoDependencyFilesAtRef({
      repoDir,
      ref: headSha,
      run: nodeProcessRunner,
    });
    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_demo",
          holding: true,
          holdingSince: t0Sec - 60,
          report: {
            id: "acme_demo:rep-exp",
            status: "pending",
            created: t0Sec - 30,
            files,
            updates: [
              {
                packageFile: "Cargo.toml",
                depName: "serde",
                currentValue: "1.0.229",
                newValue: "1.0.230",
              },
            ],
            lookup: "renovate",
          },
        },
        t0Sec,
      );
    } finally {
      store.close();
    }

    const job = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: repoDir,
        worktree: repoDir,
        branch: "main",
        base_branch: "main",
        remote: "origin",
        head_sha: headSha,
        title: "Test deps timeout",
      },
      "Body",
      { now: () => t0Iso },
    );

    let clockMs = t0Sec * 1000;
    const deps = {
      root: queueRoot,
      run: nodeProcessRunner,
      clock: { now: () => new Date(clockMs).toISOString() },
    } as ShipQueueDeps;

    expect(await checkJobDepsGate(deps, job.record, headSha)).toBe("blocked");
    const parked = readJob(queueRoot, job.id)!;
    expect(parked.waiting_for).toBe("dependencies");
    expect(parked.deps_expires_at).toBe(new Date(clockMs + DEFAULT_DEPS_WAIT_MS).toISOString());
    expect(isDepsHoldIdle(deps, parked)).toBe(true);

    // While an owner-triggered scan is in flight, past the original deadline the hold extends instead of expiring.
    clockMs += DEFAULT_DEPS_WAIT_MS + 5_000;
    const scanStore = new SqliteDepsStore(queueRoot);
    try {
      const cur = scanStore.getRepoState("acme_demo")!;
      scanStore.saveRepoState(
        { ...cur, scanStarted: Math.floor(clockMs / 1000) - 5 },
        Math.floor(clockMs / 1000),
      );
    } finally {
      scanStore.close();
    }
    expect(isDepsHoldIdle(deps, readJob(queueRoot, job.id)!)).toBe(false);
    expect(await checkJobDepsGate(deps, readJob(queueRoot, job.id)!, headSha)).toBe("blocked");
    const extended = readJob(queueRoot, job.id)!;
    expect(Date.parse(extended.deps_expires_at!)).toBeGreaterThan(clockMs);

    // Once the scan ends without clearing the hold and the extended deadline passes, the gate expires cleanly.
    const clearStore = new SqliteDepsStore(queueRoot);
    try {
      const cur = clearStore.getRepoState("acme_demo")!;
      const { scanStarted: _cleared, ...rest } = cur;
      clearStore.saveRepoState(rest, Math.floor(clockMs / 1000));
    } finally {
      clearStore.close();
    }
    clockMs = Date.parse(extended.deps_expires_at!) + 1_000;
    expect(isDepsHoldIdle(deps, readJob(queueRoot, job.id)!)).toBe(false);
    expect(await checkJobDepsGate(deps, readJob(queueRoot, job.id)!, headSha)).toBe("expired");
    expect(readLog(queueRoot, job.id)).toContain("dependency hold timed out");

    // Re-parking in the same runJob pass (e.g. branch passed, rebased head blocked) preserves the prior hold deadline.
    const priorDeadline = new Date(t0Sec * 1000 + DEFAULT_DEPS_WAIT_MS).toISOString();
    const recheckJob = updateJob(queueRoot, job.id, {
      state: "running",
      waiting_for: undefined,
      waiting_since: undefined,
      deps_expires_at: undefined,
    });
    clockMs = t0Sec * 1000 + DEFAULT_DEPS_WAIT_MS - 30_000;
    expect(
      await checkJobDepsGate(deps, recheckJob, headSha, undefined, undefined, {
        waitingSince: t0Iso,
        depsExpiresAt: priorDeadline,
      }),
    ).toBe("blocked");
    const reparked = readJob(queueRoot, job.id)!;
    expect(reparked.waiting_since).toBe(t0Iso);
    expect(reparked.deps_expires_at).toBe(priorDeadline);
    expect(readLog(queueRoot, job.id)).toContain("job re-held by dependency gate");

    // Once past the preserved prior deadline, re-checking on a second pass expires immediately.
    const pastDeadlineJob = updateJob(queueRoot, job.id, {
      state: "running",
      waiting_for: undefined,
      waiting_since: undefined,
      deps_expires_at: undefined,
    });
    clockMs = Date.parse(priorDeadline) + 1_000;
    expect(
      await checkJobDepsGate(deps, pastDeadlineJob, headSha, undefined, undefined, {
        waitingSince: t0Iso,
        depsExpiresAt: priorDeadline,
      }),
    ).toBe("expired");
  });

  it("defaultScanRepo copies osv-scanner.toml from trusted trunk and filters unmaintained-only notices (#643)", async () => {
    const queueRoot = mkTemp("sq-osv-toml-q-");
    const repoDir = initGitRepo(mkTemp("sq-osv-toml-r-"), {
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
      "osv-scanner.toml": '[[IgnoredVulns]]\nid = "RUSTSEC-2026-0543"\nignoreUntil = 2027-06-08\n',
    });
    git(repoDir, ["checkout", "-b", "feat/branch-edit"]);
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "osv-scanner.toml"),
      '[[IgnoredVulns]]\nid = "CVE-2026-9999"\nignoreUntil = 2099-01-01\n',
    );
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "Cargo.toml"),
      '[package]\nname = "demo"\nversion = "0.1.1"\n',
    );
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "branch edits osv-scanner.toml"]);
    const branchSha = git(repoDir, ["rev-parse", "HEAD"]);

    let seenToml = "";
    const scanRes = await scanShipQueueDepsRepo(
      {
        queueRoot,
        nowEpochSec: () => 1_800_000_000,
        run: nodeProcessRunner,
        lookup: async () => ({ updates: [], incomplete: [] }),
        osvScan: async ({ tree }) => {
          const tomlPath = NodePath.join(tree, "osv-scanner.toml");
          seenToml = NodeFS.existsSync(tomlPath) ? NodeFS.readFileSync(tomlPath, "utf8") : "";
          return {
            ok: true,
            findings: [
              {
                id: "RUSTSEC-2026-0543",
                packageName: "chrono",
                packageVersion: "0.4.45",
                ecosystem: "crates.io",
                sourcePath: "Cargo.lock",
                summary: "chrono is unmaintained",
              },
              {
                id: "GHSA-real-cve",
                aliases: ["CVE-2026-9999"],
                packageName: "openssl",
                packageVersion: "0.10.0",
                ecosystem: "crates.io",
                sourcePath: "Cargo.lock",
                maxSeverity: "7.5",
                summary: "real vulnerability",
              },
            ],
          };
        },
      },
      { repo: "acme/demo", checkout: repoDir, checkoutRef: branchSha },
    );
    expect(scanRes.ok).toBe(true);
    // Must receive main's osv-scanner.toml, never the unreviewed branch's override.
    expect(seenToml).toContain("RUSTSEC-2026-0543");
    expect(seenToml).not.toContain("CVE-2026-9999");
    // Unmaintained-only advisory is filtered out; real CVE remains blocking.
    expect(scanRes.report?.vulnerabilities?.map((v) => v.id)).toEqual(["GHSA-real-cve"]);
  });

  it("keeps 24h defers valid across unrelated branch manifest edits while still blocking new updates or expiry (#643)", async () => {
    const queueRoot = mkTemp("sq-defer-persist-q-");
    const repoDir = initGitRepo(mkTemp("sq-defer-persist-r-"), {
      Dockerfile: "FROM rust:1.95-bookworm\n",
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
    });
    const now = 1_800_000_000;
    const baseSha = git(repoDir, ["rev-parse", "HEAD"]);
    git(repoDir, ["checkout", "-b", "feat/work"]);

    const job = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: repoDir,
        worktree: repoDir,
        branch: "feat/work",
        base_branch: "main",
        remote: "origin",
        head_sha: baseSha,
        title: "Work branch",
      },
      "body",
      { now: () => new Date(now * 1000).toISOString() },
    );

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_demo",
          holding: true,
          holdingSince: now - 3600,
          report: {
            id: "acme_demo:mainclean",
            status: "clean",
            created: now - 60,
            files: { Dockerfile: "clean-main", "Cargo.toml": "clean-main" },
            updates: [],
            source: { kind: "main", commit: baseSha },
            lookup: "renovate",
          },
        },
        now,
      );
    } finally {
      store.close();
    }

    const dockerUpdate = {
      manager: "dockerfile",
      packageFile: "Dockerfile",
      depName: "rust",
      currentValue: "1.95-bookworm",
      newValue: "1.100-bookworm",
      currentVersion: "1.95-bookworm",
      newVersion: "1.100-bookworm",
      currentDigest: "sha256:aaaa",
      newDigest: "sha256:bbbb",
    };

    // Commit 1 on branch: changes Cargo.toml, checkout scan flags Dockerfile rust update -> blocks.
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "Cargo.toml"),
      '[package]\nname = "demo"\nversion = "0.1.1"\n',
    );
    git(repoDir, ["add", "Cargo.toml"]);
    git(repoDir, ["commit", "-m", "commit 1"]);
    const sha1 = git(repoDir, ["rev-parse", "HEAD"]);
    const deps = {
      root: queueRoot,
      run: nodeProcessRunner,
      clock: { now: () => new Date(now * 1000).toISOString() },
    } as ShipQueueDeps;

    expect(
      await checkJobDepsGate(deps, readJob(queueRoot, job.id)!, sha1, undefined, {
        lookup: async () => ({ updates: [dockerUpdate], incomplete: [] }),
      }),
    ).toBe("blocked");

    const heldSummary = listShipQueueDeps(queueRoot, () => now).repos.find(
      (r) => r.repo === "acme_demo",
    );
    expect(heldSummary?.holding).toBe(true);
    expect(heldSummary?.reportId).toBeTruthy();

    // Owner defers once for 24h.
    const decided = await decideShipQueueDeps(
      {
        queueRoot,
        nowEpochSec: () => now,
        run: nodeProcessRunner,
        requestOwnerApproval: async () => ({ ok: true, approvedBy: "test-owner" }),
      },
      { reportId: heldSummary!.reportId!, decision: "reject", cwd: repoDir },
    );
    expect(decided.ok).toBe(true);

    // Commit 2 on branch: edits unrelated Cargo.toml again -> checkout scan finds only the already-deferred Dockerfile update -> passes!
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "Cargo.toml"),
      '[package]\nname = "demo"\nversion = "0.1.2"\n',
    );
    git(repoDir, ["add", "Cargo.toml"]);
    git(repoDir, ["commit", "-m", "commit 2"]);
    const sha2 = git(repoDir, ["rev-parse", "HEAD"]);

    expect(
      await checkJobDepsGate(deps, readJob(queueRoot, job.id)!, sha2, undefined, {
        lookup: async () => ({ updates: [dockerUpdate], incomplete: [] }),
      }),
    ).toBe("go");
    const afterSummary = listShipQueueDeps(queueRoot, () => now).repos.find(
      (r) => r.repo === "acme_demo",
    );
    expect(afterSummary?.holding).toBe(false);

    // Commit 2b: swapping a pinned digest with the same tag must STILL block!
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "Dockerfile"),
      "FROM rust:1.95-bookworm@sha256:cccc\n",
    );
    git(repoDir, ["add", "Dockerfile"]);
    git(repoDir, ["commit", "-m", "commit 2b swap digest"]);
    const sha2b = git(repoDir, ["rev-parse", "HEAD"]);
    expect(
      await checkJobDepsGate(deps, readJob(queueRoot, job.id)!, sha2b, undefined, {
        lookup: async () => ({
          updates: [{ ...dockerUpdate, currentDigest: "sha256:cccc" }],
          incomplete: [],
        }),
      }),
    ).toBe("blocked");

    // Commit 2c: moving currentVersion inside the same currentValue range must STILL block!
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "Dockerfile"),
      "FROM rust:1.95-bookworm@sha256:aaaa\n# lock bump\n",
    );
    git(repoDir, ["add", "Dockerfile"]);
    git(repoDir, ["commit", "-m", "commit 2c move currentVersion"]);
    const sha2c = git(repoDir, ["rev-parse", "HEAD"]);
    expect(
      await checkJobDepsGate(deps, readJob(queueRoot, job.id)!, sha2c, undefined, {
        lookup: async () => ({
          updates: [{ ...dockerUpdate, currentVersion: "1.95.1-bookworm" }],
          incomplete: [],
        }),
      }),
    ).toBe("blocked");

    // Commit 3 introduces a brand-new outdated dep -> must STILL block!
    NodeFS.writeFileSync(
      NodePath.join(repoDir, "Cargo.toml"),
      '[package]\nname = "demo"\nversion = "0.1.3"\n[dependencies]\nserde = "1.0.100"\n',
    );
    git(repoDir, ["add", "Cargo.toml"]);
    git(repoDir, ["commit", "-m", "commit 3"]);
    const sha3 = git(repoDir, ["rev-parse", "HEAD"]);
    const newUpdate = {
      packageFile: "Cargo.toml",
      depName: "serde",
      currentValue: "1.0.100",
      newValue: "1.0.200",
    };
    expect(
      await checkJobDepsGate(deps, readJob(queueRoot, job.id)!, sha3, undefined, {
        lookup: async () => ({ updates: [dockerUpdate, newUpdate], incomplete: [] }),
      }),
    ).toBe("blocked");

    // Past 24h expiry, a fresh job on commit 2's previously deferred update must block again.
    const expiredNow = now + DEP_DAY_S + 10;
    const freshJobAfterExpiry = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: repoDir,
        worktree: repoDir,
        branch: "feat/work",
        base_branch: "main",
        remote: "origin",
        head_sha: sha2,
        title: "Work branch after 24h",
      },
      "body",
      { now: () => new Date(expiredNow * 1000).toISOString() },
    );
    const expiredDeps = {
      root: queueRoot,
      run: nodeProcessRunner,
      clock: { now: () => new Date(expiredNow * 1000).toISOString() },
    } as ShipQueueDeps;
    expect(
      await checkJobDepsGate(expiredDeps, freshJobAfterExpiry.record, sha2, undefined, {
        lookup: async () => ({ updates: [dockerUpdate], incomplete: [] }),
      }),
    ).toBe("blocked");
  });

  it("avoids failed-attempt deadlock: rejects stale approve, expires bounded wait, and allows defer or rescan recovery", async () => {
    const queueRoot = mkTemp("sq-failed-recovery-root-");
    const repoA = mkTemp("sq-failed-recovery-a-");
    const repoB = mkTemp("sq-failed-recovery-b-");
    const pkgText = `${JSON.stringify({ name: "demo", devDependencies: { "@types/node": "^22.15.0" } }, null, 2)}\n`;
    initGitRepo(repoA, { "package.json": pkgText });
    initGitRepo(repoB, { "package.json": pkgText });
    const bareA = mkTemp("sq-failed-recovery-bare-a-");
    const bareB = mkTemp("sq-failed-recovery-bare-b-");
    git(bareA, ["init", "--bare", "-b", "main"]);
    git(bareB, ["init", "--bare", "-b", "main"]);
    git(repoA, ["remote", "add", "origin", bareA]);
    git(repoA, ["push", "-u", "origin", "main"]);
    git(repoB, ["remote", "add", "origin", bareB]);
    git(repoB, ["push", "-u", "origin", "main"]);

    writeRegistration(queueRoot, "acme/repo-a", { primary: repoA, remoteUrl: bareA });
    writeRegistration(queueRoot, "acme/repo-b", { primary: repoB, remoteUrl: bareB });

    const filesA = (
      await readRepoDependencyFilesAtRef({
        repoDir: repoA,
        ref: "origin/main",
        run: nodeProcessRunner,
      })
    ).files;
    const filesB = (
      await readRepoDependencyFilesAtRef({
        repoDir: repoB,
        ref: "origin/main",
        run: nodeProcessRunner,
      })
    ).files;
    const now = 1_800_100_000;
    const makeReport = (
      repoKey: string,
      idSuffix: string,
      files: Readonly<Record<string, string>>,
    ): DepReportRecord => ({
      id: `${repoKey}:${idSuffix}`,
      status: "pending",
      created: now - 30,
      files,
      updates: [
        {
          manager: "npm",
          packageFile: "package.json",
          depName: "@types/node",
          currentValue: "^22.15.0",
          newValue: "^22.15.0",
          currentVersion: "22.20.7",
          newVersion: "22.20.8",
          updateType: "patch",
        },
      ],
      source: {
        kind: "main",
        commit: git(repoKey === "acme_repo-a" ? repoA : repoB, ["rev-parse", "HEAD"]),
      },
      lookup: "renovate",
    });
    const reportA = makeReport("acme_repo-a", "repA1", filesA);
    const reportB = makeReport("acme_repo-b", "repB1", filesB);

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        { repo: "acme_repo-a", holding: true, holdingSince: now - 60, report: reportA },
        now,
      );
      store.saveRepoState(
        { repo: "acme_repo-b", holding: true, holdingSince: now - 60, report: reportB },
        now,
      );
    } finally {
      store.close();
    }

    const approveFn = async () => ({ ok: true, approvedBy: "human" });
    const appA = await decideShipQueueDeps(
      {
        queueRoot,
        nowEpochSec: () => now,
        requestOwnerApproval: approveFn,
        makeAttemptToken: () => "failtokA",
      },
      { reportId: reportA.id, decision: "approve", cwd: repoA },
    );
    expect(appA.ok).toBe(true);
    expect(appA.attemptId).toBe("acme_repo-a:failtokA");

    const preparingConflict = await decideShipQueueDeps(
      { queueRoot, nowEpochSec: () => now + 1, requestOwnerApproval: approveFn },
      { reportId: reportA.id, decision: "reject", cwd: repoA },
    );
    expect(preparingConflict.ok).toBe(false);
    expect(preparingConflict.errorCode).toBe("conflict");
    expect(preparingConflict.error).toContain("ship-queue deps rollback acme_repo-a:failtokA");

    const prepFailA = await prepareApprovedDepAttempt(
      {
        queueRoot,
        nowEpochSec: () => now + 2,
        runPrepare: async () => {
          throw new Error("Renovate exited 0 without producing an update bundle");
        },
      },
      "acme_repo-a:failtokA",
    );
    expect(prepFailA.ok).toBe(false);

    const summaryA = listShipQueueDeps(queueRoot, () => now + 3).repos.find(
      (r) => r.repo === "acme_repo-a",
    )!;
    expect(summaryA.attemptStatus).toBe("failed");
    expect(summaryA.decisionKind).toBe("approve");
    expect(summaryA.holding).toBe(true);

    const staleApprove = await decideShipQueueDeps(
      { queueRoot, nowEpochSec: () => now + 4, requestOwnerApproval: approveFn },
      { reportId: reportA.id, decision: "approve", cwd: repoA },
    );
    expect(staleApprove.ok).toBe(false);
    expect(staleApprove.errorCode).toBe("active_attempt");
    expect(staleApprove.error).toContain(`ship-queue deps decide ${reportA.id} reject`);
    expect(staleApprove.error).toContain("ship-queue deps rollback acme_repo-a:failtokA");

    const prepSkipped = await prepareApprovedDepAttempt(
      { queueRoot, nowEpochSec: () => now + 5 },
      "acme_repo-a:failtokA",
    );
    expect(prepSkipped.ok).toBe(true);
    expect(prepSkipped.skipped).toBe(true);
    expect(prepSkipped.skipReason).toContain("failed");

    let cliOut = "";
    const cliCode = await runDepsSubcommand(queueRoot, ["prepare", "acme_repo-a:failtokA"], {
      cwd: repoA,
      env: {},
      stdout: (s) => {
        cliOut += s;
      },
      stderr: () => {},
    });
    expect(cliCode).toBe(0);
    expect(cliOut).toContain("skipped (attempt acme_repo-a:failtokA failed");

    const gateFailed = evaluateDepsGate({
      queueRoot,
      repo: "acme/repo-a",
      jobId: "job-normal",
      worktree: repoA,
      files: filesA,
      nowEpochSec: () => now + 6,
    });
    expect(gateFailed).toEqual({ allowed: false, reason: "failed_attempt:acme_repo-a:failtokA" });

    let clockMs = (now + 10) * 1000;
    const minDeps = {
      root: queueRoot,
      run: nodeProcessRunner,
      clock: { now: () => new Date(clockMs).toISOString() },
    } as ShipQueueDeps;
    const headA = git(repoA, ["rev-parse", "HEAD"]);
    const jobA = createJob(
      queueRoot,
      {
        repo: "acme/repo-a",
        primary: repoA,
        worktree: repoA,
        branch: "feat/a",
        base_branch: "main",
        remote: "origin",
        title: "Feature A",
        head_sha: headA,
      },
      "body",
      minDeps.clock,
    );
    expect(await checkJobDepsGate(minDeps, jobA.record, headA)).toBe("blocked");
    expect(readLog(queueRoot, jobA.id)).toContain(
      "ship-queue deps decide acme_repo-a:repA1 reject",
    );
    expect(readLog(queueRoot, jobA.id)).toContain("ship-queue deps rollback acme_repo-a:failtokA");

    clockMs += DEFAULT_DEPS_WAIT_MS + 1000;
    expect(await checkJobDepsGate(minDeps, readJob(queueRoot, jobA.id)!, headA)).toBe("expired");

    const deferred = await decideShipQueueDeps(
      { queueRoot, nowEpochSec: () => now + 20, requestOwnerApproval: approveFn },
      { reportId: reportA.id, decision: "reject", cwd: repoA },
    );
    expect(deferred.ok).toBe(true);
    expect(deferred.idempotent).toBe(false);

    const summaryAfterDefer = listShipQueueDeps(queueRoot, () => now + 21).repos.find(
      (r) => r.repo === "acme_repo-a",
    )!;
    expect(summaryAfterDefer.holding).toBe(false);
    expect(summaryAfterDefer.attemptStatus).toBeNull();
    expect(summaryAfterDefer.decisionKind).toBe("reject");
    expect(
      evaluateDepsGate({
        queueRoot,
        repo: "acme/repo-a",
        jobId: "job-normal",
        worktree: repoA,
        files: filesA,
        nowEpochSec: () => now + 22,
      }),
    ).toEqual({ allowed: true, reason: "decision:reject" });

    const deferredAgain = await decideShipQueueDeps(
      { queueRoot, nowEpochSec: () => now + 23, requestOwnerApproval: approveFn },
      { reportId: reportA.id, decision: "reject", cwd: repoA },
    );
    expect(deferredAgain.ok).toBe(true);
    expect(deferredAgain.idempotent).toBe(true);

    const appB = await decideShipQueueDeps(
      {
        queueRoot,
        nowEpochSec: () => now,
        requestOwnerApproval: approveFn,
        makeAttemptToken: () => "failtokB",
      },
      { reportId: reportB.id, decision: "approve", cwd: repoB },
    );
    expect(appB.ok).toBe(true);
    await prepareApprovedDepAttempt(
      {
        queueRoot,
        nowEpochSec: () => now + 2,
        runPrepare: async () => {
          throw new Error("Renovate exited 0 without producing an update bundle");
        },
      },
      "acme_repo-b:failtokB",
    );

    const rescanB = await scanShipQueueDepsRepo(
      {
        queueRoot,
        nowEpochSec: () => now + 30,
        lookup: async () => ({ updates: [], incomplete: [] }),
        osvScan: async () => ({ ok: true, findings: [] }),
      },
      { repo: "acme_repo-b" },
    );
    expect(rescanB.ok).toBe(true);
    expect(rescanB.skipped).toBe(false);
    expect(rescanB.report?.status).toBe("clean");
    const summaryB = listShipQueueDeps(queueRoot, () => now + 31).repos.find(
      (r) => r.repo === "acme_repo-b",
    )!;
    expect(summaryB.holding).toBe(false);
    expect(summaryB.attemptStatus).toBeNull();
    expect(
      evaluateDepsGate({
        queueRoot,
        repo: "acme/repo-b",
        jobId: "job-b",
        worktree: repoB,
        files: filesB,
        nowEpochSec: () => now + 32,
      }),
    ).toEqual({ allowed: true, reason: "clean_report" });
  });

  it("extracts diagnostic hint from Renovate JSON log when prepare exits without producing a bundle", async () => {
    const queueRoot = mkTemp("sq-renovate-hint-root-");
    const repoDir = mkTemp("sq-renovate-hint-repo-");
    const bundleDir = mkTemp("sq-renovate-hint-bundle-");
    const fakeRenovate = NodePath.join(queueRoot, "fake-renovate");
    NodeFS.writeFileSync(
      fakeRenovate,
      [
        "#!/bin/sh",
        "printf '%s\\n' 'null' '123' '[]'",
        'printf \'%s\\n\' \'{"level":20,"msg":"packageFiles with updates","config":{"npm":[{"packageFile":"package.json","deps":[{"depName":"@types/node","updates":[{"newVersion":"22.20.8","pendingChecks":true}]}]}]}}\'',
        'printf \'%s\\n\' \'{"level":30,"msg":"Repository finished"}\'',
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const fakeShipQueue = NodePath.join(queueRoot, "ship-queue");
    NodeFS.writeFileSync(fakeShipQueue, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    await expect(
      runRenovatePrepare({
        queueRoot,
        primary: repoDir,
        repoSlug: "acme/demo",
        baseBranch: "main",
        bundleDir,
        renovateBin: fakeRenovate,
        shipQueueBin: fakeShipQueue,
        report: {
          id: "acme_demo:r1",
          status: "pending",
          created: 1_800_000_000,
          files: { "package.json": "abc" },
          updates: [
            {
              manager: "npm",
              packageFile: "package.json",
              depName: "@types/node",
              currentValue: "^22.15.0",
              newValue: "^22.15.0",
              newVersion: "22.20.8",
              updateType: "patch",
            },
          ],
          lookup: "renovate",
        },
        run: async (input) => {
          if (input.command === "gh") return { exitCode: 0, stdout: "test-token\n", stderr: "" };
          return nodeProcessRunner(input);
        },
      }),
    ).rejects.toThrow("updates are still waiting on minimumReleaseAge checks");
  });

  it("preserves failed attempts and enforces backoff on transient scan errors", async () => {
    const queueRoot = mkTemp("sq-deps-transient-err-");
    const autoRepo = mkTemp("sq-deps-transient-auto-");
    const humanRepo = mkTemp("sq-deps-transient-human-");
    writeRegistration(queueRoot, "acme/auto-err", { primary: autoRepo, remoteUrl: "" });
    writeRegistration(queueRoot, "acme/human-err", { primary: humanRepo, remoteUrl: "" });

    const now = 1_800_000_000;
    const autoReport = {
      id: "acme_auto-err:rep1",
      status: "pending",
      created: now - 100,
      files: { "package.json": "h1" },
      updates: [
        {
          packageFile: "package.json",
          depName: "zod",
          currentValue: "3.22.0",
          newValue: "3.23.0",
        },
      ],
      lookup: "renovate",
    };
    const humanReport = {
      id: "acme_human-err:rep1",
      status: "pending",
      created: now - 100,
      files: { "package.json": "h2" },
      updates: [
        {
          packageFile: "package.json",
          depName: "zod",
          currentValue: "3.22.0",
          newValue: "3.23.0",
        },
      ],
      lookup: "renovate",
    };

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "acme_auto-err",
          holding: false,
          report: autoReport,
          attempt: {
            id: "acme_auto-err:autotok1",
            status: "failed",
            auto: true,
            created: now - 50,
            report: autoReport,
            error: "ci failed",
          },
        },
        now,
      );
      store.saveRepoState(
        {
          repo: "acme_human-err",
          holding: true,
          holdingSince: now - 100,
          report: humanReport,
          attempt: {
            id: "acme_human-err:humantok1",
            status: "failed",
            created: now - 50,
            report: humanReport,
            error: "Renovate exited 0 without producing an update bundle",
          },
        },
        now,
      );
    } finally {
      store.close();
    }

    const autoScan = await scanShipQueueDepsRepo(
      {
        queueRoot,
        nowEpochSec: () => now + 90_000,
        runRepoScan: async () => {
          throw new Error("transient network timeout");
        },
      },
      { repo: "acme_auto-err", due: true },
    );
    expect(autoScan.ok).toBe(false);

    let autoBackoffRan = false;
    const autoBackoff = await scanShipQueueDepsRepo(
      {
        queueRoot,
        nowEpochSec: () => now + 90_005,
        runRepoScan: async () => {
          autoBackoffRan = true;
          return autoReport;
        },
      },
      { repo: "acme_auto-err", due: true },
    );
    expect(autoBackoff.ok).toBe(true);
    expect(autoBackoff.skipped).toBe(true);
    expect(autoBackoffRan).toBe(false);

    const autoRecovered = await scanShipQueueDepsRepo(
      {
        queueRoot,
        nowEpochSec: () => now + 93_000,
        runRepoScan: async () => ({
          ...autoReport,
          id: "acme_auto-err:rep2",
          created: now + 93_000,
        }),
      },
      { repo: "acme_auto-err", due: true },
    );
    expect(autoRecovered.ok).toBe(true);
    expect(autoRecovered.skipped).toBe(false);

    const humanScan = await scanShipQueueDepsRepo(
      {
        queueRoot,
        nowEpochSec: () => now + 60,
        runRepoScan: async () => {
          throw new Error("transient network timeout");
        },
      },
      { repo: "acme_human-err" },
    );
    expect(humanScan.ok).toBe(false);

    const humanBackoff = await scanShipQueueDepsRepo(
      {
        queueRoot,
        nowEpochSec: () => now + 65,
        runRepoScan: async () => humanReport,
      },
      { repo: "acme_human-err", due: true },
    );
    expect(humanBackoff.ok).toBe(true);
    expect(humanBackoff.skipped).toBe(true);

    const verifyStore = new SqliteDepsStore(queueRoot);
    try {
      const autoAfter = verifyStore.getRepoState("acme_auto-err");
      expect(autoAfter?.attempt?.id).toBe("acme_auto-err:autotok1");
      expect(autoAfter?.attempt?.status).toBe("failed");
      expect(autoAfter?.report?.id).toBe("acme_auto-err:rep2");

      const humanAfter = verifyStore.getRepoState("acme_human-err");
      expect(humanAfter?.attempt?.id).toBe("acme_human-err:humantok1");
      expect(humanAfter?.attempt?.status).toBe("failed");
      expect(humanAfter?.report?.status).toBe("unknown");
    } finally {
      verifyStore.close();
    }

    const humanRecovered = await scanShipQueueDepsRepo(
      {
        queueRoot,
        nowEpochSec: () => now + 70,
        runRepoScan: async () => ({
          ...humanReport,
          id: "acme_human-err:rep2",
          created: now + 70,
        }),
      },
      { repo: "acme_human-err" },
    );
    expect(humanRecovered.ok).toBe(true);

    const deferred = await decideShipQueueDeps(
      {
        queueRoot,
        nowEpochSec: () => now + 75,
        readCurrentFiles: async () => humanReport.files,
        requestOwnerApproval: async () => ({ ok: true, approvedBy: "human", reason: "defer" }),
      },
      {
        reportId: "acme_human-err:rep2",
        decision: "reject",
        cwd: humanRepo,
        actor: "human",
        reason: "defer",
      },
    );
    expect(deferred.ok).toBe(true);
  });
});

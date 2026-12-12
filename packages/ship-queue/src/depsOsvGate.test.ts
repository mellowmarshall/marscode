// oxlint-disable effecttsgo/node-builtin-import -- Tests for centralized OSV vulnerability scanning, base-vs-head diff gating, Renovate OSV alerts, and CVE prioritization.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  findIntroducedVulnerabilities,
  formatOsvFinding,
  parseOsvScannerJson,
  scanTreeWithOsv,
  type DepVulnerabilitySummary,
} from "./depsOsv.ts";
import { houseStages } from "./houseGate.ts";
import { makeOsvVulnerabilityGate } from "./houseOsvGate.ts";
import { createJob, readLog } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import type { ShipQueueDeps } from "./types.ts";

const tempDirs: string[] = [];
const TEST_GIT = NodeFS.existsSync("/usr/bin/git") ? "/usr/bin/git" : "git";

function mkTemp(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync(TEST_GIT, args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function makeGitRepo(root: string): { readonly dir: string; readonly baseSha: string } {
  const dir = NodePath.join(root, "repo");
  NodeFS.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "ci@example.test"]);
  git(dir, ["config", "user.name", "CI"]);
  NodeFS.writeFileSync(
    NodePath.join(dir, "package.json"),
    `${JSON.stringify({ name: "demo", version: "1.0.0", dependencies: { foo: "1.0.0" } }, null, 2)}\n`,
  );
  NodeFS.writeFileSync(NodePath.join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "# Demo\n");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-m", "init"]);
  const baseSha = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["update-ref", "refs/remotes/origin/main", baseSha]);
  return { dir, baseSha };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("depsOsv and houseOsvGate", () => {
  it("parses osv-scanner JSON output, normalizes paths, and diffs base vs head across aliases", () => {
    const rootDir = "/tmp/sq-osv-tree-123";
    const json = JSON.stringify({
      results: [
        {
          source: { path: `${rootDir}/pnpm-lock.yaml`, type: "lockfile" },
          packages: [
            {
              package: { name: "astro", version: "7.3.5", ecosystem: "npm" },
              groups: [
                {
                  ids: ["GHSA-1111-2222-3333"],
                  aliases: ["CVE-2026-10001", "GHSA-1111-2222-3333"],
                  max_severity: "6.3",
                },
              ],
              vulnerabilities: [
                {
                  id: "GHSA-1111-2222-3333",
                  summary: "Example XSS in astro",
                },
              ],
            },
          ],
        },
      ],
    });

    const parsed = parseOsvScannerJson(json, rootDir);
    expect(parsed).toEqual([
      {
        id: "GHSA-1111-2222-3333",
        aliases: ["CVE-2026-10001"],
        packageName: "astro",
        packageVersion: "7.3.5",
        ecosystem: "npm",
        sourcePath: "pnpm-lock.yaml",
        maxSeverity: "6.3",
        summary: "Example XSS in astro",
      },
    ]);
    expect(formatOsvFinding(parsed[0]!)).toContain("GHSA-1111-2222-3333 (CVE-2026-10001)");
    expect(formatOsvFinding(parsed[0]!)).toContain("astro@7.3.5 in pnpm-lock.yaml");

    const sameViaAlias: DepVulnerabilitySummary = {
      id: "CVE-2026-10001",
      aliases: ["GHSA-1111-2222-3333"],
      packageName: "astro",
      packageVersion: "7.3.6",
      ecosystem: "npm",
      sourcePath: "pnpm-lock.yaml",
    };
    const brandNew: DepVulnerabilitySummary = {
      id: "GHSA-9999-8888-7777",
      aliases: ["CVE-2026-99999"],
      packageName: "lodash",
      packageVersion: "4.17.20",
      ecosystem: "npm",
      sourcePath: "pnpm-lock.yaml",
      maxSeverity: "9.1",
      summary: "Prototype pollution",
    };

    expect(findIntroducedVulnerabilities(parsed, [sameViaAlias])).toEqual([]);
    expect(findIntroducedVulnerabilities(parsed, [sameViaAlias, brandNew])).toEqual([brandNew]);
  });

  it("skips non-dependency diffs, allows pre-existing CVEs, blocks introduced CVEs, and fails closed on scanner errors", async () => {
    const root = mkTemp("sq-osv-gate-");
    const { dir, baseSha } = makeGitRepo(root);

    // Non-dependency change skips OSV scan completely.
    NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "# Updated\n");
    git(dir, ["add", "README.md"]);
    git(dir, ["commit", "-m", "docs only"]);
    let scanCalls = 0;
    const skipGate = makeOsvVulnerabilityGate(nodeProcessRunner, {
      scanTree: async () => {
        scanCalls += 1;
        return { ok: true, findings: [] };
      },
    });
    const skipped = await skipGate({ worktree: dir, baseSha });
    expect(skipped.kind).toBe("skip");
    expect(scanCalls).toBe(0);

    // Dependency change with a newly introduced CVE fails in houseStages.
    NodeFS.writeFileSync(
      NodePath.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n# bumped\n",
    );
    git(dir, ["add", "pnpm-lock.yaml"]);
    git(dir, ["commit", "-m", "update lockfile"]);

    const preExisting: DepVulnerabilitySummary = {
      id: "GHSA-old-1",
      packageName: "old-pkg",
      packageVersion: "1.0.0",
      ecosystem: "npm",
      sourcePath: "pnpm-lock.yaml",
    };
    const introduced: DepVulnerabilitySummary = {
      id: "GHSA-new-2",
      aliases: ["CVE-2026-22222"],
      packageName: "bad-pkg",
      packageVersion: "2.0.0",
      ecosystem: "npm",
      sourcePath: "pnpm-lock.yaml",
      maxSeverity: "8.8",
      summary: "Remote code execution",
    };

    // Only pre-existing CVE on both base and head -> passes.
    const preExistingGate = makeOsvVulnerabilityGate(nodeProcessRunner, {
      scanTree: async () => ({ ok: true, findings: [preExisting] }),
    });
    const preRes = await preExistingGate({ worktree: dir, baseSha });
    expect(preRes.kind).toBe("pass");
    expect(preRes.log).toContain("0 new vulnerabilities introduced");

    // Scanner error -> fails closed.
    const errorGate = makeOsvVulnerabilityGate(nodeProcessRunner, {
      scanTree: async () => ({ ok: false, reason: "network timeout" }),
    });
    const errRes = await errorGate({ worktree: dir, baseSha });
    expect(errRes.kind).toBe("fail");
    if (errRes.kind === "fail") expect(errRes.reason).toBe("house_osv_scan");

    // Exit 127 from osv-scanner v2 is a general scanner error (not ENOENT / unavailable).
    const exit127 = await scanTreeWithOsv({
      tree: dir,
      osvBin: "osv-scanner",
      run: async () => ({ exitCode: 127, stdout: "", stderr: "OSV API unreachable" }),
    });
    expect(exit127.ok).toBe(false);
    if (!exit127.ok) {
      expect(exit127.unavailable).toBeUndefined();
      expect(exit127.reason).toContain("OSV API unreachable");
    }

    // Introduced CVE -> blocked inside houseStages.
    let callIdx = 0;
    const blockingGate = makeOsvVulnerabilityGate(nodeProcessRunner, {
      scanTree: async () => {
        callIdx += 1;
        // First call scans HEAD, second call scans BASE.
        return callIdx === 1
          ? { ok: true, findings: [preExisting, introduced] }
          : { ok: true, findings: [preExisting] };
      },
    });
    const queueRoot = NodePath.join(root, "queue");
    const created = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: dir,
        worktree: dir,
        branch: "deps/test",
        base_branch: "main",
        remote: "origin",
        title: "chore(deps): update bad-pkg",
        head_sha: git(dir, ["rev-parse", "HEAD"]),
      },
      "Automated dependency update.\n",
      { now: () => "2026-12-07T12:00:00.000Z" },
    );
    const shipDeps: ShipQueueDeps = {
      root: queueRoot,
      run: nodeProcessRunner,
      forge: {
        findOpenPullRequest: async () => null,
        createPullRequest: async () => ({ number: 1 }),
        isPullRequestMerged: async () => false,
        mergePullRequest: async () => ({ exitCode: 0, message: "" }),
      },
      guard: { inspect: () => undefined, check: async () => ({ ok: true }) },
      secretScan: async () => [],
      vulnerabilityScan: blockingGate,
      hygieneScan: async () => ({ kind: "pass", log: "hygiene: clean\n" }),
      commentHygieneScan: async () => ({ ok: true }),
      clock: { now: () => "2026-12-07T12:00:00.000Z" },
      isProcessAlive: () => false,
      self: { pid: process.pid, startTicks: "1" },
      watcherWaitMs: 60_000,
    };

    const house = await houseStages(shipDeps, created.record, baseSha);
    expect(house).toEqual({ kind: "fail", reason: "house_osv_scan" });
    const log = readLog(queueRoot, created.id);
    expect(log).toContain("GHSA-new-2 (CVE-2026-22222)");
    expect(log).toContain("bad-pkg@2.0.0");
  });

  it("copies base or approved HEAD osv-scanner.toml into temp trees, downgrades unmaintained notices to warnings, and falls back to an OSV waiver modal instead of dead-ending", async () => {
    const root = mkTemp("sq-osv-2327-");
    const { dir } = makeGitRepo(root);
    NodeFS.writeFileSync(
      NodePath.join(dir, "osv-scanner.toml"),
      '[[IgnoredVulns]]\nid = "GHSA-base"\n',
    );
    git(dir, ["add", "osv-scanner.toml"]);
    git(dir, ["commit", "-m", "add base osv config"]);
    const baseWithConfig = git(dir, ["rev-parse", "HEAD"]);

    // PR bumps lockfile AND updates osv-scanner.toml.
    NodeFS.writeFileSync(
      NodePath.join(dir, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n# updated\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(dir, "osv-scanner.toml"),
      '[[IgnoredVulns]]\nid = "GHSA-base"\n[[IgnoredVulns]]\nid = "GHSA-head-waived"\n',
    );
    git(dir, ["add", "pnpm-lock.yaml", "osv-scanner.toml"]);
    git(dir, ["commit", "-m", "bump lockfile and add osv waiver"]);

    const seenHeadConfigs: string[] = [];
    const gate = makeOsvVulnerabilityGate(nodeProcessRunner, {
      scanTree: async ({ tree }) => {
        const lock = NodeFS.existsSync(NodePath.join(tree, "pnpm-lock.yaml"))
          ? NodeFS.readFileSync(NodePath.join(tree, "pnpm-lock.yaml"), "utf8")
          : "";
        const isHead = lock.includes("# updated");
        const toml = NodeFS.existsSync(NodePath.join(tree, "osv-scanner.toml"))
          ? NodeFS.readFileSync(NodePath.join(tree, "osv-scanner.toml"), "utf8")
          : "";
        if (isHead) seenHeadConfigs.push(toml);
        if (!isHead) return { ok: true, findings: [] };
        const unmaintained: DepVulnerabilitySummary = {
          id: "RUSTSEC-2025-0001",
          packageName: "legacy-crate",
          packageVersion: "0.1.0",
          ecosystem: "crates.io",
          sourcePath: "pnpm-lock.yaml",
          summary: "legacy-crate is unmaintained",
        };
        const realCve: DepVulnerabilitySummary = {
          id: "GHSA-head-waived",
          aliases: ["CVE-2026-33333"],
          packageName: "foo",
          packageVersion: "1.0.1",
          ecosystem: "npm",
          sourcePath: "pnpm-lock.yaml",
          maxSeverity: "7.5",
          summary: "Real vulnerability",
        };
        if (toml.includes("GHSA-head-waived")) {
          return { ok: true, findings: [unmaintained] };
        }
        return { ok: true, findings: [unmaintained, realCve] };
      },
    });

    // Without approved HEAD config: BASE config is copied, realCve blocks with structured advisories.
    const unapproved = await gate({ worktree: dir, baseSha: baseWithConfig });
    expect(seenHeadConfigs[0]).toContain("GHSA-base");
    expect(seenHeadConfigs[0]).not.toContain("GHSA-head-waived");
    expect(unapproved.kind).toBe("fail");
    if (unapproved.kind === "fail") {
      expect(unapproved.advisories).toEqual(["GHSA-head-waived@foo"]);
    }

    // With approved HEAD config: HEAD config is copied, realCve is ignored, unmaintained is logged as warning -> PASS!
    seenHeadConfigs.length = 0;
    const approvedHead = await gate({
      worktree: dir,
      baseSha: baseWithConfig,
      approvedOsvConfigFromHead: true,
    });
    expect(seenHeadConfigs[0]).toContain("GHSA-head-waived");
    expect(approvedHead.kind).toBe("pass");
    expect(approvedHead.log).toContain("non-CVE unmaintained");

    // Without osv-scanner.toml approval, houseStages parks on OSV waiver modal (`action_kind: "osv"`) instead of dead-ending!
    const queueRoot = NodePath.join(root, "queue-waiver");
    const created = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary: dir,
        worktree: dir,
        branch: "deps/osv-modal",
        base_branch: "main",
        remote: "origin",
        title: "chore(deps): update",
        head_sha: git(dir, ["rev-parse", "HEAD"]),
      },
      "body\n",
      { now: () => "2026-12-08T12:00:00.000Z" },
    );
    let requestedAdvisories: ReadonlyArray<string> = [];
    let waiverGranted = false;
    const modalDeps: ShipQueueDeps = {
      root: queueRoot,
      run: nodeProcessRunner,
      forge: {
        findOpenPullRequest: async () => null,
        createPullRequest: async () => ({ number: 1 }),
        isPullRequestMerged: async () => false,
        mergePullRequest: async () => ({ exitCode: 0, message: "" }),
      },
      guard: {
        inspect: () => undefined,
        check: async () => ({ ok: true }),
        checkOsvWaiver: async () => ({ ok: waiverGranted }),
        requestOsvWaiver: async ({ advisories }) => {
          requestedAdvisories = advisories;
          return { ok: true, requestId: "t3r_osv_test", expiresAt: "2026-12-08T16:00:00.000Z" };
        },
      },
      secretScan: async () => [],
      vulnerabilityScan: gate,
      hygieneScan: async () => ({ kind: "pass", log: "hygiene: clean\n" }),
      commentHygieneScan: async () => ({ ok: true }),
      clock: { now: () => "2026-12-08T12:00:00.000Z" },
      isProcessAlive: () => false,
      self: { pid: process.pid, startTicks: "1" },
      watcherWaitMs: 60_000,
    };

    const parked = await houseStages(modalDeps, created.record, baseWithConfig);
    expect(parked.kind).toBe("action");
    expect(requestedAdvisories).toEqual(["GHSA-head-waived@foo"]);

    // Once owner grants the OSV waiver, houseStages passes WITHOUT setting `granted_digest` (so playbook ratchet is never bypassed!).
    waiverGranted = true;
    const resumed = await houseStages(modalDeps, created.record, baseWithConfig);
    expect(resumed).toEqual({ kind: "pass" });
  });

  it("fails auto_deps jobs directly on OSV or protected diffs without opening owner approval modals", async () => {
    const root = mkTemp("sq-auto-deps-nomodal-");
    const queueRoot = NodePath.join(root, "queue");
    const { dir, baseSha } = makeGitRepo(root);
    NodeFS.writeFileSync(NodePath.join(dir, "package.json"), '{"name":"demo","version":"1.0.1"}\n');
    git(dir, ["add", "package.json"]);
    git(dir, ["commit", "-m", "bump"]);
    const headSha = git(dir, ["rev-parse", "HEAD"]);

    const created = createJob(
      queueRoot,
      {
        repo: "example/auto",
        primary: dir,
        worktree: dir,
        branch: "deps-auto",
        base_branch: "main",
        remote: "origin",
        head_sha: headSha,
        title: "chore(deps): update foo",
        auto_deps: true,
      },
      "body\n",
      { now: () => "2026-12-09T12:00:00.000Z" },
    );

    let askedProtected = false;
    let askedOsv = false;
    const baseDeps = (withProtectedDiff: boolean): ShipQueueDeps => ({
      root: queueRoot,
      run: nodeProcessRunner,
      forge: {
        findOpenPullRequest: async () => null,
        createPullRequest: async () => ({ number: 1 }),
        isPullRequestMerged: async () => false,
        mergePullRequest: async () => ({ exitCode: 0, message: "" }),
      },
      guard: {
        inspect: () =>
          withProtectedDiff
            ? {
                repo: "example/auto",
                branch: "deps-auto",
                pr_or_issue: "",
                commit_sha: headSha,
                body_sha256: "0".repeat(64),
                protected_diff_sha256: "1".repeat(64),
                protected_paths: [".github/workflows/ci.yml"],
                gates: [{ gate_id: "ci-workflow", reason: "workflow changed" }],
              }
            : undefined,
        check: async () => ({ ok: false }),
        request: async () => {
          askedProtected = true;
          return { ok: true, requestId: "should-not-run" };
        },
        checkOsvWaiver: async () => ({ ok: false }),
        requestOsvWaiver: async () => {
          askedOsv = true;
          return { ok: true, requestId: "should-not-run" };
        },
      },
      secretScan: async () => [],
      vulnerabilityScan: async () => ({
        kind: "fail",
        reason: "house_osv_scan",
        log: "blocked: GHSA-auto-1@foo",
        advisories: ["GHSA-auto-1@foo"],
      }),
      hygieneScan: async () => ({ kind: "pass", log: "hygiene: clean\n" }),
      commentHygieneScan: async () => ({ ok: true }),
      clock: { now: () => "2026-12-09T12:05:00.000Z" },
      isProcessAlive: () => false,
      self: { pid: process.pid, startTicks: "1" },
      watcherWaitMs: 60_000,
    });

    const osvFail = await houseStages(baseDeps(false), created.record, baseSha);
    expect(osvFail).toEqual({ kind: "fail", reason: "house_osv_scan" });
    expect(askedOsv).toBe(false);

    const protectedFail = await houseStages(baseDeps(true), created.record, baseSha);
    expect(protectedFail).toEqual({ kind: "fail", reason: "auto_deps_protected_diff" });
    expect(askedProtected).toBe(false);
  });
});

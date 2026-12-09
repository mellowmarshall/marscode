// @effect-diagnostics nodeBuiltinImport:off - Tests for centralized OSV vulnerability scanning, base-vs-head diff gating, Renovate OSV alerts, and CVE prioritization.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { autoApproveDueDepReports } from "./depsAutoUpdate.ts";
import { decideShipQueueDeps } from "./depsEngine.ts";
import {
  findIntroducedVulnerabilities,
  formatOsvFinding,
  parseOsvScannerJson,
  scanTreeWithOsv,
} from "./depsOsv.ts";
import { parseRenovateLookupLog } from "./depsRenovate.ts";
import { buildApprovedTargetRules } from "./depsRenovateRun.ts";
import { defaultScanRepo } from "./depsRepoFiles.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import { summarizeDepRepoState, type DepVulnerabilitySummary } from "./depsTypes.ts";
import { houseStages } from "./houseGate.ts";
import { makeOsvVulnerabilityGate } from "./houseOsvGate.ts";
import { createJob, readLog, writeRegistration } from "./jobStore.ts";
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

  it("propagates Renovate isVulnerabilityAlert, bypasses 7d age only for security fixes, and prioritizes vulnerable repos", async () => {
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
                  depName: "vuln-lib",
                  currentValue: "1.0.0",
                  currentVersion: "1.0.0",
                  updates: [
                    {
                      newValue: "1.0.1",
                      newVersion: "1.0.1",
                      updateType: "patch",
                      branchName: "renovate/npm-vuln-lib-vulnerability",
                      releaseTimestamp: "2026-12-07T10:00:00.000Z",
                    },
                  ],
                },
                {
                  depName: "routine-lib",
                  currentValue: "2.0.0",
                  currentVersion: "2.0.0",
                  updates: [
                    {
                      newValue: "2.1.0",
                      newVersion: "2.1.0",
                      updateType: "minor",
                      branchName: "renovate/routine-lib-2.x",
                      releaseTimestamp: "2026-11-20T10:00:00.000Z",
                    },
                  ],
                },
                {
                  depName: "major-vuln",
                  currentValue: "1.0.0",
                  currentVersion: "1.0.0",
                  updates: [
                    {
                      newValue: "2.0.0",
                      newVersion: "2.0.0",
                      updateType: "major",
                      branchName: "renovate/npm-major-vuln-vulnerability",
                      releaseTimestamp: "2026-12-07T10:00:00.000Z",
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
      JSON.stringify({ level: 20, msg: "Repository finished" }),
    ].join("\n");

    const parsed = parseRenovateLookupLog(log);
    expect(parsed.updates).toHaveLength(2);
    expect(parsed.updates.find((u) => u.depName === "vuln-lib")?.isVulnerabilityAlert).toBe(true);
    expect(parsed.updates.find((u) => u.depName === "routine-lib")?.isVulnerabilityAlert).toBe(
      undefined,
    );
    expect(parsed.held).toEqual(["major-vuln 2.0.0: a new major (security fix); raise it by hand"]);

    const rules = buildApprovedTargetRules(parsed.updates);
    const vulnRule = rules.find(
      (r) => Array.isArray(r.matchDepNames) && r.matchDepNames[0] === "vuln-lib",
    );
    const routineRule = rules.find(
      (r) => Array.isArray(r.matchDepNames) && r.matchDepNames[0] === "routine-lib",
    );
    expect(vulnRule?.minimumReleaseAge).toBeNull();
    expect(routineRule?.minimumReleaseAge).toBeUndefined();

    // Verify defaultScanRepo attaches OSV vulnerabilities, summarizeDepRepoState exposes them,
    // and autoApproveDueDepReports prioritizes a vulnerable repo ahead of a holding repo.
    const root = mkTemp("sq-osv-prio-");
    const queueRoot = NodePath.join(root, "queue");
    const repoHold = makeGitRepo(NodePath.join(root, "hold"));
    const repoVuln = makeGitRepo(NodePath.join(root, "vuln"));
    writeRegistration(queueRoot, "acme/hold", {
      primary: repoHold.dir,
      remoteUrl: "https://github.com/acme/hold.git",
    });
    writeRegistration(queueRoot, "acme/vuln", {
      primary: repoVuln.dir,
      remoteUrl: "https://github.com/acme/vuln.git",
    });

    const now = 1_796_650_000;
    const holdReport = await defaultScanRepo({
      queueRoot,
      repo: "acme_hold",
      nowEpochSec: now - 100,
      run: nodeProcessRunner,
      lookup: async () => ({
        updates: [
          { packageFile: "package.json", depName: "foo", currentValue: "1.0.0", newValue: "1.0.1" },
        ],
        incomplete: [],
      }),
      osvScan: async () => ({ ok: true, findings: [] }),
    });
    const vulnFinding: DepVulnerabilitySummary = {
      id: "GHSA-prio-1",
      aliases: ["CVE-2026-55555"],
      packageName: "foo",
      packageVersion: "1.0.0",
      ecosystem: "npm",
      sourcePath: "pnpm-lock.yaml",
      maxSeverity: "9.8",
    };
    const vulnReport = await defaultScanRepo({
      queueRoot,
      repo: "acme_vuln",
      nowEpochSec: now - 10,
      run: nodeProcessRunner,
      lookup: async () => ({
        updates: [
          {
            packageFile: "package.json",
            depName: "foo",
            currentValue: "1.0.0",
            newValue: "1.0.1",
            isVulnerabilityAlert: true,
          },
        ],
        incomplete: [],
      }),
      osvScan: async () => ({ ok: true, findings: [vulnFinding] }),
    });

    expect(vulnReport.vulnerabilities).toEqual([vulnFinding]);
    const summary = summarizeDepRepoState(
      { repo: "acme_vuln", holding: false, report: vulnReport },
      now,
    );
    expect(summary.vulnerabilityCount).toBe(1);
    expect(summary.vulnerabilities).toEqual([vulnFinding]);

    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState({ repo: "acme_hold", holding: true, report: holdReport }, now);
      store.saveRepoState({ repo: "acme_vuln", holding: false, report: vulnReport }, now);
    } finally {
      store.close();
    }

    const approved = await autoApproveDueDepReports({
      queueRoot,
      nowEpochSec: () => now,
      maxActiveAutoUpdates: 1,
    });
    expect(approved.approved).toHaveLength(1);
    expect(approved.approved[0]).toMatch(/^acme_vuln:/);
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

  it("marks vulnerability-only reports pending and honors active 24h dependency defers in houseStages without a second 30m OSV waiver modal (#665)", async () => {
    const root = mkTemp("sq-unified-osv-665-");
    const queueRoot = NodePath.join(root, "queue");
    const { dir, baseSha } = makeGitRepo(root);
    NodeFS.writeFileSync(NodePath.join(dir, "package.json"), '{"name":"demo","version":"1.0.0"}\n');
    git(dir, ["add", "package.json"]);
    git(dir, ["commit", "-m", "add package.json"]);
    const headSha = git(dir, ["rev-parse", "HEAD"]);
    writeRegistration(queueRoot, "example/unified", {
      primary: dir,
      remoteUrl: "https://github.com/example/unified.git",
    });

    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const nowSec = Math.floor(nowMs / 1000);
    const blockingVuln: DepVulnerabilitySummary = {
      id: "GHSA-unified-1",
      aliases: ["CVE-2026-99999"],
      packageName: "demo-pkg",
      packageVersion: "1.0.0",
      ecosystem: "npm",
      sourcePath: "package.json",
      maxSeverity: "8.1",
      summary: "Critical flaw",
    };

    // 1. defaultScanRepo with updates: [] and a blocking vulnerability produces status="pending", NOT "clean".
    const report = await defaultScanRepo({
      queueRoot,
      repo: "example_unified",
      checkout: dir,
      checkoutRef: headSha,
      nowEpochSec: nowSec,
      run: nodeProcessRunner,
      lookup: async () => ({ updates: [], incomplete: [] }),
      osvScan: async () => ({ ok: true, findings: [blockingVuln] }),
    });
    expect(report.status).toBe("pending");
    expect(report.updates).toEqual([]);
    expect(report.vulnerabilities?.map((v) => v.id)).toEqual(["GHSA-unified-1"]);

    // 2. Persist report and defer it for 24h via decideShipQueueDeps("reject").
    const store = new SqliteDepsStore(queueRoot);
    try {
      store.saveRepoState(
        {
          repo: "example_unified",
          holding: true,
          holdingSince: nowSec - 60,
          report,
        },
        nowSec,
      );
    } finally {
      store.close();
    }

    const deferred = await decideShipQueueDeps(
      {
        queueRoot,
        nowEpochSec: () => nowSec,
        requestOwnerApproval: async () => ({ ok: true }),
        run: nodeProcessRunner,
      },
      { reportId: report.id, decision: "reject", cwd: dir },
    );
    expect(deferred.ok).toBe(true);

    // 3. houseStages honors the active 24h defer for GHSA-unified-1@demo-pkg without requesting a duplicate 30m OSV waiver.
    const created = createJob(
      queueRoot,
      {
        repo: "example/unified",
        primary: dir,
        worktree: dir,
        branch: "feat/unified",
        base_branch: "main",
        remote: "origin",
        head_sha: headSha,
        title: "Unified OSV defer",
      },
      "body\n",
      { now: () => "2026-12-09T12:00:00.000Z" },
    );
    let waiverRequested = false;
    const baseDeps = (advisories: ReadonlyArray<string>): ShipQueueDeps => ({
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
        checkOsvWaiver: async () => ({ ok: false }),
        requestOsvWaiver: async () => {
          waiverRequested = true;
          return { ok: true, requestId: "req-dup-waiver" };
        },
      },
      secretScan: async () => [],
      vulnerabilityScan: async () => ({
        kind: "fail",
        reason: "house_osv_scan",
        log: `blocked: ${advisories.join(", ")}`,
        advisories,
      }),
      hygieneScan: async () => ({ kind: "pass", log: "hygiene: clean\n" }),
      commentHygieneScan: async () => ({ ok: true }),
      clock: { now: () => "2026-12-09T12:05:00.000Z" },
      isProcessAlive: () => false,
      self: { pid: process.pid, startTicks: "1" },
      watcherWaitMs: 60_000,
    });

    const passed = await houseStages(
      baseDeps(["GHSA-unified-1@demo-pkg"]),
      created.record,
      baseSha,
    );
    expect(passed).toEqual({ kind: "pass" });
    expect(waiverRequested).toBe(false);
    expect(readLog(queueRoot, created.id)).toContain(
      "OSV advisories covered by active 24h dependency defer: GHSA-unified-1@demo-pkg",
    );

    // 4. An undeferred advisory STILL triggers the fail-closed waiver gate.
    const blocked = await houseStages(
      baseDeps(["GHSA-other-2@other-pkg"]),
      created.record,
      baseSha,
    );
    expect(blocked.kind).toBe("action");
    expect(waiverRequested).toBe(true);

    // 5. Turning state.holding off prevents a stale 24h defer row from bypassing house_osv_scan.
    waiverRequested = false;
    const toggleStore = new SqliteDepsStore(queueRoot);
    try {
      const current = toggleStore.getRepoState("example_unified")!;
      toggleStore.saveRepoState({ ...current, holding: false }, nowSec + 10);
    } finally {
      toggleStore.close();
    }
    const blockedHoldOff = await houseStages(
      baseDeps(["GHSA-unified-1@demo-pkg"]),
      created.record,
      baseSha,
    );
    expect(blockedHoldOff.kind).toBe("action");
    expect(waiverRequested).toBe(true);

    // Restore holding=true, then mutate package.json so the job's dependency files differ from the deferred report.
    const restoreStore = new SqliteDepsStore(queueRoot);
    try {
      const current = restoreStore.getRepoState("example_unified")!;
      restoreStore.saveRepoState({ ...current, holding: true }, nowSec + 20);
    } finally {
      restoreStore.close();
    }
    NodeFS.writeFileSync(NodePath.join(dir, "package.json"), '{"name":"demo","version":"1.0.1"}\n');
    git(dir, ["add", "package.json"]);
    git(dir, ["commit", "-m", "change package.json"]);
    const changedSha = git(dir, ["rev-parse", "HEAD"]);
    waiverRequested = false;
    const blockedChangedFiles = await houseStages(
      baseDeps(["GHSA-unified-1@demo-pkg"]),
      { ...created.record, head_sha: changedSha },
      baseSha,
      changedSha,
    );
    expect(blockedChangedFiles.kind).toBe("action");
    expect(waiverRequested).toBe(true);
  });
});

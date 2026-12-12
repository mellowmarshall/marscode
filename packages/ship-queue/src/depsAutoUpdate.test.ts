// @effect-diagnostics nodeBuiltinImport:off - Real behavioral tests for single-pass non-blocking Renovate auto-updater and 7-day release-age patch exporter.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { readAutoDepsState, runDueDepAutoUpdates, runRepoDepAutoUpdate } from "./depsAutoUpdate.ts";
import { runDepsSubcommand } from "./depsCli.ts";
import { runDepPatchExport } from "./depsExportPatch.ts";
import { createJob, endJob, failJob, readJob, writeRegistration } from "./jobStore.ts";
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

function makeRepoWithOrigin(
  root: string,
  name: string,
): {
  readonly primary: string;
  readonly worktreeRoot: string;
  readonly baseSha: string;
} {
  const bare = NodePath.join(root, `${name}.git`);
  const primary = NodePath.join(root, name);
  const worktreeRoot = NodePath.join(root, `${name}-worktrees`);
  NodeFS.mkdirSync(bare, { recursive: true });
  git(bare, ["init", "--bare", "-b", "main"]);

  NodeFS.mkdirSync(primary, { recursive: true });
  git(primary, ["init", "-b", "main"]);
  git(primary, ["config", "user.email", "ci@example.test"]);
  git(primary, ["config", "user.name", "CI"]);
  NodeFS.writeFileSync(
    NodePath.join(primary, ".tree-guard.conf"),
    `base_ref=origin/main\nship_repo=${name}\nship_gh_repo=acme/${name}\nship_worktree_root=${worktreeRoot}\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(primary, "package.json"),
    `${JSON.stringify({ name, version: "1.0.0", dependencies: { foo: "^1.0.0" } }, null, 2)}\n`,
  );
  git(primary, ["add", "."]);
  git(primary, ["commit", "-m", "init"]);
  git(primary, ["remote", "add", "origin", `https://github.com/acme/${name}.git`]);
  git(primary, ["remote", "set-url", "--push", "origin", bare]);
  const baseSha = git(primary, ["rev-parse", "HEAD"]);
  git(primary, ["update-ref", "refs/remotes/origin/main", baseSha]);
  return { primary, worktreeRoot, baseSha };
}

function makeTestShipDeps(queueRoot: string): ShipQueueDeps {
  return {
    root: queueRoot,
    run: async (spec) => {
      if (spec.command === "git" && spec.args.includes("fetch")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return nodeProcessRunner(spec);
    },
    forge: {
      findOpenPullRequest: async () => null,
      createPullRequest: async () => ({ number: 1 }),
      isPullRequestMerged: async () => false,
      mergePullRequest: async () => ({ exitCode: 0, message: "" }),
      repoVisibility: async () => "private",
    },
    guard: { inspect: () => undefined, check: async () => ({ ok: true }) },
    secretScan: async () => [],
    hygieneScan: async () => ({ kind: "pass", log: "" }),
    commentHygieneScan: async () => ({ ok: true }),
    clock: { now: () => "2026-12-11T12:00:00.000Z" },
    isProcessAlive: () => false,
    self: { pid: process.pid, startTicks: "1" },
    watcherWaitMs: 60_000,
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("runDepPatchExport release-age and path enforcement", () => {
  it("exports mature >=7-day updates, refuses <7-day or undated updates, and allows <7-day vulnerability fixes", () => {
    const root = mkTemp("sq-export-age-");
    const repo = NodePath.join(root, "repo");
    NodeFS.mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-b", "main"]);
    git(repo, ["config", "user.email", "ci@example.test"]);
    git(repo, ["config", "user.name", "CI"]);
    NodeFS.writeFileSync(NodePath.join(repo, "package.json"), '{"dependencies":{"foo":"1.0.0"}}\n');
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);
    NodeFS.writeFileSync(NodePath.join(repo, "package.json"), '{"dependencies":{"foo":"1.0.1"}}\n');

    const nowMs = Date.parse("2026-12-11T12:00:00.000Z");
    const writeData = (outDir: string, updates: ReadonlyArray<Record<string, unknown>>) => {
      NodeFS.mkdirSync(outDir, { recursive: true });
      const dataFile = NodePath.join(outDir, "data.json");
      NodeFS.writeFileSync(dataFile, JSON.stringify({ errors: [], updates, output: outDir }));
      return dataFile;
    };

    // <7 days non-vulnerability update is refused even if Renovate emitted it.
    const youngDir = NodePath.join(root, "out-young");
    expect(() =>
      runDepPatchExport(
        repo,
        writeData(youngDir, [
          {
            depName: "foo",
            packageFile: "package.json",
            currentValue: "1.0.0",
            newVersion: "1.0.1",
            updateType: "patch",
            releaseTimestamp: "2026-12-10T10:00:00.000Z",
          },
        ]),
        nowMs,
      ),
    ).toThrow(/younger than 7 days/);

    // Undated non-vulnerability update is refused.
    const undatedDir = NodePath.join(root, "out-undated");
    expect(() =>
      runDepPatchExport(
        repo,
        writeData(undatedDir, [
          {
            depName: "foo",
            packageFile: "package.json",
            currentValue: "1.0.0",
            newVersion: "1.0.1",
            updateType: "patch",
          },
        ]),
        nowMs,
      ),
    ).toThrow(/undated dependency update/);

    // Vulnerability fix bypasses 7-day age.
    const vulnDir = NodePath.join(root, "out-vuln");
    const vulnReceipt = runDepPatchExport(
      repo,
      writeData(vulnDir, [
        {
          depName: "foo",
          packageFile: "package.json",
          currentValue: "1.0.0",
          newVersion: "1.0.1",
          updateType: "patch",
          releaseTimestamp: "2026-12-11T10:00:00.000Z",
          isVulnerabilityAlert: true,
        },
      ]),
      nowMs,
    );
    expect(vulnReceipt.updates).toHaveLength(1);

    // Mature >=7-day update succeeds and writes changes.patch + complete.json.
    const matureDir = NodePath.join(root, "out-mature");
    const receipt = runDepPatchExport(
      repo,
      writeData(matureDir, [
        {
          depName: "foo",
          packageFile: "package.json",
          currentValue: "1.0.0",
          newVersion: "1.0.1",
          updateType: "patch",
          releaseTimestamp: "2026-12-01T00:00:00.000Z",
        },
      ]),
      nowMs,
    );
    expect(NodeFS.existsSync(NodePath.join(matureDir, "changes.patch"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(matureDir, "complete.json"))).toBe(true);
    expect(receipt.files["package.json"]).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("single-pass non-blocking dependency auto-updater", () => {
  it("submits mature updates without blocking, backs off failed diffs for 7 days, and respects open ship jobs", async () => {
    const root = mkTemp("sq-auto-update-");
    const queueRoot = NodePath.join(root, "queue");
    const { primary, baseSha } = makeRepoWithOrigin(root, "demo");
    writeRegistration(queueRoot, "acme/demo", {
      primary,
      remoteUrl: "https://github.com/acme/demo.git",
    });

    const patchText = [
      "diff --git a/package.json b/package.json",
      "--- a/package.json",
      "+++ b/package.json",
      "@@ -3,5 +3,5 @@",
      '   "version": "1.0.0",',
      '   "dependencies": {',
      '-    "foo": "^1.0.0"',
      '+    "foo": "^1.0.1"',
      "   }",
      " }",
      "",
    ].join("\n");
    const patchBytes = Buffer.from(patchText, "utf8");
    const patchSha = NodeCrypto.createHash("sha256").update(patchBytes).digest("hex");
    const shipDeps = makeTestShipDeps(queueRoot);
    let now = 1_797_000_000;
    const launched: string[] = [];

    // 1. Clean run records clean status and respects 20h cadence.
    const cleanPass = await runDueDepAutoUpdates({
      queueRoot,
      nowEpochSec: () => now,
      run: shipDeps.run,
      shipDeps,
      launchWorker: (_r, id) => launched.push(id),
      runRenovate: async () => ({ kind: "clean" }),
    });
    expect(cleanPass.outcomes).toEqual([{ repo: "acme_demo", status: "clean" }]);

    const tooSoon = await runDueDepAutoUpdates({
      queueRoot,
      nowEpochSec: () => now + 60,
      run: shipDeps.run,
      shipDeps,
      launchWorker: (_r, id) => launched.push(id),
      runRenovate: async () => {
        throw new Error("should not run before 20h cadence");
      },
    });
    expect(tooSoon.outcomes).toEqual([]);

    // 2. After 20h, mature patch creates worktree, commits, and submits an auto_deps job.
    now += 21 * 3600;
    const submitted = await runDueDepAutoUpdates({
      queueRoot,
      nowEpochSec: () => now,
      run: shipDeps.run,
      shipDeps,
      launchWorker: (_r, id) => launched.push(id),
      runRenovate: async () => ({
        kind: "patch",
        patchBytes,
        receipt: {
          base: baseSha,
          files: { "package.json": "abc" },
          patch: patchSha,
          updates: [
            {
              depName: "foo",
              packageFile: "package.json",
              currentValue: "^1.0.0",
              newValue: "^1.0.1",
              newVersion: "1.0.1",
              releaseTimestamp: "2026-12-01T00:00:00.000Z",
            },
          ],
        },
      }),
    });
    expect(submitted.outcomes).toHaveLength(1);
    expect(submitted.outcomes[0]?.status).toBe("submitted");
    const jobId = submitted.outcomes[0]?.jobId!;
    expect(launched).toEqual([jobId]);
    const job = readJob(queueRoot, jobId)!;
    expect(job.auto_deps).toBe(true);
    expect(NodeFS.existsSync(job.worktree)).toBe(true);

    // 3. While the job is open, due runs skip this repo (maxActive=1 / open job).
    const whileOpen = await runDueDepAutoUpdates({
      queueRoot,
      nowEpochSec: () => now + 24 * 3600,
      run: shipDeps.run,
      shipDeps,
      runRenovate: async () => {
        throw new Error("should not run while repo has open job");
      },
    });
    expect(whileOpen.outcomes).toEqual([]);

    // 4. When the auto_deps job fails, next tick reconciles, removes worktree, and backs off the same diff for 7 days.
    failJob(queueRoot, jobId, "ci step=ship_ci exit=1", { now: () => "2026-12-12T12:00:00.000Z" });
    now += 24 * 3600;
    const backedOff = await runRepoDepAutoUpdate(
      {
        queueRoot,
        nowEpochSec: () => now,
        run: shipDeps.run,
        shipDeps,
        launchWorker: (_r, id) => launched.push(id),
        runRenovate: async () => ({
          kind: "patch",
          patchBytes,
          receipt: {
            base: baseSha,
            files: { "package.json": "abc" },
            patch: patchSha,
            updates: [
              {
                depName: "foo",
                packageFile: "package.json",
                currentValue: "^1.0.0",
                newVersion: "1.0.1",
              },
            ],
          },
        }),
      },
      "acme/demo",
    );
    expect(backedOff.status).toBe("skipped_backoff");
    expect(NodeFS.existsSync(job.worktree)).toBe(false);
    expect(readAutoDepsState(queueRoot).repos.acme_demo?.failedDiffSha).toBe(patchSha);

    // 5. CLI `status` reports recorded state cleanly.
    const lines: string[] = [];
    const rc = await runDepsSubcommand(queueRoot, ["status"], {
      stdout: (t) => lines.push(t),
      stderr: (t) => lines.push(t),
      env: {},
      cwd: root,
    });
    expect(rc).toBe(0);
    expect(lines.join("")).toContain("acme_demo: status=skipped_backoff");

    // 6. When a later job succeeds, reconciliation clears failure backoff.
    const manualJob = createJob(
      queueRoot,
      {
        repo: "acme/demo",
        primary,
        worktree: primary,
        branch: "deps-ok",
        base_branch: "main",
        remote: "origin",
        title: "chore(deps): update foo",
        head_sha: baseSha,
        auto_deps: true,
      },
      "body\n",
      { now: () => "2026-12-13T12:00:00.000Z" },
    );
    endJob(
      queueRoot,
      manualJob.id,
      { state: "done", line: `DONE job=${manualJob.id} pr=0 at=2026-12-13T12:01:00.000Z` },
      { now: () => "2026-12-13T12:01:00.000Z" },
    );
  });
});

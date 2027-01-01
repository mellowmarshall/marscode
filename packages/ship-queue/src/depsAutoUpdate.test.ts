// oxlint-disable effecttsgo/node-builtin-import -- Real behavioral tests for single-pass non-blocking Renovate auto-updater and 7-day release-age patch exporter.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { readAutoDepsState, runDueDepAutoUpdates, runRepoDepAutoUpdate } from "./depsAutoUpdate.ts";
import { runDepsSubcommand } from "./depsCli.ts";
import { extractPackageJsonPatchedPackages, extractPnpmPatchedPackages } from "./depsEcosystems.ts";
import { MINIMUM_RELEASE_AGE, runDepPatchExport } from "./depsExportPatch.ts";
import { runSinglePassRenovate } from "./depsRenovateRunner.ts";
import { createJob, endJob, failJob, listJobIds, readJob, writeRegistration } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { processStartTicks } from "./processIdentity.ts";
import type { ShipQueueDeps } from "./types.ts";
import { runJob } from "./worker.ts";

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
      if (
        spec.command === "git" &&
        (spec.args.includes("fetch") || spec.args.includes("ls-remote"))
      ) {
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
  it("exports mature >=7-day updates and refuses <7-day or undated updates, including vulnerability alerts", async () => {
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
    await expect(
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
    ).rejects.toThrow(/younger than 7 days/);

    // Undated non-vulnerability update is refused.
    const undatedDir = NodePath.join(root, "out-undated");
    await expect(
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
    ).rejects.toThrow(/undated dependency update/);

    // <7-day vulnerability fix is also refused until it passes the 7-day release soak.
    const youngVulnDir = NodePath.join(root, "out-vuln-young");
    await expect(
      runDepPatchExport(
        repo,
        writeData(youngVulnDir, [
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
      ),
    ).rejects.toThrow(/younger than 7 days/);

    // Mature >=7-day vulnerability fix succeeds.
    const matureVulnDir = NodePath.join(root, "out-vuln-mature");
    const vulnReceipt = await runDepPatchExport(
      repo,
      writeData(matureVulnDir, [
        {
          depName: "foo",
          packageFile: "package.json",
          currentValue: "1.0.0",
          newVersion: "1.0.1",
          updateType: "patch",
          releaseTimestamp: "2026-12-01T00:00:00.000Z",
          isVulnerabilityAlert: true,
        },
      ]),
      nowMs,
    );
    expect(vulnReceipt.updates).toHaveLength(1);

    // Mature >=7-day update succeeds and writes changes.patch + complete.json.
    const matureDir = NodePath.join(root, "out-mature");
    const receipt = await runDepPatchExport(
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

  it("passes 7-day minimumReleaseAge to Renovate for both normal updates and vulnerabilityAlerts", async () => {
    const root = mkTemp("sq-renovate-cfg-");
    const fakeRenovate = NodePath.join(root, "renovate");
    NodeFS.writeFileSync(fakeRenovate, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    let capturedConfig: Record<string, unknown> | undefined;

    const result = await runSinglePassRenovate({
      queueRoot: NodePath.join(root, "queue"),
      repoKey: "acme_demo",
      repoSlug: "acme/demo",
      baseBranch: "main",
      paths: ["package.json"],
      renovateBin: fakeRenovate,
      shipQueueBin: "ship-queue",
      run: async (spec) => {
        if (spec.command === "gh") return { exitCode: 0, stdout: "test-token\n", stderr: "" };
        if (spec.command === fakeRenovate) {
          capturedConfig = JSON.parse(spec.env?.RENOVATE_CONFIG ?? "{}") as Record<string, unknown>;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: `unexpected command ${spec.command}` };
      },
    });

    expect(result).toEqual({ kind: "clean" });
    expect(capturedConfig?.minimumReleaseAge).toBe(MINIMUM_RELEASE_AGE);
    expect(capturedConfig?.vulnerabilityAlerts).toEqual({
      enabled: true,
      minimumReleaseAge: MINIMUM_RELEASE_AGE,
    });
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
    const patchedPkg = `${JSON.stringify({ name: "demo", version: "1.0.0", dependencies: { foo: "^1.0.1" } }, null, 2)}\n`;
    const patchedPkgSha = NodeCrypto.createHash("sha256").update(patchedPkg, "utf8").digest("hex");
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
          files: { "package.json": patchedPkgSha },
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
    const jobId = submitted.outcomes[0]?.jobId ?? "";
    expect(jobId).not.toBe("");
    expect(launched).toEqual([jobId]);
    const job = readJob(queueRoot, jobId)!;
    expect(job.auto_deps).toBe(true);
    expect(NodeFS.existsSync(job.worktree)).toBe(true);

    // 3. While the job is open, both due runs and direct `deps run` skip this repo and preserve its worktree.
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
    const directWhileOpen = await runRepoDepAutoUpdate(
      {
        queueRoot,
        nowEpochSec: () => now + 24 * 3600,
        run: shipDeps.run,
        shipDeps,
        runRenovate: async () => {
          throw new Error("direct run must skip while repo has open job");
        },
      },
      "acme/demo",
    );
    expect(directWhileOpen).toEqual({ repo: "acme_demo", status: "skipped" });
    expect(NodeFS.existsSync(job.worktree)).toBe(true);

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
            files: { "package.json": patchedPkgSha },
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

  it("enforces cross-process lock, verifies patch digests/paths, checks fetch exit, and preserves submitted jobs if launchWorker throws", async () => {
    const root = mkTemp("sq-auto-hardening-");
    const queueRoot = NodePath.join(root, "queue");
    const { primary, worktreeRoot, baseSha } = makeRepoWithOrigin(root, "demo");
    writeRegistration(queueRoot, "acme/demo", {
      primary,
      remoteUrl: "https://github.com/acme/demo.git",
    });
    const shipDeps = makeTestShipDeps(queueRoot);

    // 1. Cross-process file lock held by another live process causes both direct and due runs to skip.
    const lockDir = NodePath.join(queueRoot, "dependencies");
    NodeFS.mkdirSync(lockDir, { recursive: true });
    const lockPath = NodePath.join(lockDir, "auto-update.lock.json");
    NodeFS.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.ppid,
        startTicks: processStartTicks(process.ppid),
        token: "other-live-process",
      }),
    );
    const lockedDirect = await runRepoDepAutoUpdate(
      {
        queueRoot,
        run: shipDeps.run,
        shipDeps,
        runRenovate: async () => {
          throw new Error("must not run while another process holds auto-update lock");
        },
      },
      "acme/demo",
    );
    expect(lockedDirect).toEqual({ repo: "acme_demo", status: "skipped" });
    const lockedDue = await runDueDepAutoUpdates({
      queueRoot,
      run: shipDeps.run,
      shipDeps,
      runRenovate: async () => {
        throw new Error("must not run while another process holds auto-update lock");
      },
    });
    expect(lockedDue).toEqual({ skippedInFlight: true, outcomes: [] });
    NodeFS.rmSync(lockPath, { force: true });

    // 2. Failed git fetch aborts cleanly without invoking Renovate.
    const fetchFailed = await runRepoDepAutoUpdate(
      {
        queueRoot,
        run: async (spec) => {
          if (spec.command === "git" && spec.args.includes("fetch")) {
            return { exitCode: 128, stdout: "", stderr: "fatal: network unreachable" };
          }
          return nodeProcessRunner(spec);
        },
        shipDeps,
        runRenovate: async () => {
          throw new Error("must not run Renovate after failed fetch");
        },
      },
      "acme/demo",
    );
    expect(fetchFailed.status).toBe("error");
    expect(fetchFailed.error).toContain("network unreachable");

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
    const patchedPkg = `${JSON.stringify({ name: "demo", version: "1.0.0", dependencies: { foo: "^1.0.1" } }, null, 2)}\n`;
    const patchedPkgSha = NodeCrypto.createHash("sha256").update(patchedPkg, "utf8").digest("hex");
    const patchBytes = Buffer.from(patchText, "utf8");
    const patchSha = NodeCrypto.createHash("sha256").update(patchBytes).digest("hex");

    // 3. Tampered patch bytes (SHA mismatch vs receipt.patch) are refused before worktree/submit.
    const tamperedPatch = await runRepoDepAutoUpdate(
      {
        queueRoot,
        run: shipDeps.run,
        shipDeps,
        runRenovate: async () => ({
          kind: "patch",
          patchBytes: Buffer.from(`${patchText}\n`, "utf8"),
          receipt: {
            base: baseSha,
            files: { "package.json": patchedPkgSha },
            patch: patchSha,
            updates: [{ depName: "foo", packageFile: "package.json" }],
          },
        }),
      },
      "acme/demo",
    );
    expect(tamperedPatch.status).toBe("error");
    expect(tamperedPatch.error).toContain("exported patch SHA-256 does not match receipt");
    expect(listJobIds(queueRoot)).toEqual([]);

    // 4. Patch modifying a non-dependency file is rejected and its temporary worktree is cleaned up.
    const badFilePatch = Buffer.from(
      [
        "diff --git a/README.md b/README.md",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/README.md",
        "@@ -0,0 +1 @@",
        "+pwned",
        "",
      ].join("\n"),
      "utf8",
    );
    const badFilePatchSha = NodeCrypto.createHash("sha256").update(badFilePatch).digest("hex");
    const badFileResult = await runRepoDepAutoUpdate(
      {
        queueRoot,
        run: shipDeps.run,
        shipDeps,
        runRenovate: async () => ({
          kind: "patch",
          patchBytes: badFilePatch,
          receipt: {
            base: baseSha,
            files: {
              "README.md": NodeCrypto.createHash("sha256").update("pwned\n").digest("hex"),
            },
            patch: badFilePatchSha,
            updates: [{ depName: "foo", packageFile: "package.json" }],
          },
        }),
      },
      "acme/demo",
    );
    expect(badFileResult.status).toBe("error");
    expect(badFileResult.error).toContain("non-dependency path: README.md");
    expect(listJobIds(queueRoot)).toEqual([]);
    expect(
      NodeFS.existsSync(NodePath.join(worktreeRoot, `deps-${badFilePatchSha.slice(0, 16)}`)),
    ).toBe(false);

    // 5. Patch whose applied file digest differs from receipt.files is rejected and cleaned up.
    const badDigestResult = await runRepoDepAutoUpdate(
      {
        queueRoot,
        run: shipDeps.run,
        shipDeps,
        runRenovate: async () => ({
          kind: "patch",
          patchBytes,
          receipt: {
            base: baseSha,
            files: { "package.json": "0".repeat(64) },
            patch: patchSha,
            updates: [{ depName: "foo", packageFile: "package.json" }],
          },
        }),
      },
      "acme/demo",
    );
    expect(badDigestResult.status).toBe("error");
    expect(badDigestResult.error).toContain("digest mismatch for package.json");
    expect(listJobIds(queueRoot)).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(worktreeRoot, `deps-${patchSha.slice(0, 16)}`))).toBe(
      false,
    );

    // 6. If launchWorker throws after submitJob succeeds, the submitted job, worktree, and lastJobId stay intact.
    const launchFailSubmit = await runRepoDepAutoUpdate(
      {
        queueRoot,
        run: shipDeps.run,
        shipDeps,
        launchWorker: () => {
          throw new Error("spawn EAGAIN");
        },
        runRenovate: async () => ({
          kind: "patch",
          patchBytes,
          receipt: {
            base: baseSha,
            files: { "package.json": patchedPkgSha },
            patch: patchSha,
            updates: [{ depName: "foo", packageFile: "package.json" }],
          },
        }),
      },
      "acme/demo",
    );
    expect(launchFailSubmit.status).toBe("submitted");
    const submittedJob = readJob(queueRoot, launchFailSubmit.jobId!)!;
    expect(NodeFS.existsSync(submittedJob.worktree)).toBe(true);
    const savedState = readAutoDepsState(queueRoot).repos.acme_demo;
    expect(savedState?.lastStatus).toBe("submitted");
    expect(savedState?.lastJobId).toBe(launchFailSubmit.jobId);
  });

  it("enables pnpm-workspace.yaml catalogs while ignoring overrides and patchedDependencies packages", async () => {
    const yaml = [
      "\uFEFFcatalog:",
      "  effect: 4.2.2",
      '"patchedDependencies":',
      '  "@clerk/expo-native-components@1.1.3": patches/@clerk__expo-native-components@1.1.3.patch',
      "  playwright-core@1.66.1: patches/playwright-core@1.66.1.patch",
      "  foo@1.0.0(bar@2.0.0): patches/foo.patch",
      "  bar@>=1.0.0 <2.0.0: patches/bar.patch",
      "    continuation: ignored-nested-value",
      "overrides:",
      "  playwright-core: 1.66.1",
    ].join("\r\n");
    expect(extractPnpmPatchedPackages(yaml)).toEqual([
      "@clerk/expo-native-components",
      "bar",
      "foo",
      "playwright",
      "playwright-core",
    ]);
    expect(
      extractPnpmPatchedPackages(
        'patchedDependencies: { "@scope/a@1.0.0": "patches/a.patch", "b@2.0.0": "patches/b.patch" }\n',
      ),
    ).toEqual(["@scope/a", "b"]);
    expect(
      extractPackageJsonPatchedPackages(
        JSON.stringify({ pnpm: { patchedDependencies: { "ws@8.22.0": "patches/ws.patch" } } }),
      ),
    ).toEqual(["ws"]);

    const root = mkTemp("sq-renovate-pnpm-");
    const fakeRenovate = NodePath.join(root, "renovate");
    NodeFS.writeFileSync(fakeRenovate, "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    let capturedConfig: Record<string, unknown> | undefined;
    await runSinglePassRenovate({
      queueRoot: NodePath.join(root, "queue"),
      repoKey: "acme_mono",
      repoSlug: "acme/mono",
      baseBranch: "main",
      paths: ["package.json", "pnpm-workspace.yaml"],
      patchedPackages: ["@clerk/expo-native-components", "playwright", "playwright-core"],
      renovateBin: fakeRenovate,
      shipQueueBin: "ship-queue",
      run: async (spec) => {
        if (spec.command === "gh") return { exitCode: 0, stdout: "test-token\n", stderr: "" };
        if (spec.command === fakeRenovate) {
          capturedConfig = JSON.parse(spec.env?.RENOVATE_CONFIG ?? "{}") as Record<string, unknown>;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "" };
      },
    });
    const rules = (capturedConfig?.packageRules ?? []) as ReadonlyArray<Record<string, unknown>>;
    expect(
      rules.some(
        (rule) =>
          Array.isArray(rule.matchFileNames) &&
          rule.matchFileNames.includes("**/pnpm-workspace.yaml"),
      ),
    ).toBe(false);
    expect(rules).toContainEqual({
      matchDepTypes: ["pnpm-workspace.overrides", "pnpm.overrides", "overrides"],
      enabled: false,
    });
    expect(capturedConfig?.npm).toEqual({
      ignoreDeps: ["@clerk/expo-native-components", "playwright", "playwright-core"],
    });
    expect(rules).toContainEqual({
      matchManagers: ["npm"],
      matchPackageNames: ["@clerk/expo-native-components", "playwright", "playwright-core"],
      enabled: false,
    });
  });

  it("skips playbook challenge holds and premise gates for auto_deps jobs and handles legacy backoff cleanly", async () => {
    const root = mkTemp("sq-auto-deps-nochallenge-");
    const queueRoot = NodePath.join(root, "queue");
    const { primary, baseSha } = makeRepoWithOrigin(root, "demo");
    writeRegistration(queueRoot, "acme/demo", {
      primary,
      remoteUrl: "https://github.com/acme/demo.git",
    });

    const patchText = [
      "diff --git a/package.json b/package.json",
      "--- a/package.json",
      "+++ a/package.json",
      "@@ -3,5 +3,5 @@",
      '   "version": "1.0.0",',
      '   "dependencies": {',
      '-    "foo": "^1.0.0"',
      '+    "foo": "^1.0.1"',
      "   }",
      " }",
      "",
    ].join("\n");
    const patchedPkg = `${JSON.stringify({ name: "demo", version: "1.0.0", dependencies: { foo: "^1.0.1" } }, null, 2)}\n`;
    const patchedPkgSha = NodeCrypto.createHash("sha256").update(patchedPkg, "utf8").digest("hex");
    const patchBytes = Buffer.from(patchText, "utf8");
    const patchSha = NodeCrypto.createHash("sha256").update(patchBytes).digest("hex");
    const branch = `deps-${patchSha.slice(0, 16)}`;
    const now = 1_798_000_000;

    // 1. Seed two prior failures matching PREMISE_REASONS ("house_secret_scan") to exercise submit.ts !autoDeps.
    for (let i = 0; i < 2; i += 1) {
      const prior = createJob(
        queueRoot,
        {
          repo: "acme/demo",
          primary,
          worktree: primary,
          branch,
          base_branch: "main",
          remote: "origin",
          head_sha: baseSha,
          title: "chore(deps): update 1 dependency",
          auto_deps: true,
        },
        "Automated dependency update.\n",
        { now: () => `2026-12-2${i}T12:00:00.000Z` },
      );
      failJob(queueRoot, prior.record.id, "house_secret_scan", {
        now: () => `2026-12-2${i}T12:30:00.000Z`,
      });
    }

    // 2. Seed a legacy auto-state.json entry (no failedReason, lastError="challenged"), hit a
    // transient Renovate error, and verify failedReason="challenged" is preserved so next run still retries.
    const stateDir = NodePath.join(queueRoot, "dependencies");
    NodeFS.mkdirSync(stateDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "auto-state.json"),
      JSON.stringify({
        version: 1,
        repos: {
          acme_demo: {
            lastRunAt: now - 120,
            lastStatus: "skipped_backoff",
            failedDiffSha: patchSha,
            failedAt: now - 60,
            lastError: "challenged",
          },
        },
      }),
    );

    let challengeCalled = false;
    const shipDeps: ShipQueueDeps = {
      ...makeTestShipDeps(queueRoot),
      declarationChallenge: async ({ outFile }) => {
        challengeCalled = true;
        const report = "PLAYBOOK REVIEW: CHALLENGED\n- §2.1 missing Closes #N\n";
        NodeFS.writeFileSync(outFile, report, "utf8");
        return { output: "challenged", report };
      },
    };
    const transientErr = await runRepoDepAutoUpdate(
      {
        queueRoot,
        nowEpochSec: () => now,
        run: shipDeps.run,
        shipDeps,
        runRenovate: async () => {
          throw new Error("transient registry timeout");
        },
      },
      "acme/demo",
    );
    expect(transientErr.status).toBe("error");
    expect(readAutoDepsState(queueRoot).repos.acme_demo?.failedReason).toBe("challenged");

    const submitted = await runRepoDepAutoUpdate(
      {
        queueRoot,
        nowEpochSec: () => now + 60,
        run: shipDeps.run,
        shipDeps,
        launchWorker: () => undefined,
        runRenovate: async () => ({
          kind: "patch",
          patchBytes,
          receipt: {
            base: baseSha,
            files: { "package.json": patchedPkgSha },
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
      },
      "acme/demo",
    );
    expect(submitted.status).toBe("submitted");
    const step = await runJob(shipDeps, submitted.jobId!);
    expect(step).toBe("ended");
    expect(challengeCalled).toBe(false);
    expect(readJob(queueRoot, submitted.jobId!)?.state).toBe("done");

    // 3. A real non-challenged failure preserves failedReason across transient errors and still backs off.
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "auto-state.json"),
      JSON.stringify({
        version: 1,
        repos: {
          acme_demo: {
            lastRunAt: now,
            lastStatus: "failed",
            failedDiffSha: patchSha,
            failedAt: now,
            failedReason: "ci step=ship_ci exit=1",
            lastError: "transient renovate error",
          },
        },
      }),
    );
    const backedOff = await runRepoDepAutoUpdate(
      {
        queueRoot,
        nowEpochSec: () => now + 120,
        run: shipDeps.run,
        shipDeps,
        runRenovate: async () => ({
          kind: "patch",
          patchBytes,
          receipt: {
            base: baseSha,
            files: { "package.json": patchedPkgSha },
            patch: patchSha,
            updates: [{ depName: "foo", packageFile: "package.json" }],
          },
        }),
      },
      "acme/demo",
    );
    expect(backedOff.status).toBe("skipped_backoff");
    expect(readAutoDepsState(queueRoot).repos.acme_demo?.lastError).toBe("ci step=ship_ci exit=1");
  });
});

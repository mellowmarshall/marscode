// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  detectActiveManagers,
  ensureRenovateCacheDir,
  normalizeDepRepoKey,
  renovateEcosystemPackageRules,
} from "./depsEcosystems.ts";
import type { ExportPatchReceipt } from "./depsExportPatch.ts";
import { defaultRenovateBin, MINIMUM_RELEASE_AGE } from "./depsRenovate.ts";
import { readRepoDependencyFilesAtRef, resolveRegisteredRepoPrimary } from "./depsRepoFiles.ts";
import { SqliteDepsStore } from "./depsStore.ts";
import { DEP_REPORT_ID_RE, type DepReportRecord, type DepUpdateItem } from "./depsTypes.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import type { ProcessRunner } from "./types.ts";

const RENOVATE_PREPARE_TIMEOUT_MS = 30 * 60_000;
const inFlightAttempts = new Set<string>();

export interface DepsPrepareResult {
  readonly ok: boolean;
  readonly skipped?: boolean | undefined;
  readonly attemptId: string;
  readonly worktree?: string | undefined;
  readonly branch?: string | undefined;
  readonly error?: string | undefined;
}

export interface DepsPrepareOptions {
  readonly queueRoot: string;
  readonly nowEpochSec?: (() => number) | undefined;
  readonly run?: ProcessRunner | undefined;
  readonly renovateBin?: string | undefined;
  readonly runPrepare?:
    | ((input: {
        readonly primary: string;
        readonly repoSlug: string;
        readonly baseBranch: string;
        readonly report: DepReportRecord;
        readonly bundleDir: string;
      }) => Promise<ExportPatchReceipt>)
    | undefined;
}

function nowSec(fn?: () => number): number {
  return fn ? fn() : Math.floor(Date.now() / 1000);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function exactAllowedVersion(u: DepUpdateItem): string {
  const ver =
    u.manager === "dockerfile" || u.manager === "docker-compose"
      ? u.newValue
      : (u.newVersion ?? u.newValue);
  return `/^${escapeRegExp(ver)}$/`;
}

export function buildApprovedTargetRules(
  updates: ReadonlyArray<DepUpdateItem>,
): ReadonlyArray<Record<string, unknown>> {
  const rules: Array<Record<string, unknown>> = [
    ...renovateEcosystemPackageRules(),
    { matchPackageNames: ["*"], enabled: false },
  ];
  for (const u of updates) {
    const where = { matchDepNames: [u.depName], matchFileNames: [u.packageFile] };
    if (u.updateType === "digest" || u.updateType === "pinDigest") {
      rules.push({ ...where, enabled: true });
      rules.push({ ...where, matchUpdateTypes: ["major", "minor", "patch"], enabled: false });
    } else {
      rules.push({ ...where, enabled: true, allowedVersions: exactAllowedVersion(u) });
    }
  }
  return rules;
}

function parseGitHubSlug(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim();
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
      trimmed,
    );
  return match?.[1] ?? null;
}

async function resolveWorktreeRoot(
  run: ProcessRunner,
  primary: string,
  commit: string,
): Promise<string> {
  const conf = await run({
    command: "git",
    args: ["-C", primary, "show", `${commit}:.tree-guard.conf`],
    cwd: primary,
  });
  if (conf.exitCode === 0) {
    for (const line of conf.stdout.split("\n")) {
      const m = /^ship_worktree_root\s*=\s*(.+)$/.exec(line.trim());
      if (m?.[1] && NodePath.isAbsolute(m[1].trim())) {
        return m[1].trim();
      }
    }
  }
  const repoDirName = NodePath.basename(primary);
  const envDataRoot = process.env.SHIP_QUEUE_DATA_ROOT?.trim();
  if (envDataRoot && NodePath.isAbsolute(envDataRoot)) {
    return NodePath.join(envDataRoot, repoDirName);
  }
  return NodePath.join(NodeOS.tmpdir(), "ship-queue-deps-worktrees", repoDirName);
}

async function defaultRenovatePrepare(input: {
  readonly queueRoot: string;
  readonly primary: string;
  readonly repoSlug: string;
  readonly baseBranch: string;
  readonly report: DepReportRecord;
  readonly bundleDir: string;
  readonly renovateBin?: string | undefined;
  readonly run: ProcessRunner;
}): Promise<ExportPatchReceipt> {
  const renovateBin = input.renovateBin ?? defaultRenovateBin();
  if (!NodeFS.existsSync(renovateBin)) {
    throw new Error(
      `Renovate is not installed (${renovateBin}); run infra/ci-host/deps-install.sh`,
    );
  }
  NodeFS.mkdirSync(input.bundleDir, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(
    NodePath.join(input.bundleDir, "approved.json"),
    `${JSON.stringify(input.report, null, 2)}\n`,
    { mode: 0o600 },
  );
  const exporterScript = NodePath.resolve(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "depsExportPatch.ts",
  );
  const exportCmd = `${process.execPath} ${exporterScript}`;
  const paths = Object.keys(input.report.files ?? {});
  const hasPins = paths.includes("infra/ci-host/sq_pins.json");
  const enabledManagers = detectActiveManagers(paths, hasPins);
  const cacheDir = ensureRenovateCacheDir(input.queueRoot, renovateBin);
  const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-renovate-prep-"));
  try {
    const template =
      '{ "errors": {{#if artifactErrors}}{{{toJSON artifactErrors}}}{{else}}[]{{/if}}, ' +
      '"updates": {{{toJSON upgrades}}}, "output": ' +
      JSON.stringify(input.bundleDir) +
      " }";
    const config = {
      platform: "github",
      dryRun: "full",
      repositories: [input.repoSlug],
      baseBranchPatterns: [input.baseBranch],
      onboarding: false,
      requireConfig: "ignored",
      automerge: false,
      dependencyDashboard: false,
      binarySource: "global",
      executionTimeout: 25,
      minimumReleaseAge: MINIMUM_RELEASE_AGE,
      minimumReleaseAgeBehaviour: "timestamp-required",
      internalChecksFilter: "strict",
      groupName: "approved dependency update",
      separateMajorMinor: false,
      baseDir: NodePath.join(work, "base"),
      ...(cacheDir ? { cacheDir } : {}),
      enabledManagers,
      packageRules: buildApprovedTargetRules(input.report.updates),
      allowedCommands: [`^${escapeRegExp(exportCmd)}$`],
      postUpgradeTasks: {
        commands: [exportCmd],
        executionMode: "branch",
        dataFileTemplate: template,
      },
    };
    const globalConfig = NodePath.join(work, "global.json");
    NodeFS.writeFileSync(globalConfig, "{}\n");
    const logFile = NodePath.join(work, "renovate.jsonl");
    const token = await input.run({
      command: "gh",
      args: ["auth", "token"],
      cwd: work,
      timeoutMs: 30_000,
    });
    if (token.exitCode !== 0 || !token.stdout.trim()) {
      throw new Error("gh auth token unavailable; cannot run Renovate preparation");
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith("RENOVATE_") && !k.startsWith("LOG_")) env[k] = v;
    }
    Object.assign(env, {
      LOG_LEVEL: "debug",
      LOG_FORMAT: "json",
      RENOVATE_CONFIG: JSON.stringify(config),
      RENOVATE_CONFIG_FILE: globalConfig,
      RENOVATE_TOKEN: token.stdout.trim(),
      GITHUB_COM_TOKEN: token.stdout.trim(),
    });
    const res = await input.run({
      command: "bash",
      args: ["-c", 'exec "$0" > "$1" 2>&1', renovateBin, logFile],
      cwd: input.primary,
      env,
      replaceEnv: true,
      timeoutMs: RENOVATE_PREPARE_TIMEOUT_MS,
    });
    const completePath = NodePath.join(input.bundleDir, "complete.json");
    const errorPath = NodePath.join(input.bundleDir, "error.txt");
    if (!NodeFS.existsSync(completePath)) {
      const detail = NodeFS.existsSync(errorPath)
        ? NodeFS.readFileSync(errorPath, "utf8").trim().slice(0, 1000)
        : `Renovate exited ${res.exitCode} without producing an update bundle`;
      throw new Error(detail);
    }
    const receipt = JSON.parse(NodeFS.readFileSync(completePath, "utf8")) as ExportPatchReceipt;
    const patchBytes = NodeFS.readFileSync(NodePath.join(input.bundleDir, "changes.patch"));
    const actualHash = NodeCrypto.createHash("sha256").update(patchBytes).digest("hex");
    if (actualHash !== receipt.patch) {
      throw new Error("exported patch hash differs from receipt");
    }
    return receipt;
  } finally {
    NodeFS.rmSync(work, { recursive: true, force: true });
  }
}

export async function prepareApprovedDepAttempt(
  options: DepsPrepareOptions,
  attemptId: string,
): Promise<DepsPrepareResult> {
  if (!DEP_REPORT_ID_RE.test(attemptId)) {
    return { ok: false, attemptId, error: "Invalid attempt ID" };
  }
  if (inFlightAttempts.has(attemptId)) {
    return { ok: true, skipped: true, attemptId };
  }
  const [rawRepo = "", token = ""] = attemptId.split(":", 2);
  const repo = normalizeDepRepoKey(rawRepo);
  const now = nowSec(options.nowEpochSec);
  const run = options.run ?? nodeProcessRunner;
  const store = new SqliteDepsStore(options.queueRoot);
  let report: DepReportRecord;
  try {
    const state = store.getRepoState(repo);
    if (!state?.attempt || state.attempt.id !== attemptId || state.attempt.status !== "preparing") {
      return { ok: true, skipped: true, attemptId };
    }
    report = state.attempt.report;
  } finally {
    store.close();
  }

  inFlightAttempts.add(attemptId);
  const bundleDir = NodePath.join(
    options.queueRoot,
    "dependencies",
    repo,
    "attempts",
    token,
    "bundle",
  );
  try {
    const primary = resolveRegisteredRepoPrimary(options.queueRoot, repo);
    if (!primary) throw new Error(`repository '${repo}' has no registered primary checkout`);
    const remote = await run({
      command: "git",
      args: ["-C", primary, "remote", "get-url", "origin"],
      cwd: primary,
    });
    const repoSlug = parseGitHubSlug(remote.stdout) ?? repo.replace("_", "/");
    const symRef = await run({
      command: "git",
      args: ["-C", primary, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
      cwd: primary,
    });
    const baseBranch =
      symRef.exitCode === 0 && symRef.stdout.trim().startsWith("origin/")
        ? symRef.stdout.trim().slice("origin/".length)
        : "main";
    const receipt = options.runPrepare
      ? await options.runPrepare({ primary, repoSlug, baseBranch, report, bundleDir })
      : await defaultRenovatePrepare({
          queueRoot: options.queueRoot,
          primary,
          repoSlug,
          baseBranch,
          report,
          bundleDir,
          renovateBin: options.renovateBin,
          run,
        });

    const patchPath = NodePath.join(bundleDir, "changes.patch");
    if (!NodeFS.existsSync(patchPath)) {
      throw new Error("prepared bundle is missing changes.patch");
    }
    const worktreeRoot = await resolveWorktreeRoot(run, primary, receipt.base);
    NodeFS.mkdirSync(worktreeRoot, { recursive: true });
    const branch = `deps-${token}`;
    const worktree = NodePath.join(worktreeRoot, branch);
    const addWt = await run({
      command: "git",
      args: ["-C", primary, "worktree", "add", "-b", branch, worktree, receipt.base],
      cwd: primary,
    });
    if (addWt.exitCode !== 0) {
      throw new Error(addWt.stderr.trim() || `git worktree add failed for ${branch}`);
    }
    const checkPatch = await run({
      command: "git",
      args: ["-C", worktree, "apply", "--check", patchPath],
      cwd: worktree,
    });
    if (checkPatch.exitCode !== 0) {
      throw new Error(checkPatch.stderr.trim() || "prepared patch failed git apply --check");
    }
    const applyPatch = await run({
      command: "git",
      args: ["-C", worktree, "apply", patchPath],
      cwd: worktree,
    });
    if (applyPatch.exitCode !== 0) {
      throw new Error(applyPatch.stderr.trim() || "prepared patch failed git apply");
    }
    const baseFiles = await readRepoDependencyFilesAtRef({
      repoDir: worktree,
      ref: "HEAD",
      run,
    });
    const expected = { ...baseFiles.files, ...receipt.files };
    const commitStore = new SqliteDepsStore(options.queueRoot);
    try {
      const done = commitStore.runInImmediateTransaction(() => {
        const latest = commitStore.getRepoState(repo);
        if (
          !latest?.attempt ||
          latest.attempt.id !== attemptId ||
          latest.attempt.status !== "preparing"
        ) {
          return false;
        }
        commitStore.saveRepoState(
          {
            ...latest,
            attempt: {
              ...latest.attempt,
              status: "ready",
              worktree,
              branch,
              expected,
            },
          },
          nowSec(options.nowEpochSec),
        );
        return true;
      });
      if (!done) {
        return { ok: false, attemptId, error: "attempt was cancelled during preparation" };
      }
    } finally {
      commitStore.close();
    }
    return { ok: true, attemptId, worktree, branch };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const errStore = new SqliteDepsStore(options.queueRoot);
    try {
      errStore.runInImmediateTransaction(() => {
        const latest = errStore.getRepoState(repo);
        if (latest?.attempt?.id === attemptId && latest.attempt.status === "preparing") {
          errStore.saveRepoState(
            {
              ...latest,
              attempt: {
                ...latest.attempt,
                status: "failed",
                error: message,
              },
            },
            now,
          );
        }
      });
    } finally {
      errStore.close();
    }
    return { ok: false, attemptId, error: message };
  } finally {
    inFlightAttempts.delete(attemptId);
  }
}

export async function processPendingDepAttempts(options: DepsPrepareOptions): Promise<{
  readonly prepared: ReadonlyArray<string>;
  readonly failed: ReadonlyArray<string>;
}> {
  const prepared: string[] = [];
  const failed: string[] = [];
  const now = nowSec(options.nowEpochSec);
  const pendingIds: string[] = [];
  const store = new SqliteDepsStore(options.queueRoot);
  try {
    for (const state of store.listRepoStates(now)) {
      if (state.attempt?.status === "preparing" && !inFlightAttempts.has(state.attempt.id)) {
        pendingIds.push(state.attempt.id);
      }
    }
  } finally {
    store.close();
  }
  for (const attemptId of pendingIds) {
    const res = await prepareApprovedDepAttempt(options, attemptId);
    if (res.skipped) continue;
    if (res.ok) prepared.push(attemptId);
    else failed.push(attemptId);
  }
  return { prepared, failed };
}

// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Per-repo deploy state, coalesced post-merge prompts, and prod-ahead-of-test guard.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ShipDeclaration } from "./declaration.ts";
import { git } from "./gitQueries.ts";
import type { ProcessIdentity } from "./processIdentity.ts";
import { lockHolder, type IsAlive } from "./processLocks.ts";
import type { ProcessRunner } from "./types.ts";

export type DeployEnvTarget =
  | "default"
  | "test"
  | "prod"
  | "both"
  | "socials"
  | "default_and_socials";

export interface RepoDeployTargets {
  readonly default: boolean;
  readonly test: boolean;
  readonly prod: boolean;
  readonly postMergeTest: boolean;
  readonly socials?: boolean | undefined;
}

export interface PostMergeSyncSummary {
  readonly ran: boolean;
  readonly exitCode?: number | undefined;
  readonly sha?: string | undefined;
}

export interface RepoDeployPrompt {
  readonly id: string;
  readonly sha: string;
  readonly baseRef: string;
  readonly pr?: number | undefined;
  readonly prs: ReadonlyArray<number>;
  readonly jobIds: ReadonlyArray<string>;
  readonly threadId?: string | undefined;
  readonly threadIds: ReadonlyArray<string>;
  readonly title?: string | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly targets: RepoDeployTargets;
  readonly postMergeSync?: PostMergeSyncSummary | undefined;
}

export interface RepoDeployRun {
  readonly runId: string;
  readonly env: DeployEnvTarget;
  readonly sha: string;
  readonly status: "running" | "done" | "failed";
  readonly startedAt: string;
  readonly endedAt?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly error?: string | undefined;
  readonly logPath: string;
  readonly holder?: ProcessIdentity | undefined;
  readonly threadId?: string | undefined;
  readonly actor?: string | undefined;
}

export interface RepoDeployState {
  readonly version: 1;
  readonly repo: string;
  readonly primary: string;
  readonly testSha?: string | undefined;
  readonly testDeployedAt?: string | undefined;
  readonly prodSha?: string | undefined;
  readonly prodDeployedAt?: string | undefined;
  readonly defaultSha?: string | undefined;
  readonly defaultDeployedAt?: string | undefined;
  readonly socialsSha?: string | undefined;
  readonly socialsDeployedAt?: string | undefined;
  readonly lastRecordedJobId?: string | undefined;
  readonly lastDismissedSha?: string | undefined;
  readonly lastDismissedAt?: string | undefined;
  readonly prompt?: RepoDeployPrompt | null | undefined;
  readonly activeRun?: RepoDeployRun | null | undefined;
  readonly lastRun?: RepoDeployRun | null | undefined;
}

export interface ProdGuardVerdict {
  readonly allowed: boolean;
  readonly reason?: string | undefined;
}

const REPO_SLUG_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?$/;
export const DEPLOY_SHA_RE = /^[0-9a-f]{40}$/i;

export function isValidDeployRepoSlug(repoSlug: string): boolean {
  const trimmed = repoSlug.trim();
  if (!REPO_SLUG_RE.test(trimmed)) return false;
  return !trimmed.split("/").some((part) => part === "." || part === "..");
}

export function normalizeDeployRepoKey(decl: Pick<ShipDeclaration, "ghRepo" | "repo">): string {
  return (decl.ghRepo || decl.repo).trim();
}

export function declaredDeployTargets(decl: ShipDeclaration): RepoDeployTargets {
  const test = Boolean(decl.deployTest.trim());
  const prod = Boolean(decl.deployProd.trim());
  const defaultTarget = !test && !prod && Boolean(decl.deploy.trim());
  const postMergeTest = !test && Boolean(decl.postMerge.trim()) && prod;
  const socials = Boolean(decl.deploySocials.trim());
  return {
    default: defaultTarget,
    test,
    prod,
    postMergeTest,
    ...(socials ? { socials: true } : {}),
  };
}

export function declaredDeployCommands(decl: ShipDeclaration):
  | {
      readonly default?: string | undefined;
      readonly test?: string | undefined;
      readonly prod?: string | undefined;
      readonly socials?: string | undefined;
    }
  | undefined {
  const targets = declaredDeployTargets(decl);
  const cmdDefault = targets.default ? decl.deploy.trim() : "";
  const cmdTest = decl.deployTest.trim() || (targets.postMergeTest ? decl.postMerge.trim() : "");
  const cmdProd = decl.deployProd.trim();
  const cmdSocials = decl.deploySocials.trim();
  if (!cmdDefault && !cmdTest && !cmdProd && !cmdSocials) return undefined;
  return {
    ...(cmdDefault ? { default: cmdDefault } : {}),
    ...(cmdTest ? { test: cmdTest } : {}),
    ...(cmdProd ? { prod: cmdProd } : {}),
    ...(cmdSocials ? { socials: cmdSocials } : {}),
  };
}

export function hasAnyDeployTarget(targets: RepoDeployTargets): boolean {
  return targets.default || targets.test || targets.prod || targets.socials === true;
}

export function hasTestEnvironment(targets: RepoDeployTargets): boolean {
  return targets.test || targets.postMergeTest;
}

export function repoDeployStateDir(root: string, repoSlug: string): string {
  const clean = repoSlug.trim();
  if (!isValidDeployRepoSlug(clean)) {
    throw new Error(`invalid deploy repo slug: ${JSON.stringify(repoSlug)}`);
  }
  return NodePath.join(root, "repos", ...clean.split("/"));
}

export function repoDeployStatePath(root: string, repoSlug: string): string {
  return NodePath.join(repoDeployStateDir(root, repoSlug), "deploy-state.json");
}

export function repoDeployLockPath(root: string, repoSlug: string): string {
  return NodePath.join(repoDeployStateDir(root, repoSlug), "deploy.lock");
}

export function repoDeployWorktreePath(root: string, repoSlug: string): string {
  return NodePath.join(repoDeployStateDir(root, repoSlug), "deploy-tree");
}

export function repoDeployLogsDir(root: string, repoSlug: string): string {
  return NodePath.join(repoDeployStateDir(root, repoSlug), "deploy-logs");
}

export function repoDeployApprovalsDir(root: string, repoSlug: string): string {
  return NodePath.join(repoDeployStateDir(root, repoSlug), "deploy-approvals");
}

/** Removes a server-minted deploy approval file only when it lives inside the repo's managed approvals dir. */
export function cleanupManagedDeployApprovalFile(
  root: string,
  repoSlug: string | undefined,
  approvalFile: string | undefined,
): void {
  const file = approvalFile?.trim();
  const slug = repoSlug?.trim();
  if (!file || !slug || !isValidDeployRepoSlug(slug)) return;
  const dir = NodePath.resolve(repoDeployApprovalsDir(root, slug));
  const resolved = NodePath.resolve(file);
  if (!resolved.startsWith(`${dir}${NodePath.sep}`)) return;
  try {
    if (NodeFS.lstatSync(resolved).isFile()) NodeFS.unlinkSync(resolved);
  } catch {
    // already removed or missing
  }
}

const DEFAULT_APPROVAL_SWEEP_AGE_MS = 2 * 60 * 60 * 1000;

/** Sweeps stale approval envelopes left behind if a previous deploy process died abruptly. */
export function sweepExpiredDeployApprovalFiles(
  root: string,
  repoSlug: string | undefined,
  maxAgeMs = DEFAULT_APPROVAL_SWEEP_AGE_MS,
  nowMs = Date.now(),
): void {
  const slug = repoSlug?.trim();
  if (!slug || !isValidDeployRepoSlug(slug)) return;
  const dir = repoDeployApprovalsDir(root, slug);
  let entries: string[];
  try {
    entries = NodeFS.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const filePath = NodePath.join(dir, name);
    try {
      const st = NodeFS.lstatSync(filePath);
      if (st.isFile() && nowMs - st.mtimeMs > maxAgeMs) {
        NodeFS.unlinkSync(filePath);
      }
    } catch {
      // ignore concurrent removals
    }
  }
}

export function failPrestartedDeployRun(input: {
  readonly root: string;
  readonly repoKey?: string | undefined;
  readonly runId?: string | undefined;
  readonly logFile?: string | undefined;
  readonly exitCode: number;
  readonly error: string;
  readonly now: string;
}): void {
  if (input.logFile) {
    NodeFS.mkdirSync(NodePath.dirname(input.logFile), { recursive: true });
    NodeFS.appendFileSync(input.logFile, `ship-queue: ${input.error}\n`, "utf8");
  }
  const runId = input.runId?.trim();
  const repoKey = input.repoKey?.trim();
  if (!runId || !repoKey) return;
  const existing = readRepoDeployState(input.root, repoKey);
  if (!existing?.activeRun || existing.activeRun.runId !== runId) return;
  writeRepoDeployState(input.root, repoKey, {
    ...existing,
    activeRun: null,
    lastRun: {
      ...existing.activeRun,
      status: "failed",
      endedAt: input.now,
      exitCode: input.exitCode,
      error: input.error,
    },
  });
}

export function readRepoDeployState(root: string, repoSlug: string): RepoDeployState | null {
  if (!isValidDeployRepoSlug(repoSlug)) return null;
  const filePath = repoDeployStatePath(root, repoSlug);
  try {
    const raw = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    if (rec.version !== 1 || typeof rec.repo !== "string" || typeof rec.primary !== "string") {
      return null;
    }
    return raw as RepoDeployState;
  } catch {
    return null;
  }
}

export function writeRepoDeployState(root: string, repoSlug: string, state: RepoDeployState): void {
  const filePath = repoDeployStatePath(root, repoSlug);
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, filePath);
}

/** Lists every persisted `deploy-state.json` under `<root>/repos/<name>` or `<root>/repos/<owner>/<name>`. */
export function listRepoDeployStates(root: string): ReadonlyArray<RepoDeployState> {
  const reposRoot = NodePath.join(root, "repos");
  let firstLevel: NodeFS.Dirent[];
  try {
    firstLevel = NodeFS.readdirSync(reposRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: RepoDeployState[] = [];
  const tryLoad = (slug: string) => {
    const state = readRepoDeployState(root, slug);
    if (state) out.push(state);
  };
  for (const entry of firstLevel) {
    if (!entry.isDirectory()) continue;
    const directFile = NodePath.join(reposRoot, entry.name, "deploy-state.json");
    if (NodeFS.existsSync(directFile)) {
      tryLoad(entry.name);
      continue;
    }
    let secondLevel: NodeFS.Dirent[];
    try {
      secondLevel = NodeFS.readdirSync(NodePath.join(reposRoot, entry.name), {
        withFileTypes: true,
      });
    } catch {
      continue;
    }
    for (const child of secondLevel) {
      if (!child.isDirectory()) continue;
      if (
        NodeFS.existsSync(NodePath.join(reposRoot, entry.name, child.name, "deploy-state.json"))
      ) {
        tryLoad(`${entry.name}/${child.name}`);
      }
    }
  }
  return out.toSorted((a, b) => a.repo.localeCompare(b.repo));
}

/**
 * Enforces the prod-ahead-of-test rule:
 * When a repo has a Test environment (`ship_deploy_test` or `ship_post_merge`), solo Prod deploy
 * is allowed only when `targetSha` is already contained in `testSha` (Test at or ahead of target).
 */
export async function evaluateProdGuard(input: {
  readonly primary: string;
  readonly targetSha: string;
  readonly targets: RepoDeployTargets;
  readonly testSha?: string | undefined;
  readonly run: ProcessRunner;
}): Promise<ProdGuardVerdict> {
  if (!input.targets.prod || !hasTestEnvironment(input.targets)) {
    return { allowed: true };
  }
  const testSha = input.testSha?.trim() ?? "";
  if (!testSha) {
    return {
      allowed: false,
      reason: "Nothing has been deployed to Test yet. Deploy Test (or Both) before deploying Prod.",
    };
  }
  const targetSha = input.targetSha.trim();
  if (testSha === targetSha) return { allowed: true };
  const ancestor = await git(input.run, input.primary, [
    "merge-base",
    "--is-ancestor",
    targetSha,
    testSha,
  ]);
  if (ancestor.exitCode === 0) return { allowed: true };
  return {
    allowed: false,
    reason: `Commit ${targetSha.slice(0, 7)} has not been deployed to Test yet (Test is at ${testSha.slice(0, 7)}). Deploy Test (or Both) first.`,
  };
}

function appendUnique<T>(items: ReadonlyArray<T>, value: T | undefined): ReadonlyArray<T> {
  if (value === undefined) return items;
  return items.includes(value) ? items : [...items, value];
}

export function recordPostMergeDeployState(input: {
  readonly root: string;
  readonly repo: string;
  readonly primary: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly decl: ShipDeclaration;
  readonly jobId: string;
  readonly pr?: number | undefined;
  readonly threadId?: string | undefined;
  readonly title?: string | undefined;
  readonly postMergeRan: boolean;
  readonly postMergeExit?: number | undefined;
  readonly now: string;
}): RepoDeployState | null {
  const repoKey = normalizeDeployRepoKey(input.decl) || input.repo.trim();
  if (!isValidDeployRepoSlug(repoKey)) return null;
  const targets = declaredDeployTargets(input.decl);
  const existing = readRepoDeployState(input.root, repoKey);
  if (existing?.lastRecordedJobId === input.jobId) return existing;

  const autoTestSucceeded =
    input.postMergeRan && input.postMergeExit === 0 && targets.postMergeTest;
  if (!autoTestSucceeded && !hasAnyDeployTarget(targets)) return existing;

  const prevPrompt = existing?.prompt ?? null;
  let nextPrompt: RepoDeployPrompt | null = prevPrompt;
  if (hasAnyDeployTarget(targets)) {
    const cleanThreadId = input.threadId?.trim() || undefined;
    const postMergeSync: PostMergeSyncSummary | undefined = input.postMergeRan
      ? { ran: true, exitCode: input.postMergeExit, sha: input.baseSha }
      : undefined;
    nextPrompt = {
      id: prevPrompt?.id ?? `${input.baseSha.slice(0, 12)}-${Date.parse(input.now) || Date.now()}`,
      sha: input.baseSha,
      baseRef: input.baseRef,
      pr: input.pr ?? prevPrompt?.pr,
      prs: appendUnique(prevPrompt?.prs ?? [], input.pr),
      jobIds: appendUnique(prevPrompt?.jobIds ?? [], input.jobId),
      threadId: cleanThreadId ?? prevPrompt?.threadId,
      threadIds: appendUnique(prevPrompt?.threadIds ?? [], cleanThreadId),
      title: input.title ?? prevPrompt?.title,
      createdAt: prevPrompt?.createdAt ?? input.now,
      updatedAt: input.now,
      targets,
      ...(postMergeSync ? { postMergeSync } : {}),
    };
  }

  const next: RepoDeployState = {
    version: 1,
    repo: repoKey,
    primary: input.primary,
    ...(existing?.testSha ? { testSha: existing.testSha } : {}),
    ...(existing?.testDeployedAt ? { testDeployedAt: existing.testDeployedAt } : {}),
    ...(autoTestSucceeded ? { testSha: input.baseSha, testDeployedAt: input.now } : {}),
    ...(existing?.prodSha ? { prodSha: existing.prodSha } : {}),
    ...(existing?.prodDeployedAt ? { prodDeployedAt: existing.prodDeployedAt } : {}),
    ...(existing?.defaultSha ? { defaultSha: existing.defaultSha } : {}),
    ...(existing?.defaultDeployedAt ? { defaultDeployedAt: existing.defaultDeployedAt } : {}),
    ...(existing?.socialsSha ? { socialsSha: existing.socialsSha } : {}),
    ...(existing?.socialsDeployedAt ? { socialsDeployedAt: existing.socialsDeployedAt } : {}),
    lastRecordedJobId: input.jobId,
    ...(existing?.lastDismissedSha ? { lastDismissedSha: existing.lastDismissedSha } : {}),
    ...(existing?.lastDismissedAt ? { lastDismissedAt: existing.lastDismissedAt } : {}),
    prompt: nextPrompt,
    ...(existing?.activeRun ? { activeRun: existing.activeRun } : {}),
    ...(existing?.lastRun ? { lastRun: existing.lastRun } : {}),
  };
  writeRepoDeployState(input.root, repoKey, next);
  return next;
}

export function dismissRepoDeployPrompt(input: {
  readonly root: string;
  readonly repo: string;
  readonly promptId?: string | undefined;
  readonly now: string;
}): { readonly ok: boolean; readonly dismissed: boolean; readonly error?: string | undefined } {
  const state = readRepoDeployState(input.root, input.repo);
  if (!state) return { ok: false, dismissed: false, error: `no deploy state for ${input.repo}` };
  if (!state.prompt) return { ok: true, dismissed: false };
  if (input.promptId && state.prompt.id !== input.promptId) {
    return {
      ok: false,
      dismissed: false,
      error: `deploy prompt changed (${state.prompt.id}); refresh before dismissing`,
    };
  }
  const next: RepoDeployState = {
    ...state,
    prompt: null,
    lastDismissedSha: state.prompt.sha,
    lastDismissedAt: input.now,
  };
  writeRepoDeployState(input.root, state.repo, next);
  return { ok: true, dismissed: true };
}

export function reconcileActiveDeployRun(
  root: string,
  state: RepoDeployState,
  isAlive: IsAlive,
  now: string,
): RepoDeployState {
  const active = state.activeRun;
  if (!active || active.status !== "running") return state;
  if (active.holder && isAlive(active.holder)) return state;
  const lockOwner = lockHolder(repoDeployLockPath(root, state.repo));
  if (lockOwner && isAlive(lockOwner)) return state;

  // Re-read fresh state before marking failed: the child may have finalized and exited between read and check.
  const fresh = readRepoDeployState(root, state.repo);
  if (!fresh) return state;
  if (
    !fresh.activeRun ||
    fresh.activeRun.runId !== active.runId ||
    fresh.activeRun.status !== "running"
  ) {
    return fresh;
  }
  if (fresh.activeRun.holder && isAlive(fresh.activeRun.holder)) return fresh;

  const failed: RepoDeployRun = {
    ...fresh.activeRun,
    status: "failed",
    endedAt: now,
    exitCode: fresh.activeRun.exitCode ?? 1,
    error: fresh.activeRun.error ?? "deploy process exited before recording a result",
  };
  const next: RepoDeployState = {
    ...fresh,
    activeRun: null,
    lastRun: failed,
  };
  writeRepoDeployState(root, fresh.repo, next);
  return next;
}

// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Broker-side 30m revocable task & deploy capability grants (socket-verified via SO_PEERCRED, zero env bearer tokens).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import { sanitizeText } from "@t3tools/guard-protocol/protocol";
import {
  DEPLOY_TASK_CAPABILITIES,
  MIN_REUSE_REMAINING_TTL_MS,
  resolveGitRepoRoot,
  resolveSafeDirectoryScope,
  TASK_GRANT_DEFAULT_TTL_MS,
  TASK_GRANT_MAX_TTL_MS,
  TASK_GRANT_MIN_TTL_MS,
  taskGrantCoversSpec,
  taskGrantMatchesQuery,
  type ActiveTaskGrant,
  type GuardTaskSpec,
} from "@t3tools/guard-protocol/task-grant";

import {
  defaultIsLinuxPidAlive,
  defaultIsLinuxPidDescendant,
  readLinuxProcStat,
  type PidDescendantChecker,
  type PidLivenessChecker,
} from "./GuardProcTree.ts";
import { canonicalCwd, isPathWithin } from "./GuardSocketPath.ts";

export type { PidDescendantChecker, PidLivenessChecker } from "./GuardProcTree.ts";

export const TASK_GRANT_PREFIX = "t3t_";
export const DEPLOY_PENDING_GRANT_TTL_MS = 10 * 60 * 1000;
export const DEPLOY_ANCHORED_GRANT_MAX_TTL_MS = 4 * 60 * 60 * 1000;

const MAX_ACTIVE_TASK_GRANTS = 128;

export interface StoredTaskGrant {
  readonly grantId: string;
  readonly threadId: string;
  readonly repo: string;
  readonly cwd: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<string>;
  readonly env?: string | undefined;
  readonly summary: string;
  readonly reason: string;
  readonly approvedVia: string;
  readonly createdAt: string;
  expiresAt: string;
  expiresAtMs: number;
  readonly isDeployGrant: boolean;
  readonly worktreeScoped?: boolean | undefined;
  readonly nonGitScoped?: boolean | undefined;
  ownerWorkerPid?: number | undefined;
  ownerWorkerStartTicks?: string | undefined;
  anchorPid?: number | undefined;
  anchorStartTicks?: string | undefined;
  useCount: number;
  lastUsedAt: string | null;
}

function toPublicTaskGrant(g: StoredTaskGrant): ActiveTaskGrant {
  return {
    kind: "task_grant",
    grantId: g.grantId,
    threadId: g.threadId,
    repo: g.repo,
    capabilities: g.capabilities,
    targets: g.targets,
    ...(g.env ? { env: g.env } : {}),
    summary: g.summary,
    reason: g.reason,
    approvedVia: g.approvedVia,
    createdAt: g.createdAt,
    expiresAt: g.expiresAt,
    useCount: g.useCount,
    lastUsedAt: g.lastUsedAt,
  };
}

export class GuardTaskGrants {
  private readonly grants = new Map<string, StoredTaskGrant>();
  private readonly isPidDescendant: PidDescendantChecker;
  private readonly isPidAlive: PidLivenessChecker;
  private readonly usesCustomPidChecker: boolean;
  private readonly usesCustomLivenessChecker: boolean;

  constructor(options?: {
    readonly isPidDescendant?: PidDescendantChecker | undefined;
    readonly isPidAlive?: PidLivenessChecker | undefined;
  }) {
    this.isPidDescendant = options?.isPidDescendant ?? defaultIsLinuxPidDescendant;
    this.usesCustomPidChecker = options?.isPidDescendant !== undefined;
    this.usesCustomLivenessChecker = options?.isPidAlive !== undefined;
    this.isPidAlive =
      options?.isPidAlive ?? (this.usesCustomPidChecker ? () => true : defaultIsLinuxPidAlive);
  }

  get size(): number {
    return this.grants.size;
  }

  clear(): void {
    this.grants.clear();
  }

  restore(grants: ReadonlyArray<StoredTaskGrant>, nowMs = Date.now()): void {
    for (const grant of grants) {
      if (grant.isDeployGrant || grant.expiresAtMs <= nowMs) continue;
      if (!grant.grantId.startsWith(TASK_GRANT_PREFIX)) continue;
      if (this.grants.size >= MAX_ACTIVE_TASK_GRANTS) break;
      this.grants.set(grant.grantId, { ...grant });
    }
  }

  listPersistable(nowMs = Date.now()): ReadonlyArray<StoredTaskGrant> {
    return Array.from(this.grants.values()).filter(
      (grant) => !grant.isDeployGrant && grant.expiresAtMs > nowMs,
    );
  }

  private isWorkerAlive(grant: StoredTaskGrant): boolean {
    if (!grant.ownerWorkerPid) return true;
    if (this.usesCustomLivenessChecker) {
      return this.isPidAlive(grant.ownerWorkerPid, grant.ownerWorkerStartTicks);
    }
    if (this.usesCustomPidChecker) return true;
    return this.isPidAlive(grant.ownerWorkerPid, grant.ownerWorkerStartTicks);
  }

  private isAnchorAlive(grant: StoredTaskGrant): boolean {
    if (!grant.anchorPid) return false;
    if (this.usesCustomLivenessChecker) {
      return this.isPidAlive(grant.anchorPid, grant.anchorStartTicks);
    }
    if (this.usesCustomPidChecker) return true;
    return this.isPidAlive(grant.anchorPid, grant.anchorStartTicks);
  }

  pruneExpired(nowMs = Date.now()): void {
    for (const [id, grant] of this.grants) {
      if (grant.expiresAtMs <= nowMs) {
        this.grants.delete(id);
        continue;
      }
      if (grant.isDeployGrant) {
        if (grant.ownerWorkerPid && !this.isWorkerAlive(grant)) {
          this.grants.delete(id);
          continue;
        }
        if (!grant.ownerWorkerPid && grant.anchorPid && !this.isAnchorAlive(grant)) {
          this.grants.delete(id);
        }
      }
    }
  }

  put(input: {
    readonly grantId?: string | undefined;
    readonly threadId: string;
    readonly cwd?: string | undefined;
    readonly task: GuardTaskSpec;
    readonly reason: string;
    readonly approvedVia: string;
    readonly nowIso?: string | undefined;
    readonly isDeployGrant?: boolean | undefined;
    readonly worktreeScoped?: boolean | undefined;
    readonly scopeDir?: string | undefined;
    readonly ownerWorkerPid?: number | undefined;
    readonly ownerWorkerStartTicks?: string | undefined;
    readonly anchorPid?: number | undefined;
    readonly anchorStartTicks?: string | undefined;
  }): StoredTaskGrant | null {
    const nowMs = input.nowIso ? Date.parse(input.nowIso) || Date.now() : Date.now();
    this.pruneExpired(nowMs);
    if (this.grants.size >= MAX_ACTIVE_TASK_GRANTS) return null;
    const isDeployGrant = input.isDeployGrant === true;
    const maxTtlMs = isDeployGrant ? DEPLOY_ANCHORED_GRANT_MAX_TTL_MS : TASK_GRANT_MAX_TTL_MS;
    const ttlMs = Math.max(
      TASK_GRANT_MIN_TTL_MS,
      Math.min(maxTtlMs, input.task.ttlMs || TASK_GRANT_DEFAULT_TTL_MS),
    );
    const grantId =
      input.grantId && input.grantId.startsWith(TASK_GRANT_PREFIX)
        ? input.grantId
        : `${TASK_GRANT_PREFIX}${NodeCrypto.randomBytes(12).toString("hex")}`;
    const createdAt = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + ttlMs;
    const verifiedRepoRoot = input.cwd ? resolveGitRepoRoot(input.cwd) : "";
    const verifiedScopeDir =
      verifiedRepoRoot ||
      (input.worktreeScoped && input.scopeDir ? resolveSafeDirectoryScope(input.scopeDir) : "");
    const nonGitScoped = !verifiedRepoRoot && Boolean(verifiedScopeDir);
    const stored: StoredTaskGrant = {
      grantId,
      threadId: isDeployGrant ? "" : sanitizeText(input.threadId, 128),
      repo: normalizeRepoSlug(input.task.repo),
      cwd: verifiedScopeDir,
      capabilities: [...input.task.capabilities],
      targets: [...input.task.targets],
      ...(input.task.env ? { env: input.task.env } : {}),
      summary: sanitizeText(input.task.summary, 180),
      reason: sanitizeText(input.reason, 400) || "approved in T3 Code",
      approvedVia: sanitizeText(input.approvedVia, 120) || "t3-input-request",
      createdAt,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      isDeployGrant,
      ...(input.worktreeScoped ? { worktreeScoped: true } : {}),
      ...(nonGitScoped ? { nonGitScoped: true } : {}),
      ...(input.ownerWorkerPid && input.ownerWorkerPid > 1
        ? {
            ownerWorkerPid: input.ownerWorkerPid,
            ...(input.ownerWorkerStartTicks
              ? { ownerWorkerStartTicks: input.ownerWorkerStartTicks }
              : {}),
          }
        : {}),
      ...(input.anchorPid && input.anchorPid > 1 ? { anchorPid: input.anchorPid } : {}),
      ...(input.anchorStartTicks ? { anchorStartTicks: input.anchorStartTicks } : {}),
      useCount: 0,
      lastUsedAt: null,
    };
    this.grants.set(grantId, stored);
    return stored;
  }

  registerDeployGrant(input: {
    readonly repo: string;
    readonly env: string;
    readonly targets?: ReadonlyArray<string> | undefined;
    readonly approvedVia: string;
    readonly reason: string;
    readonly ownerWorkerPid?: number | undefined;
    readonly ownerWorkerStartTicks?: string | undefined;
    readonly anchorPid?: number | undefined;
    readonly anchorStartTicks?: string | undefined;
    readonly nowIso?: string | undefined;
  }): StoredTaskGrant | null {
    const repo = normalizeRepoSlug(input.repo);
    if (!repo) return null;
    const hasAnchorPid =
      typeof input.anchorPid === "number" &&
      Number.isInteger(input.anchorPid) &&
      input.anchorPid > 1;
    const hasOwnerWorker =
      typeof input.ownerWorkerPid === "number" &&
      Number.isInteger(input.ownerWorkerPid) &&
      input.ownerWorkerPid > 1;
    if (!hasAnchorPid && !hasOwnerWorker) return null;
    const onLinuxProc = NodeFS.existsSync("/proc/self/stat");
    let ownerWorkerStartTicks: string | undefined;
    if (hasOwnerWorker) {
      ownerWorkerStartTicks =
        input.ownerWorkerStartTicks ||
        (onLinuxProc ? readLinuxProcStat(input.ownerWorkerPid!)?.startTicks : undefined) ||
        undefined;
      if (onLinuxProc && !this.usesCustomPidChecker && !ownerWorkerStartTicks) {
        return null;
      }
    }
    let anchorStartTicks: string | undefined;
    if (hasAnchorPid) {
      anchorStartTicks =
        input.anchorStartTicks ||
        (onLinuxProc ? readLinuxProcStat(input.anchorPid!)?.startTicks : undefined) ||
        undefined;
      if (onLinuxProc && !this.usesCustomPidChecker && !anchorStartTicks) {
        return null;
      }
    }
    const env = sanitizeText(input.env, 32).toLowerCase() || "default";
    const targets = input.targets ? [...input.targets] : [];
    const ttlMs = hasAnchorPid ? DEPLOY_ANCHORED_GRANT_MAX_TTL_MS : DEPLOY_PENDING_GRANT_TTL_MS;
    return this.put({
      threadId: "",
      task: {
        repo,
        capabilities: DEPLOY_TASK_CAPABILITIES,
        targets,
        env,
        summary: `${repo} [${env}] deploy grant`,
        ttlMs,
      },
      reason: input.reason,
      approvedVia: input.approvedVia,
      nowIso: input.nowIso,
      isDeployGrant: true,
      ...(hasOwnerWorker ? { ownerWorkerPid: input.ownerWorkerPid, ownerWorkerStartTicks } : {}),
      ...(hasAnchorPid ? { anchorPid: input.anchorPid, anchorStartTicks } : {}),
    });
  }

  /**
   * Activates a worker-owned pending deploy grant for the freshly spawned deploy script child PID
   * after verifying that `childPid` is a direct child of `workerPid` owned by the same UID.
   */
  anchorDeployChild(input: {
    readonly workerPid: number;
    readonly childPid: number;
    readonly repo?: string | undefined;
    readonly nowMs?: number | undefined;
  }): number {
    if (!Number.isInteger(input.workerPid) || input.workerPid <= 1) return 0;
    if (
      !Number.isInteger(input.childPid) ||
      input.childPid <= 1 ||
      input.childPid === input.workerPid ||
      input.childPid === process.pid
    ) {
      return 0;
    }
    const nowMs = input.nowMs ?? Date.now();
    this.pruneExpired(nowMs);
    const targetRepo = input.repo ? normalizeRepoSlug(input.repo) : "";
    const onLinuxProc = NodeFS.existsSync("/proc/self/stat");
    let childStartTicks: string | undefined;
    if (onLinuxProc && !this.usesCustomPidChecker) {
      const stat = readLinuxProcStat(input.childPid);
      if (!stat || stat.ppid !== input.workerPid || !stat.startTicks) return 0;
      childStartTicks = stat.startTicks;
    } else if (this.usesCustomPidChecker) {
      if (!this.isPidDescendant(input.childPid, input.workerPid)) return 0;
    } else {
      return 0;
    }
    let activated = 0;
    for (const grant of this.grants.values()) {
      if (!grant.isDeployGrant || grant.ownerWorkerPid !== input.workerPid) continue;
      if (targetRepo && grant.repo !== targetRepo) continue;
      if (!this.isWorkerAlive(grant)) continue;
      grant.anchorPid = input.childPid;
      grant.anchorStartTicks = childStartTicks;
      const createdMs = Date.parse(grant.createdAt);
      const ceilingMs = Number.isFinite(createdMs)
        ? createdMs + DEPLOY_ANCHORED_GRANT_MAX_TTL_MS
        : nowMs + DEPLOY_ANCHORED_GRANT_MAX_TTL_MS;
      const anchoredExpiresMs = Math.min(ceilingMs, nowMs + DEPLOY_ANCHORED_GRANT_MAX_TTL_MS);
      grant.expiresAtMs = anchoredExpiresMs;
      grant.expiresAt = new Date(anchoredExpiresMs).toISOString();
      activated += 1;
    }
    return activated;
  }

  private matchesDeployDescendant(grant: StoredTaskGrant, peerPid: number | undefined): boolean {
    if (!grant.isDeployGrant || !peerPid || peerPid <= 1 || !grant.anchorPid) return false;
    if (!this.isAnchorAlive(grant) || !this.isWorkerAlive(grant)) return false;
    return this.isPidDescendant(peerPid, grant.anchorPid, grant.anchorStartTicks);
  }

  lookup(query: {
    readonly guard: string;
    readonly repo?: string | undefined;
    readonly target?: string | undefined;
    readonly cwd?: string | undefined;
    readonly threadId: string;
    readonly peerPid?: number | undefined;
    readonly nowMs?: number | undefined;
  }): StoredTaskGrant | null {
    const nowMs = query.nowMs ?? Date.now();
    this.pruneExpired(nowMs);
    const queryCwd = query.cwd ? canonicalCwd(query.cwd) : "";
    const queryInGitRepo = queryCwd ? Boolean(resolveGitRepoRoot(queryCwd)) : false;
    const guardNorm = query.guard.trim().toLowerCase();
    let matched: StoredTaskGrant | null = null;
    for (const grant of this.grants.values()) {
      const viaThread =
        !grant.isDeployGrant && Boolean(query.threadId && grant.threadId === query.threadId);
      const viaDeploy = !viaThread && this.matchesDeployDescendant(grant, query.peerPid);
      if (!viaThread && !viaDeploy) continue;
      if (grant.nonGitScoped && queryInGitRepo) continue;
      if (grant.worktreeScoped && (!grant.cwd || !queryCwd || !isPathWithin(queryCwd, grant.cwd))) {
        continue;
      }
      const inferredRepo =
        query.repo ||
        (viaDeploy ? grant.repo : "") ||
        (grant.cwd &&
        queryCwd &&
        isPathWithin(queryCwd, grant.cwd) &&
        (grant.nonGitScoped ? !queryInGitRepo : NodeFS.existsSync(NodePath.join(grant.cwd, ".git")))
          ? grant.repo
          : "");
      // For deploy grants, fleet-derived `targets` scope Fly app mutations (`fly-deploy`) strictly
      // by environment without breaking repo-level `gh`, `release-guard`, or `cloud-cli` calls.
      const effectiveGrant =
        viaDeploy && grant.targets.length > 0 && guardNorm !== "fly-deploy"
          ? { ...grant, targets: [] as ReadonlyArray<string> }
          : grant;
      if (
        taskGrantMatchesQuery(effectiveGrant, {
          guard: query.guard,
          repo: inferredRepo || undefined,
          target: query.target,
        })
      ) {
        matched = grant;
      }
    }
    return matched;
  }

  findCoveringGrant(query: {
    readonly threadId: string;
    readonly task: GuardTaskSpec;
    readonly cwd?: string | undefined;
    readonly nowMs?: number | undefined;
  }): StoredTaskGrant | null {
    if (!query.threadId) return null;
    const nowMs = query.nowMs ?? Date.now();
    this.pruneExpired(nowMs);
    const queryCwd = query.cwd ? canonicalCwd(query.cwd) : "";
    const queryInGitRepo = queryCwd ? Boolean(resolveGitRepoRoot(queryCwd)) : false;
    const minRemainingMs = Math.min(query.task.ttlMs, MIN_REUSE_REMAINING_TTL_MS);
    let best: StoredTaskGrant | null = null;
    for (const grant of this.grants.values()) {
      if (grant.isDeployGrant || grant.threadId !== query.threadId) continue;
      if (grant.expiresAtMs - nowMs < minRemainingMs) continue;
      if (grant.nonGitScoped && queryInGitRepo) continue;
      if (grant.worktreeScoped && (!grant.cwd || !queryCwd || !isPathWithin(queryCwd, grant.cwd))) {
        continue;
      }
      if (grant.cwd && (!queryCwd || !isPathWithin(queryCwd, grant.cwd))) {
        continue;
      }
      if (!taskGrantCoversSpec(grant, query.task)) continue;
      if (!best || grant.expiresAtMs > best.expiresAtMs) {
        best = grant;
      }
    }
    return best;
  }

  recordUse(grantId: string, nowIso = new Date().toISOString()): StoredTaskGrant | null {
    const grant = this.grants.get(grantId);
    if (!grant) return null;
    grant.useCount += 1;
    grant.lastUsedAt = nowIso;
    return grant;
  }

  listActive(nowMs = Date.now()): ReadonlyArray<ActiveTaskGrant> {
    this.pruneExpired(nowMs);
    return Array.from(this.grants.values(), toPublicTaskGrant);
  }

  revoke(grantId: string): boolean {
    return this.grants.delete(grantId);
  }

  revokeDeployForAnchor(callerPid: number, repo?: string): number {
    if (!Number.isInteger(callerPid) || callerPid <= 1) return 0;
    const targetRepo = repo ? normalizeRepoSlug(repo) : "";
    let removed = 0;
    for (const [id, grant] of this.grants) {
      if (!grant.isDeployGrant) continue;
      if (grant.anchorPid !== callerPid && grant.ownerWorkerPid !== callerPid) continue;
      if (targetRepo && grant.repo !== targetRepo) continue;
      this.grants.delete(id);
      removed += 1;
    }
    return removed;
  }

  /** Revokes non-deploy thread task grants tied to a merged worktree (and its subdirectories). */
  revokeByWorktree(repo: string, worktree: string): number {
    const targetRepo = normalizeRepoSlug(repo);
    const rootPath = worktree ? canonicalCwd(worktree) : "";
    if (!targetRepo || !rootPath) return 0;
    let removed = 0;
    for (const [id, grant] of this.grants) {
      if (grant.isDeployGrant || !grant.cwd) continue;
      const repoMatches =
        grant.repo === targetRepo ||
        grant.repo.endsWith(`/${targetRepo}`) ||
        targetRepo.endsWith(`/${grant.repo}`);
      if (!repoMatches && !grant.worktreeScoped) continue;
      if (isPathWithin(grant.cwd, rootPath)) {
        this.grants.delete(id);
        removed += 1;
      }
    }
    return removed;
  }
}

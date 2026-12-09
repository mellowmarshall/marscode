// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Broker-side 30m revocable task & deploy capability grants (socket-verified via SO_PEERCRED, zero env bearer tokens).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import { sanitizeText } from "@t3tools/guard-protocol/protocol";
import {
  TASK_GRANT_DEFAULT_TTL_MS,
  TASK_GRANT_MAX_TTL_MS,
  TASK_GRANT_MIN_TTL_MS,
  taskGrantMatchesQuery,
  type ActiveTaskGrant,
  type GuardTaskSpec,
} from "@t3tools/guard-protocol/task-grant";

import { canonicalCwd, isPathWithin } from "./GuardSocketPath.ts";

export const TASK_GRANT_PREFIX = "t3t_";
const DEPLOY_TASK_CAPABILITIES: ReadonlyArray<string> = [
  "cloud-cli",
  "fly-deploy",
  "gh",
  "release-guard",
];

const MAX_ACTIVE_TASK_GRANTS = 128;
const MAX_ANCESTOR_HOPS = 64;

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
  readonly expiresAt: string;
  readonly expiresAtMs: number;
  readonly isDeployGrant: boolean;
  readonly worktreeScoped?: boolean | undefined;
  ownerWorkerPid?: number | undefined;
  anchorPid?: number | undefined;
  anchorStartTicks?: string | undefined;
  useCount: number;
  lastUsedAt: string | null;
}

export type PidDescendantChecker = (
  peerPid: number,
  ancestorPid: number,
  ancestorStartTicks?: string,
) => boolean;

function readLinuxProcStat(
  pid: number,
): { readonly ppid: number; readonly startTicks: string } | null {
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    if (uid !== undefined && NodeFS.statSync(`/proc/${pid}`).uid !== uid) return null;
    const raw = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const closeIdx = raw.lastIndexOf(")");
    if (closeIdx === -1) return null;
    const fields = raw
      .slice(closeIdx + 1)
      .trim()
      .split(/\s+/);
    const ppid = Number.parseInt(fields[1] ?? "", 10);
    const startTicks = fields[19] ?? "";
    if (!Number.isInteger(ppid) || ppid < 0) return null;
    return { ppid, startTicks };
  } catch {
    return null;
  }
}

function defaultIsLinuxPidDescendant(
  peerPid: number,
  ancestorPid: number,
  ancestorStartTicks?: string,
): boolean {
  if (!Number.isInteger(peerPid) || peerPid <= 1) return false;
  if (!Number.isInteger(ancestorPid) || ancestorPid <= 1 || ancestorPid === process.pid) {
    return false;
  }
  if (!ancestorStartTicks) return false;
  if (!NodeFS.existsSync("/proc/self/stat")) return false;
  const seen = new Set<number>();
  let cur = peerPid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cur > 1 && !seen.has(cur); hop += 1) {
    seen.add(cur);
    const stat = readLinuxProcStat(cur);
    if (!stat) return false;
    if (cur === ancestorPid) {
      return stat.startTicks === ancestorStartTicks;
    }
    cur = stat.ppid;
  }
  return false;
}

export function resolveGitRepoRoot(rawCwd: string): string {
  if (!rawCwd) return "";
  const homeDir = canonicalCwd(NodeOS.homedir());
  let cur = canonicalCwd(rawCwd);
  for (let depth = 0; depth < 32; depth += 1) {
    if (!cur || cur === NodePath.parse(cur).root || (homeDir && cur === homeDir)) return "";
    if (NodeFS.existsSync(NodePath.join(cur, ".git"))) return cur;
    const parent = NodePath.dirname(cur);
    if (parent === cur) return "";
    cur = parent;
  }
  return "";
}

/** Resolves the repository slug from `.git` / `commondir` `origin` remote (or common dir basename). */
export function resolveGitRepoSlug(repoRoot: string): string {
  if (!repoRoot) return "";
  try {
    const dotGit = NodePath.join(repoRoot, ".git");
    const st = NodeFS.statSync(dotGit);
    let gitDir = dotGit;
    if (st.isFile()) {
      const match = /^gitdir:\s*(.+)$/im.exec(NodeFS.readFileSync(dotGit, "utf8"));
      if (match?.[1]) gitDir = NodePath.resolve(repoRoot, match[1].trim());
    }
    let commonDir = gitDir;
    const commonFile = NodePath.join(gitDir, "commondir");
    if (NodeFS.existsSync(commonFile)) {
      const rel = NodeFS.readFileSync(commonFile, "utf8").trim();
      if (rel) commonDir = NodePath.resolve(gitDir, rel);
    }
    const configPath = NodePath.join(commonDir, "config");
    if (NodeFS.existsSync(configPath)) {
      const cfg = NodeFS.readFileSync(configPath, "utf8");
      const originBlock = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(cfg);
      const urlMatch = originBlock ? /^\s*url\s*=\s*(.+)$/m.exec(originBlock[1] ?? "") : null;
      const slug = urlMatch?.[1] ? normalizeRepoSlug(urlMatch[1].trim()) : "";
      if (slug) return slug;
    }
    const commonBase =
      NodePath.basename(commonDir) === ".git"
        ? NodePath.basename(NodePath.dirname(commonDir))
        : NodePath.basename(repoRoot);
    return normalizeRepoSlug(commonBase);
  } catch {
    return normalizeRepoSlug(NodePath.basename(repoRoot));
  }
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
  private readonly usesCustomPidChecker: boolean;

  constructor(options?: { readonly isPidDescendant?: PidDescendantChecker | undefined }) {
    this.isPidDescendant = options?.isPidDescendant ?? defaultIsLinuxPidDescendant;
    this.usesCustomPidChecker = options?.isPidDescendant !== undefined;
  }

  get size(): number {
    return this.grants.size;
  }

  clear(): void {
    this.grants.clear();
  }

  pruneExpired(nowMs = Date.now()): void {
    for (const [id, grant] of this.grants) {
      if (grant.expiresAtMs <= nowMs) this.grants.delete(id);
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
    readonly ownerWorkerPid?: number | undefined;
    readonly anchorPid?: number | undefined;
    readonly anchorStartTicks?: string | undefined;
  }): StoredTaskGrant | null {
    const nowMs = input.nowIso ? Date.parse(input.nowIso) || Date.now() : Date.now();
    this.pruneExpired(nowMs);
    if (this.grants.size >= MAX_ACTIVE_TASK_GRANTS) return null;
    const ttlMs = Math.max(
      TASK_GRANT_MIN_TTL_MS,
      Math.min(TASK_GRANT_MAX_TTL_MS, input.task.ttlMs || TASK_GRANT_DEFAULT_TTL_MS),
    );
    const grantId =
      input.grantId && input.grantId.startsWith(TASK_GRANT_PREFIX)
        ? input.grantId
        : `${TASK_GRANT_PREFIX}${NodeCrypto.randomBytes(12).toString("hex")}`;
    const createdAt = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + ttlMs;
    const isDeployGrant = input.isDeployGrant === true;
    const verifiedRepoRoot = input.cwd ? resolveGitRepoRoot(input.cwd) : "";
    const stored: StoredTaskGrant = {
      grantId,
      threadId: isDeployGrant ? "" : sanitizeText(input.threadId, 128),
      repo: normalizeRepoSlug(input.task.repo),
      cwd: verifiedRepoRoot,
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
      ...(input.ownerWorkerPid && input.ownerWorkerPid > 1
        ? { ownerWorkerPid: input.ownerWorkerPid }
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
    readonly approvedVia: string;
    readonly reason: string;
    readonly ownerWorkerPid?: number | undefined;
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
    return this.put({
      threadId: "",
      task: {
        repo,
        capabilities: DEPLOY_TASK_CAPABILITIES,
        targets: [],
        env,
        summary: `${repo} [${env}] deploy grant`,
        ttlMs: TASK_GRANT_DEFAULT_TTL_MS,
      },
      reason: input.reason,
      approvedVia: input.approvedVia,
      nowIso: input.nowIso,
      isDeployGrant: true,
      ...(hasOwnerWorker ? { ownerWorkerPid: input.ownerWorkerPid } : {}),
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
      grant.anchorPid = input.childPid;
      grant.anchorStartTicks = childStartTicks;
      activated += 1;
    }
    return activated;
  }

  private matchesDeployDescendant(grant: StoredTaskGrant, peerPid: number | undefined): boolean {
    if (!grant.isDeployGrant || !peerPid || peerPid <= 1 || !grant.anchorPid) return false;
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
    let matched: StoredTaskGrant | null = null;
    for (const grant of this.grants.values()) {
      const viaThread =
        !grant.isDeployGrant && Boolean(query.threadId && grant.threadId === query.threadId);
      const viaDeploy = !viaThread && this.matchesDeployDescendant(grant, query.peerPid);
      if (!viaThread && !viaDeploy) continue;
      if (grant.worktreeScoped && (!grant.cwd || !queryCwd || !isPathWithin(queryCwd, grant.cwd))) {
        continue;
      }
      const inferredRepo =
        query.repo ||
        (viaDeploy ? grant.repo : "") ||
        (grant.cwd &&
        queryCwd &&
        NodeFS.existsSync(NodePath.join(grant.cwd, ".git")) &&
        isPathWithin(queryCwd, grant.cwd)
          ? grant.repo
          : "");
      if (
        taskGrantMatchesQuery(grant, {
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
      if (grant.isDeployGrant) continue;
      if (grant.repo !== targetRepo || !grant.cwd) continue;
      if (isPathWithin(grant.cwd, rootPath)) {
        this.grants.delete(id);
        removed += 1;
      }
    }
    return removed;
  }
}

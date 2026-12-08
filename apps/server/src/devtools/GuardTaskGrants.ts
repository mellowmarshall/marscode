// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Broker-side 30m revocable task & deploy capability grants (socket-verified via SO_PEERCRED, zero env bearer tokens).
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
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
import { readRepoDeployState } from "@t3tools/ship-queue/deployState";

import { canonicalCwd } from "./GuardSocketPath.ts";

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
  readonly queueRoot?: string | undefined;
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
  if (!NodeFS.existsSync("/proc/self/stat")) return false;
  const seen = new Set<number>();
  let cur = peerPid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cur > 1 && !seen.has(cur); hop += 1) {
    seen.add(cur);
    const stat = readLinuxProcStat(cur);
    if (!stat) return false;
    if (cur === ancestorPid) {
      if (ancestorStartTicks && stat.startTicks !== ancestorStartTicks) return false;
      return true;
    }
    cur = stat.ppid;
  }
  return false;
}

function isPathWithin(childPath: string, rootPath: string): boolean {
  if (!childPath || !rootPath) return false;
  const rel = NodePath.relative(rootPath, childPath);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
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

  constructor(options?: { readonly isPidDescendant?: PidDescendantChecker | undefined }) {
    this.isPidDescendant = options?.isPidDescendant ?? defaultIsLinuxPidDescendant;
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
    readonly queueRoot?: string | undefined;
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
    const stored: StoredTaskGrant = {
      grantId,
      threadId: sanitizeText(input.threadId, 128),
      repo: normalizeRepoSlug(input.task.repo),
      cwd: input.cwd ? canonicalCwd(input.cwd) : "",
      capabilities: [...input.task.capabilities],
      targets: [...input.task.targets],
      ...(input.task.env ? { env: input.task.env } : {}),
      summary: sanitizeText(input.task.summary, 180),
      reason: sanitizeText(input.reason, 400) || "approved in T3 Code",
      approvedVia: sanitizeText(input.approvedVia, 120) || "t3-input-request",
      createdAt,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      isDeployGrant: input.isDeployGrant === true,
      ...(input.queueRoot ? { queueRoot: input.queueRoot } : {}),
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
    readonly threadId: string;
    readonly approvedVia: string;
    readonly reason: string;
    readonly queueRoot?: string | undefined;
    readonly anchorPid?: number | undefined;
    readonly anchorStartTicks?: string | undefined;
    readonly nowIso?: string | undefined;
  }): StoredTaskGrant | null {
    const repo = normalizeRepoSlug(input.repo);
    if (!repo) return null;
    const env = sanitizeText(input.env, 32).toLowerCase() || "default";
    return this.put({
      threadId: input.threadId,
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
      queueRoot: input.queueRoot,
      anchorPid: input.anchorPid,
      anchorStartTicks: input.anchorStartTicks,
    });
  }

  attachDeployAnchor(grantId: string, anchorPid: number, anchorStartTicks?: string): void {
    const grant = this.grants.get(grantId);
    if (!grant || !grant.isDeployGrant || anchorPid <= 1) return;
    grant.anchorPid = anchorPid;
    if (anchorStartTicks) grant.anchorStartTicks = anchorStartTicks;
  }

  private matchesDeployDescendant(grant: StoredTaskGrant, peerPid: number | undefined): boolean {
    if (!grant.isDeployGrant || !peerPid || peerPid <= 1) return false;
    if (grant.anchorPid && this.isPidDescendant(peerPid, grant.anchorPid, grant.anchorStartTicks)) {
      return true;
    }
    if (!grant.queueRoot) return false;
    const state = readRepoDeployState(grant.queueRoot, grant.repo);
    const holder = state?.activeRun?.status === "running" ? state.activeRun.holder : undefined;
    if (!holder || holder.pid <= 1) return false;
    return this.isPidDescendant(peerPid, holder.pid, holder.startTicks ?? undefined);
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
      const viaThread = Boolean(query.threadId && grant.threadId === query.threadId);
      const viaDeploy = !viaThread && this.matchesDeployDescendant(grant, query.peerPid);
      if (!viaThread && !viaDeploy) continue;
      const inferredRepo =
        query.repo ||
        (viaDeploy ? grant.repo : "") ||
        (grant.cwd && queryCwd && isPathWithin(queryCwd, grant.cwd) ? grant.repo : "");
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
}

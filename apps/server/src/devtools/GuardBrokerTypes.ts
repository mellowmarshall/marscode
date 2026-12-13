// oxlint-disable effecttsgo/global-date -- Shared broker interfaces and key builders.
import type * as NodeNet from "node:net";

import {
  computeBundleKey,
  normalizeRepoSlug,
  normalizeSortedUnique,
} from "@t3tools/guard-protocol/digests";
import { planEntryDigest } from "@t3tools/guard-protocol/plan";
import type {
  ActiveGuardBundleGrant,
  ActiveSecretGrant,
  GuardBundleSpec,
  GuardPlanEntry,
  PendingGuardRequest,
} from "@t3tools/guard-protocol/protocol";
import {
  BUNDLE_GRANT_MAX_AGE_MS,
  signBundleGrant,
  type SignedBundleGrantPayload,
} from "@t3tools/guard-protocol/signing";

import type { RemoteExceptionsSyncScheduler } from "@t3tools/ship-queue/ciExceptionsSync";
import type {
  CreateGuardBundleGrantInput,
  GuardGrantEventRecord,
  StoredGuardBundleGrant,
} from "../persistence/GuardGrants.ts";
import type { PersistedRequestStatus } from "./GuardApprovalStateFile.ts";
import type { DeployEnvTargetMap } from "./GuardDeployTargets.ts";
import type { PendingDecision } from "./GuardRequestResolver.ts";
import type { PeerThreadResolution } from "./GuardPeerIdentity.ts";
import type { PlaybookDiscoveryRoots } from "./PlaybookRepoDiscovery.ts";
import type { QueueWorkerTrust } from "./GuardQueueWorker.ts";
import type { GuardThreadNotice } from "./GuardThreadNotice.ts";
import { canonicalCwd } from "./GuardSocketPath.ts";
import type { TrustedCodexAppServer } from "./TrustedProviderRegistry.ts";

export interface GuardBundlePersistence {
  readonly createBundleGrant: (input: CreateGuardBundleGrantInput) => Promise<number>;
  readonly findActiveByBundleKey: (
    bundleKey: string,
    threadId: string,
  ) => Promise<StoredGuardBundleGrant | null>;
  readonly recordBundleUse: (grantId: string, usedAt: string) => Promise<void>;
  readonly listActiveBundleGrants: () => Promise<ReadonlyArray<StoredGuardBundleGrant>>;
  readonly revokeBundleGrant: (
    grantId: string,
    revokedAt: string,
    revokedVia: string,
  ) => Promise<boolean>;
  readonly revokeByRepoBranch: (
    repo: string,
    branch: string,
    revokedAt: string,
    revokedVia: string,
  ) => Promise<number>;
  readonly revokeByRepoPr?: (
    repo: string,
    prNumber: number,
    revokedAt: string,
    revokedVia: string,
  ) => Promise<number>;
  readonly appendEvent: (event: GuardGrantEventRecord) => Promise<void>;
  readonly listRecentEvents: (limit: number) => Promise<ReadonlyArray<GuardGrantEventRecord>>;
}

export interface SecretGrantProvider {
  readonly listActiveGrants: () => Promise<ReadonlyArray<ActiveSecretGrant>>;
  readonly revokeGrant: (grantId: string) => Promise<boolean>;
  readonly subscribeGrants?: ((listener: () => void) => () => void) | undefined;
}

export interface GuardGrantBrokerOptions {
  readonly socketPath?: string | undefined;
  readonly defaultGrantTtlMs?: number | undefined;
  readonly defaultRequestTimeoutMs?: number | undefined;
  readonly maxPending?: number | undefined;
  readonly maxPreapproved?: number | undefined;
  readonly auditLogPath?: string | undefined;
  readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
  readonly exceptionsSync?: RemoteExceptionsSyncScheduler | null | undefined;
  readonly playbookDiscoveryRoots?: PlaybookDiscoveryRoots | undefined;
  readonly signingStateDir?: string | undefined;
  readonly deployAutoPath?: string | undefined;
  readonly bundlePersistence?: GuardBundlePersistence | undefined;
  readonly secretGrants?: SecretGrantProvider | undefined;
  readonly getTrustedCodexAppServers?: (() => ReadonlyArray<TrustedCodexAppServer>) | undefined;
  readonly resolvePeerThreadId?:
    | ((socket: NodeNet.Socket) => Promise<PeerThreadResolution>)
    | undefined;
  readonly queueWorkerTrust?: QueueWorkerTrust | undefined;
  /** Wakes the requesting thread when no caller is still waiting on the decision. */
  readonly notifyThread?: ((notice: GuardThreadNotice) => void) | undefined;
}

export interface StoredOnceGrant {
  readonly grantId: string;
  readonly guard: string;
  readonly argvSha256: string;
  readonly cwd: string;
  readonly reason: string;
  readonly approvedBy: string;
  readonly approvedVia?: string | undefined;
  readonly threadId: string;
  readonly jobId?: string | undefined;
  readonly actionDigest?: string | undefined;
  readonly osvWaiverKey?: string | undefined;
  readonly reusable?: boolean | undefined;
  readonly expiresAtMs: number;
}

export interface PendingEntry {
  readonly request: PendingGuardRequest;
  readonly coalesceKey: string;
  readonly sockets: Set<NodeNet.Socket>;
  readonly timer: ReturnType<typeof setTimeout>;
  /** Approval is stored for the guarded command to consume, never handed to the waiting caller. */
  storeGrant: boolean;
  readonly taskUpgradeRepo?: string | undefined;
  readonly taskUpgradeScopeDir?: string | undefined;
  /** Server-resolved Fly app allowlists by environment for deploy approval grants. */
  readonly deployFleetTargets?: DeployEnvTargetMap | undefined;
  /** Optional in-process waiter callbacks for server-initiated owner approval requests. */
  readonly waiters?:
    | Set<(decision: PendingDecision, payload: Record<string, unknown>, reason: string) => void>
    | undefined;
  settled: boolean;
}

export interface GuardRequestStatusLookup {
  readonly status: "pending" | "denied" | "expired";
  readonly reason?: string | undefined;
}

const REQUEST_STATUS_MAX = 512;
const REQUEST_STATUS_TTL_MS = 30 * 60_000;

/** Bounded thread-scoped cache of terminal request outcomes so non-blocking waiters detect denial/expiry fast. */
export class GuardRequestStatusCache {
  private readonly entries = new Map<
    string,
    {
      readonly status: "denied" | "expired";
      readonly reason: string;
      readonly threadId: string;
      readonly atMs: number;
    }
  >();

  record(requestId: string, status: "denied" | "expired", reason: string, threadId: string): void {
    const now = Date.now();
    this.entries.set(requestId, { status, reason, threadId, atMs: now });
    if (this.entries.size > REQUEST_STATUS_MAX) {
      for (const [k, v] of this.entries) {
        if (now - v.atMs > REQUEST_STATUS_TTL_MS || this.entries.size > REQUEST_STATUS_MAX) {
          this.entries.delete(k);
        } else {
          break;
        }
      }
    }
  }

  restore(entries: ReadonlyArray<PersistedRequestStatus>, nowMs = Date.now()): void {
    for (const { requestId, status, reason, threadId, atMs } of entries) {
      if (nowMs - atMs > REQUEST_STATUS_TTL_MS || this.entries.size >= REQUEST_STATUS_MAX) continue;
      this.entries.set(requestId, { status, reason, threadId, atMs });
    }
  }

  listPersistable(nowMs = Date.now()): ReadonlyArray<PersistedRequestStatus> {
    const out: Array<PersistedRequestStatus> = [];
    for (const [requestId, entry] of this.entries) {
      if (nowMs - entry.atMs <= REQUEST_STATUS_TTL_MS) out.push({ requestId, ...entry });
    }
    return out;
  }

  get(requestId: string, threadId: string): GuardRequestStatusLookup | undefined {
    if (!threadId) return undefined;
    const entry = this.entries.get(requestId);
    if (!entry) return undefined;
    if (Date.now() - entry.atMs > REQUEST_STATUS_TTL_MS) {
      this.entries.delete(requestId);
      return undefined;
    }
    if (entry.threadId !== threadId) return undefined;
    return { status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}) };
  }

  lookup(
    pending: ReadonlyMap<string, PendingEntry>,
    requestId: string,
    threadId: string,
  ): GuardRequestStatusLookup | undefined {
    if (!threadId) return undefined;
    if (pending.get(requestId)?.request.threadId === threadId) return { status: "pending" };
    return this.get(requestId, threadId);
  }
}

export function onceGrantKey(guard: string, digest: string, cwd: string, threadId = ""): string {
  return `${guard}\0${digest}\0${canonicalCwd(cwd)}\0${threadId}`;
}

export function planOnceGrantKey(
  guard: string,
  digest: string,
  cwd: string,
  threadId: string,
): string {
  return `plan\0${guard}\0${digest}\0${canonicalCwd(cwd)}\0${threadId}`;
}

export const OSV_WAIVER_KEY_PREFIX = "osv\0";

export function osvWaiverGrantKey(
  guard: string,
  digest: string,
  cwd: string,
  threadId: string,
  osvWaiverKey: string,
): string {
  return `${OSV_WAIVER_KEY_PREFIX}${guard}\0${digest}\0${canonicalCwd(cwd)}\0${threadId}\0${osvWaiverKey}`;
}

export function jobOnceGrantKey(
  guard: string,
  actionDigest: string,
  cwd: string,
  threadId: string,
  jobId: string,
): string {
  return `job\0${guard}\0${actionDigest}\0${canonicalCwd(cwd)}\0${threadId}\0${jobId}`;
}

export function buildPlanOnceEntries(input: {
  readonly grantId: string;
  readonly entries: ReadonlyArray<GuardPlanEntry>;
  readonly cwd: string;
  readonly threadId: string;
  readonly reason: string;
  readonly approvedVia?: string | undefined;
  readonly expiresAtMs: number;
}): ReadonlyArray<{ readonly key: string; readonly grant: StoredOnceGrant }> {
  if (!input.threadId) return [];
  const cwd = canonicalCwd(input.cwd);
  const out: Array<{ readonly key: string; readonly grant: StoredOnceGrant }> = [];
  for (const entry of input.entries) {
    const digest = planEntryDigest(entry);
    if (digest === null) continue;
    out.push({
      key: planOnceGrantKey(entry.guard, digest, cwd, input.threadId),
      grant: {
        grantId: input.grantId,
        guard: entry.guard,
        argvSha256: digest,
        cwd,
        reason: input.reason,
        approvedBy: "human",
        approvedVia: input.approvedVia,
        threadId: input.threadId,
        expiresAtMs: input.expiresAtMs,
      },
    });
  }
  return out;
}

export function onceStorageKey(grant: StoredOnceGrant): string {
  if (grant.osvWaiverKey) {
    return osvWaiverGrantKey(
      grant.guard,
      grant.argvSha256,
      grant.cwd,
      grant.threadId,
      grant.osvWaiverKey,
    );
  }
  if (grant.jobId && grant.actionDigest) {
    return jobOnceGrantKey(grant.guard, grant.actionDigest, grant.cwd, grant.threadId, grant.jobId);
  }
  return onceGrantKey(grant.guard, grant.argvSha256, grant.cwd, grant.threadId);
}

export function bundleKeyOf(guard: string, bundle: GuardBundleSpec): string {
  return computeBundleKey({
    repo: bundle.repo,
    branch: bundle.branch,
    prOrIssue: bundle.prOrIssue,
    guard,
    gateIds: bundle.gates.map((g) => g.gateId),
    protectedPaths: bundle.protectedPaths,
    protectedDiffSha256: bundle.protectedDiffSha256,
    bodySha256: bundle.bodySha256,
  });
}

export function toPublicBundleGrant(row: StoredGuardBundleGrant): ActiveGuardBundleGrant {
  return {
    kind: "guard_bundle",
    grantId: row.grantId,
    threadId: row.threadId,
    repo: row.repo,
    branch: row.branch,
    prOrIssue: row.prOrIssue,
    guard: row.guard,
    gateIds: row.gateIds,
    protectedPaths: row.protectedPaths,
    protectedDiffSha256: row.protectedDiffSha256,
    bodySha256: row.bodySha256,
    summary: row.summary,
    reason: row.reason,
    approvedVia: row.approvedVia,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    useCount: row.useCount,
    lastUsedAt: row.lastUsedAt,
  };
}

export function toSignedBundlePayload(row: StoredGuardBundleGrant): SignedBundleGrantPayload {
  return {
    v: 1,
    grantId: row.grantId,
    bundleKey: row.bundleKey,
    threadId: row.threadId,
    repo: row.repo,
    branch: row.branch,
    prOrIssue: row.prOrIssue,
    guard: row.guard,
    gateIds: row.gateIds,
    protectedPaths: row.protectedPaths,
    protectedDiffSha256: row.protectedDiffSha256,
    bodySha256: row.bodySha256,
    approvedAt: row.createdAt,
    expiresAt: row.expiresAt,
    approvedVia: row.approvedVia,
  };
}

export function buildSignedBundleGrantInput(input: {
  readonly grantId: string;
  readonly guard: string;
  readonly threadId: string;
  readonly cwd: string;
  readonly bundle: GuardBundleSpec;
  readonly reason: string;
  readonly approvedVia: string;
  readonly nowIso: string;
  readonly privateKeyPem: string;
}): CreateGuardBundleGrantInput {
  const bKey = bundleKeyOf(input.guard, input.bundle);
  const repoSlug = normalizeRepoSlug(input.bundle.repo);
  const gateIds = normalizeSortedUnique(input.bundle.gates.map((g) => g.gateId));
  const createdMs = Date.parse(input.nowIso);
  const expiresAt = new Date(
    (Number.isFinite(createdMs) ? createdMs : Date.now()) + BUNDLE_GRANT_MAX_AGE_MS,
  ).toISOString();
  const signature = signBundleGrant(
    {
      v: 1,
      grantId: input.grantId,
      bundleKey: bKey,
      threadId: input.threadId,
      repo: repoSlug,
      branch: input.bundle.branch,
      prOrIssue: input.bundle.prOrIssue,
      guard: input.guard,
      gateIds,
      protectedPaths: input.bundle.protectedPaths,
      protectedDiffSha256: input.bundle.protectedDiffSha256,
      bodySha256: input.bundle.bodySha256,
      approvedAt: input.nowIso,
      expiresAt,
      approvedVia: input.approvedVia,
    },
    input.privateKeyPem,
  );
  return {
    grantId: input.grantId,
    bundleKey: bKey,
    threadId: input.threadId,
    repo: repoSlug,
    branch: input.bundle.branch,
    worktree: input.cwd,
    prOrIssue: input.bundle.prOrIssue,
    guard: input.guard,
    gateIds,
    protectedPaths: input.bundle.protectedPaths,
    protectedDiffSha256: input.bundle.protectedDiffSha256,
    bodySha256: input.bundle.bodySha256,
    summary: input.bundle.summary,
    reason: input.reason,
    approvedVia: input.approvedVia,
    signature,
    createdAt: input.nowIso,
    expiresAt,
  };
}

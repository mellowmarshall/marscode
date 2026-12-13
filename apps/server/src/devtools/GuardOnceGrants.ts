// oxlint-disable effecttsgo/global-date -- Broker-held once, plan, OSV-waiver, and job-bound owner grants keyed by command digest.
import type { GuardPlanEntry } from "@t3tools/guard-protocol/protocol";

import {
  buildPlanOnceEntries,
  jobOnceGrantKey,
  onceGrantKey,
  onceStorageKey,
  OSV_WAIVER_KEY_PREFIX,
  osvWaiverGrantKey,
  planOnceGrantKey,
  type StoredOnceGrant,
} from "./GuardBrokerTypes.ts";
import { canonicalCwd, isPathWithin } from "./GuardSocketPath.ts";

export const OSV_WAIVER_TTL_MS = 30 * 60 * 1000;

export interface PersistedOnceGrant {
  readonly key: string;
  readonly grant: StoredOnceGrant;
}

export class GuardOnceGrants {
  private readonly grants = new Map<string, StoredOnceGrant>();
  private readonly maxGrants: number;
  private readonly onChange: () => void;
  private readonly jobEndedAtMs: (jobId: string) => number | null;

  constructor(options: {
    readonly maxGrants: number;
    readonly onChange?: (() => void) | undefined;
    readonly jobEndedAtMs?: ((jobId: string) => number | null) | undefined;
  }) {
    this.maxGrants = options.maxGrants;
    this.onChange = options.onChange ?? (() => {});
    this.jobEndedAtMs = options.jobEndedAtMs ?? (() => null);
  }

  private outlivedJob(grant: StoredOnceGrant, nowMs: number): boolean {
    if (!grant.jobId) return false;
    const endedAtMs = this.jobEndedAtMs(grant.jobId);
    if (endedAtMs === null) return false;
    return !grant.osvWaiverKey || endedAtMs + OSV_WAIVER_TTL_MS <= nowMs;
  }

  restore(entries: ReadonlyArray<PersistedOnceGrant>, nowMs = Date.now()): void {
    for (const { key, grant } of entries) {
      if (this.grants.size >= this.maxGrants) break;
      if (grant.expiresAtMs <= nowMs) continue;
      const planKey = planOnceGrantKey(grant.guard, grant.argvSha256, grant.cwd, grant.threadId);
      if (key !== onceStorageKey(grant) && key !== planKey) continue;
      if (this.outlivedJob(grant, nowMs)) continue;
      this.grants.set(key, grant);
    }
  }

  listPersistable(nowMs = Date.now()): ReadonlyArray<PersistedOnceGrant> {
    const out: Array<PersistedOnceGrant> = [];
    for (const [key, grant] of this.grants) {
      if (grant.expiresAtMs > nowMs) out.push({ key, grant });
    }
    return out;
  }

  clear(): void {
    if (this.grants.size === 0) return;
    this.grants.clear();
    this.onChange();
  }

  pruneExpired(): void {
    const now = Date.now();
    for (const [k, grant] of this.grants) {
      if (grant.expiresAtMs <= now) this.grants.delete(k);
    }
  }

  private pruneEndedJobs(): void {
    let removed = false;
    const nowMs = Date.now();
    for (const [k, grant] of this.grants) {
      if (this.outlivedJob(grant, nowMs)) {
        this.grants.delete(k);
        removed = true;
      }
    }
    if (removed) this.onChange();
  }

  canAdd(count = 1): boolean {
    this.pruneExpired();
    if (this.grants.size + count > this.maxGrants) this.pruneEndedJobs();
    return this.grants.size + count <= this.maxGrants;
  }

  putPlan(input: {
    readonly grantId: string;
    readonly entries: ReadonlyArray<GuardPlanEntry>;
    readonly cwd: string;
    readonly threadId: string;
    readonly reason: string;
    readonly approvedVia?: string | undefined;
    readonly expiresAtMs: number;
  }): void {
    for (const { key, grant } of buildPlanOnceEntries(input)) {
      this.grants.set(key, grant);
    }
    this.onChange();
  }

  put(grant: StoredOnceGrant): void {
    if (grant.jobId) {
      for (const [k, existing] of this.grants) {
        if (existing.jobId === grant.jobId && !existing.osvWaiverKey) this.grants.delete(k);
      }
    }
    this.grants.set(onceStorageKey(grant), grant);
    this.onChange();
  }

  lookupOsvWaiver(
    guard: string,
    digest: string,
    cwd: string,
    threadId: string,
    osvWaiverKey: string,
  ): { readonly key: string; readonly grant: StoredOnceGrant } | null {
    if (!guard || !digest || !threadId || !osvWaiverKey) return null;
    this.pruneExpired();
    const key = osvWaiverGrantKey(guard, digest, cwd, threadId, osvWaiverKey);
    const exact = this.grants.get(key);
    if (!exact || exact.guard !== guard || exact.argvSha256 !== digest) return null;
    if (this.outlivedJob(exact, Date.now())) {
      this.delete(key);
      return null;
    }
    return { key, grant: exact };
  }

  revokeOsvWaiversByWorktree(worktree: string): number {
    const rootPath = worktree ? canonicalCwd(worktree) : "";
    if (!rootPath) return 0;
    let removed = 0;
    for (const [key, grant] of this.grants) {
      if (key.startsWith(OSV_WAIVER_KEY_PREFIX) && isPathWithin(grant.cwd, rootPath)) {
        this.grants.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) this.onChange();
    return removed;
  }

  lookupJob(
    guard: string,
    actionDigest: string,
    cwd: string,
    threadId: string,
    jobId: string,
  ): { readonly key: string; readonly grant: StoredOnceGrant } | null {
    if (!threadId || !jobId || !actionDigest) return null;
    this.pruneExpired();
    const key = jobOnceGrantKey(guard, actionDigest, cwd, threadId, jobId);
    const exact = this.grants.get(key);
    return exact ? { key, grant: exact } : null;
  }

  lookup(
    guard: string,
    digest: string,
    cwd: string,
    threadId: string,
  ): { readonly key: string; readonly grant: StoredOnceGrant } | null {
    this.pruneExpired();
    if (threadId) {
      const exactKey = onceGrantKey(guard, digest, cwd, threadId);
      const exact = this.grants.get(exactKey);
      if (exact) return { key: exactKey, grant: exact };
    }
    const unscopedKey = onceGrantKey(guard, digest, cwd, "");
    const unscoped = this.grants.get(unscopedKey);
    if (unscoped) return { key: unscopedKey, grant: unscoped };
    if (threadId) {
      const planKey = planOnceGrantKey(guard, digest, cwd, threadId);
      const planned = this.grants.get(planKey);
      if (planned) return { key: planKey, grant: planned };
    }
    return null;
  }

  delete(key: string): void {
    if (this.grants.delete(key)) this.onChange();
  }
}

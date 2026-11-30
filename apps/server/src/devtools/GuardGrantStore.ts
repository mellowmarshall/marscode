// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Unified store for once-grants, signed SQLite bundle grants, 24h secret grants, and audit events.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import {
  createSignedDeployApprovalEnvelope,
  type SignDeployApprovalInput,
  type SignDeployApprovalResult,
} from "@t3tools/guard-protocol/deploy-approval";
import { normalizeRepoSlug, normalizeSortedUnique } from "@t3tools/guard-protocol/digests";
import {
  sanitizeText,
  validateGuardAndCommand,
  type ActiveGuardBundleGrant,
  type ActiveSecretGrant,
  type GuardBundleSpec,
  type UnifiedActiveGrant,
} from "@t3tools/guard-protocol/protocol";
import {
  BUNDLE_GRANT_MAX_AGE_MS,
  ensureGuardSigningKeyPair,
  generateGuardSigningKeyPair,
  signBundleGrant,
  verifyBundleGrant,
  type GuardSigningKeyPair,
} from "@t3tools/guard-protocol/signing";

import type { GuardGrantEventRecord, StoredGuardBundleGrant } from "../persistence/GuardGrants.ts";
import { SECRET_GRANT_PREFIX } from "../secrets/SecretGrantIndex.ts";
import {
  computeGuardAuditStats,
  mergeAuditSources,
  readLegacyAuditTail,
  type GuardCombinedAuditResult,
} from "./GuardAuditFiles.ts";
import {
  bundleKeyOf,
  onceGrantKey,
  toPublicBundleGrant,
  toSignedBundlePayload,
  type GuardBundlePersistence,
  type SecretGrantProvider,
  type StoredOnceGrant,
} from "./GuardBrokerTypes.ts";
import { GuardPlanGrants, PLAN_KEY_PREFIX } from "./GuardPlanGrants.ts";
import { canonicalCwd, resolveConfiguredStateDir } from "./GuardSocketPath.ts";

function memoryBundleKey(bundleKey: string, threadId: string): string {
  return `${bundleKey}\0${threadId}`;
}

export class GuardGrantStore {
  private readonly preapproved = new Map<string, StoredOnceGrant>();
  readonly plans = new GuardPlanGrants();
  private readonly memoryBundles = new Map<string, StoredGuardBundleGrant>();
  private readonly signingKeyPair: GuardSigningKeyPair | null;
  private readonly bundlePersistence: GuardBundlePersistence | undefined;
  private readonly secretGrants: SecretGrantProvider | undefined;
  private readonly auditLogPathOverride: string | undefined;
  private readonly maxPreapproved: number;

  constructor(options: {
    readonly maxPreapproved: number;
    readonly signingStateDir?: string | undefined;
    readonly bundlePersistence?: GuardBundlePersistence | undefined;
    readonly secretGrants?: SecretGrantProvider | undefined;
    readonly auditLogPath?: string | undefined;
  }) {
    this.maxPreapproved = options.maxPreapproved;
    this.bundlePersistence = options.bundlePersistence;
    this.secretGrants = options.secretGrants;
    this.auditLogPathOverride = options.auditLogPath;
    if (options.signingStateDir) {
      let loaded: GuardSigningKeyPair | null = null;
      try {
        loaded = ensureGuardSigningKeyPair(options.signingStateDir);
      } catch {
        // Fail closed on corrupted/bad-permission signing keys: disable bundle grants without blocking server startup.
        loaded = null;
      }
      this.signingKeyPair = loaded;
    } else {
      this.signingKeyPair = generateGuardSigningKeyPair();
    }
  }

  get canSignBundles(): boolean {
    return this.signingKeyPair !== null;
  }

  get publicKeyPem(): string {
    return this.signingKeyPair?.publicKeyPem ?? "";
  }

  signDeployApproval(input: SignDeployApprovalInput): SignDeployApprovalResult {
    if (!this.signingKeyPair) return { ok: false, error: "guard signing keypair unavailable" };
    return createSignedDeployApprovalEnvelope({
      ...input,
      privateKeyPem: this.signingKeyPair.privateKeyPem,
    });
  }

  private verifyStoredBundle(row: StoredGuardBundleGrant, nowMs = Date.now()): boolean {
    if (!this.signingKeyPair || !row.signature) return false;
    return verifyBundleGrant(
      toSignedBundlePayload(row),
      row.signature,
      this.signingKeyPair.publicKeyPem,
      nowMs,
    );
  }

  clearOnceGrants(): void {
    this.preapproved.clear();
    this.plans.clear();
  }

  pruneExpiredOnce(): void {
    const now = Date.now();
    for (const [k, grant] of this.preapproved) {
      if (grant.expiresAtMs <= now) this.preapproved.delete(k);
    }
  }

  canAddOnceGrant(count = 1): boolean {
    this.pruneExpiredOnce();
    this.plans.pruneExpired();
    return this.preapproved.size + this.plans.size + count <= this.maxPreapproved;
  }

  preapproveOnce(input: {
    readonly guard: string;
    readonly command: ReadonlyArray<string>;
    readonly cwd: string;
    readonly reason?: string | undefined;
    readonly threadId?: string | undefined;
    readonly ttlMs: number;
    readonly approvedVia?: string | undefined;
  }):
    | { readonly ok: true; readonly grantId: string; readonly expiresAt: string }
    | { readonly ok: false; readonly error: string } {
    const validated = validateGuardAndCommand(input.guard, input.command);
    if (!validated.ok) return validated;
    if (!this.canAddOnceGrant()) {
      return { ok: false, error: "too many pre-approved grants pending" };
    }
    const expiresAtMs = Date.now() + Math.max(5_000, Math.min(3_600_000, input.ttlMs));
    const grantId = `t3g_${NodeCrypto.randomBytes(12).toString("hex")}`;
    this.putOnceGrant({
      grantId,
      guard: validated.guard,
      argvSha256: validated.digest,
      cwd: canonicalCwd(input.cwd),
      reason: sanitizeText(input.reason, 400) || "approved in T3 Code",
      approvedBy: "human",
      approvedVia: input.approvedVia,
      threadId: sanitizeText(input.threadId, 128),
      expiresAtMs,
    });
    return { ok: true, grantId, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  putOnceGrant(grant: StoredOnceGrant): void {
    this.preapproved.set(
      onceGrantKey(grant.guard, grant.argvSha256, grant.cwd, grant.threadId),
      grant,
    );
  }

  lookupOnce(
    guard: string,
    digest: string,
    cwd: string,
    threadId: string,
  ): { readonly key: string; readonly grant: StoredOnceGrant } | null {
    this.pruneExpiredOnce();
    if (threadId) {
      const exactKey = onceGrantKey(guard, digest, cwd, threadId);
      const exact = this.preapproved.get(exactKey);
      if (exact) return { key: exactKey, grant: exact };
    }
    const unscopedKey = onceGrantKey(guard, digest, cwd, "");
    const unscoped = this.preapproved.get(unscopedKey);
    if (unscoped) return { key: unscopedKey, grant: unscoped };
    return this.plans.lookup(guard, digest, cwd, threadId);
  }

  deleteOnce(key: string): void {
    if (key.startsWith(PLAN_KEY_PREFIX)) this.plans.delete(key);
    else this.preapproved.delete(key);
  }

  async lookupBundle(
    guard: string,
    bundle: GuardBundleSpec,
    threadId: string,
  ): Promise<StoredGuardBundleGrant | null> {
    if (!threadId) return null;
    const bKey = bundleKeyOf(guard, bundle);
    const row = this.bundlePersistence
      ? await this.bundlePersistence.findActiveByBundleKey(bKey, threadId).catch(() => null)
      : (this.memoryBundles.get(memoryBundleKey(bKey, threadId)) ?? null);
    if (!row) return null;
    if (row.threadId !== threadId || row.bundleKey !== bKey) return null;
    if (!this.verifyStoredBundle(row)) return null;
    return row;
  }

  createSignedBundle(input: {
    readonly grantId: string;
    readonly guard: string;
    readonly threadId: string;
    readonly cwd: string;
    readonly bundle: GuardBundleSpec;
    readonly reason: string;
    readonly approvedVia: string;
    readonly nowIso: string;
    readonly initialUseCount: number;
    readonly onPersisted: () => void;
  }): { readonly signature: string; readonly persisted: Promise<boolean> } {
    if (!this.signingKeyPair) {
      return { signature: "", persisted: Promise.resolve(false) };
    }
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
      this.signingKeyPair.privateKeyPem,
    );
    if (this.bundlePersistence) {
      const persisted = this.bundlePersistence
        .createBundleGrant({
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
        })
        .then((superseded) => {
          if (superseded > 0) {
            this.recordEvent({
              ts: input.nowIso,
              eventType: "revoked",
              threadId: input.threadId,
              guard: input.guard,
              scope: "bundle",
              argvSha256: "",
              command: [],
              summary: `${repoSlug} ${input.bundle.branch}`,
              reason: "superseded",
            });
          }
          input.onPersisted();
          return true;
        })
        .catch(() => false);
      return { signature, persisted };
    }

    for (const [key, item] of this.memoryBundles) {
      if (normalizeRepoSlug(item.repo) === repoSlug && item.branch === input.bundle.branch) {
        this.memoryBundles.delete(key);
      }
    }
    this.memoryBundles.set(memoryBundleKey(bKey, input.threadId), {
      kind: "guard_bundle",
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
      useCount: input.initialUseCount,
      lastUsedAt: input.initialUseCount > 0 ? input.nowIso : null,
    });
    input.onPersisted();
    return { signature, persisted: Promise.resolve(true) };
  }

  recordBundleUse(grant: StoredGuardBundleGrant, nowIso: string, onUpdated: () => void): void {
    if (this.bundlePersistence) {
      void this.bundlePersistence
        .recordBundleUse(grant.grantId, nowIso)
        .then(() => onUpdated())
        .catch(() => {});
      return;
    }
    this.memoryBundles.set(memoryBundleKey(grant.bundleKey, grant.threadId), {
      ...grant,
      useCount: grant.useCount + 1,
      lastUsedAt: nowIso,
    });
    onUpdated();
  }

  async listActiveGrants(): Promise<ReadonlyArray<UnifiedActiveGrant>> {
    const nowMs = Date.now();
    const rawBundles: ReadonlyArray<StoredGuardBundleGrant> = this.bundlePersistence
      ? await this.bundlePersistence.listActiveBundleGrants().catch(() => [])
      : Array.from(this.memoryBundles.values());
    const bundleGrants: ReadonlyArray<ActiveGuardBundleGrant> = rawBundles
      .filter((row) => this.verifyStoredBundle(row, nowMs))
      .map(toPublicBundleGrant);
    const secretGrants: ReadonlyArray<ActiveSecretGrant> = this.secretGrants
      ? await this.secretGrants.listActiveGrants().catch(() => [])
      : [];
    return [...bundleGrants, ...secretGrants].toSorted((a, b) =>
      a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
    );
  }

  async revokeGrant(grantId: string, revokedVia: string): Promise<boolean> {
    const nowIso = new Date().toISOString();
    let revoked = false;
    const isSecret = grantId.startsWith(SECRET_GRANT_PREFIX);
    if (isSecret && this.secretGrants) {
      revoked = await this.secretGrants.revokeGrant(grantId).catch(() => false);
    } else if (!isSecret && this.bundlePersistence) {
      revoked = await this.bundlePersistence
        .revokeBundleGrant(grantId, nowIso, revokedVia)
        .catch(() => false);
    } else if (!isSecret) {
      for (const [key, item] of this.memoryBundles) {
        if (item.grantId === grantId) {
          this.memoryBundles.delete(key);
          revoked = true;
          break;
        }
      }
    }
    if (revoked) {
      this.recordEvent({
        ts: nowIso,
        eventType: "revoked",
        grantId,
        threadId: "",
        guard: isSecret ? "secret-access" : "guard-bundle",
        scope: isSecret ? "secret" : "bundle",
        argvSha256: "",
        command: [],
        summary: isSecret ? "Revoked 24h secret access" : "Revoked bundled diff grant",
        reason: revokedVia,
      });
    }
    return revoked;
  }

  async invalidateRepoBranch(repo: string, branch: string, reason: string): Promise<number> {
    const repoSlug = normalizeRepoSlug(repo);
    const nowIso = new Date().toISOString();
    let count = 0;
    if (this.bundlePersistence) {
      count = await this.bundlePersistence
        .revokeByRepoBranch(repoSlug, branch, nowIso, reason)
        .catch(() => 0);
    } else {
      for (const [key, item] of this.memoryBundles) {
        if (normalizeRepoSlug(item.repo) === repoSlug && item.branch === branch) {
          this.memoryBundles.delete(key);
          count += 1;
        }
      }
    }
    if (count > 0) {
      this.recordEvent({
        ts: nowIso,
        eventType: "revoked",
        threadId: "",
        guard: "bundle",
        scope: "bundle",
        argvSha256: "",
        command: [],
        summary: `${repoSlug} ${branch}`,
        reason,
      });
    }
    return count;
  }

  async invalidateRepoPr(repo: string, prNumber: number, reason: string): Promise<number> {
    const repoSlug = normalizeRepoSlug(repo);
    const nowIso = new Date().toISOString();
    if (this.bundlePersistence?.revokeByRepoPr) {
      return await this.bundlePersistence
        .revokeByRepoPr(repoSlug, prNumber, nowIso, reason)
        .catch(() => 0);
    }
    const plain = String(prNumber);
    const hashed = `#${prNumber}`;
    const slugHashed = `${repoSlug}#${prNumber}`;
    let count = 0;
    for (const [key, item] of this.memoryBundles) {
      const refLower = item.prOrIssue.toLowerCase();
      if (
        normalizeRepoSlug(item.repo) === repoSlug &&
        (refLower === plain || refLower === hashed || refLower === slugHashed)
      ) {
        this.memoryBundles.delete(key);
        count += 1;
      }
    }
    return count;
  }

  recordEvent(event: GuardGrantEventRecord): void {
    if (!this.bundlePersistence) return;
    void this.bundlePersistence.appendEvent(event).catch(() => {});
  }

  private resolveOverridesLogPath(): string {
    return this.auditLogPathOverride ?? NodePath.join(resolveConfiguredStateDir(), "overrides.log");
  }

  readLegacyAudit(limit = 50): ReadonlyArray<Record<string, unknown>> {
    return readLegacyAuditTail(this.resolveOverridesLogPath(), limit);
  }

  private async loadMergedAudit(
    sourceLimit: number,
  ): Promise<ReadonlyArray<Record<string, unknown>>> {
    const dbEvents = this.bundlePersistence
      ? await this.bundlePersistence.listRecentEvents(sourceLimit).catch(() => [])
      : [];
    return mergeAuditSources(this.resolveOverridesLogPath(), dbEvents, sourceLimit);
  }

  async readCombinedAudit(limit = 50): Promise<ReadonlyArray<Record<string, unknown>>> {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    return (await this.loadMergedAudit(capped)).slice(0, capped);
  }

  async readCombinedAuditWithStats(limit = 50, nowMs?: number): Promise<GuardCombinedAuditResult> {
    const capped = Math.max(1, Math.min(200, Math.floor(limit)));
    const [merged, activeGrants] = await Promise.all([
      this.loadMergedAudit(capped),
      this.listActiveGrants(),
    ]);
    const entries = merged.slice(0, capped);
    return {
      entries,
      stats: computeGuardAuditStats(entries, activeGrants.length, nowMs),
    };
  }
}

// oxlint-disable effecttsgo/global-date -- Server-owned 0600 Unix socket broker matching @t3tools/guard-protocol.
import type * as NodeNet from "node:net";

import {
  validateGuardAndCommand,
  type GuardBrokerEvent,
  type PendingGuardRequest,
  type UnifiedActiveGrant,
} from "@t3tools/guard-protocol/protocol";

import {
  createRemoteExceptionsSyncScheduler,
  type RemoteExceptionsSyncScheduler,
} from "@t3tools/ship-queue/ciExceptionsSync";
import { restoreApprovalState } from "./GuardApprovalPersistence.ts";
import { GuardApprovalStateFile } from "./GuardApprovalStateFile.ts";
import type { GuardCombinedAuditResult } from "./GuardAuditFiles.ts";
import {
  readExceptionsFile,
  toggleExceptionInFile,
  type ExceptionToggleInput,
  type ExceptionToggleWriteResult,
} from "./GuardExceptionsFile.ts";
import {
  GuardRequestStatusCache,
  type GuardBundlePersistence,
  type GuardGrantBrokerOptions,
  type PendingEntry,
  type SecretGrantProvider,
} from "./GuardBrokerTypes.ts";
import {
  GuardDeployAutoStore,
  readDeployAutoSnapshot,
  type DeployAutoSnapshot,
  type SetAutoDeployInput,
  type SetAutoDeployResult,
} from "./GuardDeployAutoStore.ts";
import { GuardGrantStore } from "./GuardGrantStore.ts";
import { defaultResolvePeerThreadId, type PeerThreadResolution } from "./GuardPeerIdentity.ts";
import { readCachedPlaybookRepos, type PlaybookDiscoveryRoots } from "./PlaybookRepoDiscovery.ts";
import { GuardJobBindings } from "./GuardJobBindings.ts";
import {
  defaultQueueWorkerTrust,
  queueJobEndedAtMs,
  type QueueWorkerTrust,
} from "./GuardQueueWorker.ts";
import {
  flushPendingEntry,
  resolveGuardRequest,
  type GuardResolveInput,
  type GuardResolveResult,
  type PendingDecision,
} from "./GuardRequestResolver.ts";
import {
  requestSystemOwnerApproval as enqueueSystemApproval,
  type SystemOwnerApprovalInput,
} from "./GuardSystemApproval.ts";
import {
  bindGuardUnixServer,
  defaultGuardSocketPath,
  ensurePrivateParentDir,
  removeStaleGuardSocket,
  unlinkOwnedGuardSocket,
} from "./GuardSocketPath.ts";
import { attachGuardSocketReader, type GuardProtocolContext } from "./GuardSocketProtocol.ts";
import type { GuardThreadNotice } from "./GuardThreadNotice.ts";

export type {
  GuardThreadNotice,
  GuardBrokerEvent,
  GuardBundlePersistence,
  GuardGrantBrokerOptions,
  PeerThreadResolution,
  PendingGuardRequest,
  SecretGrantProvider,
};
export { redactArgvCommand } from "@t3tools/guard-protocol/redaction";

const MAX_PENDING_DEFAULT = 64;
const MAX_PREAPPROVED_DEFAULT = 256;
const MAX_CONNECTIONS = 128;
const DEFAULT_GRANT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const MIN_REQUEST_TIMEOUT_MS = 5_000;
const MAX_REQUEST_TIMEOUT_MS = 600_000;

export class GuardGrantBroker {
  readonly socketPath: string;
  private defaultGrantTtlMs: number;
  private defaultRequestTimeoutMs: number;
  private readonly maxPending: number;
  private readonly exceptionsPathsOverride: ReadonlyArray<string> | undefined;
  private readonly exceptionsSync: RemoteExceptionsSyncScheduler | null;
  private readonly playbookDiscoveryRoots: PlaybookDiscoveryRoots | undefined;
  private readonly store: GuardGrantStore;
  private readonly deployAuto: GuardDeployAutoStore;
  private readonly resolvePeerThreadId: (
    socket: NodeNet.Socket,
    platform: NodeJS.Platform,
  ) => Promise<PeerThreadResolution>;
  private readonly hasCustomResolver: boolean;
  private readonly queueWorkerTrust: QueueWorkerTrust;
  private readonly jobBindings: GuardJobBindings;
  private readonly notifyThread: ((notice: GuardThreadNotice) => void) | undefined;
  private readonly stateFile: GuardApprovalStateFile;

  private server: NodeNet.Server | null = null;
  private startPromise: Promise<void> | null = null;
  private listenGeneration = 0;
  private platform: NodeJS.Platform = "linux";
  private boundStat: { readonly dev: number; readonly ino: number } | null = null;
  private readonly activeSockets = new Set<NodeNet.Socket>();
  private readonly pending = new Map<string, PendingEntry>();
  private readonly requestStatuses = new GuardRequestStatusCache();
  private readonly subscribers = new Set<(event: GuardBrokerEvent) => void>();
  private unsubscribeSecrets: (() => void) | null = null;
  private closed = false;

  constructor(options: GuardGrantBrokerOptions = {}) {
    this.socketPath = options.socketPath ?? defaultGuardSocketPath();
    this.defaultGrantTtlMs = options.defaultGrantTtlMs ?? DEFAULT_GRANT_TTL_MS;
    this.defaultRequestTimeoutMs = options.defaultRequestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxPending = options.maxPending ?? MAX_PENDING_DEFAULT;
    this.exceptionsPathsOverride = options.exceptionsPaths;
    this.exceptionsSync =
      options.exceptionsSync !== undefined
        ? options.exceptionsSync
        : this.exceptionsPathsOverride === undefined
          ? createRemoteExceptionsSyncScheduler()
          : null;
    this.playbookDiscoveryRoots = options.playbookDiscoveryRoots;
    this.queueWorkerTrust = options.queueWorkerTrust ?? defaultQueueWorkerTrust();
    this.stateFile = new GuardApprovalStateFile({ signingStateDir: options.signingStateDir });
    this.store = new GuardGrantStore({
      maxPreapproved: options.maxPreapproved ?? MAX_PREAPPROVED_DEFAULT,
      signingStateDir: options.signingStateDir,
      bundlePersistence: options.bundlePersistence,
      secretGrants: options.secretGrants,
      auditLogPath: options.auditLogPath,
      onOnceGrantsChange: () => this.stateFile.markDirty(),
      jobEndedAtMs: (jobId) => queueJobEndedAtMs(this.queueWorkerTrust, jobId),
    });
    this.deployAuto = new GuardDeployAutoStore({
      signingStateDir: options.signingStateDir,
      filePath: options.deployAutoPath,
    });
    this.hasCustomResolver = options.resolvePeerThreadId !== undefined;
    this.jobBindings = new GuardJobBindings({ signingStateDir: options.signingStateDir });
    this.notifyThread = options.notifyThread;
    restoreApprovalState({
      file: this.stateFile,
      pending: this.pending,
      statuses: this.requestStatuses,
      store: this.store,
      finishPending: (entry, decision, payload, reason) =>
        this.finishPending(entry, decision, payload, reason),
    });
    const getTrustedCodexAppServers = options.getTrustedCodexAppServers;
    this.resolvePeerThreadId =
      options.resolvePeerThreadId ??
      ((socket, platform) =>
        defaultResolvePeerThreadId(socket, platform, getTrustedCodexAppServers?.()));
    if (options.secretGrants?.subscribeGrants) {
      this.unsubscribeSecrets = options.secretGrants.subscribeGrants(() => {
        void this.broadcastGrantsChanged();
      });
    }
  }

  get listening(): boolean {
    return this.server !== null && this.server.listening && !this.closed;
  }

  get publicKeyPem(): string {
    return this.store.publicKeyPem;
  }

  setRuntimeTimeouts(options: {
    readonly defaultGrantTtlMs?: number | undefined;
    readonly defaultRequestTimeoutMs?: number | undefined;
  }): void {
    if (
      typeof options.defaultGrantTtlMs === "number" &&
      Number.isFinite(options.defaultGrantTtlMs) &&
      options.defaultGrantTtlMs >= 10_000 &&
      options.defaultGrantTtlMs <= 3_600_000
    ) {
      this.defaultGrantTtlMs = Math.round(options.defaultGrantTtlMs);
    }
    if (
      typeof options.defaultRequestTimeoutMs === "number" &&
      Number.isFinite(options.defaultRequestTimeoutMs) &&
      options.defaultRequestTimeoutMs >= MIN_REQUEST_TIMEOUT_MS &&
      options.defaultRequestTimeoutMs <= MAX_REQUEST_TIMEOUT_MS
    ) {
      this.defaultRequestTimeoutMs = Math.round(options.defaultRequestTimeoutMs);
    }
  }

  start(platform: NodeJS.Platform = "linux"): Promise<void> {
    this.platform = platform;
    if (this.closed || platform === "win32") return Promise.resolve();
    if (platform !== "linux" && !this.hasCustomResolver) return Promise.resolve();
    if (this.server) return Promise.resolve();
    if (this.startPromise) return this.startPromise;
    const gen = ++this.listenGeneration;
    this.startPromise = this.doStart(gen).finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doStart(gen: number): Promise<void> {
    ensurePrivateParentDir(this.socketPath);
    await removeStaleGuardSocket(
      this.socketPath,
      () => this.closed || gen !== this.listenGeneration,
    );
    if (this.closed || gen !== this.listenGeneration) return;

    const protocolCtx: GuardProtocolContext = {
      isClosed: () => this.closed,
      getDefaultRequestTimeoutMs: () => this.defaultRequestTimeoutMs,
      maxPending: this.maxPending,
      pending: this.pending,
      store: this.store,
      deployAuto: this.deployAuto,
      resolvePeer: (sock: NodeNet.Socket) => this.resolvePeerThreadId(sock, this.platform),
      emit: (ev: GuardBrokerEvent) => this.emit(ev),
      broadcastGrantsChanged: () => void this.broadcastGrantsChanged(),
      finishPending: (
        entry: PendingEntry,
        decision: PendingDecision,
        payload: Record<string, unknown>,
        reason?: string,
      ) => this.finishPending(entry, decision, payload, reason),
      queueWorkerTrust: this.queueWorkerTrust,
      jobBindings: this.jobBindings,
      lookupRequestStatus: (reqId, tid) => this.requestStatuses.lookup(this.pending, reqId, tid),
      onJobMerged: async ({ repo, branch, pr, worktree }) => {
        const byBranch = await this.invalidateRepoBranch(repo, branch, "pr-merged");
        const byPr = pr !== undefined ? await this.invalidateRepoPr(repo, pr, "pr-merged") : 0;
        const byWorktree = worktree ? this.store.tasks.revokeByWorktree(repo, worktree) : 0;
        const byOsv = worktree ? this.store.once.revokeOsvWaiversByWorktree(worktree) : 0;
        if (byWorktree > 0) await this.broadcastGrantsChanged();
        return byBranch + byPr + byWorktree + byOsv;
      },
    };

    const { server, boundStat } = await bindGuardUnixServer(
      this.socketPath,
      MAX_CONNECTIONS,
      (socket) => attachGuardSocketReader(socket, this.activeSockets, protocolCtx),
    );
    this.boundStat = boundStat;
    if (this.closed || gen !== this.listenGeneration) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      this.unlinkOwnedSocket();
      return;
    }
    server.on("error", () => {});
    this.server = server;
  }

  private unlinkOwnedSocket(): void {
    const owned = this.boundStat;
    this.boundStat = null;
    unlinkOwnedGuardSocket(this.socketPath, owned);
  }

  private async stopListening(reason: string): Promise<void> {
    this.listenGeneration += 1;
    if (this.startPromise) {
      await this.startPromise.catch(() => {});
    }
    for (const entry of this.pending.values()) {
      this.finishPending(entry, "disconnected", {
        ok: false,
        denied: false,
        error: reason,
      });
    }
    this.pending.clear();
    for (const socket of this.activeSockets) socket.destroy();
    this.activeSockets.clear();
    const server = this.server;
    this.server = null;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    this.unlinkOwnedSocket();
  }

  /** Stops the socket listener without permanently closing the broker, so `start()` can re-enable it. */
  async stop(): Promise<void> {
    await this.stopListening("Host guards plugin disabled");
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stateFile.freeze();
    this.exceptionsSync?.close();
    this.unsubscribeSecrets?.();
    this.unsubscribeSecrets = null;
    this.store.once.clear();
    await this.stopListening("T3 Code server shutting down");
  }

  listPending(): ReadonlyArray<PendingGuardRequest> {
    return Array.from(this.pending.values(), (entry) => entry.request);
  }

  listActiveGrants(): Promise<ReadonlyArray<UnifiedActiveGrant>> {
    return this.store.listActiveGrants();
  }

  async revokeGrant(grantId: string, revokedVia = "t3-security-settings"): Promise<boolean> {
    const revoked = await this.store.revokeGrant(grantId, revokedVia);
    if (revoked) await this.broadcastGrantsChanged();
    return revoked;
  }

  async invalidateRepoBranch(repo: string, branch: string, reason = "pr-merged"): Promise<number> {
    const count = await this.store.invalidateRepoBranch(repo, branch, reason);
    if (count > 0) await this.broadcastGrantsChanged();
    return count;
  }

  async invalidateRepoPr(repo: string, prNumber: number, reason = "pr-merged"): Promise<number> {
    const count = await this.store.invalidateRepoPr(repo, prNumber, reason);
    if (count > 0) await this.broadcastGrantsChanged();
    return count;
  }

  subscribe(listener: (event: GuardBrokerEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  private emit(event: GuardBrokerEvent): void {
    this.stateFile.markDirty();
    for (const listener of this.subscribers) {
      try {
        listener(event);
      } catch {
        // isolate subscriber failures
      }
    }
  }

  private async broadcastGrantsChanged(): Promise<void> {
    this.stateFile.markDirty();
    if (this.closed || this.subscribers.size === 0) return;
    const grants = await this.store.listActiveGrants();
    this.emit({ type: "grants_changed", grants });
  }

  requestSystemOwnerApproval(input: SystemOwnerApprovalInput) {
    return enqueueSystemApproval(
      {
        pending: this.pending,
        store: this.store,
        maxPending: this.maxPending,
        isClosed: () => this.closed,
        isListening: () => this.listening,
        getDefaultRequestTimeoutMs: () => this.defaultRequestTimeoutMs,
        emit: (e) => this.emit(e),
        finishPending: (entry, dec, payload, r) => this.finishPending(entry, dec, payload, r),
      },
      input,
    );
  }

  recordOwnerDecisionAudit(input: {
    readonly guard: string;
    readonly command: ReadonlyArray<string>;
    readonly reason: string;
    readonly threadId?: string | undefined;
  }): void {
    const validated = validateGuardAndCommand(input.guard, input.command);
    this.store.recordEvent({
      ts: new Date().toISOString(),
      eventType: "approved",
      threadId: input.threadId ?? "",
      guard: validated.ok ? validated.guard : input.guard,
      scope: "once",
      argvSha256: validated.ok ? validated.digest : "",
      command: validated.ok ? validated.displayCommand : input.command,
      summary: (validated.ok ? validated.displayCommand : input.command).slice(0, 3).join(" "),
      reason: input.reason,
    });
  }

  bindSystemJob(input: {
    readonly jobId: string;
    readonly worktree: string;
    readonly branch: string;
  }) {
    return this.jobBindings.bindSystem(this.queueWorkerTrust.queueRoot, input);
  }

  dismissPending(requestId: string, reason = "dismissed"): boolean {
    const entry = this.pending.get(requestId);
    if (!entry || entry.settled) return false;
    this.finishPending(entry, "disconnected", { ok: false, denied: false, error: reason }, reason);
    return true;
  }

  resolveRequest(requestId: string, input: GuardResolveInput): GuardResolveResult {
    return resolveGuardRequest(
      {
        pending: this.pending,
        store: this.store,
        deployAuto: this.deployAuto,
        grantTtlMs: this.defaultGrantTtlMs,
        broadcastGrantsChanged: () => void this.broadcastGrantsChanged(),
        flushPendingSockets: (entry, decision, payload, reason) =>
          this.flushPendingSockets(entry, decision, payload, reason),
        finishPending: (entry, decision, payload, reason) =>
          this.finishPending(entry, decision, payload, reason),
      },
      requestId,
      input,
    );
  }

  readDeployAuto(): DeployAutoSnapshot {
    return readDeployAutoSnapshot(this.deployAuto, this.queueWorkerTrust.queueRoot);
  }

  setDeployAuto(input: SetAutoDeployInput): SetAutoDeployResult {
    return this.deployAuto.setEnabled(input);
  }

  readAuditTail(limit = 50): ReadonlyArray<Record<string, unknown>> {
    return this.store.readLegacyAudit(limit);
  }

  readCombinedAudit(limit = 50): Promise<ReadonlyArray<Record<string, unknown>>> {
    return this.store.readCombinedAudit(limit);
  }

  readCombinedAuditWithStats(limit = 50, nowMs?: number): Promise<GuardCombinedAuditResult> {
    return this.store.readCombinedAuditWithStats(limit, nowMs);
  }

  readExceptions(): { readonly path: string | null; readonly entries: unknown } {
    return readExceptionsFile(this.exceptionsPathsOverride);
  }

  toggleException(input: ExceptionToggleInput): ExceptionToggleWriteResult {
    const res = toggleExceptionInFile(input, this.exceptionsPathsOverride);
    if (res.ok) this.exceptionsSync?.schedule();
    return res;
  }

  listPlaybookRepos(nowMs: number): ReadonlyArray<string> {
    if (this.playbookDiscoveryRoots) {
      return readCachedPlaybookRepos(nowMs, this.playbookDiscoveryRoots);
    }
    if (this.exceptionsPathsOverride) return [];
    return readCachedPlaybookRepos(nowMs);
  }

  private finishPending(
    entry: PendingEntry,
    decision: PendingDecision,
    payload: Record<string, unknown>,
    reason = "",
  ): void {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    this.pending.delete(entry.request.requestId);
    if ((decision === "denied" || decision === "expired") && entry.request.threadId) {
      this.requestStatuses.record(
        entry.request.requestId,
        decision,
        reason,
        entry.request.threadId,
      );
    }
    this.flushPendingSockets(entry, decision, payload, reason);
  }

  private flushPendingSockets(
    entry: PendingEntry,
    decision: PendingDecision,
    payload: Record<string, unknown>,
    reason = "",
  ): void {
    flushPendingEntry(entry, decision, payload, reason, {
      emit: (event) => this.emit(event),
      notifyThread: this.notifyThread,
    });
  }
}

// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Server-owned 0600 Unix socket broker matching @t3tools/guard-protocol.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import type {
  SignDeployApprovalInput,
  SignDeployApprovalResult,
} from "@t3tools/guard-protocol/deploy-approval";
import type {
  GuardBrokerEvent,
  PendingGuardRequest,
  UnifiedActiveGrant,
} from "@t3tools/guard-protocol/protocol";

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
import { defaultQueueWorkerTrust, type QueueWorkerTrust } from "./GuardQueueWorker.ts";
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
  defaultGuardSocketPath,
  ensurePrivateParentDir,
  probeSocketAlive,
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
  private readonly playbookDiscoveryRoots: PlaybookDiscoveryRoots | undefined;
  private readonly store: GuardGrantStore;
  private readonly deployAuto: GuardDeployAutoStore;
  private readonly resolvePeerThreadId: (
    socket: NodeNet.Socket,
    platform: NodeJS.Platform,
  ) => Promise<PeerThreadResolution>;
  private readonly hasCustomResolver: boolean;
  private readonly queueWorkerTrust: QueueWorkerTrust;
  private readonly jobBindings = new GuardJobBindings();
  private readonly notifyThread: ((notice: GuardThreadNotice) => void) | undefined;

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
    this.playbookDiscoveryRoots = options.playbookDiscoveryRoots;
    this.store = new GuardGrantStore({
      maxPreapproved: options.maxPreapproved ?? MAX_PREAPPROVED_DEFAULT,
      signingStateDir: options.signingStateDir,
      bundlePersistence: options.bundlePersistence,
      secretGrants: options.secretGrants,
      auditLogPath: options.auditLogPath,
    });
    this.deployAuto = new GuardDeployAutoStore({
      signingStateDir: options.signingStateDir,
      filePath: options.deployAutoPath,
    });
    this.hasCustomResolver = options.resolvePeerThreadId !== undefined;
    this.queueWorkerTrust = options.queueWorkerTrust ?? defaultQueueWorkerTrust();
    this.notifyThread = options.notifyThread;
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
    try {
      const existing = NodeFS.lstatSync(this.socketPath);
      if (!existing.isSocket()) {
        throw new Error(`Refusing to replace non-socket path at ${this.socketPath}`);
      }
      const alive = await probeSocketAlive(this.socketPath);
      if (alive) {
        throw new Error(`Guard socket ${this.socketPath} is already owned by a live broker`);
      }
      if (this.closed || gen !== this.listenGeneration) return;
      const recheck = NodeFS.lstatSync(this.socketPath);
      if (recheck.isSocket() && recheck.dev === existing.dev && recheck.ino === existing.ino) {
        NodeFS.unlinkSync(this.socketPath);
      } else {
        throw new Error(`Guard socket ${this.socketPath} was replaced during startup`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    }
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
      onJobMerged: async ({ repo, branch, pr }) => {
        const byBranch = await this.invalidateRepoBranch(repo, branch, "pr-merged");
        const byPr = pr !== undefined ? await this.invalidateRepoPr(repo, pr, "pr-merged") : 0;
        return byBranch + byPr;
      },
    };

    const server = NodeNet.createServer((socket) =>
      attachGuardSocketReader(socket, this.activeSockets, protocolCtx),
    );
    server.maxConnections = MAX_CONNECTIONS;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        try {
          NodeFS.chmodSync(this.socketPath, 0o600);
          const st = NodeFS.lstatSync(this.socketPath);
          this.boundStat = { dev: st.dev, ino: st.ino };
        } catch {
          // best-effort; parent dir is 0700
        }
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });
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
    if (!owned) return;
    try {
      const st = NodeFS.lstatSync(this.socketPath);
      if (st.isSocket() && st.dev === owned.dev && st.ino === owned.ino) {
        NodeFS.unlinkSync(this.socketPath);
      }
    } catch {
      // ignore
    }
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
    this.unsubscribeSecrets?.();
    this.unsubscribeSecrets = null;
    this.store.clearOnceGrants();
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
    for (const listener of this.subscribers) {
      try {
        listener(event);
      } catch {
        // isolate subscriber failures
      }
    }
  }

  private async broadcastGrantsChanged(): Promise<void> {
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

  preapprove(input: {
    readonly guard: string;
    readonly command: ReadonlyArray<string>;
    readonly cwd: string;
    readonly reason?: string | undefined;
    readonly threadId?: string | undefined;
    readonly ttlMs?: number | undefined;
    readonly approvedVia?: string | undefined;
  }):
    | { readonly ok: true; readonly grantId: string; readonly expiresAt: string }
    | { readonly ok: false; readonly error: string } {
    if (!this.listening) return { ok: false, error: "guard grant broker is not listening" };
    return this.store.preapproveOnce({
      ...input,
      ttlMs: input.ttlMs ?? this.defaultGrantTtlMs,
    });
  }

  /** Mints an offline-verifiable Ed25519 owner deploy approval bound to repo, env, and commit SHA. */
  signDeployApproval(input: SignDeployApprovalInput): SignDeployApprovalResult {
    const signed = this.store.signDeployApproval(input);
    if (!signed.ok) return signed;
    const p = signed.envelope.payload;
    this.store.recordEvent({
      ts: p.approvedAt,
      eventType: "approved",
      grantId: p.approvalId,
      threadId: p.threadId,
      guard: "ship-queue-deploy",
      scope: "once",
      argvSha256: "",
      command: ["ship-queue", "deploy", p.repo, "--env", p.env, "--sha", p.commitSha],
      summary: `${p.repo} deploy ${p.env} ${p.commitSha.slice(0, 7)}`,
      reason: `deploy approved in T3 Code (${p.env})`,
    });
    return signed;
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
    return toggleExceptionInFile(input, this.exceptionsPathsOverride);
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
    if (decision === "denied" || decision === "expired") {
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

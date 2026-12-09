// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - Bounded NDJSON line framing and reply writes for GuardGrantBroker sockets.
import type * as NodeNet from "node:net";
import * as NodeStringDecoder from "node:string_decoder";

import { SYSTEM_OVERRIDE_SESSION } from "@t3tools/guard-protocol/protocol";
import type { StoredGuardBundleGrant } from "../persistence/GuardGrants.ts";
import type { PendingEntry, StoredOnceGrant } from "./GuardBrokerTypes.ts";
import type { GuardGrantStore } from "./GuardGrantStore.ts";

const MAX_LINE_BYTES = 64 * 1024;
const HEADER_TIMEOUT_MS = 5_000;

export function writeAndCloseSocket(
  socket: NodeNet.Socket,
  payload: Record<string, unknown>,
): void {
  if (socket.destroyed) return;
  const forceDestroy = setTimeout(() => {
    if (!socket.destroyed) socket.destroy();
  }, 250);
  forceDestroy.unref();
  socket.once("close", () => clearTimeout(forceDestroy));
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  try {
    socket.end(`${JSON.stringify(payload)}\n`, () => {
      if (!socket.destroyed) socket.destroy();
    });
  } catch {
    socket.destroy();
  }
}

export function attachGuardLineReader(
  socket: NodeNet.Socket,
  activeSockets: Set<NodeNet.Socket>,
  isClosed: () => boolean,
  onLine: (line: string) => Promise<void>,
): void {
  if (isClosed()) {
    socket.destroy();
    return;
  }
  activeSockets.add(socket);
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let buffer = "";
  let rawBytes = 0;
  let handled = false;
  const headerTimeout = setTimeout(() => {
    if (!handled) {
      handled = true;
      writeAndCloseSocket(socket, { ok: false, error: "request timeout" });
    }
  }, HEADER_TIMEOUT_MS);

  socket.on("error", () => clearTimeout(headerTimeout));
  socket.on("close", () => {
    clearTimeout(headerTimeout);
    activeSockets.delete(socket);
  });
  socket.on("data", (chunk: Buffer) => {
    if (handled) return;
    rawBytes += chunk.byteLength;
    if (rawBytes > MAX_LINE_BYTES) {
      handled = true;
      clearTimeout(headerTimeout);
      writeAndCloseSocket(socket, { ok: false, error: "request too large" });
      return;
    }
    buffer += decoder.write(chunk);
    const newlineIdx = buffer.indexOf("\n");
    if (newlineIdx === -1) return;
    handled = true;
    clearTimeout(headerTimeout);
    const line = buffer.slice(0, newlineIdx).trim();
    void onLine(line).catch(() => {
      writeAndCloseSocket(socket, { ok: false, error: "internal broker error" });
    });
  });
}

/** Tracks a waiting client socket on a pending request and cleans up deploy modals when the last waiter disconnects. */
export function attachPendingSocketClose(
  socket: NodeNet.Socket,
  targetEntry: PendingEntry,
  store: GuardGrantStore,
  finishPending: (
    entry: PendingEntry,
    decision: "approved" | "denied" | "expired" | "disconnected",
    payload: Record<string, unknown>,
    reason?: string,
  ) => void,
): void {
  targetEntry.sockets.add(socket);
  socket.once("close", () => {
    targetEntry.sockets.delete(socket);
    if (targetEntry.settled || targetEntry.sockets.size > 0) return;
    const req = targetEntry.request;
    store.recordEvent({
      ts: new Date().toISOString(),
      eventType: "disconnected",
      requestId: req.requestId,
      threadId: req.threadId,
      guard: req.guard,
      scope: req.bundleEligible && !req.deploy ? "bundle" : "once",
      argvSha256: req.argvSha256,
      command: req.command,
      summary: req.deploy
        ? `${req.deploy.repo} deploy ${req.deploy.sha.slice(0, 7)}`
        : (req.bundle?.summary ?? req.command.slice(0, 3).join(" ")),
      reason: "client socket closed while awaiting owner approval",
    });
    if (req.deploy || (!req.threadId && req.session === SYSTEM_OVERRIDE_SESSION)) {
      const disconnectMsg = req.deploy ? "deploy caller disconnected" : "caller disconnected";
      finishPending(
        targetEntry,
        "disconnected",
        { ok: false, denied: false, error: disconnectMsg },
        disconnectMsg,
      );
    }
  });
}

export function writeOnceGrantReply(input: {
  readonly socket: NodeNet.Socket;
  readonly store: GuardGrantStore;
  readonly key: string;
  readonly grant: StoredOnceGrant;
  readonly consume: boolean;
  readonly effectiveThreadId: string;
  readonly guard: string;
  readonly digest: string;
  readonly displayCommand: ReadonlyArray<string>;
}): void {
  const { socket, store, key, grant, consume, effectiveThreadId } = input;
  if (consume) {
    if (!grant.reusable) store.deleteOnce(key);
    store.recordEvent({
      ts: new Date().toISOString(),
      eventType: "used",
      grantId: grant.grantId,
      threadId: grant.threadId || effectiveThreadId,
      guard: input.guard,
      scope: "once",
      argvSha256: input.digest,
      command: input.displayCommand,
      summary: input.displayCommand.slice(0, 3).join(" "),
      reason: grant.reason,
    });
  }
  writeAndCloseSocket(socket, {
    ok: true,
    grant_id: grant.grantId,
    scope: "once",
    reason: grant.reason,
    approved_by: grant.approvedBy,
    ...(grant.approvedVia ? { approved_via: grant.approvedVia } : {}),
    thread_id: grant.threadId || effectiveThreadId,
  });
}

export function writeBundleGrantReply(input: {
  readonly socket: NodeNet.Socket;
  readonly store: GuardGrantStore;
  readonly grant: StoredGuardBundleGrant;
  readonly recordUse: boolean;
  readonly broadcastGrantsChanged: () => void;
  readonly effectiveThreadId: string;
  readonly guard: string;
  readonly digest: string;
  readonly displayCommand: ReadonlyArray<string>;
}): void {
  const { socket, store, grant, recordUse, broadcastGrantsChanged, effectiveThreadId } = input;
  const nowIso = new Date().toISOString();
  if (recordUse) {
    store.recordBundleUse(grant, nowIso, broadcastGrantsChanged);
    store.recordEvent({
      ts: nowIso,
      eventType: "used",
      grantId: grant.grantId,
      threadId: effectiveThreadId || grant.threadId,
      guard: input.guard,
      scope: "bundle",
      argvSha256: input.digest,
      command: input.displayCommand,
      summary: grant.summary,
      reason: grant.reason,
    });
  }
  writeAndCloseSocket(socket, {
    ok: true,
    grant_id: grant.grantId,
    scope: "bundle",
    reason: grant.reason,
    approved_by: "human",
    approved_via: grant.approvedVia,
    signature: grant.signature,
    thread_id: effectiveThreadId || grant.threadId,
  });
}

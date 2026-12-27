// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Wire protocol parsing, socket framing, O(n) newline reader, and atomic controller state persistence for PeerShipQueueProxy.
import * as NodeFS from "node:fs";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";

import {
  PEER_LINK_SHIP_QUEUE_CANCEL_ROUTE,
  PEER_LINK_SHIP_QUEUE_DEPLOY_ROUTE,
  PEER_LINK_SHIP_QUEUE_MAX_STATUS_RESPONSE_BYTES,
  PEER_LINK_SHIP_QUEUE_RESUME_ROUTE,
  PEER_LINK_SHIP_QUEUE_STATUS_ROUTE,
  PEER_LINK_SHIP_QUEUE_WATCH_ROUTE,
} from "@t3tools/contracts/peerLink";
import { parseShipQueueCiRunRequest } from "@t3tools/guard-protocol/ship-queue-ci-types";
import {
  SHIP_QUEUE_FORWARD_PROTOCOL_VERSION,
  type ShipQueueForwardRequest,
} from "@t3tools/guard-protocol/ship-queue-forward";

export const MAX_SMALL_RESPONSE_BYTES = 1024 * 1024;
const MAX_STREAM_LINE_BYTES = 4 * 1024 * 1024;

export interface ForwardTarget {
  readonly path: string;
  readonly body: Record<string, unknown>;
  readonly streaming: boolean;
  readonly maxBytes: number;
  readonly timeoutMs: number | null;
}

export function routeForNonSubmit(
  req: Exclude<
    ShipQueueForwardRequest,
    { readonly op: "probe" | "submit" | "ci_peers" | "ci_run" }
  >,
  shortTimeoutMs: number,
): ForwardTarget {
  switch (req.op) {
    case "status":
      return {
        path: PEER_LINK_SHIP_QUEUE_STATUS_ROUTE,
        body: { json: req.json, all: req.all, limit: req.limit, ids: req.ids },
        streaming: false,
        maxBytes: PEER_LINK_SHIP_QUEUE_MAX_STATUS_RESPONSE_BYTES,
        timeoutMs: shortTimeoutMs,
      };
    case "cancel":
      return {
        path: PEER_LINK_SHIP_QUEUE_CANCEL_ROUTE,
        body: { jobId: req.jobId },
        streaming: false,
        maxBytes: MAX_SMALL_RESPONSE_BYTES,
        timeoutMs: shortTimeoutMs,
      };
    case "watch":
      return {
        path: PEER_LINK_SHIP_QUEUE_WATCH_ROUTE,
        body: { jobId: req.jobId },
        streaming: true,
        maxBytes: 0,
        timeoutMs: null,
      };
    case "resume":
      return {
        path: PEER_LINK_SHIP_QUEUE_RESUME_ROUTE,
        body: { jobId: req.jobId, reason: req.reason, verb: req.verb },
        streaming: true,
        maxBytes: 0,
        timeoutMs: null,
      };
    case "deploy":
      return {
        path: PEER_LINK_SHIP_QUEUE_DEPLOY_ROUTE,
        body: {
          where: req.where,
          ...(req.env ? { env: req.env } : {}),
          ...(req.sha ? { sha: req.sha } : {}),
          ...(req.runId ? { runId: req.runId } : {}),
          ...(req.threadId ? { threadId: req.threadId } : {}),
          ...(req.actor ? { actor: req.actor } : {}),
          json: req.json,
        },
        streaming: true,
        maxBytes: 0,
        timeoutMs: null,
      };
  }
}

export async function readBoundedText(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string | null> {
  const reader = stream.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export function errorMessageFromBody(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (typeof parsed.stderr === "string" && parsed.stderr.trim()) {
      return parsed.stderr.trim().replace(/^ship-queue:\s*/i, "");
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
    if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // Plain text or empty body.
  }
  return `controller returned HTTP ${status}`;
}

export async function pumpNdjsonResponse(
  stream: ReadableStream<Uint8Array>,
  socket: NodeNet.Socket,
  signal: AbortSignal,
  options?: {
    readonly wrapNonControlAsStdout?: boolean | undefined;
    readonly idleTimeoutMs?: number | undefined;
  },
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  const onAbortStream = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) onAbortStream();
  else signal.addEventListener("abort", onAbortStream, { once: true });

  const idleTimeoutMs = options?.idleTimeoutMs;
  let idleTimedOut = false;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (!idleTimeoutMs || idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      void reader.cancel().catch(() => {});
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };
  resetIdleTimer();

  let carry = "";
  let sawExit = false;
  const wrapData = options?.wrapNonControlAsStdout === true;
  const handleLine = (line: string) => {
    if (!line) return;
    if (Buffer.byteLength(line, "utf8") > MAX_STREAM_LINE_BYTES) {
      throw new Error("stream line exceeded limit");
    }
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev.type === "exit") sawExit = true;
      if (wrapData && ev.type !== "exit" && ev.type !== "ping") {
        writeSocketEvent(socket, { type: "stdout", text: `${line}\n` });
      } else {
        writeSocketEvent(socket, ev);
      }
    } catch {
      // Ignore malformed line; missing exit frame reports error below.
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (idleTimedOut) {
        throw new Error("peer stream timed out while idle");
      }
      if (done) break;
      resetIdleTimer();
      const text = decoder.write(value);
      let start = 0;
      for (;;) {
        const nl = text.indexOf("\n", start);
        if (nl === -1) {
          carry += text.slice(start);
          if (Buffer.byteLength(carry, "utf8") > MAX_STREAM_LINE_BYTES) {
            throw new Error("stream line exceeded limit");
          }
          break;
        }
        const line = (carry + text.slice(start, nl)).trim();
        carry = "";
        start = nl + 1;
        handleLine(line);
      }
    }
    const rem = (carry + decoder.end()).trim();
    if (rem) handleLine(rem);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    signal.removeEventListener("abort", onAbortStream);
    reader.releaseLock();
  }
  if (!socket.destroyed && !signal.aborted) {
    if (sawExit) socket.end();
    else failSocketWithMessage(socket, "controller stream ended before command completed");
  }
}

export function writeControllerStateFile(
  statePath: string,
  controllerPeerId: string | null,
  selfEnvironmentId: string,
): void {
  const dir = NodePath.dirname(statePath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  const payload = `${JSON.stringify({ v: 1, controllerPeerId, selfEnvironmentId })}\n`;
  NodeFS.writeFileSync(tmpPath, payload, { mode: 0o600 });
  NodeFS.chmodSync(tmpPath, 0o600);
  NodeFS.renameSync(tmpPath, statePath);
}

export function writeSocketEvent(socket: NodeNet.Socket, event: Record<string, unknown>): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(event)}\n`);
  } catch {
    // Client disconnected.
  }
}

export function endSocketWithEvent(socket: NodeNet.Socket, event: Record<string, unknown>): void {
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
    socket.end(`${JSON.stringify(event)}\n`, () => {
      if (!socket.destroyed) socket.destroy();
    });
  } catch {
    socket.destroy();
  }
}

export function failSocketWithMessage(socket: NodeNet.Socket, message: string, code = 1): void {
  writeSocketEvent(socket, { type: "stderr", text: `ship-queue: ${message}\n` });
  endSocketWithEvent(socket, { type: "exit", code });
}

/**
 * Attaches an O(n) single-line NDJSON reader that scans only each newly received chunk for `\n`
 * and joins buffered chunks once when the line terminates.
 */
export function attachFirstLineReader(input: {
  readonly socket: NodeNet.Socket;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly onLine: (line: string) => void;
  readonly onError: (message: string) => void;
}): void {
  const { socket, maxBytes, timeoutMs, onLine, onError } = input;
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let handled = false;
  const timer = setTimeout(() => {
    if (handled) return;
    handled = true;
    onError("local forward request timed out");
  }, timeoutMs);
  timer.unref();

  socket.on("error", () => clearTimeout(timer));
  socket.on("close", () => clearTimeout(timer));
  socket.on("data", (chunk: Buffer) => {
    if (handled) return;
    const nl = chunk.indexOf(0x0a);
    if (nl === -1) {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        handled = true;
        clearTimeout(timer);
        chunks.length = 0;
        onError("forwarded request exceeds size limit");
        return;
      }
      chunks.push(chunk);
      return;
    }
    totalBytes += nl;
    if (totalBytes > maxBytes) {
      handled = true;
      clearTimeout(timer);
      chunks.length = 0;
      onError("forwarded request exceeds size limit");
      return;
    }
    handled = true;
    clearTimeout(timer);
    chunks.push(chunk.subarray(0, nl));
    const line = Buffer.concat(chunks, totalBytes).toString("utf8").trim();
    chunks.length = 0;
    onLine(line);
  });
}

export function parseForwardRequest(raw: string): ShipQueueForwardRequest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  if (rec.v !== SHIP_QUEUE_FORWARD_PROTOCOL_VERSION || typeof rec.op !== "string") return null;
  switch (rec.op) {
    case "probe":
      return { v: 1, op: "probe" };
    case "ci_peers":
      return { v: 1, op: "ci_peers" };
    case "ci_run": {
      if (typeof rec.environmentId !== "string" || !rec.environmentId.trim()) return null;
      const payload = parseShipQueueCiRunRequest(rec.payload);
      if (!payload) return null;
      return {
        v: 1,
        op: "ci_run",
        environmentId: rec.environmentId.trim(),
        payload,
      };
    }
    case "status":
      if (
        typeof rec.json !== "boolean" ||
        typeof rec.all !== "boolean" ||
        !Array.isArray(rec.ids) ||
        !rec.ids.every((id) => typeof id === "string")
      ) {
        return null;
      }
      if (
        rec.limit !== undefined &&
        (typeof rec.limit !== "number" || !Number.isInteger(rec.limit))
      ) {
        return null;
      }
      return {
        v: 1,
        op: "status",
        json: rec.json,
        all: rec.all,
        ...(rec.limit !== undefined ? { limit: rec.limit } : {}),
        ids: rec.ids,
      };
    case "watch":
    case "cancel":
      if (typeof rec.jobId !== "string") return null;
      return { v: 1, op: rec.op, jobId: rec.jobId };
    case "resume":
      if (typeof rec.jobId !== "string" || typeof rec.reason !== "string") return null;
      return {
        v: 1,
        op: "resume",
        jobId: rec.jobId,
        reason: rec.reason,
        ...(rec.verb === "override" || rec.verb === "resume" ? { verb: rec.verb } : {}),
      };
    case "deploy":
      if (typeof rec.where !== "string" || typeof rec.json !== "boolean") return null;
      return {
        v: 1,
        op: "deploy",
        where: rec.where,
        ...(typeof rec.env === "string" ? { env: rec.env } : {}),
        ...(typeof rec.sha === "string" ? { sha: rec.sha } : {}),
        ...(typeof rec.runId === "string" ? { runId: rec.runId } : {}),
        ...(typeof rec.threadId === "string" ? { threadId: rec.threadId } : {}),
        ...(typeof rec.actor === "string" ? { actor: rec.actor } : {}),
        json: rec.json,
      };
    case "submit": {
      const review = rec.review;
      if (
        typeof rec.repo !== "string" ||
        typeof rec.branch !== "string" ||
        typeof rec.headSha !== "string" ||
        typeof rec.title !== "string" ||
        typeof rec.body !== "string" ||
        typeof rec.noStart !== "boolean" ||
        typeof rec.skipPreflight !== "boolean" ||
        typeof rec.bundleBase64 !== "string" ||
        !review ||
        typeof review !== "object" ||
        Array.isArray(review)
      ) {
        return null;
      }
      const rev = review as Record<string, unknown>;
      if (
        (rev.source !== "file" && rev.source !== "thread" && rev.source !== "body") ||
        typeof rev.log !== "string"
      ) {
        return null;
      }
      return {
        v: 1,
        op: "submit",
        repo: rec.repo,
        branch: rec.branch,
        ...(typeof rec.baseBranch === "string" ? { baseBranch: rec.baseBranch } : {}),
        headSha: rec.headSha,
        title: rec.title,
        body: rec.body,
        review: {
          source: rev.source,
          log: rev.log,
          ...(typeof rev.threadId === "string" ? { threadId: rev.threadId } : {}),
        },
        ...(typeof rec.session === "string" ? { session: rec.session } : {}),
        noStart: rec.noStart,
        skipPreflight: rec.skipPreflight,
        bundleBase64: rec.bundleBase64,
      };
    }
    default:
      return null;
  }
}

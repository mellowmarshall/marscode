// oxlint-disable effecttsgo/global-timers -- Owner-only local Unix socket proxy forwarding ship-queue CLI commands over authenticated T3 PeerLink HTTP (no SSH).
import * as NodeNet from "node:net";
import * as NodeStringDecoder from "node:string_decoder";

import {
  PEER_LINK_SHIP_QUEUE_CANCEL_ROUTE,
  PEER_LINK_SHIP_QUEUE_DEPLOY_ROUTE,
  PEER_LINK_SHIP_QUEUE_MAX_STATUS_RESPONSE_BYTES,
  PEER_LINK_SHIP_QUEUE_RESUME_ROUTE,
  PEER_LINK_SHIP_QUEUE_STATUS_ROUTE,
  PEER_LINK_SHIP_QUEUE_SUBMIT_ROUTE,
  PEER_LINK_SHIP_QUEUE_WATCH_ROUTE,
} from "@t3tools/contracts/peerLink";
import {
  defaultShipQueueForwardSocketPath,
  SHIP_QUEUE_FORWARD_MAX_REQUEST_BYTES,
  SHIP_QUEUE_FORWARD_PROTOCOL_VERSION,
  type ShipQueueForwardRequest,
} from "@t3tools/guard-protocol/ship-queue-forward";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../config.ts";

import {
  defaultResolvePeerThreadId,
  type PeerThreadResolution,
} from "../devtools/GuardPeerIdentity.ts";
import {
  bindGuardUnixServer,
  ensurePrivateParentDir,
  removeStaleGuardSocket,
  unlinkOwnedGuardSocket,
} from "../devtools/GuardSocketPath.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";

const MAX_CONNECTIONS = 64;
const HEADER_TIMEOUT_MS = 30_000;
const SHORT_REQUEST_TIMEOUT_MS = 60_000;
const SUBMIT_REQUEST_TIMEOUT_MS = 180_000;
const MAX_SMALL_RESPONSE_BYTES = 1024 * 1024;
const MAX_STREAM_LINE_BYTES = 2 * 1024 * 1024;
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface PeerShipQueueProxyOptions {
  readonly socketPath?: string | undefined;
  readonly listen?: boolean | undefined;
  readonly resolvePeerThreadId?:
    | ((socket: NodeNet.Socket, platform: NodeJS.Platform) => Promise<PeerThreadResolution>)
    | undefined;
}

export class PeerShipQueueProxy extends Context.Service<
  PeerShipQueueProxy,
  {
    readonly socketPath: string | null;
  }
>()("t3/peer/PeerShipQueueProxy") {}

function writeEvent(socket: NodeNet.Socket, event: Record<string, unknown>): void {
  if (socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(event)}\n`);
  } catch {
    // Client disconnected.
  }
}

function endWithEvent(socket: NodeNet.Socket, event: Record<string, unknown>): void {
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

function failSocket(socket: NodeNet.Socket, message: string, code = 1): void {
  writeEvent(socket, { type: "stderr", text: `ship-queue: ${message}\n` });
  endWithEvent(socket, { type: "exit", code });
}

function parseForwardRequest(raw: string): ShipQueueForwardRequest | null {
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

async function readBoundedText(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<string | null> {
  const reader = stream.getReader();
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
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function errorMessageFromBody(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (typeof parsed.stderr === "string" && parsed.stderr.trim()) {
      return parsed.stderr.trim().replace(/^ship-queue:\s*/i, "");
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim();
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim();
    }
  } catch {
    // Plain text or empty body.
  }
  return `controller returned HTTP ${status}`;
}

const TEMP_DIR_PREFIXES = [
  "/tmp/",
  "/var/tmp/",
  "/private/tmp/",
  "/private/var/tmp/",
  "/var/folders/",
  "/private/var/folders/",
];

function shouldAutoStartProxy(
  path: Path.Path,
  config: Option.Option<ServerConfig.ServerConfig["Service"]>,
): boolean {
  if (Option.isNone(config)) return true;
  const baseDir = path.resolve(config.value.baseDir);
  if (TEMP_DIR_PREFIXES.some((prefix) => baseDir.startsWith(prefix))) {
    return false;
  }
  return config.value.devUrl === undefined;
}

const make = Effect.fn("PeerShipQueueProxy.make")(function* (
  options: PeerShipQueueProxyOptions = {},
) {
  const pathSvc = yield* Path.Path;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const autoStart =
    options.listen ??
    (options.socketPath !== undefined || shouldAutoStartProxy(pathSvc, serverConfig));
  if (!autoStart) {
    return PeerShipQueueProxy.of({ socketPath: null });
  }
  const links = yield* PeerLinks.PeerLinks;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const httpClient = yield* HttpClient.HttpClient;
  const platform = yield* HostProcess.Platform;
  const socketPath = options.socketPath ?? defaultShipQueueForwardSocketPath();
  const resolvePeerThreadId = options.resolvePeerThreadId ?? defaultResolvePeerThreadId;
  const services = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(services);

  let closed = false;
  const activeSockets = new Set<NodeNet.Socket>();

  const recordLinkHeaders = Effect.fn("PeerShipQueueProxy.recordLinkHeaders")(function* (
    peer: PeerLinks.ResolvedPeerLink,
    headers: Readonly<Record<string, string | undefined>>,
  ) {
    const nextExpiry = Option.filter(
      Option.flatMap(
        Option.fromNullishOr(headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
        DateTime.make,
      ),
      (expiresAt) => DateTime.isGreaterThan(expiresAt, peer.link.expiresAt),
    );
    if (Option.isSome(nextExpiry)) {
      yield* links
        .recordExpiry(peer.link.environmentId, nextExpiry.value)
        .pipe(Effect.ignoreCause({ log: true }));
    }
    yield* links
      .recordOutcome(peer.link.environmentId, { error: null })
      .pipe(Effect.ignoreCause({ log: true }));
  });

  const handleRequest = async (socket: NodeNet.Socket, req: ShipQueueForwardRequest) => {
    const [currentSettings, selfId] = await runPromise(
      Effect.all([settings.getSettings, environment.getEnvironmentId]),
    );
    const controllerPeerId = currentSettings.plugins.shipQueue.controllerPeerId ?? null;
    if (!controllerPeerId || controllerPeerId === selfId) {
      endWithEvent(socket, { type: "local" });
      return;
    }
    if (req.op === "probe") {
      endWithEvent(socket, { type: "remote", controllerPeerId });
      return;
    }

    const resolved = await runPromise(links.resolve(controllerPeerId).pipe(Effect.result));
    if (resolved._tag === "Failure") {
      failSocket(socket, resolved.failure.message);
      return;
    }
    const peer = resolved.success;
    if (peer.link.access !== "full-access") {
      failSocket(
        socket,
        `controller peer "${peer.link.label}" must be linked with full-access to forward ship-queue commands`,
      );
      return;
    }
    if (peer.capabilities.linkShipQueue !== true) {
      failSocket(
        socket,
        `controller peer "${peer.link.label}" does not support ship-queue forwarding; update T3 Code there`,
      );
      return;
    }

    const abortController = new AbortController();
    const onSocketClose = () => abortController.abort();
    socket.once("close", onSocketClose);

    const routeFor = (): {
      readonly path: string;
      readonly body: Record<string, unknown>;
      readonly streaming: boolean;
      readonly maxBytes: number;
      readonly timeoutMs: number | null;
    } | null => {
      switch (req.op) {
        case "status":
          return {
            path: PEER_LINK_SHIP_QUEUE_STATUS_ROUTE,
            body: { json: req.json, all: req.all, limit: req.limit, ids: req.ids },
            streaming: false,
            maxBytes: PEER_LINK_SHIP_QUEUE_MAX_STATUS_RESPONSE_BYTES,
            timeoutMs: SHORT_REQUEST_TIMEOUT_MS,
          };
        case "cancel":
          return {
            path: PEER_LINK_SHIP_QUEUE_CANCEL_ROUTE,
            body: { jobId: req.jobId },
            streaming: false,
            maxBytes: MAX_SMALL_RESPONSE_BYTES,
            timeoutMs: SHORT_REQUEST_TIMEOUT_MS,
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
        case "submit":
          return null;
      }
    };

    try {
      let target: NonNullable<ReturnType<typeof routeFor>>;
      if (req.op === "submit") {
        // Re-verify caller thread from Unix socket peer credentials; never trust CLI-supplied thread IDs.
        const peerThread = await resolvePeerThreadId(socket, platform);
        const verifiedThreadId =
          peerThread.verified && peerThread.threadId ? peerThread.threadId : undefined;
        target = {
          path: PEER_LINK_SHIP_QUEUE_SUBMIT_ROUTE,
          body: {
            repo: req.repo,
            branch: req.branch,
            ...(req.baseBranch ? { baseBranch: req.baseBranch } : {}),
            headSha: req.headSha,
            title: req.title,
            body: req.body,
            review: req.review,
            ...(req.session ? { session: req.session } : {}),
            ...(verifiedThreadId ? { threadId: verifiedThreadId } : {}),
            senderEnvironmentId: selfId,
            noStart: req.noStart,
            skipPreflight: req.skipPreflight,
            bundleBase64: req.bundleBase64,
          },
          streaming: false,
          maxBytes: MAX_SMALL_RESPONSE_BYTES,
          timeoutMs: SUBMIT_REQUEST_TIMEOUT_MS,
        };
      } else {
        const mapped = routeFor();
        if (!mapped) {
          failSocket(socket, "unsupported ship-queue forward operation", 64);
          return;
        }
        target = mapped;
      }

      const timeoutTimer =
        target.timeoutMs !== null
          ? setTimeout(() => abortController.abort(), target.timeoutMs)
          : null;
      timeoutTimer?.unref?.();

      try {
        const httpReq = HttpClientRequest.post(`${peer.url}${target.path}`).pipe(
          HttpClientRequest.bearerToken(peer.token),
          HttpClientRequest.setHeader("content-type", "application/json"),
          HttpClientRequest.setBody(HttpBody.text(JSON.stringify(target.body), "application/json")),
        );
        const outcome = await runPromise(
          Effect.scoped(
            httpClient.execute(httpReq).pipe(
              Effect.provideService(FetchHttpClient.RequestInit, {
                redirect: "manual",
                signal: abortController.signal,
              }),
              Effect.flatMap((response) =>
                Effect.gen(function* () {
                  if (response.status >= 300 && response.status < 400) {
                    yield* Effect.sync(() =>
                      failSocket(
                        socket,
                        `controller peer "${peer.link.label}" returned an unexpected redirect (HTTP ${response.status})`,
                      ),
                    );
                    return;
                  }
                  if (response.status === 401) {
                    yield* links
                      .recordOutcome(peer.link.environmentId, { error: "Peer link rejected" })
                      .pipe(Effect.ignoreCause({ log: true }));
                    yield* Effect.sync(() =>
                      failSocket(
                        socket,
                        `controller peer "${peer.link.label}" rejected the link token; link it again`,
                      ),
                    );
                    return;
                  }
                  if (response.status >= 400 || !target.streaming) {
                    const text = yield* Effect.promise(() =>
                      readBoundedText(
                        Stream.toReadableStream(response.stream),
                        Math.max(MAX_SMALL_RESPONSE_BYTES, target.maxBytes),
                      ),
                    );
                    if (text === null) {
                      yield* Effect.sync(() =>
                        failSocket(socket, "controller response exceeded size limit"),
                      );
                      return;
                    }
                    yield* recordLinkHeaders(peer, response.headers);
                    if (response.status >= 400) {
                      yield* Effect.sync(() =>
                        failSocket(socket, errorMessageFromBody(response.status, text)),
                      );
                      return;
                    }
                    const decoded = yield* decodeUnknownJson(text).pipe(Effect.option);
                    if (
                      Option.isNone(decoded) ||
                      !decoded.value ||
                      typeof decoded.value !== "object" ||
                      Array.isArray(decoded.value)
                    ) {
                      yield* Effect.sync(() =>
                        failSocket(socket, "controller returned invalid JSON response"),
                      );
                      return;
                    }
                    const parsed = decoded.value as Record<string, unknown>;
                    const stdout = typeof parsed.stdout === "string" ? parsed.stdout : "";
                    const stderr = typeof parsed.stderr === "string" ? parsed.stderr : "";
                    const exitCode =
                      typeof parsed.exitCode === "number" && Number.isInteger(parsed.exitCode)
                        ? parsed.exitCode
                        : 1;
                    if (stdout) writeEvent(socket, { type: "stdout", text: stdout });
                    if (stderr) writeEvent(socket, { type: "stderr", text: stderr });
                    endWithEvent(socket, { type: "exit", code: exitCode });
                    return;
                  }

                  yield* recordLinkHeaders(peer, response.headers);
                  yield* Effect.promise(async () => {
                    const reader = Stream.toReadableStream(response.stream).getReader();
                    const decoder = new NodeStringDecoder.StringDecoder("utf8");
                    let carry = "";
                    let sawExit = false;
                    const handleLine = (line: string) => {
                      if (!line) return;
                      try {
                        const ev = JSON.parse(line) as Record<string, unknown>;
                        if (ev.type === "exit") sawExit = true;
                        writeEvent(socket, ev);
                      } catch {
                        // Ignore malformed line; missing exit frame reports error below.
                      }
                    };
                    try {
                      for (;;) {
                        const { value, done } = await reader.read();
                        if (done) break;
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
                      reader.releaseLock();
                    }
                    if (!socket.destroyed) {
                      if (sawExit) {
                        socket.end();
                      } else {
                        failSocket(socket, "controller stream ended before command completed");
                      }
                    }
                  });
                }),
              ),
            ),
          ).pipe(Effect.result),
        );
        if (outcome._tag === "Failure" && !socket.destroyed) {
          const message = abortController.signal.aborted
            ? `timed out talking to controller peer "${peer.link.label}"`
            : `could not reach controller peer "${peer.link.label}"`;
          await runPromise(
            links
              .recordOutcome(peer.link.environmentId, { error: message })
              .pipe(Effect.ignoreCause({ log: true })),
          );
          failSocket(socket, message);
        }
      } finally {
        if (timeoutTimer) clearTimeout(timeoutTimer);
      }
    } finally {
      socket.removeListener("close", onSocketClose);
    }
  };

  yield* Effect.acquireRelease(
    Effect.promise(async () => {
      ensurePrivateParentDir(socketPath);
      await removeStaleGuardSocket(socketPath, () => closed);
      const { server, boundStat } = await bindGuardUnixServer(
        socketPath,
        MAX_CONNECTIONS,
        (socket) => {
          if (closed) {
            socket.destroy();
            return;
          }
          activeSockets.add(socket);
          const decoder = new NodeStringDecoder.StringDecoder("utf8");
          let buffer = "";
          let rawBytes = 0;
          let handled = false;
          const headerTimer = setTimeout(() => {
            if (!handled) {
              handled = true;
              failSocket(socket, "local forward request timed out");
            }
          }, HEADER_TIMEOUT_MS);
          headerTimer.unref();

          socket.on("error", () => clearTimeout(headerTimer));
          socket.on("close", () => {
            clearTimeout(headerTimer);
            activeSockets.delete(socket);
          });
          socket.on("data", (chunk: Buffer) => {
            if (handled) return;
            rawBytes += chunk.byteLength;
            if (rawBytes > SHIP_QUEUE_FORWARD_MAX_REQUEST_BYTES) {
              handled = true;
              clearTimeout(headerTimer);
              failSocket(socket, "forwarded request exceeds size limit");
              return;
            }
            buffer += decoder.write(chunk);
            const nl = buffer.indexOf("\n");
            if (nl === -1) return;
            handled = true;
            clearTimeout(headerTimer);
            const line = buffer.slice(0, nl).trim();
            const parsed = parseForwardRequest(line);
            if (!parsed) {
              failSocket(socket, "invalid ship-queue forward request", 64);
              return;
            }
            void handleRequest(socket, parsed).catch(() => {
              if (!socket.destroyed) failSocket(socket, "internal ship-queue forward error");
            });
          });
        },
      );
      return { server, boundStat };
    }),
    ({ server, boundStat }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            closed = true;
            for (const s of activeSockets) s.destroy();
            activeSockets.clear();
            server.close(() => {
              unlinkOwnedGuardSocket(socketPath, boundStat);
              resolve();
            });
          }),
      ),
  );

  return PeerShipQueueProxy.of({ socketPath });
});

export const makeProxyLayer = (options?: PeerShipQueueProxyOptions) =>
  Layer.effect(PeerShipQueueProxy, make(options));

export const layerProxy = makeProxyLayer();

import type * as NodeNet from "node:net";

import { PEER_LINK_SHIP_QUEUE_SUBMIT_ROUTE } from "@t3tools/contracts/peerLink";
import { defaultShipQueueForwardStatePath } from "@t3tools/guard-protocol/ship-queue-controller-state";
import {
  defaultShipQueueForwardSocketPath,
  SHIP_QUEUE_FORWARD_MAX_REQUEST_BYTES,
  type ShipQueueForwardRequest,
} from "@t3tools/guard-protocol/ship-queue-forward";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
import * as TrustedProviderRegistry from "../devtools/TrustedProviderRegistry.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { handleCiPeersProxyRequest, handleCiRunProxyRequest } from "./PeerShipQueueCiProxy.ts";
import {
  attachFirstLineReader,
  endSocketWithEvent,
  errorMessageFromBody,
  failSocketWithMessage,
  type ForwardTarget,
  MAX_SMALL_RESPONSE_BYTES,
  parseForwardRequest,
  pumpNdjsonResponse,
  readBoundedText,
  routeForNonSubmit,
  writeControllerStateFile,
  writeSocketEvent,
} from "./PeerShipQueueWire.ts";

const MAX_CONNECTIONS = 64;
const HEADER_TIMEOUT_MS = 30_000;
const DEFAULT_SHORT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_SUBMIT_REQUEST_TIMEOUT_MS = 180_000;
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface PeerShipQueueProxyOptions {
  readonly socketPath?: string | undefined;
  readonly statePath?: string | undefined;
  readonly listen?: boolean | undefined;
  readonly shortTimeoutMs?: number | undefined;
  readonly submitTimeoutMs?: number | undefined;
  readonly resolvePeerThreadId?:
    | ((socket: NodeNet.Socket, platform: NodeJS.Platform) => Promise<PeerThreadResolution>)
    | undefined;
}

class ProxyBindError extends Schema.TaggedError<ProxyBindError>()("ProxyBindError", {
  message: Schema.String,
}) {}

export class PeerShipQueueProxy extends Context.Service<
  PeerShipQueueProxy,
  {
    readonly socketPath: string | null;
    readonly subscribeActivity: (listener: () => void) => () => void;
  }
>()("t3/peer/PeerShipQueueProxy") {}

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
  if (TEMP_DIR_PREFIXES.some((prefix) => baseDir.startsWith(prefix))) return false;
  return config.value.devUrl === undefined;
}

const make = Effect.fn("PeerShipQueueProxy.make")(function* (
  options: PeerShipQueueProxyOptions = {},
) {
  const pathSvc = yield* Path.Path;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") {
    return PeerShipQueueProxy.of({ socketPath: null, subscribeActivity: () => () => {} });
  }
  const autoStart =
    options.listen ??
    (options.socketPath !== undefined || shouldAutoStartProxy(pathSvc, serverConfig));
  if (!autoStart) {
    return PeerShipQueueProxy.of({ socketPath: null, subscribeActivity: () => () => {} });
  }

  const links = yield* PeerLinks.PeerLinks;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const httpClient = yield* HttpClient.HttpClient;
  const trustedProviders = yield* TrustedProviderRegistry.TrustedProviderRegistry;
  const socketPath = options.socketPath ?? defaultShipQueueForwardSocketPath();
  const statePath =
    options.statePath ?? (options.socketPath ? undefined : defaultShipQueueForwardStatePath());
  const shortTimeoutMs = options.shortTimeoutMs ?? DEFAULT_SHORT_REQUEST_TIMEOUT_MS;
  const submitTimeoutMs = options.submitTimeoutMs ?? DEFAULT_SUBMIT_REQUEST_TIMEOUT_MS;
  const resolvePeerThreadId =
    options.resolvePeerThreadId ??
    ((socket, peerPlatform) =>
      defaultResolvePeerThreadId(socket, peerPlatform, trustedProviders.snapshotSharedProviders()));
  const services = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(services);

  let closed = false;
  const activeSockets = new Set<NodeNet.Socket>();
  const activityListeners = new Set<() => void>();
  const notifyActivity = () => {
    for (const listener of activityListeners) {
      try {
        listener();
      } catch {
        // isolate subscriber errors
      }
    }
  };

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
    if (req.op === "ci_peers") {
      await handleCiPeersProxyRequest(socket, { links, httpClient, runPromise, recordLinkHeaders });
      return;
    }
    if (req.op === "ci_run") {
      await handleCiRunProxyRequest(socket, req.environmentId, req.payload, {
        links,
        httpClient,
        runPromise,
        recordLinkHeaders,
      });
      return;
    }

    const [currentSettings, selfId] = await runPromise(
      Effect.all([settings.getSettings, environment.getEnvironmentId]),
    );
    const controllerPeerId = currentSettings.plugins.shipQueue.controllerPeerId ?? null;
    if (!controllerPeerId || controllerPeerId === selfId) {
      endSocketWithEvent(socket, { type: "local" });
      return;
    }
    if (req.op === "probe") {
      endSocketWithEvent(socket, { type: "remote", controllerPeerId });
      return;
    }

    const resolved = await runPromise(links.resolve(controllerPeerId).pipe(Effect.result));
    if (resolved._tag === "Failure") {
      failSocketWithMessage(socket, resolved.failure.message);
      return;
    }
    const peer = resolved.success;
    if (peer.link.access !== "full-access") {
      failSocketWithMessage(
        socket,
        `controller peer "${peer.link.label}" must be linked with full-access to forward ship-queue commands`,
      );
      return;
    }
    if (peer.capabilities.linkShipQueue !== true) {
      failSocketWithMessage(
        socket,
        `controller peer "${peer.link.label}" does not support ship-queue forwarding; update T3 Code there`,
      );
      return;
    }

    let target: ForwardTarget;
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
        timeoutMs: submitTimeoutMs,
      };
    } else {
      target = routeForNonSubmit(req, shortTimeoutMs);
    }

    const abortController = new AbortController();
    const bodyAbortController = new AbortController();
    let timedOut = false;
    const onSocketClose = () => {
      bodyAbortController.abort();
      abortController.abort();
    };
    if (socket.destroyed) onSocketClose();
    else socket.once("close", onSocketClose);

    try {
      const httpReq = HttpClientRequest.post(`${peer.url}${target.path}`).pipe(
        HttpClientRequest.bearerToken(peer.token),
        HttpClientRequest.setHeader("content-type", "application/json"),
        HttpClientRequest.setBody(HttpBody.text(JSON.stringify(target.body), "application/json")),
      );
      const execute = Effect.scoped(
        httpClient.execute(httpReq).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.flatMap((response) =>
            Effect.gen(function* () {
              if (response.status >= 300 && response.status < 400) {
                yield* Effect.sync(() =>
                  failSocketWithMessage(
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
                  failSocketWithMessage(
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
                    bodyAbortController.signal,
                  ),
                );
                if (text === null) {
                  yield* Effect.sync(() =>
                    failSocketWithMessage(socket, "controller response exceeded size limit"),
                  );
                  return;
                }
                yield* recordLinkHeaders(peer, response.headers);
                if (response.status >= 400) {
                  yield* Effect.sync(() =>
                    failSocketWithMessage(socket, errorMessageFromBody(response.status, text)),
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
                    failSocketWithMessage(socket, "controller returned invalid JSON response"),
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
                if (stdout) writeSocketEvent(socket, { type: "stdout", text: stdout });
                if (stderr) writeSocketEvent(socket, { type: "stderr", text: stderr });
                endSocketWithEvent(socket, { type: "exit", code: exitCode });
                return;
              }

              yield* recordLinkHeaders(peer, response.headers);
              yield* Effect.promise(() =>
                pumpNdjsonResponse(
                  Stream.toReadableStream(response.stream),
                  socket,
                  bodyAbortController.signal,
                ),
              );
            }),
          ),
        ),
      );
      const bounded =
        target.timeoutMs !== null
          ? execute.pipe(
              Effect.timeoutOrElse({
                duration: Duration.millis(target.timeoutMs),
                orElse: () =>
                  Effect.sync(() => {
                    timedOut = true;
                    bodyAbortController.abort();
                  }),
              }),
            )
          : execute;

      // Pass abortController.signal (client disconnect only) to runPromise so Effect interrupts
      // FetchHttpClient without turning Effect.timeoutOrElse into a rejected runPromise.
      let exit: Exit.Exit<void, unknown>;
      try {
        exit = await runPromise(Effect.exit(bounded), { signal: abortController.signal });
      } catch (err) {
        if (!abortController.signal.aborted && !socket.destroyed) throw err;
        return;
      }
      if (timedOut && !socket.destroyed) {
        const suffix =
          req.op === "submit"
            ? "; the controller may still finish queuing the job; check ship-queue status before resubmitting"
            : "";
        const message = `timed out talking to controller peer "${peer.link.label}"${suffix}`;
        await runPromise(
          links
            .recordOutcome(peer.link.environmentId, { error: message })
            .pipe(Effect.ignoreCause({ log: true })),
        );
        failSocketWithMessage(socket, message, 124);
      } else if (Exit.isFailure(exit) && !abortController.signal.aborted && !socket.destroyed) {
        const message = `could not reach controller peer "${peer.link.label}"`;
        await runPromise(
          links
            .recordOutcome(peer.link.environmentId, { error: message })
            .pipe(Effect.ignoreCause({ log: true })),
        );
        failSocketWithMessage(socket, message);
      }
    } finally {
      socket.removeListener("close", onSocketClose);
      if (req.op === "submit" || req.op === "cancel" || req.op === "resume") {
        notifyActivity();
      }
    }
  };

  const bound = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        ensurePrivateParentDir(socketPath);
        await removeStaleGuardSocket(socketPath, () => closed);
        return await bindGuardUnixServer(socketPath, MAX_CONNECTIONS, (socket) => {
          if (closed) {
            socket.destroy();
            return;
          }
          activeSockets.add(socket);
          socket.on("close", () => activeSockets.delete(socket));
          attachFirstLineReader({
            socket,
            maxBytes: SHIP_QUEUE_FORWARD_MAX_REQUEST_BYTES,
            timeoutMs: HEADER_TIMEOUT_MS,
            onError: (message) => failSocketWithMessage(socket, message),
            onLine: (line) => {
              const parsed = parseForwardRequest(line);
              if (!parsed) {
                failSocketWithMessage(socket, "invalid ship-queue forward request", 64);
                return;
              }
              void handleRequest(socket, parsed).catch(() => {
                if (!socket.destroyed) {
                  failSocketWithMessage(socket, "internal ship-queue forward error");
                }
              });
            },
          });
        });
      },
      catch: (error) =>
        new ProxyBindError({
          message: error instanceof Error ? error.message : String(error),
        }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "Failed to bind ship-queue forward proxy socket; continuing without forwarding",
          { socketPath, error: error.message },
        ).pipe(Effect.as(null)),
      ),
    ),
    (handle) => {
      if (handle === null) return Effect.void;
      return Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            closed = true;
            for (const s of activeSockets) s.destroy();
            activeSockets.clear();
            handle.server.close(() => {
              unlinkOwnedGuardSocket(socketPath, handle.boundStat);
              resolve();
            });
          }),
      );
    },
  );

  if (bound !== null && statePath !== undefined) {
    const selfId = yield* environment.getEnvironmentId;
    const syncState = (controllerPeerId: string | null) =>
      Effect.sync(() => {
        writeControllerStateFile(statePath, controllerPeerId, selfId);
      }).pipe(Effect.ignoreCause({ log: true }));
    const changes = yield* settings.subscribeChanges;
    const initial = yield* settings.getSettings;
    yield* syncState(initial.plugins.shipQueue.controllerPeerId ?? null);
    yield* Stream.runForEach(changes, (next) =>
      syncState(next.plugins.shipQueue.controllerPeerId ?? null),
    ).pipe(Effect.forkScoped);
  }

  return PeerShipQueueProxy.of({
    socketPath: bound === null ? null : socketPath,
    subscribeActivity: (listener) => {
      activityListeners.add(listener);
      return () => activityListeners.delete(listener);
    },
  });
});

export const makeProxyLayer = (options?: PeerShipQueueProxyOptions) =>
  Layer.effect(PeerShipQueueProxy, make(options));

export const layerProxy = makeProxyLayer();

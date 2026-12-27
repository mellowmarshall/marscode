// PeerLink proxy handlers for `ci_peers` (single-query discovery + bounded probes) and `ci_run` (NDJSON worktree CI execution).
import type * as NodeNet from "node:net";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PEER_LINK_SHIP_QUEUE_CI_PROBE_ROUTE,
  PEER_LINK_SHIP_QUEUE_CI_RUN_ROUTE,
} from "@t3tools/contracts/peerLink";
import type {
  ShipQueueCiPeerInfo,
  ShipQueueCiRunRequest,
} from "@t3tools/guard-protocol/ship-queue-ci-types";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type * as PeerLinks from "./PeerLinks.ts";
import {
  endSocketWithEvent,
  errorMessageFromBody,
  failSocketWithMessage,
  MAX_SMALL_RESPONSE_BYTES,
  pumpNdjsonResponse,
  readBoundedText,
  writeSocketEvent,
} from "./PeerShipQueueWire.ts";

const CI_RESOLVE_TIMEOUT_MS = 3_000;
const CI_PROBE_TIMEOUT_MS = 5_000;
const CI_RUN_IDLE_TIMEOUT_MS = 120_000;
const CI_PROBE_CONCURRENCY = 4;
const MAX_PROBE_RESPONSE_BYTES = 256 * 1024;
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface PeerCiProxyContext {
  readonly links: PeerLinks.PeerLinks["Service"];
  readonly httpClient: HttpClient.HttpClient;
  readonly runPromise: <A, E>(
    effect: Effect.Effect<A, E, never>,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<A>;
  readonly recordLinkHeaders: (
    peer: PeerLinks.ResolvedPeerLink,
    headers: Readonly<Record<string, string | undefined>>,
  ) => Effect.Effect<void>;
}

/**
 * Discovers all online `full-access` linked peers advertising `linkShipQueueCi` using ONE batched
 * `links.resolveAll` query and bounded parallel `ci-probe` calls.
 */
export async function handleCiPeersProxyRequest(
  socket: NodeNet.Socket,
  ctx: PeerCiProxyContext,
): Promise<void> {
  if (ctx.links.disabled !== undefined || !ctx.links.resolveAll) {
    writeSocketEvent(socket, { type: "stdout", text: JSON.stringify({ peers: [] }) });
    endSocketWithEvent(socket, { type: "exit", code: 0 });
    return;
  }
  const abortController = new AbortController();
  const onClose = () => abortController.abort();
  if (socket.destroyed) {
    onClose();
    return;
  }
  socket.once("close", onClose);

  try {
    const outcomes = await ctx.runPromise(
      ctx.links
        .resolveAll({
          access: "full-access",
          concurrency: CI_PROBE_CONCURRENCY,
          probeTimeoutMs: CI_RESOLVE_TIMEOUT_MS,
        })
        .pipe(Effect.orElseSucceed(() => [])),
      { signal: abortController.signal },
    );
    const eligible = outcomes.flatMap((o) =>
      o.ok && o.peer.capabilities.linkShipQueueCi === true ? [o.peer] : [],
    );

    const probed = await ctx.runPromise(
      Effect.forEach(
        eligible,
        (peer) => {
          const req = HttpClientRequest.post(
            `${peer.url}${PEER_LINK_SHIP_QUEUE_CI_PROBE_ROUTE}`,
          ).pipe(
            HttpClientRequest.bearerToken(peer.token),
            HttpClientRequest.setHeader("content-type", "application/json"),
            HttpClientRequest.setBody(HttpBody.text("{}", "application/json")),
          );
          return Effect.scoped(
            ctx.httpClient.execute(req).pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
              Effect.flatMap((response) =>
                Effect.gen(function* () {
                  if (response.status !== 200) return null;
                  const text = yield* Effect.promise(() =>
                    readBoundedText(
                      Stream.toReadableStream(response.stream),
                      MAX_PROBE_RESPONSE_BYTES,
                      abortController.signal,
                    ),
                  );
                  if (!text) return null;
                  yield* ctx.recordLinkHeaders(peer, response.headers);
                  const decoded = yield* decodeUnknownJson(text).pipe(Effect.option);
                  if (
                    Option.isNone(decoded) ||
                    !decoded.value ||
                    typeof decoded.value !== "object" ||
                    Array.isArray(decoded.value)
                  ) {
                    return null;
                  }
                  return {
                    ...(decoded.value as Record<string, unknown>),
                    environmentId: peer.link.environmentId,
                    label: peer.link.label,
                  } as unknown as ShipQueueCiPeerInfo;
                }),
              ),
            ),
          ).pipe(
            Effect.timeoutOption(Duration.millis(CI_PROBE_TIMEOUT_MS)),
            Effect.map(Option.getOrElse(() => null)),
            Effect.orElseSucceed(() => null),
          );
        },
        { concurrency: CI_PROBE_CONCURRENCY },
      ),
      { signal: abortController.signal },
    );

    const peers = probed.filter((p): p is ShipQueueCiPeerInfo => p !== null);
    writeSocketEvent(socket, { type: "stdout", text: JSON.stringify({ peers }) });
    endSocketWithEvent(socket, { type: "exit", code: 0 });
  } catch {
    if (!socket.destroyed) {
      writeSocketEvent(socket, { type: "stdout", text: JSON.stringify({ peers: [] }) });
      endSocketWithEvent(socket, { type: "exit", code: 0 });
    }
  } finally {
    socket.removeListener("close", onClose);
  }
}

/**
 * Streams a CI run request + git bundle to a specific linked `full-access` peer's `ci-run` endpoint,
 * forwarding NDJSON events back over the local Unix socket as `{ type: "stdout", text: "<json>\n" }`.
 */
export async function handleCiRunProxyRequest(
  socket: NodeNet.Socket,
  environmentId: string,
  payload: ShipQueueCiRunRequest,
  ctx: PeerCiProxyContext,
): Promise<void> {
  const resolved = await ctx.runPromise(
    ctx.links.resolve(EnvironmentId.make(environmentId)).pipe(Effect.result),
  );
  if (resolved._tag === "Failure") {
    failSocketWithMessage(socket, resolved.failure.message);
    return;
  }
  const peer = resolved.success;
  if (peer.link.access !== "full-access") {
    failSocketWithMessage(
      socket,
      `peer "${peer.link.label}" must be linked with full-access to run CI`,
    );
    return;
  }
  if (peer.capabilities.linkShipQueueCi !== true) {
    failSocketWithMessage(
      socket,
      `peer "${peer.link.label}" does not advertise linkShipQueueCi; update T3 Code there`,
    );
    return;
  }

  const abortController = new AbortController();
  const bodyAbortController = new AbortController();
  const onSocketClose = () => {
    bodyAbortController.abort();
    abortController.abort();
  };
  if (socket.destroyed) {
    onSocketClose();
    return;
  }
  socket.once("close", onSocketClose);

  try {
    const httpReq = HttpClientRequest.post(`${peer.url}${PEER_LINK_SHIP_QUEUE_CI_RUN_ROUTE}`).pipe(
      HttpClientRequest.bearerToken(peer.token),
      HttpClientRequest.setHeader("content-type", "application/json"),
      HttpClientRequest.setBody(HttpBody.text(JSON.stringify(payload), "application/json")),
    );
    const execute = Effect.scoped(
      ctx.httpClient.execute(httpReq).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            if (response.status >= 300 && response.status < 400) {
              yield* Effect.sync(() =>
                failSocketWithMessage(
                  socket,
                  `peer "${peer.link.label}" returned an unexpected redirect (HTTP ${response.status})`,
                ),
              );
              return;
            }
            if (response.status === 401) {
              yield* ctx.links
                .recordOutcome(peer.link.environmentId, { error: "Peer link rejected" })
                .pipe(Effect.ignoreCause({ log: true }));
              yield* Effect.sync(() =>
                failSocketWithMessage(
                  socket,
                  `peer "${peer.link.label}" rejected the link token; link it again`,
                ),
              );
              return;
            }
            if (response.status >= 400) {
              const text = yield* Effect.promise(() =>
                readBoundedText(
                  Stream.toReadableStream(response.stream),
                  MAX_SMALL_RESPONSE_BYTES,
                  bodyAbortController.signal,
                ),
              );
              yield* ctx.recordLinkHeaders(peer, response.headers);
              yield* Effect.sync(() =>
                failSocketWithMessage(socket, errorMessageFromBody(response.status, text ?? "")),
              );
              return;
            }

            yield* ctx.recordLinkHeaders(peer, response.headers);
            yield* Effect.promise(() =>
              pumpNdjsonResponse(
                Stream.toReadableStream(response.stream),
                socket,
                bodyAbortController.signal,
                { wrapNonControlAsStdout: true, idleTimeoutMs: CI_RUN_IDLE_TIMEOUT_MS },
              ),
            );
          }),
        ),
      ),
    );
    let exit: Exit.Exit<void, unknown>;
    try {
      exit = await ctx.runPromise(Effect.exit(execute), { signal: abortController.signal });
    } catch (err) {
      if (!abortController.signal.aborted && !socket.destroyed) throw err;
      return;
    }
    if (Exit.isFailure(exit) && !abortController.signal.aborted && !socket.destroyed) {
      failSocketWithMessage(socket, `could not reach CI peer "${peer.link.label}"`);
    }
  } finally {
    socket.removeListener("close", onSocketClose);
  }
}

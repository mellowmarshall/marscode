import { PEER_LINK_SHIP_QUEUE_LOG_ROUTE } from "@t3tools/contracts/peerLink";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import type * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type * as PeerLinks from "./PeerLinks.ts";
import { readBoundedText } from "./PeerShipQueueWire.ts";

const CONTROLLER_HTTP_TIMEOUT_MS = 10_000;
const MAX_LOG_RESPONSE_BYTES = 2 * 1024 * 1024;
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export type ControllerJsonResponse = {
  readonly ok: boolean;
  readonly status: number;
  readonly data: Record<string, unknown> | null;
};

export type RemoteShipJobDetailResult =
  | { readonly mode: "local" }
  | {
      readonly mode: "remote";
      readonly logState: "attached" | "no_output" | "unreadable";
      readonly logTail: ReadonlyArray<string>;
    };

export const isRemoteShipQueueConfigured = Effect.fn(
  "PeerShipQueueSpokeClient.isRemoteShipQueueConfigured",
)(function* (input: {
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly environment: ServerEnvironment.ServerEnvironment["Service"];
}): Effect.fn.Return<boolean> {
  const [currentSettings, selfId] = yield* Effect.all([
    input.settings.getSettings.pipe(Effect.orElseSucceed(() => null)),
    input.environment.getEnvironmentId,
  ]);
  const controllerPeerId = currentSettings?.plugins.shipQueue.enabled
    ? (currentSettings.plugins.shipQueue.controllerPeerId ?? null)
    : null;
  return Boolean(controllerPeerId && controllerPeerId !== selfId);
});

const recordPeerLinkResponse = Effect.fn("PeerShipQueueSpokeClient.recordPeerLinkResponse")(
  function* (
    links: PeerLinks.PeerLinks["Service"] | undefined,
    peer: PeerLinks.ResolvedPeerLink,
    headers: Readonly<Record<string, string | undefined>>,
  ) {
    if (!links) return;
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
  },
);

export const postControllerJson = Effect.fn("PeerShipQueueSpokeClient.postControllerJson")(
  function* (input: {
    readonly httpClient: HttpClient.HttpClient;
    readonly links?: PeerLinks.PeerLinks["Service"] | undefined;
    readonly peer: PeerLinks.ResolvedPeerLink;
    readonly path: string;
    readonly body: Record<string, unknown>;
    readonly maxBytes: number;
    readonly timeoutMs?: number | undefined;
  }): Effect.fn.Return<ControllerJsonResponse> {
    const req = HttpClientRequest.post(`${input.peer.url}${input.path}`).pipe(
      HttpClientRequest.bearerToken(input.peer.token),
      HttpClientRequest.setHeader("content-type", "application/json"),
      HttpClientRequest.setBody(HttpBody.jsonUnsafe(input.body)),
    );
    const run = Effect.scoped(
      input.httpClient.execute(req).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            if (response.status >= 300 && response.status < 400) {
              return { ok: false, status: response.status, data: null };
            }
            if (response.status >= 200 && response.status < 300) {
              yield* recordPeerLinkResponse(input.links, input.peer, response.headers);
            }
            const text = yield* Effect.promise((fiberSignal) =>
              readBoundedText(
                Stream.toReadableStream(response.stream),
                input.maxBytes,
                fiberSignal,
              ),
            );
            if (text === null) return { ok: false, status: response.status, data: null };
            const decoded = yield* decodeUnknownJson(text).pipe(Effect.option);
            if (
              Option.isNone(decoded) ||
              !decoded.value ||
              typeof decoded.value !== "object" ||
              Array.isArray(decoded.value)
            ) {
              return { ok: false, status: response.status, data: null };
            }
            return {
              ok: response.status >= 200 && response.status < 300,
              status: response.status,
              data: decoded.value as Record<string, unknown>,
            };
          }),
        ),
        Effect.timeout(Duration.millis(input.timeoutMs ?? CONTROLLER_HTTP_TIMEOUT_MS)),
      ),
    );
    return yield* run.pipe(
      Effect.catch(() =>
        Effect.gen(function* () {
          if (input.links) {
            yield* input.links
              .recordOutcome(input.peer.link.environmentId, {
                error: "Ship Queue controller request failed",
              })
              .pipe(Effect.ignoreCause({ log: true }));
          }
          return { ok: false, status: 0, data: null };
        }),
      ),
    );
  },
);

/**
 * Fetches a remote controller ship-queue job's redacted log tail when this host is a configured spoke.
 * Returns `{ mode: "local" }` only when no remote controller is configured so transient remote
 * failures never fall back to an unrelated local job with the same numeric ID.
 */
export const fetchRemoteShipQueueLog = Effect.fn("PeerShipQueueSpokeClient.fetchRemoteLog")(
  function* (input: {
    readonly jobId: string;
    readonly includeLive: boolean;
    readonly links: PeerLinks.PeerLinks["Service"];
    readonly settings: ServerSettings.ServerSettingsService["Service"];
    readonly environment: ServerEnvironment.ServerEnvironment["Service"];
    readonly httpClient: HttpClient.HttpClient;
  }): Effect.fn.Return<RemoteShipJobDetailResult> {
    const [currentSettings, selfId] = yield* Effect.all([
      input.settings.getSettings.pipe(Effect.orElseSucceed(() => null)),
      input.environment.getEnvironmentId,
    ]);
    const controllerPeerId = currentSettings?.plugins.shipQueue.enabled
      ? (currentSettings.plugins.shipQueue.controllerPeerId ?? null)
      : null;
    if (!controllerPeerId || controllerPeerId === selfId) return { mode: "local" };
    const peerOpt = yield* input.links.resolve(controllerPeerId).pipe(Effect.option);
    if (Option.isNone(peerOpt)) {
      return { mode: "remote", logState: "unreadable", logTail: [] };
    }
    const peer = peerOpt.value;
    if (peer.link.access !== "full-access" || peer.capabilities.linkShipQueue !== true) {
      return { mode: "remote", logState: "unreadable", logTail: [] };
    }
    const res = yield* postControllerJson({
      httpClient: input.httpClient,
      links: input.links,
      peer,
      path: PEER_LINK_SHIP_QUEUE_LOG_ROUTE,
      body: { jobId: input.jobId, includeLive: input.includeLive },
      maxBytes: MAX_LOG_RESPONSE_BYTES,
      timeoutMs: 5_000,
    });
    if (!res.ok || !res.data) {
      return { mode: "remote", logState: "unreadable", logTail: [] };
    }
    const rawState = res.data.logState;
    const logTail = res.data.logTail;
    if (
      (rawState !== "attached" && rawState !== "no_output" && rawState !== "unreadable") ||
      !Array.isArray(logTail) ||
      !logTail.every((line) => typeof line === "string")
    ) {
      return { mode: "remote", logState: "unreadable", logTail: [] };
    }
    const logState: "attached" | "no_output" | "unreadable" = rawState;
    return { mode: "remote", logState, logTail: logTail as ReadonlyArray<string> };
  },
);

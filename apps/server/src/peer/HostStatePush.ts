import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import type {
  HostStateSnapshot,
  PeerLinkHostStateSyncResponse,
} from "@t3tools/contracts/hostState";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type * as PeerLinks from "./PeerLinks.ts";
import type { HostStateStore } from "./HostStateStore.ts";

const HOST_STATE_SYNC_TIMEOUT = Duration.seconds(30);

const HostStateSyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLink)
  .annotateMerge(EnvironmentHttpApi.annotations);

function recordStatusPreservingLastGood(
  store: HostStateStore,
  environmentId: EnvironmentId,
  label: string,
  status: "pending" | "error" | "unsupported",
  lastError: string,
): void {
  const prev = store.getPeerReport(environmentId);
  store.recordPeerReport({
    environmentId,
    label,
    status,
    lastSyncedAtMs: prev?.lastSyncedAtMs ?? null,
    lastError,
    ...(prev?.summary !== undefined ? { summary: prev.summary } : {}),
  });
}

export const pushHostStateToPeer = Effect.fn("HostStatePush.pushHostStateToPeer")(
  function* (input: {
    readonly resolvedOutcome: PeerLinks.ResolvedPeerLinkOutcome;
    readonly snapshot: HostStateSnapshot;
    readonly links: PeerLinks.PeerLinks["Service"];
    readonly httpClient: HttpClient.HttpClient;
    readonly store: HostStateStore;
    readonly markPending: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly clearPending: (environmentId: EnvironmentId) => Effect.Effect<void>;
  }) {
    const { resolvedOutcome, snapshot, links, httpClient, store, markPending, clearPending } =
      input;
    if (!resolvedOutcome.ok) {
      const { link, error } = resolvedOutcome;
      if (link.access !== "full-access") {
        yield* clearPending(link.environmentId);
        store.removePeerReport(link.environmentId);
        return;
      }
      if (error.reason === "unreachable") {
        yield* markPending(link.environmentId);
        recordStatusPreservingLastGood(
          store,
          link.environmentId,
          link.label,
          "pending",
          error.message,
        );
      } else {
        yield* clearPending(link.environmentId);
        recordStatusPreservingLastGood(
          store,
          link.environmentId,
          link.label,
          "error",
          error.message,
        );
      }
      return;
    }

    const peer = resolvedOutcome.peer;
    const environmentId = peer.link.environmentId;
    const peerLabel = peer.link.label;
    if (peer.link.access !== "full-access") {
      yield* clearPending(environmentId);
      store.removePeerReport(environmentId);
      return;
    }
    if (peer.capabilities.linkHostStateSync !== true) {
      yield* clearPending(environmentId);
      recordStatusPreservingLastGood(
        store,
        environmentId,
        peerLabel,
        "unsupported",
        "Peer does not advertise linkHostStateSync yet",
      );
      return;
    }

    let responseStatus: number | undefined;
    const observedHttpClient = HttpClient.transform(
      httpClient.pipe(
        HttpClient.tap((response) => {
          responseStatus = response.status;
          return Option.match(
            Option.filter(
              Option.flatMap(
                Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
                DateTime.make,
              ),
              (expiresAt) => DateTime.isGreaterThan(expiresAt, peer.link.expiresAt),
            ),
            {
              onNone: () => Effect.void,
              onSome: (expiresAt) =>
                links
                  .recordExpiry(environmentId, expiresAt)
                  .pipe(Effect.ignoreCause({ log: true })),
            },
          );
        }),
      ),
      (response) =>
        response.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
    );

    const api = yield* HttpApiClient.make(HostStateSyncApi, { baseUrl: peer.url }).pipe(
      Effect.provideService(HttpClient.HttpClient, observedHttpClient),
    );
    const nowMs = yield* Clock.currentTimeMillis;
    const responseOpt = yield* api.peerLink
      .hostStateSync({
        headers: { authorization: `Bearer ${peer.token}` },
        payload: { snapshot },
      })
      .pipe(
        Effect.timeout(HOST_STATE_SYNC_TIMEOUT),
        Effect.asSome,
        Effect.catchCause((cause) =>
          (responseStatus !== undefined && responseStatus >= 400
            ? Effect.logWarning("Peer host state sync rejected by peer", {
                environmentId,
                status: responseStatus,
              })
            : Effect.logDebug("Peer host state sync skipped", {
                environmentId,
                cause,
              })
          ).pipe(Effect.as(Option.none<PeerLinkHostStateSyncResponse>())),
        ),
      );

    if (Option.isSome(responseOpt)) {
      yield* clearPending(environmentId);
      store.recordPeerReport({
        environmentId,
        label: peerLabel,
        status: "ok",
        lastSyncedAtMs: nowMs,
        summary: responseOpt.value.summary,
      });
      return;
    }

    const permanentClientRejection =
      responseStatus !== undefined &&
      responseStatus >= 400 &&
      responseStatus < 500 &&
      responseStatus !== 408 &&
      responseStatus !== 429;
    if (permanentClientRejection) {
      yield* clearPending(environmentId);
      recordStatusPreservingLastGood(
        store,
        environmentId,
        peerLabel,
        "error",
        `HTTP ${String(responseStatus)}`,
      );
    } else {
      yield* markPending(environmentId);
      recordStatusPreservingLastGood(
        store,
        environmentId,
        peerLabel,
        "pending",
        responseStatus !== undefined ? `HTTP ${String(responseStatus)}` : "Request failed",
      );
    }
  },
);

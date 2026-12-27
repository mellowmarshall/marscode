// Authenticated PeerLink HTTP routes allowing ANY linked full-access machine (controller or spoke) to act as a ship-queue CI worker.
import {
  PEER_LINK_SHIP_QUEUE_CI_PROBE_ROUTE,
  PEER_LINK_SHIP_QUEUE_CI_RUN_ROUTE,
  PEER_LINK_SHIP_QUEUE_MAX_CI_RUN_BODY_BYTES,
} from "@t3tools/contracts/peerLink";
import {
  parseShipQueueCiRunRequest,
  type ShipQueueCiRunStreamEvent,
} from "@t3tools/guard-protocol/ship-queue-ci-types";
import type * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as PeerShipQueueReceiver from "./PeerShipQueueReceiver.ts";

const NO_STORE = { "cache-control": "no-store" };
const ACCESS_RECHECK_INTERVAL = Duration.seconds(30);

export interface PeerCiHttpHelpers {
  readonly readJsonObject: (
    maxBytes: number,
  ) => Effect.Effect<
    HttpServerResponse.HttpServerResponse | Record<string, unknown>,
    never,
    HttpServerRequest.HttpServerRequest
  >;
  readonly jsonError: (status: number, error: string) => HttpServerResponse.HttpServerResponse;
  readonly withLinkExpiry: (
    response: HttpServerResponse.HttpServerResponse,
    linkExpiresAt: DateTime.Utc | undefined,
  ) => HttpServerResponse.HttpServerResponse;
  readonly ndjsonStreamResponse: (input: {
    readonly linkExpiresAt: DateTime.Utc | undefined;
    readonly abortOnClose: boolean;
    readonly revoked?: Effect.Effect<unknown, never> | undefined;
    readonly run: (
      write: (event: ShipQueueCiRunStreamEvent) => void,
      signal: AbortSignal,
    ) => Promise<void>;
  }) => HttpServerResponse.HttpServerResponse;
}

/**
 * Admits full-access peer links for CI worker routes on BOTH controllers and spokes
 * (unlike controller-only submit/status forwarding, spokes ARE eligible CI workers).
 */
const admitFullAccessCiWorkerLink = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) {
    return HttpServerResponse.jsonUnsafe(
      { error: "This route does not accept browser requests." },
      { status: 403, headers: NO_STORE },
    );
  }
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const verify = auth.authenticateMcpClient(request).pipe(Effect.option);
  const client = yield* verify;
  if (client._tag === "None") {
    return HttpServerResponse.jsonUnsafe(
      { error: "Only a linked environment's session is accepted here." },
      { status: 401, headers: NO_STORE },
    );
  }
  if (!client.value.peerLink) {
    return HttpServerResponse.jsonUnsafe(
      { error: "Only a peer link session is accepted here." },
      { status: 403, headers: NO_STORE },
    );
  }
  if (settings.managedPolicy?.limits?.linkedEnvironments === false) {
    return HttpServerResponse.jsonUnsafe(
      { error: "Linked environments are disabled by policy." },
      { status: 403, headers: NO_STORE },
    );
  }
  const maxRuntimeMode = settings.managedPolicy?.limits?.maxRuntimeMode;
  if (
    client.value.access !== "full-access" ||
    (maxRuntimeMode !== undefined && maxRuntimeMode !== "full-access")
  ) {
    return HttpServerResponse.jsonUnsafe(
      { error: "Only a full-access peer link may run CI on this host." },
      { status: 403, headers: NO_STORE },
    );
  }
  const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
  if (current === null) {
    return HttpServerResponse.jsonUnsafe(
      { error: "Ship Queue settings are unavailable on this host." },
      { status: 503, headers: NO_STORE },
    );
  }
  if (!current.plugins.shipQueue.enabled) {
    return HttpServerResponse.jsonUnsafe(
      { error: "Ship Queue is disabled on this host." },
      { status: 503, headers: NO_STORE },
    );
  }
  return {
    caller: client.value,
    linkExpiresAt: client.value.linkExpiresAt,
    revoked: verify.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(ACCESS_RECHECK_INTERVAL),
        until: (cur) => cur._tag === "None",
      }),
    ),
  };
});

export function makePeerCiWorkerRoutes(
  receiver: PeerShipQueueReceiver.PeerShipQueueReceiver["Service"],
  helpers: PeerCiHttpHelpers,
) {
  const ciProbeRoute = HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_CI_PROBE_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitFullAccessCiWorkerLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const envOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
      const descriptor = envOpt._tag === "Some" ? yield* envOpt.value.getDescriptor : null;
      const info = yield* Effect.tryPromise({
        try: () =>
          receiver.ciProbe({
            environmentId: descriptor?.environmentId ?? "local",
            label: descriptor?.label ?? "Local",
          }),
        catch: (err) => (err instanceof Error ? err.message : String(err)),
      }).pipe(Effect.result);
      if (info._tag === "Failure") {
        return helpers.withLinkExpiry(
          helpers.jsonError(503, `Peer CI worker configuration invalid: ${info.failure}`),
          admitted.linkExpiresAt,
        );
      }
      return helpers.withLinkExpiry(
        HttpServerResponse.jsonUnsafe(info.success, { status: 200, headers: NO_STORE }),
        admitted.linkExpiresAt,
      );
    }),
  );

  const ciRunRoute = HttpRouter.add(
    "POST",
    PEER_LINK_SHIP_QUEUE_CI_RUN_ROUTE,
    Effect.gen(function* () {
      const admitted = yield* admitFullAccessCiWorkerLink;
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
      const body = yield* helpers.readJsonObject(PEER_LINK_SHIP_QUEUE_MAX_CI_RUN_BODY_BYTES);
      if (HttpServerResponse.isHttpServerResponse(body)) return body;
      const parsed = parseShipQueueCiRunRequest(body);
      if (!parsed) {
        return helpers.withLinkExpiry(
          helpers.jsonError(400, "Invalid PeerLink CI run payload."),
          admitted.linkExpiresAt,
        );
      }
      return helpers.ndjsonStreamResponse({
        linkExpiresAt: admitted.linkExpiresAt,
        abortOnClose: true,
        revoked: admitted.revoked,
        run: (write, signal) => receiver.ciRun(parsed, write, signal),
      });
    }),
  );

  return Layer.mergeAll(ciProbeRoute, ciRunRoute);
}

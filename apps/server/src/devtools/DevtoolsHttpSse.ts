// SSE route dispatcher for `/api/devtools/*` event streams with plugin abort gates and session invalidation.
import {
  AuthAccessWriteScope,
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";

import {
  authenticateMediaRequest,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import {
  checkDevtoolsPluginRoute,
  filterEnabledMuxTopics,
  pluginDisabledResponse,
  type PluginStreamAbortGate,
} from "../plugins/PluginGate.ts";
import * as DevtoolsEventMux from "./DevtoolsEventMux.ts";
import {
  isPeerOrMcpSubject,
  jsonResponse,
  webStreamToSseResponse,
  type SseLimiter,
} from "./DevtoolsHttpContext.ts";
import { isAllowedFleetPath } from "./fleet/FleetRoutePolicy.ts";
import type { NativeFleetService } from "./fleet/NativeFleetService.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import type * as JobRegistry from "./jobs/JobRegistry.ts";
import { MRP_EVENTS_PATH, resolveMrpEventStream } from "./mrp/DevtoolsMrpRoutes.ts";
import { createShipQueueEventStream } from "./ShipQueueEventStream.ts";

function buildDevdeckEventPath(incoming: URLSearchParams): string {
  const forward = new URLSearchParams();
  for (const key of ["panels", "passive", "delta", "node"]) {
    const val = incoming.get(key);
    if (val !== null) forward.set(key, val);
  }
  const qs = forward.toString();
  return qs ? `/api/events?${qs}` : "/api/events";
}

export function isDevtoolsSseRoute(method: string, subPath: string): boolean {
  return (
    method === "GET" &&
    (subPath === "/events" ||
      subPath === "/devdeck/events" ||
      subPath === "/ship-queue/events" ||
      subPath === "/jobs/events" ||
      subPath === MRP_EVENTS_PATH)
  );
}

export const handleDevtoolsSseRoute = Effect.fn("DevtoolsHttpSse.handle")(function* (input: {
  readonly subPath: string;
  readonly url: URL;
  readonly broker: GuardGrantBroker;
  readonly jobRegistry: JobRegistry.JobRegistryService;
  readonly sseLimiter: SseLimiter;
  readonly nativeFleet?: NativeFleetService | undefined;
  readonly shipQueueGate?: PluginStreamAbortGate | undefined;
  readonly hostGuardsGate?: PluginStreamAbortGate | undefined;
  readonly mrpGate?: PluginStreamAbortGate | undefined;
}) {
  const {
    subPath,
    url,
    broker,
    jobRegistry,
    sseLimiter,
    nativeFleet,
    shipQueueGate,
    hostGuardsGate,
    mrpGate,
  } = input;

  if (subPath === "/events") {
    const session = yield* authenticateMediaRequest(AuthOrchestrationReadScope);
    const incoming = new URLSearchParams(url.search);
    const rawTopics = DevtoolsEventMux.parseMuxTopics(incoming.get("topics"));
    if (!rawTopics) {
      return jsonResponse({ error: "Invalid or missing topics parameter" }, 400);
    }
    if (rawTopics.has("guards") || rawTopics.has("grants")) {
      if (!session.scopes.includes(AuthTerminalOperateScope)) {
        return yield* failEnvironmentScopeRequired(AuthTerminalOperateScope);
      }
      if (!session.scopes.includes(AuthAccessWriteScope) || isPeerOrMcpSubject(session.subject)) {
        return yield* failEnvironmentScopeRequired(AuthAccessWriteScope);
      }
    }
    if (rawTopics.has("devdeck") && !session.scopes.includes(AuthDiagnosticsReadScope)) {
      return yield* failEnvironmentScopeRequired(AuthDiagnosticsReadScope);
    }
    const topics = yield* filterEnabledMuxTopics(rawTopics);
    if (topics.size === 0) {
      return pluginDisabledResponse(rawTopics.has("guards") ? "hostGuards" : "shipQueue");
    }
    const devdeckApiPath = buildDevdeckEventPath(incoming);
    if (topics.has("devdeck") && !isAllowedFleetPath("GET", devdeckApiPath)) {
      return jsonResponse({ error: "Invalid DevDeck event parameters" }, 400);
    }
    const sessions = yield* SessionStore.SessionStore;
    const invalidated = sessions.awaitInvalidation(session.sessionId).pipe(
      Effect.catchTags({
        SessionCredentialVerificationError: (error) =>
          failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
      }),
    );
    const includeCmdline =
      session.scopes.includes(AuthDiagnosticsReadScope) && !isPeerOrMcpSubject(session.subject);
    return webStreamToSseResponse(
      sseLimiter.mux,
      (signal) =>
        DevtoolsEventMux.createMultiplexedEventStream(signal, {
          topics,
          broker,
          jobRegistry,
          includeCmdline,
          devdeckApiPath,
          nativeFleet,
          shipQueueSignal: shipQueueGate?.getSignal(),
          hostGuardsSignal: hostGuardsGate?.getSignal(),
          hostGuardsEnabled: hostGuardsGate ? hostGuardsGate.isEnabled() : undefined,
          subscribeHostGuardsEnabled: hostGuardsGate?.subscribeEnabled,
        }),
      invalidated,
      true,
    );
  }

  const primaryScope =
    subPath === "/devdeck/events" || subPath === MRP_EVENTS_PATH
      ? AuthDiagnosticsReadScope
      : AuthOrchestrationReadScope;
  const session = yield* authenticateMediaRequest(primaryScope);
  const sessions = yield* SessionStore.SessionStore;
  const invalidated = sessions.awaitInvalidation(session.sessionId).pipe(
    Effect.catchTags({
      SessionCredentialVerificationError: (error) =>
        failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
    }),
  );

  if (subPath === "/devdeck/events") {
    const devdeckApiPath = buildDevdeckEventPath(new URLSearchParams(url.search));
    if (!isAllowedFleetPath("GET", devdeckApiPath)) {
      return jsonResponse({ error: "Invalid DevDeck event parameters" }, 400);
    }
    if (!nativeFleet) {
      return jsonResponse({ error: "Native fleet telemetry unavailable" }, 503);
    }
    return webStreamToSseResponse(
      sseLimiter.devdeck,
      (signal) => nativeFleet.createEventStream(signal, devdeckApiPath),
      invalidated,
    );
  }

  if (subPath === "/jobs/events") {
    const includeCmdline =
      session.scopes.includes(AuthDiagnosticsReadScope) && !isPeerOrMcpSubject(session.subject);
    return webStreamToSseResponse(
      sseLimiter.jobs,
      (signal) => jobRegistry.createEventsStream(signal, { includeCmdline }),
      invalidated,
    );
  }

  if (subPath === MRP_EVENTS_PATH) {
    const disabledMrp = yield* checkDevtoolsPluginRoute(subPath);
    if (disabledMrp !== null) return disabledMrp;
    const resolved = yield* resolveMrpEventStream(url);
    if (!resolved.ok) return resolved.response;
    return webStreamToSseResponse(
      sseLimiter.mrp,
      (signal) => resolved.makeStream(mrpGate ? mrpGate.combineSignal(signal) : signal),
      invalidated,
      true,
    );
  }

  const disabledShipSse = yield* checkDevtoolsPluginRoute(subPath);
  if (disabledShipSse !== null) return disabledShipSse;
  return webStreamToSseResponse(
    sseLimiter.shipQueue,
    (signal) =>
      createShipQueueEventStream(shipQueueGate ? shipQueueGate.combineSignal(signal) : signal),
    invalidated,
  );
});

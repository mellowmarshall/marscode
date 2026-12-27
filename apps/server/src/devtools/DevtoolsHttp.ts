/**
 * Modular HTTP + SSE router for MarsCode devtools under `/api/devtools/*`.
 * Enforces HTTP Bearer/DPoP/cookie auth on JSON routes and media auth on SSE streams.
 */
import * as NodeOS from "node:os";

import {
  AuthAccessWriteScope,
  AuthDiagnosticsReadScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import * as ServerConfig from "../config.ts";
import * as GuardGrants from "../persistence/GuardGrants.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as HostStateSync from "../peer/HostStateSync.ts";
import {
  checkDevtoolsPluginRoute,
  makePluginStreamAbortGate,
  startPluginGatedBroker,
  type PluginStreamAbortGate,
} from "../plugins/PluginGate.ts";
import { startPluginCliSync } from "../plugins/PluginCliSync.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { startHostGpuGuard } from "../resourceTelemetry/HostGpuGuard.ts";
import * as ServerSettings from "../serverSettings.ts";
import { requestUrl } from "../requestUrl.ts";
import { discoverTools } from "./CliProcessExec.ts";
import * as DevtoolsConfig from "./DevtoolsConfig.ts";
import { handleConfigAndStatsRoute } from "./DevtoolsConfigRoutes.ts";
import * as DevtoolsErrors from "./DevtoolsErrors.ts";
import * as DevtoolsFleetConfigCache from "./DevtoolsFleetConfigCache.ts";
import { handleGuardRoute } from "./DevtoolsGuardRoutes.ts";
import {
  reconcileMergedShipQueueGrants,
  startGuardMergeInvalidation,
} from "./GuardMergeInvalidator.ts";
import { handlePlaybookRoute } from "./DevtoolsPlaybookRoutes.ts";
import {
  authenticateFleetSelfRequest,
  authenticateJsonRequest,
  createSseLimiter,
  decodeSafeJobIdParam,
  isPeerOrMcpSubject,
  jsonResponse,
  readJsonBody,
  requiredScopesForJsonRoute,
  type SseLimiter,
} from "./DevtoolsHttpContext.ts";
import { handleDevtoolsSseRoute, isDevtoolsSseRoute } from "./DevtoolsHttpSse.ts";
import { handleShipQueueRoute, registerShipQueueDepsScheduler } from "./DevtoolsShipQueueRoutes.ts";
import {
  handleStorageAndToolRoute,
  startStorageManifestPublisher,
} from "./DevtoolsStorageRoutes.ts";
import { isAllowedFleetPath } from "./fleet/FleetRoutePolicy.ts";
import { handleNativeFleetRequest } from "./fleet/FleetRoutes.ts";
import type { NativeFleetService } from "./fleet/NativeFleetService.ts";
import { makeNativeFleetFromContext } from "./fleet/NativeFleetWiring.ts";
import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { GuardGrantBrokerService } from "./GuardGrantBrokerService.ts";
import { makeGuardThreadNotifier } from "./GuardThreadNotifier.ts";
import { startServerApprovalBridge } from "./ServerApprovalBridge.ts";
import { createShipQueueHoldCoordinator } from "./ShipQueueThreadHoldSync.ts";
import { startPeerShipQueueSpokeSync } from "../peer/PeerShipQueueSpokeSync.ts";
import * as JobRegistry from "./jobs/JobRegistry.ts";
import { handleMrpRoute } from "./mrp/DevtoolsMrpRoutes.ts";
import * as Reaper from "./reaper/ReaperService.ts";
import * as ReviewStatsSqlCache from "./ReviewStatsSqlCache.ts";
import { startSecurityModalTracking } from "./SecurityModalTracker.ts";
import * as TrustedProviderRegistry from "./TrustedProviderRegistry.ts";

const DEVTOOLS_ROUTE_PREFIX = "/api/devtools";

const TEMP_DIR_PREFIXES = [
  "/tmp/",
  "/var/tmp/",
  "/private/tmp/",
  "/private/var/tmp/",
  "/var/folders/",
  "/private/var/folders/",
];

export interface DevtoolsDeps {
  readonly broker?: GuardGrantBroker | undefined;
  readonly startBroker?: boolean | undefined;
  readonly nativeFleet?: NativeFleetService | undefined;
}

function shouldAutoStartBroker(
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

export const makeHandler = Effect.fn("DevtoolsHttp.makeHandler")(function* (
  broker: GuardGrantBroker,
  jobRegistry: JobRegistry.JobRegistryService,
  sseLimiter: SseLimiter = createSseLimiter(),
  shipQueueRootOverride?: string,
  nativeFleet?: NativeFleetService,
  shipQueueGate?: PluginStreamAbortGate,
  hostGuardsGate?: PluginStreamAbortGate,
  mrpGate?: PluginStreamAbortGate,
  hostStateSync?: HostStateSync.HostStateSync["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return jsonResponse({ error: "Bad Request" }, 400);
  }

  const subPath = url.value.pathname.slice(DEVTOOLS_ROUTE_PREFIX.length) || "/";
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "POST") {
    return jsonResponse({ error: "Method Not Allowed" }, 405);
  }

  if (isDevtoolsSseRoute(method, subPath)) {
    return yield* handleDevtoolsSseRoute({
      subPath,
      url: url.value,
      broker,
      jobRegistry,
      sseLimiter,
      nativeFleet,
      shipQueueGate,
      hostGuardsGate,
      mrpGate,
    });
  }

  if (method === "GET" && subPath === "/fleet/self") {
    yield* authenticateFleetSelfRequest();
    const disabledPluginRes = yield* checkDevtoolsPluginRoute(subPath);
    if (disabledPluginRes !== null) return disabledPluginRes;
    if (!nativeFleet) return jsonResponse({ error: "Native fleet telemetry unavailable" }, 503);
    const selfState = yield* Effect.promise(() => nativeFleet.readFreshSelfNodeState());
    return jsonResponse(selfState);
  }

  const routeAuth = requiredScopesForJsonRoute(method, subPath);
  const session = yield* authenticateJsonRequest(
    routeAuth.scopes,
    routeAuth.rejectPeerOrMcp === true,
    routeAuth.anyOfScopes,
  );

  const disabledPluginRes = yield* checkDevtoolsPluginRoute(subPath);
  if (disabledPluginRes !== null) return disabledPluginRes;

  if (method === "GET" && subPath === "/capabilities") {
    const platform = yield* HostProcess.Platform;
    const hostnameOpt = yield* Effect.serviceOption(HostProcess.Hostname);
    const localHost = Option.getOrElse(hostnameOpt, () => NodeOS.hostname());
    const canReadDiagnostics = session.scopes.includes(AuthDiagnosticsReadScope);
    const canOperateTerminal = session.scopes.includes(AuthTerminalOperateScope);
    const canApproveGuards =
      canOperateTerminal &&
      session.scopes.includes(AuthAccessWriteScope) &&
      !isPeerOrMcpSubject(session.subject);
    const useNativeFleet = Boolean(nativeFleet);
    const devdeckHealth = { reachable: useNativeFleet, passiveSupported: useNativeFleet };
    const tools = {
      ...discoverTools(useNativeFleet),
      reaper: Option.isSome(yield* Effect.serviceOption(Reaper.ReaperService)),
    };
    const services = DevtoolsErrors.buildServiceHealth({
      devdeckInstalled: tools.devdeck,
      devdeckReachable: devdeckHealth.reachable,
      guardBrokerListening: broker.listening,
      shipQueueInstalled: tools.shipQueue,
      reaperInstalled: tools.reaper,
      playbookInstalled: tools.playbook,
    });
    return jsonResponse({
      host: localHost,
      platform,
      guardBrokerListening: broker.listening,
      canApproveGuards,
      canReadDiagnostics,
      canOperateTerminal,
      devdeckReachable: devdeckHealth.reachable,
      devdeckPassiveSupported: devdeckHealth.passiveSupported,
      nativeFleet: useNativeFleet,
      multiplexedEvents: true,
      tools,
      services,
    });
  }

  const guardResponse = yield* handleGuardRoute(method, subPath, url.value, broker, {
    jsonResponse,
    readJsonBody,
    session,
  });
  if (guardResponse !== null) return guardResponse;

  const playbookResponse = yield* handlePlaybookRoute(method, subPath, url.value, broker, {
    jsonResponse,
    readJsonBody,
    session,
  });
  if (playbookResponse !== null) return playbookResponse;

  if (subPath.startsWith("/devdeck/")) {
    const rawSuffix = subPath.slice("/devdeck/".length);
    const querySuffix = url.value.search ? url.value.search : "";
    const devdeckApiPath = `/api/${rawSuffix}${querySuffix}`;
    if (!isAllowedFleetPath(method, devdeckApiPath)) {
      return jsonResponse({ error: "DevDeck route not allowed" }, 404);
    }
    let parsedBody: Record<string, unknown> | undefined;
    if (method === "POST") {
      const parsed = yield* readJsonBody;
      if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
      parsedBody = parsed.value;
    }
    if (!nativeFleet) return jsonResponse({ error: "Native fleet telemetry unavailable" }, 503);
    const nativeRes = yield* Effect.promise(() =>
      handleNativeFleetRequest(nativeFleet, method, devdeckApiPath, parsedBody),
    );
    return jsonResponse(nativeRes.body, nativeRes.status);
  }

  if (method === "GET" && subPath === "/jobs") {
    const refresh = url.value.searchParams.get("refresh") === "1";
    const includeCmdline =
      session.scopes.includes(AuthDiagnosticsReadScope) && !isPeerOrMcpSubject(session.subject);
    const jobs = yield* Effect.promise(() => jobRegistry.listJobs({ refresh, includeCmdline }));
    return jsonResponse({ jobs, queueMeta: jobRegistry.getQueueMeta() });
  }

  const jobCancelMatch = /^\/jobs\/([^/?#]+)\/cancel$/.exec(subPath);
  if (method === "POST" && jobCancelMatch?.[1]) {
    const jobId = decodeSafeJobIdParam(jobCancelMatch[1]);
    if (!jobId) return jsonResponse({ error: "Invalid job id" }, 400);
    const res = yield* Effect.promise((signal) => jobRegistry.cancelJob(jobId, signal));
    return jsonResponse(res, res.ok ? 200 : 400);
  }

  const jobDetailMatch = /^\/jobs\/([^/?#]+)$/.exec(subPath);
  if (method === "GET" && jobDetailMatch?.[1]) {
    const jobId = decodeSafeJobIdParam(jobDetailMatch[1]);
    if (!jobId) return jsonResponse({ error: "Invalid job id" }, 400);
    const detail = yield* Effect.promise((signal) => jobRegistry.getJobDetail(jobId, signal));
    if (!detail) return jsonResponse({ error: "Job not found" }, 404);
    return jsonResponse(detail);
  }

  const mrpRes = yield* handleMrpRoute({ method, subPath, url: url.value });
  if (mrpRes !== null) return mrpRes;

  const shipQueueRes = yield* handleShipQueueRoute({
    method,
    subPath,
  });
  if (shipQueueRes !== null) return shipQueueRes;

  const configStatsRes = yield* handleConfigAndStatsRoute({
    method,
    subPath,
    url: url.value,
    broker,
    jobRegistry,
    shipQueueRootOverride,
    hostStateSync,
  });
  if (configStatsRes !== null) return configStatsRes;

  const storageRes = yield* handleStorageAndToolRoute({
    method,
    subPath,
    url: url.value,
  });
  if (storageRes !== null) return storageRes;

  return jsonResponse({ error: "Not Found" }, 404);
});

export function makeLayer(deps: DevtoolsDeps = {}) {
  return Layer.unwrap(
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const pathSvc = yield* Path.Path;
      const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const trustedProviders = yield* TrustedProviderRegistry.TrustedProviderRegistry;
      const guardGrantsRepo = yield* Effect.serviceOption(GuardGrants.GuardGrantsRepository);
      const secretRequestsSvc = yield* Effect.serviceOption(SecretRequests.SecretRequests);
      const pullRequestSvc = yield* Effect.serviceOption(PullRequestService.PullRequestService);
      const services = yield* Effect.context<never>();
      const runPromise = Effect.runPromiseWith(services);
      const bundlePersistence = Option.isSome(guardGrantsRepo)
        ? yield* GuardGrants.makeGuardBundlePersistenceEffect(guardGrantsRepo.value)
        : undefined;
      const secretGrants = Option.isSome(secretRequestsSvc)
        ? {
            listActiveGrants: () => runPromise(secretRequestsSvc.value.listActiveGrants()),
            revokeGrant: (grantId: string) =>
              runPromise(secretRequestsSvc.value.revokeGrant(grantId)),
            subscribeGrants: secretRequestsSvc.value.subscribeGrants,
          }
        : undefined;
      const signingStateDir = Option.isSome(serverConfig)
        ? pathSvc.join(serverConfig.value.stateDir, "guards")
        : undefined;
      const sharedBrokerOpt = yield* Effect.serviceOption(GuardGrantBrokerService);
      const ownsFallbackBroker = deps.broker === undefined && Option.isNone(sharedBrokerOpt);
      const broker =
        deps.broker ??
        (Option.isSome(sharedBrokerOpt)
          ? sharedBrokerOpt.value.broker
          : new GuardGrantBroker({
              getTrustedCodexAppServers: trustedProviders.snapshotCodexAppServers,
              bundlePersistence,
              secretGrants,
              signingStateDir,
              notifyThread: yield* makeGuardThreadNotifier(),
            }));
      const jobRegistry = yield* JobRegistry.JobRegistry;
      const sseLimiter = createSseLimiter();
      const shouldStart = deps.startBroker ?? shouldAutoStartBroker(pathSvc, serverConfig);
      yield* startGuardMergeInvalidation({ broker, pullRequestSvc });
      yield* startSecurityModalTracking(broker);
      const holdCoordinator = createShipQueueHoldCoordinator();
      const spokeSync = shouldStart
        ? yield* startPeerShipQueueSpokeSync({ holdCoordinator })
        : undefined;
      yield* startServerApprovalBridge({
        broker,
        holdCoordinator,
        ...(spokeSync ? { remoteGuardResponder: spokeSync.respondToRemoteApproval } : {}),
      });
      const nativeFleet = yield* makeNativeFleetFromContext({
        override: deps.nativeFleet,
        enableBackground: shouldStart,
      });

      if (shouldStart) {
        DevtoolsFleetConfigCache.warmFleetConfigCache();
        const sqlOpt = yield* Effect.serviceOption(SqlClient.SqlClient);
        ReviewStatsSqlCache.scheduleReviewStatsWarmup(sqlOpt, runPromise);
        yield* registerShipQueueDepsScheduler();
        if (Option.isSome(serverConfig)) {
          yield* startStorageManifestPublisher(serverConfig.value, settingsService);
        }
        const applyHostTimeouts = (
          cfg: ReturnType<typeof DevtoolsConfig.readDevtoolsHostConfig>,
        ) => {
          broker.setRuntimeTimeouts({
            defaultGrantTtlMs: cfg.guards.grant_ttl_s * 1000,
            defaultRequestTimeoutMs: cfg.guards.request_timeout_s * 1000,
          });
          jobRegistry.setDefaultStallMinutes(cfg.jobs.default_stall_minutes);
        };
        applyHostTimeouts(DevtoolsConfig.readDevtoolsHostConfig());
        const stopConfigWatch = DevtoolsConfig.watchHostConfigFile(applyHostTimeouts);
        yield* Effect.addFinalizer(() => Effect.sync(stopConfigWatch));
        yield* startPluginGatedBroker(broker, platform, () =>
          reconcileMergedShipQueueGrants(broker),
        );
        yield* startPluginCliSync(serverConfig);
        yield* startHostGpuGuard();
        if (ownsFallbackBroker) {
          yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));
        }
      }

      const shipQueueGate = yield* makePluginStreamAbortGate((s) => s.plugins.shipQueue.enabled);
      const hostGuardsGate = yield* makePluginStreamAbortGate((s) => s.plugins.hostGuards.enabled);
      const mrpGate = yield* makePluginStreamAbortGate((s) => s.plugins.mrp.enabled);
      const hostStateSyncOpt = yield* Effect.serviceOption(HostStateSync.HostStateSync);

      return HttpRouter.add(
        "*",
        `${DEVTOOLS_ROUTE_PREFIX}/*`,
        makeHandler(
          broker,
          jobRegistry,
          sseLimiter,
          undefined,
          nativeFleet,
          shipQueueGate,
          hostGuardsGate,
          mrpGate,
          Option.getOrUndefined(hostStateSyncOpt),
        ).pipe(
          Effect.catchDefect((defect) =>
            Effect.logError("DevtoolsHttp unhandled defect", defect).pipe(
              Effect.as(
                jsonResponse(
                  {
                    ok: false,
                    error: "Unexpected DevTools server error",
                    code: "internal_error",
                  },
                  500,
                ),
              ),
            ),
          ),
        ),
      );
    }),
  );
}

export const layer = makeLayer();

import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import { isJobId, readJob } from "@t3tools/ship-queue/jobStore";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GuardGrants from "../persistence/GuardGrants.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import type { GuardResolveInput, GuardResolveResult } from "./GuardRequestResolver.ts";
import { makeGuardThreadNotifier } from "./GuardThreadNotifier.ts";
import * as TrustedProviderRegistry from "./TrustedProviderRegistry.ts";

/**
 * Shared server-level GuardGrantBroker service so DevtoolsHttp, ServerApprovalBridge,
 * and PeerShipQueueReceiver operate on the exact same broker and jobBindings table.
 */
export class GuardGrantBrokerService extends Context.Service<
  GuardGrantBrokerService,
  { readonly broker: GuardGrantBroker }
>()("t3/devtools/GuardGrantBrokerService") {}

const makeSharedGuardGrantBroker = Effect.gen(function* () {
  const pathSvc = yield* Path.Path;
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const trustedProviders = yield* TrustedProviderRegistry.TrustedProviderRegistry;
  const guardGrantsRepo = yield* Effect.serviceOption(GuardGrants.GuardGrantsRepository);
  const secretRequestsSvc = yield* Effect.serviceOption(SecretRequests.SecretRequests);
  const services = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(services);
  const bundlePersistence = Option.isSome(guardGrantsRepo)
    ? yield* GuardGrants.makeGuardBundlePersistenceEffect(guardGrantsRepo.value)
    : undefined;
  const secretGrants = Option.isSome(secretRequestsSvc)
    ? {
        listActiveGrants: () => runPromise(secretRequestsSvc.value.listActiveGrants()),
        revokeGrant: (grantId: string) => runPromise(secretRequestsSvc.value.revokeGrant(grantId)),
        subscribeGrants: secretRequestsSvc.value.subscribeGrants,
      }
    : undefined;
  const signingStateDir = Option.isSome(serverConfig)
    ? pathSvc.join(serverConfig.value.stateDir, "guards")
    : undefined;
  return new GuardGrantBroker({
    getTrustedSharedProviders: trustedProviders.snapshotSharedProviders,
    bundlePersistence,
    secretGrants,
    signingStateDir,
    notifyThread: yield* makeGuardThreadNotifier(),
  });
});

export const layer = Layer.effect(
  GuardGrantBrokerService,
  Effect.gen(function* () {
    const broker = yield* makeSharedGuardGrantBroker;
    yield* Effect.addFinalizer(() => Effect.promise(() => broker.close()));
    return GuardGrantBrokerService.of({ broker });
  }),
);

/** Returns true when `jobId` belongs to a remote PeerLink-forwarded spoke job rather than a controller-local job. */
export function isRemoteOwnedJob(
  broker: GuardGrantBroker | undefined,
  queueRoot: string,
  jobId: string | null | undefined,
): boolean {
  const trimmed = jobId?.trim() ?? "";
  if (!trimmed || !isJobId(trimmed)) return false;
  const binding = broker?.getJobBinding(trimmed);
  if (binding?.originSessionId || binding?.originEnvironmentId) return true;
  const job = readJob(queueRoot, trimmed);
  return Boolean(job?.origin_environment_id || job?.origin_session_id);
}

/**
 * Checks whether a pending GuardGrantBroker request belongs strictly to the authenticated
 * PeerLink session (`originSessionId`), preventing cross-spoke or controller-local access.
 */
function isPendingRequestOwnedByPeerSession(
  broker: GuardGrantBroker,
  queueRoot: string,
  req: PendingGuardRequest,
  originSessionId: string,
): boolean {
  const session = originSessionId.trim();
  const jobId = req.jobId?.trim() ?? "";
  if (!session || !jobId || !isJobId(jobId)) return false;
  const binding = broker.getJobBinding(jobId);
  if (binding?.originSessionId) {
    return binding.originSessionId === session;
  }
  const job = readJob(queueRoot, jobId);
  return job !== null && job.origin_session_id === session;
}

export function listPendingRequestsForPeerSession(
  broker: GuardGrantBroker,
  queueRoot: string,
  originSessionId: string,
): ReadonlyArray<PendingGuardRequest> {
  return broker
    .listPending()
    .filter((req) => isPendingRequestOwnedByPeerSession(broker, queueRoot, req, originSessionId));
}

export function resolveRequestForPeerSession(
  broker: GuardGrantBroker,
  queueRoot: string,
  originSessionId: string,
  requestId: string,
  input: GuardResolveInput,
): GuardResolveResult | { readonly found: true; readonly forbidden: true } {
  const match = broker.listPending().find((req) => req.requestId === requestId);
  if (!match) return { found: false };
  if (!isPendingRequestOwnedByPeerSession(broker, queueRoot, match, originSessionId)) {
    return { found: true, forbidden: true };
  }
  return broker.resolveRequest(requestId, input);
}

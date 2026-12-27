import { CommandId, ThreadId, type RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import {
  PEER_LINK_SHIP_QUEUE_APPROVAL_DECIDE_ROUTE,
  PEER_LINK_SHIP_QUEUE_SPOKE_STATE_ROUTE,
} from "@t3tools/contracts/peerLink";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Semaphore from "effect/Semaphore";
import type * as HttpClient from "effect/http/HttpClient";

import { ServerApprovalActionError } from "../devtools/ServerApprovalGuardDecision.ts";
import {
  mapNativeGuardDecision,
  parseRemoteGuardNativeRequestId,
  presentGuardRequest,
  remoteGuardNativeRequestId,
} from "../devtools/ServerApprovalPresentation.ts";
import {
  makeApprovalThreadResolver,
  SYSTEM_APPROVALS_THREAD_ID,
} from "../devtools/ServerApprovalThreadTarget.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as RuntimeRequestService from "../orchestration-v2/RuntimeRequestService.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as PeerLinks from "./PeerLinks.ts";
import { postControllerJson } from "./PeerShipQueueSpokeClient.ts";
import type { SpokeNoticeLedger } from "./PeerShipQueueSpokeNotices.ts";
import type { PeerShipQueueSpokeStateResult } from "./PeerShipQueueSpokeReceiver.ts";

const MAX_STALE_CARD_SKIPS = 8;
const MAX_SPOKE_STATE_LOOKUP_BYTES = 2 * 1024 * 1024;
let spokeGuardCommandSeq = 0;

interface TrackedRemoteGuard {
  readonly guardRequestId: string;
  readonly nativeRequestId: RuntimeRequestId;
  readonly threadId: ThreadId;
  readonly request: PendingGuardRequest;
  readonly offeredDecisions: ReadonlySet<ProviderApprovalDecision>;
}

export type ControllerResolution =
  | { readonly kind: "unconfigured" }
  | { readonly kind: "transient" }
  | { readonly kind: "ready"; readonly peer: PeerLinks.ResolvedPeerLink };

export type RemoteGuardApprovalResponder = (
  input: RuntimeRequestService.ServerApprovalRespondInput,
) => Effect.Effect<void, ServerApprovalActionError>;

export const makeSpokeRemoteGuardSync = Effect.fn("PeerShipQueueSpokeApprovals.make")(
  function* (input: {
    readonly threads: ThreadManagement.ThreadManagementService["Service"];
    readonly projectionsOpt: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;
    readonly links: PeerLinks.PeerLinks["Service"];
    readonly httpClient: HttpClient.HttpClient;
    readonly ledger: SpokeNoticeLedger;
    readonly lock: Semaphore.Semaphore;
    readonly resolveActiveController: Effect.Effect<ControllerResolution>;
    readonly triggerWake: () => void;
  }) {
    const {
      threads,
      projectionsOpt,
      links,
      httpClient,
      ledger,
      lock,
      resolveActiveController,
      triggerWake,
    } = input;
    const resolver = yield* makeApprovalThreadResolver(threads);
    const trackedGuards = new Map<string, TrackedRemoteGuard>();
    const inFlightResponses = new Set<string>();
    const guardOpenAttempts = new Map<string, number>();

    const nextCommandId = (tag: string) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((ms) => {
          spokeGuardCommandSeq += 1;
          return CommandId.make(`peer-sq-guard:${tag}:${ms}:${spokeGuardCommandSeq}`);
        }),
      );

    const persistTrackedGuardThreads = () => {
      const ids = new Set<string>();
      for (const tracked of trackedGuards.values()) ids.add(tracked.threadId);
      ledger.setPendingGuardThreadIds([...ids]);
    };

    const closeRemoteGuard = Effect.fn("PeerShipQueueSpokeApprovals.close")(function* (
      guardRequestId: string,
      status: "resolved" | "expired" | "cancelled",
      decision?: ProviderApprovalDecision | undefined,
    ) {
      const tracked = trackedGuards.get(guardRequestId);
      if (!tracked) return;
      trackedGuards.delete(guardRequestId);
      guardOpenAttempts.delete(guardRequestId);
      persistTrackedGuardThreads();
      yield* threads
        .dispatch({
          type: "server_approval.close",
          commandId: yield* nextCommandId(`close-${guardRequestId}`),
          threadId: tracked.threadId,
          requestId: tracked.nativeRequestId,
          status,
          ...(decision === undefined ? {} : { decision }),
        })
        .pipe(Effect.ignore);
    });

    const isCardStillLive = Effect.fn("PeerShipQueueSpokeApprovals.isCardStillLive")(function* (
      threadId: ThreadId,
      requestId: RuntimeRequestId,
    ) {
      if (Option.isNone(projectionsOpt)) return true;
      const existing = yield* projectionsOpt.value
        .getRuntimeRequest(threadId, requestId)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (
        existing === undefined ||
        (existing.status !== "pending" && existing.status !== "resolved")
      ) {
        return false;
      }
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      return shell !== null && shell.deletedAt === null;
    });

    const firstOpenableAttempt = Effect.fn("PeerShipQueueSpokeApprovals.firstOpenableAttempt")(
      function* (threadId: ThreadId, guardRequestId: string, fromAttempt: number) {
        if (Option.isNone(projectionsOpt)) return fromAttempt;
        let attempt = fromAttempt;
        for (let tries = 0; tries < MAX_STALE_CARD_SKIPS; tries += 1) {
          const existing = yield* projectionsOpt.value
            .getRuntimeRequest(threadId, remoteGuardNativeRequestId(guardRequestId, attempt))
            .pipe(Effect.orElseSucceed(() => undefined));
          if (existing === undefined || existing.status === "pending") return attempt;
          attempt += 1;
        }
        return attempt;
      },
    );

    const openRemoteGuard = Effect.fn("PeerShipQueueSpokeApprovals.open")(function* (
      request: PendingGuardRequest,
    ) {
      if (trackedGuards.has(request.requestId)) return;
      const threadId = yield* resolver.resolveTargetThread(request.threadId);
      if (threadId === null) return;
      const attempt = yield* firstOpenableAttempt(
        threadId,
        request.requestId,
        guardOpenAttempts.get(request.requestId) ?? 0,
      );
      guardOpenAttempts.set(request.requestId, attempt + 1);
      const baseSpec = presentGuardRequest(request, attempt);
      const nativeRequestId = remoteGuardNativeRequestId(request.requestId, attempt);
      const tracked: TrackedRemoteGuard = {
        guardRequestId: request.requestId,
        nativeRequestId,
        threadId,
        request,
        offeredDecisions: new Set(baseSpec.options.map((opt) => opt.decision)),
      };
      trackedGuards.set(request.requestId, tracked);
      persistTrackedGuardThreads();
      yield* threads
        .dispatch({
          type: "server_approval.open",
          commandId: yield* nextCommandId(`open-${request.requestId}`),
          threadId,
          requestId: nativeRequestId,
          requestKind: baseSpec.requestKind,
          appName: baseSpec.appName,
          prompt: baseSpec.prompt,
          ...(baseSpec.reason === undefined ? {} : { reason: baseSpec.reason }),
          options: [...baseSpec.options],
          ...(baseSpec.expiresAt === undefined ? {} : { expiresAt: baseSpec.expiresAt }),
        })
        .pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              trackedGuards.delete(request.requestId);
              persistTrackedGuardThreads();
            }),
          ),
        );
    });

    /**
     * Sweeps persisted `server-approval:remote-guard:*` cards from before restart without decoding
     * the full shell snapshot on unconfigured hosts, while covering both active and archived threads.
     */
    const sweepPersistedOrphans = Effect.fn("PeerShipQueueSpokeApprovals.sweepPersistedOrphans")(
      function* (liveGuardIds: ReadonlySet<string>, scanIndexedPendingThreads: boolean) {
        if (Option.isNone(projectionsOpt)) return;
        const persisted = ledger.getPendingGuardThreadIds();
        const candidates = new Set<ThreadId>([
          SYSTEM_APPROVALS_THREAD_ID,
          ...persisted.map((id) => ThreadId.make(id)),
        ]);
        if (scanIndexedPendingThreads || persisted.length > 0) {
          const [activeLive, archivedLive] = yield* Effect.all([
            projectionsOpt.value
              .listActiveThreads(undefined, true)
              .pipe(Effect.orElseSucceed(() => [])),
            projectionsOpt.value
              .listActiveThreads(undefined, true, undefined, true)
              .pipe(Effect.orElseSucceed(() => [])),
          ]);
          for (const entry of activeLive) candidates.add(entry.id);
          for (const entry of archivedLive) candidates.add(entry.id);
        }
        for (const threadId of candidates) {
          const snap = yield* projectionsOpt.value
            .getThreadSnapshot(threadId)
            .pipe(Effect.orElseSucceed(() => null));
          if (snap === null) continue;
          for (const req of snap.projection.runtimeRequests) {
            if (req.status !== "pending") continue;
            const guardId = parseRemoteGuardNativeRequestId(req.id);
            if (guardId === null || liveGuardIds.has(guardId) || inFlightResponses.has(guardId)) {
              continue;
            }
            yield* threads
              .dispatch({
                type: "server_approval.close",
                commandId: yield* nextCommandId(`sweep-orphan-${guardId}`),
                threadId,
                requestId: req.id,
                status: "cancelled",
              })
              .pipe(Effect.ignore);
          }
        }
      },
    );

    /** Must be called under `lock`. */
    const reconcile = Effect.fn("PeerShipQueueSpokeApprovals.reconcile")(function* (
      pendingApprovals: ReadonlyArray<PendingGuardRequest>,
      sweepOrphans: boolean,
    ) {
      const liveById = new Map(pendingApprovals.map((req) => [req.requestId, req] as const));
      if (sweepOrphans) {
        yield* sweepPersistedOrphans(new Set(liveById.keys()), true);
      }
      for (const [guardRequestId, tracked] of trackedGuards.entries()) {
        if (inFlightResponses.has(guardRequestId)) continue;
        const liveReq = liveById.get(guardRequestId);
        if (!liveReq) {
          yield* closeRemoteGuard(guardRequestId, "cancelled");
          continue;
        }
        const stillLive = yield* isCardStillLive(tracked.threadId, tracked.nativeRequestId);
        if (!stillLive) {
          trackedGuards.delete(guardRequestId);
          persistTrackedGuardThreads();
          yield* openRemoteGuard(liveReq);
        }
      }
      for (const liveReq of liveById.values()) {
        if (!trackedGuards.has(liveReq.requestId) && !inFlightResponses.has(liveReq.requestId)) {
          yield* openRemoteGuard(liveReq);
        }
      }
      persistTrackedGuardThreads();
    });

    /** Must be called under `lock`. */
    const clearAll = Effect.fn("PeerShipQueueSpokeApprovals.clearAll")(function* (
      sweepOrphans: boolean,
    ) {
      for (const guardRequestId of trackedGuards.keys()) {
        yield* closeRemoteGuard(guardRequestId, "cancelled");
      }
      if (sweepOrphans) {
        yield* sweepPersistedOrphans(new Set(), false);
      }
      persistTrackedGuardThreads();
    });

    const lookupLiveGuardFromController = Effect.fn(
      "PeerShipQueueSpokeApprovals.lookupLiveGuardFromController",
    )(function* (peer: PeerLinks.ResolvedPeerLink, guardRequestId: string) {
      const res = yield* postControllerJson({
        httpClient,
        links,
        peer,
        path: PEER_LINK_SHIP_QUEUE_SPOKE_STATE_ROUTE,
        body: {},
        maxBytes: MAX_SPOKE_STATE_LOOKUP_BYTES,
      });
      if (!res.ok || !res.data) return { ok: false as const };
      const state = res.data as unknown as Partial<PeerShipQueueSpokeStateResult>;
      const pending = Array.isArray(state.pendingApprovals) ? state.pendingApprovals : [];
      const match = pending.find((req) => req.requestId === guardRequestId) ?? null;
      return { ok: true as const, request: match };
    });

    const respond: RemoteGuardApprovalResponder = Effect.fn("PeerShipQueueSpokeApprovals.respond")(
      function* (respondInput: RuntimeRequestService.ServerApprovalRespondInput) {
        const guardRequestId = parseRemoteGuardNativeRequestId(respondInput.requestId);
        if (guardRequestId === null) return;

        const expireCard = Effect.flatMap(nextCommandId("expire-remote-guard"), (commandId) =>
          threads.dispatch({
            type: "server_approval.close",
            commandId,
            threadId: respondInput.threadId,
            requestId: respondInput.requestId,
            status: "expired",
          }),
        ).pipe(Effect.ignore);

        const claimed = yield* lock.withPermits(1)(
          Effect.sync(() => {
            const tracked = trackedGuards.get(guardRequestId);
            if (tracked && tracked.nativeRequestId !== respondInput.requestId) {
              return { kind: "superseded" as const };
            }
            if (tracked) {
              trackedGuards.delete(guardRequestId);
              inFlightResponses.add(guardRequestId);
              persistTrackedGuardThreads();
              return { kind: "claimed" as const, tracked };
            }
            // Cold-start click before initial reconcile populated `trackedGuards`: block reconcile
            // from spawning a duplicate attempt while we verify and decide against the controller.
            inFlightResponses.add(guardRequestId);
            return { kind: "untracked" as const };
          }),
        );
        if (claimed.kind === "superseded") {
          return yield* new ServerApprovalActionError({
            message: "Approval card was superseded by a newer prompt",
          });
        }

        const failAndReopen = (reqToReopen: PendingGuardRequest | null, message: string) =>
          (reqToReopen
            ? lock.withPermits(1)(openRemoteGuard(reqToReopen).pipe(Effect.ignore))
            : Effect.void
          ).pipe(
            Effect.tap(() => Effect.sync(triggerWake)),
            Effect.andThen(Effect.fail(new ServerApprovalActionError({ message }))),
          );

        return yield* Effect.gen(function* () {
          const resolved = yield* resolveActiveController;
          if (resolved.kind === "unconfigured") {
            if (claimed.kind === "untracked") return yield* expireCard;
            return yield* failAndReopen(
              claimed.tracked.request,
              "Ship Queue controller peer is not configured",
            );
          }
          if (resolved.kind === "transient") {
            return yield* failAndReopen(
              claimed.kind === "claimed" ? claimed.tracked.request : null,
              "Ship Queue controller peer is temporarily unreachable",
            );
          }

          let target: TrackedRemoteGuard;
          if (claimed.kind === "claimed") {
            target = claimed.tracked;
          } else {
            const lookedUp = yield* lookupLiveGuardFromController(resolved.peer, guardRequestId);
            if (!lookedUp.ok) {
              return yield* failAndReopen(
                null,
                "Ship Queue controller peer is temporarily unreachable",
              );
            }
            if (!lookedUp.request) return yield* expireCard;
            const spec = presentGuardRequest(lookedUp.request);
            target = {
              guardRequestId,
              nativeRequestId: respondInput.requestId,
              threadId: respondInput.threadId,
              request: lookedUp.request,
              offeredDecisions: new Set(spec.options.map((opt) => opt.decision)),
            };
          }

          const decision = respondInput.decision ?? "decline";
          if (decision !== "cancel" && !target.offeredDecisions.has(decision)) {
            return yield* failAndReopen(
              target.request,
              `Decision '${decision}' is not offered for this approval`,
            );
          }
          const mapped = mapNativeGuardDecision(target.request, decision);
          const res = yield* postControllerJson({
            httpClient,
            links,
            peer: resolved.peer,
            path: PEER_LINK_SHIP_QUEUE_APPROVAL_DECIDE_ROUTE,
            body: {
              requestId: guardRequestId,
              ...mapped,
            },
            maxBytes: 64 * 1024,
          });
          if (!res.ok || !res.data) {
            const errMsg =
              typeof res.data?.error === "string"
                ? res.data.error
                : "Controller rejected remote approval decision";
            return yield* failAndReopen(target.request, errMsg);
          }
          if (res.data.found !== true) {
            guardOpenAttempts.delete(guardRequestId);
            return yield* expireCard;
          }
          if (res.data.ok !== true) {
            return yield* failAndReopen(
              target.request,
              typeof res.data.error === "string" ? res.data.error : "Approval failed on controller",
            );
          }
          guardOpenAttempts.delete(guardRequestId);
          triggerWake();
        }).pipe(
          Effect.ensuring(
            lock.withPermits(1)(
              Effect.sync(() => {
                inFlightResponses.delete(guardRequestId);
              }),
            ),
          ),
        );
      },
    );

    return {
      reconcile,
      clearAll,
      respond,
      hasTracked: () => trackedGuards.size > 0,
    };
  },
);

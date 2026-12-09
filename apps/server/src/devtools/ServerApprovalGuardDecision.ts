import type { ProviderApprovalDecision, RuntimeRequestId } from "@t3tools/contracts";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import * as Effect from "effect/Effect";

import { readApprovalPluginFlags } from "../plugins/PluginGate.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { ServerApprovalActionError } from "./ServerApprovalDepSync.ts";
import { mapNativeGuardDecision, presentGuardRequest } from "./ServerApprovalPresentation.ts";

export interface TrackedGuardApproval {
  readonly guardRequestId: string;
  readonly nativeRequestId: RuntimeRequestId;
  readonly threadId: import("@t3tools/contracts").ThreadId;
  readonly request: PendingGuardRequest;
  readonly offeredDecisions: ReadonlySet<ProviderApprovalDecision>;
}

export const respondToGuardApproval = Effect.fn("ServerApprovalGuardDecision.respond")(
  function* (input: {
    readonly broker: GuardGrantBroker;
    readonly guardRequestId: string;
    readonly nativeRequestId: RuntimeRequestId;
    readonly decision: ProviderApprovalDecision;
    readonly approvedVia: string;
    readonly trackedGuards: Map<string, TrackedGuardApproval>;
    readonly guardOpenAttempts: Map<string, number>;
    readonly reopenGuardIfStillPending: (guardRequestId: string) => Effect.Effect<void>;
  }) {
    const { broker, guardRequestId, nativeRequestId, decision, approvedVia, trackedGuards } = input;
    const tracked = trackedGuards.get(guardRequestId);
    if (tracked && tracked.nativeRequestId !== nativeRequestId) {
      return yield* new ServerApprovalActionError({
        message: "Approval card was superseded by a newer prompt",
      });
    }
    const pendingReq =
      tracked?.request ??
      broker.listPending().find((candidate) => candidate.requestId === guardRequestId);
    if (tracked?.nativeRequestId === nativeRequestId) {
      trackedGuards.delete(guardRequestId);
    }
    if (!pendingReq) return;

    const plugins = yield* readApprovalPluginFlags();
    if (!plugins.hostGuards) {
      yield* input.reopenGuardIfStillPending(guardRequestId);
      return yield* new ServerApprovalActionError({
        message: "Host guards plugin is disabled",
      });
    }

    const offered =
      tracked?.offeredDecisions ??
      new Set(presentGuardRequest(pendingReq).options.map((opt) => opt.decision));
    if (decision !== "cancel" && !offered.has(decision)) {
      yield* input.reopenGuardIfStillPending(guardRequestId);
      return yield* new ServerApprovalActionError({
        message: `Decision '${decision}' is not offered for this approval`,
      });
    }

    const mapped = mapNativeGuardDecision(pendingReq, decision);
    const result = broker.resolveRequest(guardRequestId, {
      ...mapped,
      approvedVia,
    });
    if (!result.found) return;
    if (result.error) {
      yield* input.reopenGuardIfStillPending(guardRequestId);
      return yield* new ServerApprovalActionError({ message: result.error });
    }
    if (result.persisted) {
      const ok = yield* Effect.promise(() => result.persisted!);
      if (!ok) {
        yield* input.reopenGuardIfStillPending(guardRequestId);
        return yield* new ServerApprovalActionError({
          message: "Failed to persist bundled guard grant",
        });
      }
    }
    input.guardOpenAttempts.delete(guardRequestId);
  },
);

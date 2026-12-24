// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Guard approval response handling and ship-queue jobs watcher for dismissing ended guard requests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import { cancelRequested, isEnded, listJobIds, readJob } from "@t3tools/ship-queue/jobStore";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { readApprovalPluginFlags } from "../plugins/PluginGate.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { mapNativeGuardDecision, presentGuardRequest } from "./ServerApprovalPresentation.ts";

export class ServerApprovalActionError extends Schema.TaggedError<
  ServerApprovalActionError,
  { readonly brand: unique symbol }
>()("ServerApprovalActionError", {
  message: Schema.String,
}) {}

export interface TrackedGuardApproval {
  readonly guardRequestId: string;
  readonly nativeRequestId: RuntimeRequestId;
  readonly threadId: ThreadId;
  readonly request: PendingGuardRequest;
  readonly offeredDecisions: ReadonlySet<ProviderApprovalDecision>;
}

export function dismissEndedShipQueueGuards(queueRoot: string, broker: GuardGrantBroker): void {
  for (const req of broker.listPending()) {
    if (req.guard !== "ship-queue" || !req.jobId) continue;
    const job = readJob(queueRoot, req.jobId);
    if (job !== null && (isEnded(job) || cancelRequested(queueRoot, req.jobId))) {
      broker.dismissPending(req.requestId, "ship-queue job ended");
    }
  }
}

export function watchShipQueueJobsDir(
  queueRoot: string,
  onSync: () => void,
): { readonly refreshDirs: () => void; readonly close: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const watchers = new Map<string, NodeFS.FSWatcher>();
  const trigger = () => {
    if (closed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!closed) onSync();
    }, 200);
  };
  const ensureWatch = (dir: string, jobDir = false) => {
    if (closed || watchers.has(dir)) return;
    try {
      if (NodeFS.existsSync(dir)) {
        const watcher = NodeFS.watch(dir, (_event, filename) => {
          if (jobDir && filename !== null) {
            const name = String(filename);
            if (!name.startsWith("job.json") && name !== "cancel") return;
          }
          trigger();
        });
        watcher.on("error", () => {
          watchers.delete(dir);
          try {
            watcher.close();
          } catch {
            // ignore
          }
        });
        watchers.set(dir, watcher);
      }
    } catch {
      // Directory may not exist yet; refreshDirs retries on later events.
    }
  };
  const refreshDirs = () => {
    if (closed) return;
    const baseDirs = new Set<string>([
      queueRoot,
      NodePath.join(queueRoot, "jobs"),
      NodePath.join(queueRoot, "jobs", "open"),
    ]);
    const jobDirs = new Set<string>();
    try {
      for (const id of listJobIds(queueRoot, { open: true })) {
        jobDirs.add(NodePath.join(queueRoot, "jobs", id));
      }
    } catch {
      // Queue root may not exist yet.
    }
    for (const [dir, watcher] of watchers.entries()) {
      if (!baseDirs.has(dir) && !jobDirs.has(dir)) {
        watchers.delete(dir);
        try {
          watcher.close();
        } catch {
          // ignore
        }
      }
    }
    for (const dir of baseDirs) ensureWatch(dir, false);
    for (const dir of jobDirs) ensureWatch(dir, true);
  };
  refreshDirs();

  return {
    refreshDirs,
    close: () => {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      for (const watcher of watchers.values()) {
        try {
          watcher.close();
        } catch {
          // ignore close errors
        }
      }
      watchers.clear();
    },
  };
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
    readonly expireCard: Effect.Effect<void>;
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
    if (!pendingReq) return yield* input.expireCard;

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
    if (!result.found) return yield* input.expireCard;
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

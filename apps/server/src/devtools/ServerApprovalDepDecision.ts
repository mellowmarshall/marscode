// @effect-diagnostics nodeBuiltinImport:off - Applies native dependency-hold approval decisions (branch upgrade, defer, main approve, rescan) and notifies the owning thread.
import type { ProviderApprovalDecision, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { decideShipQueueDeps } from "@t3tools/ship-queue/depsEngine";
import { resolveRegisteredRepoPrimary } from "@t3tools/ship-queue/depsRepoFiles";
import { scanShipQueueDepsRepo } from "@t3tools/ship-queue/depsScan";
import { SqliteDepsStore } from "@t3tools/ship-queue/depsStore";
import {
  DEP_REPORT_ID_RE,
  DEP_REPO_NAME_RE,
  type DepRepoSummary,
} from "@t3tools/ship-queue/depsTypes";
import { requestCancel } from "@t3tools/ship-queue/jobStore";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { readApprovalPluginFlags } from "../plugins/PluginGate.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import {
  deliverDepDecisionNotice,
  formatBranchUpgradeInstruction,
  formatDepDeferNotice,
  formatDepRescanNotice,
  formatMainDepApproveNotice,
} from "./ServerApprovalDepNotice.ts";
import {
  mapNativeDepDecision,
  matchingOpenDepJobs,
  ServerApprovalActionError,
  type MappedDepDecision,
} from "./ServerApprovalDepSync.ts";
import { SYSTEM_APPROVALS_THREAD_ID } from "./ServerApprovalThreadTarget.ts";

export interface TrackedDepApproval {
  readonly holdKey: string;
  readonly nativeRequestId: RuntimeRequestId;
  readonly threadId: ThreadId;
  readonly hold: DepRepoSummary;
  readonly expiresAtIso?: string | undefined;
  readonly canApprove: boolean;
  readonly canReject: boolean;
  readonly offeredDecisions: ReadonlySet<ProviderApprovalDecision>;
}

function resolveVerifiedCheckout(
  queueRoot: string,
  repo: string,
  checkout: string,
): string | undefined {
  const store = new SqliteDepsStore(queueRoot);
  try {
    const state = store.getRepoState(repo);
    return state?.checkouts && Object.hasOwn(state.checkouts, checkout) ? checkout : undefined;
  } finally {
    store.close();
  }
}

const applyDepApprovalDecision = Effect.fn("ServerApprovalDepDecision.apply")(function* (input: {
  readonly queueRoot: string;
  readonly broker: GuardGrantBroker;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly hostGuardsEnabled: boolean;
  readonly threadId: ThreadId;
  readonly nativeRequestId: RuntimeRequestId;
  readonly holdKey: string;
  readonly approvedVia: string;
  readonly mappedDep: MappedDepDecision;
  readonly onBranchUpgradeHandled: (holdKey: string, handledJobIds: ReadonlyArray<string>) => void;
  readonly onBackgroundScanStart?: (() => () => void) | undefined;
  readonly onSync: () => void;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E, never>) => void;
}) {
  const { mappedDep, queueRoot } = input;
  if (mappedDep.action === "noop") return;

  const matchingJobs = matchingOpenDepJobs(queueRoot, mappedDep.hold);
  const matchingJobIds = matchingJobs.map((job) => job.id);

  if (mappedDep.action === "scan") {
    if (!DEP_REPO_NAME_RE.test(mappedDep.repo)) {
      input.onSync();
      return yield* new ServerApprovalActionError({
        message: "Invalid repository name for dependency scan",
      });
    }
    let verifiedCheckout: string | undefined;
    if (mappedDep.checkout) {
      verifiedCheckout = resolveVerifiedCheckout(queueRoot, mappedDep.repo, mappedDep.checkout);
      if (!verifiedCheckout) {
        input.onSync();
        return yield* new ServerApprovalActionError({
          message: "Dependency checkout is no longer tracked",
        });
      }
    } else if (!resolveRegisteredRepoPrimary(queueRoot, mappedDep.repo)) {
      input.onSync();
      return yield* new ServerApprovalActionError({
        message: "Repository is not registered for dependency scan",
      });
    }
    const finishBackgroundScan = input.onBackgroundScanStart?.();
    void scanShipQueueDepsRepo(
      { queueRoot },
      { repo: mappedDep.repo, ...(verifiedCheckout ? { checkout: verifiedCheckout } : {}) },
    )
      .then((outcome) => {
        if (outcome.ok && outcome.report?.status === "clean") {
          input.runFork(
            deliverDepDecisionNotice({
              threads: input.threads,
              threadId: input.threadId,
              nativeRequestId: input.nativeRequestId,
              actionTag: "scan_clean",
              text: formatDepRescanNotice(mappedDep.hold, { kind: "clean" }),
              queueRoot,
              matchingJobIds,
              forceDeliver: false,
            }),
          );
        } else if (!outcome.ok && outcome.error) {
          input.runFork(
            deliverDepDecisionNotice({
              threads: input.threads,
              threadId: input.threadId,
              nativeRequestId: input.nativeRequestId,
              actionTag: "scan_error",
              text: formatDepRescanNotice(mappedDep.hold, {
                kind: "error",
                error: outcome.error,
              }),
              queueRoot,
              matchingJobIds,
              forceDeliver: false,
            }),
          );
        }
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        input.runFork(
          deliverDepDecisionNotice({
            threads: input.threads,
            threadId: input.threadId,
            nativeRequestId: input.nativeRequestId,
            actionTag: "scan_error",
            text: formatDepRescanNotice(mappedDep.hold, { kind: "error", error: message }),
            queueRoot,
            matchingJobIds,
            forceDeliver: false,
          }),
        );
      })
      .finally(() => {
        if (finishBackgroundScan) {
          finishBackgroundScan();
        } else {
          input.onSync();
        }
      });
    return;
  }

  if (!input.hostGuardsEnabled || !input.broker.listening) {
    input.onSync();
    return yield* new ServerApprovalActionError({
      message: "Host guard broker is unavailable for dependency decision",
    });
  }
  if (!DEP_REPORT_ID_RE.test(mappedDep.reportId)) {
    input.onSync();
    return yield* new ServerApprovalActionError({
      message: "Invalid dependency report ID",
    });
  }

  if (mappedDep.action === "branch_upgrade") {
    if (input.threadId === SYSTEM_APPROVALS_THREAD_ID) {
      input.onSync();
      return yield* new ServerApprovalActionError({
        message: "Branch dependency upgrades require an owning thread session",
      });
    }
    const shell = yield* input.threads
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.deletedAt !== null) {
      input.onSync();
      return yield* new ServerApprovalActionError({
        message: "Target thread is unavailable for branch dependency upgrade",
      });
    }
    const cancellableJobs = matchingJobs.filter((job) => job.merge_exit !== 0);
    const cancelledJobIds = cancellableJobs.map((job) => job.id);
    const delivered = yield* deliverDepDecisionNotice({
      threads: input.threads,
      threadId: input.threadId,
      nativeRequestId: input.nativeRequestId,
      actionTag: "branch_upgrade",
      text: formatBranchUpgradeInstruction(mappedDep.hold, cancelledJobIds),
      queueRoot,
      matchingJobIds,
      forceDeliver: true,
    });
    if (!delivered) {
      input.onSync();
      return yield* new ServerApprovalActionError({
        message: "Failed to deliver branch upgrade instruction to thread",
      });
    }
    input.onBranchUpgradeHandled(input.holdKey, cancelledJobIds);
    for (const job of cancellableJobs) {
      requestCancel(queueRoot, job.id);
    }
    input.broker.recordOwnerDecisionAudit({
      guard: "owner-check",
      command: ["ship-queue", "deps", "branch-upgrade", mappedDep.reportId],
      reason: `Branch dependency upgrade approved via T3 approval (${mappedDep.reportId})`,
      threadId: input.threadId,
    });
    input.onSync();
    return;
  }

  const decision = mappedDep.action;
  const res = yield* Effect.promise(() =>
    decideShipQueueDeps(
      {
        queueRoot,
        requestOwnerApproval: async (approvalInput) => {
          input.broker.recordOwnerDecisionAudit({
            guard: "owner-check",
            command: [...approvalInput.command],
            reason: approvalInput.reason,
            threadId: approvalInput.threadId ?? input.threadId,
          });
          return { ok: true, approvedBy: input.approvedVia };
        },
      },
      {
        reportId: mappedDep.reportId,
        decision,
        cwd: process.cwd(),
        reason: `Dependency decision via T3 approval (${decision} ${mappedDep.reportId})`,
        threadId: input.threadId,
        actor: input.approvedVia,
      },
    ),
  );
  input.onSync();
  if (!res.ok) {
    return yield* new ServerApprovalActionError({
      message: res.error ?? "Failed to apply dependency decision",
    });
  }
  const noticeText =
    decision === "reject"
      ? formatDepDeferNotice(mappedDep.hold, matchingJobIds)
      : formatMainDepApproveNotice(mappedDep.hold, res.attemptId);
  yield* deliverDepDecisionNotice({
    threads: input.threads,
    threadId: input.threadId,
    nativeRequestId: input.nativeRequestId,
    actionTag: decision,
    text: noticeText,
    queueRoot,
    matchingJobIds,
    forceDeliver: false,
  });
});

export const respondToTrackedDepApproval = Effect.fn("ServerApprovalDepDecision.respond")(
  function* (input: {
    readonly queueRoot: string;
    readonly broker: GuardGrantBroker;
    readonly threads: ThreadManagement.ThreadManagementService["Service"];
    readonly trackedDep: TrackedDepApproval;
    readonly threadId: ThreadId;
    readonly nativeRequestId: RuntimeRequestId;
    readonly decision: ProviderApprovalDecision;
    readonly approvedVia: string;
    readonly onBranchUpgradeHandled: (
      holdKey: string,
      handledJobIds: ReadonlyArray<string>,
    ) => void;
    readonly onBackgroundScanStart?: (() => () => void) | undefined;
    readonly onSync: () => void;
    readonly runFork: <A, E>(effect: Effect.Effect<A, E, never>) => void;
  }) {
    const plugins = yield* readApprovalPluginFlags();
    if (!plugins.shipQueue) {
      return yield* new ServerApprovalActionError({
        message: "Ship queue plugin is disabled",
      });
    }
    if (input.decision !== "cancel" && !input.trackedDep.offeredDecisions.has(input.decision)) {
      input.onSync();
      return yield* new ServerApprovalActionError({
        message: `Decision '${input.decision}' is not offered for this dependency hold`,
      });
    }
    const mappedDep = mapNativeDepDecision(
      input.trackedDep.hold,
      input.trackedDep.canApprove,
      input.trackedDep.canReject,
      input.decision,
    );
    yield* applyDepApprovalDecision({
      queueRoot: input.queueRoot,
      broker: input.broker,
      threads: input.threads,
      hostGuardsEnabled: plugins.hostGuards,
      threadId: input.threadId,
      nativeRequestId: input.nativeRequestId,
      holdKey: input.trackedDep.holdKey,
      approvedVia: input.approvedVia,
      mappedDep,
      onBranchUpgradeHandled: input.onBranchUpgradeHandled,
      onBackgroundScanStart: input.onBackgroundScanStart,
      onSync: input.onSync,
      runFork: input.runFork,
    });
  },
);

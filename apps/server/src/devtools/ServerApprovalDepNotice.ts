import {
  CommandId,
  MessageId,
  type OrchestrationV2Notification,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import type { DepRepoSummary } from "@t3tools/ship-queue/depsTypes";
import { cancelRequested, hasLiveWatcher, isEnded, readJob } from "@t3tools/ship-queue/jobStore";
import {
  isProcessAlive as defaultIsProcessAlive,
  type ProcessIdentity,
} from "@t3tools/ship-queue/processIdentity";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { sanitizeApprovalText } from "./ServerApprovalPresentation.ts";
import { SYSTEM_APPROVALS_THREAD_ID } from "./ServerApprovalThreadTarget.ts";

export function formatBranchUpgradeInstruction(
  hold: DepRepoSummary,
  cancelledJobIds: ReadonlyArray<string>,
): string {
  const reportLabel = sanitizeApprovalText(hold.reportId ?? hold.repo, 120);
  const items = hold.updates.slice(0, 12).map((u) => {
    const file = sanitizeApprovalText(u.packageFile, 120);
    const dep = sanitizeApprovalText(u.depName, 64);
    const from = sanitizeApprovalText(u.currentValue, 48);
    const to = sanitizeApprovalText(u.newValue, 48);
    return `- ${file}: ${dep} ${from} → ${to}`;
  });
  const extraCount = hold.updates.length - items.length;
  if (extraCount > 0) items.push(`- (+${extraCount} more updates)`);
  const vulnLine =
    hold.vulnerabilities && hold.vulnerabilities.length > 0
      ? `\nAdvisories: ${hold.vulnerabilities
          .slice(0, 6)
          .map((v) => {
            const cve = v.aliases?.find((a) => a.startsWith("CVE-"));
            return `${sanitizeApprovalText(v.packageName, 48)} (${sanitizeApprovalText(cve ?? v.id, 48)})`;
          })
          .join(", ")}`
      : "";
  const cancelNote =
    cancelledJobIds.length > 0
      ? `Cancelled waiting ship-queue job${cancelledJobIds.length > 1 ? "s" : ""}: ${cancelledJobIds.join(", ")} so the un-upgraded commit does not ship. `
      : "";
  const detailLines = [...items];
  if (vulnLine) detailLines.push(vulnLine.trim());
  return `Ship Queue dependency hold (${reportLabel}): the owner chose Update for the blocked dependencies in this branch:\n${detailLines.join("\n")}\n${cancelNote}Apply these updates or resolve the listed advisories in this branch, verify tests, commit, and resubmit.`;
}

export function formatDepDeferNotice(
  hold: DepRepoSummary,
  matchingJobIds: ReadonlyArray<string>,
): string {
  const reportLabel = sanitizeApprovalText(hold.reportId ?? hold.repo, 120);
  const jobNote =
    matchingJobIds.length > 0
      ? `Job${matchingJobIds.length > 1 ? "s" : ""} ${matchingJobIds.join(", ")} resume${matchingJobIds.length > 1 ? "" : "s"} on its own; watch with ship-queue watch ${matchingJobIds[0]}.`
      : "Shipping resumes on its own.";
  return `Ship Queue dependency hold (${reportLabel}): the owner deferred the hold for 24h. ${jobNote}`;
}

export function formatMainDepApproveNotice(hold: DepRepoSummary, attemptId?: string): string {
  const reportLabel = sanitizeApprovalText(hold.reportId ?? hold.repo, 120);
  const attemptNote = attemptId ? ` (${sanitizeApprovalText(attemptId, 80)})` : "";
  return `Ship Queue dependency hold (${reportLabel}): the owner approved the repository dependency updates${attemptNote}. Shipping stays held until the updater PR lands.`;
}

export function formatDepRescanNotice(
  hold: DepRepoSummary,
  outcome: { readonly kind: "clean" } | { readonly kind: "error"; readonly error: string },
): string {
  const repoLabel = sanitizeApprovalText(hold.reportId ?? hold.repo, 120);
  if (outcome.kind === "clean") {
    return `Ship Queue dependency hold (${repoLabel}): rescan completed clean; shipping resumes on its own.`;
  }
  return `Ship Queue dependency hold (${repoLabel}): rescan failed (${sanitizeApprovalText(outcome.error, 200)}).`;
}

export interface DeliverDepDecisionNoticeInput {
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly threadId: ThreadId;
  readonly nativeRequestId: RuntimeRequestId;
  readonly actionTag: string;
  readonly text: string;
  readonly summary?: string | undefined;
  readonly outcome?: OrchestrationV2Notification["outcome"] | undefined;
  readonly queueRoot: string;
  readonly matchingJobIds: ReadonlyArray<string>;
  readonly forceDeliver: boolean;
  readonly isProcessAlive?: ((identity: ProcessIdentity) => boolean) | undefined;
}

function defaultDepDecisionSummary(actionTag: string): string {
  switch (actionTag) {
    case "branch_upgrade":
      return "Ship Queue: Update approved for this branch";
    case "reject":
      return "Ship Queue: Dependency hold deferred (24h)";
    case "approve":
      return "Ship Queue: Repository dependency update approved";
    case "scan_clean":
      return "Ship Queue: Dependency rescan clean";
    case "scan_error":
      return "Ship Queue: Dependency rescan failed";
    default:
      return "Ship Queue: Dependency hold updated";
  }
}

/**
 * Delivers an owner's dependency-hold choice directly to the thread's agent session as an inline
 * system notification (steered when active, never rendered as a queued user chat message).
 */
export const deliverDepDecisionNotice = Effect.fn("ServerApprovalDepNotice.deliver")(function* (
  input: DeliverDepDecisionNoticeInput,
): Effect.fn.Return<boolean, never, never> {
  if (input.threadId === SYSTEM_APPROVALS_THREAD_ID) return false;
  const shell = yield* input.threads
    .getThreadShell(input.threadId)
    .pipe(Effect.orElseSucceed(() => null));
  if (shell === null || shell.deletedAt !== null) return false;

  if (!input.forceDeliver && input.matchingJobIds.length > 0) {
    const checkAlive = input.isProcessAlive ?? defaultIsProcessAlive;
    const liveJobIds = input.matchingJobIds.filter((jobId) => {
      const job = readJob(input.queueRoot, jobId);
      return job !== null && !isEnded(job) && !cancelRequested(input.queueRoot, jobId);
    });
    if (liveJobIds.length === 0) return false;
    if (liveJobIds.some((jobId) => hasLiveWatcher(input.queueRoot, jobId, checkAlive))) {
      return false;
    }
  }

  const id = `dep-decision:${input.nativeRequestId}:${input.actionTag}`;
  const summary = input.summary?.trim() || defaultDepDecisionSummary(input.actionTag);
  const outcome: OrchestrationV2Notification["outcome"] =
    input.outcome ?? (input.actionTag === "scan_error" ? "failed" : "completed");
  return yield* input.threads
    .sendToThread({
      projectId: shell.projectId,
      commandId: CommandId.make(id),
      threadId: input.threadId,
      messageId: MessageId.make(id),
      text: input.text,
      notification: {
        source: { kind: "system" },
        outcome,
        summary,
        detail: input.text,
      },
      attachments: [],
      mode: "queue",
      createdBy: "agent",
      creationSource: "server",
    })
    .pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("Dependency hold decision notice was not delivered", {
          threadId: input.threadId,
          actionTag: input.actionTag,
          cause: Cause.pretty(cause),
        }).pipe(Effect.as(false)),
      ),
    );
});

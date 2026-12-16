// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- In-process server-initiated owner approval via GuardGrantBroker (no agent thread_id required).
import * as NodeCrypto from "node:crypto";

import { argvSha256 } from "@t3tools/guard-protocol/digests";
import {
  sanitizeText,
  type GuardBrokerEvent,
  type PendingGuardRequest,
} from "@t3tools/guard-protocol/protocol";
import { redactArgvCommand } from "@t3tools/guard-protocol/redaction";
import {
  matchesRootProvisionCommand,
  parseGuardRootProvisionSpec,
  type GuardRootProvisionSpec,
} from "@t3tools/guard-protocol/root-provision-request";
import {
  rootDriftApprovalCommand,
  rootDriftApprovalRefusal,
  type RootDriftApprovalFn,
  type RootDriftApprovalResult,
} from "@t3tools/ship-queue/toolDriftRootApproval";

import { onceGrantKey, type PendingEntry } from "./GuardBrokerTypes.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import type { GuardGrantStore } from "./GuardGrantStore.ts";
import type { PendingDecision } from "./GuardRequestResolver.ts";
import { canonicalCwd } from "./GuardSocketPath.ts";

export interface SystemOwnerApprovalDeps {
  readonly pending: Map<string, PendingEntry>;
  readonly store: GuardGrantStore;
  readonly maxPending: number;
  readonly isClosed: () => boolean;
  readonly isListening: () => boolean;
  readonly getDefaultRequestTimeoutMs: () => number;
  readonly emit: (event: GuardBrokerEvent) => void;
  readonly finishPending: (
    entry: PendingEntry,
    decision: PendingDecision,
    payload: Record<string, unknown>,
    reason?: string,
  ) => void;
}

export interface SystemOwnerApprovalInput {
  readonly guard: string;
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly refusal: string;
  readonly proposedReason: string;
  readonly rootProvision?: GuardRootProvisionSpec | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Enqueues a server-owned approval modal directly on `GuardGrantBroker` without requiring an agent thread. */
export function requestSystemOwnerApproval(
  deps: SystemOwnerApprovalDeps,
  input: SystemOwnerApprovalInput,
): Promise<RootDriftApprovalResult> {
  if (deps.isClosed()) {
    return Promise.resolve({
      approved: false,
      transient: true,
      error: "guard grant broker is closed",
    });
  }
  if (!deps.isListening()) {
    return Promise.resolve({
      approved: false,
      transient: true,
      error: "guard grant broker is not listening",
    });
  }
  const cwd = canonicalCwd(input.cwd);
  const digest = argvSha256(input.command);
  const displayCommand = redactArgvCommand(input.command);
  const coalesceKey = `system\0${onceGrantKey(input.guard, digest, cwd, "")}`;

  for (const existing of deps.pending.values()) {
    if (!existing.settled && existing.coalesceKey === coalesceKey) {
      return new Promise<RootDriftApprovalResult>((resolve) => {
        existing.waiters?.add((decision, payload, reason) => {
          resolve(
            decision === "approved"
              ? { approved: true, approvedBy: String(payload.approved_by ?? "human") }
              : {
                  approved: false,
                  transient: decision === "disconnected",
                  error: reason || `request ${decision}`,
                },
          );
        });
      });
    }
  }

  if (deps.pending.size >= deps.maxPending) {
    return Promise.resolve({
      approved: false,
      transient: true,
      error: "too many pending override requests",
    });
  }

  const nowMs = Date.now();
  const timeoutMs = input.timeoutMs ?? deps.getDefaultRequestTimeoutMs();
  const requestId = `t3r_${NodeCrypto.randomBytes(10).toString("hex")}`;
  const parsedRootProvision =
    input.rootProvision !== undefined ? parseGuardRootProvisionSpec(input.rootProvision) : null;
  const rootProvision =
    parsedRootProvision?.ok &&
    matchesRootProvisionCommand(parsedRootProvision.rootProvision, displayCommand)
      ? parsedRootProvision.rootProvision
      : undefined;
  const request: PendingGuardRequest = {
    requestId,
    guard: input.guard,
    command: displayCommand,
    argvSha256: digest,
    cwd,
    refusal: sanitizeText(input.refusal, 1000),
    proposedReason: sanitizeText(input.proposedReason, 400),
    threadId: "",
    session: "ship-queue-system",
    pid: process.pid,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + timeoutMs).toISOString(),
    bundleEligible: false,
    wholeCommitGates: [],
    ...(rootProvision ? { rootProvision } : {}),
  };
  const summary = rootProvision
    ? `CI host root install: ${rootProvision.host} (${rootProvision.tools.join(", ")})`
    : displayCommand.slice(0, 3).join(" ");

  return new Promise<RootDriftApprovalResult>((resolve) => {
    const waiters = new Set<
      (decision: PendingDecision, payload: Record<string, unknown>, reason: string) => void
    >([
      (decision, payload, reason) => {
        resolve(
          decision === "approved"
            ? { approved: true, approvedBy: String(payload.approved_by ?? "human") }
            : {
                approved: false,
                transient: decision === "disconnected",
                error: reason || `request ${decision}`,
              },
        );
      },
    ]);
    const timer = setTimeout(() => {
      deps.store.recordEvent({
        ts: new Date().toISOString(),
        eventType: "expired",
        requestId,
        threadId: "",
        guard: input.guard,
        scope: "once",
        argvSha256: digest,
        command: displayCommand,
        summary,
        reason: "override request timed out waiting for owner",
      });
      deps.finishPending(
        entry,
        "expired",
        { ok: false, denied: false, error: "override request timed out waiting for owner" },
        "timed out",
      );
    }, timeoutMs);
    const entry: PendingEntry = {
      request,
      coalesceKey,
      sockets: new Set(),
      waiters,
      timer,
      storeGrant: false,
      settled: false,
    };
    deps.pending.set(requestId, entry);
    deps.store.recordEvent({
      ts: request.createdAt,
      eventType: "pending_added",
      requestId,
      threadId: "",
      guard: input.guard,
      scope: "once",
      argvSha256: digest,
      command: displayCommand,
      summary,
      reason: request.proposedReason || request.refusal,
    });
    deps.emit({ type: "pending_added", request });
  });
}

/** Builds a `RootDriftApprovalFn` backed directly by the in-process `GuardGrantBroker`. */
export function makeBrokerRootDriftApproval(broker: GuardGrantBroker): RootDriftApprovalFn {
  return (input) =>
    broker.requestSystemOwnerApproval({
      guard: "owner-check",
      command: rootDriftApprovalCommand(input),
      cwd: input.queueRoot,
      refusal: rootDriftApprovalRefusal(input),
      proposedReason: input.reason,
      ...(input.rootProvision ? { rootProvision: input.rootProvision } : {}),
    });
}

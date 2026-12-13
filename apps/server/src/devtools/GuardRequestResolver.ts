// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Owner decisions on pending guard requests: once, bundle, and plan grants.
import * as NodeCrypto from "node:crypto";

import type { DeployApprovalEnv } from "@t3tools/guard-protocol/deploy-approval";
import { computeOsvWaiverKey } from "@t3tools/guard-protocol/digests";
import { PLAN_GRANT_TTL_MS } from "@t3tools/guard-protocol/plan";
import {
  sanitizeText,
  type GuardBrokerEvent,
  type GuardGrantScope,
  type PendingGuardRequest,
} from "@t3tools/guard-protocol/protocol";
import {
  resolveGitRepoRoot,
  resolveSafeDirectoryScope,
  TASK_CAPABLE_GUARDS,
  TASK_GRANT_DEFAULT_TTL_MS,
} from "@t3tools/guard-protocol/task-grant";

import { bundleKeyOf, type PendingEntry } from "./GuardBrokerTypes.ts";
import type { GuardDeployAutoStore } from "./GuardDeployAutoStore.ts";
import { resolveDeployGuardRequest } from "./GuardDeployProtocol.ts";
import type { GuardGrantStore } from "./GuardGrantStore.ts";
import { JOB_BINDING_MAX_AGE_MS } from "./GuardJobBindings.ts";
import { OSV_WAIVER_TTL_MS } from "./GuardOnceGrants.ts";
import { writeAndCloseSocket } from "./GuardSocketFraming.ts";
import { guardThreadNoticeText, type GuardThreadNotice } from "./GuardThreadNotice.ts";

export type PendingDecision = "approved" | "denied" | "expired" | "disconnected";

export interface GuardResolverContext {
  readonly pending: Map<string, PendingEntry>;
  readonly store: GuardGrantStore;
  readonly deployAuto: GuardDeployAutoStore;
  readonly grantTtlMs: number;
  readonly broadcastGrantsChanged: () => void;
  readonly flushPendingSockets: (
    entry: PendingEntry,
    decision: PendingDecision,
    payload: Record<string, unknown>,
    reason: string,
  ) => void;
  readonly finishPending: (
    entry: PendingEntry,
    decision: PendingDecision,
    payload: Record<string, unknown>,
    reason?: string,
  ) => void;
}

export interface GuardResolveInput {
  readonly decision: "approve" | "deny";
  readonly scope?: GuardGrantScope | undefined;
  readonly deployEnv?: DeployApprovalEnv | undefined;
  readonly setAuto?: boolean | undefined;
  readonly reason?: string | undefined;
  readonly approvedVia?: string | undefined;
}

export interface GuardResolveResult {
  readonly found: boolean;
  readonly grantId?: string;
  readonly scope?: GuardGrantScope;
  readonly deployEnv?: DeployApprovalEnv;
  readonly autoEnabled?: boolean;
  readonly error?: string;
  readonly persisted?: Promise<boolean>;
}

function recordDecisionEvent(
  store: GuardGrantStore,
  req: PendingGuardRequest,
  eventType: "approved" | "denied",
  scope: GuardGrantScope,
  ts: string,
  reason: string,
  grantId?: string,
): void {
  store.recordEvent({
    ts,
    eventType,
    requestId: req.requestId,
    ...(grantId ? { grantId } : {}),
    threadId: req.threadId,
    guard: req.guard,
    scope,
    argvSha256: req.argvSha256,
    command: req.command,
    summary: req.deploy
      ? `${req.deploy.repo} deploy ${req.deploy.sha.slice(0, 7)}`
      : req.task
        ? req.task.summary
        : req.osvAdvisories
          ? `OSV waiver (${req.osvAdvisories.length} advisories)`
          : (req.bundle?.summary ??
            (req.plan ? `plan of ${req.plan.length} commands` : req.command.slice(0, 3).join(" "))),
    reason,
  });
}

export function resolveGuardRequest(
  ctx: GuardResolverContext,
  requestId: string,
  input: GuardResolveInput,
): GuardResolveResult {
  const entry = ctx.pending.get(requestId);
  if (!entry || entry.settled) return { found: false };
  const req = entry.request;
  const nowIso = new Date().toISOString();

  if (req.deploy) {
    return resolveDeployGuardRequest(ctx, entry, input, nowIso);
  }

  if (input.decision === "deny") {
    const reason = sanitizeText(input.reason, 400) || "denied by owner in T3 Code";
    recordDecisionEvent(
      ctx.store,
      req,
      "denied",
      req.task ? "task" : req.bundleEligible ? "bundle" : "once",
      nowIso,
      reason,
    );
    ctx.finishPending(entry, "denied", { ok: false, denied: true, error: reason }, reason);
    return { found: true };
  }

  const reason = sanitizeText(input.reason, 400) || req.proposedReason || "approved in T3 Code";
  const approvedVia = input.approvedVia ?? "t3-input-request";

  const canUpgradeToWorktreeTask =
    !req.task &&
    input.scope === "task" &&
    req.taskUpgradeEligible === true &&
    Boolean(entry.taskUpgradeRepo) &&
    req.threadId.length > 0 &&
    TASK_CAPABLE_GUARDS.has(req.guard.trim().toLowerCase());
  const upgradeRepoRoot = canUpgradeToWorktreeTask ? resolveGitRepoRoot(req.cwd) : "";
  const upgradeScopeDir = canUpgradeToWorktreeTask
    ? upgradeRepoRoot ||
      (entry.taskUpgradeScopeDir && resolveSafeDirectoryScope(req.cwd) === entry.taskUpgradeScopeDir
        ? entry.taskUpgradeScopeDir
        : "")
    : "";

  if (req.task || (canUpgradeToWorktreeTask && upgradeScopeDir)) {
    if (!req.threadId) {
      ctx.finishPending(entry, "denied", {
        ok: false,
        denied: true,
        error: "task grants require a verified thread_id",
      });
      return { found: true };
    }
    const guardCap = req.guard.trim().toLowerCase();
    const taskSpec = req.task ?? {
      repo: entry.taskUpgradeRepo!,
      capabilities: [guardCap],
      targets: [],
      summary: `${entry.taskUpgradeRepo!}: ${guardCap} (worktree 30m)`,
      ttlMs: TASK_GRANT_DEFAULT_TTL_MS,
    };
    const explicitRepoRoot = req.task ? resolveGitRepoRoot(req.cwd) : "";
    const explicitScopeDir =
      req.task && !explicitRepoRoot
        ? resolveSafeDirectoryScope(entry.taskUpgradeScopeDir || req.cwd)
        : "";
    if (req.task && !explicitRepoRoot && !explicitScopeDir) {
      ctx.finishPending(entry, "denied", {
        ok: false,
        denied: true,
        error: "task grant outside a git repository requires a dedicated working directory",
      });
      return { found: true };
    }
    const storedTask = ctx.store.tasks.put({
      threadId: req.threadId,
      cwd: req.task ? explicitRepoRoot : upgradeRepoRoot,
      scopeDir: req.task ? explicitScopeDir : upgradeScopeDir,
      task: taskSpec,
      reason,
      approvedVia,
      nowIso,
      worktreeScoped: !req.task || Boolean(explicitScopeDir),
    });
    if (!storedTask) {
      ctx.finishPending(entry, "denied", {
        ok: false,
        denied: false,
        error: "too many active task grants",
      });
      return { found: true };
    }
    ctx.broadcastGrantsChanged();
    recordDecisionEvent(ctx.store, req, "approved", "task", nowIso, reason, storedTask.grantId);
    ctx.finishPending(
      entry,
      "approved",
      {
        ok: true,
        grant_id: storedTask.grantId,
        scope: "task",
        reason,
        approved_by: "human",
        ...(input.approvedVia ? { approved_via: input.approvedVia } : {}),
        stored: true,
        thread_id: req.threadId,
      },
      reason,
    );
    return { found: true, grantId: storedTask.grantId, scope: "task" };
  }

  const grantId = `t3g_${NodeCrypto.randomBytes(12).toString("hex")}`;
  const wantBundle =
    input.scope === "bundle" &&
    ctx.store.canSignBundles &&
    req.threadId.length > 0 &&
    req.bundleEligible === true &&
    req.bundle !== undefined &&
    !req.plan;

  if (wantBundle && req.bundle) {
    entry.settled = true;
    clearTimeout(entry.timer);
    ctx.pending.delete(req.requestId);
    const created = ctx.store.createSignedBundle({
      grantId,
      guard: req.guard,
      threadId: req.threadId,
      cwd: req.cwd,
      bundle: req.bundle,
      reason,
      approvedVia,
      nowIso,
      initialUseCount: entry.sockets.size > 0 ? 1 : 0,
      onPersisted: ctx.broadcastGrantsChanged,
    });
    const persisted = created.persisted.then((ok) => {
      if (!ok) {
        ctx.flushPendingSockets(
          entry,
          "denied",
          { ok: false, denied: false, error: "failed to persist bundle grant" },
          "failed to persist bundle grant",
        );
        return false;
      }
      recordDecisionEvent(ctx.store, req, "approved", "bundle", nowIso, reason, grantId);
      ctx.flushPendingSockets(
        entry,
        "approved",
        {
          ok: true,
          grant_id: grantId,
          scope: "bundle",
          reason,
          approved_by: "human",
          ...(input.approvedVia ? { approved_via: input.approvedVia } : {}),
          signature: created.signature,
          thread_id: req.threadId,
        },
        reason,
      );
      return true;
    });
    return { found: true, grantId, scope: "bundle", persisted };
  }

  const isOsvWaiver = Boolean(req.osvAdvisories && req.osvAdvisories.length > 0);
  if (
    entry.storeGrant ||
    isOsvWaiver ||
    (entry.sockets.size === 0 && (entry.waiters?.size ?? 0) === 0)
  ) {
    if (!req.threadId) {
      ctx.finishPending(entry, "denied", {
        ok: false,
        denied: true,
        error: "override requests require a verified thread_id",
      });
      return { found: true };
    }
    if (!ctx.store.once.canAdd(req.plan?.length ?? 1)) {
      ctx.finishPending(entry, "denied", {
        ok: false,
        denied: false,
        error: "too many pre-approved grants pending",
      });
      return { found: true };
    }
    if (req.plan) {
      ctx.store.once.putPlan({
        grantId,
        entries: req.plan,
        cwd: req.cwd,
        threadId: req.threadId,
        reason,
        approvedVia: input.approvedVia,
        expiresAtMs: Date.now() + PLAN_GRANT_TTL_MS,
      });
    } else if (isOsvWaiver && req.osvAdvisories) {
      const osvWaiverKey = computeOsvWaiverKey(req.osvAdvisories);
      ctx.store.once.put({
        grantId,
        guard: req.guard,
        argvSha256: req.argvSha256,
        cwd: req.cwd,
        reason,
        approvedBy: "human",
        approvedVia: input.approvedVia,
        threadId: req.threadId,
        osvWaiverKey,
        reusable: true,
        ...(req.jobId ? { jobId: req.jobId } : {}),
        expiresAtMs: Date.now() + (req.jobId ? JOB_BINDING_MAX_AGE_MS : OSV_WAIVER_TTL_MS),
      });
    } else {
      const actionDigest = req.jobId
        ? req.bundle
          ? bundleKeyOf(req.guard, req.bundle)
          : req.argvSha256
        : undefined;
      ctx.store.once.put({
        grantId,
        guard: req.guard,
        argvSha256: req.argvSha256,
        cwd: req.cwd,
        reason,
        approvedBy: "human",
        approvedVia: input.approvedVia,
        threadId: req.threadId,
        ...(req.jobId && actionDigest ? { jobId: req.jobId, actionDigest } : {}),
        expiresAtMs: Date.now() + (req.jobId ? JOB_BINDING_MAX_AGE_MS : ctx.grantTtlMs),
      });
    }
  }

  recordDecisionEvent(ctx.store, req, "approved", "once", nowIso, reason, grantId);
  ctx.finishPending(
    entry,
    "approved",
    {
      ok: true,
      grant_id: grantId,
      scope: "once",
      reason,
      approved_by: "human",
      ...(input.approvedVia ? { approved_via: input.approvedVia } : {}),
      ...(entry.storeGrant ? { stored: true } : {}),
      thread_id: req.threadId,
    },
    reason,
  );
  return { found: true, grantId, scope: "once" };
}

/** Notifies every waiting socket, in-process waiter, subscriber, and idle thread for a settled entry. */
export function flushPendingEntry(
  entry: PendingEntry,
  decision: PendingDecision,
  payload: Record<string, unknown>,
  reason: string,
  deps: {
    readonly emit: (event: GuardBrokerEvent) => void;
    readonly notifyThread?: ((notice: GuardThreadNotice) => void) | undefined;
  },
): void {
  const nobodyWaiting = entry.sockets.size === 0 && (entry.waiters?.size ?? 0) === 0;
  for (const sock of entry.sockets) writeAndCloseSocket(sock, payload);
  entry.sockets.clear();
  if (entry.waiters) {
    for (const waiter of entry.waiters) waiter(decision, payload, reason);
    entry.waiters.clear();
  }
  deps.emit({ type: "pending_resolved", requestId: entry.request.requestId, decision });
  const threadId = entry.request.threadId;
  if (nobodyWaiting && threadId && decision !== "disconnected" && deps.notifyThread) {
    try {
      deps.notifyThread({
        threadId,
        requestId: entry.request.requestId,
        decision,
        text: guardThreadNoticeText(entry.request, decision, reason),
        guard: entry.request.guard,
        ...(entry.request.jobId ? { jobId: entry.request.jobId } : {}),
      });
    } catch {
      // notification is best-effort; the decision already stands
    }
  }
}

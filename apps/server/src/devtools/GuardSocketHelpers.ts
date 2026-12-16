// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Helpers for GuardSocketProtocol (control ops, task grants, OSV waivers, pending enqueue, task replies).
import * as NodeCrypto from "node:crypto";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";

import type { GuardDeployRequestSpec } from "@t3tools/guard-protocol/deploy-request";
import { normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import { planEntryDigest } from "@t3tools/guard-protocol/plan";
import {
  sanitizeText,
  SYSTEM_OVERRIDE_SESSION,
  type GuardBundleSpec,
  type GuardPlanEntry,
  type PendingGuardRequest,
} from "@t3tools/guard-protocol/protocol";
import {
  matchesRootProvisionCommand,
  parseGuardRootProvisionSpec,
  type GuardRootProvisionSpec,
} from "@t3tools/guard-protocol/root-provision-request";
import {
  parseTaskSpec,
  resolveGitOriginSlug,
  resolveGitRepoRoot,
  resolveSafeDirectoryScope,
  TASK_CAPABLE_GUARDS,
  TASK_GUARD,
  type GuardTaskSpec,
} from "@t3tools/guard-protocol/task-grant";

import { bundleKeyOf, onceGrantKey, type PendingEntry } from "./GuardBrokerTypes.ts";
import type { DeployEnvTargetMap } from "./GuardDeployTargets.ts";
import type { GuardGrantStore } from "./GuardGrantStore.ts";
import { SYSTEM_JOB_THREAD_ID } from "./GuardJobBindings.ts";
import { verifyQueueWorkerMergedJob } from "./GuardQueueWorker.ts";
import { attachPendingSocketClose, writeAndCloseSocket } from "./GuardSocketFraming.ts";
import type { GuardProtocolContext } from "./GuardSocketProtocol.ts";
import type { StoredTaskGrant } from "./GuardTaskGrants.ts";

const MAX_OSV_ADVISORIES = 64;
const OSV_ADVISORY_RE = /^[A-Za-z0-9._:@/-]{3,160}$/;
const MIN_REQUEST_TIMEOUT_MS = 5_000;
const MAX_REQUEST_TIMEOUT_MS = 600_000;

export function parseTaskRequestMessage(
  op: string,
  guard: string,
  msg: Record<string, unknown>,
):
  | { readonly ok: true; readonly task: GuardTaskSpec | undefined }
  | { readonly ok: false; readonly error: string } {
  if (msg.task === undefined && guard !== TASK_GUARD) {
    return { ok: true, task: undefined };
  }
  if (op !== "request" || guard !== TASK_GUARD) {
    return { ok: false, error: "task grants require op 'request' with guard 'task'" };
  }
  const parsed = parseTaskSpec(msg.task);
  if (!parsed.ok) return parsed;
  return { ok: true, task: parsed.task };
}

export function parseOsvAdvisories(
  raw: unknown,
):
  | { readonly ok: true; readonly advisories: ReadonlyArray<string> | undefined }
  | { readonly ok: false; readonly error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, advisories: undefined };
  }
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_OSV_ADVISORIES) {
    return { ok: false, error: `osv_advisories must have 1..${MAX_OSV_ADVISORIES} entries` };
  }
  const set = new Set<string>();
  for (const item of raw) {
    const cleaned = sanitizeText(item, 160);
    if (!cleaned || !OSV_ADVISORY_RE.test(cleaned)) {
      return { ok: false, error: "invalid OSV advisory identifier" };
    }
    set.add(cleaned);
  }
  return { ok: true, advisories: Array.from(set).toSorted() };
}

/** Matches exact argvSha256 (handling cross-guard redaction differences) OR bound planEntryDigest. */
export function planMatchesValidatedCommand(
  plan: ReadonlyArray<GuardPlanEntry>,
  validated: { readonly argvSha256: string; readonly digest: string },
): boolean {
  return plan.some(
    (entry) =>
      entry.argvSha256 === validated.argvSha256 || planEntryDigest(entry) === validated.digest,
  );
}

/** Handles `identify`, `bind_job`, `job_merged`, `deploy_anchor`, and `deploy_done` socket control operations. */
export async function handleGuardControlOp(
  op: "identify" | "bind_job" | "job_merged" | "deploy_anchor" | "deploy_done",
  socket: NodeNet.Socket,
  msg: Record<string, unknown>,
  ctx: GuardProtocolContext,
): Promise<void> {
  const peer = await ctx.resolvePeer(socket);
  if (ctx.isClosed() || socket.destroyed) return;
  if (!peer.verified) {
    writeAndCloseSocket(socket, { ok: false, error: peer.error });
    return;
  }
  if (op === "identify") {
    writeAndCloseSocket(socket, {
      ok: true,
      ...(peer.peerPid !== undefined && peer.peerPid > 0 ? { pid: peer.peerPid } : {}),
      thread_id: peer.threadId,
    });
    return;
  }
  if (op === "deploy_anchor") {
    if (!peer.peerPid || !ctx.queueWorkerTrust.isTrustedWorker(peer.peerPid)) {
      writeAndCloseSocket(socket, {
        ok: false,
        activated: 0,
        error: "caller is not a trusted ship-queue worker",
      });
      return;
    }
    const repo = typeof msg.repo === "string" ? sanitizeText(msg.repo, 200) : "";
    const childPid =
      typeof msg.child_pid === "number" && Number.isInteger(msg.child_pid) ? msg.child_pid : 0;
    const activated =
      peer.peerPid > 1 && childPid > 1
        ? ctx.store.tasks.anchorDeployChild({
            workerPid: peer.peerPid,
            childPid,
            repo: repo || undefined,
          })
        : 0;
    if (activated > 0) ctx.broadcastGrantsChanged();
    writeAndCloseSocket(
      socket,
      activated > 0
        ? { ok: true, activated }
        : {
            ok: false,
            activated: 0,
            error: "no matching pending deploy grant or child process not owned by caller",
          },
    );
    return;
  }
  if (op === "deploy_done") {
    const repo = typeof msg.repo === "string" ? sanitizeText(msg.repo, 200) : "";
    const revoked =
      peer.peerPid !== undefined && peer.peerPid > 1
        ? ctx.store.tasks.revokeDeployForAnchor(peer.peerPid, repo || undefined)
        : 0;
    if (revoked > 0) ctx.broadcastGrantsChanged();
    writeAndCloseSocket(socket, { ok: true, revoked });
    return;
  }
  if (op === "job_merged") {
    const merged = verifyQueueWorkerMergedJob(ctx.queueWorkerTrust, ctx.jobBindings, {
      peerPid: peer.peerPid,
      jobId: typeof msg.job_id === "string" ? msg.job_id : "",
    });
    if (!merged.ok) {
      writeAndCloseSocket(socket, merged);
      return;
    }
    const revoked = await ctx.onJobMerged(merged);
    writeAndCloseSocket(socket, { ok: true, revoked });
    return;
  }
  const bound = ctx.jobBindings.bind(ctx.queueWorkerTrust, {
    peerPid: peer.peerPid,
    threadId: peer.threadId,
    jobId: typeof msg.job_id === "string" ? msg.job_id : "",
    worktree: typeof msg.cwd === "string" ? msg.cwd : "",
    branch: sanitizeText(msg.branch, 200),
  });
  writeAndCloseSocket(socket, bound.ok ? { ok: true, thread_id: peer.threadId } : bound);
}

export function writeTaskGrantReply(input: {
  readonly socket: NodeNet.Socket;
  readonly store: GuardGrantStore;
  readonly grant: StoredTaskGrant;
  readonly recordUse: boolean;
  readonly broadcastGrantsChanged: () => void;
  readonly effectiveThreadId: string;
  readonly guard: string;
  readonly digest: string;
  readonly displayCommand: ReadonlyArray<string>;
}): void {
  const { socket, store, grant, recordUse, broadcastGrantsChanged, effectiveThreadId } = input;
  const nowIso = new Date().toISOString();
  if (recordUse) {
    store.tasks.recordUse(grant.grantId, nowIso);
    broadcastGrantsChanged();
    store.recordEvent({
      ts: nowIso,
      eventType: "used",
      grantId: grant.grantId,
      threadId: effectiveThreadId || grant.threadId,
      guard: input.guard,
      scope: "task",
      argvSha256: input.digest,
      command: input.displayCommand,
      summary: grant.summary,
      reason: grant.reason,
    });
  }
  writeAndCloseSocket(socket, {
    ok: true,
    grant_id: grant.grantId,
    scope: "task",
    reason: grant.reason,
    approved_by: "human",
    approved_via: grant.approvedVia,
    thread_id: effectiveThreadId || grant.threadId,
  });
}

export function prepareOrReuseTaskGrantRequest(input: {
  readonly socket: NodeNet.Socket;
  readonly ctx: GuardProtocolContext;
  readonly task: GuardTaskSpec;
  readonly cwd: string;
  readonly effectiveThreadId: string;
}):
  | { readonly handled: true }
  | { readonly handled: false; readonly taskCwd: string; readonly taskScopeDir: string } {
  const repoRoot = resolveGitRepoRoot(input.cwd);
  if (!repoRoot && input.task.capabilities.includes("gh")) {
    writeAndCloseSocket(input.socket, {
      ok: false,
      error: "task grant for gh must run inside a git repository",
    });
    return { handled: true };
  }
  const safeScopeDir = repoRoot ? "" : resolveSafeDirectoryScope(input.cwd);
  if (!repoRoot && !safeScopeDir) {
    writeAndCloseSocket(input.socket, {
      ok: false,
      error: "task grant outside a git repository requires a dedicated working directory",
    });
    return { handled: true };
  }
  const taskCwd = repoRoot || safeScopeDir;
  if (input.effectiveThreadId) {
    const covering = input.ctx.store.tasks.findCoveringGrant({
      threadId: input.effectiveThreadId,
      task: input.task,
      cwd: taskCwd,
    });
    if (covering) {
      writeAndCloseSocket(input.socket, {
        ok: true,
        already_approved: true,
        scope: "task",
        grant_id: covering.grantId,
        reason: covering.reason,
        approved_by: "human",
        approved_via: covering.approvedVia,
        thread_id: covering.threadId || input.effectiveThreadId,
      });
      return { handled: true };
    }
  }
  return { handled: false, taskCwd, taskScopeDir: safeScopeDir };
}

export function enqueuePendingGuardRequest(input: {
  readonly socket: NodeNet.Socket;
  readonly msg: Record<string, unknown>;
  readonly ctx: GuardProtocolContext;
  readonly guard: string;
  readonly displayCommand: ReadonlyArray<string>;
  readonly digest: string;
  readonly cwd: string;
  readonly reqRepo?: string | undefined;
  readonly effectiveThreadId: string;
  readonly peerPid: number | undefined;
  readonly wait: boolean;
  readonly storeGrant: boolean;
  readonly jobId: string;
  readonly bundle: GuardBundleSpec | undefined;
  readonly bundleEligible: boolean;
  readonly wholeCommitGates: ReadonlyArray<string>;
  readonly plan: ReadonlyArray<GuardPlanEntry> | undefined;
  readonly task: GuardTaskSpec | undefined;
  readonly taskScopeDir?: string | undefined;
  readonly osvAdvisories: ReadonlyArray<string> | undefined;
  readonly deploy: GuardDeployRequestSpec | undefined;
  readonly deployFleetTargets?: DeployEnvTargetMap | undefined;
}): void {
  const { socket, msg, ctx, guard, displayCommand, digest, cwd, effectiveThreadId } = input;
  const {
    wait,
    storeGrant,
    jobId,
    bundle,
    bundleEligible,
    wholeCommitGates,
    plan,
    task,
    osvAdvisories,
    deploy,
  } = input;

  const coalesceKey = deploy
    ? `deploy\0${deploy.repo}\0${deploy.sha}\0${effectiveThreadId}`
    : task
      ? `task\0${task.repo}\0${task.capabilities.join(",")}\0${task.targets.join(",")}\0${task.env ?? ""}\0${effectiveThreadId}`
      : plan
        ? `plan\0${plan.map((c) => JSON.stringify(c)).join("\0")}\0${cwd}\0${effectiveThreadId}`
        : bundleEligible && bundle
          ? `bundle\0${bundleKeyOf(guard, bundle)}\0${effectiveThreadId}`
          : `once\0${onceGrantKey(guard, digest, cwd, effectiveThreadId)}\0${jobId}`;

  for (const existing of ctx.pending.values()) {
    if (!existing.settled && existing.coalesceKey === coalesceKey) {
      if (storeGrant || !wait) existing.storeGrant = true;
      if (wait) {
        attachPendingSocketClose(socket, existing, ctx.store, ctx.finishPending);
      } else {
        writeAndCloseSocket(socket, {
          ok: true,
          queued: true,
          coalesced: true,
          request_id: existing.request.requestId,
          expires_at: existing.request.expiresAt,
        });
      }
      return;
    }
  }

  if (ctx.pending.size >= ctx.maxPending) {
    writeAndCloseSocket(socket, { ok: false, error: "too many pending override requests" });
    return;
  }

  const rawTimeoutSec = typeof msg.timeout === "number" ? msg.timeout : undefined;
  const timeoutMs =
    rawTimeoutSec !== undefined && Number.isFinite(rawTimeoutSec)
      ? Math.max(
          MIN_REQUEST_TIMEOUT_MS,
          Math.min(MAX_REQUEST_TIMEOUT_MS, Math.round(rawTimeoutSec * 1000)),
        )
      : ctx.getDefaultRequestTimeoutMs();
  const nowMs = Date.now();
  const requestId = `t3r_${NodeCrypto.randomBytes(10).toString("hex")}`;
  const reportedPid =
    typeof msg.pid === "number" && Number.isInteger(msg.pid) && msg.pid > 0 ? msg.pid : 0;
  const session = !effectiveThreadId
    ? SYSTEM_OVERRIDE_SESSION
    : sanitizeText(msg.session, 128) ||
      (effectiveThreadId === SYSTEM_JOB_THREAD_ID ? SYSTEM_JOB_THREAD_ID : "");
  const guardNorm = guard.trim().toLowerCase();
  const isTaskUpgradeCandidate =
    Boolean(effectiveThreadId) &&
    effectiveThreadId !== SYSTEM_JOB_THREAD_ID &&
    !deploy &&
    !task &&
    !plan &&
    !bundleEligible &&
    !(osvAdvisories && osvAdvisories.length > 0) &&
    TASK_CAPABLE_GUARDS.has(guardNorm);
  const upgradeRepoRoot = isTaskUpgradeCandidate ? resolveGitRepoRoot(cwd) : "";
  const safeDirectoryScope =
    isTaskUpgradeCandidate && !upgradeRepoRoot && guardNorm !== "gh"
      ? resolveSafeDirectoryScope(cwd)
      : "";
  const taskUpgradeScopeDir = input.taskScopeDir || upgradeRepoRoot || safeDirectoryScope;
  const taskUpgradeRepo = upgradeRepoRoot
    ? resolveGitOriginSlug(upgradeRepoRoot) ||
      input.reqRepo ||
      normalizeRepoSlug(NodePath.basename(upgradeRepoRoot))
    : safeDirectoryScope
      ? input.reqRepo || normalizeRepoSlug(NodePath.basename(safeDirectoryScope))
      : "";
  const taskUpgradeEligible = Boolean(taskUpgradeRepo && taskUpgradeScopeDir);
  let rootProvision: GuardRootProvisionSpec | undefined;
  if (guard === "owner-check" && msg.root_provision !== undefined) {
    const parsedRoot = parseGuardRootProvisionSpec(msg.root_provision);
    if (parsedRoot.ok && matchesRootProvisionCommand(parsedRoot.rootProvision, displayCommand)) {
      rootProvision = parsedRoot.rootProvision;
    }
  }
  const request: PendingGuardRequest = {
    requestId,
    guard,
    command: displayCommand,
    argvSha256: digest,
    cwd,
    refusal: sanitizeText(msg.refusal, 1000),
    proposedReason: sanitizeText(msg.proposed_reason, 400),
    threadId: effectiveThreadId,
    session,
    pid: input.peerPid && input.peerPid > 0 ? input.peerPid : reportedPid,
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + timeoutMs).toISOString(),
    ...(bundle ? { bundle } : {}),
    bundleEligible: plan || deploy || task ? false : bundleEligible,
    wholeCommitGates,
    ...(plan ? { plan } : {}),
    ...(task ? { task } : {}),
    ...(osvAdvisories ? { osvAdvisories } : {}),
    ...(jobId ? { jobId } : {}),
    ...(deploy ? { deploy } : {}),
    ...(rootProvision ? { rootProvision } : {}),
    ...(taskUpgradeEligible ? { taskUpgradeEligible: true } : {}),
  };

  const summary = deploy
    ? `${deploy.repo} deploy ${deploy.sha.slice(0, 7)}`
    : rootProvision
      ? `CI host root install: ${rootProvision.host} (${rootProvision.tools.join(", ")})`
      : task
        ? task.summary
        : osvAdvisories
          ? `OSV waiver (${osvAdvisories.length} advisories)`
          : (bundle?.summary ?? displayCommand.slice(0, 3).join(" "));
  const scope = task ? "task" : bundleEligible && !deploy ? "bundle" : "once";
  const timer = setTimeout(() => {
    ctx.store.recordEvent({
      ts: new Date().toISOString(),
      eventType: "expired",
      requestId,
      threadId: effectiveThreadId,
      guard,
      scope,
      argvSha256: digest,
      command: displayCommand,
      summary,
      reason: "override request timed out waiting for owner",
    });
    ctx.finishPending(
      entry,
      "expired",
      { ok: false, denied: false, error: "override request timed out waiting for owner" },
      "timed out",
    );
  }, timeoutMs);

  const entry: PendingEntry = {
    request,
    coalesceKey,
    sockets: new Set<NodeNet.Socket>(),
    timer,
    storeGrant,
    ...(taskUpgradeRepo ? { taskUpgradeRepo } : {}),
    ...(taskUpgradeScopeDir ? { taskUpgradeScopeDir } : {}),
    ...(input.deployFleetTargets ? { deployFleetTargets: input.deployFleetTargets } : {}),
    settled: false,
  };
  ctx.pending.set(requestId, entry);

  if (wait) {
    attachPendingSocketClose(socket, entry, ctx.store, ctx.finishPending);
  } else {
    writeAndCloseSocket(socket, {
      ok: true,
      queued: true,
      request_id: requestId,
      expires_at: request.expiresAt,
    });
  }

  ctx.store.recordEvent({
    ts: request.createdAt,
    eventType: "pending_added",
    requestId,
    threadId: effectiveThreadId,
    guard,
    scope,
    argvSha256: digest,
    command: displayCommand,
    summary,
    reason: request.proposedReason || request.refusal,
  });
  ctx.emit({ type: "pending_added", request });
}

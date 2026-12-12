// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off - NDJSON wire frame handling and RPC dispatch for GuardGrantBroker.
import type * as NodeNet from "node:net";

import { computeOsvWaiverKey, normalizeRepoSlug } from "@t3tools/guard-protocol/digests";
import { PLAN_GUARD, parsePlanEntries } from "@t3tools/guard-protocol/plan";
import {
  parseBundleSpec,
  sanitizeText,
  validateGuardAndCommand,
  type GuardBrokerEvent,
} from "@t3tools/guard-protocol/protocol";

import {
  bundleKeyOf,
  type GuardRequestStatusLookup,
  type PendingEntry,
} from "./GuardBrokerTypes.ts";
import type { GuardDeployAutoStore } from "./GuardDeployAutoStore.ts";
import {
  parseDeployRequestMessage,
  resolveAuthoritativeDeploySpec,
  tryAutoApproveDeployRequest,
} from "./GuardDeployProtocol.ts";
import type { GuardGrantStore } from "./GuardGrantStore.ts";
import type { GuardJobBindings } from "./GuardJobBindings.ts";
import type { PeerThreadResolution } from "./GuardPeerIdentity.ts";
import {
  verifyQueueWorkerDeployJob,
  verifyQueueWorkerJob,
  type QueueWorkerTrust,
} from "./GuardQueueWorker.ts";
import {
  attachGuardLineReader,
  writeAndCloseSocket,
  writeBundleGrantReply,
  writeOnceGrantReply,
} from "./GuardSocketFraming.ts";
import {
  enqueuePendingGuardRequest,
  handleGuardControlOp,
  parseOsvAdvisories,
  parseTaskRequestMessage,
  planMatchesValidatedCommand,
  tryReuseCoveringTaskGrant,
  writeTaskGrantReply,
} from "./GuardSocketHelpers.ts";
import { canonicalCwd } from "./GuardSocketPath.ts";
import { resolveGitRepoRoot } from "./GuardTaskScope.ts";

export interface GuardProtocolContext {
  readonly isClosed: () => boolean;
  readonly getDefaultRequestTimeoutMs: () => number;
  readonly maxPending: number;
  readonly pending: Map<string, PendingEntry>;
  readonly store: GuardGrantStore;
  readonly deployAuto: GuardDeployAutoStore;
  readonly resolvePeer: (socket: NodeNet.Socket) => Promise<PeerThreadResolution>;
  readonly emit: (event: GuardBrokerEvent) => void;
  readonly broadcastGrantsChanged: () => void;
  readonly finishPending: (
    entry: PendingEntry,
    decision: "approved" | "denied" | "expired" | "disconnected",
    payload: Record<string, unknown>,
    reason?: string,
  ) => void;
  readonly queueWorkerTrust: QueueWorkerTrust;
  readonly jobBindings: GuardJobBindings;
  readonly lookupRequestStatus?: (
    id: string,
    threadId: string,
  ) => GuardRequestStatusLookup | undefined;
  readonly onJobMerged: (input: {
    readonly repo: string;
    readonly branch: string;
    readonly worktree?: string | undefined;
    readonly pr?: number | undefined;
  }) => Promise<number>;
}

export function attachGuardSocketReader(
  socket: NodeNet.Socket,
  activeSockets: Set<NodeNet.Socket>,
  ctx: GuardProtocolContext,
): void {
  attachGuardLineReader(socket, activeSockets, ctx.isClosed, (line) =>
    handleGuardProtocolMessage(socket, line, ctx),
  );
}

async function handleGuardProtocolMessage(
  socket: NodeNet.Socket,
  line: string,
  ctx: GuardProtocolContext,
): Promise<void> {
  if (ctx.isClosed()) {
    writeAndCloseSocket(socket, { ok: false, denied: false, error: "broker closed" });
    return;
  }
  let msg: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      writeAndCloseSocket(socket, { ok: false, error: "invalid JSON object" });
      return;
    }
    msg = parsed as Record<string, unknown>;
  } catch {
    writeAndCloseSocket(socket, { ok: false, error: "malformed JSON" });
    return;
  }
  if (msg.v !== 1 && msg.v !== 2) {
    writeAndCloseSocket(socket, { ok: false, error: "unsupported protocol version" });
    return;
  }

  const op = typeof msg.op === "string" ? msg.op : "";
  if (
    op === "identify" ||
    op === "bind_job" ||
    op === "job_merged" ||
    op === "deploy_anchor" ||
    op === "deploy_done"
  ) {
    await handleGuardControlOp(op, socket, msg, ctx);
    return;
  }
  if (op !== "peek" && op !== "check" && op !== "use" && op !== "request") {
    writeAndCloseSocket(socket, { ok: false, error: "unsupported op" });
    return;
  }
  if (op === "request" && msg.no_owner_modal === true) {
    writeAndCloseSocket(socket, {
      ok: false,
      denied: true,
      error: "self-fixable refusal does not accept an owner override modal",
    });
    return;
  }

  const validated = validateGuardAndCommand(msg.guard, msg.command, msg.argv_sha256);
  if (!validated.ok) {
    writeAndCloseSocket(socket, { ok: false, error: validated.error });
    return;
  }
  const parsedBundle = parseBundleSpec(msg.bundle, validated.guard);
  if (!parsedBundle.ok) {
    writeAndCloseSocket(socket, { ok: false, error: parsedBundle.error });
    return;
  }
  const parsedTask = parseTaskRequestMessage(op, validated.guard, msg);
  if (!parsedTask.ok) {
    writeAndCloseSocket(socket, { ok: false, error: parsedTask.error });
    return;
  }
  const parsedOsv = parseOsvAdvisories(msg.osv_advisories ?? msg.osvAdvisories);
  if (!parsedOsv.ok) {
    writeAndCloseSocket(socket, { ok: false, error: parsedOsv.error });
    return;
  }
  if (
    parsedOsv.advisories &&
    parsedOsv.advisories.length > 0 &&
    (validated.guard !== "ship-queue" || typeof msg.job_id !== "string" || !msg.job_id.trim())
  ) {
    writeAndCloseSocket(socket, {
      ok: false,
      error: "OSV advisory waivers require guard 'ship-queue' and a verified job_id",
    });
    return;
  }

  const parsedPlan = msg.plan === undefined ? null : parsePlanEntries(msg.plan);
  if (parsedPlan && !parsedPlan.ok) {
    writeAndCloseSocket(socket, { ok: false, error: parsedPlan.error });
    return;
  }
  const plan = parsedPlan?.ok ? parsedPlan.entries : undefined;
  if (
    plan &&
    (op !== "request" ||
      validated.guard !== PLAN_GUARD ||
      !planMatchesValidatedCommand(plan, validated))
  ) {
    writeAndCloseSocket(socket, {
      ok: false,
      error: "plan requests use guard 'plan' and list their command",
    });
    return;
  }

  const parsedDeploy = parseDeployRequestMessage(op, validated.guard, msg);
  if (!parsedDeploy.ok) {
    writeAndCloseSocket(socket, { ok: false, error: parsedDeploy.error });
    return;
  }

  const cwd = typeof msg.cwd === "string" ? canonicalCwd(msg.cwd) : "";
  const reqThreadId = sanitizeText(msg.thread_id, 128);
  const reqRepo =
    typeof msg.repo === "string" ? normalizeRepoSlug(sanitizeText(msg.repo, 200)) : "";
  const reqTarget = typeof msg.target === "string" ? sanitizeText(msg.target, 128) : "";
  const jobId = typeof msg.job_id === "string" ? msg.job_id : "";
  const peer = await ctx.resolvePeer(socket);
  if (ctx.isClosed() || socket.destroyed) return;
  if (!peer.verified) {
    writeAndCloseSocket(socket, { ok: false, error: peer.error });
    return;
  }
  let effectiveThreadId = peer.threadId;
  let deployPrimary: string | undefined;
  if (jobId) {
    if (parsedDeploy.deploy) {
      const worker = verifyQueueWorkerDeployJob(ctx.queueWorkerTrust, ctx.jobBindings, {
        peerPid: peer.peerPid,
        jobId,
        repo: parsedDeploy.deploy.repo,
      });
      if (!worker.ok) {
        writeAndCloseSocket(socket, { ok: false, error: worker.error });
        return;
      }
      effectiveThreadId = worker.threadId;
      deployPrimary = worker.primary;
    } else {
      const worker = verifyQueueWorkerJob(ctx.queueWorkerTrust, ctx.jobBindings, {
        peerPid: peer.peerPid,
        jobId,
        guard: validated.guard,
        command: validated.command,
        cwd,
        digest: validated.digest,
        bundle: parsedBundle.bundle,
        osvAdvisories: parsedOsv.advisories,
      });
      if (!worker.ok) {
        writeAndCloseSocket(socket, { ok: false, error: worker.error });
        return;
      }
      effectiveThreadId = worker.threadId;
    }
  }
  if (reqThreadId && reqThreadId !== effectiveThreadId) {
    writeAndCloseSocket(socket, { ok: false, error: "thread_id does not match caller process" });
    return;
  }

  const resolvedDeploy = parsedDeploy.deploy
    ? await resolveAuthoritativeDeploySpec(
        ctx.queueWorkerTrust.queueRoot,
        parsedDeploy.deploy,
        deployPrimary,
      )
    : undefined;
  if (ctx.isClosed() || socket.destroyed) return;
  if (resolvedDeploy && !resolvedDeploy.ok) {
    writeAndCloseSocket(socket, { ok: false, error: resolvedDeploy.error });
    return;
  }
  const deploy = resolvedDeploy?.spec;
  const deployFleetTargets = resolvedDeploy?.fleetTargets;
  if (
    deploy &&
    tryAutoApproveDeployRequest({
      deploy,
      fleetTargets: deployFleetTargets,
      effectiveThreadId,
      peerPid: peer.peerPid,
      store: ctx.store,
      deployAuto: ctx.deployAuto,
      broadcastGrantsChanged: ctx.broadcastGrantsChanged,
      writeReply: (payload) => writeAndCloseSocket(socket, payload),
    })
  ) {
    return;
  }

  const osvWaiverKey =
    parsedOsv.advisories && parsedOsv.advisories.length > 0
      ? computeOsvWaiverKey(parsedOsv.advisories)
      : "";
  const jobActionDigest = jobId
    ? parsedBundle.bundle
      ? bundleKeyOf(validated.guard, parsedBundle.bundle)
      : osvWaiverKey || validated.digest
    : "";
  const matchedOnce = deploy
    ? null
    : osvWaiverKey && jobId && validated.guard === "ship-queue"
      ? (ctx.store.lookupOsvWaiver(
          validated.guard,
          validated.digest,
          cwd,
          effectiveThreadId,
          osvWaiverKey,
        ) ??
        ctx.store.lookupJobOnce(validated.guard, jobActionDigest, cwd, effectiveThreadId, jobId))
      : jobId
        ? ctx.store.lookupJobOnce(validated.guard, jobActionDigest, cwd, effectiveThreadId, jobId)
        : ctx.store.lookupOnce(validated.guard, validated.digest, cwd, effectiveThreadId);
  const matchedBundle =
    !deploy &&
    !parsedTask.task &&
    !matchedOnce &&
    parsedBundle.bundleEligible &&
    parsedBundle.bundle &&
    effectiveThreadId
      ? await ctx.store.lookupBundle(validated.guard, parsedBundle.bundle, effectiveThreadId)
      : null;
  const matchedTask =
    !deploy && !parsedTask.task && !plan && !matchedOnce && !matchedBundle
      ? ctx.store.tasks.lookup({
          guard: validated.guard,
          repo: reqRepo || undefined,
          target: reqTarget || undefined,
          cwd,
          threadId: effectiveThreadId,
          peerPid: peer.peerPid,
        })
      : null;

  if (op === "peek") {
    writeAndCloseSocket(socket, {
      ok: matchedOnce !== null || matchedBundle !== null || matchedTask !== null,
    });
    return;
  }

  const replyOnce = (
    key: string,
    grant: NonNullable<typeof matchedOnce>["grant"],
    consume: boolean,
  ) =>
    writeOnceGrantReply({
      socket,
      store: ctx.store,
      key,
      grant,
      consume,
      effectiveThreadId,
      guard: validated.guard,
      digest: validated.digest,
      displayCommand: validated.displayCommand,
    });

  const replyBundle = (grant: NonNullable<typeof matchedBundle>, recordUse = true) =>
    writeBundleGrantReply({
      socket,
      store: ctx.store,
      grant,
      recordUse,
      broadcastGrantsChanged: ctx.broadcastGrantsChanged,
      effectiveThreadId,
      guard: validated.guard,
      digest: validated.digest,
      displayCommand: validated.displayCommand,
    });

  const replyTask = (grant: NonNullable<typeof matchedTask>, recordUse = true) =>
    writeTaskGrantReply({
      socket,
      store: ctx.store,
      grant,
      recordUse,
      broadcastGrantsChanged: ctx.broadcastGrantsChanged,
      effectiveThreadId,
      guard: validated.guard,
      digest: validated.digest,
      displayCommand: validated.displayCommand,
    });

  if (op === "check" || op === "use") {
    const consume = op === "use" || msg.v === 1;
    if (matchedOnce) return replyOnce(matchedOnce.key, matchedOnce.grant, consume);
    if (matchedBundle) return replyBundle(matchedBundle, consume);
    if (matchedTask) return replyTask(matchedTask, consume);
    const rid = typeof msg.request_id === "string" ? msg.request_id.trim() : "";
    const st =
      rid && effectiveThreadId ? ctx.lookupRequestStatus?.(rid, effectiveThreadId) : undefined;
    writeAndCloseSocket(
      socket,
      st
        ? { ok: false, request_status: st.status, ...(st.reason ? { reason: st.reason } : {}) }
        : { ok: false },
    );
    return;
  }

  const wait = msg.wait !== false;
  const storeGrant =
    plan !== undefined || parsedTask.task !== undefined || msg.store_grant === true;
  const consumeExisting = msg.consume_existing !== false && !storeGrant;
  if (matchedOnce && !plan && !parsedTask.task) {
    if (!consumeExisting) {
      writeAndCloseSocket(socket, {
        ok: true,
        already_approved: true,
        scope: "once",
        grant_id: matchedOnce.grant.grantId,
        thread_id: matchedOnce.grant.threadId || effectiveThreadId,
      });
      return;
    }
    return replyOnce(matchedOnce.key, matchedOnce.grant, true);
  }
  if (matchedBundle && !plan && !parsedTask.task) {
    if (!consumeExisting) {
      writeAndCloseSocket(socket, {
        ok: true,
        already_approved: true,
        scope: "bundle",
        grant_id: matchedBundle.grantId,
      });
      return;
    }
    return replyBundle(matchedBundle);
  }
  if (matchedTask && !plan && !parsedTask.task) {
    if (!consumeExisting) {
      writeAndCloseSocket(socket, {
        ok: true,
        already_approved: true,
        scope: "task",
        grant_id: matchedTask.grantId,
        thread_id: matchedTask.threadId || effectiveThreadId,
      });
      return;
    }
    return replyTask(matchedTask, true);
  }
  if (socket.destroyed || !socket.writable) return;
  const allowDetachedOnce =
    !effectiveThreadId &&
    wait &&
    !storeGrant &&
    !plan &&
    !parsedTask.task &&
    !deploy &&
    !jobId &&
    !osvWaiverKey;
  if (!effectiveThreadId && !allowDetachedOnce) {
    writeAndCloseSocket(socket, {
      ok: false,
      error: "override requests require a verified thread_id",
    });
    return;
  }

  if (parsedTask.task) {
    const repoRoot = resolveGitRepoRoot(cwd);
    if (!repoRoot && parsedTask.task.capabilities.includes("gh")) {
      writeAndCloseSocket(socket, {
        ok: false,
        error: "task grant for gh must run inside a git repository",
      });
      return;
    }
    if (
      tryReuseCoveringTaskGrant({
        socket,
        ctx,
        task: parsedTask.task,
        cwd: repoRoot || cwd,
        effectiveThreadId,
      })
    ) {
      return;
    }
  }

  enqueuePendingGuardRequest({
    socket,
    msg,
    ctx,
    guard: validated.guard,
    displayCommand: validated.displayCommand,
    digest: validated.digest,
    cwd: parsedTask.task ? resolveGitRepoRoot(cwd) || cwd : cwd,
    reqRepo,
    effectiveThreadId,
    peerPid: peer.peerPid,
    wait,
    storeGrant,
    jobId,
    bundle: allowDetachedOnce ? undefined : parsedBundle.bundle,
    bundleEligible: allowDetachedOnce ? false : parsedBundle.bundleEligible,
    wholeCommitGates: allowDetachedOnce ? [] : parsedBundle.wholeCommitGates,
    plan,
    task: parsedTask.task,
    osvAdvisories: parsedOsv.advisories,
    deploy,
    deployFleetTargets,
  });
}

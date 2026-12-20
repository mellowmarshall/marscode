import {
  buildGuardBasePayload,
  resolveGuardRequestTimeoutMs,
  resolveGuardSocketPath,
  sendGuardRpc,
} from "./client.ts";
import {
  DEPLOY_APPROVAL_GUARD,
  DEPLOY_APPROVAL_SHA_RE,
  isValidDeployApprovalEnv,
  type DeployApprovalEnv,
  type SignedDeployApprovalEnvelope,
} from "./deployApproval.ts";
import { normalizeRepoSlug } from "./digests.ts";
import { GUARD_PROTOCOL_VERSION } from "./protocol.ts";

const DEPLOY_CONTROL_TIMEOUT_MS = 3_000;

export interface GuardDeployTargetsSpec {
  readonly default: boolean;
  readonly test: boolean;
  readonly prod: boolean;
  readonly postMergeTest: boolean;
  readonly socials?: boolean | undefined;
}

export interface GuardDeployCommandsSpec {
  readonly default?: string | undefined;
  readonly test?: string | undefined;
  readonly prod?: string | undefined;
  readonly socials?: string | undefined;
}

export interface GuardDeployRequestSpec {
  readonly repo: string;
  readonly sha: string;
  readonly baseRef: string;
  readonly pr?: number | undefined;
  readonly title?: string | undefined;
  readonly targets: GuardDeployTargetsSpec;
  readonly commands?: GuardDeployCommandsSpec | undefined;
  readonly testSha?: string | undefined;
  readonly prodSha?: string | undefined;
  readonly postMergeSync?:
    | {
        readonly ran: boolean;
        readonly exitCode?: number | undefined;
      }
    | undefined;
  readonly prodGuard: {
    readonly allowed: boolean;
    readonly reason?: string | undefined;
  };
}

export interface DeployApprovalRequestReply {
  readonly ok: boolean;
  readonly env?: DeployApprovalEnv | undefined;
  readonly approval?: SignedDeployApprovalEnvelope | undefined;
  readonly auto?: boolean | undefined;
  readonly grantId?: string | undefined;
  readonly denied?: boolean | undefined;
  readonly skipped?: boolean | undefined;
  readonly threadId?: string | undefined;
  readonly error?: string | undefined;
  readonly errCode?: "unreachable" | "timeout" | "protocol" | undefined;
}

function cleanDeployText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  const cleaned = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

export function deployTargetAllowed(
  targets: GuardDeployTargetsSpec,
  env: DeployApprovalEnv,
): boolean {
  if (env === "default") return targets.default;
  if (env === "test") return targets.test || targets.postMergeTest;
  if (env === "prod") return targets.prod;
  if (env === "socials") return targets.socials === true;
  if (env === "default_and_socials") return targets.default && targets.socials === true;
  return (targets.test || targets.postMergeTest) && targets.prod;
}

export function parseGuardDeploySpec(
  raw: unknown,
):
  | { readonly ok: true; readonly deploy: GuardDeployRequestSpec }
  | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "deploy spec must be a JSON object" };
  }
  const rec = raw as Record<string, unknown>;
  const repo = typeof rec.repo === "string" ? normalizeRepoSlug(rec.repo) : "";
  if (!repo) return { ok: false, error: "deploy spec requires repo" };
  const sha = typeof rec.sha === "string" ? rec.sha.trim().toLowerCase() : "";
  if (!DEPLOY_APPROVAL_SHA_RE.test(sha)) {
    return { ok: false, error: "deploy spec requires a 40-character commit sha" };
  }
  const baseRef = cleanDeployText(rec.baseRef, 120) || "origin/main";
  const rawTargets = rec.targets;
  if (!rawTargets || typeof rawTargets !== "object" || Array.isArray(rawTargets)) {
    return { ok: false, error: "deploy spec requires targets" };
  }
  const tr = rawTargets as Record<string, unknown>;
  const targets: GuardDeployTargetsSpec = {
    default: tr.default === true,
    test: tr.test === true,
    prod: tr.prod === true,
    postMergeTest: tr.postMergeTest === true,
    ...(tr.socials === true ? { socials: true } : {}),
  };
  if (!targets.default && !targets.test && !targets.prod && !targets.socials) {
    return { ok: false, error: "deploy spec must declare at least one deploy target" };
  }
  const rawProdGuard = rec.prodGuard;
  const pg =
    rawProdGuard && typeof rawProdGuard === "object" && !Array.isArray(rawProdGuard)
      ? (rawProdGuard as Record<string, unknown>)
      : null;
  const prodGuardReason = cleanDeployText(pg?.reason, 240);
  const prodGuard = {
    allowed: pg?.allowed === true,
    ...(prodGuardReason ? { reason: prodGuardReason } : {}),
  };
  const pr =
    typeof rec.pr === "number" && Number.isInteger(rec.pr) && rec.pr > 0 ? rec.pr : undefined;
  const title = cleanDeployText(rec.title, 180) || undefined;
  const testSha =
    typeof rec.testSha === "string" && DEPLOY_APPROVAL_SHA_RE.test(rec.testSha.trim())
      ? rec.testSha.trim().toLowerCase()
      : undefined;
  const prodSha =
    typeof rec.prodSha === "string" && DEPLOY_APPROVAL_SHA_RE.test(rec.prodSha.trim())
      ? rec.prodSha.trim().toLowerCase()
      : undefined;
  const rawCommands = rec.commands;
  const cmdRec =
    rawCommands && typeof rawCommands === "object" && !Array.isArray(rawCommands)
      ? (rawCommands as Record<string, unknown>)
      : null;
  const cmdDefault = cleanDeployText(cmdRec?.default, 240) || undefined;
  const cmdTest = cleanDeployText(cmdRec?.test, 240) || undefined;
  const cmdProd = cleanDeployText(cmdRec?.prod, 240) || undefined;
  const cmdSocials = cleanDeployText(cmdRec?.socials, 240) || undefined;
  const commands: GuardDeployCommandsSpec | undefined =
    cmdDefault || cmdTest || cmdProd || cmdSocials
      ? {
          ...(cmdDefault ? { default: cmdDefault } : {}),
          ...(cmdTest ? { test: cmdTest } : {}),
          ...(cmdProd ? { prod: cmdProd } : {}),
          ...(cmdSocials ? { socials: cmdSocials } : {}),
        }
      : undefined;
  const rawSync = rec.postMergeSync;
  const syncRec =
    rawSync && typeof rawSync === "object" && !Array.isArray(rawSync)
      ? (rawSync as Record<string, unknown>)
      : null;
  const postMergeSync =
    syncRec && typeof syncRec.ran === "boolean"
      ? {
          ran: syncRec.ran,
          ...(typeof syncRec.exitCode === "number" && Number.isInteger(syncRec.exitCode)
            ? { exitCode: syncRec.exitCode }
            : {}),
        }
      : undefined;
  return {
    ok: true,
    deploy: {
      repo,
      sha,
      baseRef,
      ...(pr !== undefined ? { pr } : {}),
      ...(title ? { title } : {}),
      targets,
      ...(commands ? { commands } : {}),
      ...(testSha ? { testSha } : {}),
      ...(prodSha ? { prodSha } : {}),
      ...(postMergeSync ? { postMergeSync } : {}),
      prodGuard,
    },
  };
}

/**
 * Requests an interactive single-click deploy approval from MarsCode's GuardGrantBroker.
 * Waits for the owner's modal decision and returns the chosen env + Ed25519 approval envelope.
 */
export async function requestDeployApproval(input: {
  readonly deploy: GuardDeployRequestSpec;
  readonly cwd: string;
  readonly jobId?: string | undefined;
  readonly refusal?: string | undefined;
  readonly proposedReason?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly threadId?: string | undefined;
  readonly session?: string | undefined;
  readonly socketPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly allowTestOverride?: boolean | undefined;
}): Promise<DeployApprovalRequestReply> {
  const sock =
    input.socketPath ??
    resolveGuardSocketPath(input.env, { allowTestOverride: input.allowTestOverride });
  if (!sock) return { ok: false, errCode: "unreachable", error: "guard socket unavailable" };
  const timeoutMs = resolveGuardRequestTimeoutMs(input.env, input.timeoutMs);
  const socialsOnly =
    !input.deploy.targets.default &&
    !input.deploy.targets.test &&
    !input.deploy.targets.prod &&
    input.deploy.targets.socials === true;
  const payload: Record<string, unknown> = {
    ...buildGuardBasePayload({
      guard: DEPLOY_APPROVAL_GUARD,
      command: ["ship-queue", "deploy", input.deploy.repo, "--sha", input.deploy.sha],
      cwd: input.cwd,
      jobId: input.jobId,
      threadId: input.threadId,
      session: input.session,
      env: input.env,
      op: "request",
    }),
    deploy: input.deploy,
    refusal:
      input.refusal ??
      (socialsOnly
        ? `Run socials for ${input.deploy.repo} at ${input.deploy.sha.slice(0, 7)}?`
        : `Deploy ${input.deploy.repo} at ${input.deploy.sha.slice(0, 7)}?`),
    proposed_reason: input.proposedReason ?? "",
    timeout: Math.ceil(timeoutMs / 1_000),
  };
  const res = await sendGuardRpc(sock, payload, timeoutMs + 5_000);
  if (!res.ok) return { ok: false, errCode: res.errCode, error: res.errCode };
  const raw = res.data;
  const ok = raw.ok === true;
  const env = isValidDeployApprovalEnv(raw.env) ? raw.env : undefined;
  const approval =
    raw.approval && typeof raw.approval === "object" && !Array.isArray(raw.approval)
      ? (raw.approval as SignedDeployApprovalEnvelope)
      : undefined;
  if (ok && (!env || !approval)) {
    return { ok: false, errCode: "protocol", error: "broker reply missing deploy env or approval" };
  }
  return {
    ok,
    ...(env ? { env } : {}),
    ...(approval ? { approval } : {}),
    ...(raw.auto === true ? { auto: true } : {}),
    ...(typeof raw.grant_id === "string" ? { grantId: raw.grant_id } : {}),
    ...(typeof raw.denied === "boolean" ? { denied: raw.denied } : {}),
    ...(typeof raw.skipped === "boolean" ? { skipped: raw.skipped } : {}),
    ...(typeof raw.thread_id === "string" ? { threadId: raw.thread_id } : {}),
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
  };
}

/**
 * Anchors a worker's pending deploy task grant to the freshly spawned deploy script child PID
 * (verified by the broker via `/proc/<childPid>/stat` ppid + startTicks) before the child executes.
 */
export async function anchorGuardDeployChild(input: {
  readonly repo: string;
  readonly childPid: number;
  readonly socketPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly allowTestOverride?: boolean | undefined;
}): Promise<{ readonly ok: boolean; readonly activated?: number; readonly error?: string }> {
  const sock =
    input.socketPath ??
    resolveGuardSocketPath(input.env, { allowTestOverride: input.allowTestOverride });
  if (!sock) return { ok: false, error: "guard socket unavailable" };
  const res = await sendGuardRpc(
    sock,
    {
      v: GUARD_PROTOCOL_VERSION,
      op: "deploy_anchor",
      repo: input.repo,
      child_pid: input.childPid,
    },
    DEPLOY_CONTROL_TIMEOUT_MS,
  );
  if (!res.ok) return { ok: false, error: res.errCode };
  return {
    ok: res.data.ok === true,
    ...(typeof res.data.activated === "number" ? { activated: res.data.activated } : {}),
    ...(typeof res.data.error === "string" ? { error: res.data.error } : {}),
  };
}

/**
 * Tells the broker that this process finished its approved deploy run, revoking any pending or
 * active deploy task grant owned by or anchored to this caller PID.
 */
export async function notifyGuardDeployDone(input: {
  readonly repo?: string | undefined;
  readonly socketPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly allowTestOverride?: boolean | undefined;
}): Promise<{ readonly ok: boolean; readonly revoked?: number; readonly error?: string }> {
  const sock =
    input.socketPath ??
    resolveGuardSocketPath(input.env, { allowTestOverride: input.allowTestOverride });
  if (!sock) return { ok: false, error: "guard socket unavailable" };
  const res = await sendGuardRpc(
    sock,
    {
      v: GUARD_PROTOCOL_VERSION,
      op: "deploy_done",
      ...(input.repo ? { repo: input.repo } : {}),
    },
    DEPLOY_CONTROL_TIMEOUT_MS,
  );
  if (!res.ok) return { ok: false, error: res.errCode };
  return {
    ok: res.data.ok === true,
    ...(typeof res.data.revoked === "number" ? { revoked: res.data.revoked } : {}),
    ...(typeof res.data.error === "string" ? { error: res.data.error } : {}),
  };
}

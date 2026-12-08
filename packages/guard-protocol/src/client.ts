// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - TypeScript Unix-socket client for MarsCode GuardGrantBroker.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

import type { WireGuardBundle } from "./bundleInspect.ts";
import { argvSha256 } from "./digests.ts";
import {
  GUARD_PROTOCOL_VERSION,
  guardDisplayCommand,
  type GuardGrantScope,
  type GuardPlanEntry,
} from "./protocol.ts";
import {
  canonicalReal,
  DEFAULT_GUARD_SOCKET_NAME,
  defaultGuardSocketDir,
  verifyLinuxSocketPeer,
} from "./socketPeer.ts";
import type { GuardTaskSpec } from "./taskGrant.ts";

const GUARD_SOCKET_ENV = "T3_GUARD_GRANT_SOCKET";
const GUARD_TIMEOUT_ENV = "T3_GUARD_REQUEST_TIMEOUT";
const DEFAULT_SOCKET_NAME = DEFAULT_GUARD_SOCKET_NAME;
const CHECK_TIMEOUT_MS = 1_500;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const MIN_REQUEST_TIMEOUT_MS = 1_000;
const MAX_REQUEST_TIMEOUT_MS = 600_000;
const MAX_RESPONSE_BYTES = 65_536;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface GuardGrantReply {
  readonly ok: boolean;
  readonly grantId?: string | undefined;
  readonly scope?: GuardGrantScope | undefined;
  readonly reason?: string | undefined;
  readonly approvedBy?: string | undefined;
  readonly approvedVia?: string | undefined;
  readonly signature?: string | undefined;
  readonly threadId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly expiresAt?: string | undefined;
  readonly requestStatus?: "pending" | "denied" | "expired" | undefined;
  readonly queued?: boolean | undefined;
  readonly coalesced?: boolean | undefined;
  readonly alreadyApproved?: boolean | undefined;
  readonly denied?: boolean | undefined;
  readonly error?: string | undefined;
  readonly errCode?: "unreachable" | "timeout" | "protocol" | undefined;
}

export interface ResolveSocketOptions {
  /**
   * Must be set explicitly by code (e.g. unit tests or a CLI installed inside a temp dir).
   * Caller-controlled `HOST_GUARDS_TEST=1` alone never unlocks custom socket paths.
   */
  readonly allowTestOverride?: boolean | undefined;
}

/**
 * Test harness only: a folder that stands in for the canonical broker folder in this process.
 * Never read from the environment, so no caller's environment can redirect the broker; only
 * code running in the process (a test, or a test's worker entry) can set it.
 */
let canonicalSocketDirForTests: string | null = null;

/** Points this process's canonical broker socket at `dir` (null restores the real one). */
export function setCanonicalGuardSocketDirForTests(dir: string | null): void {
  canonicalSocketDirForTests = dir;
}

/**
 * Resolves the verified owner-only (0600) GuardGrantBroker socket path.
 * Custom socket overrides require `allowTestOverride` + `HOST_GUARDS_TEST=1`.
 */
export function resolveGuardSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  options?: ResolveSocketOptions,
): string | null {
  const testMode = options?.allowTestOverride === true && env.HOST_GUARDS_TEST === "1";
  let sockPath: string;
  if (GUARD_SOCKET_ENV in env) {
    const override = env[GUARD_SOCKET_ENV]?.trim() ?? "";
    if (!override || !testMode) return null;
    sockPath = override;
  } else {
    const dir = canonicalSocketDirForTests ?? defaultGuardSocketDir();
    sockPath = NodePath.join(dir, DEFAULT_SOCKET_NAME);
  }

  try {
    const st = NodeFS.lstatSync(sockPath);
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    if (!st.isSocket() || st.uid !== uid || (st.mode & 0o077) !== 0) {
      return null;
    }
    const parent = NodePath.dirname(sockPath);
    const pst = NodeFS.lstatSync(parent);
    if (!pst.isDirectory() || pst.uid !== uid) return null;
    if (!testMode && (pst.mode & 0o077) !== 0) return null;
    if (NodeFS.realpathSync(sockPath) !== NodePath.resolve(sockPath)) return null;
    // A test's stand-in broker is not the MarsCode server, so the peer check is the real one's.
    const harnessBroker = canonicalSocketDirForTests !== null && !(GUARD_SOCKET_ENV in env);
    if (!testMode && !harnessBroker && !verifyLinuxSocketPeer(sockPath, uid, st)) return null;
    return sockPath;
  } catch {
    return null;
  }
}

export function resolveGuardRequestTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  explicitMs?: number,
): number {
  if (explicitMs !== undefined && Number.isFinite(explicitMs)) {
    return Math.max(
      MIN_REQUEST_TIMEOUT_MS,
      Math.min(MAX_REQUEST_TIMEOUT_MS, Math.round(explicitMs)),
    );
  }
  const raw = env[GUARD_TIMEOUT_ENV]?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      const ms = parsed <= 600 ? parsed * 1_000 : parsed;
      return Math.max(MIN_REQUEST_TIMEOUT_MS, Math.min(MAX_REQUEST_TIMEOUT_MS, Math.round(ms)));
    }
  }
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

export function sendGuardRpc(
  socketPath: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly errCode: "unreachable" | "timeout" | "protocol" }
> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (
      result:
        | { readonly ok: true; readonly data: Record<string, unknown> }
        | { readonly ok: false; readonly errCode: "unreachable" | "timeout" | "protocol" },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const socket = NodeNet.createConnection(socketPath);
    const timer = setTimeout(() => finish({ ok: false, errCode: "timeout" }), timeoutMs);
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    socket.on("error", () => finish({ ok: false, errCode: "unreachable" }));
    socket.on("connect", () => {
      try {
        socket.write(`${JSON.stringify(payload)}\n`);
      } catch {
        finish({ ok: false, errCode: "unreachable" });
      }
    });
    socket.on("data", (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_RESPONSE_BYTES) {
        finish({ ok: false, errCode: "protocol" });
        return;
      }
      const nl = chunk.indexOf(0x0a);
      if (nl !== -1) {
        chunks.push(chunk.subarray(0, nl));
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            finish({ ok: true, data: parsed as Record<string, unknown> });
            return;
          }
        } catch {
          // fall through to protocol error
        }
        finish({ ok: false, errCode: "protocol" });
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", () => {
      if (chunks.length === 0) {
        finish({ ok: false, errCode: "protocol" });
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          finish({ ok: true, data: parsed as Record<string, unknown> });
          return;
        }
      } catch {
        // invalid json
      }
      finish({ ok: false, errCode: "protocol" });
    });
  });
}

function parseGrantReply(
  data: Record<string, unknown>,
  options?: { readonly allowQueued?: boolean },
): GuardGrantReply {
  const rawOk = data.ok === true;
  const queued = data.queued === true;
  const alreadyApproved = data.already_approved === true;
  const scope: GuardGrantScope | undefined =
    data.scope === "bundle"
      ? "bundle"
      : data.scope === "task"
        ? "task"
        : data.scope === "once"
          ? "once"
          : undefined;
  const requestStatus =
    data.request_status === "pending" ||
    data.request_status === "denied" ||
    data.request_status === "expired"
      ? data.request_status
      : undefined;

  if (rawOk && !(options?.allowQueued && (queued || alreadyApproved))) {
    const grantId = typeof data.grant_id === "string" ? data.grant_id.trim() : "";
    const approvedBy = data.approved_by;
    const validApprover = approvedBy === undefined || approvedBy === "" || approvedBy === "human";
    if (!grantId || CTRL_CHAR_RE.test(grantId) || !validApprover) {
      return { ok: false, errCode: "protocol", error: "invalid grant reply" };
    }
  }

  return {
    ok: rawOk,
    ...(typeof data.grant_id === "string" ? { grantId: data.grant_id.trim() } : {}),
    ...(scope ? { scope } : {}),
    ...(typeof data.reason === "string" ? { reason: data.reason } : {}),
    ...(typeof data.approved_by === "string" ? { approvedBy: data.approved_by } : {}),
    ...(typeof data.approved_via === "string" ? { approvedVia: data.approved_via } : {}),
    ...(typeof data.signature === "string" ? { signature: data.signature } : {}),
    ...(typeof data.thread_id === "string" ? { threadId: data.thread_id } : {}),
    ...(typeof data.request_id === "string" ? { requestId: data.request_id.trim() } : {}),
    ...(typeof data.expires_at === "string" ? { expiresAt: data.expires_at } : {}),
    ...(requestStatus ? { requestStatus } : {}),
    ...(queued ? { queued: true } : {}),
    ...(data.coalesced === true ? { coalesced: true } : {}),
    ...(alreadyApproved ? { alreadyApproved: true } : {}),
    ...(data.denied === true ? { denied: true } : {}),
    ...(typeof data.error === "string" ? { error: data.error } : {}),
  };
}

type GrantOp = "peek" | "check" | "use" | "request";

export interface GuardGrantQuery {
  readonly guard: string;
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly bundle?: WireGuardBundle | undefined;
  readonly repo?: string | undefined;
  readonly target?: string | undefined;
  readonly threadId?: string | undefined;
  readonly session?: string | undefined;
  readonly jobId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly osvAdvisories?: ReadonlyArray<string> | undefined;
  readonly socketPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly allowTestOverride?: boolean | undefined;
}

export function buildGuardBasePayload(
  input: GuardGrantQuery & { readonly op: GrantOp },
): Record<string, unknown> {
  const env = input.env ?? process.env;
  return {
    v: GUARD_PROTOCOL_VERSION,
    op: input.op,
    guard: input.guard,
    command: guardDisplayCommand(input.guard, input.command),
    argv_sha256: argvSha256(input.command),
    cwd: input.cwd ? canonicalReal(input.cwd) : "",
    thread_id: input.threadId?.trim() || (input.jobId ? "" : env.T3CODE_THREAD_ID?.trim() || ""),
    session: input.session ?? "",
    pid: process.pid,
    ...(input.repo ? { repo: input.repo } : {}),
    ...(input.target ? { target: input.target } : {}),
    ...(input.jobId ? { job_id: input.jobId } : {}),
    ...(input.requestId ? { request_id: input.requestId } : {}),
    ...(input.bundle ? { bundle: input.bundle } : {}),
    ...(input.osvAdvisories && input.osvAdvisories.length > 0
      ? { osv_advisories: input.osvAdvisories }
      : {}),
  };
}

function socketFor(input: GuardGrantQuery): string | null {
  return (
    input.socketPath ??
    resolveGuardSocketPath(input.env, { allowTestOverride: input.allowTestOverride })
  );
}

async function queryGrant(op: "check" | "use", input: GuardGrantQuery): Promise<GuardGrantReply> {
  const sock = socketFor(input);
  if (!sock) return { ok: false, errCode: "unreachable", error: "guard socket unavailable" };
  const res = await sendGuardRpc(sock, buildGuardBasePayload({ ...input, op }), CHECK_TIMEOUT_MS);
  if (!res.ok) return { ok: false, errCode: res.errCode, error: res.errCode };
  return parseGrantReply(res.data);
}

/** Read-only: whether a grant covers the command. */
export async function peekGuardGrant(input: GuardGrantQuery): Promise<boolean> {
  const sock = socketFor(input);
  if (!sock) return false;
  const res = await sendGuardRpc(
    sock,
    buildGuardBasePayload({ ...input, op: "peek" }),
    CHECK_TIMEOUT_MS,
  );
  return res.ok && res.data.ok === true;
}

/** Read-only: the grant that covers the command, if any. Never consumes a once grant. */
export function checkGuardGrant(input: GuardGrantQuery): Promise<GuardGrantReply> {
  return queryGrant("check", input);
}

/** Consumes a once grant (or records a bundle use). Only the guarded command itself calls this. */
export function useGuardGrant(input: GuardGrantQuery): Promise<GuardGrantReply> {
  return queryGrant("use", input);
}

export async function requestGuardGrant(
  input: GuardGrantQuery & {
    readonly refusal: string;
    readonly proposedReason?: string | undefined;
    readonly wait?: boolean | undefined;
    readonly consumeExisting?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
    readonly plan?: ReadonlyArray<GuardPlanEntry> | undefined;
    readonly task?: GuardTaskSpec | undefined;
    readonly storeGrant?: boolean | undefined;
  },
): Promise<GuardGrantReply> {
  const sock = socketFor(input);
  if (!sock) return { ok: false, errCode: "unreachable", error: "guard socket unavailable" };
  const timeoutMs = resolveGuardRequestTimeoutMs(input.env, input.timeoutMs);
  const payload: Record<string, unknown> = {
    ...buildGuardBasePayload({ ...input, op: "request" }),
    refusal: input.refusal,
    proposed_reason: input.proposedReason ?? "",
    timeout: Math.ceil(timeoutMs / 1_000),
    ...(input.wait === false ? { wait: false } : {}),
    ...(input.consumeExisting === false ? { consume_existing: false } : {}),
    ...(input.plan ? { plan: input.plan } : {}),
    ...(input.task ? { task: input.task } : {}),
    ...(input.storeGrant ? { store_grant: true } : {}),
  };
  const res = await sendGuardRpc(sock, payload, timeoutMs + 2_000);
  if (!res.ok) return { ok: false, errCode: res.errCode, error: res.errCode };
  return parseGrantReply(res.data, { allowQueued: input.wait === false });
}

/**
 * Asks the broker to bind `jobId` to this caller's kernel-verified thread, worktree and branch,
 * so the job's worker can later use that thread's grants. Returns the bound thread, or "".
 */
export async function bindGuardJob(input: {
  readonly jobId: string;
  readonly worktree: string;
  readonly branch: string;
  readonly socketPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly allowTestOverride?: boolean | undefined;
}): Promise<{ readonly ok: boolean; readonly threadId?: string; readonly error?: string }> {
  const sock =
    input.socketPath ??
    resolveGuardSocketPath(input.env, { allowTestOverride: input.allowTestOverride });
  if (!sock) return { ok: false, error: "guard socket unavailable" };
  const res = await sendGuardRpc(
    sock,
    {
      v: GUARD_PROTOCOL_VERSION,
      op: "bind_job",
      job_id: input.jobId,
      cwd: canonicalReal(input.worktree),
      branch: input.branch,
    },
    CHECK_TIMEOUT_MS,
  );
  if (!res.ok) return { ok: false, error: res.errCode };
  return {
    ok: res.data.ok === true,
    ...(typeof res.data.thread_id === "string" ? { threadId: res.data.thread_id } : {}),
    ...(typeof res.data.error === "string" ? { error: res.data.error } : {}),
  };
}

export async function identifyGuardThread(options?: {
  readonly socketPath?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly allowTestOverride?: boolean | undefined;
}): Promise<{ readonly ok: boolean; readonly threadId?: string; readonly error?: string }> {
  const sock =
    options?.socketPath ??
    resolveGuardSocketPath(options?.env, { allowTestOverride: options?.allowTestOverride });
  if (!sock) return { ok: false, error: "guard socket unavailable" };
  const res = await sendGuardRpc(
    sock,
    { v: GUARD_PROTOCOL_VERSION, op: "identify" },
    CHECK_TIMEOUT_MS,
  );
  if (!res.ok) return { ok: false, error: res.errCode };
  return {
    ok: res.data.ok === true,
    ...(typeof res.data.thread_id === "string" ? { threadId: res.data.thread_id } : {}),
    ...(typeof res.data.error === "string" ? { error: res.data.error } : {}),
  };
}

/**
 * Tells the broker that a trusted ship-queue worker merged `jobId`, so active bundle grants for
 * that job's `(repo, branch)` (and PR) are revoked immediately.
 */
export async function notifyGuardJobMerged(input: {
  readonly jobId: string;
  readonly pr?: number | undefined;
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
      op: "job_merged",
      job_id: input.jobId,
      ...(typeof input.pr === "number" && Number.isInteger(input.pr) && input.pr > 0
        ? { pr: input.pr }
        : {}),
    },
    CHECK_TIMEOUT_MS,
  );
  if (!res.ok) return { ok: false, error: res.errCode };
  return {
    ok: res.data.ok === true,
    ...(typeof res.data.revoked === "number" ? { revoked: res.data.revoked } : {}),
    ...(typeof res.data.error === "string" ? { error: res.data.error } : {}),
  };
}

/**
 * Tells the broker that this process finished its approved deploy run, revoking any active deploy
 * task grant anchored to this caller PID so subsequent jobs in the same worker never inherit it.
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
    CHECK_TIMEOUT_MS,
  );
  if (!res.ok) return { ok: false, error: res.errCode };
  return {
    ok: res.data.ok === true,
    ...(typeof res.data.revoked === "number" ? { revoked: res.data.revoked } : {}),
    ...(typeof res.data.error === "string" ? { error: res.data.error } : {}),
  };
}

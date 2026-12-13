// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-console -- Owner approval state persisted atomically (0600); it loads in the broker constructor, outside an Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";

import type { StoredOnceGrant } from "./GuardBrokerTypes.ts";
import type { PersistedOnceGrant } from "./GuardOnceGrants.ts";
import type { StoredTaskGrant } from "./GuardTaskGrants.ts";

const APPROVAL_STATE_FILENAME = "approval-state.json";
const STATE_VERSION = 1;
const MAX_STATE_FILE_BYTES = 2 * 1024 * 1024;

export interface PersistedPendingRequest {
  readonly request: PendingGuardRequest;
  readonly coalesceKey: string;
  readonly storeGrant: boolean;
  readonly taskUpgradeRepo?: string | undefined;
  readonly taskUpgradeScopeDir?: string | undefined;
}

export interface PersistedRequestStatus {
  readonly requestId: string;
  readonly status: "denied" | "expired";
  readonly reason: string;
  readonly threadId: string;
  readonly atMs: number;
}

export interface ApprovalStateSnapshot {
  readonly pending: ReadonlyArray<PersistedPendingRequest>;
  readonly statuses: ReadonlyArray<PersistedRequestStatus>;
  readonly onceGrants: ReadonlyArray<PersistedOnceGrant>;
  readonly taskGrants: ReadonlyArray<StoredTaskGrant>;
}

const EMPTY_STATE: ApprovalStateSnapshot = {
  pending: [],
  statuses: [],
  onceGrants: [],
  taskGrants: [],
};

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStr(value: unknown): value is string {
  return typeof value === "string";
}

function isStrArray(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every(isStr);
}

function isNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parsePending(raw: unknown): PersistedPendingRequest | null {
  if (!isRec(raw) || !isRec(raw.request) || !isStr(raw.coalesceKey)) return null;
  const req = raw.request;
  const valid =
    isStr(req.requestId) &&
    req.requestId.startsWith("t3r_") &&
    isStr(req.jobId) &&
    req.jobId.length > 0 &&
    isStr(req.guard) &&
    isStrArray(req.command) &&
    isStr(req.argvSha256) &&
    isStr(req.cwd) &&
    isStr(req.threadId) &&
    req.threadId.length > 0 &&
    isStr(req.createdAt) &&
    isStr(req.expiresAt) &&
    Number.isFinite(Date.parse(req.expiresAt)) &&
    req.deploy === undefined &&
    (req.bundle === undefined || isRec(req.bundle)) &&
    (req.osvAdvisories === undefined || isStrArray(req.osvAdvisories));
  if (!valid) return null;
  return {
    request: req as unknown as PendingGuardRequest,
    coalesceKey: raw.coalesceKey,
    storeGrant: raw.storeGrant === true,
    ...(isStr(raw.taskUpgradeRepo) ? { taskUpgradeRepo: raw.taskUpgradeRepo } : {}),
    ...(isStr(raw.taskUpgradeScopeDir) ? { taskUpgradeScopeDir: raw.taskUpgradeScopeDir } : {}),
  };
}

function parseStatus(raw: unknown): PersistedRequestStatus | null {
  if (!isRec(raw)) return null;
  const { requestId, status, reason, threadId, atMs } = raw;
  if (!isStr(requestId) || !isStr(threadId) || !threadId || !isStr(reason) || !isNum(atMs)) {
    return null;
  }
  if (status !== "denied" && status !== "expired") return null;
  return { requestId, status, reason, threadId, atMs };
}

function parseOnceGrant(raw: unknown): PersistedOnceGrant | null {
  if (!isRec(raw) || !isStr(raw.key) || !isRec(raw.grant)) return null;
  const g = raw.grant;
  const valid =
    isStr(g.grantId) &&
    isStr(g.guard) &&
    isStr(g.argvSha256) &&
    isStr(g.cwd) &&
    isStr(g.reason) &&
    isStr(g.approvedBy) &&
    isStr(g.threadId) &&
    isNum(g.expiresAtMs) &&
    (g.jobId === undefined || isStr(g.jobId)) &&
    (g.actionDigest === undefined || isStr(g.actionDigest)) &&
    (g.osvWaiverKey === undefined || isStr(g.osvWaiverKey));
  return valid ? { key: raw.key, grant: g as unknown as StoredOnceGrant } : null;
}

function parseTaskGrant(raw: unknown): StoredTaskGrant | null {
  if (!isRec(raw)) return null;
  const valid =
    isStr(raw.grantId) &&
    isStr(raw.threadId) &&
    raw.threadId.length > 0 &&
    isStr(raw.repo) &&
    isStr(raw.cwd) &&
    isStrArray(raw.capabilities) &&
    isStrArray(raw.targets) &&
    isStr(raw.summary) &&
    isStr(raw.reason) &&
    isStr(raw.approvedVia) &&
    isStr(raw.createdAt) &&
    isStr(raw.expiresAt) &&
    isNum(raw.expiresAtMs) &&
    raw.isDeployGrant === false &&
    isNum(raw.useCount);
  if (!valid) return null;
  return {
    ...(raw as unknown as StoredTaskGrant),
    lastUsedAt: isStr(raw.lastUsedAt) ? raw.lastUsedAt : null,
  };
}

function parseList<T>(raw: unknown, parse: (item: unknown) => T | null): ReadonlyArray<T> {
  if (!Array.isArray(raw)) return [];
  const out: Array<T> = [];
  for (const item of raw) {
    const parsed = parse(item);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

function ownedByMe(st: NodeFS.Stats): boolean {
  return typeof process.getuid !== "function" || st.uid === process.getuid();
}

export class GuardApprovalStateFile {
  readonly filePath: string | null;
  private source: (() => ApprovalStateSnapshot) | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private frozen = false;

  constructor(options: {
    readonly signingStateDir?: string | undefined;
    readonly stateFilePath?: string | undefined;
  }) {
    const explicit = options.stateFilePath?.trim();
    const stateDir = options.signingStateDir?.trim();
    this.filePath = explicit
      ? NodePath.resolve(explicit)
      : stateDir
        ? NodePath.join(NodePath.resolve(stateDir), APPROVAL_STATE_FILENAME)
        : null;
  }

  load(): ApprovalStateSnapshot {
    if (!this.filePath) return EMPTY_STATE;
    let st: NodeFS.Stats;
    try {
      st = NodeFS.lstatSync(this.filePath);
    } catch {
      return EMPTY_STATE;
    }
    if (
      !st.isFile() ||
      st.size > MAX_STATE_FILE_BYTES ||
      !ownedByMe(st) ||
      (st.mode & 0o077) !== 0
    ) {
      console.warn(`[guard] ignoring unsafe approval state file ${this.filePath}`);
      return EMPTY_STATE;
    }
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(this.filePath, "utf8")) as unknown;
      if (!isRec(parsed) || parsed.version !== STATE_VERSION) throw new Error("unknown version");
      return {
        pending: parseList(parsed.pending, parsePending),
        statuses: parseList(parsed.statuses, parseStatus),
        onceGrants: parseList(parsed.onceGrants, parseOnceGrant),
        taskGrants: parseList(parsed.taskGrants, parseTaskGrant),
      };
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      console.warn(
        `[guard] starting with empty approval state; cannot read ${this.filePath}: ${why}`,
      );
      return EMPTY_STATE;
    }
  }

  attach(source: () => ApprovalStateSnapshot): void {
    this.source = source;
  }

  markDirty(): void {
    if (!this.filePath || this.frozen || this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 0);
    this.flushTimer.unref?.();
  }

  freeze(): void {
    if (this.frozen) return;
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
      this.flush();
    }
    this.frozen = true;
  }

  flush(): void {
    if (!this.filePath || !this.source || this.frozen) return;
    const dir = NodePath.dirname(this.filePath);
    let tmpPath: string | null = null;
    try {
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dirStat = NodeFS.lstatSync(dir);
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || !ownedByMe(dirStat)) return;
      const serialized = `${JSON.stringify({ version: STATE_VERSION, ...this.source() })}\n`;
      tmpPath = `${this.filePath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
      const flags =
        NodeFS.constants.O_CREAT |
        NodeFS.constants.O_EXCL |
        NodeFS.constants.O_WRONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0);
      const fd = NodeFS.openSync(tmpPath, flags, 0o600);
      try {
        NodeFS.writeSync(fd, serialized, undefined, "utf8");
        NodeFS.fchmodSync(fd, 0o600);
      } finally {
        NodeFS.closeSync(fd);
      }
      NodeFS.renameSync(tmpPath, this.filePath);
      tmpPath = null;
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      console.warn(`[guard] cannot persist approval state to ${this.filePath}: ${why}`);
      if (tmpPath) NodeFS.rmSync(tmpPath, { force: true });
    }
  }
}

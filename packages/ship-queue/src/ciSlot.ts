// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Reusable per-repo `slot-0` CI checkouts and bounded warm Cargo targets for local and remote CI.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { removeDirForceSync } from "./fsPerm.ts";

export const DEFAULT_CI_SLOT_MAX_GB = 30;
export const DEFAULT_CI_SLOTS_BUDGET_GB = 80;
export const DEFAULT_CI_SLOT_LEASE_TTL_SEC = 7200;

export type CiSlotMode = "slot-0" | "ephemeral";

export interface CiSlotPaths {
  readonly slotsRoot: string;
  readonly slotRoot: string;
  readonly worktreeDir: string;
  readonly targetDir: string;
  readonly lockFile: string;
  readonly leaseFile: string;
  readonly lastUsedFile: string;
}

export interface LocalCiTargetLease {
  readonly mode: CiSlotMode;
  readonly cargoTargetDir: string;
  readonly release: () => void;
}

const SAFE_KEY_RE = /^[A-Za-z0-9._-]+$/;

export function assertSafeSegment(value: string, label: string): void {
  if (!SAFE_KEY_RE.test(value) || value === "." || value === "..") {
    throw new Error(`unsafe ${label}: ${JSON.stringify(value)}`);
  }
}

export function parsePositiveGb(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function ciSlotPaths(dataRoot: string, repoKey: string): CiSlotPaths {
  assertSafeSegment(repoKey, "repoKey");
  const slotsRoot = NodePath.join(dataRoot, "ci-slots");
  const slotRoot = NodePath.join(slotsRoot, repoKey);
  return {
    slotsRoot,
    slotRoot,
    worktreeDir: NodePath.join(slotRoot, "slot-0"),
    targetDir: NodePath.join(slotRoot, "target"),
    lockFile: NodePath.join(slotRoot, "slot-0.lock"),
    leaseFile: NodePath.join(slotRoot, "slot-0.lease"),
    lastUsedFile: NodePath.join(slotRoot, ".last-used"),
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

function directoryBytesSync(dir: string): number {
  let total = 0;
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = NodePath.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += NodeFS.lstatSync(full).size;
        } catch {
          // Concurrent removal is benign.
        }
      }
    }
  }
  return total;
}

interface ParsedLease {
  readonly jobId: string;
  readonly pid: number | null;
  readonly startedSec: number;
}

function readLocalLease(leaseFile: string): ParsedLease | null {
  try {
    const raw = NodeFS.readFileSync(leaseFile, "utf8").trim();
    const parts = raw.split(/\s+/);
    if (parts.length < 2) return null;
    const jobId = parts[0];
    if (!jobId) return null;
    if (parts.length >= 3) {
      if (!/^\d+$/.test(parts[1]!) || !/^\d+$/.test(parts[2]!)) return null;
      const pid = Number.parseInt(parts[1]!, 10);
      const startedSec = Number.parseInt(parts[2]!, 10);
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(startedSec)) return null;
      return { jobId, pid, startedSec };
    }
    if (!/^\d+$/.test(parts[1]!)) return null;
    const startedSec = Number.parseInt(parts[1]!, 10);
    if (!Number.isFinite(startedSec)) return null;
    return { jobId, pid: null, startedSec };
  } catch {
    return null;
  }
}

function isLeaseActive(lease: ParsedLease | null, nowSec: number, ttlSec: number): boolean {
  if (!lease) return false;
  if (nowSec - lease.startedSec > ttlSec) return false;
  return lease.pid === null ? true : isPidAlive(lease.pid);
}

function isOwnLease(lease: ParsedLease | null, jobId: string, pid: number): boolean {
  return lease !== null && lease.jobId === jobId && lease.pid === pid;
}

function tryClaimLocalLease(
  leaseFile: string,
  jobId: string,
  pid: number,
  nowSec: number,
  ttlSec: number,
): boolean {
  const payload = `${jobId} ${pid} ${nowSec}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = NodeFS.openSync(leaseFile, "wx", 0o644);
      try {
        NodeFS.writeSync(fd, payload);
      } finally {
        NodeFS.closeSync(fd);
      }
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") return false;
      const existing = readLocalLease(leaseFile);
      if (existing && existing.jobId === jobId && existing.pid === pid) return true;
      if (isLeaseActive(existing, nowSec, ttlSec)) return false;
      try {
        NodeFS.unlinkSync(leaseFile);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function enforceActiveLocalSlotCap(input: {
  readonly slotsRoot: string;
  readonly activeRepoKey: string;
  readonly maxSlotBytes: number;
  readonly canWipeActive?: (() => boolean) | undefined;
}): void {
  const activeSlotRoot = NodePath.join(input.slotsRoot, input.activeRepoKey);
  const activeTarget = NodePath.join(activeSlotRoot, "target");
  if (
    NodeFS.existsSync(activeTarget) &&
    directoryBytesSync(activeSlotRoot) > input.maxSlotBytes &&
    (input.canWipeActive?.() ?? true)
  ) {
    removeDirForceSync(activeTarget);
  }
}

function enforceLocalSlotBudget(input: {
  readonly slotsRoot: string;
  readonly activeRepoKey: string;
  readonly maxSlotBytes: number;
  readonly hostBudgetBytes: number;
  readonly nowSec: number;
  readonly ttlSec: number;
  readonly canWipeActive?: (() => boolean) | undefined;
}): void {
  enforceActiveLocalSlotCap(input);
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(input.slotsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const slots: Array<{
    readonly key: string;
    readonly leaseFile: string;
    readonly targetDir: string;
    readonly targetBytes: number;
    readonly lastUsedMs: number;
    readonly locked: boolean;
  }> = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const slotRoot = NodePath.join(input.slotsRoot, entry.name);
    const targetDir = NodePath.join(slotRoot, "target");
    if (!NodeFS.existsSync(targetDir)) continue;
    const leaseFile = NodePath.join(slotRoot, "slot-0.lease");
    const targetBytes = directoryBytesSync(targetDir);
    totalBytes += targetBytes;
    const lease = readLocalLease(leaseFile);
    const locked =
      entry.name === input.activeRepoKey || isLeaseActive(lease, input.nowSec, input.ttlSec);
    let lastUsedMs = 0;
    try {
      lastUsedMs = NodeFS.statSync(NodePath.join(slotRoot, ".last-used")).mtimeMs;
    } catch {
      try {
        lastUsedMs = NodeFS.statSync(targetDir).mtimeMs;
      } catch {
        lastUsedMs = 0;
      }
    }
    slots.push({
      key: entry.name,
      leaseFile,
      targetDir,
      targetBytes,
      lastUsedMs,
      locked,
    });
  }
  if (totalBytes <= input.hostBudgetBytes) return;
  const evictable = slots
    .filter((slot) => !slot.locked)
    .toSorted((a, b) => a.lastUsedMs - b.lastUsedMs);
  for (const slot of evictable) {
    if (totalBytes <= input.hostBudgetBytes) break;
    // Re-check lease right before eviction so a concurrent claimer is never clobbered.
    if (isLeaseActive(readLocalLease(slot.leaseFile), input.nowSec, input.ttlSec)) continue;
    removeDirForceSync(slot.targetDir);
    totalBytes -= slot.targetBytes;
  }
}

/**
 * Claims the repo's local warm `slot-0` Cargo target directory under `<dataRoot>/ci-slots/<key>/target`.
 * Falls back to a job-private ephemeral target directory when another live job already holds `slot-0`.
 */
export function acquireLocalCiTargetSlot(input: {
  readonly dataRoot: string;
  readonly repoKey: string;
  readonly jobId: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pid?: number | undefined;
  readonly nowSec?: number | undefined;
  readonly ttlSec?: number | undefined;
  readonly maxSlotBytes?: number | undefined;
  readonly hostBudgetBytes?: number | undefined;
}): LocalCiTargetLease {
  assertSafeSegment(input.repoKey, "repoKey");
  assertSafeSegment(input.jobId, "jobId");
  const env = input.env ?? process.env;
  const maxSlotBytes =
    input.maxSlotBytes ??
    parsePositiveGb(env.SHIP_QUEUE_CI_SLOT_MAX_GB, DEFAULT_CI_SLOT_MAX_GB) * 1024 ** 3;
  const hostBudgetBytes =
    input.hostBudgetBytes ??
    parsePositiveGb(env.SHIP_QUEUE_CI_SLOTS_BUDGET_GB, DEFAULT_CI_SLOTS_BUDGET_GB) * 1024 ** 3;
  const paths = ciSlotPaths(input.dataRoot, input.repoKey);
  const pid = input.pid ?? process.pid;
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = input.ttlSec ?? DEFAULT_CI_SLOT_LEASE_TTL_SEC;

  NodeFS.mkdirSync(paths.slotRoot, { recursive: true });
  const claimed = tryClaimLocalLease(paths.leaseFile, input.jobId, pid, nowSec, ttlSec);
  if (claimed) {
    try {
      NodeFS.writeFileSync(paths.lastUsedFile, `${nowSec}\n`);
      enforceLocalSlotBudget({
        slotsRoot: paths.slotsRoot,
        activeRepoKey: input.repoKey,
        maxSlotBytes,
        hostBudgetBytes,
        nowSec,
        ttlSec,
      });
      NodeFS.mkdirSync(paths.targetDir, { recursive: true });
    } catch {
      // Best-effort budget maintenance; keep the claimed target dir usable.
    }
    return {
      mode: "slot-0",
      cargoTargetDir: paths.targetDir,
      release: () => {
        const owns = () => isOwnLease(readLocalLease(paths.leaseFile), input.jobId, pid);
        if (!owns()) return;
        try {
          const releaseNowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
          NodeFS.writeFileSync(paths.lastUsedFile, `${releaseNowSec}\n`);
          enforceActiveLocalSlotCap({
            slotsRoot: paths.slotsRoot,
            activeRepoKey: input.repoKey,
            maxSlotBytes,
            canWipeActive: owns,
          });
        } catch {
          // Best-effort post-job cap maintenance; always release the lease if still owned.
        }
        if (owns()) {
          try {
            NodeFS.unlinkSync(paths.leaseFile);
          } catch {
            // Already removed.
          }
        }
      },
    };
  }

  const ephemeralTarget = NodePath.join(
    input.dataRoot,
    "ci",
    input.repoKey,
    `${input.jobId}-target`,
  );
  NodeFS.mkdirSync(ephemeralTarget, { recursive: true });
  return {
    mode: "ephemeral",
    cargoTargetDir: ephemeralTarget,
    release: () => {
      removeDirForceSync(ephemeralTarget);
    },
  };
}

/** Non-throwing wrapper around `acquireLocalCiTargetSlot` so filesystem errors fall back cleanly. */
export function tryAcquireLocalCiTargetSlot(
  input: Parameters<typeof acquireLocalCiTargetSlot>[0],
): LocalCiTargetLease | null {
  try {
    return acquireLocalCiTargetSlot(input);
  } catch {
    return null;
  }
}

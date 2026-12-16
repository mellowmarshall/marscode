// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Bounded safe file reads, merging, and stats aggregation for guard audit logs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { redactGuardCommand } from "@t3tools/guard-protocol/command-redact";

import type { GuardGrantEventRecord } from "../persistence/GuardGrants.ts";

const MAX_AUDIT_READ_BYTES = 256 * 1024;
const AUDIT_TAIL_CACHE_MAX_ENTRIES = 24;
const AUDIT_TAIL_CACHE_SETTLE_MS = 1_000;

interface CachedAuditTail {
  readonly signature: string;
  readonly entries: ReadonlyArray<Record<string, unknown>>;
}

const auditTailCache = new Map<string, CachedAuditTail>();

export interface GuardAuditGuardCount {
  readonly guard: string;
  readonly count: number;
}

export interface GuardAuditStats {
  readonly total: number;
  readonly approvals: number;
  readonly denials: number;
  readonly overrides: number;
  readonly refusals: number;
  readonly revocations: number;
  readonly activeGrants: number;
  readonly last24h: number;
  readonly byGuard: ReadonlyArray<GuardAuditGuardCount>;
}

export interface GuardCombinedAuditResult {
  readonly entries: ReadonlyArray<Record<string, unknown>>;
  readonly stats: GuardAuditStats;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readRegularFileRange(
  filePath: string,
  maxBytes: number,
  mode: "head" | "tail",
): { readonly text: string; readonly truncated: boolean; readonly stat: NodeFS.Stats } | null {
  let fd: number | null = null;
  try {
    const flags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
    fd = NodeFS.openSync(filePath, flags);
    const stat = NodeFS.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (mode === "head" && stat.size > maxBytes) {
      return null;
    }
    const truncated = stat.size > maxBytes;
    const size = Math.min(stat.size, maxBytes);
    if (size === 0) return { text: "", truncated: false, stat };
    const start = mode === "tail" ? Math.max(0, stat.size - size) : 0;
    const buf = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const n = NodeFS.readSync(fd, buf, offset, size - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    return { text: buf.subarray(0, offset).toString("utf8"), truncated, stat };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function isFileStatSettled(st: NodeFS.Stats, nowMs: number): boolean {
  return (
    Math.abs(nowMs - st.mtimeMs) >= AUDIT_TAIL_CACHE_SETTLE_MS &&
    Math.abs(nowMs - st.ctimeMs) >= AUDIT_TAIL_CACHE_SETTLE_MS
  );
}

function fileStatSignature(st: NodeFS.Stats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

function readAuditJsonlTail(
  logPath: string,
  limit: number,
  tag?: {
    readonly source: "overrides" | "refusals";
    readonly defaultEventType: string;
    readonly forceEventType: boolean;
  },
  force = false,
): ReadonlyArray<Record<string, unknown>> {
  const cappedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  const tagKey = tag
    ? `${tag.source}:${tag.defaultEventType}:${tag.forceEventType ? 1 : 0}`
    : "raw";
  const cacheKey = `${logPath}\0${cappedLimit}\0${tagKey}`;
  if (!force) {
    try {
      const st = NodeFS.lstatSync(logPath);
      if (!st.isFile() || st.isSymbolicLink()) {
        auditTailCache.delete(cacheKey);
        return [];
      }
      if (isFileStatSettled(st, Date.now())) {
        const sig = fileStatSignature(st);
        const cached = auditTailCache.get(cacheKey);
        if (cached && cached.signature === sig) {
          return cached.entries;
        }
      }
    } catch {
      auditTailCache.delete(cacheKey);
      return [];
    }
  }

  const result = readRegularFileRange(logPath, MAX_AUDIT_READ_BYTES, "tail");
  if (!result || !result.text) {
    auditTailCache.delete(cacheKey);
    return [];
  }
  let raw = result.text;
  if (result.truncated) {
    const firstNl = raw.indexOf("\n");
    raw = firstNl === -1 ? "" : raw.slice(firstNl + 1);
  }
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const tail = lines.slice(-cappedLimit);
  const parsedEntries = tail.map((line) => {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isPlainRecord(parsed)) {
        const next: Record<string, unknown> = { ...parsed };
        if (Array.isArray(next.command) && next.command.every((v) => typeof v === "string")) {
          next.command = redactGuardCommand(next.command);
        }
        if (tag) {
          const ts =
            typeof next.ts === "string" && next.ts
              ? next.ts
              : typeof next.at === "string" && next.at
                ? next.at
                : undefined;
          if (ts) next.ts = ts;
          next.source = tag.source;
          const isBrokerMirror =
            tag.source === "overrides" &&
            (next.via === "t3-input-request" ||
              (typeof next.approved_via === "string" && next.approved_via.trim().length > 0));
          next.eventType = isBrokerMirror
            ? "broker_override"
            : !tag.forceEventType && typeof next.eventType === "string" && next.eventType
              ? next.eventType
              : tag.defaultEventType;
          if (
            tag.source === "refusals" &&
            (typeof next.summary !== "string" || !next.summary) &&
            typeof next.refusal === "string" &&
            next.refusal
          ) {
            next.summary = next.refusal;
          }
        }
        return next;
      }
    } catch {
      // Never echo unparsed plain-text audit lines over HTTP.
    }
    return tag
      ? { unparsed: true, source: tag.source, eventType: tag.defaultEventType }
      : { unparsed: true };
  });
  if (isFileStatSettled(result.stat, Date.now())) {
    if (auditTailCache.size >= AUDIT_TAIL_CACHE_MAX_ENTRIES && !auditTailCache.has(cacheKey)) {
      const oldest = auditTailCache.keys().next().value;
      if (oldest !== undefined) auditTailCache.delete(oldest);
    }
    auditTailCache.set(cacheKey, {
      signature: fileStatSignature(result.stat),
      entries: parsedEntries,
    });
  } else {
    auditTailCache.delete(cacheKey);
  }
  return parsedEntries;
}

export function readLegacyAuditTail(
  logPath: string,
  limit = 50,
): ReadonlyArray<Record<string, unknown>> {
  return readAuditJsonlTail(logPath, limit);
}

function readRefusalsAuditTail(
  logPath: string,
  limit = 50,
  force = false,
): ReadonlyArray<Record<string, unknown>> {
  return readAuditJsonlTail(
    logPath,
    limit,
    {
      source: "refusals",
      defaultEventType: "refusal",
      forceEventType: true,
    },
    force,
  );
}

function entryTimestampKey(entry: Readonly<Record<string, unknown>>): {
  readonly ms: number;
  readonly raw: string;
} {
  const raw =
    typeof entry.ts === "string" ? entry.ts : typeof entry.at === "string" ? entry.at : "";
  const ms = raw ? Date.parse(raw) : Number.NaN;
  return { ms, raw };
}

export function mergeAuditSources(
  overridesPath: string,
  dbEvents: ReadonlyArray<GuardGrantEventRecord>,
  sourceLimit: number,
  force = false,
): ReadonlyArray<Record<string, unknown>> {
  const legacy = readAuditJsonlTail(
    overridesPath,
    sourceLimit,
    {
      source: "overrides",
      defaultEventType: "override",
      forceEventType: false,
    },
    force,
  );
  const refusalsPath = NodePath.join(NodePath.dirname(overridesPath), "refusals.jsonl");
  const refusals = readRefusalsAuditTail(refusalsPath, sourceLimit, force);
  const normalizedDb: Array<Record<string, unknown>> = dbEvents.map((ev) => ({
    ts: ev.ts,
    eventType: ev.eventType,
    guard: ev.guard,
    scope: ev.scope,
    thread_id: ev.threadId,
    grant_id: ev.grantId,
    summary: ev.summary,
    reason: ev.reason,
    command: ev.command,
    source: "t3-broker",
  }));
  const merged = [...normalizedDb, ...legacy, ...refusals];
  merged.sort((a, b) => {
    const ta = entryTimestampKey(a);
    const tb = entryTimestampKey(b);
    const aValid = Number.isFinite(ta.ms);
    const bValid = Number.isFinite(tb.ms);
    if (aValid && bValid && ta.ms !== tb.ms) return tb.ms - ta.ms;
    if (aValid !== bValid) return bValid ? 1 : -1;
    return ta.raw < tb.raw ? 1 : ta.raw > tb.raw ? -1 : 0;
  });
  return merged;
}

export function computeGuardAuditStats(
  entries: ReadonlyArray<Record<string, unknown>>,
  activeGrants: number,
  nowMs = Date.now(),
): GuardAuditStats {
  const cutoffMs = nowMs - 24 * 60 * 60 * 1000;
  let approvals = 0;
  let denials = 0;
  let overrides = 0;
  let refusals = 0;
  let revocations = 0;
  let last24h = 0;
  const guardCounts = new Map<string, number>();

  for (const entry of entries) {
    const eventType = typeof entry.eventType === "string" ? entry.eventType : "";
    const source = typeof entry.source === "string" ? entry.source : "";
    if (eventType === "approved" || eventType === "grant_approved") approvals += 1;
    else if (eventType === "denied") denials += 1;
    else if (eventType === "revoked") revocations += 1;
    else if (eventType === "refusal" || (!eventType && source === "refusals")) refusals += 1;
    else if (eventType === "override" || (!eventType && source === "overrides")) overrides += 1;

    const { ms } = entryTimestampKey(entry);
    if (Number.isFinite(ms) && ms >= cutoffMs) last24h += 1;

    const guard = typeof entry.guard === "string" ? entry.guard.trim() : "";
    if (guard) {
      guardCounts.set(guard, (guardCounts.get(guard) ?? 0) + 1);
    }
  }

  const byGuard: GuardAuditGuardCount[] = Array.from(guardCounts.entries())
    .map(([guard, count]) => ({ guard, count }))
    .toSorted((a, b) => b.count - a.count || a.guard.localeCompare(b.guard))
    .slice(0, 8);

  return {
    total: entries.length,
    approvals,
    denials,
    overrides,
    refusals,
    revocations,
    activeGrants,
    last24h,
    byGuard,
  };
}

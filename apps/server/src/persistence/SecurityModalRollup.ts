// Pure redaction and rollup aggregation for local security modal telemetry (#57).
import { redactLogLine } from "../devtools/jobs/logFileGuard.ts";

export type SecurityModalKind = "guard" | "secret" | "provider_approval";

export type SecurityModalOutcome =
  | "pending"
  | "approved"
  | "denied"
  | "submitted"
  | "timeout"
  | "cancelled";

export interface SecurityModalEventRecord {
  readonly eventKey: string;
  readonly modalKind: SecurityModalKind;
  readonly sourceKey: string;
  readonly bundleKind: string;
  readonly summary: string;
  readonly fieldNames: ReadonlyArray<string>;
  readonly repoOrCwd: string;
  readonly threadId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly requestedAt: string;
  readonly resolvedAt: string | null;
  readonly outcome: SecurityModalOutcome;
}

export interface SecurityModalKindSummary {
  readonly modalKind: SecurityModalKind;
  readonly total: number;
  readonly approved: number;
  readonly denied: number;
  readonly submitted: number;
  readonly timeout: number;
  readonly cancelled: number;
  readonly pending: number;
  readonly avgResponseMs: number | null;
}

export interface SecurityModalTriggerStat {
  readonly modalKind: SecurityModalKind;
  readonly sourceKey: string;
  readonly bundleKind: string;
  readonly total: number;
  readonly approved: number;
  readonly denied: number;
  readonly submitted: number;
  readonly timeout: number;
  readonly cancelled: number;
  readonly pending: number;
  readonly latestSummary: string;
  readonly lastRequestedAt: string;
}

export interface SecurityModalRepeatStreak {
  readonly modalKind: SecurityModalKind;
  readonly sourceKey: string;
  readonly threadId: string;
  readonly sessionId: string;
  readonly count: number;
  readonly lastRequestedAt: string;
}

export interface SecurityModalDailyCount {
  readonly day: string;
  readonly guard: number;
  readonly secret: number;
  readonly providerApproval: number;
  readonly total: number;
}

export interface SecurityModalRollup {
  readonly windowHours: number;
  readonly generatedAt: string;
  readonly total: number;
  readonly truncated: boolean;
  readonly byKind: ReadonlyArray<SecurityModalKindSummary>;
  readonly topTriggers: ReadonlyArray<SecurityModalTriggerStat>;
  readonly repeatStreaks: ReadonlyArray<SecurityModalRepeatStreak>;
  readonly dailyCounts: ReadonlyArray<SecurityModalDailyCount>;
}

const MAX_SUMMARY_CHARS = 240;
const MAX_FIELD_NAME_CHARS = 64;
const MAX_FIELD_NAMES = 24;
const MAX_TOP_TRIGGERS = 15;
const MAX_REPEAT_STREAKS = 10;
const MAX_DAILY_BARS = 30;

const MODAL_KINDS: ReadonlyArray<SecurityModalKind> = ["guard", "secret", "provider_approval"];

const COOKIE_HEADER_LINE_RE = /(\b(?:set-)?cookie\s*:\s*)[^\r\n]+/gi;

/** Strips control characters, redacts any token/password/cookie patterns, and caps length. */
export function sanitizeModalText(
  raw: string | null | undefined,
  maxLen = MAX_SUMMARY_CHARS,
): string {
  if (!raw) return "";
  const flat = raw
    .replace(/[\r\n\t]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!flat) return "";
  const redacted = redactLogLine(flat).replace(COOKIE_HEADER_LINE_RE, "$1<redacted>");
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 1)}…` : redacted;
}

/**
 * Returns only the executable basename so no raw command arguments (such as --pass, --cookie,
 * headers, or positional credentials) can ever enter the local telemetry ledger.
 */
export function sanitizeModalCommand(argv: ReadonlyArray<string>): string {
  const first = argv[0]?.trim();
  if (!first) return "";
  const base = first.split(/[/\\]/u).pop() ?? first;
  return sanitizeModalText(base, 64);
}

const SAFE_FIELD_NAME_RE = /^[A-Za-z0-9_.-]+$/u;

/** Keeps only safe identifier-shaped field names (never URLs, free text, or secret values). */
export function sanitizeFieldNames(
  names: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (!names || names.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const clean = raw.trim().slice(0, MAX_FIELD_NAME_CHARS);
    if (!clean || !SAFE_FIELD_NAME_RE.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_FIELD_NAMES) break;
  }
  return out;
}

interface MutableKindBucket {
  total: number;
  approved: number;
  denied: number;
  submitted: number;
  timeout: number;
  cancelled: number;
  pending: number;
  responseSumMs: number;
  responseCount: number;
}

interface MutableTriggerBucket {
  readonly modalKind: SecurityModalKind;
  readonly sourceKey: string;
  readonly bundleKind: string;
  total: number;
  approved: number;
  denied: number;
  submitted: number;
  timeout: number;
  cancelled: number;
  pending: number;
  latestSummary: string;
  lastRequestedAt: string;
}

interface MutableStreakBucket {
  readonly modalKind: SecurityModalKind;
  readonly sourceKey: string;
  readonly threadId: string;
  readonly sessionId: string;
  count: number;
  lastRequestedAt: string;
}

interface MutableDayBucket {
  readonly day: string;
  guard: number;
  secret: number;
  providerApproval: number;
  total: number;
}

function bumpOutcome(
  bucket: {
    approved: number;
    denied: number;
    submitted: number;
    timeout: number;
    cancelled: number;
    pending: number;
  },
  outcome: SecurityModalOutcome,
): void {
  switch (outcome) {
    case "approved":
      bucket.approved += 1;
      break;
    case "denied":
      bucket.denied += 1;
      break;
    case "submitted":
      bucket.submitted += 1;
      break;
    case "timeout":
      bucket.timeout += 1;
      break;
    case "cancelled":
      bucket.cancelled += 1;
      break;
    default:
      bucket.pending += 1;
      break;
  }
}

/** Aggregates modal events (sorted newest-first) in a single O(N) pass. */
export function buildSecurityModalRollup(input: {
  readonly events: ReadonlyArray<SecurityModalEventRecord>;
  readonly windowHours: number;
  readonly truncated?: boolean | undefined;
  readonly generatedAt: string;
}): SecurityModalRollup {
  const kindMap = new Map<SecurityModalKind, MutableKindBucket>();
  for (const kind of MODAL_KINDS) {
    kindMap.set(kind, {
      total: 0,
      approved: 0,
      denied: 0,
      submitted: 0,
      timeout: 0,
      cancelled: 0,
      pending: 0,
      responseSumMs: 0,
      responseCount: 0,
    });
  }

  const triggerMap = new Map<string, MutableTriggerBucket>();
  const streakMap = new Map<string, MutableStreakBucket>();
  const dayMap = new Map<string, MutableDayBucket>();

  for (const ev of input.events) {
    const kb = kindMap.get(ev.modalKind)!;
    kb.total += 1;
    bumpOutcome(kb, ev.outcome);
    if (ev.resolvedAt) {
      const reqMs = Date.parse(ev.requestedAt);
      const resMs = Date.parse(ev.resolvedAt);
      if (Number.isFinite(reqMs) && Number.isFinite(resMs) && resMs >= reqMs) {
        kb.responseSumMs += resMs - reqMs;
        kb.responseCount += 1;
      }
    }

    const trigKey = `${ev.modalKind}\u0000${ev.sourceKey}\u0000${ev.bundleKind}`;
    let tb = triggerMap.get(trigKey);
    if (!tb) {
      tb = {
        modalKind: ev.modalKind,
        sourceKey: ev.sourceKey,
        bundleKind: ev.bundleKind,
        total: 0,
        approved: 0,
        denied: 0,
        submitted: 0,
        timeout: 0,
        cancelled: 0,
        pending: 0,
        latestSummary: ev.summary,
        lastRequestedAt: ev.requestedAt,
      };
      triggerMap.set(trigKey, tb);
    }
    tb.total += 1;
    bumpOutcome(tb, ev.outcome);
    if (ev.requestedAt > tb.lastRequestedAt) {
      tb.lastRequestedAt = ev.requestedAt;
      if (ev.summary) tb.latestSummary = ev.summary;
    } else if (!tb.latestSummary && ev.summary) {
      tb.latestSummary = ev.summary;
    }

    const scopeId = ev.threadId || ev.sessionId;
    if (scopeId) {
      const sKey = `${ev.modalKind}\u0000${ev.sourceKey}\u0000${ev.threadId}\u0000${ev.sessionId}`;
      let sb = streakMap.get(sKey);
      if (!sb) {
        sb = {
          modalKind: ev.modalKind,
          sourceKey: ev.sourceKey,
          threadId: ev.threadId,
          sessionId: ev.sessionId,
          count: 0,
          lastRequestedAt: ev.requestedAt,
        };
        streakMap.set(sKey, sb);
      }
      sb.count += 1;
      if (ev.requestedAt > sb.lastRequestedAt) sb.lastRequestedAt = ev.requestedAt;
    }

    const day = ev.requestedAt.slice(0, 10);
    if (day.length === 10) {
      let db = dayMap.get(day);
      if (!db) {
        db = { day, guard: 0, secret: 0, providerApproval: 0, total: 0 };
        dayMap.set(day, db);
      }
      db.total += 1;
      if (ev.modalKind === "guard") db.guard += 1;
      else if (ev.modalKind === "secret") db.secret += 1;
      else db.providerApproval += 1;
    }
  }

  const byKind: SecurityModalKindSummary[] = MODAL_KINDS.map((kind) => {
    const b = kindMap.get(kind)!;
    return {
      modalKind: kind,
      total: b.total,
      approved: b.approved,
      denied: b.denied,
      submitted: b.submitted,
      timeout: b.timeout,
      cancelled: b.cancelled,
      pending: b.pending,
      avgResponseMs: b.responseCount > 0 ? Math.round(b.responseSumMs / b.responseCount) : null,
    };
  });

  const topTriggers = [...triggerMap.values()]
    .toSorted(
      (a, b) =>
        b.total - a.total ||
        (a.lastRequestedAt < b.lastRequestedAt
          ? 1
          : a.lastRequestedAt > b.lastRequestedAt
            ? -1
            : 0),
    )
    .slice(0, MAX_TOP_TRIGGERS);

  const repeatStreaks = [...streakMap.values()]
    .filter((s) => s.count >= 2)
    .toSorted(
      (a, b) =>
        b.count - a.count ||
        (a.lastRequestedAt < b.lastRequestedAt
          ? 1
          : a.lastRequestedAt > b.lastRequestedAt
            ? -1
            : 0),
    )
    .slice(0, MAX_REPEAT_STREAKS);

  const dailyCounts = [...dayMap.values()]
    .toSorted((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0))
    .slice(-MAX_DAILY_BARS);

  return {
    windowHours: input.windowHours,
    generatedAt: input.generatedAt,
    total: input.events.length,
    truncated: input.truncated === true,
    byKind,
    topTriggers,
    repeatStreaks,
    dailyCounts,
  };
}

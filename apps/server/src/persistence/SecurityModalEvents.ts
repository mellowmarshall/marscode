// Local SQLite event ledger for approval and secret/password modals (#57).
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { toPersistenceSqlError, type SecurityModalEventsRepositoryError } from "./Errors.ts";
import {
  buildSecurityModalRollup,
  sanitizeFieldNames,
  sanitizeModalText,
  type SecurityModalEventRecord,
  type SecurityModalKind,
  type SecurityModalOutcome,
  type SecurityModalRollup,
} from "./SecurityModalRollup.ts";

export interface RecordSecurityModalRequestInput {
  readonly eventKey: string;
  readonly modalKind: SecurityModalKind;
  readonly sourceKey: string;
  readonly bundleKind?: string | undefined;
  readonly summary?: string | undefined;
  readonly fieldNames?: ReadonlyArray<string> | undefined;
  readonly repoOrCwd?: string | undefined;
  readonly threadId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly requestedAt: string;
}

export interface RecordSecurityModalResolutionInput {
  readonly eventKey: string;
  readonly modalKind: SecurityModalKind;
  readonly sourceKey?: string | undefined;
  readonly bundleKind?: string | undefined;
  readonly summary?: string | undefined;
  readonly fieldNames?: ReadonlyArray<string> | undefined;
  readonly repoOrCwd?: string | undefined;
  readonly threadId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly requestedAt?: string | undefined;
  readonly resolvedAt: string;
  readonly outcome: Exclude<SecurityModalOutcome, "pending">;
}

export interface SecurityModalRollupQuery {
  readonly windowHours?: number | undefined;
  readonly nowMs?: number | undefined;
}

interface SecurityModalEventSqlRow {
  readonly event_key: string;
  readonly modal_kind: string;
  readonly source_key: string;
  readonly bundle_kind: string;
  readonly summary: string;
  readonly field_names_json: string;
  readonly repo_or_cwd: string;
  readonly thread_id: string;
  readonly project_id: string;
  readonly session_id: string;
  readonly requested_at: string;
  readonly resolved_at: string | null;
  readonly outcome: string;
}

const DEFAULT_WINDOW_HOURS = 168;
const MAX_WINDOW_HOURS = 24 * 365;
const MAX_ROLLUP_ROWS = 5_000;
const ROLLUP_CACHE_TTL_MS = 10_000;

function parseStringArray(raw: string): ReadonlyArray<string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function encodeFieldNames(names: ReadonlyArray<string> | undefined): string {
  return JSON.stringify(sanitizeFieldNames(names));
}

function normalizeKind(raw: string): SecurityModalKind {
  if (raw === "guard" || raw === "secret" || raw === "provider_approval") return raw;
  return "guard";
}

function normalizeOutcome(raw: string): SecurityModalOutcome {
  if (
    raw === "pending" ||
    raw === "approved" ||
    raw === "denied" ||
    raw === "submitted" ||
    raw === "timeout" ||
    raw === "cancelled"
  ) {
    return raw;
  }
  return "pending";
}

function toRecord(row: SecurityModalEventSqlRow): SecurityModalEventRecord {
  return {
    eventKey: row.event_key,
    modalKind: normalizeKind(row.modal_kind),
    sourceKey: row.source_key,
    bundleKind: row.bundle_kind,
    summary: row.summary,
    fieldNames: parseStringArray(row.field_names_json),
    repoOrCwd: row.repo_or_cwd,
    threadId: row.thread_id,
    projectId: row.project_id,
    sessionId: row.session_id,
    requestedAt: row.requested_at,
    resolvedAt: row.resolved_at,
    outcome: normalizeOutcome(row.outcome),
  };
}

export class SecurityModalEventsRepository extends Context.Service<
  SecurityModalEventsRepository,
  {
    readonly recordRequested: (
      input: RecordSecurityModalRequestInput,
    ) => Effect.Effect<void, SecurityModalEventsRepositoryError>;
    readonly recordResolved: (
      input: RecordSecurityModalResolutionInput,
    ) => Effect.Effect<void, SecurityModalEventsRepositoryError>;
    readonly getRollup: (
      query?: SecurityModalRollupQuery,
    ) => Effect.Effect<SecurityModalRollup, SecurityModalEventsRepositoryError>;
  }
>()("t3/persistence/SecurityModalEvents/SecurityModalEventsRepository") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rollupCache = new Map<
    number,
    { readonly atMs: number; readonly rollup: SecurityModalRollup }
  >();

  return SecurityModalEventsRepository.of({
    recordRequested: Effect.fn("SecurityModalEventsRepository.recordRequested")(function* (input) {
      rollupCache.clear();
      const sourceKey = sanitizeModalText(input.sourceKey, 96) || "unknown";
      const bundleKind = sanitizeModalText(input.bundleKind ?? "", 64);
      const summary = sanitizeModalText(input.summary ?? "");
      const fieldNamesJson = encodeFieldNames(input.fieldNames);
      const repoOrCwd = sanitizeModalText(input.repoOrCwd ?? "", 160);
      const threadId = (input.threadId ?? "").trim().slice(0, 128);
      const projectId = (input.projectId ?? "").trim().slice(0, 128);
      const sessionId = (input.sessionId ?? "").trim().slice(0, 128);

      yield* sql`
        INSERT INTO security_modal_events (
          event_key, modal_kind, source_key, bundle_kind, summary, field_names_json,
          repo_or_cwd, thread_id, project_id, session_id, requested_at, resolved_at, outcome
        ) VALUES (
          ${input.eventKey}, ${input.modalKind}, ${sourceKey}, ${bundleKind}, ${summary},
          ${fieldNamesJson}, ${repoOrCwd}, ${threadId}, ${projectId}, ${sessionId},
          ${input.requestedAt}, NULL, 'pending'
        )
        ON CONFLICT(event_key) DO UPDATE SET
          source_key = CASE WHEN security_modal_events.source_key = 'unknown' OR instr(excluded.source_key, ':') > 0 THEN excluded.source_key ELSE security_modal_events.source_key END,
          bundle_kind = CASE WHEN excluded.bundle_kind != '' THEN excluded.bundle_kind ELSE security_modal_events.bundle_kind END,
          summary = CASE WHEN excluded.summary != '' THEN excluded.summary ELSE security_modal_events.summary END,
          field_names_json = CASE WHEN excluded.field_names_json != '[]' THEN excluded.field_names_json ELSE security_modal_events.field_names_json END,
          repo_or_cwd = CASE WHEN excluded.repo_or_cwd != '' THEN excluded.repo_or_cwd ELSE security_modal_events.repo_or_cwd END,
          thread_id = CASE WHEN excluded.thread_id != '' THEN excluded.thread_id ELSE security_modal_events.thread_id END,
          project_id = CASE WHEN excluded.project_id != '' THEN excluded.project_id ELSE security_modal_events.project_id END,
          session_id = CASE WHEN excluded.session_id != '' THEN excluded.session_id ELSE security_modal_events.session_id END
      `.pipe(
        Effect.mapError(toPersistenceSqlError("SecurityModalEventsRepository.recordRequested")),
      );
    }),

    recordResolved: Effect.fn("SecurityModalEventsRepository.recordResolved")(function* (input) {
      rollupCache.clear();
      const sourceKey = sanitizeModalText(input.sourceKey ?? "", 96) || "unknown";
      const bundleKind = sanitizeModalText(input.bundleKind ?? "", 64);
      const summary = sanitizeModalText(input.summary ?? "");
      const fieldNamesJson = encodeFieldNames(input.fieldNames);
      const repoOrCwd = sanitizeModalText(input.repoOrCwd ?? "", 160);
      const threadId = (input.threadId ?? "").trim().slice(0, 128);
      const projectId = (input.projectId ?? "").trim().slice(0, 128);
      const sessionId = (input.sessionId ?? "").trim().slice(0, 128);
      const requestedAt = input.requestedAt ?? input.resolvedAt;

      yield* sql`
        INSERT INTO security_modal_events (
          event_key, modal_kind, source_key, bundle_kind, summary, field_names_json,
          repo_or_cwd, thread_id, project_id, session_id, requested_at, resolved_at, outcome
        ) VALUES (
          ${input.eventKey}, ${input.modalKind}, ${sourceKey}, ${bundleKind}, ${summary},
          ${fieldNamesJson}, ${repoOrCwd}, ${threadId}, ${projectId}, ${sessionId},
          ${requestedAt}, ${input.resolvedAt}, ${input.outcome}
        )
        ON CONFLICT(event_key) DO UPDATE SET
          resolved_at = COALESCE(security_modal_events.resolved_at, excluded.resolved_at),
          outcome = CASE WHEN security_modal_events.outcome = 'pending' THEN excluded.outcome ELSE security_modal_events.outcome END,
          source_key = CASE WHEN security_modal_events.source_key = 'unknown' AND excluded.source_key != 'unknown' THEN excluded.source_key ELSE security_modal_events.source_key END,
          bundle_kind = CASE WHEN security_modal_events.bundle_kind = '' AND excluded.bundle_kind != '' THEN excluded.bundle_kind ELSE security_modal_events.bundle_kind END,
          summary = CASE WHEN security_modal_events.summary = '' AND excluded.summary != '' THEN excluded.summary ELSE security_modal_events.summary END,
          field_names_json = CASE WHEN security_modal_events.field_names_json = '[]' AND excluded.field_names_json != '[]' THEN excluded.field_names_json ELSE security_modal_events.field_names_json END
      `.pipe(
        Effect.mapError(toPersistenceSqlError("SecurityModalEventsRepository.recordResolved")),
      );
    }),

    getRollup: Effect.fn("SecurityModalEventsRepository.getRollup")(
      function* (query = {}) {
        const rawHours = query.windowHours ?? DEFAULT_WINDOW_HOURS;
        const windowHours =
          Number.isFinite(rawHours) && rawHours >= 0
            ? Math.min(Math.floor(rawHours), MAX_WINDOW_HOURS)
            : DEFAULT_WINDOW_HOURS;
        const nowMs = query.nowMs ?? (yield* Clock.currentTimeMillis);
        if (query.nowMs === undefined) {
          const cached = rollupCache.get(windowHours);
          if (cached && nowMs - cached.atMs < ROLLUP_CACHE_TTL_MS) {
            return cached.rollup;
          }
        }
        const generatedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
        const fetchLimit = MAX_ROLLUP_ROWS + 1;

        const rows =
          windowHours > 0
            ? yield* sql<SecurityModalEventSqlRow>`
                SELECT
                  event_key, modal_kind, source_key, bundle_kind, summary, field_names_json,
                  repo_or_cwd, thread_id, project_id, session_id, requested_at, resolved_at, outcome
                FROM security_modal_events
                WHERE requested_at >= ${DateTime.formatIso(DateTime.makeUnsafe(nowMs - windowHours * 3_600_000))}
                ORDER BY requested_at DESC
                LIMIT ${fetchLimit}
              `.pipe(NodeSqliteClient.readOnly)
            : yield* sql<SecurityModalEventSqlRow>`
                SELECT
                  event_key, modal_kind, source_key, bundle_kind, summary, field_names_json,
                  repo_or_cwd, thread_id, project_id, session_id, requested_at, resolved_at, outcome
                FROM security_modal_events
                ORDER BY requested_at DESC
                LIMIT ${fetchLimit}
              `.pipe(NodeSqliteClient.readOnly);

        const truncated = rows.length > MAX_ROLLUP_ROWS;
        const bounded = truncated ? rows.slice(0, MAX_ROLLUP_ROWS) : rows;

        const rollup = buildSecurityModalRollup({
          events: bounded.map(toRecord),
          windowHours,
          truncated,
          generatedAt,
        });
        if (query.nowMs === undefined) {
          rollupCache.set(windowHours, { atMs: nowMs, rollup });
        }
        return rollup;
      },
      Effect.mapError(toPersistenceSqlError("SecurityModalEventsRepository.getRollup")),
    ),
  });
});

export const layer = Layer.effect(SecurityModalEventsRepository, make);

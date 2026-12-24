// Subscribes to GuardGrantBroker and OrchestrationV2 domain events to record local security modal telemetry (#57).
import {
  isServerApprovalRequestId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { SecurityModalEventsRepository } from "../persistence/SecurityModalEvents.ts";
import {
  sanitizeFieldNames,
  sanitizeModalCommand,
  sanitizeModalText,
  type SecurityModalOutcome,
} from "../persistence/SecurityModalRollup.ts";
import type { GuardBrokerEvent, GuardGrantBroker } from "./GuardGrantBroker.ts";

const MAX_THREAD_PROJECT_CACHE = 512;

const PROVIDER_APPROVAL_KINDS = new Set([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "mcp",
  "permission",
  "other",
]);

function mapGuardDecision(
  decision: "approved" | "denied" | "expired" | "disconnected",
): Exclude<SecurityModalOutcome, "pending"> {
  if (decision === "approved") return "approved";
  if (decision === "denied") return "denied";
  if (decision === "expired") return "timeout";
  return "cancelled";
}

function mapSecretStatus(status: string): Exclude<SecurityModalOutcome, "pending"> | null {
  if (status === "saved") return "submitted";
  if (status === "declined") return "denied";
  if (status === "cancelled") return "cancelled";
  return null;
}

function mapRuntimeApprovalOutcome(
  status: string,
  decision: string | undefined,
): Exclude<SecurityModalOutcome, "pending"> | null {
  if (status === "expired") return "timeout";
  if (status === "cancelled") return "cancelled";
  if (status === "resolved") {
    if (decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways") {
      return "approved";
    }
    if (decision === "decline") return "denied";
    return "cancelled";
  }
  return null;
}

function isoFromDateTime(value: DateTime.Utc | null | undefined, fallback: string): string {
  return value ? DateTime.formatIso(value) : fallback;
}

function rememberThreadProject(
  cache: Map<string, string>,
  threadId: string,
  projectId: string | null | undefined,
): void {
  if (!threadId || !projectId) return;
  cache.set(threadId, projectId);
  if (cache.size > MAX_THREAD_PROJECT_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function resolveNowIso(nowIso?: () => string): Effect.Effect<string> {
  if (nowIso) return Effect.sync(nowIso);
  return Clock.currentTimeMillis.pipe(
    Effect.map((ms) => DateTime.formatIso(DateTime.makeUnsafe(ms))),
  );
}

/** Handles one GuardBrokerEvent and writes redacted metadata to SecurityModalEventsRepository. */
export function handleGuardBrokerModalEvent(
  repo: SecurityModalEventsRepository["Service"],
  ev: GuardBrokerEvent,
  nowIso?: () => string,
  threadProjects?: ReadonlyMap<string, string>,
): Effect.Effect<void> {
  if (ev.type === "pending_added") {
    const req = ev.request;
    const bundleKind = req.task
      ? "task"
      : req.osvAdvisories && req.osvAdvisories.length > 0
        ? "osv"
        : req.bundle
          ? "bundle"
          : req.plan && req.plan.length > 0
            ? "plan"
            : "command";
    const summary = req.task
      ? sanitizeModalText(req.task.summary)
      : req.osvAdvisories && req.osvAdvisories.length > 0
        ? sanitizeModalText(`OSV waiver: ${req.osvAdvisories.slice(0, 4).join(", ")}`)
        : req.bundle
          ? sanitizeModalText(
              `${req.bundle.gates.map((g) => g.gateId).join(", ")} · ${req.bundle.protectedPaths.slice(0, 3).join(", ")}`,
            )
          : sanitizeModalCommand(req.command);
    const projectId = req.threadId ? (threadProjects?.get(req.threadId) ?? "") : "";
    return resolveNowIso(nowIso).pipe(
      Effect.flatMap((fallbackIso) =>
        repo.recordRequested({
          eventKey: `guard:${req.requestId}`,
          modalKind: "guard",
          sourceKey: req.guard || "host-guard",
          bundleKind,
          summary,
          repoOrCwd: req.bundle?.repo || req.cwd || "",
          threadId: req.threadId || "",
          projectId,
          sessionId: req.session || "",
          requestedAt: req.createdAt || fallbackIso,
        }),
      ),
      Effect.ignore,
    );
  }
  if (ev.type === "pending_resolved") {
    return resolveNowIso(nowIso).pipe(
      Effect.flatMap((resolvedAt) =>
        repo.recordResolved({
          eventKey: `guard:${ev.requestId}`,
          modalKind: "guard",
          resolvedAt,
          outcome: mapGuardDecision(ev.decision),
        }),
      ),
      Effect.ignore,
    );
  }
  return Effect.void;
}

/** Handles one OrchestrationV2DomainEvent (secret_request, approval_request, runtime-request.updated). */
export function handleOrchestrationModalEvent(
  repo: SecurityModalEventsRepository["Service"],
  event: OrchestrationV2DomainEvent,
  nowIso?: () => string,
  threadProjects?: Map<string, string>,
): Effect.Effect<void> {
  if (
    (event.type === "thread.created" || event.type === "thread.metadata-updated") &&
    threadProjects
  ) {
    rememberThreadProject(threadProjects, event.threadId, event.payload.projectId);
    return Effect.void;
  }

  return resolveNowIso(nowIso).pipe(
    Effect.flatMap((fallbackIso) => {
      const occurredIso = isoFromDateTime(event.occurredAt, fallbackIso);
      const projectId = threadProjects?.get(event.threadId) ?? "";

      if (event.type === "turn-item.updated") {
        const item = event.payload;
        if (item.type === "secret_request") {
          const fieldNames = sanitizeFieldNames(item.fields?.map((f) => f.name));
          const delivery = item.delivery === "file" ? "file" : "secretRef";
          // Never copy agent-supplied item.label or item.reason into SQLite; record only
          // the typed delivery mode and identifier-validated field names.
          const summary = fieldNames.length > 0 ? fieldNames.join(", ") : delivery;
          const outcome = mapSecretStatus(item.secretStatus);
          const base = {
            eventKey: `secret:${item.id}`,
            modalKind: "secret" as const,
            sourceKey: delivery,
            bundleKind: delivery,
            summary,
            fieldNames,
            threadId: item.threadId,
            projectId,
            requestedAt: isoFromDateTime(item.startedAt, occurredIso),
          };
          return (
            outcome
              ? repo.recordResolved({ ...base, resolvedAt: occurredIso, outcome })
              : repo.recordRequested(base)
          ).pipe(Effect.ignore);
        }

        if (item.type === "approval_request") {
          if (isServerApprovalRequestId(item.requestId)) return Effect.void;
          // Use only the typed requestKind (never item.appName, item.prompt, or item.reason,
          // which can carry raw commands or MCP elicitation sign-in URLs with auth codes).
          return repo
            .recordRequested({
              eventKey: `approval:${item.requestId}`,
              modalKind: "provider_approval",
              sourceKey: item.requestKind,
              bundleKind: item.requestKind,
              summary: "",
              threadId: item.threadId,
              projectId,
              requestedAt: isoFromDateTime(item.startedAt, occurredIso),
            })
            .pipe(Effect.ignore);
        }
        return Effect.void;
      }

      if (event.type === "runtime-request.updated") {
        const req = event.payload;
        if (isServerApprovalRequestId(req.id)) return Effect.void;
        if (!PROVIDER_APPROVAL_KINDS.has(req.kind)) return Effect.void;
        const requestedAt = isoFromDateTime(req.createdAt, occurredIso);
        const outcome = mapRuntimeApprovalOutcome(req.status, req.decision);
        if (outcome) {
          return repo
            .recordResolved({
              eventKey: `approval:${req.id}`,
              modalKind: "provider_approval",
              sourceKey: req.kind,
              bundleKind: req.kind,
              threadId: event.threadId,
              projectId,
              requestedAt,
              resolvedAt: isoFromDateTime(req.resolvedAt, occurredIso),
              outcome,
            })
            .pipe(Effect.ignore);
        }
        return repo
          .recordRequested({
            eventKey: `approval:${req.id}`,
            modalKind: "provider_approval",
            sourceKey: req.kind,
            bundleKind: req.kind,
            threadId: event.threadId,
            projectId,
            requestedAt,
          })
          .pipe(Effect.ignore);
      }

      return Effect.void;
    }),
  );
}

/**
 * Starts background tracking of GuardGrantBroker and OrchestrationV2 modal lifecycle events
 * within the current Scope. No-ops gracefully when SecurityModalEventsRepository is absent.
 */
export const startSecurityModalTracking = Effect.fn("SecurityModalTracker.start")(function* (
  broker: GuardGrantBroker,
): Effect.fn.Return<void, never, Scope.Scope> {
  const repoOpt = yield* Effect.serviceOption(SecurityModalEventsRepository);
  if (Option.isNone(repoOpt)) return;
  const repo = repoOpt.value;
  const scope = yield* Scope.Scope;
  const services = yield* Effect.context<never>();
  const threadProjects = new Map<string, string>();
  let closed = false;

  const unsubscribe = broker.subscribe((ev) => {
    if (closed || (ev.type !== "pending_added" && ev.type !== "pending_resolved")) return;
    Effect.runForkWith(services)(
      handleGuardBrokerModalEvent(repo, ev, undefined, threadProjects).pipe(Effect.forkIn(scope)),
    );
  });
  yield* Scope.addFinalizer(
    scope,
    Effect.sync(() => {
      closed = true;
      unsubscribe();
    }),
  );

  const threadMgmtOpt = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  if (Option.isSome(threadMgmtOpt)) {
    yield* threadMgmtOpt.value.streamDomainEvents.pipe(
      Stream.runForEach((event) =>
        handleOrchestrationModalEvent(repo, event, undefined, threadProjects),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
  }
});

// @effect-diagnostics nodeBuiltinImport:off - Extracts registered repo basenames for exception toggles.
import * as NodePath from "node:path";

import {
  AuthAccessWriteScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { isValidDeployApprovalEnv } from "@t3tools/guard-protocol/deploy-approval";
import { normalizeExceptions, PLAYBOOK_EXCEPTION_SECTIONS } from "@t3tools/playbook/bypass";
import { resolveQueueRoot } from "@t3tools/ship-queue/cli";
import { normalizeDepRepoKey } from "@t3tools/ship-queue/depsEcosystems";
import { decideShipQueueDeps, listShipQueueDeps } from "@t3tools/ship-queue/depsEngine";
import { resolveRegisteredRepoPrimary } from "@t3tools/ship-queue/depsRepoFiles";
import { scanShipQueueDepsRepo } from "@t3tools/ship-queue/depsScan";
import { SqliteDepsStore } from "@t3tools/ship-queue/depsStore";
import { DEP_REPORT_ID_RE, DEP_REPO_NAME_RE } from "@t3tools/ship-queue/depsTypes";
import { isEnded, listJobIds, readJob } from "@t3tools/ship-queue/jobStore";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";

import { failEnvironmentScopeRequired } from "../auth/http.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SecurityModalEvents from "../persistence/SecurityModalEvents.ts";
import { buildSecurityModalRollup } from "../persistence/SecurityModalRollup.ts";
import { pluginDisabledResponse, readApprovalPluginFlags } from "../plugins/PluginGate.ts";
import { isPeerOrMcpSubject } from "./DevtoolsHttpContext.ts";
import { validateExceptionToggleInput } from "./GuardExceptionsFile.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";

const GUARD_REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

let consoleDepsSeq = 0;

function nextConsoleDepsThreadId(): string {
  consoleDepsSeq += 1;
  return `t3-console-deps-${process.pid}-${consoleDepsSeq}`;
}

function listOpenShipJobs(queueRoot: string) {
  const out = [];
  for (const id of listJobIds(queueRoot, { open: true })) {
    const job = readJob(queueRoot, id);
    if (!job || isEnded(job)) continue;
    out.push({
      id: job.id,
      repo: job.repo,
      worktree: job.worktree,
      ...(job.thread_id ? { thread_id: job.thread_id } : {}),
      state: job.state,
      ...(job.waiting_for ? { waiting_for: job.waiting_for } : {}),
      ...(job.waiting_since ? { waiting_since: job.waiting_since } : {}),
      ...(job.submitted_at ? { submitted_at: job.submitted_at } : {}),
      ...(job.deps_expires_at ? { deps_expires_at: job.deps_expires_at } : {}),
    });
  }
  return out;
}

export interface GuardRouteHelpers {
  readonly jsonResponse: (body: unknown, status?: number) => HttpServerResponse.HttpServerResponse;
  readonly readJsonBody: Effect.Effect<
    | { readonly ok: true; readonly value: Record<string, unknown>; readonly raw?: string }
    | { readonly ok: false; readonly error: string; readonly status: number },
    never,
    HttpServerRequest.HttpServerRequest
  >;
  readonly session: {
    readonly method: string;
    readonly subject: string;
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  };
  readonly shipQueueRootOverride?: string | undefined;
}

export function isGuardPrivilegedRoute(method: "GET" | "POST", subPath: string): boolean {
  return (
    subPath === "/guards/grants" ||
    subPath === "/guards/modal-stats" ||
    subPath === "/guards/deploy-auto" ||
    (method === "POST" && subPath === "/guards/exceptions") ||
    (method === "POST" && /^\/guards\/grants\/[^/?#]+\/revoke$/.test(subPath))
  );
}

const PROJECT_SHELLS_CACHE_TTL_MS = 15_000;
const projectRepoBasenamesCache = new WeakMap<
  ProjectStore.ProjectStoreV2["Service"],
  { readonly atMs: number; readonly basenames: ReadonlyArray<string> }
>();

const collectKnownRepos = Effect.fn("DevtoolsGuardRoutes.collectKnownRepos")(function* (
  entries: unknown,
  broker: GuardGrantBroker,
) {
  const byLower = new Map<string, string>();
  if (entries && typeof entries === "object" && !Array.isArray(entries)) {
    const repos = (entries as { readonly repos?: unknown }).repos;
    if (repos && typeof repos === "object" && !Array.isArray(repos)) {
      for (const key of Object.keys(repos)) {
        const trimmed = key.trim();
        if (trimmed) byLower.set(trimmed.toLowerCase(), trimmed);
      }
    }
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const playbookRepos = broker.listPlaybookRepos(nowMs);
  for (const repo of playbookRepos) {
    const lower = repo.toLowerCase();
    if (!byLower.has(lower)) byLower.set(lower, repo);
  }
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  if (Option.isSome(projectStoreOpt)) {
    const store = projectStoreOpt.value;
    const cached = projectRepoBasenamesCache.get(store);
    let basenames: ReadonlyArray<string>;
    if (cached && nowMs - cached.atMs < PROJECT_SHELLS_CACHE_TTL_MS) {
      basenames = cached.basenames;
    } else {
      const shells = yield* store.listShells().pipe(Effect.orElseSucceed(() => []));
      const next: string[] = [];
      for (const shell of shells) {
        const base = NodePath.basename(shell.workspaceRoot).trim();
        if (base && base !== "." && base !== "/") next.push(base);
      }
      basenames = next;
      projectRepoBasenamesCache.set(store, { atMs: nowMs, basenames });
    }
    for (const base of basenames) {
      const lower = base.toLowerCase();
      if (!byLower.has(lower)) {
        byLower.set(lower, base);
      }
    }
  }
  const knownRepos = Array.from(byLower.values()).toSorted((a, b) => {
    if (a === "*") return -1;
    if (b === "*") return 1;
    return a.localeCompare(b);
  });
  return { knownRepos, playbookRepos };
});

export const handleGuardRoute = Effect.fn("DevtoolsGuardRoutes.handle")(function* (
  method: "GET" | "POST",
  subPath: string,
  url: URL,
  broker: GuardGrantBroker,
  helpers: GuardRouteHelpers,
) {
  if (method === "GET" && subPath === "/approvals/pending") {
    const plugins = yield* readApprovalPluginFlags();
    if (!plugins.hostGuards && !plugins.shipQueue) {
      return pluginDisabledResponse("hostGuards");
    }
    const canApproveGuards =
      helpers.session.scopes.includes(AuthTerminalOperateScope) &&
      helpers.session.scopes.includes(AuthAccessWriteScope) &&
      !isPeerOrMcpSubject(helpers.session.subject);
    const queueRoot = helpers.shipQueueRootOverride ?? resolveQueueRoot(process.env);
    return helpers.jsonResponse({
      listening: plugins.hostGuards ? broker.listening : false,
      pending: plugins.hostGuards && canApproveGuards ? broker.listPending() : [],
      deps: plugins.shipQueue ? listShipQueueDeps(queueRoot) : { queueRoot: "", repos: [] },
      shipJobs: plugins.shipQueue ? listOpenShipJobs(queueRoot) : [],
    });
  }

  if (method === "POST" && subPath === "/approvals/respond") {
    const parsed = yield* helpers.readJsonBody;
    if (!parsed.ok) return helpers.jsonResponse({ error: parsed.error }, parsed.status);
    const plugins = yield* readApprovalPluginFlags();
    const kind = parsed.value.kind;
    if (kind === "guard") {
      if (!plugins.hostGuards) return pluginDisabledResponse("hostGuards");
      if (!helpers.session.scopes.includes(AuthAccessWriteScope)) {
        return yield* failEnvironmentScopeRequired(AuthAccessWriteScope);
      }
      const requestId =
        typeof parsed.value.requestId === "string" ? parsed.value.requestId.trim() : "";
      if (!GUARD_REQUEST_ID_RE.test(requestId)) {
        return helpers.jsonResponse({ error: "Invalid guard request ID" }, 400);
      }
      const decision = parsed.value.decision;
      if (decision !== "approve" && decision !== "deny") {
        return helpers.jsonResponse({ error: "decision must be 'approve' or 'deny'" }, 400);
      }
      const rawScope = parsed.value.scope;
      const scope =
        rawScope === "bundle"
          ? "bundle"
          : rawScope === "task"
            ? "task"
            : rawScope === "once"
              ? "once"
              : undefined;
      const rawDeployEnv = parsed.value.deployEnv;
      if (rawDeployEnv !== undefined && !isValidDeployApprovalEnv(rawDeployEnv)) {
        return helpers.jsonResponse(
          { error: "deployEnv must be 'default', 'test', 'prod', or 'both'" },
          400,
        );
      }
      const deployEnv = isValidDeployApprovalEnv(rawDeployEnv) ? rawDeployEnv : undefined;
      const setAuto = parsed.value.setAuto === true;
      const reason = typeof parsed.value.reason === "string" ? parsed.value.reason : undefined;
      const result = broker.resolveRequest(requestId, {
        decision,
        scope,
        deployEnv,
        ...(setAuto ? { setAuto: true } : {}),
        reason,
        approvedVia: `${helpers.session.method}:${helpers.session.subject}`,
      });
      if (!result.found) {
        return helpers.jsonResponse(
          { error: "Pending guard request not found or already resolved" },
          404,
        );
      }
      if (result.error) return helpers.jsonResponse({ error: result.error }, 400);
      if (result.persisted) {
        const ok = yield* Effect.promise(() => result.persisted!);
        if (!ok) {
          return helpers.jsonResponse({ error: "Failed to persist bundled guard grant" }, 500);
        }
      }
      return helpers.jsonResponse({
        ok: true,
        decision,
        ...(result.scope ? { scope: result.scope } : {}),
        ...(result.deployEnv ? { deployEnv: result.deployEnv } : {}),
        ...(result.autoEnabled ? { autoEnabled: true } : {}),
        ...(result.grantId ? { grantId: result.grantId } : {}),
      });
    }

    if (kind === "dep") {
      const action = parsed.value.action;
      const queueRoot = helpers.shipQueueRootOverride ?? resolveQueueRoot(process.env);
      if (action === "scan") {
        if (!plugins.shipQueue) return pluginDisabledResponse("shipQueue");
        const rawRepo = typeof parsed.value.repo === "string" ? parsed.value.repo.trim() : "";
        const repo = normalizeDepRepoKey(rawRepo);
        if (!repo || !DEP_REPO_NAME_RE.test(repo)) {
          return helpers.jsonResponse({ error: "Invalid repository name" }, 400);
        }
        const rawCheckout =
          typeof parsed.value.checkout === "string" ? parsed.value.checkout.trim() : "";
        let verifiedCheckout: string | undefined;
        if (rawCheckout) {
          const store = new SqliteDepsStore(queueRoot);
          try {
            const state = store.getRepoState(repo);
            if (state?.checkouts && Object.hasOwn(state.checkouts, rawCheckout)) {
              verifiedCheckout = rawCheckout;
            }
          } finally {
            store.close();
          }
          if (!verifiedCheckout) {
            return helpers.jsonResponse(
              {
                ok: false,
                exitCode: 2,
                data: null,
                error:
                  "checkout path is not an active dependency hold checkout for this repository",
              },
              400,
            );
          }
        } else if (!resolveRegisteredRepoPrimary(queueRoot, repo)) {
          return helpers.jsonResponse(
            {
              ok: false,
              exitCode: 2,
              data: null,
              error: `repository '${repo}' has no registered primary checkout`,
            },
            400,
          );
        }
        const claim = yield* Effect.promise(
          () =>
            new Promise<{
              readonly started: boolean;
              readonly reason?: string;
              readonly error?: string;
            }>((resolve) => {
              scanShipQueueDepsRepo(
                { queueRoot, onClaim: resolve },
                { repo, ...(verifiedCheckout ? { checkout: verifiedCheckout } : {}) },
              )
                .then((res) =>
                  resolve({ started: false, error: res.error ?? "the scan could not start" }),
                )
                .catch((err: unknown) =>
                  resolve({
                    started: false,
                    error: err instanceof Error ? err.message : String(err),
                  }),
                );
            }),
        );
        if (!claim.started && claim.error !== undefined && claim.reason === undefined) {
          return helpers.jsonResponse(
            { ok: false, exitCode: 2, data: null, error: claim.error },
            500,
          );
        }
        return helpers.jsonResponse({
          ok: true,
          exitCode: 0,
          data: claim.started
            ? { started: true, repo }
            : { started: false, skipped: true, reason: claim.reason, repo },
        });
      }

      if (action === "approve" || action === "reject") {
        if (!plugins.shipQueue) return pluginDisabledResponse("shipQueue");
        if (!plugins.hostGuards) return pluginDisabledResponse("hostGuards");
        if (!helpers.session.scopes.includes(AuthAccessWriteScope)) {
          return yield* failEnvironmentScopeRequired(AuthAccessWriteScope);
        }
        const reportId =
          typeof parsed.value.reportId === "string" ? parsed.value.reportId.trim() : "";
        if (!reportId || !DEP_REPORT_ID_RE.test(reportId)) {
          return helpers.jsonResponse({ error: "Invalid dependency report ID" }, 400);
        }
        if (!broker.listening) {
          return helpers.jsonResponse({ error: "guard grant broker is not listening" }, 503);
        }
        const cwd = process.cwd();
        const threadId = nextConsoleDepsThreadId();
        const actor = `${helpers.session.method}:${helpers.session.subject}`;
        const reason =
          typeof parsed.value.reason === "string" && parsed.value.reason.trim()
            ? parsed.value.reason.trim()
            : `Dependency decision via T3 Fleet Console (${action} ${reportId})`;
        const res = yield* Effect.promise(() =>
          decideShipQueueDeps(
            {
              queueRoot,
              requestOwnerApproval: async (approvalInput) => {
                broker.recordOwnerDecisionAudit({
                  guard: "owner-check",
                  command: [...approvalInput.command],
                  reason: approvalInput.reason,
                  threadId: approvalInput.threadId ?? threadId,
                });
                return { ok: true, approvedBy: actor };
              },
            },
            { reportId, decision: action, cwd, reason, threadId, actor },
          ),
        );
        return helpers.jsonResponse(
          {
            ok: res.ok,
            exitCode: res.ok ? 0 : 2,
            data: res.ok
              ? {
                  output: res.message ?? "",
                  idempotent: res.idempotent === true,
                  ...(res.attemptId ? { attemptId: res.attemptId } : {}),
                }
              : null,
            ...(res.error ? { error: res.error } : {}),
            ...(res.errorCode ? { errorCode: res.errorCode } : {}),
          },
          res.ok ? 200 : 400,
        );
      }

      return helpers.jsonResponse({ error: "action must be 'approve', 'reject', or 'scan'" }, 400);
    }

    return helpers.jsonResponse({ error: "kind must be 'guard' or 'dep'" }, 400);
  }

  if (method === "GET" && subPath === "/guards/grants") {
    const grants = yield* Effect.promise(() => broker.listActiveGrants());
    return helpers.jsonResponse({
      listening: broker.listening,
      grants,
    });
  }

  if (method === "GET" && subPath === "/guards/modal-stats") {
    const rawHours = url.searchParams.get("windowHours");
    const parsedHours = rawHours !== null && rawHours.trim() !== "" ? Number(rawHours) : 168;
    const windowHours =
      Number.isFinite(parsedHours) && parsedHours >= 0 ? Math.floor(parsedHours) : 168;
    const repoOpt = yield* Effect.serviceOption(SecurityModalEvents.SecurityModalEventsRepository);
    if (Option.isNone(repoOpt)) {
      const nowMs = yield* Clock.currentTimeMillis;
      return helpers.jsonResponse(
        buildSecurityModalRollup({
          events: [],
          windowHours,
          generatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
        }),
      );
    }
    return yield* repoOpt.value.getRollup({ windowHours }).pipe(
      Effect.match({
        onFailure: () => helpers.jsonResponse({ error: "Failed to load modal statistics" }, 500),
        onSuccess: (rollup) => helpers.jsonResponse(rollup),
      }),
    );
  }

  const revokeMatch = /^\/guards\/grants\/([^/?#]+)\/revoke$/.exec(subPath);
  if (method === "POST" && revokeMatch?.[1]) {
    const grantId = decodeURIComponent(revokeMatch[1]);
    const revoked = yield* Effect.promise(() =>
      broker.revokeGrant(grantId, `${helpers.session.method}:${helpers.session.subject}`),
    );
    if (!revoked) {
      return helpers.jsonResponse({ error: "Active grant not found or already revoked" }, 404);
    }
    return helpers.jsonResponse({ ok: true, grantId, revoked: true });
  }

  if (method === "GET" && subPath === "/guards/audit") {
    const limit = Number(url.searchParams.get("limit") ?? "50");
    const { entries, stats } = yield* Effect.promise(() =>
      broker.readCombinedAuditWithStats(Number.isFinite(limit) ? limit : 50),
    );
    return helpers.jsonResponse({ entries, stats });
  }

  if (method === "GET" && subPath === "/guards/exceptions") {
    const raw = broker.readExceptions();
    const { knownRepos, playbookRepos } = yield* collectKnownRepos(raw.entries, broker);
    return helpers.jsonResponse({
      ...raw,
      waivers: normalizeExceptions(raw),
      sections: PLAYBOOK_EXCEPTION_SECTIONS,
      knownRepos,
      playbookRepos,
    });
  }

  if (method === "POST" && subPath === "/guards/exceptions") {
    const parsed = yield* helpers.readJsonBody;
    if (!parsed.ok) return helpers.jsonResponse({ error: parsed.error }, parsed.status);
    const validated = validateExceptionToggleInput(parsed.value);
    if (!validated.ok) return helpers.jsonResponse({ error: validated.error }, 400);
    const writeRes = broker.toggleException(validated.value);
    if (!writeRes.ok) {
      return helpers.jsonResponse({ error: writeRes.error }, writeRes.status);
    }
    const { knownRepos, playbookRepos } = yield* collectKnownRepos(writeRes.entries, broker);
    return helpers.jsonResponse({
      ok: true,
      path: writeRes.path,
      entries: writeRes.entries,
      waivers: normalizeExceptions(writeRes.entries),
      sections: PLAYBOOK_EXCEPTION_SECTIONS,
      knownRepos,
      playbookRepos,
    });
  }

  if (method === "GET" && subPath === "/guards/deploy-auto") {
    return helpers.jsonResponse(broker.readDeployAuto());
  }

  if (method === "POST" && subPath === "/guards/deploy-auto") {
    const parsed = yield* helpers.readJsonBody;
    if (!parsed.ok) return helpers.jsonResponse({ error: parsed.error }, parsed.status);
    const res = broker.setDeployAuto({
      repo: parsed.value.repo,
      env: parsed.value.env,
      enabled: parsed.value.enabled,
      actor: `${helpers.session.method}:${helpers.session.subject}`,
    });
    if (!res.ok) return helpers.jsonResponse({ error: res.error }, res.status);
    return helpers.jsonResponse({
      ok: true,
      ...broker.readDeployAuto(),
    });
  }

  return null;
});

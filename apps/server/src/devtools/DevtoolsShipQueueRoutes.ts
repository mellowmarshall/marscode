// Native Ship Queue HTTP routes (deps, status, cancel) backed directly by `@t3tools/ship-queue` + SQLite + Scheduler.
import { resolveQueueRoot } from "@t3tools/ship-queue/cli";
import { runDueDepAutoUpdates } from "@t3tools/ship-queue/depsAutoUpdate";
import { normalizeDepRepoKey } from "@t3tools/ship-queue/depsEcosystems";
import { decideShipQueueDeps, listShipQueueDeps } from "@t3tools/ship-queue/depsEngine";
import { resolveRegisteredRepoPrimary } from "@t3tools/ship-queue/depsRepoFiles";
import { scanDueDepsRepos, scanShipQueueDepsRepo } from "@t3tools/ship-queue/depsScan";
import { SqliteDepsStore } from "@t3tools/ship-queue/depsStore";
import { DEP_REPORT_ID_RE, DEP_REPO_NAME_RE } from "@t3tools/ship-queue/depsTypes";
import { reconcileDueToolDrift } from "@t3tools/ship-queue/toolDriftReconcile";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettingsSvc from "../serverSettings.ts";
import { jsonResponse, readJsonBody } from "./DevtoolsHttpContext.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { makeBrokerRootDriftApproval } from "./GuardSystemApproval.ts";
import {
  dismissShipQueueDeploy,
  listShipQueueDeploys,
  triggerShipQueueDeploy,
} from "./ShipQueueDeployService.ts";
import { cancelShipQueueJob, getShipQueueStatus } from "./ShipQueueEventStream.ts";

let consoleDepsSeq = 0;

function nextConsoleDepsThreadId(): string {
  consoleDepsSeq += 1;
  return `t3-console-deps-${process.pid}-${consoleDepsSeq}`;
}

export const handleShipQueueRoute = Effect.fn("DevtoolsShipQueueRoutes.handle")(function* (input: {
  readonly method: "GET" | "POST";
  readonly subPath: string;
  readonly broker: GuardGrantBroker;
  readonly session: { readonly method: string; readonly subject: string };
  readonly shipQueueRootOverride?: string | undefined;
}) {
  const { method, subPath, broker, session, shipQueueRootOverride } = input;
  const queueRoot = shipQueueRootOverride ?? resolveQueueRoot(process.env);

  if (method === "GET" && subPath === "/ship-queue/status") {
    const res = yield* Effect.promise(() => getShipQueueStatus());
    return jsonResponse(res, res.ok ? 200 : 503);
  }

  if (method === "GET" && subPath === "/ship-queue/deps") {
    return jsonResponse(listShipQueueDeps(queueRoot));
  }

  if (method === "GET" && subPath === "/ship-queue/deploys") {
    const payload = yield* Effect.promise(() => listShipQueueDeploys(queueRoot));
    return jsonResponse(payload);
  }

  if (method === "POST" && subPath === "/ship-queue/deploys/trigger") {
    const parsed = yield* readJsonBody;
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
    const repo = typeof parsed.value.repo === "string" ? parsed.value.repo.trim() : "";
    const env = parsed.value.env;
    if (env !== "default" && env !== "test" && env !== "prod" && env !== "both") {
      return jsonResponse({ error: "env must be 'default', 'test', 'prod', or 'both'" }, 400);
    }
    const sha = typeof parsed.value.sha === "string" ? parsed.value.sha.trim() : undefined;
    const threadId =
      typeof parsed.value.threadId === "string" && parsed.value.threadId.trim()
        ? parsed.value.threadId.trim()
        : undefined;
    const res = yield* Effect.promise(() =>
      triggerShipQueueDeploy(queueRoot, {
        repo,
        env,
        sha,
        threadId,
        actor: `${session.method}:${session.subject}`,
        signApproval: (req) => broker.signDeployApproval(req),
      }),
    );
    if (res.ok && res.data) {
      broker.registerDeployTaskGrant({
        repo: res.data.repo,
        env: res.data.env,
        threadId,
        approvedVia: `${session.method}:${session.subject}`,
        reason: `deploy triggered in T3 Code (${res.data.env})`,
        anchorPid: res.data.holderPid,
        anchorStartTicks: res.data.holderStartTicks,
      });
    }
    return jsonResponse(
      res.ok ? { ok: true, data: res.data } : { ok: false, error: res.error ?? "Deploy failed" },
      res.status,
    );
  }

  if (method === "POST" && subPath === "/ship-queue/deploys/dismiss") {
    const parsed = yield* readJsonBody;
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
    const repo = typeof parsed.value.repo === "string" ? parsed.value.repo.trim() : "";
    const promptId =
      typeof parsed.value.promptId === "string" && parsed.value.promptId.trim()
        ? parsed.value.promptId.trim()
        : undefined;
    const res = dismissShipQueueDeploy(queueRoot, { repo, promptId });
    return jsonResponse(res, res.ok ? 200 : 400);
  }

  if (method === "POST" && subPath === "/ship-queue/deps/decide") {
    const parsed = yield* readJsonBody;
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
    const reportId = typeof parsed.value.reportId === "string" ? parsed.value.reportId.trim() : "";
    const decision = parsed.value.decision;
    if (!reportId || !DEP_REPORT_ID_RE.test(reportId)) {
      return jsonResponse({ error: "Invalid dependency report ID" }, 400);
    }
    if (decision !== "approve" && decision !== "reject") {
      return jsonResponse({ error: "decision must be 'approve' or 'reject'" }, 400);
    }
    if (!broker.listening) {
      return jsonResponse({ error: "guard grant broker is not listening" }, 503);
    }
    const cwd = process.cwd();
    const threadId = nextConsoleDepsThreadId();
    const reason =
      typeof parsed.value.reason === "string" && parsed.value.reason.trim()
        ? parsed.value.reason.trim()
        : `Dependency decision via T3 Fleet Console (${decision} ${reportId})`;

    // Native TS engine validates report existence, age (<=24h), active attempt, and idempotency
    // BEFORE invoking owner approval (`broker.preapprove`), so invalid/stale/duplicate requests
    // never mint a grant or trigger an owner modal.
    const res = yield* Effect.promise(() =>
      decideShipQueueDeps(
        {
          queueRoot,
          requestOwnerApproval: async (approvalInput) => {
            const grant = broker.preapprove({
              guard: "owner-check",
              command: [...approvalInput.command],
              cwd: approvalInput.cwd,
              reason: approvalInput.reason,
              threadId: approvalInput.threadId ?? threadId,
              ttlMs: 30_000,
              approvedVia: `${session.method}:${session.subject}`,
            });
            return grant.ok
              ? { ok: true, approvedBy: `${session.method}:${session.subject}` }
              : { ok: false, error: grant.error };
          },
        },
        {
          reportId,
          decision,
          cwd,
          reason,
          threadId,
          actor: `${session.method}:${session.subject}`,
        },
      ),
    );
    return jsonResponse(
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

  if (method === "POST" && subPath === "/ship-queue/deps/scan") {
    const parsed = yield* readJsonBody;
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, parsed.status);
    const rawRepo = typeof parsed.value.repo === "string" ? parsed.value.repo.trim() : "";
    const repo = normalizeDepRepoKey(rawRepo);
    if (!repo || !DEP_REPO_NAME_RE.test(repo)) {
      return jsonResponse({ error: "Invalid repository name" }, 400);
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
        return jsonResponse(
          {
            ok: false,
            exitCode: 2,
            data: null,
            error: "checkout path is not an active dependency hold checkout for this repository",
          },
          400,
        );
      }
    } else if (!resolveRegisteredRepoPrimary(queueRoot, repo)) {
      return jsonResponse(
        {
          ok: false,
          exitCode: 2,
          data: null,
          error: `repository '${repo}' has no registered primary checkout`,
        },
        400,
      );
    }
    // A Renovate lookup can take many minutes: answer once the scan has claimed the repo (or
    // said why it did not), and let the lookup go on; the client polls status for its report.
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
              resolve({ started: false, error: err instanceof Error ? err.message : String(err) }),
            );
        }),
    );
    // No claim at all (the store or the claim failed) is an error, never a skip.
    if (!claim.started && claim.error !== undefined && claim.reason === undefined) {
      return jsonResponse({ ok: false, exitCode: 2, data: null, error: claim.error }, 500);
    }
    return jsonResponse(
      {
        ok: true,
        exitCode: 0,
        data: claim.started
          ? { started: true, repo }
          : { started: false, skipped: true, reason: claim.reason, repo },
      },
      200,
    );
  }

  const cancelMatch = /^\/ship-queue\/jobs\/([0-9]{1,16})\/cancel$/.exec(subPath);
  if (method === "POST" && cancelMatch?.[1]) {
    const res = yield* Effect.promise((signal) => cancelShipQueueJob(cancelMatch[1]!, signal));
    return jsonResponse(res, res.ok ? 200 : 400);
  }

  return null;
});

/**
 * Registers the periodic ship-queue dependency scan and bounded CI host tool-drift
 * convergence loops with MarsCode's `Scheduler` when present.
 */
export const registerShipQueueDepsScheduler = Effect.fn(
  "DevtoolsShipQueueRoutes.registerScheduler",
)(function* (queueRootOverride?: string, broker?: GuardGrantBroker) {
  const schedulerOpt = yield* Effect.serviceOption(Scheduler.Scheduler);
  if (Option.isNone(schedulerOpt)) {
    yield* Effect.logWarning(
      "DevtoolsShipQueueRoutes: Scheduler service unavailable; ship-queue periodic scans disabled",
    );
    return;
  }
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsSvc.ServerSettingsService);
  const isEnabled = Option.isSome(settingsOpt)
    ? settingsOpt.value.getSettings.pipe(
        Effect.map((s) => s.plugins.shipQueue.enabled),
        Effect.orElseSucceed(() => false),
      )
    : Effect.succeed(true);
  const queueRoot = queueRootOverride ?? resolveQueueRoot(process.env);
  yield* schedulerOpt.value.register(
    "ship-queue-deps-scan",
    Effect.flatMap(isEnabled, (enabled) =>
      enabled
        ? Effect.promise(() => scanDueDepsRepos({ queueRoot })).pipe(Effect.asVoid)
        : Effect.void,
    ),
  );
  yield* schedulerOpt.value.register(
    "ship-queue-deps-prepare",
    Effect.flatMap(isEnabled, (enabled) =>
      enabled
        ? Effect.promise(() =>
            runDueDepAutoUpdates({
              queueRoot,
              ...(broker ? { onJobSubmitted: (j) => broker.bindSystemJob(j) } : {}),
            }),
          ).pipe(Effect.asVoid)
        : Effect.void,
    ),
  );
  const marscodeRootOpt = yield* Config.String("MARSCODE_ROOT").pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const marscodeRoot = Option.isSome(marscodeRootOpt)
    ? marscodeRootOpt.value.trim() || undefined
    : undefined;
  yield* schedulerOpt.value.register(
    "ship-queue-tool-drift-reconcile",
    Effect.flatMap(isEnabled, (enabled) =>
      enabled
        ? Effect.promise(() =>
            reconcileDueToolDrift({
              queueRoot,
              marscodeRoot,
              ...(broker ? { requestRootApproval: makeBrokerRootDriftApproval(broker) } : {}),
            }),
          ).pipe(Effect.asVoid)
        : Effect.void,
    ),
  );
});

// Native Ship Queue HTTP routes (status, cancel) and periodic Scheduler jobs backed directly by `@t3tools/ship-queue`.
import { resolveQueueRoot } from "@t3tools/ship-queue/cli";
import { runDueDepAutoUpdates } from "@t3tools/ship-queue/depsAutoUpdate";
import { scanDueDepsRepos } from "@t3tools/ship-queue/depsScan";
import { reconcileDueToolDrift } from "@t3tools/ship-queue/toolDriftReconcile";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettingsSvc from "../serverSettings.ts";
import { jsonResponse } from "./DevtoolsHttpContext.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { makeBrokerRootDriftApproval } from "./GuardSystemApproval.ts";
import { cancelShipQueueJob, getShipQueueStatus } from "./ShipQueueEventStream.ts";

export const handleShipQueueRoute = Effect.fn("DevtoolsShipQueueRoutes.handle")(function* (input: {
  readonly method: "GET" | "POST";
  readonly subPath: string;
}) {
  const { method, subPath } = input;

  if (method === "GET" && subPath === "/ship-queue/status") {
    const res = yield* Effect.promise(() => getShipQueueStatus());
    return jsonResponse(res, res.ok ? 200 : 503);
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

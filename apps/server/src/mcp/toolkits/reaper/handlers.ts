import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ReaperProposals from "../../../devtools/reaper/ReaperProposals.ts";
import { fencingLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { ReaperToolkit } from "./tools.ts";

const mapReaperError = <A, R>(
  effect: Effect.Effect<
    A,
    ReaperProposals.ReaperProposalStoreError | ReaperProposals.ReaperProposalRefusedError,
    R
  >,
) =>
  effect.pipe(
    Effect.catchTags({
      ReaperProposalStoreError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
        ),
      ReaperProposalRefusedError: (error) =>
        Effect.fail(
          new OrchestratorMcpFailure({ code: "invalid_request", message: error.message }),
        ),
    }),
  );

export const layer = McpToolAccess.toLayer(ReaperToolkit, {
  t3_reaper_rules_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const proposals = yield* ReaperProposals.ReaperProposals;
      return yield* proposals.listRules.pipe(
        Effect.catchTags({
          ReaperProposalStoreError: (error) =>
            Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
            ),
        }),
      );
    }),
  ),
  t3_reaper_rules_upsert: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      yield* check;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const proposals = yield* ReaperProposals.ReaperProposals;
      return yield* proposals
        .upsertRules({
          rules: input.rules,
          source: "agent-direct",
          ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
        })
        .pipe(mapReaperError);
    }),
  ),
  t3_reaper_rules_delete: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      yield* check;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const proposals = yield* ReaperProposals.ReaperProposals;
      return yield* proposals
        .deleteRules({
          paths: input.paths,
          source: "agent-direct",
          ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
        })
        .pipe(mapReaperError);
    }),
  ),
  t3_reaper_propose_rules: McpToolAccess.writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const caller = yield* readCaller();
      const proposals = yield* ReaperProposals.ReaperProposals;
      const directApply =
        caller.limits.runtimeMode === "full-access" &&
        caller.limits.interactionMode === "default" &&
        fencingLinkOrigin(caller) === undefined;
      if (directApply) {
        const upserted = yield* proposals
          .upsertRules({
            rules: input.rules,
            source: "agent-propose-auto",
            ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
          })
          .pipe(mapReaperError);
        return {
          queued: [],
          applied: upserted.applied,
          refused: upserted.refused,
        };
      }
      return yield* proposals
        .propose({
          rules: input.rules,
          ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
        })
        .pipe(
          Effect.catchTags({
            ReaperProposalStoreError: (error) =>
              Effect.fail(
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
              ),
          }),
        );
    }),
  ),
});

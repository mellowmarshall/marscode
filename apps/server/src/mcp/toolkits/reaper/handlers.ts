import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Effect from "effect/Effect";

import type { ReaperProposalStoreError } from "../../../devtools/reaper/ReaperProposalFileStore.ts";
import * as ReaperProposals from "../../../devtools/reaper/ReaperProposals.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import { assertFullAccessNamingLink, fencingLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, readCaller } from "../../threadAccess.ts";
import { ReaperToolkit } from "./tools.ts";

const mapReaperError = <A, R>(
  effect: Effect.Effect<
    A,
    ReaperProposalStoreError | ReaperProposals.ReaperProposalRefusedError | OrchestratorMcpFailure,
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

const captureCheck = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    McpInvocationContext.McpInvocationContext | ThreadManagementService.ThreadManagementService
  >,
) =>
  Effect.map(
    Effect.context<
      McpInvocationContext.McpInvocationContext | ThreadManagementService.ThreadManagementService
    >(),
    (services) => Effect.provide(Effect.asVoid(effect), services),
  );

export const layer = McpToolAccess.toLayer(ReaperToolkit, {
  t3_reaper_rules_list: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      const proposals = yield* ReaperProposals.ReaperProposals;
      return yield* mapReaperError(proposals.listRules);
    }),
  ),
  t3_reaper_rules_upsert: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const proposals = yield* ReaperProposals.ReaperProposals;
      const beforeCommit = yield* captureCheck(check);
      return yield* mapReaperError(
        proposals.upsertRules({
          rules: input.rules,
          source: "agent-direct",
          beforeCommit,
          ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
        }),
      );
    }),
  ),
  t3_reaper_rules_delete: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const proposals = yield* ReaperProposals.ReaperProposals;
      const beforeCommit = yield* captureCheck(check);
      return yield* mapReaperError(
        proposals.deleteRules({
          paths: input.paths,
          source: "agent-direct",
          beforeCommit,
          ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
        }),
      );
    }),
  ),
  t3_reaper_propose_rules: McpToolAccess.writes(
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const caller = yield* readCaller();
        const proposals = yield* ReaperProposals.ReaperProposals;
        const directApply =
          caller.limits.runtimeMode === "full-access" &&
          caller.limits.interactionMode === "default" &&
          fencingLinkOrigin(caller) === undefined;
        if (directApply) {
          const beforeCommit = yield* captureCheck(
            readCaller().pipe(
              Effect.tap(assertLiveCaller),
              Effect.tap((fresh) =>
                assertFullAccessNamingLink(
                  fresh,
                  "Applying Reaper rules directly needs a live full-access/default calling thread or a full-access client.",
                  "apply Reaper rules directly",
                ),
              ),
            ),
          );
          const upserted = yield* mapReaperError(
            proposals.upsertRules({
              rules: input.rules,
              source: "agent-propose-auto",
              beforeCommit,
              ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
            }),
          );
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
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
                ),
            }),
          );
      }),
    { linkedCallers: "allowed" },
  ),
});

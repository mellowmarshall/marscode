import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  ReaperDeleteRulesInput,
  ReaperDeleteRulesResult,
  ReaperListRulesInput,
  ReaperListRulesResult,
  ReaperProposeRulesInput,
  ReaperProposeRulesResult,
  ReaperUpsertRulesInput,
  ReaperUpsertRulesResult,
} from "@t3tools/contracts/reaperProposals";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ReaperProposals from "../../../devtools/reaper/ReaperProposals.ts";
import {
  REAPER_DELETE_TOOL,
  REAPER_LIST_TOOL,
  REAPER_PROPOSE_TOOL,
  REAPER_UPSERT_TOOL,
} from "../../../devtools/reaper/ReaperReviewPrompt.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    ReaperProposals.ReaperProposals,
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
};

export const ReaperToolkit = Toolkit.make(
  Tool.make(REAPER_LIST_TOOL, {
    ...shared,
    description:
      "List this environment's Reaper cleanup rules (with maxAgeDays, keepLatest, enabled), pending proposals, and protected roots.",
    parameters: ReaperListRulesInput,
    success: ReaperListRulesResult,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false),
  Tool.make(REAPER_UPSERT_TOOL, {
    ...shared,
    description:
      "Create or update Reaper cleanup rules directly (full-access/default only). Validates paths against non-overridable git and history guards and logs an audit entry.",
    parameters: ReaperUpsertRulesInput,
    success: ReaperUpsertRulesResult,
  }).annotate(Tool.Destructive, true),
  Tool.make(REAPER_DELETE_TOOL, {
    ...shared,
    description:
      "Delete Reaper cleanup rules by path (full-access/default only) and log an audit entry.",
    parameters: ReaperDeleteRulesInput,
    success: ReaperDeleteRulesResult,
  }).annotate(Tool.Destructive, true),
  Tool.make(REAPER_PROPOSE_TOOL, {
    ...shared,
    description:
      "Submit Reaper cleanup rules for regenerable caches or build outputs (never repo roots, history, DBs, or user data). Applies directly in full-access/default mode; otherwise queues proposals for UI approval.",
    parameters: ReaperProposeRulesInput,
    success: ReaperProposeRulesResult,
  }).annotate(Tool.Destructive, true),
);

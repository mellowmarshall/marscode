import * as Schema from "effect/Schema";

import { NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { OrchestratorMcpEnvironmentTarget } from "./orchestratorMcp.ts";

const PlainWords = TrimmedNonEmptyString.check(Schema.isMaxLength(400));
const RulePath = TrimmedNonEmptyString.check(Schema.isMaxLength(512));
const MaxAgeDays = Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 3650 }));
const KeepLatest = NonNegativeInt.check(Schema.isLessThanOrEqualTo(1000));

export const ReaperRuleProposalInput = Schema.Struct({
  path: RulePath.annotate({
    description: "Absolute directory whose old entries may be deleted, never a repo root.",
  }),
  maxAgeDays: MaxAgeDays.annotate({
    description: "Delete entries older than this many days (1-3650).",
  }),
  keepLatest: KeepLatest.annotate({
    description: "Newest entries always kept.",
  }),
  deletes: PlainWords.annotate({ description: "Plain words: what it deletes." }),
  safeBecause: PlainWords.annotate({
    description: "Plain words: why that is safe (owner, regeneration).",
  }),
});
export type ReaperRuleProposalInput = typeof ReaperRuleProposalInput.Type;

export const ReaperRuleProposal = Schema.Struct({
  ...ReaperRuleProposalInput.fields,
  id: TrimmedNonEmptyString,
  host: Schema.String,
  threadId: Schema.optionalKey(ThreadId),
  proposedAt: Schema.String,
});
export type ReaperRuleProposal = typeof ReaperRuleProposal.Type;

export const ReaperRuleItem = Schema.Struct({
  path: Schema.String,
  maxAgeDays: Schema.Finite,
  keepLatest: NonNegativeInt,
  enabled: Schema.Boolean,
});
export type ReaperRuleItem = typeof ReaperRuleItem.Type;

export const ReaperRulePrevious = Schema.Struct({
  maxAgeDays: Schema.Finite,
  keepLatest: NonNegativeInt,
  enabled: Schema.Boolean,
});
export type ReaperRulePrevious = typeof ReaperRulePrevious.Type;

export const ReaperRuleUpsertInput = Schema.Struct({
  path: RulePath,
  maxAgeDays: MaxAgeDays,
  keepLatest: KeepLatest,
  enabled: Schema.optionalKey(Schema.Boolean),
  deletes: Schema.optionalKey(PlainWords),
  safeBecause: Schema.optionalKey(PlainWords),
});
export type ReaperRuleUpsertInput = typeof ReaperRuleUpsertInput.Type;

export const ReaperRuleUpsertApplied = Schema.Struct({
  path: Schema.String,
  action: Schema.Literals(["created", "updated"]),
  maxAgeDays: Schema.Finite,
  keepLatest: NonNegativeInt,
  enabled: Schema.Boolean,
  previous: Schema.optionalKey(ReaperRulePrevious),
});
export type ReaperRuleUpsertApplied = typeof ReaperRuleUpsertApplied.Type;

export const ReaperProposeRulesInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  rules: Schema.Array(ReaperRuleProposalInput).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
export type ReaperProposeRulesInput = typeof ReaperProposeRulesInput.Type;

export const ReaperProposeRulesResult = Schema.Struct({
  queued: Schema.Array(Schema.Struct({ id: Schema.String, path: Schema.String })),
  applied: Schema.optionalKey(Schema.Array(ReaperRuleUpsertApplied)),
  refused: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
});
export type ReaperProposeRulesResult = typeof ReaperProposeRulesResult.Type;

export const ReaperListRulesInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
});
export type ReaperListRulesInput = typeof ReaperListRulesInput.Type;

export const ReaperListRulesResult = Schema.Struct({
  host: Schema.String,
  policyPath: Schema.String,
  rules: Schema.Array(ReaperRuleItem),
  proposals: Schema.Array(ReaperRuleProposal),
  protectedHistoryRoots: Schema.Array(Schema.String),
});
export type ReaperListRulesResult = typeof ReaperListRulesResult.Type;

export const ReaperUpsertRulesInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  rules: Schema.Array(ReaperRuleUpsertInput).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
export type ReaperUpsertRulesInput = typeof ReaperUpsertRulesInput.Type;

export const ReaperUpsertRulesResult = Schema.Struct({
  applied: Schema.Array(ReaperRuleUpsertApplied),
  refused: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
});
export type ReaperUpsertRulesResult = typeof ReaperUpsertRulesResult.Type;

export const ReaperDeleteRulesInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  paths: Schema.Array(RulePath).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
});
export type ReaperDeleteRulesInput = typeof ReaperDeleteRulesInput.Type;

export const ReaperDeleteRulesResult = Schema.Struct({
  deleted: Schema.Array(Schema.Struct({ path: Schema.String, previous: ReaperRulePrevious })),
  notFound: Schema.Array(Schema.String),
});
export type ReaperDeleteRulesResult = typeof ReaperDeleteRulesResult.Type;

export const ReaperProposalDecision = Schema.Struct({
  id: TrimmedNonEmptyString,
  decision: Schema.Literals(["accept", "reject"]),
});
export type ReaperProposalDecision = typeof ReaperProposalDecision.Type;

export const ReaperRulePreview = Schema.Struct({
  entries: NonNegativeInt,
  bytes: NonNegativeInt,
  oldestAgeDays: Schema.NullOr(Schema.Finite),
  newestAgeDays: Schema.NullOr(Schema.Finite),
  gitAncestor: Schema.Boolean,
  liveProcessCheck: Schema.Boolean,
});
export type ReaperRulePreview = typeof ReaperRulePreview.Type;

export const ReaperRuleProposalView = Schema.Struct({
  ...ReaperRuleProposal.fields,
  preview: Schema.NullOr(ReaperRulePreview),
});
export type ReaperRuleProposalView = typeof ReaperRuleProposalView.Type;

export const ReaperProposalList = Schema.Struct({
  proposals: Schema.Array(ReaperRuleProposalView),
});
export type ReaperProposalList = typeof ReaperProposalList.Type;

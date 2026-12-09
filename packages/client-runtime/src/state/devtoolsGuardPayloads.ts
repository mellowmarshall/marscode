import type { RuntimeRequestId } from "@t3tools/contracts";
import { mFallback, msg, type M } from "gt-i18n";

import type { ThreadPendingApproval, ThreadPendingApprovalOption } from "./threadRequests.ts";

interface GuardTaskSpecLike {
  readonly repo: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<string>;
  readonly env?: string | undefined;
  readonly summary: string;
  readonly ttlMs: number;
}

function formatTaskTtlMinutes(ttlMs: number): number {
  return Math.max(1, Math.round(ttlMs / 60_000));
}

export function buildGuardTaskApprovalPayload(
  req: {
    readonly createdAt: string;
    readonly expiresAt?: string | undefined;
    readonly proposedReason: string;
    readonly refusal: string;
    readonly task: GuardTaskSpecLike;
  },
  requestId: RuntimeRequestId,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
  resolve: M = mFallback,
): ThreadPendingApproval {
  const mins = formatTaskTtlMinutes(req.task.ttlMs);
  const repoLabel = sanitizeText(req.task.repo, 96);
  const envSuffix = req.task.env ? ` [${sanitizeText(req.task.env, 32)}]` : "";
  const caps = req.task.capabilities.map((c) => sanitizeText(c, 48)).filter(Boolean);
  const targets = req.task.targets.map((t) => sanitizeText(t, 80)).filter(Boolean);
  const lines: string[] = [
    `Repo: ${repoLabel}${envSuffix}`,
    `Capabilities: ${caps.join(", ")}`,
    targets.length > 0 ? `Targets: ${targets.join(", ")}` : "Targets: any target in repo",
    `Duration: ${mins}m (revocable anytime in Settings -> Security)`,
  ];
  const summaryText = sanitizeText(req.task.summary, 200);
  if (summaryText) lines.unshift(summaryText);
  const reason =
    sanitizeText(req.proposedReason || req.refusal, 280) ||
    resolve(msg`Approve scoped ${{ mins }}-minute task grant for ${{ repo: repoLabel }}.`);
  const options: ReadonlyArray<ThreadPendingApprovalOption> = [
    { decision: "decline", label: resolve(msg("Deny")), tone: "muted", inlinePrimary: true },
    {
      decision: "accept",
      label: resolve(msg`Approve task (${{ mins }}m)`),
      tone: "success",
      inlinePrimary: true,
    },
  ];
  return {
    requestId,
    requestKind: "command",
    createdAt: req.createdAt,
    ...(req.expiresAt ? { expiresAt: req.expiresAt } : {}),
    detail: lines.join("\n"),
    appName: resolve(msg`Task grant (${{ repo: repoLabel }})`),
    reason,
    options,
    responseCapability: "live",
    supportsFeedback: false,
  };
}

export function buildGuardOsvApprovalPayload(
  req: {
    readonly createdAt: string;
    readonly expiresAt?: string | undefined;
    readonly proposedReason: string;
    readonly refusal: string;
    readonly jobId?: string | undefined;
    readonly osvAdvisories: ReadonlyArray<string>;
  },
  requestId: RuntimeRequestId,
  guardName: string,
  cwd: string,
  cmdText: string,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
  resolve: M = mFallback,
): ThreadPendingApproval {
  const advisories = req.osvAdvisories.map((id) => sanitizeText(id, 64)).filter(Boolean);
  const lines: string[] = [
    `Advisories (${advisories.length}): ${advisories.join(", ")}`,
    "Waives only these OSV advisories for this PR (30m, revoked on merge); playbook and hygiene gates still run.",
  ];
  if (req.jobId) lines.push(`Ship job: ${sanitizeText(req.jobId, 64)}`);
  if (cmdText) lines.push("", cmdText);
  const reason =
    sanitizeText(req.proposedReason || req.refusal, 280) ||
    resolve(msg("Waive listed OSV advisories for this ship-queue job?"));
  const options: ReadonlyArray<ThreadPendingApprovalOption> = [
    { decision: "decline", label: resolve(msg("Deny")), tone: "muted", inlinePrimary: true },
    {
      decision: "accept",
      label: resolve(msg("Waive advisories")),
      tone: "warning",
      inlinePrimary: true,
    },
  ];
  return {
    requestId,
    requestKind: "command",
    createdAt: req.createdAt,
    ...(req.expiresAt ? { expiresAt: req.expiresAt } : {}),
    detail: lines.join("\n"),
    appName: cwd
      ? resolve(msg`OSV waiver (${{ guard: guardName }}) · ${{ cwd }}`)
      : resolve(msg`OSV waiver (${{ guard: guardName }})`),
    reason,
    options,
    responseCapability: "live",
    supportsFeedback: false,
  };
}

import type {
  ThreadPendingApproval,
  ThreadPendingApprovalOption,
} from "@t3tools/client-runtime/state/thread-requests";
import type { ProviderApprovalDecision, RuntimeRequestId } from "@t3tools/contracts";
import type { DeployApprovalEnv } from "@t3tools/guard-protocol/deploy-approval";
import type { GuardDeployRequestSpec } from "@t3tools/guard-protocol/deploy-request";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";

function shortSha(sha: string | undefined): string {
  return sha ? sha.slice(0, 7) : "none";
}

/**
 * Builds the native MarsCode approval card payload for an interactive post-merge deploy request.
 * Distinct tones and button decisions map each declared deploy target to a single-click action.
 */
export function buildGuardDeployApprovalPayload(
  req: PendingGuardRequest,
  requestId: RuntimeRequestId,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
): ThreadPendingApproval {
  const deploy = req.deploy!;
  const repoLabel = sanitizeText(deploy.repo, 96);
  const prSuffix = deploy.pr ? ` · PR #${deploy.pr}` : "";
  const appName = m(msg("Deploy approval · {repo}{prSuffix}"), {
    repo: repoLabel,
    prSuffix,
  });

  const lines: string[] = [
    `${repoLabel} @ ${shortSha(deploy.sha)} (${sanitizeText(deploy.baseRef, 80)})`,
  ];
  if (deploy.title) {
    lines.push(sanitizeText(deploy.title, 180));
  }
  if (deploy.postMergeSync?.ran) {
    const exitCode = deploy.postMergeSync.exitCode;
    lines.push(
      exitCode === 0
        ? m(msg("Post-merge sync succeeded (exit 0)."))
        : m(msg("Post-merge sync failed (exit {exitCode})."), { exitCode: exitCode ?? 1 }),
    );
  }
  if (deploy.targets.test || deploy.targets.prod || deploy.targets.postMergeTest) {
    lines.push(`Test: ${shortSha(deploy.testSha)} · Prod: ${shortSha(deploy.prodSha)}`);
  }

  const prodBlocked = !deploy.prodGuard.allowed;
  const reason = prodBlocked
    ? sanitizeText(deploy.prodGuard.reason, 260) ||
      m(msg("Deploy Test (or Both) before deploying Prod."))
    : sanitizeText(req.proposedReason || req.refusal, 260) ||
      m(msg("Choose which environment to deploy now, or skip."));

  const options: ThreadPendingApprovalOption[] = [
    {
      decision: "decline",
      label: m(msg("Skip")),
      tone: "muted",
      inlinePrimary: true,
    },
  ];

  const { targets } = deploy;
  if (targets.default) {
    options.push({
      decision: "accept",
      label: m(msg("Deploy")),
      tone: "success",
      inlinePrimary: true,
    });
  } else {
    const showTest = targets.test || (targets.postMergeTest && prodBlocked);
    if (showTest) {
      options.push({
        decision: "acceptForSession",
        label: targets.postMergeTest ? m(msg("Retry Test")) : m(msg("Deploy Test")),
        tone: "info",
        inlinePrimary: true,
      });
    }
    if (showTest && targets.prod) {
      options.push({
        decision: "accept",
        label: m(msg("Deploy Both (Test -> Prod)")),
        tone: "success",
        inlinePrimary: true,
      });
    }
    if (targets.prod) {
      const blockedWarning = prodBlocked
        ? sanitizeText(deploy.prodGuard.reason, 240) ||
          m(msg("Prod is blocked until Test succeeds for this commit."))
        : undefined;
      options.push({
        decision: "acceptAlways",
        label: m(msg("Deploy Prod")),
        tone: "warning",
        inlinePrimary: true,
        ...(prodBlocked ? { disabled: true, warning: blockedWarning } : {}),
      });
    }
  }

  return {
    requestId,
    requestKind: "command",
    createdAt: req.createdAt,
    ...(req.expiresAt ? { expiresAt: req.expiresAt } : {}),
    detail: lines.join("\n"),
    appName,
    reason,
    options,
    responseCapability: "live",
    supportsFeedback: false,
  };
}

export function mapDeployApprovalDecision(
  deploy: GuardDeployRequestSpec,
  decision: ProviderApprovalDecision,
):
  | { readonly decision: "deny"; readonly reason: string }
  | {
      readonly decision: "approve";
      readonly deployEnv: DeployApprovalEnv;
      readonly reason: string;
    } {
  if (decision === "decline" || decision === "cancel") {
    return { decision: "deny", reason: "Skipped by owner in T3 Code" };
  }
  const deployEnv: DeployApprovalEnv =
    decision === "acceptForSession"
      ? "test"
      : decision === "acceptAlways"
        ? "prod"
        : deploy.targets.default
          ? "default"
          : "both";
  return {
    decision: "approve",
    deployEnv,
    reason: `Approved deploy (${deployEnv}) via T3 thread approval`,
  };
}

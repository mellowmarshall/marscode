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
  const appName = m(msg("Post-merge deploy approval"));

  const lines: string[] = [
    `${repoLabel} @ ${shortSha(deploy.sha)} (${sanitizeText(deploy.baseRef, 80)})${prSuffix}`,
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
    ? m(msg("Prod unlocks once Test passes for {sha}."), { sha: shortSha(deploy.sha) })
    : sanitizeText(req.proposedReason || req.refusal, 260) ||
      m(msg("Choose which environment to deploy now, or skip."));

  const defaultCmd = sanitizeText(deploy.commands?.default, 220);
  const testCmd = sanitizeText(deploy.commands?.test, 220);
  const prodCmd = sanitizeText(deploy.commands?.prod, 220);

  const options: ThreadPendingApprovalOption[] = [
    {
      decision: "decline",
      label: m(msg("Skip")),
      tone: "muted",
      inlinePrimary: true,
      tooltip: m(msg("Skip deploy for this merge; the PR stays merged.")),
    },
  ];

  const { targets } = deploy;
  const singleDefault = targets.default;
  const singleTestOnly = !targets.default && targets.test && !targets.prod;
  const testAlreadyMatchesSha =
    Boolean(deploy.testSha) && deploy.testSha?.toLowerCase() === deploy.sha.toLowerCase();

  if (singleDefault) {
    options.push({
      decision: "accept",
      label: m(msg("Deploy")),
      tone: "success",
      inlinePrimary: true,
      tooltip: defaultCmd
        ? m(msg("Run: {cmd}"), { cmd: defaultCmd })
        : m(msg("Run the declared ship_deploy step.")),
    });
    options.push({
      decision: "acceptAlways",
      label: m(msg("Auto")),
      tone: "info",
      inlinePrimary: true,
      tooltip: defaultCmd
        ? m(
            msg(
              "Run {cmd} now and auto-deploy future merges (turn off anytime in Settings -> Security).",
            ),
            {
              cmd: defaultCmd,
            },
          )
        : m(
            msg(
              "Deploy now and auto-deploy future merges (turn off anytime in Settings -> Security).",
            ),
          ),
    });
  } else if (singleTestOnly) {
    options.push({
      decision: "accept",
      label: m(msg("Deploy Test")),
      tone: "info",
      inlinePrimary: true,
      tooltip: testCmd
        ? m(msg("Run: {cmd}"), { cmd: testCmd })
        : m(msg("Run the declared ship_deploy_test step.")),
    });
    options.push({
      decision: "acceptAlways",
      label: m(msg("Auto")),
      tone: "success",
      inlinePrimary: true,
      tooltip: testCmd
        ? m(
            msg(
              "Run {cmd} now and auto-deploy Test on future merges (turn off anytime in Settings -> Security).",
            ),
            {
              cmd: testCmd,
            },
          )
        : m(
            msg(
              "Deploy Test now and auto-deploy Test on future merges (turn off anytime in Settings -> Security).",
            ),
          ),
    });
  } else {
    const showTest =
      (targets.test && !(targets.prod && !prodBlocked && testAlreadyMatchesSha)) ||
      (targets.postMergeTest && prodBlocked);
    if (showTest) {
      options.push({
        decision: "acceptForSession",
        label: targets.postMergeTest ? m(msg("Retry Test")) : m(msg("Deploy Test")),
        tone: "info",
        inlinePrimary: true,
        tooltip: testCmd
          ? m(msg("Run: {cmd}"), { cmd: testCmd })
          : targets.postMergeTest
            ? m(msg("Re-run the declared ship_post_merge test step."))
            : m(msg("Run the declared ship_deploy_test step.")),
      });
    }
    if (showTest && targets.prod) {
      options.push({
        decision: "accept",
        label: m(msg("Deploy Both (Test -> Prod)")),
        tone: "success",
        inlinePrimary: true,
        tooltip:
          testCmd && prodCmd
            ? m(msg("1. {testCmd} -> 2. {prodCmd} (aborts Prod if Test fails)"), {
                testCmd,
                prodCmd,
              })
            : m(msg("Deploy Test first, then Prod if Test succeeds.")),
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
        ...(prodBlocked
          ? { disabled: true, warning: blockedWarning }
          : {
              tooltip: prodCmd
                ? m(msg("Run: {cmd}"), { cmd: prodCmd })
                : m(msg("Run the declared ship_deploy_prod step.")),
            }),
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
      readonly setAuto?: true | undefined;
      readonly reason: string;
    } {
  if (decision === "decline" || decision === "cancel") {
    return { decision: "deny", reason: "Skipped by owner in T3 Code" };
  }
  const singleDefault = deploy.targets.default;
  const singleTestOnly = !deploy.targets.default && deploy.targets.test && !deploy.targets.prod;
  if (singleDefault || singleTestOnly) {
    const deployEnv: DeployApprovalEnv = singleDefault ? "default" : "test";
    const setAuto = decision === "acceptAlways";
    return {
      decision: "approve",
      deployEnv,
      ...(setAuto ? { setAuto: true as const } : {}),
      reason: setAuto
        ? `Approved deploy (${deployEnv}) and enabled Auto via T3 thread approval`
        : `Approved deploy (${deployEnv}) via T3 thread approval`,
    };
  }
  const deployEnv: DeployApprovalEnv =
    decision === "acceptForSession" ? "test" : decision === "acceptAlways" ? "prod" : "both";
  return {
    decision: "approve",
    deployEnv,
    reason: `Approved deploy (${deployEnv}) via T3 thread approval`,
  };
}

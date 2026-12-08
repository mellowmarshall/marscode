import type { ThreadPendingApproval, ThreadPendingApprovalOption } from "./threadRequests.ts";
import type { ProviderApprovalDecision, RuntimeRequestId } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

export type DeployApprovalEnvWire = "default" | "test" | "prod" | "both";

export interface GuardDeployRequestSpecWire {
  readonly repo: string;
  readonly sha: string;
  readonly baseRef: string;
  readonly pr?: number | undefined;
  readonly title?: string | undefined;
  readonly targets: {
    readonly default: boolean;
    readonly test: boolean;
    readonly prod: boolean;
    readonly postMergeTest: boolean;
  };
  readonly commands?:
    | {
        readonly default?: string | undefined;
        readonly test?: string | undefined;
        readonly prod?: string | undefined;
      }
    | undefined;
  readonly testSha?: string | undefined;
  readonly prodSha?: string | undefined;
  readonly postMergeSync?:
    | {
        readonly ran: boolean;
        readonly exitCode?: number | undefined;
      }
    | undefined;
  readonly prodGuard: {
    readonly allowed: boolean;
    readonly reason?: string | undefined;
  };
}

export interface GuardDeployApprovalSource {
  readonly createdAt: string;
  readonly expiresAt?: string | undefined;
  readonly proposedReason: string;
  readonly refusal: string;
  readonly deploy?: GuardDeployRequestSpecWire | undefined;
}

function shortSha(sha: string | undefined): string {
  return sha ? sha.slice(0, 7) : "none";
}

export function buildGuardDeployApprovalPayload(
  req: GuardDeployApprovalSource,
  requestId: RuntimeRequestId,
  sanitizeText: (raw: string | null | undefined, maxLen?: number) => string,
  resolve: MFunctionType = mFallback,
): ThreadPendingApproval {
  const deploy = req.deploy!;
  const repoLabel = sanitizeText(deploy.repo, 96);
  const prSuffix = deploy.pr ? ` · PR #${deploy.pr}` : "";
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
        ? resolve(msg("Post-merge sync succeeded (exit 0)."))
        : resolve(msg("Post-merge sync failed (exit {exitCode})."), { exitCode: exitCode ?? 1 }),
    );
  }
  if (deploy.targets.test || deploy.targets.prod || deploy.targets.postMergeTest) {
    lines.push(`Test: ${shortSha(deploy.testSha)} · Prod: ${shortSha(deploy.prodSha)}`);
  }

  const prodBlocked = !deploy.prodGuard.allowed;
  const reason = prodBlocked
    ? resolve(msg("Prod unlocks once Test passes for {sha}."), { sha: shortSha(deploy.sha) })
    : sanitizeText(req.proposedReason || req.refusal, 260) ||
      resolve(msg("Choose which environment to deploy now, or skip."));

  const defaultCmd = sanitizeText(deploy.commands?.default, 220);
  const testCmd = sanitizeText(deploy.commands?.test, 220);
  const prodCmd = sanitizeText(deploy.commands?.prod, 220);

  const options: ThreadPendingApprovalOption[] = [
    {
      decision: "decline",
      label: resolve(msg("Skip")),
      tone: "muted",
      inlinePrimary: true,
      tooltip: resolve(msg("Skip deploy for this merge; the PR stays merged.")),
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
      label: resolve(msg("Deploy")),
      tone: "success",
      inlinePrimary: true,
      tooltip: defaultCmd
        ? resolve(msg("Run: {cmd}"), { cmd: defaultCmd })
        : resolve(msg("Run the declared ship_deploy step.")),
    });
    options.push({
      decision: "acceptAlways",
      label: resolve(msg("Auto")),
      tone: "info",
      inlinePrimary: true,
      tooltip: defaultCmd
        ? resolve(
            msg(
              "Run {cmd} now and auto-deploy future merges (turn off anytime in Settings -> Security).",
            ),
            { cmd: defaultCmd },
          )
        : resolve(
            msg(
              "Deploy now and auto-deploy future merges (turn off anytime in Settings -> Security).",
            ),
          ),
    });
  } else if (singleTestOnly) {
    options.push({
      decision: "accept",
      label: resolve(msg("Deploy Test")),
      tone: "info",
      inlinePrimary: true,
      tooltip: testCmd
        ? resolve(msg("Run: {cmd}"), { cmd: testCmd })
        : resolve(msg("Run the declared ship_deploy_test step.")),
    });
    options.push({
      decision: "acceptAlways",
      label: resolve(msg("Auto")),
      tone: "success",
      inlinePrimary: true,
      tooltip: testCmd
        ? resolve(
            msg(
              "Run {cmd} now and auto-deploy Test on future merges (turn off anytime in Settings -> Security).",
            ),
            { cmd: testCmd },
          )
        : resolve(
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
        label: targets.postMergeTest ? resolve(msg("Retry Test")) : resolve(msg("Deploy Test")),
        tone: "info",
        inlinePrimary: true,
        tooltip: testCmd
          ? resolve(msg("Run: {cmd}"), { cmd: testCmd })
          : targets.postMergeTest
            ? resolve(msg("Re-run the declared ship_post_merge test step."))
            : resolve(msg("Run the declared ship_deploy_test step.")),
      });
    }
    if (showTest && targets.prod) {
      options.push({
        decision: "accept",
        label: resolve(msg("Deploy Both (Test -> Prod)")),
        tone: "success",
        inlinePrimary: true,
        tooltip:
          testCmd && prodCmd
            ? resolve(msg("1. {testCmd} -> 2. {prodCmd} (aborts Prod if Test fails)"), {
                testCmd,
                prodCmd,
              })
            : resolve(msg("Deploy Test first, then Prod if Test succeeds.")),
      });
    }
    if (targets.prod) {
      const blockedWarning = prodBlocked
        ? sanitizeText(deploy.prodGuard.reason, 240) ||
          resolve(msg("Prod is blocked until Test succeeds for this commit."))
        : undefined;
      options.push({
        decision: "acceptAlways",
        label: resolve(msg("Deploy Prod")),
        tone: "warning",
        inlinePrimary: true,
        ...(prodBlocked
          ? { disabled: true, warning: blockedWarning }
          : {
              tooltip: prodCmd
                ? resolve(msg("Run: {cmd}"), { cmd: prodCmd })
                : resolve(msg("Run the declared ship_deploy_prod step.")),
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
    appName: resolve(msg("Post-merge deploy approval")),
    reason,
    options,
    responseCapability: "live",
    supportsFeedback: false,
  };
}

export type DeployApprovalResolveBody =
  | { readonly decision: "deny"; readonly reason: string }
  | {
      readonly decision: "approve";
      readonly deployEnv: DeployApprovalEnvWire;
      readonly setAuto?: true | undefined;
      readonly reason: string;
    };

export function mapDeployApprovalDecision(
  deploy: GuardDeployRequestSpecWire,
  decision: ProviderApprovalDecision,
): DeployApprovalResolveBody {
  if (decision === "decline" || decision === "cancel") {
    return { decision: "deny", reason: "Skipped by owner in T3 Code" };
  }
  const singleDefault = deploy.targets.default;
  const singleTestOnly = !deploy.targets.default && deploy.targets.test && !deploy.targets.prod;
  if (singleDefault || singleTestOnly) {
    const deployEnv: DeployApprovalEnvWire = singleDefault ? "default" : "test";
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
  const deployEnv: DeployApprovalEnvWire =
    decision === "acceptForSession" ? "test" : decision === "acceptAlways" ? "prod" : "both";
  return {
    decision: "approve",
    deployEnv,
    reason: `Approved deploy (${deployEnv}) via T3 thread approval`,
  };
}

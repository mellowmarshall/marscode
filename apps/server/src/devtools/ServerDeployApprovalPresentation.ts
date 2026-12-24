import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
} from "@t3tools/contracts/providerPolicy";
import type { DeployApprovalEnv } from "@t3tools/guard-protocol/deploy-approval";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import type * as DateTime from "effect/DateTime";

type GuardDeployRequestSpec = NonNullable<PendingGuardRequest["deploy"]>;

export interface DeployApprovalPresentationDeps {
  readonly requestId: RuntimeRequestId;
  readonly sanitizeApprovalText: (raw: string | null | undefined, maxLen?: number) => string;
  readonly parseUtcOptional: (iso: string | undefined) => DateTime.Utc | undefined;
}

export interface DeployApprovalSpec {
  readonly requestId: RuntimeRequestId;
  readonly requestKind: "command";
  readonly appName: string;
  readonly prompt: string;
  readonly reason?: string;
  readonly options: ReadonlyArray<ProviderApprovalOption>;
  readonly expiresAt?: DateTime.Utc;
}

export type MappedDeployDecision = {
  readonly decision: "approve";
  readonly deployEnv: DeployApprovalEnv;
  readonly setAuto?: true;
  readonly reason: string;
};

function shortSha(sha: string | undefined): string {
  return sha ? sha.slice(0, 7) : "none";
}

function isSocialsOnly(targets: GuardDeployRequestSpec["targets"]): boolean {
  return !targets.default && !targets.test && !targets.prod && targets.socials === true;
}

export function presentDeployRequest(
  req: PendingGuardRequest,
  deploy: GuardDeployRequestSpec,
  deps: DeployApprovalPresentationDeps,
): DeployApprovalSpec {
  const repoLabel = deps.sanitizeApprovalText(deploy.repo, 96);
  const prSuffix = deploy.pr ? ` · PR #${deploy.pr}` : "";
  const lines: string[] = [
    `${repoLabel} @ ${shortSha(deploy.sha)} (${deps.sanitizeApprovalText(deploy.baseRef, 80)})${prSuffix}`,
  ];
  if (deploy.title) lines.push(deps.sanitizeApprovalText(deploy.title, 180));
  if (deploy.postMergeSync?.ran) {
    const exitCode = deploy.postMergeSync.exitCode;
    lines.push(
      exitCode === 0
        ? "Post-merge sync succeeded (exit 0)."
        : `Post-merge sync failed (exit ${exitCode ?? 1}).`,
    );
  }
  if (deploy.targets.test || deploy.targets.prod || deploy.targets.postMergeTest) {
    lines.push(`Test: ${shortSha(deploy.testSha)} · Prod: ${shortSha(deploy.prodSha)}`);
  }

  const { targets } = deploy;
  const singleDefault = targets.default;
  const singleSocialsOnly = isSocialsOnly(targets);
  const singleTestOnly = !targets.default && targets.test && !targets.prod;
  const hasDefaultAndSocials = singleDefault && targets.socials === true;
  const testAlreadyMatchesSha =
    Boolean(deploy.testSha) && deploy.testSha?.toLowerCase() === deploy.sha.toLowerCase();

  const prodBlocked = !deploy.prodGuard.allowed;
  const reason = prodBlocked
    ? `Prod unlocks once Test passes for ${shortSha(deploy.sha)}.`
    : hasDefaultAndSocials
      ? deps.sanitizeApprovalText(req.proposedReason || req.refusal, 260) ||
        "Deploy runs without socials. Auto applies to deploy only."
      : singleSocialsOnly
        ? deps.sanitizeApprovalText(req.proposedReason || req.refusal, 260) ||
          "Run release socials now, or skip."
        : deps.sanitizeApprovalText(req.proposedReason || req.refusal, 260) ||
          "Choose which environment to deploy now, or skip.";

  const options: ProviderApprovalOption[] = [
    { decision: "decline", label: "Skip", tone: "muted", inlinePrimary: true },
  ];

  if (singleSocialsOnly) {
    options.push({ decision: "accept", label: "Socials", tone: "success", inlinePrimary: true });
  } else if (singleDefault) {
    options.push({ decision: "accept", label: "Deploy", tone: "success", inlinePrimary: true });
    if (hasDefaultAndSocials) {
      options.push({
        decision: "acceptForSession",
        label: "Deploy + Socials",
        tone: "info",
        inlinePrimary: true,
      });
    }
    options.push({ decision: "acceptAlways", label: "Auto", tone: "info", inlinePrimary: true });
  } else if (singleTestOnly) {
    options.push({
      decision: "accept",
      label: "Deploy Test",
      tone: "info",
      inlinePrimary: true,
    });
    options.push({ decision: "acceptAlways", label: "Auto", tone: "info", inlinePrimary: true });
  } else {
    const showTest =
      (targets.test && !(targets.prod && !prodBlocked && testAlreadyMatchesSha)) ||
      (targets.postMergeTest && prodBlocked);
    if (showTest) {
      options.push({
        decision: "acceptForSession",
        label: targets.postMergeTest ? "Retry Test" : "Deploy Test",
        tone: "info",
        inlinePrimary: true,
      });
    }
    if (showTest && targets.prod) {
      options.push({
        decision: "accept",
        label: "Deploy Both (Test -> Prod)",
        warning: "Deploys Test first, then Production if Test succeeds.",
        tone: "warning",
        inlinePrimary: true,
      });
    }
    if (targets.prod && !prodBlocked) {
      options.push({
        decision: "acceptAlways",
        label: "Deploy Prod",
        warning: "Deploys directly to Production.",
        tone: "warning",
        inlinePrimary: true,
      });
    }
  }

  const expiresAt = deps.parseUtcOptional(req.expiresAt);
  return {
    requestId: deps.requestId,
    requestKind: "command",
    appName: singleSocialsOnly
      ? `Post-merge socials · ${repoLabel}`
      : `Post-merge deploy · ${repoLabel}`,
    prompt: lines.join("\n"),
    reason:
      hasDefaultAndSocials && (req.proposedReason || req.refusal)
        ? `${reason} (Auto applies to deploy only.)`
        : reason,
    options,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

export function mapDeployGuardDecision(
  deploy: GuardDeployRequestSpec,
  decision: ProviderApprovalDecision,
): MappedDeployDecision {
  const { targets } = deploy;
  if (isSocialsOnly(targets)) {
    return {
      decision: "approve",
      deployEnv: "socials",
      reason: "Approved socials via T3 approval",
    };
  }
  const singleDefault = targets.default;
  const singleTestOnly = !targets.default && targets.test && !targets.prod;
  if (singleDefault || singleTestOnly) {
    if (singleDefault && targets.socials === true && decision === "acceptForSession") {
      return {
        decision: "approve",
        deployEnv: "default_and_socials",
        reason: "Approved deploy and socials via T3 approval",
      };
    }
    const deployEnv: DeployApprovalEnv = singleDefault ? "default" : "test";
    const setAuto = decision === "acceptAlways";
    return {
      decision: "approve",
      deployEnv,
      ...(setAuto ? { setAuto: true as const } : {}),
      reason: setAuto
        ? `Approved deploy (${deployEnv}) and enabled Auto via T3 approval`
        : `Approved deploy (${deployEnv}) via T3 approval`,
    };
  }
  const prodBlocked = !deploy.prodGuard.allowed;
  const deployEnv: DeployApprovalEnv =
    decision === "acceptForSession"
      ? "test"
      : decision === "acceptAlways" && !prodBlocked
        ? "prod"
        : "both";
  return {
    decision: "approve",
    deployEnv,
    reason: `Approved deploy (${deployEnv}) via T3 approval`,
  };
}

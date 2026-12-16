import {
  RuntimeRequestId,
  SERVER_APPROVAL_REQUEST_ID_PREFIX,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderRequestKind,
} from "@t3tools/contracts";
import type { DeployApprovalEnv } from "@t3tools/guard-protocol/deploy-approval";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import type { GuardRootProvisionSource } from "@t3tools/guard-protocol/root-provision-request";
import * as DateTime from "effect/DateTime";

type GuardDeployRequestSpec = NonNullable<PendingGuardRequest["deploy"]>;
type GuardRootProvisionRequestSpec = NonNullable<PendingGuardRequest["rootProvision"]>;

const ROOT_PROVISION_SOURCE_LABELS: Readonly<Record<GuardRootProvisionSource, string>> = {
  "tool-drift-scheduler": "Background CI host tool-drift check (ship-queue-tool-drift-reconcile)",
  "cli-drift-reconcile": "CI host tool-drift reconcile (ship-queue hosts drift --reconcile)",
  "cli-provision": "Manual CI host provisioning (ship-queue hosts provision)",
};

const SERVER_GUARD_REQUEST_PREFIX = `${SERVER_APPROVAL_REQUEST_ID_PREFIX}guard:`;

const UNSAFE_SHELL_RE = /[^A-Za-z0-9_./:@=+-]/;
const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

export interface NativeApprovalSpec {
  readonly requestId: RuntimeRequestId;
  readonly requestKind: ProviderRequestKind;
  readonly appName: string;
  readonly prompt: string;
  readonly reason?: string;
  readonly options: ReadonlyArray<ProviderApprovalOption>;
  readonly expiresAt?: DateTime.Utc;
}

export type MappedGuardDecision =
  | { readonly decision: "deny"; readonly reason: string }
  | {
      readonly decision: "approve";
      readonly scope?: "once" | "bundle" | "task";
      readonly deployEnv?: DeployApprovalEnv;
      readonly setAuto?: true;
      readonly reason: string;
    };

export function guardNativeRequestId(guardRequestId: string, attempt = 0): RuntimeRequestId {
  return RuntimeRequestId.make(
    attempt > 0
      ? `${SERVER_GUARD_REQUEST_PREFIX}${guardRequestId}:${attempt}`
      : `${SERVER_GUARD_REQUEST_PREFIX}${guardRequestId}`,
  );
}

export function parseGuardNativeRequestId(requestId: string): string | null {
  if (!requestId.startsWith(SERVER_GUARD_REQUEST_PREFIX)) return null;
  const rest = requestId.slice(SERVER_GUARD_REQUEST_PREFIX.length);
  const sep = rest.indexOf(":");
  return sep === -1 ? rest : rest.slice(0, sep);
}

function sanitizeApprovalText(raw: string | null | undefined, maxLen = 280): string {
  if (!raw) return "";
  const cleaned = raw.replace(CONTROL_AND_BIDI_RE, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function sanitizeApprovalMultiline(
  raw: string | null | undefined,
  maxLines = 16,
  maxLineLen = 200,
): string {
  if (!raw) return "";
  const rawLines = raw.split(/\r?\n/);
  const cleaned = rawLines.slice(0, maxLines).map((line) => {
    const safe = line.replace(CONTROL_AND_BIDI_RE, " ").trimEnd();
    const bounded = safe.length > maxLineLen ? `${safe.slice(0, maxLineLen - 1)}…` : safe;
    return `  ${bounded}`;
  });
  if (rawLines.length > maxLines) {
    cleaned.push(`  … (+${rawLines.length - maxLines} more lines)`);
  }
  return cleaned.join("\n");
}

function formatSafeArgv(argv: ReadonlyArray<string>): string {
  return argv
    .map((raw) => {
      const clean = raw.replace(CONTROL_AND_BIDI_RE, "?");
      if (clean === "") return "''";
      if (!UNSAFE_SHELL_RE.test(clean)) return clean;
      return `'${clean.replace(/'/g, "'\\''")}'`;
    })
    .join(" ");
}

function parseUtcOptional(iso: string | undefined): DateTime.Utc | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  return DateTime.makeUnsafe(ms);
}

function shortSha(sha: string | undefined): string {
  return sha ? sha.slice(0, 7) : "none";
}

function presentDeployRequest(
  req: PendingGuardRequest,
  deploy: GuardDeployRequestSpec,
  attempt: number,
): NativeApprovalSpec {
  const repoLabel = sanitizeApprovalText(deploy.repo, 96);
  const prSuffix = deploy.pr ? ` · PR #${deploy.pr}` : "";
  const lines: string[] = [
    `${repoLabel} @ ${shortSha(deploy.sha)} (${sanitizeApprovalText(deploy.baseRef, 80)})${prSuffix}`,
  ];
  if (deploy.title) lines.push(sanitizeApprovalText(deploy.title, 180));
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

  const prodBlocked = !deploy.prodGuard.allowed;
  const reason = prodBlocked
    ? `Prod unlocks once Test passes for ${shortSha(deploy.sha)}.`
    : sanitizeApprovalText(req.proposedReason || req.refusal, 260) ||
      "Choose which environment to deploy now, or skip.";

  const options: ProviderApprovalOption[] = [
    { decision: "decline", label: "Skip", tone: "muted", inlinePrimary: true },
  ];
  const { targets } = deploy;
  const singleDefault = targets.default;
  const singleTestOnly = !targets.default && targets.test && !targets.prod;
  const testAlreadyMatchesSha =
    Boolean(deploy.testSha) && deploy.testSha?.toLowerCase() === deploy.sha.toLowerCase();

  if (singleDefault) {
    options.push({ decision: "accept", label: "Deploy", tone: "success", inlinePrimary: true });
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

  const expiresAt = parseUtcOptional(req.expiresAt);
  return {
    requestId: guardNativeRequestId(req.requestId, attempt),
    requestKind: "command",
    appName: `Post-merge deploy · ${repoLabel}`,
    prompt: lines.join("\n"),
    reason,
    options,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

function presentRootProvisionRequest(
  req: PendingGuardRequest,
  spec: GuardRootProvisionRequestSpec,
  attempt: number,
): NativeApprovalSpec {
  const host = sanitizeApprovalText(spec.host, 128) || "CI host";
  const os = sanitizeApprovalText(spec.os, 32);
  const arch = sanitizeApprovalText(spec.arch, 32);
  const platform = [os, arch].filter(Boolean).join("/");
  const tools = spec.tools.map((tool) => sanitizeApprovalText(tool, 64)).filter(Boolean);
  const optionalTools = (spec.optionalTools ?? [])
    .map((tool) => sanitizeApprovalText(tool, 64))
    .filter(Boolean);
  const whyNow = sanitizeApprovalText(spec.whyNow, 600);
  const commands = spec.commands.map((cmd) => sanitizeApprovalText(cmd, 800)).filter(Boolean);
  const sourceLabel = ROOT_PROVISION_SOURCE_LABELS[spec.source];
  const commandNoun = commands.length === 1 ? "this root command" : "these root commands";
  const denyClause =
    spec.cooldownMinutes !== undefined
      ? `Denying or letting it time out skips it for ${spec.cooldownMinutes}m.`
      : "Denying cancels this request.";

  const lines: string[] = [
    `Source: ${sourceLabel}`,
    `Host: ${host}${platform ? ` (${platform})` : ""}${tools.length > 0 ? ` · Tools: ${tools.join(", ")}` : ""}`,
  ];
  if (optionalTools.length > 0) {
    lines.push(
      `Optional: ${optionalTools.join(", ")} (marked optional in ci-hosts.json; only needed by repos that declare it)`,
    );
  }
  if (whyNow) lines.push(`Why now: ${whyNow}`);
  if (commands.length === 1) {
    lines.push(`Command: ${commands[0]}`);
  } else if (commands.length > 1) {
    lines.push("Commands:", ...commands.map((cmd) => `  ${cmd}`));
  }
  lines.push(
    spec.automatedRoot
      ? `Effect: Approving runs ${commandNoun} automatically on ${host}. ${denyClause}`
      : `Effect: Approving marks this root grant approved for manual execution on ${host}. ${denyClause}`,
  );

  const reason = sanitizeApprovalText(req.proposedReason || req.refusal, 280);
  const expiresAt = parseUtcOptional(req.expiresAt);
  return {
    requestId: guardNativeRequestId(req.requestId, attempt),
    requestKind: "command",
    appName: `CI host root install · ${host}`,
    prompt: lines.join("\n"),
    ...(reason ? { reason } : {}),
    options: [
      { decision: "decline", label: "Deny", tone: "muted", inlinePrimary: true },
      {
        decision: "accept",
        label: spec.automatedRoot ? "Approve & install" : "Approve grant",
        tone: "success",
        inlinePrimary: true,
      },
    ],
    ...(expiresAt ? { expiresAt } : {}),
  };
}

export function presentGuardRequest(req: PendingGuardRequest, attempt = 0): NativeApprovalSpec {
  if (req.deploy) return presentDeployRequest(req, req.deploy, attempt);
  if (req.rootProvision) return presentRootProvisionRequest(req, req.rootProvision, attempt);

  const expiresAt = parseUtcOptional(req.expiresAt);
  if (req.task) {
    const mins = Math.max(1, Math.round(req.task.ttlMs / 60_000));
    const repoLabel = sanitizeApprovalText(req.task.repo, 96);
    const envSuffix = req.task.env ? ` [${sanitizeApprovalText(req.task.env, 32)}]` : "";
    const caps = req.task.capabilities.map((c) => sanitizeApprovalText(c, 48)).filter(Boolean);
    const targets = req.task.targets.map((t) => sanitizeApprovalText(t, 80)).filter(Boolean);
    const lines: string[] = [
      `Repo: ${repoLabel}${envSuffix}`,
      `Capabilities: ${caps.join(", ")}`,
      targets.length > 0 ? `Targets: ${targets.join(", ")}` : "Targets: any target in repo",
      `Duration: ${mins}m (revocable anytime in Settings -> Security)`,
    ];
    const summaryText = sanitizeApprovalText(req.task.summary, 200);
    if (summaryText) lines.unshift(summaryText);
    const reason =
      sanitizeApprovalText(req.proposedReason || req.refusal, 280) ||
      `Approve scoped ${mins}-minute task grant for ${repoLabel}.`;
    return {
      requestId: guardNativeRequestId(req.requestId, attempt),
      requestKind: "command",
      appName: `Task grant (${repoLabel})`,
      prompt: lines.join("\n"),
      reason,
      options: [
        { decision: "decline", label: "Deny", tone: "muted", inlinePrimary: true },
        {
          decision: "accept",
          label: `Approve task (${mins}m)`,
          tone: "success",
          inlinePrimary: true,
        },
      ],
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  const cmdText = formatSafeArgv(req.command);
  const guardName = sanitizeApprovalText(req.guard, 80) || "host-guard";
  const cwd = sanitizeApprovalText(req.cwd, 120);

  if (req.osvAdvisories && req.osvAdvisories.length > 0) {
    const advisories = req.osvAdvisories.map((id) => sanitizeApprovalText(id, 64)).filter(Boolean);
    const lines: string[] = [
      `Advisories (${advisories.length}): ${advisories.join(", ")}`,
      "Waives only these OSV advisories for this PR (30m, revoked on merge); playbook and hygiene gates still run.",
    ];
    if (req.jobId) lines.push(`Ship job: ${sanitizeApprovalText(req.jobId, 64)}`);
    if (cmdText) lines.push("", cmdText);
    const reason =
      sanitizeApprovalText(req.proposedReason || req.refusal, 280) ||
      "Waive listed OSV advisories for this ship-queue job?";
    return {
      requestId: guardNativeRequestId(req.requestId, attempt),
      requestKind: "command",
      appName: cwd ? `OSV waiver (${guardName}) · ${cwd}` : `OSV waiver (${guardName})`,
      prompt: lines.join("\n"),
      reason,
      options: [
        { decision: "decline", label: "Deny", tone: "muted", inlinePrimary: true },
        {
          decision: "accept",
          label: "Waive advisories (30m)",
          tone: "warning",
          inlinePrimary: true,
        },
      ],
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  const prefix =
    req.session === "system-override" && !req.threadId
      ? "Detached agent"
      : req.session === "ship-queue-system" &&
          (req.threadId === "" || req.threadId === "ship-queue-system")
        ? "System guard"
        : "Host guard";
  const appName = cwd ? `${prefix} (${guardName}) · ${cwd}` : `${prefix} (${guardName})`;
  let prompt = cmdText;
  if (req.plan && req.plan.length > 0) {
    prompt = [
      `One approval covers these ${req.plan.length} commands, each usable once for 30 minutes:`,
      "",
      ...req.plan.map((entry) => formatSafeArgv(entry.command)),
    ].join("\n");
  } else if (req.bundle) {
    const lines: string[] = [];
    const gateNames = req.bundle.gates
      .map((g) => sanitizeApprovalText(g.gateId, 48))
      .filter(Boolean);
    if (gateNames.length > 0) lines.push(`Gates: ${gateNames.join(", ")}`);
    if (req.bundle.protectedPaths.length > 0) {
      const safePaths = req.bundle.protectedPaths
        .map((p) => sanitizeApprovalText(p, 180))
        .filter(Boolean);
      if (safePaths.length > 0) lines.push(`Protected files: ${safePaths.join(", ")}`);
    }
    if (req.bundle.protectedDiffSha256) {
      lines.push(
        `Diff SHA-256: ${sanitizeApprovalText(req.bundle.protectedDiffSha256, 32).slice(0, 16)}`,
      );
    }
    if (req.wholeCommitGates && req.wholeCommitGates.length > 0) {
      const safeWholeCommit = req.wholeCommitGates
        .map((g) => sanitizeApprovalText(g, 64))
        .filter(Boolean);
      if (safeWholeCommit.length > 0) {
        lines.push(
          `Whole-commit gate (${safeWholeCommit.join(", ")}): applies to this commit only`,
        );
      }
    }
    if (req.bundle.diffPreview) {
      const safePreview = sanitizeApprovalMultiline(req.bundle.diffPreview);
      if (safePreview) lines.push("", "Diff preview:", safePreview);
    }
    lines.push("", cmdText);
    prompt = lines.join("\n");
  }

  const proposedReason = sanitizeApprovalText(req.proposedReason, 280);
  const refusalText = sanitizeApprovalText(req.refusal, 400);
  if (!req.plan && !req.bundle && refusalText && proposedReason) {
    const refusalNorm = refusalText.toLowerCase();
    const proposedNorm = proposedReason.toLowerCase();
    if (refusalNorm !== proposedNorm && !proposedNorm.includes(refusalNorm)) {
      prompt = cmdText ? `Blocked: ${refusalText}\n\n${cmdText}` : `Blocked: ${refusalText}`;
    }
  }
  const reason = proposedReason || sanitizeApprovalText(req.refusal, 280);
  const approveLabel = req.plan
    ? "Approve all listed"
    : req.bundleEligible
      ? "Approve for this PR"
      : "Approve once";
  const options: ProviderApprovalOption[] = [
    { decision: "decline", label: "Deny", tone: "muted", inlinePrimary: true },
    { decision: "accept", label: approveLabel, tone: "success", inlinePrimary: true },
    ...(req.taskUpgradeEligible
      ? [
          {
            decision: "acceptForSession" as const,
            label: "Approve for worktree (30m)",
            tone: "info" as const,
            inlinePrimary: true,
          },
        ]
      : []),
  ];

  return {
    requestId: guardNativeRequestId(req.requestId, attempt),
    requestKind: "command",
    appName,
    prompt,
    ...(reason ? { reason } : {}),
    options,
    ...(expiresAt ? { expiresAt } : {}),
  };
}

export function mapNativeGuardDecision(
  req: PendingGuardRequest,
  decision: ProviderApprovalDecision,
): MappedGuardDecision {
  if (decision === "decline" || decision === "cancel") {
    return {
      decision: "deny",
      reason: req.deploy ? "Skipped by owner in T3 Code" : "Denied by owner in T3 Code",
    };
  }
  if (req.deploy) {
    const { targets } = req.deploy;
    const singleDefault = targets.default;
    const singleTestOnly = !targets.default && targets.test && !targets.prod;
    if (singleDefault || singleTestOnly) {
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
    const prodBlocked = !req.deploy.prodGuard.allowed;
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

  const scope: "once" | "bundle" | "task" =
    req.task || (decision === "acceptForSession" && req.taskUpgradeEligible === true)
      ? "task"
      : req.bundleEligible
        ? "bundle"
        : "once";
  return {
    decision: "approve",
    scope,
    reason: req.proposedReason || "Approved via T3 approval",
  };
}

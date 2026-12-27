import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { SERVER_APPROVAL_REQUEST_ID_PREFIX } from "@t3tools/contracts/orchestrationV2";
import type {
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderRequestKind,
} from "@t3tools/contracts/providerPolicy";
import type { DeployApprovalEnv } from "@t3tools/guard-protocol/deploy-approval";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import * as DateTime from "effect/DateTime";

import {
  mapDeployGuardDecision,
  presentDeployRequest,
} from "./ServerDeployApprovalPresentation.ts";

const SERVER_GUARD_REQUEST_PREFIX = `${SERVER_APPROVAL_REQUEST_ID_PREFIX}guard:`;
const SERVER_REMOTE_GUARD_REQUEST_PREFIX = `${SERVER_APPROVAL_REQUEST_ID_PREFIX}remote-guard:`;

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

export function remoteGuardNativeRequestId(guardRequestId: string, attempt = 0): RuntimeRequestId {
  return RuntimeRequestId.make(
    attempt > 0
      ? `${SERVER_REMOTE_GUARD_REQUEST_PREFIX}${guardRequestId}:${attempt}`
      : `${SERVER_REMOTE_GUARD_REQUEST_PREFIX}${guardRequestId}`,
  );
}

export function parseRemoteGuardNativeRequestId(requestId: string): string | null {
  if (!requestId.startsWith(SERVER_REMOTE_GUARD_REQUEST_PREFIX)) return null;
  const rest = requestId.slice(SERVER_REMOTE_GUARD_REQUEST_PREFIX.length);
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

export function presentGuardRequest(req: PendingGuardRequest, attempt = 0): NativeApprovalSpec {
  if (req.deploy) {
    return presentDeployRequest(req, req.deploy, {
      requestId: guardNativeRequestId(req.requestId, attempt),
      sanitizeApprovalText,
      parseUtcOptional,
    });
  }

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
    return mapDeployGuardDecision(req.deploy, decision);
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

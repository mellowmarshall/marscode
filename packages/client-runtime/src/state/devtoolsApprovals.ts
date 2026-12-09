import type { ThreadPendingApproval, ThreadPendingApprovalOption } from "./threadRequests.ts";
import { RuntimeRequestId, type ProviderApprovalDecision } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback, msg, type M } from "gt-i18n";
import {
  buildGuardDeployApprovalPayload,
  mapDeployApprovalDecision,
  type DeployApprovalResolveBody,
  type GuardDeployRequestSpecWire,
} from "./devtoolsDeployApprovals.ts";
import {
  buildGuardOsvApprovalPayload,
  buildGuardTaskApprovalPayload,
} from "./devtoolsGuardPayloads.ts";
import {
  buildDepHoldApprovalEntry,
  DEVTOOLS_DEP_REQUEST_PREFIX,
  expandDepHolds,
  isDepHoldActionable,
  isShipQueueJobEligibleForDepHold,
  resolveDepHoldExpiresAt,
  shipJobMatchesDepHold,
  type DepHoldApprovalEntry,
  type ShipQueueDepRepoSummaryWire,
  type ShipQueueJobWire,
} from "./devtoolsDepHolds.ts";

const DEVTOOLS_GUARD_REQUEST_PREFIX = "devtools:guard:";
export const SYSTEM_APPROVAL_SESSION = "ship-queue-system";
export const SYSTEM_OVERRIDE_SESSION = "system-override";

const UNSAFE_SHELL_RE = /[^A-Za-z0-9_./:@=+-]/;
const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

export interface GuardBundleSpecWire {
  readonly repo: string;
  readonly branch: string;
  readonly prOrIssue: string;
  readonly gates: ReadonlyArray<{ readonly gateId: string; readonly reason: string }>;
  readonly protectedPaths: ReadonlyArray<string>;
  readonly protectedDiffSha256: string;
  readonly bodySha256: string;
  readonly commitSha: string;
  readonly diffPreview?: string | undefined;
  readonly summary: string;
}

export interface GuardTaskSpecWire {
  readonly repo: string;
  readonly capabilities: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<string>;
  readonly env?: string | undefined;
  readonly summary: string;
  readonly ttlMs: number;
}

export interface PendingGuardRequestWire {
  readonly requestId: string;
  readonly guard: string;
  readonly command: ReadonlyArray<string>;
  readonly argvSha256: string;
  readonly cwd: string;
  readonly refusal: string;
  readonly proposedReason: string;
  readonly threadId: string;
  readonly session: string;
  readonly pid: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly bundle?: GuardBundleSpecWire | undefined;
  readonly bundleEligible?: boolean | undefined;
  readonly wholeCommitGates?: ReadonlyArray<string> | undefined;
  readonly plan?:
    | ReadonlyArray<{
        readonly guard: string;
        readonly command: ReadonlyArray<string>;
        readonly argvSha256: string;
      }>
    | undefined;
  readonly task?: GuardTaskSpecWire | undefined;
  readonly osvAdvisories?: ReadonlyArray<string> | undefined;
  readonly jobId?: string | undefined;
  readonly deploy?: GuardDeployRequestSpecWire | undefined;
  readonly taskUpgradeEligible?: boolean | undefined;
}

export interface ApprovalPendingSnapshotWire<
  TGuard extends PendingGuardRequestWire = PendingGuardRequestWire,
  THold extends ShipQueueDepRepoSummaryWire = ShipQueueDepRepoSummaryWire,
  TJob extends ShipQueueJobWire = ShipQueueJobWire,
> {
  readonly listening: boolean;
  readonly pending: ReadonlyArray<TGuard>;
  readonly deps: {
    readonly queueRoot: string;
    readonly repos: ReadonlyArray<THold>;
  };
  readonly shipJobs: ReadonlyArray<TJob>;
}

export type ThreadDevtoolsApprovalEntry<
  TGuard extends PendingGuardRequestWire = PendingGuardRequestWire,
  THold extends ShipQueueDepRepoSummaryWire = ShipQueueDepRepoSummaryWire,
> =
  | {
      readonly kind: "guard";
      readonly requestId: RuntimeRequestId;
      readonly approval: ThreadPendingApproval;
      readonly guard: TGuard;
      readonly scanning: false;
      readonly deciding: false;
      readonly busy: false;
    }
  | DepHoldApprovalEntry<THold>;

export const EMPTY_DEVTOOLS_APPROVALS: ReadonlyArray<ThreadDevtoolsApprovalEntry> = [];

export function isDevtoolsApprovalRequestId(requestId: string): boolean {
  return (
    requestId.startsWith(DEVTOOLS_GUARD_REQUEST_PREFIX) ||
    requestId.startsWith(DEVTOOLS_DEP_REQUEST_PREFIX)
  );
}

/** True for server-initiated system approvals (`ship-queue-system`) and detached same-UID agent overrides (`system-override`). */
export function isSystemApprovalGuardRequest(
  req: Pick<PendingGuardRequestWire, "threadId" | "session">,
): boolean {
  if (
    !req.threadId &&
    (req.session === SYSTEM_APPROVAL_SESSION || req.session === SYSTEM_OVERRIDE_SESSION)
  ) {
    return true;
  }
  if (req.threadId === SYSTEM_APPROVAL_SESSION) return true;
  return false;
}

export function formatSafeCommandArgv(argv: ReadonlyArray<string>): string {
  return argv
    .map((raw) => {
      const clean = raw.replace(CONTROL_AND_BIDI_RE, "?");
      if (clean === "") return "''";
      if (!UNSAFE_SHELL_RE.test(clean)) return clean;
      return `'${clean.replace(/'/g, "'\\''")}'`;
    })
    .join(" ");
}

export function sanitizeApprovalDisplayText(raw: string | null | undefined, maxLen = 280): string {
  if (!raw) return "";
  const cleaned = raw.replace(CONTROL_AND_BIDI_RE, " ").replace(/\s+/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function buildGuardApprovalPayload(
  req: PendingGuardRequestWire,
  requestId: RuntimeRequestId = RuntimeRequestId.make(
    `${DEVTOOLS_GUARD_REQUEST_PREFIX}${req.requestId}`,
  ),
  resolve: M = mFallback,
): ThreadPendingApproval {
  if (req.deploy) {
    return buildGuardDeployApprovalPayload(req, requestId, sanitizeApprovalDisplayText, resolve);
  }
  if (req.task) {
    return buildGuardTaskApprovalPayload(
      { ...req, task: req.task },
      requestId,
      sanitizeApprovalDisplayText,
      resolve,
    );
  }

  const cmdText = formatSafeCommandArgv(req.command);
  const guardName = sanitizeApprovalDisplayText(req.guard, 80) || "host-guard";
  const cwd = sanitizeApprovalDisplayText(req.cwd, 120);

  if (req.osvAdvisories && req.osvAdvisories.length > 0) {
    return buildGuardOsvApprovalPayload(
      { ...req, osvAdvisories: req.osvAdvisories },
      requestId,
      guardName,
      cwd,
      cmdText,
      sanitizeApprovalDisplayText,
      resolve,
    );
  }

  const appName = cwd
    ? resolve(msg`Host guard (${{ guard: guardName }}) · ${{ cwd }}`)
    : resolve(msg`Host guard (${{ guard: guardName }})`);
  let detail = cmdText;
  if (req.plan && req.plan.length > 0) {
    const header = resolve(
      msg`One approval covers these ${{ count: req.plan.length }} commands, each usable once for 30 minutes:`,
    );
    detail = [header, "", ...req.plan.map((e) => formatSafeCommandArgv(e.command))].join("\n");
  } else if (req.bundle) {
    const lines: string[] = [];
    const gateNames = req.bundle.gates
      .map((g) => sanitizeApprovalDisplayText(g.gateId, 48))
      .filter(Boolean);
    if (gateNames.length > 0) lines.push(`Gates: ${gateNames.join(", ")}`);
    if (req.bundle.protectedPaths.length > 0) {
      lines.push(`Protected files: ${req.bundle.protectedPaths.join(", ")}`);
    }
    if (req.bundle.protectedDiffSha256) {
      lines.push(`Diff SHA-256: ${req.bundle.protectedDiffSha256.slice(0, 16)}`);
    }
    if (req.wholeCommitGates && req.wholeCommitGates.length > 0) {
      lines.push(
        `Whole-commit gate (${req.wholeCommitGates.join(", ")}): applies to this commit only`,
      );
    }
    if (req.bundle.diffPreview) lines.push("", req.bundle.diffPreview);
    lines.push("", cmdText);
    detail = lines.join("\n");
  }

  const reason = sanitizeApprovalDisplayText(req.proposedReason || req.refusal, 280);
  const approveLabel = req.plan
    ? resolve(msg("Approve all listed"))
    : req.bundleEligible
      ? resolve(msg("Approve for this PR"))
      : resolve(msg("Approve once"));
  const options: ReadonlyArray<ThreadPendingApprovalOption> = [
    { decision: "decline", label: resolve(msg("Deny")), tone: "muted", inlinePrimary: true },
    { decision: "accept", label: approveLabel, inlinePrimary: true },
    ...(req.taskUpgradeEligible
      ? [
          {
            decision: "acceptForSession" as const,
            label: resolve(msg("Approve for worktree (30m)")),
            tone: "success" as const,
            inlinePrimary: true,
          },
        ]
      : []),
  ];
  return {
    requestId,
    requestKind: "command",
    createdAt: req.createdAt,
    ...(req.expiresAt ? { expiresAt: req.expiresAt } : {}),
    detail,
    appName,
    ...(reason ? { reason } : {}),
    options,
    responseCapability: "live",
    supportsFeedback: false,
  };
}

export type GuardApprovalResolveBody =
  | DeployApprovalResolveBody
  | {
      readonly decision: "approve" | "deny";
      readonly scope?: "once" | "bundle" | "task" | undefined;
      readonly reason?: string | undefined;
    };

export function mapGuardApprovalResolveBody(
  req: PendingGuardRequestWire,
  decision: ProviderApprovalDecision,
  // oxlint-disable-next-line t3code/no-untranslated-copy -- protocol audit reason sent to guard broker
  fallbackApproveReason = "Approved via T3 thread approval",
): GuardApprovalResolveBody {
  if (req.deploy) {
    return mapDeployApprovalDecision(req.deploy, decision);
  }
  const apiDecision =
    decision === "accept" || decision === "acceptForSession" || decision === "acceptAlways"
      ? "approve"
      : "deny";
  if (apiDecision === "deny") {
    return { decision: "deny", reason: "Denied by owner in T3 Code" };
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
    reason: req.proposedReason || fallbackApproveReason,
  };
}

export type ApprovalRespondRequestBody =
  | ({
      readonly kind: "guard";
      readonly requestId: string;
    } & GuardApprovalResolveBody)
  | {
      readonly kind: "dep";
      readonly action: "scan";
      readonly repo: string;
      readonly checkout?: string | undefined;
    }
  | {
      readonly kind: "dep";
      readonly action: "approve" | "reject";
      readonly repo: string;
      readonly reportId: string;
    };

export function buildApprovalRespondBody(
  entry: ThreadDevtoolsApprovalEntry,
  decision: ProviderApprovalDecision,
  // oxlint-disable-next-line t3code/no-untranslated-copy -- protocol audit reason sent to guard broker
  fallbackApproveReason = "Approved via T3 thread approval",
  resolve: M = mFallback,
):
  | { readonly ok: true; readonly body: ApprovalRespondRequestBody }
  | { readonly ok: false; readonly error: string } {
  if (entry.kind === "guard") {
    return {
      ok: true,
      body: {
        kind: "guard",
        requestId: entry.guard.requestId,
        ...mapGuardApprovalResolveBody(entry.guard, decision, fallbackApproveReason),
      },
    };
  }
  const { hold, canApprove, canReject } = entry;
  const shouldScan = decision === "cancel" || (decision === "accept" && !canApprove);
  if (shouldScan) {
    return {
      ok: true,
      body: {
        kind: "dep",
        action: "scan",
        repo: hold.repo,
        ...(hold.reportScope === "checkout" && hold.checkoutPath
          ? { checkout: hold.checkoutPath }
          : {}),
      },
    };
  }
  const verb =
    decision === "accept" && canApprove
      ? "approve"
      : decision === "decline" && canReject
        ? "reject"
        : null;
  if (!verb || !hold.reportId) {
    return {
      ok: false,
      error: resolve(msg("This dependency hold cannot take that action right now. Try Rescan.")),
    };
  }
  return {
    ok: true,
    body: {
      kind: "dep",
      action: verb,
      repo: hold.repo,
      reportId: hold.reportId,
    },
  };
}

export function deriveThreadDevtoolsApprovals<
  TGuard extends PendingGuardRequestWire = PendingGuardRequestWire,
  THold extends ShipQueueDepRepoSummaryWire = ShipQueueDepRepoSummaryWire,
>(input: {
  readonly threadId: string;
  readonly pendingGuards: ReadonlyArray<TGuard>;
  readonly shipJobs: ReadonlyArray<ShipQueueJobWire>;
  readonly depsRepos: ReadonlyArray<THold>;
  readonly scanningRepos?: Readonly<Record<string, string | null>> | undefined;
  readonly decidingRepos?: Readonly<Record<string, string | null>> | undefined;
  readonly includeSystemGuards?: boolean | undefined;
  readonly nowMs?: number | undefined;
}): ReadonlyArray<ThreadDevtoolsApprovalEntry<TGuard, THold>> {
  const { threadId } = input;
  if (!threadId && !input.includeSystemGuards) return [];
  const nowMs = input.nowMs ?? DateTime.toEpochMillis(DateTime.nowUnsafe());
  const results: Array<ThreadDevtoolsApprovalEntry<TGuard, THold>> = [];

  for (const req of input.pendingGuards) {
    const matchesThread = Boolean(threadId) && req.threadId === threadId;
    const matchesSystem = input.includeSystemGuards === true && isSystemApprovalGuardRequest(req);
    if (!matchesThread && !matchesSystem) continue;
    const expMs = Date.parse(req.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;
    const requestId = RuntimeRequestId.make(`${DEVTOOLS_GUARD_REQUEST_PREFIX}${req.requestId}`);
    results.push({
      kind: "guard",
      requestId,
      guard: req,
      scanning: false,
      deciding: false,
      busy: false,
      approval: buildGuardApprovalPayload(req, requestId),
    });
  }

  if (threadId && input.depsRepos.length > 0 && input.shipJobs.length > 0) {
    const matchedLiveJobs = input.shipJobs.filter(
      (job) => job.thread_id === threadId && isShipQueueJobEligibleForDepHold(job),
    );
    if (matchedLiveJobs.length > 0) {
      const seenKeys = new Set<string>();
      const scanningRepos = input.scanningRepos ?? {};
      const decidingRepos = input.decidingRepos ?? {};
      for (const hold of expandDepHolds(input.depsRepos)) {
        const key = `${hold.repo}:${hold.checkoutPath ?? ""}`;
        if (!isDepHoldActionable(hold) || seenKeys.has(key)) continue;
        const matchingHoldJobs = matchedLiveJobs.filter((job) => shipJobMatchesDepHold(job, hold));
        if (matchingHoldJobs.length === 0) continue;
        const expiresAt = resolveDepHoldExpiresAt(matchingHoldJobs);
        if (expiresAt) {
          const expMs = Date.parse(expiresAt);
          if (Number.isFinite(expMs) && expMs <= nowMs) continue;
        }
        seenKeys.add(key);
        results.push(
          buildDepHoldApprovalEntry(
            hold,
            scanningRepos,
            decidingRepos,
            nowMs,
            sanitizeApprovalDisplayText,
            undefined,
            expiresAt,
          ),
        );
      }
    }
  }

  return results;
}

export function selectPendingSystemGuardRequests<TGuard extends PendingGuardRequestWire>(
  pendingGuards: ReadonlyArray<TGuard>,
  nowMs = DateTime.toEpochMillis(DateTime.nowUnsafe()),
): ReadonlyArray<TGuard> {
  const out: TGuard[] = [];
  for (const req of pendingGuards) {
    if (!isSystemApprovalGuardRequest(req)) continue;
    const expMs = Date.parse(req.expiresAt);
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;
    out.push(req);
  }
  return out;
}

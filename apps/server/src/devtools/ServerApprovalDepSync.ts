// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - Reads ship-queue SQLite/job files and watches queue directories.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  SERVER_APPROVAL_REQUEST_ID_PREFIX,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import { decideShipQueueDeps, listShipQueueDeps } from "@t3tools/ship-queue/depsEngine";
import { resolveRegisteredRepoPrimary } from "@t3tools/ship-queue/depsRepoFiles";
import { scanShipQueueDepsRepo } from "@t3tools/ship-queue/depsScan";
import { SqliteDepsStore } from "@t3tools/ship-queue/depsStore";
import {
  DEP_REPORT_ID_RE,
  DEP_REPO_NAME_RE,
  type DepRepoSummary,
} from "@t3tools/ship-queue/depsTypes";
import { isEnded, listJobIds, readJob } from "@t3tools/ship-queue/jobStore";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import {
  parseUtcOptional,
  sanitizeApprovalText,
  type NativeApprovalSpec,
} from "./ServerApprovalPresentation.ts";

const SERVER_DEP_REQUEST_PREFIX = `${SERVER_APPROVAL_REQUEST_ID_PREFIX}dep:`;
const DEFAULT_DEP_HOLD_WAIT_MS = 10 * 60_000;
const ACTIVE_DEP_ATTEMPT_STATES = new Set([
  "preparing",
  "ready",
  "failed",
  "merging",
  "cancelling",
]);

type ShipQueueJobRecord = NonNullable<ReturnType<typeof readJob>>;

export class ServerApprovalActionError extends Schema.TaggedError<
  ServerApprovalActionError,
  { readonly brand: unique symbol }
>()("ServerApprovalActionError", {
  message: Schema.String,
}) {}

export interface DesiredDepHold {
  readonly hold: DepRepoSummary;
  readonly expiresAtIso?: string | undefined;
  readonly requestedThreadId?: string | undefined;
}

export type MappedDepDecision =
  | { readonly action: "noop" }
  | { readonly action: "scan"; readonly repo: string; readonly checkout?: string }
  | {
      readonly action: "approve" | "reject";
      readonly repo: string;
      readonly reportId: string;
    };

function depHoldKey(
  hold: Pick<DepRepoSummary, "repo" | "reportId" | "reportScope" | "checkoutPath" | "scannedAt">,
): string {
  const scope = hold.reportScope === "checkout" ? "checkout" : "main";
  const report = hold.reportId ?? "missing";
  const scannedAt = hold.scannedAt ?? 0;
  const checkoutTag =
    hold.reportScope === "checkout" && hold.checkoutPath
      ? `:${NodeCrypto.createHash("sha256").update(hold.checkoutPath).digest("hex").slice(0, 10)}`
      : "";
  return `${SERVER_DEP_REQUEST_PREFIX}${hold.repo}:${scope}${checkoutTag}:${report}:${scannedAt}`;
}

export function presentDepHoldRequest(
  hold: DepRepoSummary,
  nowMs: number,
  requestId: RuntimeRequestId,
  expiresAtIso?: string,
): {
  readonly spec: NativeApprovalSpec;
  readonly canApprove: boolean;
  readonly canReject: boolean;
} {
  const isFresh = hold.scannedAt !== null && nowMs / 1000 - hold.scannedAt < 86_400;
  const isCheckout = hold.reportScope === "checkout";
  const canReject =
    Boolean(hold.reportId) &&
    isFresh &&
    (!isCheckout || !hold.error || hold.status === "incomplete");
  const canApprove =
    !isCheckout && canReject && hold.status === "pending" && hold.updates.length > 0;
  const repoLabel = sanitizeApprovalText(hold.repo, 80);
  const reportLabel = sanitizeApprovalText(hold.reportId, 120);

  const prompt = reportLabel
    ? isCheckout
      ? `Branch dependency hold · ${reportLabel}`
      : `Dependency hold · ${reportLabel}`
    : `Dependency hold · ${repoLabel}`;

  const vulnList =
    hold.vulnerabilities && hold.vulnerabilities.length > 0
      ? (() => {
          const shown = hold.vulnerabilities.slice(0, 2).map((v) => {
            const cve = v.aliases?.find((a) => a.startsWith("CVE-"));
            return `${sanitizeApprovalText(v.packageName, 48)} (${sanitizeApprovalText(cve ?? v.id, 48)})`;
          });
          const extra =
            hold.vulnerabilities.length > 2 ? ` +${hold.vulnerabilities.length - 2}` : "";
          return `Advisories: ${shown.join(", ")}${extra}`;
        })()
      : null;

  let reason: string;
  if (canApprove || (isCheckout && hold.status === "pending" && hold.updates.length > 0)) {
    const preview = hold.updates
      .slice(0, 3)
      .map(
        (u) =>
          `${sanitizeApprovalText(u.depName, 64)} ${sanitizeApprovalText(u.currentValue, 32)}→${sanitizeApprovalText(u.newValue, 32)}`,
      )
      .join(", ");
    const extra = hold.updates.length > 3 ? ` +${hold.updates.length - 3}` : "";
    const parts = [`${hold.updates.length} updates blocking ship: ${preview}${extra}`, vulnList];
    if (isCheckout) parts.push("Update in this branch and rescan, or defer 24h to ship.");
    reason = parts.filter(Boolean).join(" · ");
  } else if (hold.error) {
    reason = [sanitizeApprovalText(hold.error, 260), vulnList].filter(Boolean).join(" · ");
  } else if (!isFresh && hold.scannedAt !== null) {
    reason = "Dependency report is older than 24h; rescan before deciding.";
  } else if (vulnList) {
    reason = vulnList;
  } else {
    reason = "Dependency report is incomplete or unknown; rescan before approving.";
  }

  const options: ProviderApprovalOption[] = [];
  if (canApprove) {
    if (canReject) options.push({ decision: "decline", label: "Defer (24h)" });
    options.push({ decision: "accept", label: "Approve updates" });
    options.push({ decision: "acceptAlways", label: "Rescan" });
  } else if (canReject) {
    options.push({
      decision: "decline",
      label: isCheckout ? "Defer (24h) & ship" : "Defer (24h)",
    });
    options.push({ decision: "acceptAlways", label: "Rescan" });
  } else {
    options.push({ decision: "acceptAlways", label: "Rescan" });
  }

  const expiresAt = parseUtcOptional(expiresAtIso);
  return {
    spec: {
      requestId,
      requestKind: "command",
      appName: `Ship Queue · ${repoLabel}`,
      prompt,
      reason,
      options,
      ...(expiresAt ? { expiresAt } : {}),
    },
    canApprove,
    canReject,
  };
}

export function mapNativeDepDecision(
  hold: DepRepoSummary,
  canApprove: boolean,
  canReject: boolean,
  decision: ProviderApprovalDecision,
): MappedDepDecision {
  if (decision === "cancel") return { action: "noop" };
  if (decision === "acceptAlways") {
    return {
      action: "scan",
      repo: hold.repo,
      ...(hold.reportScope === "checkout" && hold.checkoutPath
        ? { checkout: hold.checkoutPath }
        : {}),
    };
  }
  if (decision === "decline" && canReject && hold.reportId) {
    return { action: "reject", repo: hold.repo, reportId: hold.reportId };
  }
  if ((decision === "accept" || decision === "acceptForSession") && canApprove && hold.reportId) {
    return { action: "approve", repo: hold.repo, reportId: hold.reportId };
  }
  return { action: "noop" };
}

function isLiveDepJob(job: ShipQueueJobRecord): boolean {
  if (isEnded(job)) return false;
  const waitingFor = job.waiting_for?.trim().toLowerCase();
  return !waitingFor || waitingFor === "dependencies";
}

function jobMatchesDepHold(job: ShipQueueJobRecord, hold: DepRepoSummary): boolean {
  const target = hold.repo.trim().toLowerCase();
  const jobRepo = (job.repo ?? "").trim().toLowerCase();
  if (!target || !jobRepo) return false;
  const repoMatch =
    jobRepo === target ||
    jobRepo.replaceAll("/", "_") === target.replaceAll("/", "_") ||
    jobRepo.endsWith(`/${target}`);
  if (!repoMatch) return false;
  if (hold.reportScope === "checkout" && hold.checkoutPath && job.worktree) {
    return job.worktree.replace(/\/+$/, "") === hold.checkoutPath.replace(/\/+$/, "");
  }
  return true;
}

function resolveHoldExpiryIso(jobs: ReadonlyArray<ShipQueueJobRecord>): string | undefined {
  let earliestMs = Number.POSITIVE_INFINITY;
  let earliestIso: string | undefined;
  for (const job of jobs) {
    let candidateIso: string | undefined;
    if (job.deps_expires_at && Number.isFinite(Date.parse(job.deps_expires_at))) {
      candidateIso = job.deps_expires_at;
    } else if (job.waiting_for?.trim().toLowerCase() === "dependencies") {
      const anchor = job.waiting_since ?? job.submitted_at;
      const anchorMs = anchor ? Date.parse(anchor) : Number.NaN;
      if (Number.isFinite(anchorMs)) {
        candidateIso = new Date(anchorMs + DEFAULT_DEP_HOLD_WAIT_MS).toISOString();
      }
    }
    if (!candidateIso) continue;
    const ms = Date.parse(candidateIso);
    if (Number.isFinite(ms) && ms < earliestMs) {
      earliestMs = ms;
      earliestIso = candidateIso;
    }
  }
  return earliestIso;
}

function expandActionableDepHolds(
  repos: ReadonlyArray<DepRepoSummary>,
): ReadonlyArray<DepRepoSummary> {
  const expanded = repos.flatMap((repo) =>
    repo.checkoutHolds && repo.checkoutHolds.length > 0 ? repo.checkoutHolds : [repo],
  );
  return expanded.filter(
    (hold) =>
      hold.holding === true &&
      !(hold.attemptStatus && ACTIVE_DEP_ATTEMPT_STATES.has(hold.attemptStatus)),
  );
}

function listOpenDepJobs(queueRoot: string): ReadonlyArray<ShipQueueJobRecord> {
  const jobs: ShipQueueJobRecord[] = [];
  for (const id of listJobIds(queueRoot, { open: true })) {
    const job = readJob(queueRoot, id);
    if (job && isLiveDepJob(job)) jobs.push(job);
  }
  return jobs;
}

export function collectDesiredDepHolds(
  queueRoot: string,
  nowMs: number,
): Map<string, DesiredDepHold> {
  const desired = new Map<string, DesiredDepHold>();
  let repos: ReadonlyArray<DepRepoSummary>;
  let openJobs: ReadonlyArray<ShipQueueJobRecord>;
  try {
    repos = listShipQueueDeps(queueRoot).repos;
    openJobs = listOpenDepJobs(queueRoot);
  } catch {
    return desired;
  }
  for (const hold of expandActionableDepHolds(repos)) {
    const matchingJobs = openJobs.filter((job) => jobMatchesDepHold(job, hold));
    const expiresAtIso = resolveHoldExpiryIso(matchingJobs);
    if (expiresAtIso && Date.parse(expiresAtIso) <= nowMs) continue;
    const jobWithThread = matchingJobs.find((job) => Boolean(job.thread_id?.trim()));
    const holdKey = depHoldKey(hold);
    desired.set(holdKey, {
      hold,
      expiresAtIso,
      requestedThreadId: jobWithThread?.thread_id,
    });
  }
  return desired;
}

export function watchShipQueueDepDirs(
  queueRoot: string,
  onSync: () => void,
): { readonly trigger: () => void; readonly close: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const trigger = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      onSync();
    }, 200);
  };
  const watchers: NodeFS.FSWatcher[] = [];
  const tryWatch = (dir: string) => {
    try {
      if (NodeFS.existsSync(dir)) {
        const watcher = NodeFS.watch(dir, trigger);
        watcher.on("error", () => undefined);
        watchers.push(watcher);
      }
    } catch {
      // Directory may not exist yet; periodic reconcile handles late creation.
    }
  };
  tryWatch(queueRoot);
  tryWatch(NodePath.join(queueRoot, "jobs"));
  tryWatch(NodePath.join(queueRoot, "jobs", "open"));

  return {
    trigger,
    close: () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      for (const watcher of watchers) {
        try {
          watcher.close();
        } catch {
          // ignore close errors
        }
      }
    },
  };
}

function resolveVerifiedCheckout(
  queueRoot: string,
  repo: string,
  checkout: string,
): string | undefined {
  const store = new SqliteDepsStore(queueRoot);
  try {
    const state = store.getRepoState(repo);
    return state?.checkouts && Object.hasOwn(state.checkouts, checkout) ? checkout : undefined;
  } finally {
    store.close();
  }
}

export const applyDepApprovalDecision = Effect.fn("ServerApprovalDepSync.applyDecision")(
  function* (input: {
    readonly queueRoot: string;
    readonly broker: GuardGrantBroker;
    readonly hostGuardsEnabled: boolean;
    readonly threadId: ThreadId;
    readonly approvedVia: string;
    readonly mappedDep: MappedDepDecision;
    readonly onSync: () => void;
  }) {
    const { mappedDep, queueRoot } = input;
    if (mappedDep.action === "noop") return;

    if (mappedDep.action === "scan") {
      if (!DEP_REPO_NAME_RE.test(mappedDep.repo)) {
        input.onSync();
        return yield* new ServerApprovalActionError({
          message: "Invalid repository name for dependency scan",
        });
      }
      let verifiedCheckout: string | undefined;
      if (mappedDep.checkout) {
        verifiedCheckout = resolveVerifiedCheckout(queueRoot, mappedDep.repo, mappedDep.checkout);
        if (!verifiedCheckout) {
          input.onSync();
          return yield* new ServerApprovalActionError({
            message: "Dependency checkout is no longer tracked",
          });
        }
      } else if (!resolveRegisteredRepoPrimary(queueRoot, mappedDep.repo)) {
        input.onSync();
        return yield* new ServerApprovalActionError({
          message: "Repository is not registered for dependency scan",
        });
      }
      void scanShipQueueDepsRepo(
        { queueRoot },
        { repo: mappedDep.repo, ...(verifiedCheckout ? { checkout: verifiedCheckout } : {}) },
      )
        .catch(() => undefined)
        .finally(input.onSync);
      return;
    }

    if (!input.hostGuardsEnabled || !input.broker.listening) {
      input.onSync();
      return yield* new ServerApprovalActionError({
        message: "Host guard broker is unavailable for dependency decision",
      });
    }
    if (!DEP_REPORT_ID_RE.test(mappedDep.reportId)) {
      input.onSync();
      return yield* new ServerApprovalActionError({
        message: "Invalid dependency report ID",
      });
    }
    const res = yield* Effect.promise(() =>
      decideShipQueueDeps(
        {
          queueRoot,
          requestOwnerApproval: async (approvalInput) => {
            input.broker.recordOwnerDecisionAudit({
              guard: "owner-check",
              command: [...approvalInput.command],
              reason: approvalInput.reason,
              threadId: approvalInput.threadId ?? input.threadId,
            });
            return { ok: true, approvedBy: input.approvedVia };
          },
        },
        {
          reportId: mappedDep.reportId,
          decision: mappedDep.action,
          cwd: process.cwd(),
          reason: `Dependency decision via T3 approval (${mappedDep.action} ${mappedDep.reportId})`,
          threadId: input.threadId,
          actor: input.approvedVia,
        },
      ),
    );
    input.onSync();
    if (!res.ok) {
      return yield* new ServerApprovalActionError({
        message: res.error ?? "Failed to apply dependency decision",
      });
    }
  },
);

// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Bounded, non-root automated CI host tool-drift convergence loop with per-host backoff and dedup.
import * as NodePath from "node:path";

import { loadCiHostsManifest, resolveCiHostsPath } from "./ciHosts.ts";
import { resolveMarscodePrimary } from "./ciHostSync.ts";
import {
  isHostUnderMaintenance,
  listActiveCiJobsOnHost,
  withHostMaintenanceLock,
} from "./hostMaintenanceLock.ts";
import type { HostExecDeps } from "./hostProbe.ts";
import { provisionCiHost } from "./hostProvision.ts";
import { formatNeedsRootMarks, type RootGrantRequest } from "./rootGrant.ts";
import {
  checkHostsToolDrift,
  readCachedProbesByHost,
  type HostToolDrift,
  type ToolDriftReport,
} from "./toolDrift.ts";
import {
  buildProvisionFailureHostState,
  buildProvisionSuccessHostState,
  buildRootApprovalHostState,
  computeEffectiveManifestDigest,
  isPermanentRootProvisionError,
  mergeAndWriteReconcileState,
  readToolDriftReconcileState,
  type HostReconcileState,
  type HostRootMeta,
} from "./toolDriftReconcileState.ts";
import {
  buildHostRootGrantPlan,
  formatRootDriftApprovalReason,
  type RootDriftApprovalFn,
} from "./toolDriftRootApproval.ts";

export const DEFAULT_DRIFT_SWEEP_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_MIN_RETRY_BACKOFF_MS = 5 * 60_000;
export const DEFAULT_MAX_RETRY_BACKOFF_MS = 60 * 60_000;
export const DEFAULT_SUCCESS_COOLDOWN_MS = 10 * 60_000;
export const DEFAULT_MAX_HOSTS_PER_PASS = 2;

export interface ReconcileToolDriftInput {
  readonly queueRoot: string;
  readonly manifestPath?: string | undefined;
  /** MarsCode checkout for stale-payload sync; omit to auto-resolve, or pass `null` to skip payload sync. */
  readonly marscodeRoot?: string | null | undefined;
  readonly sourceRef?: string | undefined;
  readonly targetRepo?: string | undefined;
  readonly extraRepoDirs?:
    | ReadonlyArray<{ readonly repo?: string | undefined; readonly primary: string }>
    | undefined;
  readonly maxHostsPerPass?: number | undefined;
  readonly minRetryBackoffMs?: number | undefined;
  readonly maxBackoffMs?: number | undefined;
  readonly cooldownAfterSuccessMs?: number | undefined;
  readonly force?: boolean | undefined;
  readonly freshProbe?: boolean | undefined;
  /** Optional owner approval hook for cataloged root/apt tools; omitted skips root execution. */
  readonly requestRootApproval?: RootDriftApprovalFn | undefined;
  readonly onProgress?: ((line: string) => void) | undefined;
  readonly deps?: HostExecDeps | undefined;
}

export interface ReconcileToolDriftResult {
  readonly ok: boolean;
  readonly skipped?: boolean | undefined;
  readonly skipReason?: string | undefined;
  readonly before?: ToolDriftReport | undefined;
  readonly after?: ToolDriftReport | undefined;
  readonly attempted: ReadonlyArray<string>;
  readonly provisioned: ReadonlyArray<{
    readonly host: string;
    readonly tools: ReadonlyArray<string>;
  }>;
  readonly failed: ReadonlyArray<{ readonly host: string; readonly error: string }>;
  readonly skippedBackoff: ReadonlyArray<string>;
  readonly skippedInFlight: ReadonlyArray<string>;
  readonly skippedRootRequired: ReadonlyArray<{
    readonly host: string;
    readonly tools: ReadonlyArray<string>;
  }>;
  readonly rootGrantRequests?: ReadonlyArray<RootGrantRequest> | undefined;
  readonly error?: string | undefined;
}

const inFlightHosts = new Set<string>();

function prioritizeDriftedHosts(report: ToolDriftReport): ReadonlyArray<HostToolDrift> {
  const urgentHosts = new Set<string>();
  for (const repo of report.repos) {
    if (repo.strandedOnSingleHost || repo.zeroSatisfyingHosts) {
      for (const h of repo.driftedSameArchHosts) urgentHosts.add(h);
    }
  }
  return [...report.hosts].toSorted((a, b) => {
    const aUrgent = urgentHosts.has(a.host) ? 0 : 1;
    const bUrgent = urgentHosts.has(b.host) ? 0 : 1;
    if (aUrgent !== bUrgent) return aUrgent - bUrgent;
    if (b.affectedRepos.length !== a.affectedRepos.length) {
      return b.affectedRepos.length - a.affectedRepos.length;
    }
    return a.host.localeCompare(b.host);
  });
}

function inFlightKey(queueRoot: string, hostName: string): string {
  return `${NodePath.resolve(queueRoot)}::${hostName}`;
}

/** Shared in-flight host dedup claim used by both manual `NativeCiHosts.provision` and automated drift reconciliation. */
export function tryClaimInFlightHost(queueRoot: string, hostName: string): boolean {
  const key = inFlightKey(queueRoot, hostName);
  if (inFlightHosts.has(key)) return false;
  inFlightHosts.add(key);
  return true;
}

/** Releases a shared in-flight host dedup claim. */
export function releaseInFlightHost(queueRoot: string, hostName: string): void {
  inFlightHosts.delete(inFlightKey(queueRoot, hostName));
}

/**
 * Bounded convergence pass: installs missing user-level tools (`spec.install !== null`, `allowRoot: false`)
 * on drifted eligible CI hosts with per-host exponential backoff and in-process dedup.
 * Never bypasses owner root-grant approval for tools requiring root.
 */
export async function reconcileToolDrift(
  input: ReconcileToolDriftInput,
): Promise<ReconcileToolDriftResult> {
  const nowFn = input.deps?.nowMs ?? (() => Date.now());
  const sweepStartMs = nowFn();
  const maxHosts = Math.max(1, input.maxHostsPerPass ?? DEFAULT_MAX_HOSTS_PER_PASS);
  const minBackoffMs = Math.max(1_000, input.minRetryBackoffMs ?? DEFAULT_MIN_RETRY_BACKOFF_MS);
  const maxBackoffMs = Math.max(minBackoffMs, input.maxBackoffMs ?? DEFAULT_MAX_RETRY_BACKOFF_MS);
  const successCooldownMs = Math.max(
    0,
    input.cooldownAfterSuccessMs ?? DEFAULT_SUCCESS_COOLDOWN_MS,
  );

  // Snapshot the merged catalog+hosts manifest before probing so mid-probe bumps are never masked.
  const loadedManifest = loadCiHostsManifest({
    overridePath: input.manifestPath,
    marscodeRoot: input.marscodeRoot,
    sourceRef: input.sourceRef,
    homeDir: input.deps?.homeDir,
  });
  const manifest = loadedManifest.ok ? loadedManifest.manifest : undefined;
  const manifestDigest = manifest ? computeEffectiveManifestDigest(manifest) : undefined;
  const recordManifestDigest = input.targetRepo ? undefined : manifestDigest;

  const beforeRes = await checkHostsToolDrift({
    queueRoot: input.queueRoot,
    manifestPath: input.manifestPath,
    marscodeRoot: input.marscodeRoot,
    sourceRef: input.sourceRef,
    targetRepo: input.targetRepo,
    extraRepoDirs: input.extraRepoDirs,
    fresh: input.freshProbe,
    deps: input.deps,
  });
  if (!beforeRes.ok || !beforeRes.report) {
    return {
      ok: false,
      attempted: [],
      provisioned: [],
      failed: [],
      skippedBackoff: [],
      skippedInFlight: [],
      skippedRootRequired: [],
      error: beforeRes.error ?? "failed to evaluate tool drift",
    };
  }

  const state = readToolDriftReconcileState(input.queueRoot);
  const cachedProbes = manifest ? readCachedProbesByHost(input.queueRoot, manifest) : {};
  const updatedHosts: Record<string, HostReconcileState> = {};
  let hitHostLimit = false;
  const attempted: string[] = [];
  const provisioned: Array<{ readonly host: string; readonly tools: ReadonlyArray<string> }> = [];
  const failed: Array<{ readonly host: string; readonly error: string }> = [];
  const skippedBackoff: string[] = [];
  const skippedInFlight: string[] = [];
  const skippedRootRequired: Array<{
    readonly host: string;
    readonly tools: ReadonlyArray<string>;
  }> = [];
  const rootGrantRequests: RootGrantRequest[] = [];

  for (const hostDrift of prioritizeDriftedHosts(beforeRes.report)) {
    const prevHostState = updatedHosts[hostDrift.host] ?? state.hosts[hostDrift.host];
    const autoSpecs = hostDrift.missing
      .filter((m) => m.autoProvisionable)
      .map((m) => m.spec)
      .toSorted();

    const hostEntry = manifest?.hosts.find((h) => h.name === hostDrift.host);
    const hostProbe = cachedProbes[hostDrift.host] ?? null;
    const grantPlan =
      hostDrift.rootRequiredTools.length > 0 && manifest && hostEntry && hostProbe
        ? buildHostRootGrantPlan({
            manifest,
            host: hostEntry,
            probe: hostProbe,
            rootTools: hostDrift.rootRequiredTools,
          })
        : null;
    if (grantPlan) rootGrantRequests.push(grantPlan.request);

    const hostCheckMs = nowFn();
    const rootBlocked =
      Boolean(grantPlan) &&
      !input.force &&
      prevHostState?.blockedRootRequestId === grantPlan?.request.request;
    const rootCooledDown =
      !grantPlan ||
      rootBlocked ||
      (!input.force &&
        prevHostState?.lastRootRequestId === grantPlan.request.request &&
        prevHostState.lastRootRequestAtMs !== undefined &&
        hostCheckMs - prevHostState.lastRootRequestAtMs < maxBackoffMs);
    const canAskRoot = Boolean(grantPlan && input.requestRootApproval && !rootCooledDown);
    const shouldRepairPrefix = hostDrift.autoRepairablePrefix === true;
    const hasWork = autoSpecs.length > 0 || canAskRoot || shouldRepairPrefix;

    if (!hasWork) {
      if (hostDrift.rootRequiredTools.length > 0) {
        skippedRootRequired.push({ host: hostDrift.host, tools: hostDrift.rootRequiredTools });
      }
      continue;
    }
    const manifestChanged = Boolean(
      manifestDigest && prevHostState?.lastManifestDigest !== manifestDigest,
    );
    if (
      !input.force &&
      !manifestChanged &&
      prevHostState &&
      hostCheckMs < prevHostState.nextEligibleAtMs
    ) {
      skippedBackoff.push(hostDrift.host);
      if (hostDrift.rootRequiredTools.length > 0) {
        skippedRootRequired.push({ host: hostDrift.host, tools: hostDrift.rootRequiredTools });
      }
      continue;
    }
    if (attempted.length >= maxHosts) {
      hitHostLimit = true;
      if (hostDrift.rootRequiredTools.length > 0) {
        skippedRootRequired.push({ host: hostDrift.host, tools: hostDrift.rootRequiredTools });
      }
      break;
    }
    const hostIsLocal = hostEntry?.ssh === null;
    if (
      isHostUnderMaintenance(input.queueRoot, hostDrift.host) ||
      listActiveCiJobsOnHost(input.queueRoot, hostDrift.host, { isLocal: hostIsLocal }).length > 0
    ) {
      skippedInFlight.push(hostDrift.host);
      if (hostDrift.rootRequiredTools.length > 0) {
        skippedRootRequired.push({ host: hostDrift.host, tools: hostDrift.rootRequiredTools });
      }
      continue;
    }
    if (!tryClaimInFlightHost(input.queueRoot, hostDrift.host)) {
      skippedInFlight.push(hostDrift.host);
      if (hostDrift.rootRequiredTools.length > 0) {
        skippedRootRequired.push({ host: hostDrift.host, tools: hostDrift.rootRequiredTools });
      }
      continue;
    }

    let nextRootMeta: HostRootMeta = {
      ...(prevHostState?.lastRootRequestId
        ? { lastRootRequestId: prevHostState.lastRootRequestId }
        : {}),
      ...(prevHostState?.lastRootRequestAtMs !== undefined
        ? { lastRootRequestAtMs: prevHostState.lastRootRequestAtMs }
        : {}),
      ...(prevHostState?.blockedRootRequestId
        ? { blockedRootRequestId: prevHostState.blockedRootRequestId }
        : {}),
    };

    try {
      let approvedRootTools: string[] = [];
      let approvedRootSpecs: string[] = [];
      if (canAskRoot && grantPlan && input.requestRootApproval) {
        const approval = await input.requestRootApproval({
          host: hostDrift.host,
          queueRoot: input.queueRoot,
          request: grantPlan.request,
          grantLines: grantPlan.grantLines,
          tools: grantPlan.tools,
          automatedRoot: grantPlan.automatedRoot,
          reason: formatRootDriftApprovalReason(
            hostDrift.host,
            grantPlan.tools,
            hostDrift.affectedRepos,
          ),
        });
        const approvalAtMs = nowFn();
        if (!approval.transient) {
          nextRootMeta = {
            lastRootRequestId: grantPlan.request.request,
            lastRootRequestAtMs: approvalAtMs,
          };
          updatedHosts[hostDrift.host] = buildRootApprovalHostState(prevHostState, nextRootMeta);
        }
        if (approval.approved && grantPlan.automatedRoot) {
          approvedRootTools = [...grantPlan.tools];
          approvedRootSpecs = hostDrift.missing
            .filter((m) => approvedRootTools.includes(m.tool))
            .map((m) => m.spec)
            .toSorted();
        } else {
          for (const line of formatNeedsRootMarks("drift-reconcile", grantPlan.request)) {
            input.onProgress?.(line);
          }
        }
      }

      if (hostDrift.rootRequiredTools.length > 0 && approvedRootSpecs.length === 0) {
        skippedRootRequired.push({
          host: hostDrift.host,
          tools: hostDrift.rootRequiredTools,
        });
      }

      const targetSpecs = [...new Set([...autoSpecs, ...approvedRootSpecs])].toSorted();
      if (targetSpecs.length === 0 && !shouldRepairPrefix) continue;

      const resolvedMarscodeRoot =
        input.marscodeRoot !== undefined
          ? (input.marscodeRoot ?? undefined)
          : (resolveMarscodePrimary(process.env, input.deps?.homeDir) ?? undefined);
      const lockedProv = await withHostMaintenanceLock(
        {
          queueRoot: input.queueRoot,
          hostName: hostDrift.host,
          isLocal: hostIsLocal,
          waitForIdleMs: 0,
        },
        () =>
          provisionCiHost({
            queueRoot: input.queueRoot,
            hostName: hostDrift.host,
            manifestPath: input.manifestPath,
            marscodeRoot: resolvedMarscodeRoot,
            sourceRef: input.sourceRef,
            syncPayloadIfStale: true,
            onlyTools: targetSpecs,
            repairPrefix: shouldRepairPrefix,
            allowRoot: approvedRootTools.length > 0,
            ...(approvedRootTools.length > 0 ? { allowedRootTools: approvedRootTools } : {}),
            skipMaintenanceLock: true,
            onProgress: input.onProgress,
            deps: input.deps,
          }),
      );
      if (!lockedProv.acquired) {
        skippedInFlight.push(hostDrift.host);
        input.onProgress?.(`PROVISION host=${hostDrift.host} result=skipped_${lockedProv.reason}`);
        continue;
      }
      attempted.push(hostDrift.host);
      const prov = lockedProv.value;
      const finishedAtMs = nowFn();
      if (prov.ok) {
        const installed = [
          ...(prov.installedTools ?? []),
          ...(prov.prefixRepaired ? ["prefix-perms"] : []),
        ];
        if (installed.length > 0) {
          provisioned.push({ host: hostDrift.host, tools: installed });
        }
        updatedHosts[hostDrift.host] = buildProvisionSuccessHostState({
          prev: prevHostState,
          finishedAtMs,
          successCooldownMs,
          installed,
          recordManifestDigest,
          clearBlocked: approvedRootTools.length > 0 || !grantPlan,
          rootMeta: nextRootMeta,
        });
      } else {
        const failures = (prevHostState?.consecutiveFailures ?? 0) + 1;
        const backoff = Math.min(maxBackoffMs, minBackoffMs * 2 ** (failures - 1));
        failed.push({ host: hostDrift.host, error: prov.message });
        const rootPermanentFailure =
          approvedRootTools.length > 0 &&
          Boolean(grantPlan) &&
          isPermanentRootProvisionError(prov.message);
        if (rootPermanentFailure) {
          input.onProgress?.(
            `PROVISION host=${hostDrift.host} root result=blocked_until_changed: ${prov.message}`,
          );
        }
        const failedRootMeta: HostRootMeta =
          approvedRootTools.length > 0 && grantPlan
            ? {
                lastRootRequestId: grantPlan.request.request,
                lastRootRequestAtMs: finishedAtMs,
                ...(rootPermanentFailure
                  ? { blockedRootRequestId: grantPlan.request.request }
                  : {}),
              }
            : nextRootMeta;
        updatedHosts[hostDrift.host] = buildProvisionFailureHostState({
          prev: prevHostState,
          finishedAtMs,
          failures,
          backoffMs: backoff,
          error: prov.message,
          recordManifestDigest,
          rootMeta: failedRootMeta,
        });
      }
    } finally {
      releaseInFlightHost(input.queueRoot, hostDrift.host);
    }
  }

  mergeAndWriteReconcileState(
    input.queueRoot,
    Math.max(sweepStartMs, nowFn()),
    updatedHosts,
    hitHostLimit ? undefined : recordManifestDigest,
  );

  let afterReport = beforeRes.report;
  if (provisioned.length > 0) {
    const refreshed = await checkHostsToolDrift({
      queueRoot: input.queueRoot,
      manifestPath: input.manifestPath,
      marscodeRoot: input.marscodeRoot,
      sourceRef: input.sourceRef,
      targetRepo: input.targetRepo,
      extraRepoDirs: input.extraRepoDirs,
      fresh: false,
      deps: input.deps,
    });
    if (refreshed.ok && refreshed.report) {
      afterReport = refreshed.report;
    }
  }

  return {
    ok: failed.length === 0,
    before: beforeRes.report,
    after: afterReport,
    attempted,
    provisioned,
    failed,
    skippedBackoff,
    skippedInFlight,
    skippedRootRequired,
    ...(rootGrantRequests.length > 0 ? { rootGrantRequests } : {}),
  };
}

/**
 * Scheduler-compatible periodic pass (`Scheduler.register`): enforces a minimum sweep cadence so
 * 5-second Scheduler ticks do zero SSH work until the drift sweep interval elapses.
 */
export async function reconcileDueToolDrift(
  input: ReconcileToolDriftInput & { readonly sweepIntervalMs?: number | undefined },
): Promise<ReconcileToolDriftResult> {
  const nowMs = (input.deps?.nowMs ?? (() => Date.now()))();
  const intervalMs = Math.max(1_000, input.sweepIntervalMs ?? DEFAULT_DRIFT_SWEEP_INTERVAL_MS);
  const manifestFile = input.manifestPath?.trim() || resolveCiHostsPath();
  if (!manifestFile) {
    return {
      ok: true,
      skipped: true,
      skipReason: "no-manifest",
      attempted: [],
      provisioned: [],
      failed: [],
      skippedBackoff: [],
      skippedInFlight: [],
      skippedRootRequired: [],
    };
  }
  const state = readToolDriftReconcileState(input.queueRoot);
  const loadedManifest = loadCiHostsManifest({
    overridePath: manifestFile,
    marscodeRoot: input.marscodeRoot,
    sourceRef: input.sourceRef,
    homeDir: input.deps?.homeDir,
  });
  const manifestDigest =
    loadedManifest.ok && loadedManifest.manifest
      ? computeEffectiveManifestDigest(loadedManifest.manifest)
      : undefined;
  const manifestChanged = Boolean(manifestDigest && state.lastManifestDigest !== manifestDigest);
  if (
    !input.force &&
    !manifestChanged &&
    state.lastSweepAtMs > 0 &&
    nowMs - state.lastSweepAtMs < intervalMs
  ) {
    return {
      ok: true,
      skipped: true,
      skipReason: "interval",
      attempted: [],
      provisioned: [],
      failed: [],
      skippedBackoff: [],
      skippedInFlight: [],
      skippedRootRequired: [],
    };
  }
  return reconcileToolDrift({ ...input, manifestPath: manifestFile });
}

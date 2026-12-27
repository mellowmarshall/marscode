// oxlint-disable effecttsgo/global-date -- Unified in-process Jobs registry bridging Ship Queue, T3 native background commands, and live cerno processes.
import * as NodeOS from "node:os";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { observePluginFlag } from "../../plugins/PluginGate.ts";
import { cancelShipQueueJob } from "../ShipQueueEventStream.ts";
import { BackgroundTaskBridge, type BackgroundTaskBridgeOptions } from "./BackgroundTaskBridge.ts";
import { CernoVisibilityCoordinator, indexCernoCandidates } from "./cernoJobMatcher.ts";
import { CernoProcessBridge, type CernoProcessBridgeOptions } from "./CernoProcessBridge.ts";
import {
  DelegateShellHealthTracker,
  syncJobProcessTable,
  type DelegateShellHealthOptions,
} from "./delegateShellHealth.ts";
import { JobEventBroadcaster } from "./JobEventStream.ts";
import { BridgeTeardownGrace, raceWithTimeout } from "./jobRegistryLifecycle.ts";
import { JobProcessLoadTracker, type ProcessTableRow } from "./jobProcessLoad.ts";
import { buildJobRegistryLayerOptions } from "./JobRegistryRuntimeWiring.ts";
import { stripJobSummaryCmdline } from "./managedJobHelpers.ts";
import { ShipQueueBridge, type RemoteShipJobDetailSource } from "./ShipQueueBridge.ts";
import { attachShipJobCernoDetail, attachShipJobCernoSummary } from "./shipQueueJobAdapter.ts";
import {
  ShipQueueWorktreeDetacher,
  type ShipQueueWorktreeDetacherOptions,
} from "./ShipQueueWorktreeDetach.ts";
import type { JobDetail, JobSummary, JobsQueueMeta } from "./types.ts";

const SHIP_UNSUBSCRIBED_REFRESH_TTL_MS = 1_500;
const SUBSCRIBER_TEARDOWN_GRACE_MS = 3_000;
const INITIAL_SHIP_HYDRATE_TIMEOUT_MS = 2_000;

export type BackgroundBridgeConfig = Omit<
  BackgroundTaskBridgeOptions,
  "localHostname" | "onMutated" | "onRemoved"
> & {
  readonly localHostname?: string | undefined;
};

export interface JobRegistryOptions {
  readonly enableShipBridge?: boolean | undefined;
  readonly remoteShipDetail?: RemoteShipJobDetailSource | undefined;
  readonly enableCernoBridge?: boolean | undefined;
  readonly cernoBridge?: CernoProcessBridgeOptions | null | undefined;
  readonly delegateHealth?: DelegateShellHealthOptions | undefined;
  readonly backgroundBridge?: BackgroundBridgeConfig | null | undefined;
  readonly shipWorktreeDetacher?: ShipQueueWorktreeDetacherOptions | null | undefined;
  readonly teardownGraceMs?: number | undefined;
}

export interface JobRegistryService {
  listJobs(filter?: {
    readonly threadId?: string | undefined;
    readonly includeShipJobs?: boolean | undefined;
    readonly state?: string | undefined;
    readonly kind?: string | undefined;
    readonly refresh?: boolean | undefined;
    readonly includeCmdline?: boolean | undefined;
  }): Promise<ReadonlyArray<JobSummary>>;
  getQueueMeta(): JobsQueueMeta;
  getJobDetail(id: string, signal?: AbortSignal): Promise<JobDetail | null>;
  cancelJob(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly error?: string | undefined }>;
  createEventsStream(
    signal: AbortSignal,
    options?: { readonly includeCmdline?: boolean | undefined },
  ): ReadableStream<Uint8Array>;
  setDefaultStallMinutes(minutes: number): void;
  setCernoEnabled(enabled: boolean): void;
  setShipQueueEnabled(enabled: boolean): void;
  /** Feeds the host process table into live job loads and settles once applied. */
  applyProcessTable(rows: ReadonlyArray<ProcessTableRow>): Promise<void>;
  dispose(): Promise<void>;
}

export class JobRegistry extends Context.Service<JobRegistry, JobRegistryService>()(
  "t3/devtools/jobs/JobRegistry",
) {}

export function makeJobRegistry(options: JobRegistryOptions = {}): JobRegistryService {
  let processTableSeq = 0;
  const shipJobs = new Map<string, JobSummary>();
  let queueMeta: JobsQueueMeta = {};
  let lastShipRefreshAtMs = 0;
  let cernoEnabled = true;
  let shipQueueEnabled = true;

  const worktreeDetacher = options.shipWorktreeDetacher
    ? new ShipQueueWorktreeDetacher(options.shipWorktreeDetacher)
    : null;

  const shipBridge =
    options.enableShipBridge === false
      ? null
      : new ShipQueueBridge(
          (update) => {
            if (!shipQueueEnabled) return;
            shipJobs.clear();
            for (const [id, summary] of update.jobs) shipJobs.set(id, summary);
            queueMeta = update.queueMeta;
            lastShipRefreshAtMs = Date.now();
            const urgentIds = update.urgentChangedIds ? new Set(update.urgentChangedIds) : null;
            for (const id of update.changedIds) {
              broadcaster.markDirty(id, urgentIds === null || urgentIds.has(id));
            }
            for (const id of update.removedIds) broadcaster.markRemoved(id);
            if (update.queueMetaChanged) broadcaster.markMetaDirty();
            void worktreeDetacher?.handleUpdate(update);
          },
          { remoteDetail: options.remoteShipDetail },
        );

  const backgroundBridge = options.backgroundBridge
    ? new BackgroundTaskBridge({
        ...options.backgroundBridge,
        localHostname: options.backgroundBridge.localHostname ?? NodeOS.hostname(),
        hasShipJobId: (id) =>
          shipJobs.has(`ship:${id}`) || (options.backgroundBridge?.hasShipJobId?.(id) ?? false),
        onMutated: (jobId, urgent) => {
          const matchChanged =
            visibility !== null && (urgent || !visibility.hasBgCached(jobId))
              ? visibility.refreshBgEntry(jobId)
              : false;
          if (matchChanged) {
            visibility?.sync();
          }
          if (!visibility?.suppressedBgIds.has(jobId)) {
            broadcaster.markDirty(jobId, urgent);
          }
        },
        onRemoved: (jobId) => {
          visibility?.removeBgEntry(jobId);
          delegateHealth.remove(jobId);
          broadcaster.markRemoved(jobId);
          visibility?.sync();
        },
      })
    : null;

  const cernoHostname =
    options.cernoBridge?.localHostname ??
    options.backgroundBridge?.localHostname ??
    NodeOS.hostname();
  const cernoBridge =
    options.cernoBridge != null || options.enableCernoBridge === true
      ? new CernoProcessBridge({
          ...options.cernoBridge,
          localHostname: cernoHostname,
          isWorkspaceAllowed:
            options.cernoBridge?.isWorkspaceAllowed ?? options.backgroundBridge?.isWorkspaceAllowed,
          hasShipJobId: (id) =>
            shipJobs.has(`ship:${id}`) ||
            (options.cernoBridge?.hasShipJobId?.(id) ??
              options.backgroundBridge?.hasShipJobId?.(id) ??
              false),
          onChanged: (changedIds, removedIds) => {
            visibility?.sync(new Set(changedIds), removedIds);
          },
          onShipJobCernoChanged: (changedShipJobIds) => {
            for (const rawId of changedShipJobIds) {
              const id = `ship:${rawId}`;
              if (shipJobs.has(id)) broadcaster.markDirty(id, true);
            }
          },
        })
      : null;

  const visibility = cernoBridge
    ? new CernoVisibilityCoordinator({
        listBgSummaries: () => backgroundBridge?.listSummaries() ?? [],
        getBgSummary: (id) => backgroundBridge?.getSummary(id),
        getBgDetail: (id) => backgroundBridge?.getDetail(id) ?? null,
        listCernoCandidates: () => cernoBridge.listMatchCandidates(),
        markDirty: (id, urgent) => broadcaster.markDirty(id, urgent),
        markRemoved: (id) => broadcaster.markRemoved(id),
      })
    : null;

  const nowMs = () =>
    options.delegateHealth?.nowMs?.() ?? cernoBridge?.currentNowMs() ?? Date.now();
  const loads = new JobProcessLoadTracker(nowMs);
  const delegateHealth = new DelegateShellHealthTracker({
    platform: cernoBridge?.getPlatform(),
    nowMs,
    readProcStartTicks: cernoBridge ? (pid) => cernoBridge.readStartTicks(pid) : undefined,
    resolveThreadId: cernoBridge ? (pid) => cernoBridge.resolveThreadId(pid) : undefined,
    ...options.delegateHealth,
  });
  const formatSummaryForScope = (summary: JobSummary, includeCmdline: boolean): JobSummary => {
    const withLoad = loads.attach(summary);
    return includeCmdline ? withLoad : stripJobSummaryCmdline(withLoad);
  };

  // A live background job carries its paired cerno watch's verdict, or its delegate shell health.
  const formatBgSummary = (summary: JobSummary, includeCmdline: boolean): JobSummary => {
    const withCerno = visibility?.withLiveCerno(summary) ?? summary;
    return formatSummaryForScope(delegateHealth.attach(withCerno), includeCmdline);
  };

  const liveShipCerno = (id: string) =>
    cernoBridge && cernoEnabled && id.startsWith("ship:")
      ? cernoBridge.getShipJobCerno(id.slice("ship:".length))
      : undefined;
  const formatShipSummary = (summary: JobSummary, includeCmdline: boolean): JobSummary =>
    attachShipJobCernoSummary(summary, liveShipCerno(summary.id), includeCmdline);

  const readVisibleCernoSummaries = (includeCmdline: boolean): JobSummary[] => {
    if (!cernoBridge || !visibility) return [];
    const out: JobSummary[] = [];
    for (const id of visibility.visibleCernoIds) {
      const summary = cernoBridge.getSummary(id);
      if (summary) out.push(formatSummaryForScope(summary, includeCmdline));
    }
    return out;
  };

  const ensureLoaded = async (): Promise<void> => {
    if (backgroundBridge) {
      backgroundBridge.start();
      await backgroundBridge.ensureHydrated();
    }
    if (cernoBridge && cernoEnabled) {
      await cernoBridge.ensureFresh();
      visibility?.sync();
    }
  };

  const teardownGrace = new BridgeTeardownGrace({
    graceMs: options.teardownGraceMs ?? SUBSCRIBER_TEARDOWN_GRACE_MS,
    hasActiveSubscribers: () => broadcaster.subscriberCount > 0,
    onTeardown: () => {
      shipBridge?.stop();
      cernoBridge?.stop();
      shipJobs.clear();
      queueMeta = {};
      lastShipRefreshAtMs = 0;
    },
  });

  const ensureStreamLoaded = async (): Promise<void> => {
    teardownGrace.beginConnect();
    try {
      await ensureLoaded();
      if (shipBridge && shipQueueEnabled && shipJobs.size === 0) {
        await raceWithTimeout(shipBridge.ensureHydrated(), INITIAL_SHIP_HYDRATE_TIMEOUT_MS);
      }
    } finally {
      teardownGrace.endConnect();
    }
  };

  const broadcaster = new JobEventBroadcaster({
    ensureLoaded: ensureStreamLoaded,
    getInitialSnapshot: (includeCmdline) => {
      visibility?.sync();
      return {
        jobs: [
          ...(backgroundBridge
            ? backgroundBridge
                .listSummaries()
                .filter((s) => !visibility?.suppressedBgIds.has(s.id))
                .map((s) => formatBgSummary(s, includeCmdline))
            : []),
          ...readVisibleCernoSummaries(includeCmdline),
          ...[...shipJobs.values()].map((s) => formatShipSummary(s, includeCmdline)),
        ],
        queueMeta,
      };
    },
    getSummaryById: (id, includeCmdline) => {
      if (visibility?.suppressedBgIds.has(id)) return undefined;
      const bg = backgroundBridge?.getSummary(id);
      if (bg) return formatBgSummary(bg, includeCmdline);
      if (id.startsWith("cerno:") && cernoBridge && visibility?.visibleCernoIds.has(id)) {
        const cerno = cernoBridge.getSummary(id);
        return cerno ? formatSummaryForScope(cerno, includeCmdline) : undefined;
      }
      const ship = shipJobs.get(id);
      return ship ? formatShipSummary(ship, includeCmdline) : undefined;
    },
    getQueueMeta: () => queueMeta,
    onFirstSubscriber: () => {
      teardownGrace.markBridgesActive();
      if (shipQueueEnabled) shipBridge?.start();
      backgroundBridge?.start();
      if (cernoEnabled) cernoBridge?.start();
    },
    onLastSubscriberGone: () => teardownGrace.schedule(),
    onStartAborted: () => teardownGrace.schedule(),
  });

  if (backgroundBridge) {
    backgroundBridge.start();
  }

  return {
    async listJobs(filter) {
      await ensureLoaded();
      const now = Date.now();
      if (
        shipBridge &&
        shipQueueEnabled &&
        (filter?.refresh ||
          (broadcaster.subscriberCount === 0 &&
            (shipJobs.size === 0 || now - lastShipRefreshAtMs >= SHIP_UNSUBSCRIBED_REFRESH_TTL_MS)))
      ) {
        await shipBridge.refresh(true, Boolean(filter?.refresh));
        lastShipRefreshAtMs = Date.now();
      }
      if (cernoBridge && cernoEnabled && filter?.refresh) {
        await cernoBridge.refresh();
      }
      visibility?.sync();
      const includeCmdline = filter?.includeCmdline !== false;
      const out: JobSummary[] = [];
      if (backgroundBridge) {
        for (const summary of backgroundBridge.listSummaries()) {
          if (visibility?.suppressedBgIds.has(summary.id)) continue;
          if (filter?.threadId && summary.binding.threadId !== filter.threadId) continue;
          out.push(formatBgSummary(summary, includeCmdline));
        }
      }
      for (const summary of readVisibleCernoSummaries(includeCmdline)) {
        if (filter?.threadId && summary.binding.threadId !== filter.threadId) continue;
        out.push(summary);
      }
      for (const job of shipJobs.values()) {
        if (
          filter?.threadId &&
          !filter.includeShipJobs &&
          job.binding.threadId !== filter.threadId
        ) {
          continue;
        }
        out.push(formatShipSummary(job, includeCmdline));
      }
      return out.filter((j) => {
        if (filter?.state && j.state !== filter.state) return false;
        if (filter?.kind && j.kind !== filter.kind) return false;
        return true;
      });
    },

    getQueueMeta() {
      return queueMeta;
    },

    async getJobDetail(id, signal) {
      await ensureLoaded();
      if (id.startsWith("cerno:")) {
        return cernoBridge && cernoEnabled && visibility?.visibleCernoIds.has(id)
          ? cernoBridge.getDetail(id)
          : null;
      }
      if (id.startsWith("ship:") && !shipQueueEnabled) {
        return null;
      }
      if (visibility?.suppressedBgIds.has(id)) return null;
      const bgDetail = backgroundBridge?.getDetail(id) ?? null;
      if (bgDetail) {
        if (visibility) {
          // The same one-to-one pairing the summaries use, so the detail shows the same run.
          const matched = visibility.liveCernoForBg(id);
          if (matched) {
            return {
              ...bgDetail,
              ...(matched.cerno ? { cerno: matched.cerno } : {}),
              ...(!bgDetail.pidStats && matched.pidStats ? { pidStats: matched.pidStats } : {}),
            };
          }
        }
        return delegateHealth.attachDetail(bgDetail);
      }
      const ship = shipJobs.get(id);
      if (!ship) return null;
      const detail = (await shipBridge?.getDetailAsync(ship, signal)) ?? {
        id: ship.id,
        revision: ship.revision,
        series: [],
        logTail: [],
      };
      return attachShipJobCernoDetail(detail, ship, liveShipCerno(id));
    },

    async cancelJob(id, signal) {
      await ensureLoaded();
      if (id.startsWith("ship:")) {
        if (!shipQueueEnabled) return { ok: false, error: "Ship Queue plugin is disabled" };
        const num = id.slice("ship:".length);
        if (!/^[0-9]{1,16}$/.test(num)) return { ok: false, error: "Invalid Ship Queue job id" };
        const res = await cancelShipQueueJob(num, signal);
        return { ok: res.ok, ...(res.error ? { error: res.error } : {}) };
      }
      if (id.startsWith("cerno:")) {
        return cernoBridge && cernoEnabled && visibility?.visibleCernoIds.has(id)
          ? cernoBridge.cancelJob(id)
          : { ok: false, error: `Unknown job id "${id}"` };
      }
      if (backgroundBridge) {
        return backgroundBridge.cancelJob(id);
      }
      return { ok: false, error: `Unknown job id "${id}"` };
    },

    createEventsStream(signal, streamOptions) {
      return broadcaster.createStream(signal, streamOptions);
    },

    setDefaultStallMinutes(minutes: number) {
      backgroundBridge?.setDefaultStallMinutes(minutes);
      delegateHealth.setStallThresholdMs(minutes * 60_000);
    },

    setCernoEnabled(enabled: boolean) {
      if (cernoEnabled === enabled) return;
      cernoEnabled = enabled;
      if (!cernoBridge) return;
      if (!enabled) {
        const removedIds = cernoBridge.clear();
        visibility?.sync(undefined, removedIds);
      } else if (broadcaster.subscriberCount > 0) {
        cernoBridge.start();
      }
    },

    setShipQueueEnabled(enabled: boolean) {
      if (shipQueueEnabled === enabled) return;
      shipQueueEnabled = enabled;
      if (!shipBridge) return;
      if (!enabled) {
        shipBridge.stop();
        const removedIds = [...shipJobs.keys()];
        shipJobs.clear();
        queueMeta = {};
        lastShipRefreshAtMs = 0;
        for (const id of removedIds) broadcaster.markRemoved(id);
        broadcaster.markMetaDirty();
        teardownGrace.schedule();
      } else if (broadcaster.subscriberCount > 0) {
        shipBridge.start();
      }
    },

    async applyProcessTable(rows) {
      if (!cernoBridge && !backgroundBridge) return;
      const seq = ++processTableSeq;
      if (cernoBridge && cernoEnabled) await cernoBridge.ensureObservedTicksFresh();
      if (seq !== processTableSeq) return;
      const dirtyIds = await syncJobProcessTable({
        rows,
        localHostname: cernoHostname,
        isStale: () => seq !== processTableSeq,
        cernoSummaries: () => readVisibleCernoSummaries(true),
        backgroundSummaries: () =>
          (backgroundBridge?.listSummaries() ?? []).filter(
            (s) => !visibility?.suppressedBgIds.has(s.id),
          ),
        backgroundCommand: (id) => backgroundBridge?.getCommand(id),
        cernoRootsByBg: () =>
          cernoBridge && visibility
            ? visibility.liveCernoRootsByBg(indexCernoCandidates(cernoBridge.listMatchCandidates()))
            : new Map(),
        observedCernoStartTicks: (pid) => cernoBridge?.observedStartTicks(pid) ?? null,
        delegateHealth,
        loads,
      });
      for (const id of dirtyIds) broadcaster.markDirty(id, false);
    },

    async dispose() {
      teardownGrace.markBridgesStopped();
      shipBridge?.stop();
      await worktreeDetacher?.dispose();
      cernoBridge?.dispose();
      broadcaster.closeAll();
      await backgroundBridge?.dispose();
    },
  };
}

export const layer = Layer.effect(
  JobRegistry,
  Effect.gen(function* () {
    const registry = makeJobRegistry(yield* buildJobRegistryLayerOptions);
    yield* observePluginFlag(
      (s) => s.plugins.cerno.enabled && s.plugins.cerno.trackLiveWatchers,
      (enabled) => registry.setCernoEnabled(enabled),
    );
    yield* observePluginFlag(
      (s) => s.plugins.shipQueue.enabled,
      (enabled) => registry.setShipQueueEnabled(enabled),
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => registry.dispose()));
    return registry;
  }),
);

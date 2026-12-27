// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Ship Queue adapter feeding JobRegistry with zero polling when idle.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { getShipQueueStatus } from "../ShipQueueEventStream.ts";
import type { ExecJsonResult } from "../CliProcessExec.ts";
import {
  adaptShipQueueJob,
  isLiveShipState,
  readShipJobLogFacts,
  shipSummaryId,
  type ShipJobLogFacts,
} from "./shipQueueJobAdapter.ts";
import { statShipJobLog } from "./shipQueueJobLogFile.ts";
import { readShipJobLogTail } from "./shipQueueLogTail.ts";
import type { JobDetail, JobSummary, JobsQueueMeta } from "./types.ts";

export interface ShipQueueBridgeUpdate {
  readonly jobs: ReadonlyMap<string, JobSummary>;
  readonly changedIds: ReadonlyArray<string>;
  readonly urgentChangedIds?: ReadonlyArray<string> | undefined;
  readonly removedIds: ReadonlyArray<string>;
  readonly queueMeta: JobsQueueMeta;
  readonly queueMetaChanged: boolean;
}

export interface RemoteShipJobDetailSource {
  readonly isRemoteConfigured: () => Promise<boolean>;
  readonly fetchDetail: (
    jobId: string,
    live: boolean,
    signal?: AbortSignal,
  ) => Promise<
    | { readonly mode: "local" }
    | {
        readonly mode: "remote";
        readonly logState: "attached" | "no_output" | "unreadable";
        readonly logTail: ReadonlyArray<string>;
      }
  >;
}

const EMPTY_REMOTE_LOG_FACTS: ShipJobLogFacts = {
  stage: "",
  hasPostMerge: false,
  signature: "",
};

export class ShipQueueBridge {
  private readonly hostname = NodeOS.hostname();
  private readonly onUpdate: (update: ShipQueueBridgeUpdate) => void;
  private readonly remoteDetail: RemoteShipJobDetailSource | undefined;
  private readonly readStatus: (options?: {
    readonly fresh?: boolean | undefined;
  }) => Promise<ExecJsonResult>;
  private readonly watchers = new Map<
    string,
    { readonly watcher: NodeFS.FSWatcher; readonly dev: number; readonly ino: number }
  >();
  private readonly current = new Map<
    string,
    {
      readonly recordFp: string;
      readonly summaryFp: string;
      readonly fp: string;
      readonly summary: JobSummary;
    }
  >();
  private queueMeta: JobsQueueMeta = {};
  private queueMetaFp = "";
  private jobsRootDir = "";
  private lastStatusRecord: Record<string, unknown> | null = null;
  private running = false;
  private hydratedOnce = false;
  private runGeneration = 0;
  private remoteLiveTick = 0;
  private initialRefreshPromise: Promise<void> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    onUpdate: (update: ShipQueueBridgeUpdate) => void,
    options?: {
      readonly remoteDetail?: RemoteShipJobDetailSource | undefined;
      readonly readStatus?: (options?: {
        readonly fresh?: boolean | undefined;
      }) => Promise<ExecJsonResult>;
    },
  ) {
    this.onUpdate = onUpdate;
    this.remoteDetail = options?.remoteDetail;
    this.readStatus = options?.readStatus ?? getShipQueueStatus;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const gen = ++this.runGeneration;
    const armWatchersAndPoll = () => {
      if (!this.running || this.runGeneration !== gen) return;
      if (this.lastStatusRecord) {
        this.syncWatchers(this.lastStatusRecord);
      }
      if (this.pollTimer !== null) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
      const pollMs = this.watchers.size > 0 ? 60_000 : 10_000;
      this.pollTimer = setInterval(() => {
        void this.refresh(false);
      }, pollMs);
      this.pollTimer.unref();
    };
    const initial = (this.hydratedOnce ? Promise.resolve() : this.refresh(false)).then(
      armWatchersAndPoll,
    );
    this.initialRefreshPromise = initial.finally(() => {
      if (this.initialRefreshPromise === initial) this.initialRefreshPromise = null;
    });
  }

  ensureHydrated(): Promise<void> {
    if (this.hydratedOnce) return Promise.resolve();
    if (this.initialRefreshPromise) return this.initialRefreshPromise;
    const req = this.refresh(true);
    this.initialRefreshPromise = req.finally(() => {
      if (this.initialRefreshPromise === req) this.initialRefreshPromise = null;
    });
    return this.initialRefreshPromise;
  }

  stop(): void {
    if (!this.running && !this.hydratedOnce && this.current.size === 0) return;
    this.running = false;
    this.hydratedOnce = false;
    this.lastStatusRecord = null;
    this.runGeneration += 1;
    this.initialRefreshPromise = null;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const entry of this.watchers.values()) {
      try {
        entry.watcher.close();
      } catch {
        // ignore
      }
    }
    this.watchers.clear();
    this.current.clear();
    this.queueMeta = {};
    this.queueMetaFp = "";
  }

  /** Async log-tail reader that fetches from a configured remote ship-queue controller without falling back to unrelated local jobs. */
  async getDetailAsync(summary: JobSummary, signal?: AbortSignal): Promise<JobDetail> {
    if (signal?.aborted) {
      return {
        id: summary.id,
        revision: summary.revision,
        logState: "unreadable",
        series: [],
        logTail: [],
      };
    }
    const rawId = summary.id.startsWith("ship:") ? summary.id.slice("ship:".length) : "";
    if (rawId && this.remoteDetail) {
      let remoteConfigured = false;
      try {
        remoteConfigured = await this.remoteDetail.isRemoteConfigured();
        if (remoteConfigured) {
          const remote = await this.remoteDetail.fetchDetail(
            rawId,
            isLiveShipState(summary.state),
            signal,
          );
          if (remote.mode === "remote") {
            return {
              id: summary.id,
              revision: summary.revision,
              logState: remote.logState,
              series: [],
              logTail: [...remote.logTail],
            };
          }
        }
      } catch {
        if (signal?.aborted || remoteConfigured) {
          return {
            id: summary.id,
            revision: summary.revision,
            logState: "unreadable",
            series: [],
            logTail: [],
          };
        }
      }
    }
    return this.getDetail(summary);
  }

  /** The job's redacted log tail for the Ship Queue log modal (including live CI output when running). */
  getDetail(summary: JobSummary): JobDetail {
    const rawId = summary.id.startsWith("ship:") ? summary.id.slice("ship:".length) : "";
    const tail = readShipJobLogTail(statShipJobLog(this.jobsRootDir, rawId));
    const liveTail = isLiveShipState(summary.state)
      ? readShipJobLogTail(statShipJobLog(this.jobsRootDir, rawId, "ci-live.log"))
      : null;
    const combined =
      liveTail && liveTail.length > 0
        ? [
            ...(tail ?? []),
            "--- live CI output ---",
            ...liveTail.map((l) => (l.startsWith("  ") ? l : `  ${l}`)),
          ]
        : tail;
    return {
      id: summary.id,
      revision: summary.revision,
      logState: combined === null ? "unreadable" : combined.length > 0 ? "attached" : "no_output",
      series: [],
      logTail: combined ?? [],
    };
  }

  getSnapshot(): {
    readonly jobs: ReadonlyMap<string, JobSummary>;
    readonly queueMeta: JobsQueueMeta;
  } {
    const jobs = new Map<string, JobSummary>();
    for (const [id, entry] of this.current) {
      jobs.set(id, entry.summary);
    }
    return { jobs, queueMeta: this.queueMeta };
  }

  async refresh(allowWhenStopped = false, fresh = false): Promise<void> {
    const [res, remoteConfigured] = await Promise.all([
      this.readStatus({ fresh }),
      this.remoteDetail ? this.remoteDetail.isRemoteConfigured().catch(() => false) : false,
    ]);
    if (!allowWhenStopped && !this.running) return;
    if (!res.ok || !res.data || typeof res.data !== "object") {
      const errMsg = res.error || "ship-queue unavailable";
      const nextMeta: JobsQueueMeta = { ...this.queueMeta, error: errMsg };
      const nextFp = JSON.stringify(nextMeta);
      if (nextFp !== this.queueMetaFp) {
        this.queueMeta = nextMeta;
        this.queueMetaFp = nextFp;
        const jobs = new Map<string, JobSummary>();
        for (const [id, entry] of this.current) jobs.set(id, entry.summary);
        this.onUpdate({
          jobs,
          changedIds: [],
          removedIds: [],
          queueMeta: this.queueMeta,
          queueMetaChanged: true,
        });
      }
      return;
    }
    const record = res.data as Record<string, unknown>;
    this.hydratedOnce = true;
    this.lastStatusRecord = record;
    const qroot =
      typeof record.queue_root === "string" && record.queue_root ? record.queue_root : undefined;
    if (!remoteConfigured) {
      if (qroot) {
        this.jobsRootDir = NodePath.join(qroot, "jobs");
      } else if (!this.jobsRootDir) {
        this.jobsRootDir = NodePath.join(NodeOS.homedir(), ".local", "share", "ship-queue", "jobs");
      }
      if (this.running) {
        this.syncWatchers(record);
      }
    } else if (this.watchers.size > 0) {
      for (const entry of this.watchers.values()) {
        try {
          entry.watcher.close();
        } catch {
          // ignore
        }
      }
      this.watchers.clear();
    }

    const nextMeta: JobsQueueMeta = {
      ...(qroot ? { queueRoot: qroot } : {}),
      ...(typeof record.open_count === "number" ? { openCount: record.open_count } : {}),
      ...(typeof record.total_count === "number" ? { totalCount: record.total_count } : {}),
      ...(typeof record.upgrade_pending === "string"
        ? { upgradePending: record.upgrade_pending }
        : {}),
    };
    const nextMetaFp = JSON.stringify(nextMeta);
    const queueMetaChanged = nextMetaFp !== this.queueMetaFp;
    if (queueMetaChanged) {
      this.queueMeta = nextMeta;
      this.queueMetaFp = nextMetaFp;
    }

    const rawJobs = Array.isArray(record.jobs) ? record.jobs : [];
    const seen = new Set<string>();
    const changedIds: string[] = [];
    const urgentChangedIds: string[] = [];
    for (const item of rawJobs) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const recordFp = JSON.stringify(rec);
      const knownId = shipSummaryId(rec);
      const known = this.current.get(knownId);
      // An ended job whose record has not changed needs no log reads at all.
      if (known && known.recordFp === recordFp && !isLiveShipState(known.summary.state)) {
        seen.add(knownId);
        continue;
      }
      // Log growth bumps the revision for an open log viewer without forcing urgent table churn.
      const facts = remoteConfigured
        ? EMPTY_REMOTE_LOG_FACTS
        : readShipJobLogFacts(rec, this.jobsRootDir);
      const probe = adaptShipQueueJob(rec, this.hostname, 1, facts);
      if (!probe) continue;
      const summaryFp = `${recordFp}\0${probe.phaseLabel}\0${String((probe.shipJob as { stage?: unknown } | undefined)?.stage ?? "")}`;
      const liveSig = remoteConfigured
        ? isLiveShipState(probe.state)
          ? `remote:${(this.remoteLiveTick += 1)}`
          : ""
        : facts.signature;
      const fp = `${summaryFp}\0${liveSig}`;
      seen.add(probe.id);
      const existing = this.current.get(probe.id);
      if (existing && existing.fp === fp) continue;
      const nextRev = existing ? existing.summary.revision + 1 : 1;
      const summary = { ...probe, revision: nextRev };
      this.current.set(probe.id, { recordFp, summaryFp, fp, summary });
      changedIds.push(probe.id);
      if (!existing || existing.summaryFp !== summaryFp) {
        urgentChangedIds.push(probe.id);
      }
    }

    const removedIds: string[] = [];
    for (const existingId of this.current.keys()) {
      if (!seen.has(existingId)) {
        this.current.delete(existingId);
        removedIds.push(existingId);
      }
    }

    if (changedIds.length > 0 || removedIds.length > 0 || queueMetaChanged) {
      const jobs = new Map<string, JobSummary>();
      for (const [id, entry] of this.current) {
        jobs.set(id, entry.summary);
      }
      this.onUpdate({
        jobs,
        changedIds,
        urgentChangedIds,
        removedIds,
        queueMeta: this.queueMeta,
        queueMetaChanged,
      });
    }
  }

  private scheduleRefresh = (): void => {
    if (!this.running || this.debounceTimer !== null) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.refresh(false, true);
    }, 300);
    this.debounceTimer.unref();
  };

  private watchDir(dir: string): void {
    if (!this.running) return;
    try {
      const st = NodeFS.lstatSync(dir);
      if (!st.isDirectory()) return;
      const existing = this.watchers.get(dir);
      if (existing) {
        if (existing.dev === st.dev && existing.ino === st.ino) return;
        try {
          existing.watcher.close();
        } catch {
          // ignore
        }
        this.watchers.delete(dir);
      }
      const w = NodeFS.watch(dir, { persistent: false }, this.scheduleRefresh);
      w.on("error", () => {
        try {
          w.close();
        } catch {
          // ignore
        }
        if (this.watchers.get(dir)?.watcher === w) this.watchers.delete(dir);
      });
      this.watchers.set(dir, { watcher: w, dev: st.dev, ino: st.ino });
    } catch {
      // ignore unwatched dir
    }
  }

  private syncWatchers(record: Record<string, unknown>): void {
    if (!this.running || !this.jobsRootDir) return;
    const desired = new Set<string>([this.jobsRootDir, NodePath.join(this.jobsRootDir, "open")]);
    const jobs = Array.isArray(record.jobs) ? record.jobs : [];
    let added = 0;
    for (const item of jobs) {
      if (added >= 64) break;
      if (!item || typeof item !== "object") continue;
      const job = item as Record<string, unknown>;
      const id = typeof job.id === "string" ? job.id : "";
      const state = typeof job.state === "string" ? job.state.toLowerCase() : "";
      if (!/^[0-9A-Za-z._-]{1,64}$/.test(id)) continue;
      if (state === "done" || state === "failed" || state === "cancelled") continue;
      desired.add(NodePath.join(this.jobsRootDir, id));
      added += 1;
    }
    for (const [dir, entry] of this.watchers.entries()) {
      if (!desired.has(dir)) {
        try {
          entry.watcher.close();
        } catch {
          // ignore
        }
        this.watchers.delete(dir);
      }
    }
    for (const dir of desired) {
      this.watchDir(dir);
    }
  }
}

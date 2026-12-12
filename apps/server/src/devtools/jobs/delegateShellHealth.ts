// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Stateful process-table health and idle/freeze tracker for long agent shell commands not run under cerno watch.
import * as NodeFSP from "node:fs/promises";

import { readProcStartTicks, resolveThreadIdForPid } from "./cernoSnapshotReader.ts";
import {
  buildDelegateVerdict,
  collectSubtreeRows,
  commandPrefixesMatch,
  findDelegateShellRoots,
  isDelegateWrapperRow,
} from "./delegateShellMatch.ts";
import {
  aggregateProcessTree,
  collectJobLoadTargets,
  indexProcessTable,
  keepUnreusedRoots,
  type JobProcessLoadTracker,
  type ProcessTableRow,
  type ProcessTreeIndex,
} from "./jobProcessLoad.ts";
import {
  isTerminalJobState,
  type JobCernoVerdict,
  type JobDetail,
  type JobPidStats,
  type JobSummary,
} from "./types.ts";

const ACTIVE_CPU_PCT = 0.5;
const DEFAULT_IDLE_THRESHOLD_MS = 120_000;
const DEFAULT_STALL_THRESHOLD_MS = 15 * 60_000;
const HEALTH_STALE_AFTER_MS = 90_000;

export interface DelegateBgEntry {
  readonly id: string;
  readonly state: JobSummary["state"];
  readonly host: string;
  readonly threadId?: string | undefined;
  readonly command?: string | undefined;
  readonly startedAtMs: number;
}

export interface DelegateShellHealthOptions {
  readonly platform?: NodeJS.Platform | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly idleThresholdMs?: number | undefined;
  readonly stallThresholdMs?: number | undefined;
  readonly readProcStartTicks?: ((pid: number) => Promise<number | null>) | undefined;
  readonly readProcCpuTicks?: ((pid: number) => Promise<number | null>) | undefined;
  readonly resolveThreadId?: ((pid: number) => Promise<string | undefined>) | undefined;
}

interface TrackedDelegateState {
  readonly rootKey: string;
  readonly lastCpuTicksByPid: ReadonlyMap<number, number> | null;
  readonly idleSinceMs: number | null;
  readonly semanticKey: string;
  readonly verdict: JobCernoVerdict;
  readonly pidStats: JobPidStats;
}

interface DelegateCandidate {
  readonly row: ProcessTableRow;
  readonly innerCommand: string;
  readonly startTicks: number | null;
  readonly threadId: string | undefined;
}

async function readLinuxProcCpuTicks(pid: number): Promise<number | null> {
  try {
    const text = await NodeFSP.readFile(`/proc/${pid}/stat`, "utf8");
    const rp = text.lastIndexOf(")");
    if (rp < 0) return null;
    const fields = text
      .slice(rp + 2)
      .trim()
      .split(/\s+/u);
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
    return utime + stime;
  } catch {
    return null;
  }
}

function byStartOrder(a: number, b: number): number {
  const ka = Number.isFinite(a) ? a : Number.POSITIVE_INFINITY;
  const kb = Number.isFinite(b) ? b : Number.POSITIVE_INFINITY;
  return ka - kb;
}

function didCpuTicksAdvance(
  prev: ReadonlyMap<number, number>,
  cur: ReadonlyMap<number, number>,
): boolean {
  for (const [pid, ticks] of cur) {
    const prevTicks = prev.get(pid);
    if (prevTicks === undefined) {
      if (ticks > 0) return true;
    } else if (ticks > prevTicks) {
      return true;
    }
  }
  return false;
}

/**
 * Matches live local background shell commands (that have no `cerno watch` pairing)
 * against `cerno-bash-delegate` / shell process trees in the host process table,
 * supplying their root PID for load tracking and a process-grounded health/idle verdict.
 */
export class DelegateShellHealthTracker {
  private readonly platform: NodeJS.Platform;
  private readonly nowMs: () => number;
  private readonly idleThresholdMs: number;
  private stallThresholdMs: number;
  private readonly readProcStartTicksFn: (pid: number) => Promise<number | null>;
  private readonly readProcCpuTicksFn: (pid: number) => Promise<number | null>;
  private readonly resolveThreadIdFn: (pid: number) => Promise<string | undefined>;

  private tracked = new Map<string, TrackedDelegateState>();
  private observedTicks = new Map<number, number | null>();
  private readonly threadIdCache = new Map<string, string | null>();
  private sampledAtMs: number | null = null;

  constructor(options: DelegateShellHealthOptions = {}) {
    this.platform = options.platform ?? "linux";
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.idleThresholdMs = Math.max(1_000, options.idleThresholdMs ?? DEFAULT_IDLE_THRESHOLD_MS);
    this.stallThresholdMs = Math.max(
      this.idleThresholdMs,
      options.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS,
    );
    this.readProcStartTicksFn =
      options.readProcStartTicks ?? ((pid) => readProcStartTicks(pid, this.platform));
    this.readProcCpuTicksFn =
      options.readProcCpuTicks ??
      (this.platform === "linux" ? readLinuxProcCpuTicks : async () => null);
    this.resolveThreadIdFn =
      options.resolveThreadId ?? ((pid) => resolveThreadIdForPid(pid, this.platform));
  }

  private async lookupThreadId(
    pid: number,
    startTicks: number | null,
  ): Promise<string | undefined> {
    const cacheKey = `${pid}:${startTicks ?? 0}`;
    const cached = this.threadIdCache.get(cacheKey);
    if (cached !== undefined) return cached ?? undefined;
    const resolved = (await this.resolveThreadIdFn(pid)) ?? null;
    this.threadIdCache.set(cacheKey, resolved);
    if (this.threadIdCache.size > 256) {
      const first = this.threadIdCache.keys().next().value;
      if (first !== undefined) this.threadIdCache.delete(first);
    }
    return resolved ?? undefined;
  }

  setStallThresholdMs(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) {
      this.stallThresholdMs = Math.max(this.idleThresholdMs, ms);
    }
  }

  observedStartTicks(pid: number): number | null {
    if (this.sampledAtMs === null || this.nowMs() - this.sampledAtMs > HEALTH_STALE_AFTER_MS) {
      return null;
    }
    return this.observedTicks.get(pid) ?? null;
  }

  remove(jobId: string): void {
    this.tracked.delete(jobId);
  }

  async apply(input: {
    readonly rows: ReadonlyArray<ProcessTableRow>;
    readonly localHostname: string;
    readonly backgroundEntries: ReadonlyArray<DelegateBgEntry>;
    readonly cernoPairedBgIds: ReadonlySet<string>;
    readonly liveCernoPids: ReadonlySet<number>;
  }): Promise<{
    readonly rootsByBg: ReadonlyMap<
      string,
      { readonly pid: number; readonly startTicks: number | null }
    >;
    readonly changedIds: ReadonlyArray<string>;
  }> {
    const now = this.nowMs();
    const index = indexProcessTable(input.rows);
    const eligibleBg = input.backgroundEntries
      .filter(
        (bg) =>
          !isTerminalJobState(bg.state) &&
          bg.host === input.localHostname &&
          !input.cernoPairedBgIds.has(bg.id) &&
          Boolean(bg.threadId) &&
          Boolean(bg.command),
      )
      .toSorted((a, b) => byStartOrder(a.startedAtMs, b.startedAtMs));

    const rootsByBg = new Map<
      string,
      { readonly pid: number; readonly startTicks: number | null }
    >();
    const nextTracked = new Map<string, TrackedDelegateState>();
    const nextObserved = new Map<number, number | null>();

    if (eligibleBg.length > 0) {
      const candidateRows = findDelegateShellRoots(input.rows, index, input.liveCernoPids);
      const candidates: DelegateCandidate[] = await Promise.all(
        candidateRows.map(async ({ row, innerCommand }) => {
          const startTicks = await this.readProcStartTicksFn(row.pid);
          return {
            row,
            innerCommand,
            startTicks,
            threadId: await this.lookupThreadId(row.pid, startTicks),
          };
        }),
      );
      candidates.sort((a, b) => {
        if (a.startTicks !== null && b.startTicks !== null && a.startTicks !== b.startTicks) {
          return a.startTicks - b.startTicks;
        }
        const ageA = a.row.ageSeconds ?? 0;
        const ageB = b.row.ageSeconds ?? 0;
        if (ageA !== ageB) return ageB - ageA;
        return a.row.pid - b.row.pid;
      });

      const candidatesByThread = new Map<
        string,
        Array<{ readonly cand: DelegateCandidate; readonly candOrder: number }>
      >();
      const untaggedCandidates: Array<{
        readonly cand: DelegateCandidate;
        readonly candOrder: number;
      }> = [];
      for (let candOrder = 0; candOrder < candidates.length; candOrder += 1) {
        const cand = candidates[candOrder]!;
        if (cand.threadId !== undefined) {
          let bucket = candidatesByThread.get(cand.threadId);
          if (!bucket) {
            bucket = [];
            candidatesByThread.set(cand.threadId, bucket);
          }
          bucket.push({ cand, candOrder });
        } else if (this.platform !== "linux") {
          // On non-Linux hosts /proc/<pid>/environ is unavailable, so allow ps-based pairing by command + start time.
          untaggedCandidates.push({ cand, candOrder });
        }
      }

      const pairs: Array<{
        readonly bg: DelegateBgEntry;
        readonly cand: DelegateCandidate;
        readonly bgOrder: number;
        readonly candOrder: number;
        readonly deltaMs: number;
      }> = [];
      for (let bgOrder = 0; bgOrder < eligibleBg.length; bgOrder += 1) {
        const bg = eligibleBg[bgOrder]!;
        const threadBucket = bg.threadId ? candidatesByThread.get(bg.threadId) : undefined;
        const candidateLists =
          this.platform !== "linux" && untaggedCandidates.length > 0
            ? threadBucket
              ? [threadBucket, untaggedCandidates]
              : [untaggedCandidates]
            : threadBucket
              ? [threadBucket]
              : [];
        for (const list of candidateLists) {
          for (const { cand, candOrder } of list) {
            if (!commandPrefixesMatch(cand.innerCommand, bg.command!)) continue;
            const deltaMs =
              cand.row.ageSeconds !== undefined && Number.isFinite(bg.startedAtMs)
                ? Math.abs(now - cand.row.ageSeconds * 1_000 - bg.startedAtMs)
                : Number.POSITIVE_INFINITY;
            pairs.push({ bg, cand, bgOrder, candOrder, deltaMs });
          }
        }
      }
      pairs.sort((a, b) => {
        if (a.deltaMs !== b.deltaMs) return a.deltaMs - b.deltaMs;
        if (a.bgOrder !== b.bgOrder) return a.bgOrder - b.bgOrder;
        return a.candOrder - b.candOrder;
      });

      const pairedBgIds = new Set<string>();
      const pairedPids = new Set<number>();
      for (const { bg, cand } of pairs) {
        if (pairedBgIds.has(bg.id) || pairedPids.has(cand.row.pid)) continue;
        pairedBgIds.add(bg.id);
        pairedPids.add(cand.row.pid);
        rootsByBg.set(bg.id, { pid: cand.row.pid, startTicks: cand.startTicks });
        nextObserved.set(cand.row.pid, cand.startTicks);

        const subtree = collectSubtreeRows(index, cand.row.pid);
        const state = await this.evaluateSubtree(bg.id, cand, subtree, index, now);
        nextTracked.set(bg.id, state);
      }
    }

    const changedIds: string[] = [];
    for (const [id, next] of nextTracked) {
      const prev = this.tracked.get(id);
      if (!prev || prev.semanticKey !== next.semanticKey) changedIds.push(id);
    }
    for (const id of this.tracked.keys()) {
      if (!nextTracked.has(id)) changedIds.push(id);
    }

    this.tracked = nextTracked;
    this.observedTicks = nextObserved;
    this.sampledAtMs = now;
    return { rootsByBg, changedIds };
  }

  private async evaluateSubtree(
    jobId: string,
    cand: DelegateCandidate,
    subtree: ReadonlyArray<ProcessTableRow>,
    index: ProcessTreeIndex,
    now: number,
  ): Promise<TrackedDelegateState> {
    const rootKey = `${cand.row.pid}:${cand.startTicks ?? "none"}`;
    const prev = this.tracked.get(jobId);
    const sameRoot = prev?.rootKey === rootKey;

    const workerRows = subtree.filter((r) => !isDelegateWrapperRow(r));
    const measuredRows = workerRows.length > 0 ? workerRows : subtree;

    const cpuTickEntries = await Promise.all(
      measuredRows.map(async (r) => [r.pid, await this.readProcCpuTicksFn(r.pid)] as const),
    );
    const curCpuTicksByPid = new Map<number, number>();
    for (const [pid, ticks] of cpuTickEntries) {
      if (ticks !== null) curCpuTicksByPid.set(pid, ticks);
    }
    const hasTicks = curCpuTicksByPid.size > 0;

    const workerCpuPct = measuredRows.reduce((sum, r) => sum + r.cpuPct, 0);
    const anyRunning = measuredRows.some((r) => (r.state ?? "").startsWith("R"));
    const allStopped =
      measuredRows.length > 0 &&
      measuredRows.every((r) => {
        const st = r.state ?? "";
        return st.startsWith("T") || st.startsWith("t");
      });
    const anyUninterruptible = measuredRows.some((r) => (r.state ?? "").startsWith("D"));

    const cpuActive =
      sameRoot && prev.lastCpuTicksByPid !== null && hasTicks
        ? didCpuTicksAdvance(prev.lastCpuTicksByPid, curCpuTicksByPid) || anyRunning
        : anyRunning || workerCpuPct >= ACTIVE_CPU_PCT;

    const idleSinceMs = cpuActive ? null : ((sameRoot ? prev.idleSinceMs : null) ?? now);
    const idleMs = idleSinceMs !== null ? Math.max(0, now - idleSinceMs) : 0;

    const load = aggregateProcessTree(index, cand.row.pid);
    const { verdict, semanticKey } = buildDelegateVerdict({
      now,
      cpuActive,
      workerCpuPct,
      idleMs,
      idleThresholdMs: this.idleThresholdMs,
      stallThresholdMs: this.stallThresholdMs,
      allStopped,
      anyUninterruptible,
      processCount: load?.processCount ?? subtree.length,
    });

    const pidStats: JobPidStats = {
      pid: cand.row.pid,
      alive: true,
      ...(load && load.memBytes > 0 ? { rssBytes: load.memBytes } : {}),
    };

    return {
      rootKey,
      lastCpuTicksByPid: hasTicks ? curCpuTicksByPid : null,
      idleSinceMs,
      semanticKey,
      verdict,
      pidStats,
    };
  }

  attach(summary: JobSummary): JobSummary {
    if (summary.cerno || isTerminalJobState(summary.state)) return summary;
    if (this.sampledAtMs === null || this.nowMs() - this.sampledAtMs > HEALTH_STALE_AFTER_MS) {
      return summary;
    }
    const entry = this.tracked.get(summary.id);
    return entry ? { ...summary, cerno: entry.verdict } : summary;
  }

  attachDetail(detail: JobDetail): JobDetail {
    if (this.sampledAtMs === null || this.nowMs() - this.sampledAtMs > HEALTH_STALE_AFTER_MS) {
      return detail;
    }
    const entry = this.tracked.get(detail.id);
    if (!entry) return detail;
    return {
      ...detail,
      ...(!detail.cerno ? { cerno: entry.verdict } : {}),
      ...(!detail.pidStats ? { pidStats: entry.pidStats } : {}),
    };
  }
}

/**
 * Coordinates one host process-table snapshot across cerno-paired jobs, delegate-shell jobs,
 * PID-reuse checks, and process-tree CPU/memory load aggregation.
 */
export async function syncJobProcessTable(input: {
  readonly rows: ReadonlyArray<ProcessTableRow>;
  readonly localHostname: string;
  readonly isStale: () => boolean;
  readonly cernoSummaries: () => ReadonlyArray<JobSummary>;
  readonly backgroundSummaries: () => ReadonlyArray<JobSummary>;
  readonly backgroundCommand: (id: string) => string | undefined;
  readonly cernoRootsByBg: () => ReadonlyMap<
    string,
    { readonly pid: number; readonly startTicks: number | null }
  >;
  readonly observedCernoStartTicks: (pid: number) => number | null;
  readonly delegateHealth: DelegateShellHealthTracker;
  readonly loads: JobProcessLoadTracker;
}): Promise<ReadonlyArray<string>> {
  const cernoSummaries = input.cernoSummaries();
  const backgroundSummaries = input.backgroundSummaries();
  const cernoRoots = input.cernoRootsByBg();
  const liveCernoPids = new Set<number>();
  for (const s of cernoSummaries) {
    if (!isTerminalJobState(s.state) && s.pidStats?.alive) liveCernoPids.add(s.pidStats.pid);
  }
  for (const r of cernoRoots.values()) liveCernoPids.add(r.pid);

  const cernoPairedBgIds = new Set(cernoRoots.keys());
  const bgEntries: DelegateBgEntry[] = [];
  for (const s of backgroundSummaries) {
    if (
      isTerminalJobState(s.state) ||
      s.binding.host !== input.localHostname ||
      cernoPairedBgIds.has(s.id) ||
      !s.binding.threadId
    ) {
      continue;
    }
    const command = input.backgroundCommand(s.id);
    if (!command) continue;
    bgEntries.push({
      id: s.id,
      state: s.state,
      host: s.binding.host,
      threadId: s.binding.threadId,
      command,
      startedAtMs: Date.parse(s.timing.startedAt),
    });
  }

  const delegateResult = await input.delegateHealth.apply({
    rows: input.rows,
    localHostname: input.localHostname,
    backgroundEntries: bgEntries,
    cernoPairedBgIds,
    liveCernoPids,
  });
  if (input.isStale()) return [];

  const targets = collectJobLoadTargets({
    localHostname: input.localHostname,
    cernoSummaries,
    backgroundSummaries,
    rootForBackgroundJob: (id) => cernoRoots.get(id) ?? delegateResult.rootsByBg.get(id),
  });
  const live = await keepUnreusedRoots(
    targets,
    (pid) => input.observedCernoStartTicks(pid) ?? input.delegateHealth.observedStartTicks(pid),
  );
  if (input.isStale()) return [];

  const dirty = new Set<string>(delegateResult.changedIds);
  for (const id of input.loads.apply(input.rows, live)) dirty.add(id);
  return [...dirty];
}

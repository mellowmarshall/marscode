// oxlint-disable effecttsgo/node-builtin-import -- Real process-table tests for delegate shell health, load, and idle detection (#138).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShellSnapshot,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

import {
  agentWatchCommand,
  DELEGATE_FIXTURE as F,
  delegateProcessTable,
  procReaders,
  toPsRows,
  type FixtureProcess,
} from "./cernoDelegateProcessTable.testFixtures.ts";
import { extractShellInnerCommand } from "./delegateShellMatch.ts";
import { makeJobRegistry } from "./JobRegistry.ts";
import type { JobSummary } from "./types.ts";

const NOW_MS = 1_795_848_990_704;
const THREAD_ID = "thread-delegate-plain";
const PLAIN_CMD = "cd web && npx tsc --noEmit && node scripts/inspect.mjs sheet";
const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join("/tmp", prefix));
  NodeFS.chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const emptyShell: OrchestrationV2ThreadShellSnapshot = {
  schemaVersion: 1,
  snapshotSequence: 0,
  threads: [],
  archivedThreads: [],
};

function commandItemEvent(
  command: string,
  item: {
    readonly id: string;
    readonly startedAtMs: number;
    readonly threadId?: string;
  },
): OrchestrationV2DomainEvent {
  const threadId = item.threadId ?? THREAD_ID;
  const nowUtc = DateTime.makeUnsafe(item.startedAtMs);
  return {
    type: "turn-item.updated",
    threadId: ThreadId.make(threadId),
    occurredAt: nowUtc,
    payload: {
      id: TurnItemId.make(item.id),
      threadId: ThreadId.make(threadId),
      runId: "run:1",
      nodeId: "node:1",
      providerThreadId: "pt:1",
      providerTurnId: "turn:1",
      nativeItemRef: { driver: "antigravity", nativeId: item.id, strength: "strong" },
      parentItemId: null,
      ordinal: 1,
      type: "command_execution",
      driver: "antigravity",
      status: "running",
      title: "Ran command",
      input: command,
      output: null,
      exitCode: null,
      startedAt: nowUtc,
      completedAt: null,
      updatedAt: nowUtc,
    },
  } as unknown as OrchestrationV2DomainEvent;
}

function writeWatchSnapshot(dir: string, cwd: string, logPath: string): void {
  const payload = {
    schema_version: 1,
    pid: F.watchPid,
    child_pid: F.childPid,
    proc_start_ticks: F.watchStartTicks,
    started_at_ms: NOW_MS - 7_027,
    updated_at_ms: NOW_MS,
    elapsed_sec: 7.027,
    mode: "watch",
    engine: "cernibundus_c11_avx2_int8",
    cwd,
    command: "./run-suite.sh",
    log_path: logPath,
    outcome: "IN_PROGRESS",
    state: "HEALTHY",
    confidence: 0.92,
    prompt: false,
    hang_loop: false,
    server_ready: false,
    auth_required: false,
    cpu_active: true,
    alert: null,
    tail: "tick 1\n",
  };
  NodeFS.writeFileSync(NodePath.join(dir, `${F.watchPid}.json`), JSON.stringify(payload), "utf8");
}

function toPsRowsWithStates(
  table: ReadonlyArray<FixtureProcess>,
  stateOverrides: Readonly<Record<number, string>> = {},
) {
  return toPsRows(table).map((row) =>
    stateOverrides[row.pid] ? { ...row, state: stateOverrides[row.pid]! } : row,
  );
}

describe("extractShellInnerCommand", () => {
  it("extracts commands from cerno-bash-delegate and direct shell -c invocations", () => {
    expect(extractShellInnerCommand(`cerno-bash-delegate bash -c ${PLAIN_CMD}`)).toBe(PLAIN_CMD);
    expect(extractShellInnerCommand(`cerno-bash-delegate /bin/bash -lc pnpm test`)).toBe(
      "pnpm test",
    );
    expect(extractShellInnerCommand(`/usr/bin/bash -euo pipefail -c echo hello`)).toBe(
      "echo hello",
    );
    expect(extractShellInnerCommand("node scripts/inspect.mjs sheet")).toBeNull();
  });
});

describe("Delegate shell health and load (#138)", () => {
  it.live(
    "attaches health bar and load to a plain cerno-bash-delegate job, marks it idle after no CPU, and recovers on activity",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-delegate-plain-");
        const logPath = NodePath.join(dir, "watch.log");
        NodeFS.writeFileSync(logPath, "tick 1\n", "utf8");
        writeWatchSnapshot(dir, dir, logPath);

        let now = NOW_MS;
        let table: ReadonlyArray<FixtureProcess> = delegateProcessTable({
          threadId: THREAD_ID,
          logPath,
        }).map((p) => (p.pid === F.plainWorkerPid ? { ...p, cpuPct: 48.0 } : p));

        const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const registry = makeJobRegistry({
          enableShipBridge: false,
          cernoBridge: {
            snapshotDirs: [dir],
            localHostname: "workstation",
            expectedUid: null,
            nowMs: () => now,
            ...procReaders(table),
          },
          delegateHealth: {
            nowMs: () => now,
            idleThresholdMs: 60_000,
            stallThresholdMs: 180_000,
          },
          backgroundBridge: {
            localHostname: "workstation",
            commandDebounceMs: 10,
            isWorkspaceAllowed: async () => true,
            getShellSnapshot: async () => emptyShell,
            getRunningCommandsForThread: async () => [],
            streamDomainEvents: Stream.fromPubSub(events),
            subscribeCommandOutput: () => Stream.empty,
            stopThread: async () => ({ ok: true }),
          },
        });

        try {
          yield* Effect.promise(() => registry.listJobs());
          yield* PubSub.publish(
            events,
            commandItemEvent(agentWatchCommand(logPath), {
              id: "item-watch",
              startedAtMs: NOW_MS - 10_000,
            }),
          );
          yield* PubSub.publish(
            events,
            commandItemEvent(PLAIN_CMD, {
              id: "item-plain",
              startedAtMs: NOW_MS - 5_000,
            }),
          );
          const [watchBg, plainBg] = yield* Effect.promise(() =>
            vi.waitFor(async () => {
              const list = await registry.listJobs({ threadId: THREAD_ID });
              const bgJobs = list
                .filter((j) => j.id.startsWith("bg:"))
                .toSorted(
                  (a, b) => Date.parse(a.timing.startedAt) - Date.parse(b.timing.startedAt),
                );
              expect(bgJobs).toHaveLength(2);
              return bgJobs;
            }),
          );
          const watchId = watchBg!.id;
          const plainId = plainBg!.id;

          // Scan 1: plain delegate job is busy (48% CPU on worker).
          yield* Effect.promise(() => registry.applyProcessTable(toPsRows(table)));
          const jobs1 = yield* Effect.promise(() => registry.listJobs({ threadId: THREAD_ID }));
          const plain1 = jobs1.find((j) => j.id === plainId);
          const watch1 = jobs1.find((j) => j.id === watchId);

          // Real cerno watch job keeps its own verdict and load untouched.
          expect(watch1?.cerno?.confidence).toBeCloseTo(0.92, 2);
          expect(watch1?.load?.cpuPct).toBe(94);

          // Plain delegate shell job gets Healthy verdict and full subtree load.
          expect(plain1?.cerno).toMatchObject({
            state: "RUNNING",
            tone: "info",
            pips: 3,
            label: "Healthy",
            hangLoop: false,
          });
          expect(plain1?.load).toEqual({
            cpuPct: 48,
            memBytes: (6_300 + 3_800 + 90_000) * 1024,
            processCount: 3,
          });

          const detail1 = yield* Effect.promise(() => registry.getJobDetail(plainId));
          expect(detail1?.cerno?.label).toBe("Healthy");
          expect(detail1?.pidStats?.pid).toBe(F.plainDelegatePid);

          // Scan 2: worker goes quiet (0% CPU); starts idle clock.
          table = table.map((p) => (p.pid === F.plainWorkerPid ? { ...p, cpuPct: 0 } : p));
          now += 30_000;
          yield* Effect.promise(() => registry.applyProcessTable(toPsRows(table)));
          const plainQuiet = (yield* Effect.promise(() => registry.listJobs())).find(
            (j) => j.id === plainId,
          );
          expect(plainQuiet?.cerno).toMatchObject({
            state: "RUNNING",
            tone: "neutral",
            pips: 2,
            label: "Quiet",
            hangLoop: false,
          });

          // Scan 3: still 0% CPU after idleThresholdMs (60s) -> Idle warning.
          now += 65_000;
          yield* Effect.promise(() => registry.applyProcessTable(toPsRows(table)));
          const plainIdle = (yield* Effect.promise(() => registry.listJobs())).find(
            (j) => j.id === plainId,
          );
          expect(plainIdle?.cerno).toMatchObject({
            state: "IDLE",
            tone: "warning",
            pips: 1,
            label: "Idle",
            hangLoop: false,
          });

          // Scan 4: still 0% CPU past stallThresholdMs (180s) -> destructive + hangLoop.
          now += 120_000;
          yield* Effect.promise(() => registry.applyProcessTable(toPsRows(table)));
          const plainStalled = (yield* Effect.promise(() => registry.listJobs())).find(
            (j) => j.id === plainId,
          );
          expect(plainStalled?.cerno).toMatchObject({
            state: "IDLE",
            tone: "destructive",
            pips: 1,
            label: "Idle",
            hangLoop: true,
          });

          // Scan 5: worker becomes active again -> Healthy.
          table = table.map((p) => (p.pid === F.plainWorkerPid ? { ...p, cpuPct: 35 } : p));
          now += 10_000;
          yield* Effect.promise(() => registry.applyProcessTable(toPsRows(table)));
          const plainRecovered = (yield* Effect.promise(() => registry.listJobs())).find(
            (j) => j.id === plainId,
          );
          expect(plainRecovered?.cerno).toMatchObject({
            state: "RUNNING",
            tone: "info",
            pips: 3,
            label: "Healthy",
            hangLoop: false,
          });
        } finally {
          yield* Effect.promise(() => registry.dispose());
        }
      }),
  );

  it.live(
    "detects a frozen job via unchanged /proc CPU ticks even when ps lifetime pcpu stays high, and respects stopped state and thread isolation",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-delegate-ticks-");
        const logPath = NodePath.join(dir, "watch.log");
        let now = NOW_MS;

        const table = delegateProcessTable({ threadId: THREAD_ID, logPath }).map((p) =>
          p.pid === F.plainWorkerPid ? { ...p, cpuPct: 62.5 } : p,
        );
        const cpuTicks = new Map<number, number>([
          [F.plainRealBashPid, 10],
          [F.plainWorkerPid, 5_000],
        ]);

        const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const registry = makeJobRegistry({
          enableShipBridge: false,
          cernoBridge: {
            snapshotDirs: [dir],
            localHostname: "workstation",
            expectedUid: null,
            nowMs: () => now,
            ...procReaders(table),
          },
          delegateHealth: {
            nowMs: () => now,
            idleThresholdMs: 60_000,
            stallThresholdMs: 300_000,
            readProcCpuTicks: async (pid) => cpuTicks.get(pid) ?? null,
          },
          backgroundBridge: {
            localHostname: "workstation",
            commandDebounceMs: 10,
            isWorkspaceAllowed: async () => true,
            getShellSnapshot: async () => emptyShell,
            getRunningCommandsForThread: async () => [],
            streamDomainEvents: Stream.fromPubSub(events),
            subscribeCommandOutput: () => Stream.empty,
            stopThread: async () => ({ ok: true }),
          },
        });

        try {
          yield* Effect.promise(() => registry.listJobs());
          yield* PubSub.publish(
            events,
            commandItemEvent(PLAIN_CMD, {
              id: "item-same-thread",
              startedAtMs: NOW_MS - 5_000,
              threadId: THREAD_ID,
            }),
          );
          yield* PubSub.publish(
            events,
            commandItemEvent(PLAIN_CMD, {
              id: "item-other-thread",
              startedAtMs: NOW_MS - 4_000,
              threadId: "thread-other",
            }),
          );
          const [sameThreadJob, otherThreadJob] = yield* Effect.promise(() =>
            vi.waitFor(async () => {
              const list = await registry.listJobs();
              const same = list.find(
                (j) => j.binding.threadId === THREAD_ID && j.id.startsWith("bg:"),
              );
              const other = list.find(
                (j) => j.binding.threadId === "thread-other" && j.id.startsWith("bg:"),
              );
              expect(same).toBeDefined();
              expect(other).toBeDefined();
              return [same!, other!] as const;
            }),
          );
          const sameId = sameThreadJob.id;
          const otherId = otherThreadJob.id;

          // Scan 1: baseline CPU ticks recorded (ps pcpu=62.5 -> active).
          yield* Effect.promise(() => registry.applyProcessTable(toPsRows(table)));
          const jobs1: ReadonlyArray<JobSummary> = yield* Effect.promise(() => registry.listJobs());
          expect(jobs1.find((j) => j.id === sameId)?.cerno?.label).toBe("Healthy");
          // Different thread never hijacks the process.
          expect(jobs1.find((j) => j.id === otherId)?.cerno).toBeUndefined();
          expect(jobs1.find((j) => j.id === otherId)?.load).toBeUndefined();

          // Scan 2: CPU ticks freeze at 5000 even though ps pcpu still reports 62.5%.
          now += 30_000;
          yield* Effect.promise(() => registry.applyProcessTable(toPsRows(table)));
          const jobs2 = yield* Effect.promise(() => registry.listJobs());
          expect(jobs2.find((j) => j.id === sameId)?.cerno?.label).toBe("Quiet");

          // Scan 3: still frozen past 60s -> marked Idle.
          now += 65_000;
          yield* Effect.promise(() => registry.applyProcessTable(toPsRows(table)));
          const jobs3 = yield* Effect.promise(() => registry.listJobs());
          expect(jobs3.find((j) => j.id === sameId)?.cerno).toMatchObject({
            state: "IDLE",
            tone: "warning",
            pips: 1,
            label: "Idle",
          });

          // Scan 4: stopped (T) state surfaces Stopped verdict.
          now += 10_000;
          yield* Effect.promise(() =>
            registry.applyProcessTable(
              toPsRowsWithStates(table, {
                [F.plainRealBashPid]: "T",
                [F.plainWorkerPid]: "T",
              }),
            ),
          );
          const jobs4 = yield* Effect.promise(() => registry.listJobs());
          expect(jobs4.find((j) => j.id === sameId)?.cerno).toMatchObject({
            state: "STOPPED",
            tone: "warning",
            pips: 1,
            label: "Stopped",
          });
        } finally {
          yield* Effect.promise(() => registry.dispose());
        }
      }),
  );

  it.live(
    "matches long Claude Code shell-snapshot eval wrappers, caches thread lookups, tracks child replacement, and preserves Blocked I/O (D) in stall summaries",
    () =>
      Effect.gen(function* () {
        const dir = mkTempDir("t3-delegate-claude-");
        let now = NOW_MS;
        const claudeCmd = "pnpm --filter t3 test --run src/devtools/jobs";
        const longExports = Array.from(
          { length: 14 },
          (_, i) => `export VAR_${i}=value_${i}_padding_text`,
        ).join(" && ");
        const wrappedArg = `source ~/.claude/shell-snapshots/snapshot-bash-1795909825877-abc123.sh 2>/dev/null || true && ${longExports} && eval '${claudeCmd}' \\< /dev/null && pwd -P >| /tmp/claude-cwd`;
        expect(wrappedArg.indexOf("eval ")).toBeGreaterThan(350);

        const claudeRootPid = 710_100;
        const claudeBashPid = 710_101;
        const workerA = 710_102;
        const workerB = 710_103;
        const makeTable = (
          workers: ReadonlyArray<{ readonly pid: number; readonly cpuPct: number }>,
        ): ReadonlyArray<FixtureProcess> => [
          {
            pid: claudeRootPid,
            ppid: 4_000,
            argv: ["cerno-bash-delegate", "/bin/bash", "-c", wrappedArg],
            exe: "/opt/cerno/bin/cerno",
            cgroup: "",
            startTicks: 30_000_100,
            cpuPct: 0.1,
            rssKb: 6_000,
            threadId: THREAD_ID,
          },
          {
            pid: claudeBashPid,
            ppid: claudeRootPid,
            argv: ["/usr/libexec/cerno-real/bash", "-c", wrappedArg],
            exe: "/usr/libexec/cerno-real/bash",
            cgroup: "",
            startTicks: 30_000_101,
            cpuPct: 0,
            rssKb: 3_500,
            threadId: THREAD_ID,
          },
          ...workers.map((w, idx) => ({
            pid: w.pid,
            ppid: claudeBashPid,
            argv: ["node", "vitest", String(idx)],
            exe: "/usr/bin/node",
            cgroup: "",
            startTicks: 30_000_200 + idx,
            cpuPct: w.cpuPct,
            rssKb: 80_000,
            threadId: THREAD_ID,
          })),
        ];

        const cpuTicks = new Map<number, number>([
          [claudeBashPid, 5],
          [workerA, 1_000],
          [workerB, 25],
        ]);
        let threadLookups = 0;
        let table = makeTable([{ pid: workerA, cpuPct: 40 }]);
        const readers = procReaders(table);

        const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const registry = makeJobRegistry({
          enableShipBridge: false,
          cernoBridge: {
            snapshotDirs: [dir],
            localHostname: "workstation",
            expectedUid: null,
            nowMs: () => now,
            ...readers,
            resolveThreadId: async (pid) => {
              threadLookups += 1;
              return pid === claudeRootPid ? THREAD_ID : undefined;
            },
          },
          delegateHealth: {
            nowMs: () => now,
            idleThresholdMs: 60_000,
            stallThresholdMs: 120_000,
            readProcCpuTicks: async (pid) => cpuTicks.get(pid) ?? null,
          },
          backgroundBridge: {
            localHostname: "workstation",
            commandDebounceMs: 10,
            isWorkspaceAllowed: async () => true,
            getShellSnapshot: async () => emptyShell,
            getRunningCommandsForThread: async () => [],
            streamDomainEvents: Stream.fromPubSub(events),
            subscribeCommandOutput: () => Stream.empty,
            stopThread: async () => ({ ok: true }),
          },
        });

        try {
          yield* Effect.promise(() => registry.listJobs());
          yield* PubSub.publish(
            events,
            commandItemEvent(claudeCmd, {
              id: "item-claude",
              startedAtMs: NOW_MS - 5_000,
            }),
          );
          const bgJob = yield* Effect.promise(() =>
            vi.waitFor(async () => {
              const found = (await registry.listJobs({ threadId: THREAD_ID })).find((j) =>
                j.id.startsWith("bg:"),
              );
              expect(found).toBeDefined();
              return found!;
            }),
          );

          // Scan 1: matches Claude snapshot wrapper >350 chars in, Healthy.
          yield* Effect.promise(() => registry.applyProcessTable(toPsRows(table)));
          const s1 = (yield* Effect.promise(() => registry.listJobs())).find(
            (j) => j.id === bgJob.id,
          );
          expect(s1?.cerno).toMatchObject({ state: "RUNNING", tone: "info", label: "Healthy" });
          expect(s1?.load?.processCount).toBe(3);
          expect(threadLookups).toBe(1);

          // Scan 2: workerA exits and workerB spawns with fewer total ticks (25 < 1000) -> still Healthy!
          table = makeTable([{ pid: workerB, cpuPct: 0 }]);
          now += 30_000;
          yield* Effect.promise(() => registry.applyProcessTable(toPsRows(table)));
          const s2 = (yield* Effect.promise(() => registry.listJobs())).find(
            (j) => j.id === bgJob.id,
          );
          expect(s2?.cerno?.label).toBe("Healthy");
          // Cached by pid:startTicks: no second /proc/environ lookup.
          expect(threadLookups).toBe(1);

          // Scan 3 & 4: workerB freezes in D state past stallThresholdMs -> Blocked I/O (D) preserved.
          now += 30_000;
          yield* Effect.promise(() =>
            registry.applyProcessTable(toPsRowsWithStates(table, { [workerB]: "D" })),
          );
          now += 130_000;
          yield* Effect.promise(() =>
            registry.applyProcessTable(toPsRowsWithStates(table, { [workerB]: "D" })),
          );
          const s4 = (yield* Effect.promise(() => registry.listJobs())).find(
            (j) => j.id === bgJob.id,
          );
          expect(s4?.cerno).toMatchObject({
            state: "IDLE",
            tone: "destructive",
            pips: 1,
            label: "Idle",
            hangLoop: true,
          });
          expect(s4?.cerno?.summary).toContain("Blocked I/O (D)");
          expect(threadLookups).toBe(1);
        } finally {
          yield* Effect.promise(() => registry.dispose());
        }
      }),
  );

  it.live(
    "pairs delegate shell health and load on non-Linux (darwin) hosts without /proc thread resolution",
    () =>
      Effect.gen(function* () {
        let now = NOW_MS;
        const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
        const registry = makeJobRegistry({
          enableShipBridge: false,
          enableCernoBridge: false,
          delegateHealth: {
            platform: "darwin",
            nowMs: () => now,
            idleThresholdMs: 60_000,
            stallThresholdMs: 180_000,
          },
          backgroundBridge: {
            localHostname: "macbook-dev",
            commandDebounceMs: 10,
            isWorkspaceAllowed: async () => true,
            getShellSnapshot: async () => emptyShell,
            getRunningCommandsForThread: async () => [],
            streamDomainEvents: Stream.fromPubSub(events),
            subscribeCommandOutput: () => Stream.empty,
            stopThread: async () => ({ ok: true }),
          },
        });
        try {
          yield* Effect.promise(() => registry.listJobs());
          yield* PubSub.publish(
            events,
            commandItemEvent(PLAIN_CMD, { id: "item-mac", startedAtMs: NOW_MS - 10_000 }),
          );
          const bgJob = yield* Effect.promise(() =>
            vi.waitFor(async () => {
              const found = (await registry.listJobs({ threadId: THREAD_ID })).find((j) =>
                j.id.startsWith("bg:"),
              );
              expect(found).toBeDefined();
              return found!;
            }),
          );
          const table: FixtureProcess[] = [
            {
              pid: 4100,
              ppid: 1,
              cpuPct: 0,
              rssKb: 2_000,
              exe: "/bin/zsh",
              cgroup: "",
              startTicks: 0,
              argv: ["/bin/zsh", "-c", PLAIN_CMD],
            },
            {
              pid: 4101,
              ppid: 4100,
              cpuPct: 32,
              rssKb: 64_000,
              exe: "/usr/bin/pytest",
              cgroup: "",
              startTicks: 0,
              argv: ["pytest", "tests/integration/test_pipeline.py"],
            },
          ];
          yield* Effect.promise(() =>
            registry.applyProcessTable(toPsRowsWithStates(table, { 4101: "R" })),
          );
          const matched = (yield* Effect.promise(() =>
            registry.listJobs({ threadId: THREAD_ID }),
          )).find((j) => j.id === bgJob.id);
          expect(matched?.cerno).toMatchObject({
            state: "RUNNING",
            tone: "info",
            label: "Healthy",
          });
          expect(matched?.load).toEqual({
            cpuPct: 32,
            memBytes: 66_000 * 1024,
            processCount: 2,
          });
        } finally {
          yield* Effect.promise(() => registry.dispose());
        }
      }),
  );
});

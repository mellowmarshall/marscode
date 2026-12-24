import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export type HostGpuSeverity = "none" | "elevated" | "severe";

export type HostGpuReason =
  | "none"
  | "concurrent_compute"
  | "runlist_oversubscribed"
  | "kernel_fault";

export type HostGpuKernelSignalKind =
  | "oversubscribed"
  | "ring_timeout"
  | "gpu_hang"
  | "gpu_reset"
  | "vram_lost";

export interface HostGpuProcess {
  readonly pid: number;
  readonly comm: string;
  readonly vramBytes: number;
  readonly queues: number;
}

export interface HostGpuKernelSignal {
  readonly kind: HostGpuKernelSignalKind;
  readonly count: number;
  readonly sample: string;
}

export interface HostGpuHealthSnapshot {
  readonly sampledAt: number;
  readonly severity: HostGpuSeverity;
  readonly reason: HostGpuReason;
  readonly activeProcesses: ReadonlyArray<HostGpuProcess>;
  readonly activeQueueProcesses: ReadonlyArray<HostGpuProcess>;
  readonly kernelSignals: ReadonlyArray<HostGpuKernelSignal>;
  readonly totalVramBytes: number;
  readonly totalQueues: number;
}

export interface HostGpuProbeOptions {
  readonly kfdProcRoot?: string;
  readonly procRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly journalTimeoutMs?: number;
  readonly readKernelLog?: Effect.Effect<string>;
}

export const DEFAULT_KFD_PROC_ROOT = "/sys/class/kfd/kfd/proc";
const DEFAULT_PROC_ROOT = "/proc";
const DEFAULT_JOURNAL_TIMEOUT_MS = 2_000;
const MAX_KFD_PROCS = 256;
const MAX_JOURNAL_LINES = 500;
const MAX_JOURNAL_CHARS = 256 * 1024;
const MAX_ALERT_PROCS = 8;
const MAX_SAMPLE_CHARS = 180;
const MAX_COMM_CHARS = 32;
const OVERSUBSCRIBED_SEVERE_COUNT = 10;
const MiB = 1024 * 1024;

const GPU_DRIVER_LINE = /(?:amdgpu|kfd|\bdrm\b)/i;

const SIGNAL_PATTERNS: ReadonlyArray<readonly [HostGpuKernelSignalKind, RegExp]> = [
  ["vram_lost", /\bvram\s+is\s+lost\s+due\s+to\s+gpu\s+reset\b/i],
  ["gpu_hang", /\bgpu\s+hang\b/i],
  ["ring_timeout", /\bring\s+\S+\s+timeout\b/i],
  ["gpu_reset", /\bgpu\s+reset\b(?!.*\b(?:succeeded|completed?|end)\b)/i],
  ["oversubscribed", /\brunlist\s+is\s+getting\s+oversubscribed\b/i],
];

const FAULT_SIGNAL_KINDS: ReadonlySet<HostGpuKernelSignalKind> = new Set([
  "ring_timeout",
  "gpu_hang",
  "gpu_reset",
  "vram_lost",
]);

function sanitizeLine(value: string, maxChars: number): string {
  const cleaned = value
    .replaceAll(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1).trimEnd()}…` : cleaned;
}

function isActiveGpuProcess(proc: HostGpuProcess): boolean {
  return proc.queues > 0 || proc.vramBytes > 0;
}

export function parseKernelGpuSignals(text: string): ReadonlyArray<HostGpuKernelSignal> {
  const counts = new Map<HostGpuKernelSignalKind, { count: number; sample: string }>();
  const bounded =
    text.length > MAX_JOURNAL_CHARS ? text.slice(text.length - MAX_JOURNAL_CHARS) : text;
  const lines = bounded.split(/\r?\n/);
  const start = lines.length > MAX_JOURNAL_LINES ? lines.length - MAX_JOURNAL_LINES : 0;
  for (let i = start; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    if (raw.length === 0 || !GPU_DRIVER_LINE.test(raw)) continue;
    for (const [kind, pattern] of SIGNAL_PATTERNS) {
      if (!pattern.test(raw)) continue;
      const existing = counts.get(kind);
      if (existing === undefined) {
        counts.set(kind, { count: 1, sample: sanitizeLine(raw, MAX_SAMPLE_CHARS) });
      } else {
        existing.count += 1;
      }
      break;
    }
  }
  return Array.from(counts, ([kind, entry]) => ({
    kind,
    count: entry.count,
    sample: entry.sample,
  }));
}

export function classifyHostGpuHealth(input: {
  readonly sampledAt: number;
  readonly processes: ReadonlyArray<HostGpuProcess>;
  readonly kernelSignals: ReadonlyArray<HostGpuKernelSignal>;
}): HostGpuHealthSnapshot {
  const activeProcesses = input.processes
    .filter(isActiveGpuProcess)
    .toSorted(
      (left, right) =>
        right.queues - left.queues || right.vramBytes - left.vramBytes || left.pid - right.pid,
    );
  const activeQueueProcesses = activeProcesses.filter((proc) => proc.queues > 0);
  const totalVramBytes = activeProcesses.reduce((sum, proc) => sum + proc.vramBytes, 0);
  const totalQueues = activeProcesses.reduce((sum, proc) => sum + proc.queues, 0);

  const hasFault = input.kernelSignals.some((signal) => FAULT_SIGNAL_KINDS.has(signal.kind));
  const oversubscribed = input.kernelSignals.find((signal) => signal.kind === "oversubscribed");

  let severity: HostGpuSeverity = "none";
  let reason: HostGpuReason = "none";
  if (hasFault) {
    severity = "severe";
    reason = "kernel_fault";
  } else if (oversubscribed !== undefined) {
    severity =
      oversubscribed.count >= OVERSUBSCRIBED_SEVERE_COUNT && activeQueueProcesses.length >= 2
        ? "severe"
        : "elevated";
    reason = "runlist_oversubscribed";
  } else if (activeQueueProcesses.length >= 2) {
    severity = "elevated";
    reason = "concurrent_compute";
  }

  return {
    sampledAt: input.sampledAt,
    severity,
    reason,
    activeProcesses,
    activeQueueProcesses,
    kernelSignals: input.kernelSignals,
    totalVramBytes,
    totalQueues,
  };
}

export function gpuAlertEpisodeKey(snapshot: HostGpuHealthSnapshot): string {
  const kinds = snapshot.kernelSignals
    .map((signal) => signal.kind)
    .toSorted()
    .join("-");
  return `${snapshot.severity}:${snapshot.reason}:${kinds || "none"}`;
}

export function formatHostGpuAlertMessage(snapshot: HostGpuHealthSnapshot): string {
  const header =
    snapshot.reason === "kernel_fault"
      ? "GPU kernel fault detected on this host."
      : snapshot.reason === "runlist_oversubscribed"
        ? "GPU runlist oversubscription detected on this host."
        : "Concurrent GPU compute processes detected on this host.";
  const lines = [header];
  if (snapshot.kernelSignals.length > 0) {
    const signals = snapshot.kernelSignals
      .map((signal) => `${signal.kind} x${signal.count}`)
      .join(", ");
    lines.push(`Kernel signals (last 3m): ${signals}.`);
    const sample =
      snapshot.kernelSignals.find((signal) => FAULT_SIGNAL_KINDS.has(signal.kind))?.sample ??
      snapshot.kernelSignals[0]?.sample;
    if (sample) lines.push(`Latest: ${sample}`);
  }
  if (snapshot.activeProcesses.length > 0) {
    const shown = snapshot.activeProcesses.slice(0, MAX_ALERT_PROCS);
    const items = shown.map(
      (proc) =>
        `${proc.comm}(pid=${proc.pid}, queues=${proc.queues}, vram=${Math.round(proc.vramBytes / MiB)}MiB)`,
    );
    const extra = snapshot.activeProcesses.length - shown.length;
    lines.push(
      `Active GPU processes (${snapshot.activeQueueProcesses.length} with queues, ${snapshot.totalQueues} queues, ${Math.round(snapshot.totalVramBytes / MiB)}MiB VRAM): ${items.join(", ")}${extra > 0 ? `, +${extra} more` : ""}.`,
    );
  }
  lines.push(
    "Do not start concurrent GPU compute jobs on this host. Serialize or stop competing GPU processes before continuing.",
  );
  return lines.join("\n");
}

function parseNonNegativeInt(text: string): number {
  const value = Number(text.trim());
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

const readKfdProcesses = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  kfdProcRoot: string,
  procRoot: string,
) {
  const entries = yield* fs
    .readDirectory(kfdProcRoot)
    .pipe(Effect.orElseSucceed((): Array<string> => []));
  const pids = entries.filter((entry) => /^\d+$/.test(entry)).slice(0, MAX_KFD_PROCS);
  return yield* Effect.forEach(
    pids,
    (pidText) =>
      Effect.gen(function* () {
        const procDir = path.join(kfdProcRoot, pidText);
        const dirEntries = yield* fs
          .readDirectory(procDir)
          .pipe(Effect.orElseSucceed((): Array<string> => []));
        const vramFiles = dirEntries.filter((name) => name.startsWith("vram_"));
        let vramBytes = 0;
        for (const file of vramFiles) {
          const raw = yield* fs
            .readFileString(path.join(procDir, file))
            .pipe(Effect.orElseSucceed(() => ""));
          vramBytes += parseNonNegativeInt(raw);
        }
        const queues = yield* fs.readDirectory(path.join(procDir, "queues")).pipe(
          Effect.map((items) => items.length),
          Effect.orElseSucceed(() => 0),
        );
        const rawComm = yield* fs
          .readFileString(path.join(procRoot, pidText, "comm"))
          .pipe(Effect.orElseSucceed(() => "unknown"));
        const comm = sanitizeLine(rawComm, MAX_COMM_CHARS) || "unknown";
        return {
          pid: Number(pidText),
          comm,
          vramBytes,
          queues,
        } satisfies HostGpuProcess;
      }),
    { concurrency: 8 },
  );
});

export const makeHostGpuProbe = Effect.fn("HostGpuProbe.make")(function* (
  options?: HostGpuProbeOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = options?.platform ?? (yield* HostProcess.Platform);
  const kfdProcRoot = options?.kfdProcRoot ?? DEFAULT_KFD_PROC_ROOT;
  const procRoot = options?.procRoot ?? DEFAULT_PROC_ROOT;
  const journalTimeoutMs = options?.journalTimeoutMs ?? DEFAULT_JOURNAL_TIMEOUT_MS;
  const journalWarningLogged = yield* Ref.make(false);

  const logJournalUnavailableOnce = (cause: unknown) =>
    Ref.getAndSet(journalWarningLogged, true).pipe(
      Effect.flatMap((alreadyLogged) =>
        alreadyLogged
          ? Effect.void
          : Effect.logWarning(
              "Host GPU probe could not read kernel journal; kernel fault signals disabled",
              { cause },
            ),
      ),
    );

  const readKernelLog =
    options?.readKernelLog ??
    spawner
      .string(
        ChildProcess.make(
          "journalctl",
          ["-k", "--since", "-3min", "--no-pager", "-n", "500", "-o", "cat"],
          {
            stdin: "ignore",
            stderr: "ignore",
          },
        ),
      )
      .pipe(Effect.timeout(`${journalTimeoutMs} millis`));

  const readKernelSignals = readKernelLog.pipe(
    Effect.catchCause((cause) => logJournalUnavailableOnce(cause).pipe(Effect.as(""))),
    Effect.map(parseKernelGpuSignals),
  );

  const read: Effect.Effect<HostGpuHealthSnapshot | null> = Effect.gen(function* () {
    if (platform !== "linux") return null;
    const exists = yield* fs.exists(kfdProcRoot).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return null;
    const [processes, kernelSignals, sampledAt] = yield* Effect.all(
      [
        readKfdProcesses(fs, path, kfdProcRoot, procRoot),
        readKernelSignals,
        Clock.currentTimeMillis,
      ],
      { concurrency: "unbounded" },
    );
    return classifyHostGpuHealth({ sampledAt, processes, kernelSignals });
  });

  return { read };
});

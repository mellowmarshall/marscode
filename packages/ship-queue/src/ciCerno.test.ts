// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Real cerno watch supervision, local deadlock kill, output-driven heartbeat, and streaming fallback tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  isConfirmedLocalDeadlock,
  parseCernoMonitorLine,
  resolveCernoBinary,
  runSupervisedSpawn,
} from "./ciCerno.ts";
import {
  BoundedOutputCollector,
  ciLiveLogPath,
  clearCiLiveLog,
  createVerifiedLiveLogFd,
  readVerifiedBoundedLog,
} from "./ciLiveLog.ts";

const tmpDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0).toReversed()) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ciCerno helpers", () => {
  it("parses cerno monitor events and identifies strict local zero-CPU untimed deadlocks only", () => {
    const localDeadlock = parseCernoMonitorLine(
      '{"event":"stall","level":"warning","signal":"cerno.stall","idle_sec":181.2,"wchan":"futex_do_wait","has_remote_socket":false,"has_timed_wait":false,"cpu_active":false,"bytes_processed":42}',
    );
    expect(localDeadlock).not.toBeNull();
    expect(isConfirmedLocalDeadlock(localDeadlock!)).toBe(true);

    const remoteStall = parseCernoMonitorLine(
      '{"event":"stall","level":"warning","signal":"cerno.stall","idle_sec":181.2,"wchan":"poll_schedule_timeout","has_remote_socket":true,"has_timed_wait":false,"cpu_active":false}',
    );
    expect(isConfirmedLocalDeadlock(remoteStall!)).toBe(false);

    const timedSleep = parseCernoMonitorLine(
      '{"event":"stall","level":"warning","signal":"cerno.stall","idle_sec":181.2,"wchan":"hrtimer_nanosleep","has_remote_socket":false,"has_timed_wait":true,"cpu_active":false}',
    );
    expect(isConfirmedLocalDeadlock(timedSleep!)).toBe(false);

    const busyCpu = parseCernoMonitorLine(
      '{"event":"stall","level":"warning","signal":"cerno.stall","idle_sec":181.2,"wchan":"running","has_remote_socket":false,"has_timed_wait":false,"cpu_active":true}',
    );
    expect(isConfirmedLocalDeadlock(busyCpu!)).toBe(false);
  });

  it("honors SHIP_QUEUE_CERNO=0 to disable cerno supervision", () => {
    expect(resolveCernoBinary({ SHIP_QUEUE_CERNO: "0", PATH: process.env.PATH })).toBeNull();
  });

  it("rejects symlinks and hardlinks on ci-live.log and never truncates symlink targets", () => {
    const root = makeTmp("sq-cerno-link-");
    const secretTarget = NodePath.join(root, "secret.txt");
    NodeFS.writeFileSync(secretTarget, "DO_NOT_LEAK_OR_TRUNCATE\n", "utf8");

    const symLog = ciLiveLogPath(root, "301");
    NodeFS.mkdirSync(NodePath.dirname(symLog), { recursive: true });
    NodeFS.symlinkSync(secretTarget, symLog);
    expect(readVerifiedBoundedLog(symLog)).toBe("");

    const fd = createVerifiedLiveLogFd(symLog);
    NodeFS.writeSync(fd, "fresh-ci-line\n");
    NodeFS.closeSync(fd);
    expect(NodeFS.readFileSync(secretTarget, "utf8")).toBe("DO_NOT_LEAK_OR_TRUNCATE\n");
    expect(readVerifiedBoundedLog(symLog)).toBe("fresh-ci-line\n");

    const hardLog = ciLiveLogPath(root, "302");
    NodeFS.mkdirSync(NodePath.dirname(hardLog), { recursive: true });
    NodeFS.linkSync(secretTarget, hardLog);
    expect(readVerifiedBoundedLog(hardLog)).toBe("");
  });

  it("retains head and tail with a truncation marker when output exceeds maxBytes", () => {
    const root = makeTmp("sq-cerno-bounded-");
    const logPath = ciLiveLogPath(root, "303");
    const fd = createVerifiedLiveLogFd(logPath);
    const body = `START_HEADER\n${"m".repeat(500)}\nFINAL_EOF_FAILURE\n`;
    NodeFS.writeSync(fd, body);
    NodeFS.closeSync(fd);

    const fromDisk = readVerifiedBoundedLog(logPath, 160);
    expect(fromDisk).toContain("START_HEADER");
    expect(fromDisk).toContain("... [truncated ");
    expect(fromDisk).toContain("FINAL_EOF_FAILURE");

    const collector = new BoundedOutputCollector(160);
    collector.push(Buffer.from("START_HEADER\n", "utf8"));
    for (let i = 0; i < 10; i += 1) collector.push(Buffer.from("m".repeat(50), "utf8"));
    collector.push(Buffer.from("\nFINAL_EOF_FAILURE\n", "utf8"));
    const fromStream = collector.toString();
    expect(fromStream).toContain("START_HEADER");
    expect(fromStream).toContain("... [truncated ");
    expect(fromStream).toContain("FINAL_EOF_FAILURE");
  });
});

describe("runSupervisedSpawn", () => {
  const realCerno = resolveCernoBinary();

  it("streams live output to ci-live.log, preserves stdin and scrubbed env, and only logs heartbeats when bytes grow (streaming fallback)", async () => {
    const root = makeTmp("sq-cerno-fallback-");
    const liveLog = ciLiveLogPath(root, "101");
    const logs: string[] = [];

    // Silent step emits ZERO fake heartbeats.
    const silent = await runSupervisedSpawn({
      command: "bash",
      args: ["-c", "sleep 0.45"],
      cwd: root,
      timeoutMs: 20_000,
      supervise: {
        liveLogPath: liveLog,
        jobId: "101",
        label: "ship_ci on local",
        log: (line) => logs.push(line),
        progressIntervalMs: 120,
        cernoBin: null,
      },
    });
    expect(silent.exitCode).toBe(0);
    expect(logs).toEqual([]);

    // Active step emits output-driven progress lines and forwards stdin.
    const active = await runSupervisedSpawn({
      command: "bash",
      args: [
        "-c",
        'read -r tok; echo "got=$tok"; sleep 0.16; echo "tick2"; sleep 0.16; echo "done"',
      ],
      cwd: root,
      stdin: "SECRET_HANDOFF\n",
      timeoutMs: 20_000,
      supervise: {
        liveLogPath: liveLog,
        jobId: "101",
        label: "ship_ci on local",
        log: (line) => logs.push(line),
        progressIntervalMs: 100,
        cernoBin: null,
      },
    });
    expect(active.exitCode).toBe(0);
    expect(active.stdout).toContain("got=SECRET_HANDOFF");
    expect(active.stdout).toContain("done");
    expect(logs.some((l) => l.includes("ship_ci on local running") && l.includes("output)"))).toBe(
      true,
    );
    clearCiLiveLog(root, "101");
    expect(NodeFS.existsSync(liveLog)).toBe(false);
  });

  it("falls back to direct streaming when cerno exits non-zero before running the child", async () => {
    const root = makeTmp("sq-cerno-badbin-");
    const liveLog = ciLiveLogPath(root, "102");
    const fakeCerno = NodePath.join(root, "broken-cerno.sh");
    NodeFS.writeFileSync(fakeCerno, "#!/usr/bin/env bash\necho 'unknown flag' >&2\nexit 2\n", {
      mode: 0o700,
    });
    const logs: string[] = [];
    const res = await runSupervisedSpawn({
      command: "bash",
      args: ["-c", "echo fallback-ran"],
      cwd: root,
      timeoutMs: 20_000,
      supervise: {
        liveLogPath: liveLog,
        jobId: "102",
        label: "ship_ci on local",
        log: (line) => logs.push(line),
        cernoBin: fakeCerno,
      },
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("fallback-ran");
    expect(logs.some((l) => l.includes("falling back to direct streaming"))).toBe(true);
  });

  it.skipIf(!realCerno)(
    "preserves silent non-zero child exit codes under real cerno without triggering fallback",
    async () => {
      const root = makeTmp("sq-cerno-silent-fail-");
      const liveLog = ciLiveLogPath(root, "205");
      const logs: string[] = [];
      const res = await runSupervisedSpawn({
        command: "bash",
        args: ["-c", "exit 42"],
        cwd: root,
        env: { CERNO_EXEC_ACTIVE: "1", _CERNO_WRAP_DEPTH: "1:1:nested:1" },
        timeoutMs: 20_000,
        supervise: {
          liveLogPath: liveLog,
          jobId: "205",
          label: "ship_ci on local",
          log: (line) => logs.push(line),
          cernoBin: realCerno,
        },
      });
      expect(res.exitCode).toBe(42);
      expect(logs.some((l) => l.includes("falling back to direct streaming"))).toBe(false);
    },
  );

  it.skipIf(!realCerno)(
    "runs under real cerno watch, forwards stdin, keeps XDG_RUNTIME_DIR out of replaceEnv child, and logs zero blind heartbeats on silence",
    async () => {
      const root = makeTmp("sq-cerno-real-");
      const liveLog = ciLiveLogPath(root, "202");
      const logs: string[] = [];
      const res = await runSupervisedSpawn({
        command: "bash",
        args: [
          "-c",
          'read -r line; echo "in=$line xdg=${XDG_RUNTIME_DIR:-unset} wake=${CERNO_WAKE_ON_ALERT:-unset}"; sleep 0.35',
        ],
        cwd: root,
        env: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
        replaceEnv: true,
        stdin: "TOKEN_VAL\n",
        timeoutMs: 10_000,
        supervise: {
          liveLogPath: liveLog,
          jobId: "202",
          label: "ship_ci on local",
          log: (line) => logs.push(line),
          stallTimeoutSec: 30,
          progressIntervalMs: 1_000,
          cernoBin: realCerno,
        },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("in=TOKEN_VAL xdg=unset wake=unset");
      expect(NodeFS.statSync(liveLog).mode & 0o777).toBe(0o600);
      expect(logs.some((l) => l.includes("still running"))).toBe(false);
    },
  );

  it.skipIf(!realCerno)(
    "terminates a confirmed local zero-CPU untimed deadlock early via real cerno",
    async () => {
      const root = makeTmp("sq-cerno-deadlock-");
      const liveLog = ciLiveLogPath(root, "203");
      const logs: string[] = [];
      const res = await runSupervisedSpawn({
        command: "python3",
        args: [
          "-c",
          'import threading; print("locked", flush=True); l = threading.Lock(); l.acquire(); l.acquire()',
        ],
        cwd: root,
        timeoutMs: 25_000,
        supervise: {
          liveLogPath: liveLog,
          jobId: "203",
          label: "ship_ci on local",
          log: (line) => logs.push(line),
          stallTimeoutSec: 2,
          progressIntervalMs: 10_000,
          cernoBin: realCerno,
        },
      });
      expect(res.exitCode).toBe(124);
      expect(res.stdout).toContain("locked");
      expect(res.stderr).toContain("cerno detected silent local deadlock");
      expect(res.stderr).not.toContain("process timed out");
      expect(logs.some((l) => l.includes("cerno detected silent local deadlock"))).toBe(true);
    },
  );

  it.skipIf(!realCerno)(
    "terminates a running cerno-supervised step promptly when job cancellation is requested",
    async () => {
      const root = makeTmp("sq-cerno-cancel-");
      const liveLog = ciLiveLogPath(root, "204");
      let cancelled = false;
      const timer = setTimeout(() => {
        cancelled = true;
      }, 300);
      timer.unref();
      const res = await runSupervisedSpawn({
        command: "bash",
        args: ["-c", "echo started; sleep 20"],
        cwd: root,
        timeoutMs: 25_000,
        supervise: {
          liveLogPath: liveLog,
          jobId: "204",
          label: "ship_ci on local",
          log: () => {},
          stallTimeoutSec: 60,
          isCancelled: () => cancelled,
          cernoBin: realCerno,
        },
      });
      clearTimeout(timer);
      expect(res.exitCode).toBe(143);
      expect(res.stderr).toContain("terminated on job cancellation");
      expect(res.stderr).not.toContain("process timed out");
    },
  );

  it.skipIf(!realCerno)(
    "disables wake-on-alert so benign suspicion-level log lines never interrupt a healthy step",
    async () => {
      const root = makeTmp("sq-cerno-no-wake-");
      const liveLog = ciLiveLogPath(root, "206");
      const logs: string[] = [];
      const res = await runSupervisedSpawn({
        command: "bash",
        args: [
          "-c",
          [
            "echo \"Unable to find image 'postgis/postgis:16-3.4' locally\"",
            'echo "idle_wake: authorized=10.968ms failed=11.589ms scheduled=211.018ms"',
            "sleep 0.6",
            'echo "FINISHED_NORMALLY"',
          ].join("; "),
        ],
        cwd: root,
        env: { CERNO_WAKE_ON_ALERT: "1" },
        timeoutMs: 15_000,
        supervise: {
          liveLogPath: liveLog,
          jobId: "206",
          label: "ship_ci on local",
          log: (line) => logs.push(line),
          stallTimeoutSec: 30,
          progressIntervalMs: 10_000,
          cernoBin: realCerno,
        },
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("FINISHED_NORMALLY");
      expect(logs.some((l) => l.includes("falling back to direct streaming"))).toBe(false);
    },
  );
});

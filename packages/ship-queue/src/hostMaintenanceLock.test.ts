// oxlint-disable effecttsgo/node-builtin-import -- Real behavioral tests for cross-process per-host maintenance locks, CI lease draining, and router failover.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import type { CiHostsManifest } from "./ciHosts.ts";
import { runHostsSyncSubcommand } from "./ciHostSyncCli.ts";
import { manifestCiPlacer } from "./ciPlacement.ts";
import { isParkedJobReady, routeCiJob } from "./ciRouter.ts";
import { parseShipDeclaration } from "./declaration.ts";
import {
  claimCiLeaseUnlessMaintenance,
  hostMaintenanceLockPath,
  isHostUnderMaintenance,
  listActiveCiJobsOnHost,
  withHostMaintenanceLock,
} from "./hostMaintenanceLock.ts";
import { writeProbeFile } from "./hostProbe.ts";
import { createJob, endJob, readJob, updateJob } from "./jobStore.ts";
import { PAYLOAD_BUNDLE_PATHS } from "./payloadBundles.ts";
import { claimLock, releaseLock } from "./processLocks.ts";
import { reconcileToolDrift } from "./toolDriftReconcile.ts";
import { readToolDriftReconcileState } from "./toolDriftReconcileState.ts";

const tempDirs: string[] = [];
let jobSeq = 0;

function mkTemp(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeManifest(dataRoot: string): CiHostsManifest {
  return {
    schema: 1,
    hosts: [
      { name: "local-box", priority: 2, ssh: null, role: "ci", data_root: dataRoot },
      { name: "worker-a", priority: 1, ssh: "worker-a-ssh", role: "ci", data_root: "/srv/ci" },
    ],
    toolchain: {
      node: {
        version: ">=24.24.0 <25",
        base: true,
        probe: "node -v",
        install: "install-node",
      },
    },
  };
}

function makeOpenJob(
  queueRoot: string,
  host: string,
  worker?: { readonly pid: number; readonly startTicks: string | null },
): string {
  const rec = createJob(
    queueRoot,
    {
      repo: "acme/demo",
      primary: queueRoot,
      worktree: queueRoot,
      branch: `b-${++jobSeq}`,
      base_branch: "main",
      remote: "origin",
      title: "test",
      head_sha: "a".repeat(40),
    },
    "body\n",
    { now: () => "2026-12-27T12:00:00.000Z" },
  );
  updateJob(queueRoot, rec.id, {
    state: "running",
    ci_lease: { host, routed_at: "2026-12-27T12:00:00.000Z" },
    ...(worker ? { worker } : {}),
  });
  return rec.id;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("hostMaintenanceLock", () => {
  it("enforces cross-process and same-process exclusivity, dead-PID takeover, and TTL reaping", async () => {
    const queueRoot = mkTemp("sq-maint-lock-");
    const lockPath = hostMaintenanceLockPath(queueRoot, "worker-a");
    const otherLive = { pid: 999999, startTicks: "12345" };
    const self = { pid: process.pid, startTicks: "1" };

    // Live other process holds lock -> cannot acquire.
    expect(claimLock(lockPath, otherLive, () => true)).toBe(true);
    expect(isHostUnderMaintenance(queueRoot, "worker-a", { isAlive: () => true })).toBe(true);
    const blocked = await withHostMaintenanceLock(
      {
        queueRoot,
        hostName: "worker-a",
        self,
        isAlive: (id) => id.pid === otherLive.pid,
        waitForIdleMs: 0,
      },
      async () => "ran",
    );
    expect(blocked).toEqual({ acquired: false, reason: "locked" });

    // Dead PID -> lock is automatically taken over.
    const takenOver = await withHostMaintenanceLock(
      {
        queueRoot,
        hostName: "worker-a",
        self,
        isAlive: () => false,
        waitForIdleMs: 0,
      },
      async () => "took-over",
    );
    expect(takenOver).toEqual({ acquired: true, value: "took-over" });
    expect(NodeFS.existsSync(lockPath)).toBe(false);

    // Same-process concurrent acquisition is rejected (never reentrant).
    let innerResult: unknown;
    const outer = await withHostMaintenanceLock(
      { queueRoot, hostName: "worker-a", self, isAlive: () => true, waitForIdleMs: 0 },
      async () => {
        innerResult = await withHostMaintenanceLock(
          { queueRoot, hostName: "worker-a", self, isAlive: () => true, waitForIdleMs: 0 },
          async () => "must-not-run",
        );
        return "outer-ok";
      },
    );
    expect(outer).toEqual({ acquired: true, value: "outer-ok" });
    expect(innerResult).toEqual({ acquired: false, reason: "locked" });

    // Expired lock (past maxAgeMs) is atomically reaped even if holder PID reports alive.
    expect(claimLock(lockPath, otherLive, () => true)).toBe(true);
    const fixedNow = 1_798_000_000_000;
    const oldSec = Math.floor((fixedNow - 120_000) / 1000);
    NodeFS.utimesSync(lockPath, oldSec, oldSec);
    const reaped = await withHostMaintenanceLock(
      {
        queueRoot,
        hostName: "worker-a",
        self,
        isAlive: () => true,
        nowMs: () => fixedNow,
        maxAgeMs: 30_000,
        waitForIdleMs: 0,
      },
      async () => "reaped-ok",
    );
    expect(reaped).toEqual({ acquired: true, value: "reaped-ok" });
    expect(NodeFS.existsSync(lockPath)).toBe(false);
  });

  it("drains active CI jobs (including local alias), ignores dead workers, and supports immediate skip or timeout", async () => {
    const queueRoot = mkTemp("sq-maint-drain-");
    const liveWorker = { pid: process.pid, startTicks: "7" };
    const deadWorker = { pid: 888888, startTicks: "99" };

    const activeId = makeOpenJob(queueRoot, "local", liveWorker);
    const deadId = makeOpenJob(queueRoot, "local-box", deadWorker);
    const endedId = makeOpenJob(queueRoot, "local-box", liveWorker);
    endJob(
      queueRoot,
      endedId,
      { state: "done", line: `DONE job=${endedId}` },
      { now: () => "2026-12-27T12:01:00.000Z" },
    );

    const aliveOnly = (id: { readonly pid: number }) => id.pid === liveWorker.pid;
    expect(
      listActiveCiJobsOnHost(queueRoot, "local-box", { isLocal: true, isAlive: aliveOnly }),
    ).toEqual([activeId]);
    expect(
      listActiveCiJobsOnHost(queueRoot, "local-box", {
        isLocal: true,
        excludeJobId: activeId,
        isAlive: aliveOnly,
      }),
    ).toEqual([]);
    expect(deadId).not.toBe(activeId);

    // waitForIdleMs=0 skips immediately without running fn and releases lock.
    const immediate = await withHostMaintenanceLock(
      {
        queueRoot,
        hostName: "local-box",
        isLocal: true,
        waitForIdleMs: 0,
        isAlive: aliveOnly,
      },
      async () => "should-not-run",
    );
    expect(immediate).toEqual({ acquired: false, reason: "busy", activeJobIds: [activeId] });
    expect(isHostUnderMaintenance(queueRoot, "local-box")).toBe(false);

    // waitForIdleMs>0 waits for active job to clear its lease, then runs fn.
    let waitingSeen: ReadonlyArray<string> = [];
    let polls = 0;
    const drained = await withHostMaintenanceLock(
      {
        queueRoot,
        hostName: "local-box",
        isLocal: true,
        waitForIdleMs: 5_000,
        pollIntervalMs: 10,
        isAlive: aliveOnly,
        onWaiting: (ids) => {
          waitingSeen = ids;
        },
        sleepMs: async () => {
          polls += 1;
          if (polls >= 2) {
            updateJob(queueRoot, activeId, { ci_lease: undefined });
          }
        },
      },
      async () => "drained-ok",
    );
    expect(waitingSeen).toEqual([activeId]);
    expect(drained).toEqual({ acquired: true, value: "drained-ok" });

    // Timeout when active job never finishes releases the lock cleanly.
    const stuckId = makeOpenJob(queueRoot, "worker-a", liveWorker);
    let clock = 10_000;
    const timedOut = await withHostMaintenanceLock(
      {
        queueRoot,
        hostName: "worker-a",
        waitForIdleMs: 50,
        pollIntervalMs: 25,
        isAlive: aliveOnly,
        nowMs: () => clock,
        sleepMs: async (ms) => {
          clock += ms;
        },
      },
      async () => "must-not-run",
    );
    expect(timedOut).toEqual({
      acquired: false,
      reason: "busy_timeout",
      activeJobIds: [stuckId],
    });
    expect(isHostUnderMaintenance(queueRoot, "worker-a")).toBe(false);
  });

  it("closes the route-to-lease race via Dekker check and routes around or parks during maintenance", () => {
    const queueRoot = mkTemp("sq-maint-route-");
    const manifestPath = NodePath.join(queueRoot, "ci-hosts.json");
    const manifest = makeManifest(queueRoot);
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const nowSec = Math.floor(Date.parse("2026-12-27T12:00:00.000Z") / 1000);
    const ts = "2026-12-27T12:00:00.000Z";
    const telemetry = {
      getNodesMap: () => ({
        "local-box": { host: { name: "local-box", cpus: 8, cpu_pct: 10, cpu_hist: [10], ts } },
        "worker-a": { host: { name: "worker-a", cpus: 8, cpu_pct: 5, cpu_hist: [5], ts } },
      }),
    };
    const probesByHost = {
      "local-box": { __arch: "x86_64", node: "24.24.0" },
      "worker-a": { __arch: "x86_64", node: "24.24.0" },
    };

    // Lock worker-a (priority 1): router picks local-box instead.
    const self = { pid: process.pid, startTicks: null };
    const workerLock = hostMaintenanceLockPath(queueRoot, "worker-a");
    expect(claimLock(workerLock, self, () => true)).toBe(true);
    const routedAround = routeCiJob({
      queueRoot,
      manifest,
      telemetry,
      probesByHost,
      requiredTools: ["node"],
      activeLeases: [],
      nowEpochSec: nowSec,
    });
    expect(routedAround.kind).toBe("routed");
    if (routedAround.kind === "routed") {
      expect(routedAround.target.host).toBe("local-box");
    }

    // Lock local-box too: router parks with ci_hosts_maintenance; isParkedJobReady stays false until unlocked.
    const localLock = hostMaintenanceLockPath(queueRoot, "local-box");
    expect(claimLock(localLock, self, () => true)).toBe(true);
    const parked = routeCiJob({
      queueRoot,
      manifest,
      telemetry,
      probesByHost,
      requiredTools: ["node"],
      activeLeases: [],
      nowEpochSec: nowSec,
    });
    expect(parked.kind).toBe("park_off");
    if (parked.kind === "park_off") {
      expect(parked.reason).toBe("ci_hosts_maintenance hosts=local-box,worker-a");
      const park = { for: "ci-host-off" as const, hosts: parked.hosts, atSec: nowSec };
      expect(isParkedJobReady(queueRoot, manifest, park)).toBe(false);
      releaseLock(workerLock, self);
      expect(isParkedJobReady(queueRoot, manifest, park)).toBe(true);
    }

    // Dekker claim refuses both direct host name and "local" alias while local-box is locked.
    const jobId = makeOpenJob(queueRoot, "other");
    expect(claimCiLeaseUnlessMaintenance(queueRoot, jobId, "local", { manifestPath })).toBe(false);
    expect(readJob(queueRoot, jobId)?.ci_lease).toBeUndefined();

    releaseLock(localLock, self);
    expect(claimCiLeaseUnlessMaintenance(queueRoot, jobId, "local", { manifestPath })).toBe(true);
    expect(readJob(queueRoot, jobId)?.ci_lease?.host).toBe("local");
  });

  it("reconcileToolDrift skips busy hosts without recording failure backoff, and hosts sync --all --reconcile-tools includes local host", async () => {
    const work = mkTemp("sq-maint-reconcile-");
    const queueRoot = NodePath.join(work, "queue");
    const dataRoot = NodePath.join(work, "data");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    const manifest = makeManifest(dataRoot);
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    // Seed stale cached probes (tab-separated) so both hosts show drift on node.
    const hostsDir = NodePath.join(queueRoot, "hosts");
    for (const name of ["local-box", "worker-a"]) {
      writeProbeFile(NodePath.join(hostsDir, `${name}.probe`), {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        __prefix_drift: "ok",
        node: "24.15.0",
      });
    }

    // Active CI job on worker-a + maintenance lock on local-box: reconcileToolDrift skips both cleanly without backoff.
    makeOpenJob(queueRoot, "worker-a");
    const localLock = hostMaintenanceLockPath(queueRoot, "local-box");
    const self = { pid: process.pid, startTicks: null };
    expect(claimLock(localLock, self, () => true)).toBe(true);
    try {
      const probeMtime = NodeFS.statSync(NodePath.join(hostsDir, "worker-a.probe")).mtimeMs;
      const rec = await reconcileToolDrift({
        queueRoot,
        manifestPath,
        marscodeRoot: null,
        freshProbe: false,
        deps: { nowMs: () => probeMtime + 1_000 },
      });
      expect(rec.ok).toBe(true);
      expect(rec.attempted).toEqual([]);
      expect(rec.failed).toEqual([]);
      expect(rec.skippedInFlight).toEqual(["local-box", "worker-a"]);
      const saved = readToolDriftReconcileState(queueRoot);
      expect(saved.hosts["worker-a"]).toBeUndefined();
      expect(saved.hosts["local-box"]).toBeUndefined();
    } finally {
      releaseLock(localLock, self);
    }

    // hosts sync --all --reconcile-tools --wait-idle-ms 0 targets BOTH local-box and worker-a,
    // skips busy worker-a without syncing it, and syncs local-box.
    const repo = NodePath.join(work, "marscode");
    NodeFS.mkdirSync(repo, { recursive: true });
    const git = (args: ReadonlyArray<string>) => {
      const r = NodeChildProcess.spawnSync("git", [...args], { cwd: repo, encoding: "utf8" });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@e.test"]);
    git(["config", "user.name", "T"]);
    for (const rel of [
      "infra/ci-host/ci-hosts.json",
      "packages/runlog/package.json",
      "packages/playbook/package.json",
      "packages/host-guards/package.json",
      "packages/guard-protocol/package.json",
    ]) {
      const full = NodePath.join(repo, rel);
      NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
      const content =
        rel === "infra/ci-host/ci-hosts.json"
          ? `${JSON.stringify({ schema: 1, toolchain: manifest.toolchain })}\n`
          : "{}\n";
      NodeFS.writeFileSync(full, content, "utf8");
    }
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"]);
    const sha = git(["rev-parse", "HEAD"]);
    const bundleDir = NodePath.join(dataRoot, "ship-queue-ci", "payload-bundles", sha);
    for (const rel of PAYLOAD_BUNDLE_PATHS) {
      const full = NodePath.join(bundleDir, rel);
      NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
      NodeFS.writeFileSync(full, "// bundle\n", "utf8");
    }
    NodeFS.writeFileSync(NodePath.join(bundleDir, ".complete"), "", "utf8");

    const out: string[] = [];
    const err: string[] = [];
    let remoteTouched = false;
    let localUnpacked = false;
    const rc = await runHostsSyncSubcommand({
      root: queueRoot,
      rest: ["--all", "--source", repo, "--ref", sha, "--wait-idle-ms", "0", "--reconcile-tools"],
      manifestPath,
      usage: "usage\n",
      io: {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        env: {},
        cwd: repo,
      },
      hostDeps: {
        runLocal: async (spec) => {
          if (spec.command === "bash" && spec.args.some((a) => a.includes("tar -x"))) {
            localUnpacked = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          }
          if (spec.command === "bash" && spec.args.some((a) => a.includes("install-node"))) {
            return { exitCode: 0, stdout: "installed\n", stderr: "" };
          }
          if (spec.command === "bash" && spec.args.some((a) => a.includes("node -v"))) {
            return {
              exitCode: 0,
              stdout: "__os\tlinux\n__arch\tx86_64\nnode\t24.24.0\n",
              stderr: "",
            };
          }
          const res = NodeChildProcess.spawnSync(spec.command, [...spec.args], {
            cwd: spec.cwd,
            encoding: "utf8",
            input: spec.stdin,
          });
          return { exitCode: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
        },
        runRemote: async () => {
          remoteTouched = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    expect(rc).toBe(1);
    expect(localUnpacked).toBe(true);
    expect(remoteTouched).toBe(false);
    expect(out.join("")).toContain("synced local-box:");
    expect(err.join("")).toContain("worker-a: skipped (busy");
  });

  it("waits instead of hard-failing or live-probing during rolling toolchain upgrades under maintenance, and avoids cooling down approved root grants on busy hosts", async () => {
    const work = mkTemp("sq-maint-rolling-");
    const queueRoot = NodePath.join(work, "queue");
    const manifestPath = NodePath.join(work, "ci-hosts.json");
    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        {
          name: "worker-a",
          priority: 1,
          ssh: "worker-a-ssh",
          role: "ci",
          data_root: "/srv/ci",
          sudo: true,
        },
      ],
      toolchain: {
        uv: { version: ">=0.14.0", base: true, probe: "uv --version", install: "install-uv" },
        docker: {
          version: ">=29.0",
          base: true,
          probe: "docker --version",
          install: null,
          root: { linux: "/usr/bin/apt-get install -y docker-ce" },
        },
      },
    };
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
    // Pre-upgrade cached probe still shows old uv 0.13.9 (below new catalog floor 0.14.0).
    writeProbeFile(NodePath.join(queueRoot, "hosts", "worker-a.probe"), {
      __os: "linux",
      __arch: "x86_64",
      __home: "/srv/ci",
      __prefix_drift: "ok",
      uv: "0.13.9",
      docker: "28.0.0",
    });

    const self = { pid: process.pid, startTicks: null };
    const lockPath = hostMaintenanceLockPath(queueRoot, "worker-a");
    expect(claimLock(lockPath, self, () => true)).toBe(true);
    try {
      let liveProbeAttempted = false;
      const placer = manifestCiPlacer({
        queueRoot,
        manifestPath,
        discoverPeerLinkHosts: async () => ({ peers: [] }),
        deps: {
          runRemote: async () => {
            liveProbeAttempted = true;
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      });
      const decl = parseShipDeclaration(
        "ship_repo=demo\nship_gh_repo=acme/demo\nship_ci=true\nship_ci_tool=uv@=0.14.0\n",
      );
      const placed = await placer({ jobId: "1", decl, activeLeases: [] });
      expect(liveProbeAttempted).toBe(false);
      expect(placed).toEqual({ kind: "wait", reason: "ci_hosts_maintenance hosts=worker-a" });
    } finally {
      releaseLock(lockPath, self);
    }

    // Approved root grant whose host becomes busy mid-approval must NOT persist root cooldown.
    let approvalCalled = false;
    const rec = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      freshProbe: true,
      deps: {
        runRemote: async () => ({
          exitCode: 0,
          stdout:
            "__os\tlinux\n__arch\tx86_64\n__home\t/srv/ci\n__prefix_drift\tok\nuv\t0.14.0\ndocker\t28.0.0\n",
          stderr: "",
        }),
      },
      requestRootApproval: async () => {
        approvalCalled = true;
        // Simulate a CI job claiming worker-a while the owner was approving the root prompt.
        makeOpenJob(queueRoot, "worker-a");
        return { approved: true };
      },
    });
    expect(approvalCalled).toBe(true);
    expect(rec.skippedInFlight).toEqual(["worker-a"]);
    const saved = readToolDriftReconcileState(queueRoot);
    expect(saved.hosts["worker-a"]?.lastRootRequestAtMs).toBeUndefined();
  });
});

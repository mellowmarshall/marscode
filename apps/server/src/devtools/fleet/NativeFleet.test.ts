// oxlint-disable effecttsgo/node-builtin-import -- Real unit and HTTP/SSE integration tests for native T3 fleet telemetry.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { setCiHostAvailability } from "@t3tools/ship-queue/hostProbe";
import {
  AuthAccessWriteScope,
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { IsoDateTime, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as GitManager from "../../git/GitManager.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as DevtoolsHttp from "../DevtoolsHttp.ts";
import * as JobRegistry from "../jobs/JobRegistry.ts";
import { handleNativeFleetRequest } from "./FleetRoutes.ts";
import { createFleetEventStream, type FleetSseListener } from "./FleetSseStream.ts";
import { NativeFleetService } from "./NativeFleetService.ts";
import { makeNativeFleetFromContext } from "./NativeFleetWiring.ts";
import {
  NativeHostSampler,
  parseGpuLines,
  parseNvidiaSmiCsv,
  parseProcMeminfo,
  parseProcStat,
} from "./NativeHostSampler.ts";
import {
  parseDockerPorts,
  parseDockerPsLines,
  parseDockerStatsLines,
  parseLsofListeners,
  parseSizeBytes,
  parseSsListeners,
} from "./DockerPsParser.ts";
import { createDockerCommandRunner } from "./LocalProcessInspect.ts";
import {
  devListenerServiceLabel,
  isDockerForwarderProc,
  PROTECTED_APP_CMD_RE,
} from "./DevListenerPolicy.ts";
import { NativeServersScanner } from "./NativeServersScanner.ts";
import {
  isProtectedSessionProcess,
  parseDarwinCommOutput,
  parseEtimeSeconds,
  parsePsOutput,
  NativeSessionsScanner,
} from "./NativeSessionsScanner.ts";
import { parseRemoteProbeOutput } from "./RemoteProbeParser.ts";
import { RemoteNodeProber, sanitizePeerNodeState } from "./RemoteNodeProber.ts";

const FIXED_EPOCH_MS = 1_764_054_000_000;
const cleanupDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join("/tmp", prefix));
  NodeFS.chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    NodeFS.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("NativeHostSampler parsers and sampling", () => {
  it("parses /proc/stat, /proc/meminfo, sysfs DRM, and nvidia-smi CSV accurately", () => {
    const stat = parseProcStat(
      [
        "cpu  1000 100 500 8000 400 0 0 0 0 0",
        "cpu0 500 50 250 4000 200 0 0 0 0 0",
        "cpu1 500 50 250 4000 200 0 0 0 0 0",
      ].join("\n"),
    );
    expect(stat).toEqual({ idle: 8400, total: 10000, cpus: 2 });

    const mem = parseProcMeminfo(
      [
        "MemTotal:       16384000 kB",
        "MemFree:         2000000 kB",
        "MemAvailable:    6384000 kB",
      ].join("\n"),
    );
    expect(mem).toEqual({ used: 10000000 * 1024, total: 16384000 * 1024 });

    const gpuMulti = parseGpuLines(["SYSFS 12 1000 4000", "NV 45 2048 10240"].join("\n"));
    expect(gpuMulti).toEqual({
      busy_pct: 45,
      vram_used: 2048 * 1024 * 1024,
      vram_total: 10240 * 1024 * 1024,
    });

    const nv = parseNvidiaSmiCsv("37, 1500, 10240\n");
    expect(nv).toEqual({
      busy_pct: 37,
      vram_used: 1500 * 1024 * 1024,
      vram_total: 10240 * 1024 * 1024,
    });
  });

  it("samples synthetic proc/drm directories, seeds from HostResources, and accumulates history", async () => {
    const root = mkTempDir("t3-host-sampler-");
    const procDir = NodePath.join(root, "proc");
    const drmDir = NodePath.join(root, "drm");
    const card0 = NodePath.join(drmDir, "card0", "device");
    NodeFS.mkdirSync(procDir, { recursive: true });
    NodeFS.mkdirSync(card0, { recursive: true });

    NodeFS.writeFileSync(
      NodePath.join(procDir, "stat"),
      "cpu  100 0 100 800 0 0 0 0\ncpu0 50 0 50 400 0 0 0 0\ncpu1 50 0 50 400 0 0 0 0\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(procDir, "meminfo"),
      "MemTotal:       8000000 kB\nMemAvailable:   3000000 kB\n",
    );
    NodeFS.writeFileSync(NodePath.join(card0, "gpu_busy_percent"), "62\n");
    NodeFS.writeFileSync(NodePath.join(card0, "mem_info_vram_used"), "1073741824\n");
    NodeFS.writeFileSync(NodePath.join(card0, "mem_info_vram_total"), "8589934592\n");

    const sampler = new NativeHostSampler({
      hostname: "test-host",
      platform: "linux",
      procRoot: procDir,
      drmRoot: drmDir,
      mounts: [{ path: root, label: "tmp" }],
      readHostResources: async () => ({
        sampledAt: FIXED_EPOCH_MS,
        cpuUtilization: 0.25,
        cpuCount: 2,
        availableMemoryBytes: 3_000_000 * 1024,
        totalMemoryBytes: 8_000_000 * 1024,
      }),
      readDesktopPower: async () => ({
        source: "electron-main",
        idle: "false",
        idleSeconds: 0,
        locked: "false",
        suspended: false,
        onBattery: "false",
        lowPowerMode: "false",
        thermalState: "nominal",
        stale: false,
        updatedAt: DateTime.makeUnsafe(FIXED_EPOCH_MS),
      }),
    });

    const first = await sampler.sample();
    expect(first.host.name).toBe("test-host");
    expect(first.host.cpus).toBe(2);
    expect(first.host.cpu_pct).toBe(25);
    expect(first.host.cpu_hist).toEqual([25]);
    expect(first.host.gpu?.busy_pct).toBe(62);
    expect(first.host.gpu?.vram_total).toBe(8589934592);
    expect(first.host.disks.length).toBe(1);
    expect(first.power.power).toBe("ac");

    // Advance /proc/stat by 500 busy + 500 idle = 50% CPU
    NodeFS.writeFileSync(
      NodePath.join(procDir, "stat"),
      "cpu  400 0 300 1300 0 0 0 0\ncpu0 200 0 150 650 0 0 0 0\ncpu1 200 0 150 650 0 0 0 0\n",
    );
    const second = await sampler.sample({ preferFastLinux: true });
    expect(second.host.cpu_pct).toBe(50);
    expect(second.host.cpu_hist).toEqual([25, 50]);
    expect(second.host.gpu?.busy_hist).toEqual([62, 62]);
  });

  it("refreshes CPU and memory on non-Linux hosts past the first sample even when preferFastLinux is set", async () => {
    const root = mkTempDir("t3-host-sampler-darwin-");
    let sampleIndex = 0;
    const samples = [
      {
        sampledAt: FIXED_EPOCH_MS,
        cpuUtilization: 0.2,
        cpuCount: 10,
        availableMemoryBytes: 12 * 1024 ** 3,
        totalMemoryBytes: 32 * 1024 ** 3,
      },
      {
        sampledAt: FIXED_EPOCH_MS + 5_000,
        cpuUtilization: 0.65,
        cpuCount: 10,
        availableMemoryBytes: 8 * 1024 ** 3,
        totalMemoryBytes: 32 * 1024 ** 3,
      },
    ];
    const sampler = new NativeHostSampler({
      hostname: "mac-studio",
      platform: "darwin",
      mounts: [{ path: root, label: "tmp" }],
      readHostResources: async () => samples[Math.min(sampleIndex++, samples.length - 1)]!,
    });

    const first = await sampler.sample({ preferFastLinux: true });
    expect(first.host.cpu_pct).toBe(20);
    expect(first.host.cpu_hist).toEqual([20]);
    expect(first.host.mem.used).toBe(20 * 1024 ** 3);

    const second = await sampler.sample({ preferFastLinux: true });
    expect(sampleIndex).toBe(2);
    expect(second.host.cpu_pct).toBe(65);
    expect(second.host.cpu_hist).toEqual([20, 65]);
    expect(second.host.mem.used).toBe(24 * 1024 ** 3);
  });

  it("reuses the shared HostResources GPU sampler without duplicate nvidia-smi queries", async () => {
    const root = mkTempDir("t3-host-sampler-shared-gpu-");
    let nvidiaCalls = 0;
    const sampler = new NativeHostSampler({
      hostname: "gpu-host",
      platform: "linux",
      drmRoot: NodePath.join(root, "missing-drm"),
      mounts: [{ path: root, label: "tmp" }],
      execNvidiaSmi: async () => {
        nvidiaCalls += 1;
        return "99, 1000, 8000\n";
      },
      readGpu: async () => ({
        utilization: 0.42,
        vramUsedBytes: 2 * 1024 ** 3,
        vramTotalBytes: 16 * 1024 ** 3,
      }),
    });

    const first = await sampler.sample({ preferFastLinux: true });
    expect(nvidiaCalls).toBe(0);
    expect(first.host.gpu).toEqual({
      busy_pct: 42,
      busy_hist: [42],
      vram_used: 2 * 1024 ** 3,
      vram_total: 16 * 1024 ** 3,
    });
  });
});

describe("NativeServersScanner and NativeSessionsScanner parsers & self-protection", () => {
  it("parses Docker ps output, ports, sizes, ss listeners, and ps process rows", () => {
    expect(parseSizeBytes("256MiB")).toBe(256 * 1024 * 1024);
    expect(
      parseDockerPorts(
        "127.0.0.1:5432->5432/tcp, 0.0.0.0:3000->3000/tcp, 192.168.1.187:8080->8080/tcp, [::1]:9090->9090/tcp, 999.0.0.1:7000->7000/tcp",
      ),
    ).toEqual([
      { port: 5432, to: 5432, proto: "http", url: "http://127.0.0.1:5432" },
      { port: 3000, to: 3000, proto: "http", url: "http://127.0.0.1:3000" },
      { port: 8080, to: 8080, proto: "http", url: "http://192.168.1.187:8080" },
      { port: 9090, to: 9090, proto: "http", url: "http://[::1]:9090" },
    ]);

    const rows = parseDockerPsLines(
      [
        "abc123456789\tmyapp-web-1\trunning\tUp 2 hours\tnode:24\tmyapp\tweb\tfalse\t/work/myapp\t127.0.0.1:3000->3000/tcp",
        "def987654321\tmyapp-run-1\texited\tExited (0)\tnode:24\tmyapp\tweb\ttrue\t/work/myapp\t",
      ].join("\n"),
      new Map([["abc123456789", { cpuPct: 4.5, memBytes: 128 * 1024 * 1024 }]]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "myapp/web",
      project: "myapp",
      service: "web",
      state: "up",
      port: 3000,
      cpu_pct: 4.5,
      uptime_s: 7200,
    });

    const listeners = parseSsListeners(
      'LISTEN 0 511 127.0.0.1:5173 0.0.0.0:* users:(("node",pid=4242,fd=21))\n',
    );
    expect(listeners).toEqual([{ port: 5173, pid: 4242, procName: "node" }]);

    expect(parseEtimeSeconds("1-02:03:04")).toBe(86400 + 7200 + 180 + 4);
    const procs = parsePsOutput(
      [
        " 1234     1 42.5 524288 05:10 R node server.js",
        " 9999   100  5.0 600000 10:00 S /Applications/T3 Code.app/Contents/MacOS/T3 Code --no-sandbox",
      ].join("\n"),
    );
    expect(procs).toHaveLength(2);
    expect(procs[0]).toMatchObject({
      pid: 1234,
      cpuPct: 42.5,
      memBytes: 524288 * 1024,
      ageSeconds: 310,
      comm: "node",
    });
    expect(procs[1]?.args).toContain("T3 Code.app");
  });

  it("labels dev listeners by project directory, not by `/` or the user's home directory", () => {
    expect(devListenerServiceLabel("node", "/home/dev/Dev/project-a", "/home/dev")).toBe(
      "project-a (node)",
    );
    expect(devListenerServiceLabel("node", "/home/dev", "/home/dev")).toBe("node");
    expect(devListenerServiceLabel("node", "/home/dev/", "/home/dev")).toBe("node");
    expect(devListenerServiceLabel("node", "/", "/home/dev")).toBe("node");
    expect(devListenerServiceLabel("node", undefined, "/home/dev")).toBe("node");
    // Another user's home basename is a real directory name, not the local home.
    expect(devListenerServiceLabel("vite", "/home/ops", "/home/dev")).toBe("ops (vite)");
  });

  it("refuses to stop T3's own PID, arbitrary unscanned containers, or non-Linux sessions", async () => {
    const scanner = new NativeServersScanner("linux");
    const res = await scanner.controlServer("stop", `dev:${process.pid}:3000`, {
      pid: process.pid,
    });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/protected/i);

    // Arbitrary container name not in scanned list must be rejected
    const bogus = await scanner.controlServer("stop", "bogus/svc", {
      container: "arbitrary-unscanned-container",
    });
    expect(bogus.ok).toBe(false);

    // Non-Linux session close must be refused
    const darwinSessions = new NativeSessionsScanner("darwin");
    const darwinRes = await darwinSessions.closeSession("proc:9999");
    expect(darwinRes.ok).toBe(false);
    expect(darwinRes.message).toMatch(/Linux only/i);
  });
});

describe("RemoteNodeProber peer-first and SSH fallback", () => {
  it("prefers T3 PeerLink /api/devtools/fleet/self with zero SSH calls", async () => {
    let sshCalls = 0;
    const prober = new RemoteNodeProber({
      listPeerLinks: async () => [
        {
          environmentId: "env-host-c",
          label: "host-c-wsl WSL",
          resolve: async () => ({ url: "https://host-c.example.ts.net", token: "tok_123" }),
        },
      ],
      fetchJson: async (url, token) => {
        expect(url).toBe("https://host-c.example.ts.net/api/devtools/fleet/self");
        expect(token).toBe("tok_123");
        return {
          host: {
            name: "host-c",
            uptime_s: 4000,
            load1: 0.75,
            cpus: 16,
            cpu_pct: 12.5,
            cpu_hist: [10, 12.5],
            mem: { used: 4_000_000_000, total: 12_000_000_000 },
            disks: [{ mount: "/", label: "root (/home)", used: 100, total: 1000 }],
            gpu: { busy_pct: 20, busy_hist: [20], vram_used: 1024, vram_total: 10240 },
            ts: "2026-11-25T07:00:00Z",
          },
          servers: [],
          status: "up",
          updated_at: "2026-11-25T07:00:00Z",
        };
      },
      runSshProbe: async () => {
        sshCalls += 1;
        return null;
      },
    });

    const node = await prober.probeTarget({ name: "host-c", ssh: "host-c-wsl" });
    expect(sshCalls).toBe(0);
    expect(node.status).toBe("up");
    expect(node.host.cpus).toBe(16);
    expect(node.host.cpu_pct).toBe(12.5);
    expect(node.host.gpu?.vram_total).toBe(10240);

    // Malformed peer payloads (missing cpu_hist, non-array disks, injected keys) never throw or leak
    const sanitized = sanitizePeerNodeState(
      {
        host: { name: "bad-peer", cpus: 4, cpu_hist: "not-an-array", disks: null },
        injectedKey: "evil",
      },
      { name: "bad-peer", ssh: "bad-peer" },
    );
    expect(sanitized).not.toBeNull();
    expect(sanitized?.host.cpu_hist).toEqual([]);
    expect(sanitized?.host.disks).toEqual([]);
    expect("injectedKey" in (sanitized as unknown as Record<string, unknown>)).toBe(false);
  });

  it("matches peer labels across the local user's `<user>-` hostname prefix only", async () => {
    const fetched: string[] = [];
    const makeProber = (localUsername: string) =>
      new RemoteNodeProber({
        localUsername,
        listPeerLinks: async () => [
          {
            environmentId: "env-b",
            label: "host-b",
            resolve: async () => ({ url: "https://host-b.example.ts.net", token: "tok" }),
          },
        ],
        fetchJson: async (url) => {
          fetched.push(url);
          return { host: { name: "dev-host-b", cpus: 8 }, servers: [], status: "up" };
        },
        runSshProbe: async () => null,
      });

    const matched = await makeProber("Dev").probeTarget({ name: "dev-host-b", ssh: "dev-host-b" });
    expect(matched.status).toBe("up");
    expect(fetched).toEqual(["https://host-b.example.ts.net/api/devtools/fleet/self"]);

    fetched.length = 0;
    const otherUser = await makeProber("ops").probeTarget({
      name: "dev-host-b",
      ssh: "dev-host-b",
    });
    expect(fetched).toEqual([]);
    expect(otherUser.status).not.toBe("up");
  });

  it("parses Linux and macOS SSH fallback probes accurately", () => {
    const linuxOut = [
      "---OS---",
      "Linux",
      "---LOAD---",
      "1.42",
      "---CPUS---",
      "12",
      "---UPTIME---",
      "9001.55",
      "---MEMINFO---",
      "MemTotal: 16000000 kB",
      "MemAvailable: 6000000 kB",
      "---DISK---",
      "Filesystem 1024-blocks Used Available Capacity Mounted on",
      "/dev/nvme0n1p2 1000000 400000 600000 40% /",
      "---GPU---",
      "NV 30 2000 8000",
      "---CPU---",
      "cpu  100 0 100 800 0 0 0 0",
      "cpu  200 0 200 1200 0 0 0 0",
      "---DOCKER---",
      "---END---",
    ].join("\n");

    const linuxNode = parseRemoteProbeOutput("host-b", linuxOut, "host-b");
    expect(linuxNode.status).toBe("up");
    expect(linuxNode.host.cpus).toBe(12);
    expect(linuxNode.host.cpu_pct).toBe(33.3);
    expect(linuxNode.host.load1).toBe(1.42);
    expect(linuxNode.host.gpu?.busy_pct).toBe(30);
    expect(linuxNode.host.disks[0]?.mount).toBe("/");

    const darwinOut = [
      "---OS---",
      "Darwin",
      "---LOAD---",
      "2.15",
      "---CPUS---",
      "10",
      "---BOOT---",
      String(Math.floor(FIXED_EPOCH_MS / 1000) - 3600),
      "---VMSTAT---",
      "16384",
      String(24 * 1024 ** 3),
      "Pages free: 100000.",
      "Pages inactive: 200000.",
      "Pages speculative: 10000.",
      "---DISK---",
      "Filesystem 1024-blocks Used Available Capacity Mounted on",
      "/dev/disk3s5 500000000 200000000 300000000 40% /System/Volumes/Data",
      "---POWER---",
      "Now drawing from 'Battery Power'",
      "---CPU---",
      "CPU usage: 10.0% user, 5.0% sys, 85.0% idle",
      "CPU usage: 22.5% user, 7.5% sys, 70.0% idle",
      "---DOCKER---",
      "---END---",
    ].join("\n");

    const macNode = parseRemoteProbeOutput("host-d", darwinOut, "host-d");
    expect(macNode.host.cpus).toBe(10);
    expect(macNode.host.cpu_pct).toBe(30);
    expect(macNode.power).toBe("battery");
    expect(macNode.host.disks[0]?.label).toBe("macOS");
  });
});

describe("NativeFleetService + DevtoolsHttp integration + in-memory routing parity", () => {
  it("serves capabilities, /fleet/self, /devdeck/snapshot, SSE, and feeds ship-queue routing in memory without writing fleet-nodes.json", async () => {
    const stateDir = mkTempDir("t3-fleet-state-");
    const fleet = new NativeFleetService({
      hostname: "ci-host-primary",
      stateDir,
      enableBackgroundPolling: false,
      readHostResources: async () => ({
        sampledAt: FIXED_EPOCH_MS,
        cpuUtilization: 0.2,
        cpuCount: 16,
        availableMemoryBytes: 32 * 1024 ** 3,
        totalMemoryBytes: 64 * 1024 ** 3,
      }),
    });

    try {
      const snap = await fleet.getSnapshot();
      expect((snap.host as { name: string; cpus: number }).name).toBe("ci-host-primary");
      expect((snap.host as { cpus: number }).cpus).toBe(16);

      // Legacy fleet-nodes.json file handoff is retired.
      const nodesPath = NodePath.join(stateDir, "fleet-nodes.json");
      expect(NodeFS.existsSync(nodesPath)).toBe(false);

      // Verify native route dispatcher
      const kickRes = await handleNativeFleetRequest(fleet, "POST", "/api/nodes/ci-worker-1/kick");
      expect(kickRes.status).toBe(200);
      const devStopRes = await handleNativeFleetRequest(
        fleet,
        "POST",
        "/api/servers/dev%3A1234%3A5173/stop",
      );
      expect(devStopRes.status).toBe(202);
      const remoteCloseRes = await handleNativeFleetRequest(
        fleet,
        "POST",
        "/api/sessions/proc%3A9999/close?node=remote-host",
      );
      expect(remoteCloseRes.status).toBe(400);
      const localCloseRes = await handleNativeFleetRequest(
        fleet,
        "POST",
        "/api/sessions/proc%3A9999/close?node=ci-host-primary",
      );
      expect(localCloseRes.status).toBe(202);

      // Verify DevtoolsHttp serves nativeFleet without DevDeck running
      const reg = JobRegistry.makeJobRegistry({ enableShipBridge: false });
      const scopes: ReadonlyArray<AuthEnvironmentScope> = [
        AuthDiagnosticsReadScope,
        AuthOrchestrationReadScope,
        AuthTerminalOperateScope,
        AuthAccessWriteScope,
      ];
      let httpAuthCalls = 0;
      const testLayer = DevtoolsHttp.makeLayer({ startBroker: false, nativeFleet: fleet }).pipe(
        Layer.provide(Layer.succeed(JobRegistry.JobRegistry, reg)),
        Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
        Layer.provideMerge(Layer.succeed(HostProcess.Hostname, "ci-host-primary")),
        Layer.provideMerge(Path.layer),
        Layer.provideMerge(
          Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
            authenticateMcpClient: (request: {
              readonly headers: Record<string, string | undefined>;
            }) => {
              const auth = request.headers.authorization ?? "";
              if (auth === "Bearer peer-link-token") {
                return Effect.succeed({
                  sessionId: "peer-sess-1",
                  label: "peer-node",
                  access: "read-only" as const,
                  peerLink: true,
                });
              }
              if (auth === "Bearer non-peer-mcp-token") {
                return Effect.succeed({
                  sessionId: "mcp-sess-1",
                  label: "regular-mcp",
                  access: "read-only" as const,
                  peerLink: false,
                });
              }
              if (auth === "Bearer auth-internal-err") {
                return Effect.fail(
                  new EnvironmentAuth.ServerAuthSessionCredentialValidationError({
                    cause: new Error("db unavailable"),
                  }),
                );
              }
              return Effect.fail(
                new EnvironmentAuth.ServerAuthInvalidCredentialError({
                  diagnostic: "not an mcp token",
                }),
              );
            },
            authenticateHttpRequest: (request: {
              readonly headers: Record<string, string | undefined>;
            }) => {
              httpAuthCalls += 1;
              const auth = request.headers.authorization ?? "";
              if (auth === "Bearer non-peer-mcp-token") {
                return Effect.fail(
                  new EnvironmentAuth.ServerAuthInvalidCredentialError({
                    diagnostic: "mcp tokens are rejected on http routes",
                  }),
                );
              }
              if (auth === "Bearer no-orch-scope") {
                return Effect.succeed({
                  sessionId: "sess-limited",
                  subject: "limited-user",
                  method: "bearer-access-token" as const,
                  scopes: [AuthDiagnosticsReadScope],
                  issuedAt: "2026-01-01T00:00:00.000Z",
                  expiresAt: "2099-01-01T00:00:00.000Z",
                });
              }
              return Effect.succeed({
                sessionId: "sess-1",
                subject: "owner-local",
                method: "browser-session-cookie" as const,
                scopes,
                issuedAt: "2026-01-01T00:00:00.000Z",
                expiresAt: "2099-01-01T00:00:00.000Z",
              });
            },
            authenticateWebSocketUpgrade: () =>
              Effect.succeed({
                sessionId: "sess-1",
                subject: "owner-local",
                method: "browser-session-cookie" as const,
                scopes,
                issuedAt: "2026-01-01T00:00:00.000Z",
                expiresAt: "2099-01-01T00:00:00.000Z",
              }),
          } as unknown as typeof EnvironmentAuth.EnvironmentAuth.Service),
        ),
        Layer.provideMerge(
          Layer.succeed(SessionStore.SessionStore, {
            cookieName: "t3_session",
            legacyCookieName: undefined,
            awaitInvalidation: () => Effect.never,
          } as unknown as typeof SessionStore.SessionStore.Service),
        ),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(NodeServices.layer),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(testLayer, { disableLogger: true });

      try {
        const capsRes = await handler(new Request("http://127.0.0.1/api/devtools/capabilities"));
        expect(capsRes.status).toBe(200);
        const caps = (await capsRes.json()) as {
          nativeFleet: boolean;
          devdeckReachable: boolean;
          devdeckPassiveSupported: boolean;
          tools: { playbook: boolean; devdeck: boolean };
          services: { devdeck: string };
        };
        expect(caps.nativeFleet).toBe(true);
        expect(caps.devdeckReachable).toBe(true);
        expect(caps.devdeckPassiveSupported).toBe(true);
        expect(caps.tools.playbook).toBe(true);
        expect(caps.tools.devdeck).toBe(true);
        expect(caps.services.devdeck).toBe("reachable");

        const callsBeforePeer = httpAuthCalls;
        const peerSelfRes = await handler(
          new Request("http://127.0.0.1/api/devtools/fleet/self", {
            headers: { authorization: "Bearer peer-link-token" },
          }),
        );
        expect(peerSelfRes.status).toBe(200);
        expect(httpAuthCalls).toBe(callsBeforePeer);

        const nonPeerSelfRes = await handler(
          new Request("http://127.0.0.1/api/devtools/fleet/self", {
            headers: { authorization: "Bearer non-peer-mcp-token" },
          }),
        );
        expect(nonPeerSelfRes.status).toBe(401);

        const internalErrSelfRes = await handler(
          new Request("http://127.0.0.1/api/devtools/fleet/self", {
            headers: { authorization: "Bearer auth-internal-err" },
          }),
        );
        expect(internalErrSelfRes.status).toBe(500);

        const noScopeSelfRes = await handler(
          new Request("http://127.0.0.1/api/devtools/fleet/self", {
            headers: { authorization: "Bearer no-orch-scope" },
          }),
        );
        expect(noScopeSelfRes.status).toBe(403);

        const userBearerSelfRes = await handler(
          new Request("http://127.0.0.1/api/devtools/fleet/self", {
            headers: { authorization: "Bearer regular-user-token" },
          }),
        );
        expect(userBearerSelfRes.status).toBe(200);

        const selfRes = await handler(new Request("http://127.0.0.1/api/devtools/fleet/self"));
        expect(selfRes.status).toBe(200);
        const selfBody = (await selfRes.json()) as {
          host: { name: string };
          servers: Array<Record<string, unknown>>;
          sessions?: Array<Record<string, unknown>>;
        };
        expect(selfBody.host.name).toBe("ci-host-primary");
        expect(Array.isArray(selfBody.sessions)).toBe(true);
        for (const s of selfBody.sessions ?? []) {
          expect(s.pid).toBeUndefined();
          expect(s.command).toBeUndefined();
          expect(s.cwd).toBeUndefined();
          expect(s.close_allowed).toBe(false);
        }
        for (const s of selfBody.servers) {
          expect(s.pid).toBeUndefined();
          expect(s.cwd).toBeUndefined();
        }

        const snapRes = await handler(
          new Request("http://127.0.0.1/api/devtools/devdeck/snapshot"),
        );
        expect(snapRes.status).toBe(200);
        const snapBody = (await snapRes.json()) as {
          host: { name: string };
          nodes: Record<string, unknown>;
        };
        expect(snapBody.host.name).toBe("ci-host-primary");
        expect(snapBody.nodes["ci-host-primary"]).toBeDefined();
      } finally {
        await dispose();
      }
    } finally {
      fleet.close();
    }
  });

  it("omits cached Docker CPU/RAM stats on stopped containers", () => {
    const stdout = [
      "abc123456789\tweb-up\trunning\tUp 5 minutes\tnginx:1\tproj\tweb\tfalse\t/srv\t127.0.0.1:8080->80/tcp",
      "def987654321\tweb-down\texited\tExited (0) 2 minutes ago\tnginx:1\tproj\tworker\tfalse\t/srv\t",
    ].join("\n");
    const stats = new Map([
      ["abc123456789", { cpuPct: 12.5, memBytes: 1024 }],
      ["def987654321", { cpuPct: 45.0, memBytes: 2048 }],
    ]);
    const items = parseDockerPsLines(stdout, stats);
    expect(items.find((s) => s.container === "web-up")).toMatchObject({
      state: "up",
      cpu_pct: 12.5,
      mem_bytes: 1024,
    });
    const stopped = items.find((s) => s.container === "web-down");
    expect(stopped?.state).toBe("stopped");
    expect(stopped?.cpu_pct).toBeUndefined();
    expect(stopped?.mem_bytes).toBeUndefined();
  });

  it("evicts hosts removed from ci-hosts.json in RemoteNodeProber.probeManifest", async () => {
    const prober = new RemoteNodeProber({
      runSshProbe: async () => null,
      listPeerLinks: async () => [],
    });
    await prober.probeManifest(
      [
        { name: "host-keep", ssh: "host-keep" },
        { name: "host-drop", ssh: "host-drop" },
      ],
      "local-host",
    );
    expect(Object.keys(prober.getCachedNodes()).toSorted()).toEqual(["host-drop", "host-keep"]);

    await prober.probeManifest([{ name: "host-keep", ssh: "host-keep" }], "local-host");
    expect(Object.keys(prober.getCachedNodes())).toEqual(["host-keep"]);

    await prober.probeManifest([], "local-host");
    expect(Object.keys(prober.getCachedNodes())).toEqual([]);
  });

  it("probes peer-linked hosts even if ci-hosts.json marks them ssh: null, and deduplicates loopback SSH self-probes", async () => {
    const sshCalls: string[] = [];
    let failLoopbackSsh = false;
    let failPeerList = false;
    const prober = new RemoteNodeProber({
      localUsername: "dev",
      localPlatform: "darwin",
      localMachineId: "uuid-local-mac",
      listPeerLinks: async () => {
        if (failPeerList) throw new Error("peer store busy");
        return [
          {
            environmentId: "env-linux-a",
            label: "dev-linux-a",
            resolve: async () => ({ url: "https://linux-a.example.ts.net", token: "tok-linux" }),
          },
        ];
      },
      fetchJson: async (url) => {
        if (url === "https://linux-a.example.ts.net/api/devtools/fleet/self") {
          return {
            host: {
              name: "dev-linux-a",
              platform: "linux",
              uptime_s: 3600,
              cpus: 16,
              cpu_pct: 9.5,
              cpu_hist: [9.5],
              mem: { used: 2_000_000_000, total: 16_000_000_000 },
              disks: [],
              ts: "2026-12-23T20:00:00Z",
            },
            servers: [],
            status: "up",
          };
        }
        return null;
      },
      runSshProbe: async (alias) => {
        sshCalls.push(alias);
        if (alias === "laptop-alias") {
          if (failLoopbackSsh) return null;
          return [
            "---OS---",
            "Darwin",
            "---HOSTNAME---",
            "Laptop-Host.local",
            "---MACHINEID---",
            "uuid-local-mac",
            "---LOAD---",
            "1.00",
            "---CPUS---",
            "10",
            "---BOOT---",
            "1764000000",
            "---VMSTAT---",
            "16384\n34359738368\nPages free: 100.\n",
            "---DISK---",
            "---POWER---",
            "Now drawing from 'AC Power'",
            "---PROCS---",
            "---CPU---",
            "CPU usage: 5.0% user, 2.0% sys, 93.0% idle",
            "---DOCKER---",
            "---END---",
          ].join("\n");
        }
        if (alias === "laptop-guest-linux") {
          // Same hostname as local Mac, but Linux OS -> MUST stay a distinct remote node (H1).
          return [
            "---OS---",
            "Linux",
            "---HOSTNAME---",
            "Laptop-Host",
            "---MACHINEID---",
            "machine-id-guest-linux",
            "---LOAD---",
            "0.50",
            "---CPUS---",
            "8",
            "---UPTIME---",
            "1200",
            "---MEMINFO---",
            "MemTotal: 8000000 kB\nMemAvailable: 4000000 kB",
            "---DISK---",
            "---PROCS---",
            "---CPU---",
            "---DOCKER---",
            "---END---",
          ].join("\n");
        }
        if (alias === "other-mac-same-hostname") {
          // Same OS and hostname, different machineId -> MUST stay distinct (H1).
          return [
            "---OS---",
            "Darwin",
            "---HOSTNAME---",
            "Laptop-Host.local",
            "---MACHINEID---",
            "uuid-other-mac",
            "---LOAD---",
            "0.30",
            "---CPUS---",
            "10",
            "---BOOT---",
            "1764000000",
            "---VMSTAT---",
            "16384\n34359738368\nPages free: 100.\n",
            "---DISK---",
            "---POWER---",
            "---PROCS---",
            "---CPU---",
            "---DOCKER---",
            "---END---",
          ].join("\n");
        }
        return null;
      },
    });

    const manifest = [
      { name: "dev-linux-a", ssh: null },
      { name: "laptop-alias", ssh: "laptop-alias" },
      { name: "laptop-guest-linux", ssh: "laptop-guest-linux" },
      { name: "other-mac-same-hostname", ssh: "other-mac-same-hostname" },
    ];
    const nodes = await prober.probeManifest(manifest, "Laptop-Host.local");

    expect(Object.keys(nodes).toSorted()).toEqual([
      "dev-linux-a",
      "laptop-guest-linux",
      "other-mac-same-hostname",
    ]);
    expect(nodes["dev-linux-a"]?.status).toBe("up");
    expect(nodes["dev-linux-a"]?.host.platform).toBe("linux");
    expect(nodes["laptop-guest-linux"]?.host.platform).toBe("linux");
    expect(nodes["other-mac-same-hostname"]?.host.platform).toBe("darwin");
    expect(prober.getLocalAliases()).toEqual(["laptop-alias"]);
    expect(sshCalls).toEqual(["laptop-alias", "laptop-guest-linux", "other-mac-same-hostname"]);

    // Transient SSH failure on a known loopback alias must NOT resurrect a duplicate offline node (M1),
    // and a failed peer-list read must NOT demote a known peer-linked remote host into localAliases (H2).
    failLoopbackSsh = true;
    failPeerList = true;
    const afterFailure = await prober.probeManifest(manifest, "Laptop-Host.local");
    expect(Object.keys(afterFailure).toSorted()).toEqual([
      "dev-linux-a",
      "laptop-guest-linux",
      "other-mac-same-hostname",
    ]);
    expect(afterFailure["dev-linux-a"]?.status).toBe("up");
    expect(prober.getLocalAliases()).toEqual(["laptop-alias"]);
  });

  it("does not let a WSL peer label hijack a real local ssh: null host entry", async () => {
    const prober = new RemoteNodeProber({
      localUsername: "dev",
      localPlatform: "win32",
      listPeerLinks: async () => [
        {
          environmentId: "env-wsl",
          label: "desk WSL",
          resolve: async () => ({ url: "https://desk-wsl.example.ts.net", token: "tok-wsl" }),
        },
      ],
      fetchJson: async () => ({
        host: { name: "desk-wsl", platform: "linux", cpus: 8 },
        status: "up",
      }),
      runSshProbe: async () => null,
    });
    const nodes = await prober.probeManifest([{ name: "desk", ssh: null }], "DESKTOP-AB12");
    expect(Object.keys(nodes)).toEqual([]);
    expect(prober.getLocalAliases()).toEqual(["desk"]);
  });

  it("records a manifest ssh: null entry whose name differs from localHostName as a local alias when no peer matches", async () => {
    const prober = new RemoteNodeProber({
      listPeerLinks: async () => [],
      runSshProbe: async () => null,
    });
    const nodes = await prober.probeManifest(
      [{ name: "laptop-alias", ssh: null }],
      "Laptop-Host.local",
    );
    expect(Object.keys(nodes)).toEqual([]);
    expect(prober.getLocalAliases()).toEqual(["laptop-alias"]);
  });

  it("does not probe an on-parent that is a local ssh: null alias regardless of manifest order", async () => {
    const sshCalls: string[] = [];
    const prober = new RemoteNodeProber({
      localPlatform: "darwin",
      listPeerLinks: async () => [],
      runSshProbe: async (alias) => {
        sshCalls.push(alias);
        if (alias === "guest-ssh") {
          return [
            "---OS---",
            "Linux",
            "---HOSTNAME---",
            "guest-vm",
            "---LOAD---",
            "0.25",
            "---CPUS---",
            "8",
            "---UPTIME---",
            "100",
            "---MEMINFO---",
            "MemTotal: 8000000 kB",
            "MemAvailable: 6000000 kB",
            "---DISK---",
            "---CPU---",
            "cpu  10 0 10 80 0 0 0 0",
            "cpu  12 0 10 178 0 0 0 0",
            "---END---",
          ].join("\n");
        }
        return null;
      },
    });

    // Guest appears BEFORE its local `ssh: null` parent alias in the manifest.
    const guestFirst = [
      { name: "guest", ssh: "guest-ssh", on: "laptop-alias" },
      { name: "laptop-alias", ssh: null },
    ];
    const nodesA = await prober.probeManifest(guestFirst, "Laptop-Host.local");
    expect(sshCalls).toEqual(["guest-ssh"]);
    expect(Object.keys(nodesA)).toEqual(["guest"]);
    expect(prober.getLocalAliases()).toEqual(["laptop-alias"]);

    // Also verify the reverse order (`laptop-alias` before `guest`) behaves identically.
    sshCalls.length = 0;
    const parentFirst = [
      { name: "laptop-alias", ssh: null },
      { name: "guest", ssh: "guest-ssh", on: "laptop-alias" },
    ];
    const nodesB = await prober.probeManifest(parentFirst, "Laptop-Host.local");
    expect(sshCalls).toEqual(["guest-ssh"]);
    expect(Object.keys(nodesB)).toEqual(["guest"]);
    expect(prober.getLocalAliases()).toEqual(["laptop-alias"]);
  });

  it("records a short local hostname from a remote-only guest on-parent as a local alias without SSH probing it", async () => {
    const sshCalls: string[] = [];
    const prober = new RemoteNodeProber({
      localPlatform: "darwin",
      listPeerLinks: async () => [],
      runSshProbe: async (alias) => {
        sshCalls.push(alias);
        return [
          "---OS---",
          "Linux",
          "---HOSTNAME---",
          "guest-vm",
          "---LOAD---",
          "0.10",
          "---CPUS---",
          "8",
          "---UPTIME---",
          "100",
          "---MEMINFO---",
          "MemTotal: 8000000 kB",
          "MemAvailable: 6000000 kB",
          "---DISK---",
          "---CPU---",
          "cpu  10 0 10 80 0 0 0 0",
          "cpu  11 0 10 179 0 0 0 0",
          "---END---",
        ].join("\n");
      },
    });

    const nodes = await prober.probeManifest(
      [{ name: "guest", ssh: "guest", on: "laptop" }],
      "laptop.local",
    );
    expect(sshCalls).toEqual(["guest"]);
    expect(Object.keys(nodes)).toEqual(["guest"]);
    expect(prober.getLocalAliases()).toEqual(["laptop"]);
  });

  it("still deduplicates a macOS loopback probe by IOPlatformUUID when the network hostname changes", async () => {
    const prober = new RemoteNodeProber({
      localPlatform: "darwin",
      localMachineId: "hw-uuid-mac-1",
      listPeerLinks: async () => [],
      runSshProbe: async () =>
        [
          "---OS---",
          "Darwin",
          "---HOSTNAME---",
          "Mac.lan",
          "---MACHINEID---",
          "hw-uuid-mac-1",
          "---CPUS---",
          "10",
          "---END---",
        ].join("\n"),
    });

    const nodes = await prober.probeManifest(
      [{ name: "mac-alias", ssh: "mac-alias" }],
      "laptop.local",
    );
    expect(Object.keys(nodes)).toEqual([]);
    expect(prober.getLocalAliases()).toEqual(["mac-alias"]);
  });

  it("re-probes an on-only loopback parent so repointing SSH promotes it to a remote node", async () => {
    let repointed = false;
    const sshCalls: string[] = [];
    const prober = new RemoteNodeProber({
      localPlatform: "darwin",
      localMachineId: "hw-uuid-mac-1",
      listPeerLinks: async () => [],
      runSshProbe: async (alias) => {
        sshCalls.push(alias);
        if (alias === "parent-alias" && !repointed) {
          return [
            "---OS---",
            "Darwin",
            "---HOSTNAME---",
            "laptop.local",
            "---MACHINEID---",
            "hw-uuid-mac-1",
            "---CPUS---",
            "10",
            "---END---",
          ].join("\n");
        }
        return [
          "---OS---",
          "Linux",
          "---HOSTNAME---",
          alias === "parent-alias" ? "remote-host" : "guest-vm",
          "---MACHINEID---",
          "remote-machine-id",
          "---LOAD---",
          "0.20",
          "---CPUS---",
          "8",
          "---UPTIME---",
          "100",
          "---MEMINFO---",
          "MemTotal: 8000000 kB",
          "MemAvailable: 6000000 kB",
          "---DISK---",
          "---CPU---",
          "cpu  10 0 10 80 0 0 0 0",
          "cpu  12 0 10 178 0 0 0 0",
          "---END---",
        ].join("\n");
      },
    });

    const manifest = [{ name: "guest", ssh: "guest", on: "parent-alias" }];
    const first = await prober.probeManifest(manifest, "laptop.local");
    expect(Object.keys(first)).toEqual(["guest"]);
    expect(prober.getLocalAliases()).toEqual(["parent-alias"]);

    repointed = true;
    sshCalls.length = 0;
    const second = await prober.probeManifest(manifest, "laptop.local");
    expect(sshCalls).toContain("parent-alias");
    expect(second["parent-alias"]?.status).toBe("up");
    expect(prober.getLocalAliases()).toEqual([]);
  });

  it("does not treat a cloned Linux VM with the same machine-id but different hostname as loopback", async () => {
    const prober = new RemoteNodeProber({
      localPlatform: "linux",
      localMachineId: "cloned-machine-id",
      listPeerLinks: async () => [],
      runSshProbe: async () =>
        [
          "---OS---",
          "Linux",
          "---HOSTNAME---",
          "vm-b",
          "---MACHINEID---",
          "cloned-machine-id",
          "---LOAD---",
          "0.40",
          "---CPUS---",
          "8",
          "---UPTIME---",
          "100",
          "---MEMINFO---",
          "MemTotal: 8000000 kB",
          "MemAvailable: 6000000 kB",
          "---DISK---",
          "---CPU---",
          "cpu  10 0 10 80 0 0 0 0",
          "cpu  15 0 10 175 0 0 0 0",
          "---END---",
        ].join("\n"),
    });

    const nodes = await prober.probeManifest([{ name: "vm-b", ssh: "vm-b" }], "vm-a");
    expect(nodes["vm-b"]?.status).toBe("up");
    expect(prober.getLocalAliases()).toEqual([]);
  });

  it("clears a prior loopback alias from localAliases immediately when a peer link takes over", async () => {
    let linked = false;
    const prober = new RemoteNodeProber({
      localPlatform: "darwin",
      localMachineId: "uuid-local",
      listPeerLinks: async () =>
        linked
          ? [
              {
                environmentId: "env-peer",
                label: "box-alias",
                resolve: async () => ({ url: "https://box.example.ts.net", token: "tok" }),
              },
            ]
          : [],
      fetchJson: async () => ({
        host: { name: "box-alias", platform: "darwin", cpus: 8 },
        status: "up",
      }),
      runSshProbe: async () =>
        [
          "---OS---",
          "Darwin",
          "---HOSTNAME---",
          "Laptop-Host.local",
          "---MACHINEID---",
          "uuid-local",
          "---CPUS---",
          "10",
          "---END---",
        ].join("\n"),
    });

    const manifest = [{ name: "box-alias", ssh: "box-alias" }];
    expect(Object.keys(await prober.probeManifest(manifest, "Laptop-Host.local"))).toEqual([]);
    expect(prober.getLocalAliases()).toEqual(["box-alias"]);

    // Once a real T3 peer link matches `box-alias`, it must be a remote node and NOT in localAliases.
    linked = true;
    const nodes = await prober.probeManifest(manifest, "Laptop-Host.local");
    expect(nodes["box-alias"]?.status).toBe("up");
    expect(prober.getLocalAliases()).toEqual([]);
  });

  it.effect(
    "preserves a peer-only ssh: null host through NativeFleetWiring when PeerLinks.names fails with PeerLinkError",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const tmp = yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fleet-wiring-peer-")),
            ),
            (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
          );
          const manifestPath = NodePath.join(tmp, "ci-hosts.json");
          NodeFS.writeFileSync(
            manifestPath,
            JSON.stringify({ schema: 1, hosts: [{ name: "linux-peer", ssh: null }] }),
          );

          const port = yield* Effect.acquireRelease(
            Effect.promise(async () => {
              const server = NodeHttp.createServer((req, res) => {
                if (req.url === "/api/devtools/fleet/self") {
                  res.writeHead(200, { "content-type": "application/json" });
                  res.end(
                    JSON.stringify({
                      host: { name: "linux-peer", platform: "linux", cpus: 16, cpu_pct: 20 },
                      status: "up",
                    }),
                  );
                  return;
                }
                res.writeHead(404);
                res.end();
              });
              await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
              const address = server.address();
              return {
                server,
                port: typeof address === "object" && address ? address.port : 0,
              };
            }),
            ({ server }) =>
              Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
          ).pipe(Effect.map((s) => s.port));

          let failNames = false;
          const peerLinksLayer = Layer.succeed(PeerLinks.PeerLinks, {
            names: Effect.suspend(() =>
              failNames
                ? Effect.fail(
                    new PeerLinkError({ reason: "disabled", message: "peer store unavailable" }),
                  )
                : Effect.succeed([{ environmentId: "env-linux-peer", label: "linux-peer" }]),
            ),
            resolve: () =>
              Effect.succeed({
                url: `http://127.0.0.1:${port}`,
                token: "tok-peer",
              }),
          } as unknown as typeof PeerLinks.PeerLinks.Service);

          const fleet = yield* makeNativeFleetFromContext({
            enableBackground: false,
            manifestPath,
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(HostProcess.Platform, "linux"),
                Layer.succeed(HostProcess.Hostname, "local-linux"),
                peerLinksLayer,
              ),
            ),
          );

          yield* Effect.promise(() => fleet.probeAllRemotes());
          const firstNodes = fleet.getNodesMap();
          expect(firstNodes["linux-peer"]?.status).toBe("up");
          expect(firstNodes["local-linux"]?.members).toBeUndefined();

          // Simulate a transient PeerLinkError from PeerLinks.names through the real Effect wiring.
          failNames = true;
          yield* Effect.promise(() => fleet.probeAllRemotes());
          const secondNodes = fleet.getNodesMap();
          expect(secondNodes["linux-peer"]?.status).toBe("up");
          expect(secondNodes["local-linux"]?.members).toBeUndefined();
        }),
      ),
  );

  it.live("excludes archived projects from NativeFleetWiring worktrees collection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const tmp = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fleet-wiring-wt-")),
          ),
          (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
        );
        const activeRepo = NodePath.join(tmp, "active-repo");
        const activeWt = NodePath.join(tmp, "active-wt");
        const archivedRepo = NodePath.join(tmp, "archived-repo");
        const archivedWt = NodePath.join(tmp, "archived-wt");
        NodeFS.mkdirSync(activeRepo, { recursive: true });
        NodeFS.mkdirSync(archivedRepo, { recursive: true });

        const platformLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
        const gitLayer = GitWorkflowService.layer.pipe(
          Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
          Layer.provideMerge(
            Layer.succeed(GitManager.GitManager, {
              branchPullRequest: () => Effect.succeed(null),
            } as unknown as typeof GitManager.GitManager.Service),
          ),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-fleet-wiring-wt-" }).pipe(
              Layer.provide(platformLayer),
            ),
          ),
          Layer.provideMerge(platformLayer),
        );

        const initRepoWithWorktree = (repoDir: string, wtDir: string, branch: string) =>
          Effect.gen(function* () {
            const driver = yield* GitVcsDriver.GitVcsDriver;
            const run = (args: ReadonlyArray<string>) =>
              driver.execute({
                operation: "test.wiringWorktree",
                cwd: repoDir,
                args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
              });
            yield* run(["init", "-b", "main"]);
            yield* run(["commit", "--allow-empty", "-m", "init"]);
            yield* run(["worktree", "add", "-b", branch, wtDir]);
          });

        const makeShell = (
          id: string,
          workspaceRoot: string,
          archivedAt: string | null,
        ): OrchestrationProjectShell => ({
          id: ProjectId.make(id),
          title: id,
          hasCustomTitle: false,
          workspaceRoot,
          repositoryIdentity: null,
          defaultModelSelection: null,
          defaultThreadEnvMode: null,
          autoPull: false,
          faviconPath: null,
          projectIcon: null,
          scripts: [],
          trackedFolders: [],
          pinnedAt: null,
          archivedAt: archivedAt === null ? null : IsoDateTime.make(archivedAt),
          createdAt: IsoDateTime.make("2026-10-01T00:00:00.000Z"),
          updatedAt: IsoDateTime.make("2026-10-01T00:00:00.000Z"),
        });

        const projectStoreLayer = Layer.succeed(ProjectStore.ProjectStoreV2, {
          listShells: () =>
            Effect.succeed([
              makeShell("proj-active", activeRepo, null),
              makeShell("proj-archived", archivedRepo, "2026-11-01T00:00:00.000Z"),
            ]),
        } as unknown as typeof ProjectStore.ProjectStoreV2.Service);

        const fullLayer = Layer.mergeAll(
          gitLayer,
          projectStoreLayer,
          Layer.succeed(HostProcess.Hostname, "local-host"),
        );

        yield* Effect.gen(function* () {
          yield* initRepoWithWorktree(activeRepo, activeWt, "feat/active");
          yield* initRepoWithWorktree(archivedRepo, archivedWt, "feat/archived");
          const fleet = yield* makeNativeFleetFromContext({ enableBackground: false });
          const panel = yield* Effect.promise(async () => {
            const controller = new AbortController();
            const reader = fleet
              .createEventStream(controller.signal, "/api/events?panels=worktrees")
              .getReader();
            const decoder = new TextDecoder();
            let buffer = "";
            try {
              for (;;) {
                const { value, done } = await reader.read();
                if (done) return null;
                buffer += decoder.decode(value, { stream: true });
                const match = /event: worktrees\ndata: (.+)\n\n/.exec(buffer);
                if (match?.[1]) return JSON.parse(match[1]) as unknown;
              }
            } finally {
              controller.abort();
              await reader.cancel().catch(() => undefined);
            }
          });
          expect(panel).not.toBeNull();
          const typed = panel as {
            readonly total: number;
            readonly repos: ReadonlyArray<{ readonly repo: string }>;
          };
          expect(typed.total).toBe(1);
          expect(typed.repos.map((r) => r.repo)).toEqual(["active-repo"]);
        }).pipe(Effect.provide(fullLayer));
      }),
    ),
  );

  it("delivers initial snapshot and coalesced hosts frames under SSE backpressure", async () => {
    const activeListeners = new Set<FleetSseListener>();
    const passiveListeners = new Set<FleetSseListener>();
    const controller = new AbortController();
    let resolveSnapshot!: (snap: Record<string, unknown>) => void;
    const snapPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveSnapshot = resolve;
    });

    const stream = createFleetEventStream({
      signal: controller.signal,
      apiPath: "/api/events",
      activeListeners,
      passiveListeners,
      onActiveStart: () => {
        for (const fn of activeListeners) {
          for (let i = 0; i < 6; i += 1) fn("host", { cpu_pct: i });
          fn("hosts", { report: { schema: 1, at: "", hosts: [{ name: "h1", ci_off: false }] } });
          fn("hosts", { report: { schema: 1, at: "", hosts: [{ name: "h1", ci_off: true }] } });
        }
      },
      onIdleStop: () => {},
      readInitialSnapshot: () => snapPromise,
    });

    resolveSnapshot({ hosts: { report: { schema: 1, at: "", hosts: [] } } });
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (let i = 0; i < 3; i += 1) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
      if (text.includes("event: hosts")) break;
    }
    controller.abort();
    await reader.cancel();

    expect(text.indexOf("event: snapshot")).toBe(0);
    expect(text).toContain("event: hosts");
    expect(text).toContain('"ci_off":true');
    expect(text).not.toContain('"ci_off":false');
  });

  it("emits SSE hosts update when an external CLI toggles .off on disk", async () => {
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fleet-hosts-sse-"));
    const stateDir = NodePath.join(tmp, "state");
    const queueRoot = NodePath.join(tmp, "queue");
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({ schema: 1, hosts: [{ name: "ci-a", ssh: null }] }),
    );
    const fleet = new NativeFleetService({
      hostname: "ci-a",
      stateDir,
      queueRoot,
      manifestPath,
      enableBackgroundPolling: false,
      activeScansIntervalMs: 25,
    });
    const controller = new AbortController();
    try {
      const stream = fleet.createEventStream(controller.signal, "/api/events?panels=hosts");
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buf = "";

      const readUntil = async (needle: string) => {
        while (!buf.includes(needle)) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buf += decoder.decode(chunk.value);
        }
      };

      await readUntil("event: snapshot");
      expect(buf).toContain('"ci_off":false');

      expect(
        setCiHostAvailability({
          queueRoot,
          hostName: "ci-a",
          enabled: false,
          actor: "external-cli",
          reason: "maintenance",
          manifestPath,
        }).ok,
      ).toBe(true);

      await readUntil('"ci_off":true');
      expect(buf).toContain("event: hosts");
      expect(buf).toContain('"ci_off_by":"external-cli"');
      controller.abort();
      await reader.cancel();
    } finally {
      fleet.close();
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Fleet macOS, Linux, procmon, and container fixes", () => {
  it("parses docker stats, macOS lsof listeners, and macOS ps comm paths with spaces", () => {
    const stats = parseDockerStatsLines(
      [
        "abc123456789\t1.18%\t276MiB / 11.73GiB",
        "def987654321\t12.44%\t1.5GiB / 15GiB",
        "bad-row",
      ].join("\n"),
    );
    expect(stats.get("abc123456789")).toEqual({ cpuPct: 1.2, memBytes: 276 * 1024 * 1024 });
    expect(stats.get("def987654321")).toEqual({
      cpuPct: 12.4,
      memBytes: Math.round(1.5 * 1024 ** 3),
    });
    expect(stats.has("bad-row")).toBe(false);

    const listeners = parseLsofListeners(
      [
        "p658",
        "crapportd",
        "f12",
        "n*:49857",
        "p26804",
        "cT3 Code (Nightly)",
        "f27",
        "n*:3773",
        "p27144",
        "cpython3.12",
        "f3",
        "n127.0.0.1:8787",
        "n[::1]:8787",
        "f4",
        "n127.0.0.1:80",
      ].join("\n"),
    );
    expect(listeners).toEqual([
      { port: 49857, pid: 658, procName: "rapportd" },
      { port: 3773, pid: 26804, procName: "T3 Code (Nightly)" },
      { port: 8787, pid: 27144, procName: "python3.12" },
    ]);

    const comms = parseDarwinCommOutput(
      [
        "  26804 /Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)",
        "  53487 /Applications/OrbStack.app/Contents/Frameworks/OrbStack Helper.app/Contents/MacOS/OrbStack Helper",
        "  42472 /Users/dev/.local/bin/node",
      ].join("\n"),
    );
    expect(comms.get(26804)).toBe("T3 Code (Nightly)");
    expect(comms.get(53487)).toBe("OrbStack Helper");
    expect(comms.get(42472)).toBe("node");
  });

  it("falls back to macOS/user docker paths on ENOENT and stops at real errors", async () => {
    const tried: string[] = [];
    const runner = createDockerCommandRunner({
      homeDir: "/Users/dev",
      execFile: async (bin) => {
        tried.push(bin);
        if (bin === "/Users/dev/.local/bin/docker") {
          return { ok: true, stdout: "ok\n", stderr: "", exitCode: 0 };
        }
        return { ok: false, stdout: "", stderr: "missing", exitCode: 1, errnoCode: "ENOENT" };
      },
    });
    expect((await runner(["ps"], 1000)).ok).toBe(true);
    expect(tried).toEqual([
      "docker",
      "/usr/local/bin/docker",
      "/opt/homebrew/bin/docker",
      "/Users/dev/.orbstack/bin/docker",
      "/Users/dev/.local/bin/docker",
    ]);

    tried.length = 0;
    expect((await runner(["stats"], 1000)).ok).toBe(true);
    expect(tried).toEqual(["/Users/dev/.local/bin/docker"]);

    const deniedTried: string[] = [];
    const denied = createDockerCommandRunner({
      homeDir: "/Users/dev",
      execFile: async (bin) => {
        deniedTried.push(bin);
        return { ok: false, stdout: "", stderr: "permission denied", exitCode: 1 };
      },
    });
    const res = await denied(["ps"], 1000);
    expect(res.ok).toBe(false);
    expect(deniedTried).toEqual(["docker"]);
  });

  it("keeps container stats populated across background scans and bounds slow peer stats waits", async () => {
    let statsCalls = 0;
    let failStats = false;
    let fakeNow = 1_000_000;
    const psLine =
      "abc123456789\tapp-db-1\trunning\tUp 5 minutes\tpostgres:17\tapp\tdb\tfalse\t/work/app\t127.0.0.1:5432->5432/tcp\n";
    const scanner = new NativeServersScanner("darwin", "/Users/dev", {
      now: () => fakeNow,
      peerStatsWaitMs: 50,
      execFile: async (bin, args) => {
        if (bin === "/bin/sh" && args[2] === "lsof") {
          return {
            ok: true,
            stdout:
              "p658\ncrapportd\nn*:49857\np26804\ncT3 Code (Nightly)\nn*:3773\np53487\ncOrbStack Helper\nn127.0.0.1:9100\np4001\ncvite\nn127.0.0.1:5173\n",
            stderr: "",
          };
        }
        if (args[0] === "ps") {
          return { ok: true, stdout: psLine, stderr: "" };
        }
        if (args[0] === "stats") {
          statsCalls += 1;
          if (failStats) {
            return { ok: false, stdout: "", stderr: "timed out", exitCode: 1 };
          }
          return {
            ok: true,
            stdout: "abc123456789\t2.5%\t256MiB / 8GiB\n",
            stderr: "",
          };
        }
        return { ok: false, stdout: "", stderr: "" };
      },
    });

    const first = await scanner.scan({ includeStats: true, awaitStats: true });
    expect(statsCalls).toBe(1);
    const db = first.find((s) => s.id === "app/db");
    expect(db).toMatchObject({
      state: "up",
      cpu_pct: 2.5,
      mem_bytes: 256 * 1024 * 1024,
    });
    // OrbStack Helper is skipped on macOS even when its port is not in dockerPorts.
    const dev = first.filter((s) => s.kind === "dev");
    expect(dev).toEqual([
      expect.objectContaining({
        id: "dev:4001:5173",
        service: "vite",
        port: 5173,
        can_stop: false,
      }),
    ]);

    // Ensure peer-side ensureStatsIfNeeded stays within cache TTL without running another stats call.
    await scanner.ensureStatsIfNeeded(true);
    expect(statsCalls).toBe(1);

    // M1: background scan (includeStats: false) at +30s keeps warm stats (< 45s) without blanking.
    fakeNow += 30_000;
    const bgScan = await scanner.scan({ includeStats: false });
    expect(bgScan.find((s) => s.id === "app/db")).toMatchObject({
      cpu_pct: 2.5,
      mem_bytes: 256 * 1024 * 1024,
    });
    expect(statsCalls).toBe(1);

    // Past max stale (+46s total): a failed refresh clears expired stats and sets retry backoff.
    fakeNow += 16_000;
    failStats = true;
    const staleScan = await scanner.scan({ includeStats: true, awaitStats: true });
    expect(statsCalls).toBe(2);
    expect(staleScan.find((s) => s.id === "app/db")?.cpu_pct).toBeUndefined();
    await scanner.ensureStatsIfNeeded(true);
    expect(statsCalls).toBe(2);

    // M2: a hung docker stats call returns after peerStatsWaitMs instead of stalling peer polls.
    let hungStatsCalls = 0;
    const hungScanner = new NativeServersScanner("darwin", "/Users/dev", {
      now: () => fakeNow,
      peerStatsWaitMs: 25,
      execFile: async (bin, args) => {
        if (bin === "/bin/sh" && args[2] === "lsof") {
          return { ok: true, stdout: "", stderr: "" };
        }
        if (args[0] === "ps") {
          return { ok: true, stdout: psLine, stderr: "" };
        }
        if (args[0] === "stats") {
          hungStatsCalls += 1;
          return new Promise(() => {});
        }
        return { ok: false, stdout: "", stderr: "" };
      },
    });
    const hungResult = await hungScanner.scan({ includeStats: true, awaitStats: true });
    expect(hungStatsCalls).toBe(1);
    expect(hungResult.find((s) => s.id === "app/db")).toMatchObject({ state: "up" });
  });

  it("sanitizes peer server ports while preserving peer redaction", () => {
    const node = sanitizePeerNodeState(
      {
        host: {
          name: "peer-a",
          platform: "linux",
          uptime_s: 100,
          cpus: 8,
          cpu_hist: [10],
          mem: { used: 1, total: 2 },
          disks: [],
          ts: "2026-12-24T00:00:00Z",
        },
        servers: [
          {
            id: "app/web",
            project: "app",
            service: "web",
            kind: "compose",
            state: "up",
            port: 3000,
            ports: [
              { port: 3000, to: 8080, proto: "http", url: "https://evil.example" },
              { port: 99999, proto: "http" },
              { port: 5432, to: 5432, proto: "javascript" },
            ],
            container: "app-web-1",
            image: "secret/img:1",
            cwd: "/private/path",
            url: "http://127.0.0.1:3000",
          },
        ],
      },
      { name: "peer-a", ssh: "peer-a" },
    );
    const srv = node?.servers?.[0];
    expect(srv).toEqual({
      id: "app/web",
      project: "app",
      service: "web",
      kind: "compose",
      state: "up",
      port: 3000,
      ports: [
        { port: 3000, to: 8080, proto: "http" },
        { port: 5432, to: 5432 },
      ],
    });
  });

  it("protects macOS nightly/MarsCode processes and keeps full space-containing names", () => {
    expect(
      isProtectedSessionProcess(
        "T3 Code (Nightly) Helper (Renderer)",
        "/Applications/T3 Code (Nightly).app/Contents/Frameworks/T3 Code (Nightly) Helper (Renderer).app/Contents/MacOS/T3 Code (Nightly) Helper (Renderer)",
      ),
    ).toBe(true);
    expect(
      isProtectedSessionProcess("MarsCode", "/Applications/MarsCode.app/Contents/MacOS/MarsCode"),
    ).toBe(true);
    expect(
      isProtectedSessionProcess("vite", "node /Users/dev/Dev/marscode/node_modules/.bin/vite"),
    ).toBe(false);
    expect(
      PROTECTED_APP_CMD_RE.test("node /data/Dev/marscode/wt/node_modules/vite/bin/vite.js"),
    ).toBe(false);
    expect(PROTECTED_APP_CMD_RE.test("/Applications/MarsCode.app/Contents/MacOS/MarsCode")).toBe(
      true,
    );
    expect(
      PROTECTED_APP_CMD_RE.test(
        "/Applications/MarsCode (Nightly) Helper.app/Contents/MacOS/MarsCode (Nightly) Helper",
      ),
    ).toBe(true);
    expect(isDockerForwarderProc("com.docker.backe")).toBe(true);
    expect(isDockerForwarderProc("orbstack helper")).toBe(true);
    expect(
      parseDarwinCommOutput(
        "100 /Applications/MarsCode.app/Contents/MacOS/MarsCode\n200 /Applications/T3 Code (Nightly).app/Contents/Frameworks/T3 Code (Nightly) Helper (Renderer).app/Contents/MacOS/T3 Code (Nightly) Helper (Renderer)\n",
      ),
    ).toEqual(
      new Map([
        [100, "MarsCode"],
        [200, "T3 Code (Nightly) Helper (Renderer)"],
      ]),
    );
    const node = parseRemoteProbeOutput(
      "mac-box",
      [
        "---OS---",
        "Darwin",
        "---CPUS---",
        "10",
        "---DOCKER---",
        "abc123456789\texp-pg-1\trunning\tUp 5 minutes\tpostgres:17\texp\tpg\tfalse\t/work/exp\t127.0.0.1:5432->5432/tcp",
        "---DOCKER_STATS---",
        "abc123456789\t1.5%\t276MiB / 11.73GiB",
        "---CPU---",
        "---END---",
      ].join("\n"),
      "mac-box",
    );
    expect(node.servers?.[0]).toMatchObject({
      id: "exp/pg",
      cpu_pct: 1.5,
      mem_bytes: 276 * 1024 * 1024,
    });
  });
});

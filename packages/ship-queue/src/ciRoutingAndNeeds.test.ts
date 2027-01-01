// oxlint-disable effecttsgo/node-builtin-import -- Real behavioral tests for ci-needs, CI routing, host probes, and MarsCode host payload sync.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { validateCiHostsManifest, type CiHostsManifest } from "./ciHosts.ts";
import { readCiHostPreferences } from "./ciHostPreferences.ts";
import { HOST_LOAD_SH, manifestCiPlacer, sampleHostTelemetry } from "./ciPlacement.ts";
import {
  checkPlaywrightNeeds,
  evaluateJobCiNeeds,
  extractLockedVersions,
  filterPlaywrightLockfiles,
  resolveComposeFiles,
  resolveJobCiServices,
} from "./ciNeeds.ts";
import {
  isParkedJobReady,
  qualifyCiHosts,
  readInMemoryNodeLoads,
  routeCiJob,
  selectRouteTarget,
  type FleetNodeTelemetrySample,
  type FleetTelemetryProvider,
} from "./ciRouter.ts";
import { computeCiWorkerBudget } from "./ciWorkerBudget.ts";
import { parseShipDeclaration } from "./declaration.ts";
import { checkCiHosts, isHostOff, setCiHostAvailability } from "./hostProbe.ts";
import { resolveHostSyncPaths, syncCiHostPayload } from "./hostPayloadSync.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { buildRootGrantRequest } from "./rootGrant.ts";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ciNeeds lockfiles, Playwright fixture filter + waiver, dynamic needs, and compose services", () => {
  it("parses playwright-core versions across pnpm, npm, yarn, and bun lockfiles", () => {
    const pnpmLock = [
      "lockfileVersion: '9.0'",
      "packages:",
      "  playwright-core@1.51.0:",
      "    resolution: {integrity: sha512-abc}",
    ].join("\n");
    const npmLock = JSON.stringify({
      lockfileVersion: 3,
      packages: { "node_modules/playwright-core": { version: "1.49.2" } },
    });
    const yarnLock = [
      "# yarn lockfile v1",
      "",
      '"playwright-core@^1.50.0":',
      '  version "1.50.1"',
    ].join("\n");
    const bunLock =
      '{"lockfileVersion": 1, "packages": {"playwright-core": ["playwright-core@1.52.0", "", {}]}}';

    expect(extractLockedVersions("playwright-core", "pnpm-lock.yaml", pnpmLock)).toEqual([
      "1.51.0",
    ]);
    expect(extractLockedVersions("playwright-core", "package-lock.json", npmLock)).toEqual([
      "1.49.2",
    ]);
    expect(extractLockedVersions("playwright-core", "yarn.lock", yarnLock)).toEqual(["1.50.1"]);
    expect(extractLockedVersions("playwright-core", "bun.lock", bunLock)).toEqual(["1.52.0"]);
  });

  it("ignores test/fixture/vendor lockfiles and honors exceptions.json Playwright waivers", () => {
    const filtered = filterPlaywrightLockfiles([
      "pnpm-lock.yaml",
      "tests/fixtures/old-app/package-lock.json",
      "vendor/sample/yarn.lock",
      "apps/web/pnpm-lock.yaml",
    ]);
    expect(filtered).toEqual(["pnpm-lock.yaml", "apps/web/pnpm-lock.yaml"]);

    const oldPnpm =
      "lockfileVersion: '9.0'\npackages:\n  playwright-core@1.45.0:\n    resolution: {}\n";
    const freshPnpm =
      "lockfileVersion: '9.0'\npackages:\n  playwright-core@1.52.0:\n    resolution: {}\n";

    // Fixture lockfile with old version is ignored; real root lockfile passes.
    expect(
      checkPlaywrightNeeds({
        repoName: "demo",
        files: {
          "pnpm-lock.yaml": freshPnpm,
          "test/fixtures/legacy/pnpm-lock.yaml": oldPnpm,
        },
        ciPlaywrightVersion: "1.51.0",
      }).ok,
    ).toBe(true);

    // Real root lockfile older than host fails unless waived in exceptions.json.
    const failed = checkPlaywrightNeeds({
      repoName: "demo",
      files: { "pnpm-lock.yaml": oldPnpm },
      ciPlaywrightVersion: "1.51.0",
    });
    expect(failed.ok).toBe(false);
    expect(failed.reason).toContain("1.45.0");

    const dir = mkTempDir("sq-waiver-");
    const exceptionsPath = NodePath.join(dir, "exceptions.json");
    NodeFS.writeFileSync(
      exceptionsPath,
      JSON.stringify({
        repos: { demo: { playbook: { playwright: "temporary pin" } } },
      }),
    );
    const waived = checkPlaywrightNeeds({
      repoName: "demo",
      files: { "pnpm-lock.yaml": oldPnpm },
      ciPlaywrightVersion: "1.51.0",
      exceptionsPath,
    });
    expect(waived.ok).toBe(true);
    expect(waived.waived).toBe(true);

    // Boolean true and concise string entries without _doc are also honored; false/empty are not.
    NodeFS.writeFileSync(
      exceptionsPath,
      JSON.stringify({
        repos: {
          "Bool-Repo": { playbook: { playwright: true } },
          "Ci-Bool": { playbook: { ci: true } },
          "False-Repo": { playbook: { playwright: false, ci: "  " } },
        },
      }),
    );
    expect(
      checkPlaywrightNeeds({
        repoName: "bool-repo",
        files: { "pnpm-lock.yaml": oldPnpm },
        ciPlaywrightVersion: "1.51.0",
        exceptionsPath,
      }).waived,
    ).toBe(true);
    expect(
      checkPlaywrightNeeds({
        repoName: "ci-bool",
        files: { "pnpm-lock.yaml": oldPnpm },
        ciPlaywrightVersion: "1.51.0",
        exceptionsPath,
      }).waived,
    ).toBe(true);
    expect(
      checkPlaywrightNeeds({
        repoName: "false-repo",
        files: { "pnpm-lock.yaml": oldPnpm },
        ciPlaywrightVersion: "1.51.0",
        exceptionsPath,
      }).ok,
    ).toBe(false);
  });

  it("evaluates dynamic ship_ci_needs scripts and merges branch compose services", async () => {
    const dir = mkTempDir("sq-needs-");
    const stepTree = NodePath.join(dir, "base");
    NodeFS.mkdirSync(NodePath.join(stepTree, "scripts"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(stepTree, "scripts", "needs.sh"), "echo web\n");

    const manifest = validateCiHostsManifest({
      schema: 1,
      hosts: [{ name: "local", ssh: null, role: "ci", data_root: "~/data" }],
      toolchain: {
        node: { version: ">=22", probe: "node -v", install: null, base: true },
        vp: { version: ">=0.1", probe: "vp --version", install: null },
      },
    }).manifest!;

    const baseDecl = parseShipDeclaration(
      [
        "ship_repo=demo",
        "ship_ci_setting=web vp@>=0.1",
        "ship_ci_needs=scripts/needs.sh",
        "ship_ci_service=postgres",
      ].join("\n"),
    );

    const needs = await evaluateJobCiNeeds({
      decl: baseDecl,
      manifest,
      stepTree,
      worktree: dir,
      baseRef: "origin/main",
      run: nodeProcessRunner,
    });
    expect(needs.ok).toBe(true);
    if (needs.ok) {
      expect(needs.settings).toEqual(["web"]);
      expect(needs.toolSpecs).toEqual(["vp@>=0.1"]);
    }

    const compose = resolveComposeFiles(
      new Set(["docker-compose.yml", "docker-compose.override.yml"]),
    );
    expect(compose.ok).toBe(true);
    if (compose.ok) {
      expect(compose.files).toEqual(["docker-compose.yml", "docker-compose.override.yml"]);
    }

    const services = resolveJobCiServices({
      baseDecl,
      tipConfText: "ship_ci_service=postgres\nship_ci_service=redis\n",
      composeServices: new Set(["postgres", "redis"]),
    });
    expect(services.ok).toBe(true);
    if (services.ok) {
      expect(services.services).toEqual(["postgres", "redis"]);
      expect(services.added).toEqual(["redis"]);
    }
  });
});

describe("CI capability/arch routing with in-memory telemetry, battery skip, settle window, and parking", () => {
  const fixedNowSec = 1_700_000_500;
  const freshTs = "2023-11-14T22:21:30Z"; // epoch 1700000490 (10s before fixedNowSec)

  function makeManifest() {
    return validateCiHostsManifest({
      schema: 1,
      hosts: [
        { name: "hub", ssh: null, role: "ci", priority: 2, data_root: "~/data" },
        {
          name: "worker-1",
          ssh: "ci-host-1.example",
          role: "ci",
          priority: 1,
          data_root: "~/data",
        },
        { name: "mac-arm", ssh: "mac-arm.example", role: "ci", priority: 3, data_root: "~/data" },
        {
          name: "guest-vm",
          ssh: "guest-vm.example",
          role: "ci",
          priority: 4,
          on: "parent-laptop",
          data_root: "~/data",
        },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        vp: { version: ">=0.1", probe: "vp --version", install: null },
      },
    }).manifest!;
  }

  function sample(
    name: string,
    cpus: number,
    cpuHist: number[],
    power: "ac" | "battery" = "ac",
  ): FleetNodeTelemetrySample {
    const cpuPct = cpuHist[cpuHist.length - 1] ?? 0;
    return {
      host: { name, cpus, cpu_pct: cpuPct, cpu_hist: cpuHist, ts: freshTs },
      status: "ok",
      power,
    };
  }

  it("routes by priority, room limit, active settle-window lease, arch filter, battery skip, and guest parent", async () => {
    const queueRoot = mkTempDir("sq-route-");
    const manifest = makeManifest();
    const manifestPath = NodePath.join(queueRoot, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
    const probes = {
      hub: { __os: "linux", __arch: "x86_64", git: "2.43.0", vp: "0.1.18" },
      "worker-1": { __os: "linux", __arch: "x86_64", git: "2.43.0", vp: "0.1.18" },
      "mac-arm": { __os: "darwin", __arch: "arm64", git: "2.43.0", vp: "0.1.18" },
      "guest-vm": { __os: "linux", __arch: "x86_64", git: "2.43.0", vp: "0.1.18" },
    };

    const nodes: Record<string, FleetNodeTelemetrySample> = {
      hub: sample("hub", 8, [5, 5, 5, 5]),
      "worker-1": sample("worker-1", 8, [5, 5, 5, 5]),
      "mac-arm": sample("mac-arm", 8, [5, 5, 5, 5], "battery"),
      "parent-laptop": sample("parent-laptop", 8, [10, 10, 10, 10], "battery"),
    };
    const telemetry: FleetTelemetryProvider = {
      getNodesMap: () => nodes,
      getLocalPower: () => ({ onBattery: "false" }),
    };

    // Priority 1 worker-1 wins when idle.
    const r1 = routeCiJob({
      queueRoot,
      manifest,
      telemetry,
      probesByHost: probes,
      requiredTools: ["vp"],
      activeLeases: [],
      nowEpochSec: fixedNowSec,
    });
    expect(r1.kind).toBe("routed");
    if (r1.kind === "routed") expect(r1.target.host).toBe("worker-1");

    // Excluding failed worker-1 selects next eligible host hub instead.
    const rExcluded = routeCiJob({
      queueRoot,
      manifest,
      telemetry,
      probesByHost: probes,
      requiredTools: ["vp"],
      activeLeases: [],
      nowEpochSec: fixedNowSec,
      excludeHosts: ["worker-1"],
    });
    expect(rExcluded.kind).toBe("routed");
    if (rExcluded.kind === "routed") expect(rExcluded.target.host).toBe("hub");

    // When excludeHosts leaves no remaining qualified host, routeCiJob/manifestCiPlacer returns wait (unreachable), not fail.
    const rAllExcluded = routeCiJob({
      queueRoot,
      manifest,
      telemetry,
      probesByHost: probes,
      requiredTools: ["vp"],
      requiredArch: ["x86_64"],
      activeLeases: [],
      nowEpochSec: fixedNowSec,
      excludeHosts: ["hub", "worker-1", "guest-vm"],
    });
    expect(rAllExcluded.kind).toBe("unreachable");

    const pinManifest = validateCiHostsManifest({
      schema: 1,
      hosts: [
        { name: "hub", ssh: null, role: "ci", priority: 2, data_root: "~/data" },
        { name: "ci-1", ssh: "ci-1-ssh", role: "ci", priority: 1, data_root: "~/data" },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        node: { version: ">=22", probe: "node -v", install: null, base: true },
      },
    }).manifest!;
    const pinManifestPath = NodePath.join(queueRoot, "pin-hosts.json");
    NodeFS.writeFileSync(pinManifestPath, JSON.stringify(pinManifest));
    const pinPlacer = manifestCiPlacer({
      queueRoot,
      manifestPath: pinManifestPath,
      discoverPeerLinkHosts: async () => ({ peers: [] }),
      telemetry: {
        getNodesMap: () => ({
          hub: sample("hub", 8, [5, 5]),
          "ci-1": sample("ci-1", 8, [5, 5]),
        }),
        getLocalPower: () => ({ onBattery: "false" }),
      },
      deps: {
        runRemote: async (_ssh, script) => {
          if (script.includes("ci-node")) return { exitCode: 0, stdout: "", stderr: "" };
          return {
            exitCode: 0,
            stdout: "__os=linux\n__arch=x86_64\ngit=2.43.0\nnode=24.1.0\n",
            stderr: "",
          };
        },
        runLocal: async () => ({
          exitCode: 0,
          stdout: "__os=linux\n__arch=x86_64\ngit=2.43.0\nnode=22.0.0\n",
          stderr: "",
        }),
      },
    });
    const declPin = parseShipDeclaration("ship_repo=demo\nship_ci_tool=node@=24.1.0\n");
    const placedAfterExclude = await pinPlacer({
      jobId: "j-pin",
      decl: declPin,
      activeLeases: [],
      excludeHosts: ["ci-1"],
    });
    expect(placedAfterExclude.kind).toBe("wait");

    // When worker-1 has 4 active leases within the settle window (limit = floor(8/2) = 4), hub is chosen.
    const r2 = routeCiJob({
      queueRoot,
      manifest,
      telemetry,
      probesByHost: probes,
      requiredTools: ["vp"],
      activeLeases: [
        { jobId: "j1", host: "worker-1", routedAtSec: fixedNowSec - 15, ciDone: false },
        { jobId: "j2", host: "worker-1", routedAtSec: fixedNowSec - 10, ciDone: false },
        { jobId: "j3", host: "worker-1", routedAtSec: fixedNowSec - 5, ciDone: false },
        { jobId: "j4", host: "worker-1", routedAtSec: fixedNowSec - 2, ciDone: false },
      ],
      nowEpochSec: fixedNowSec,
    });
    expect(r2.kind).toBe("routed");
    if (r2.kind === "routed") expect(r2.target.host).toBe("hub");

    // Arch-filtered arm64 job skips mac-arm because it is on battery.
    const rBattery = routeCiJob({
      queueRoot,
      manifest,
      telemetry,
      probesByHost: probes,
      requiredTools: ["vp"],
      requiredArch: ["arm64"],
      activeLeases: [],
      nowEpochSec: fixedNowSec,
    });
    expect(rBattery.kind).toBe("on_battery");
    if (rBattery.kind === "on_battery") expect(rBattery.hosts).toEqual(["mac-arm"]);

    // Switching hub + worker-1 off leaves only guest-vm for x86_64, whose parent is on battery!
    setCiHostAvailability({
      queueRoot,
      hostName: "hub",
      enabled: false,
      manifestPath,
      nowIso: () => freshTs,
    });
    setCiHostAvailability({
      queueRoot,
      hostName: "worker-1",
      enabled: false,
      manifestPath,
      nowIso: () => freshTs,
    });
    const rGuestBattery = routeCiJob({
      queueRoot,
      manifest,
      telemetry,
      probesByHost: probes,
      requiredTools: ["vp"],
      requiredArch: ["x86_64"],
      activeLeases: [],
      nowEpochSec: fixedNowSec,
    });
    expect(rGuestBattery.kind).toBe("on_battery");

    // Switching guest-vm off too parks the job for ci-host-off, and unparks when worker-1 turns back on.
    setCiHostAvailability({
      queueRoot,
      hostName: "guest-vm",
      enabled: false,
      manifestPath,
      nowIso: () => freshTs,
    });
    const rParked = routeCiJob({
      queueRoot,
      manifest,
      telemetry,
      probesByHost: probes,
      requiredTools: ["vp"],
      requiredArch: ["x86_64"],
      activeLeases: [],
      nowEpochSec: fixedNowSec,
    });
    expect(rParked.kind).toBe("park_off");
    if (rParked.kind === "park_off") {
      const park = { for: "ci-host-off" as const, hosts: rParked.hosts, atSec: fixedNowSec };
      expect(isParkedJobReady(queueRoot, manifest, park)).toBe(false);
      setCiHostAvailability({
        queueRoot,
        hostName: "worker-1",
        enabled: true,
        manifestPath,
        nowIso: () => freshTs,
      });
      expect(isParkedJobReady(queueRoot, manifest, park)).toBe(true);
    }
  });
});

describe("host probe, availability, and MarsCode payload sync", () => {
  it("resolves MarsCode host-sync payload paths (infra/ci-host + bundled packages) and archives/unpacks cleanly", async () => {
    // The paths come from the commit, not the working tree.
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const { paths, error } = await resolveHostSyncPaths(nodeProcessRunner, repoRoot, "HEAD");
    expect(error).toBeUndefined();
    expect(paths).toContain("infra/ci-host");
    expect(paths).toContain("packages/runlog");
    expect(paths).toContain("packages/guard-protocol");
    expect(paths).toContain("packages/host-guards");
    expect(paths).toContain("packages/playbook");

    // Create a tiny real git repo with infra/ci-host and verify syncCiHostPayload archives and pipes base64 tar.
    const fakeRepo = mkTempDir("sq-syncrepo-");
    const run = async (args: string[]) => {
      const r = await nodeProcessRunner({ command: "git", args, cwd: fakeRepo });
      if (r.exitCode !== 0) throw new Error(r.stderr);
    };
    await run(["init", "-b", "main"]);
    await run(["config", "user.email", "test@example.com"]);
    await run(["config", "user.name", "Test User"]);
    NodeFS.mkdirSync(NodePath.join(fakeRepo, "infra", "ci-host"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(fakeRepo, "infra", "ci-host", "ci-vp.sh"),
      "#!/usr/bin/env bash\n",
    );
    await run(["add", "infra/ci-host/ci-vp.sh"]);
    await run(["commit", "-m", "init"]);

    // The payload paths come from the synced commit: packages that exist only in the working tree
    // (not committed) do not count, and a commit without a package whose CLI the payload carries
    // is refused before anything reaches the host.
    for (const name of ["runlog", "playbook", "host-guards"]) {
      NodeFS.mkdirSync(NodePath.join(fakeRepo, "packages", name), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(fakeRepo, "packages", name, "package.json"), "{}\n");
    }
    let lackingRemoteCalls = 0;
    const lacking = await syncCiHostPayload({
      host: { name: "ci-host-1", ssh: "ci-host-1.example", role: "ci", data_root: "~/data" },
      marscodeRoot: fakeRepo,
      bundleCacheDir: mkTempDir("sq-bundlecache-lacking-"),
      deps: {
        runLocal: nodeProcessRunner,
        runRemote: async () => {
          lackingRemoteCalls += 1;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    expect(lacking.ok).toBe(false);
    expect(lacking.error).toContain(
      "lacks packages/runlog, packages/playbook, packages/host-guards",
    );
    expect(lackingRemoteCalls).toBe(0);
    await run(["add", "packages"]);
    await run(["commit", "-m", "packages"]);

    // The payload carries each package's bundle built for exactly this commit. A failed build
    // (this fake repo has no workspace to install) refuses the sync.
    const bundleCache = mkTempDir("sq-bundlecache-");
    const failedBuild = await syncCiHostPayload({
      host: { name: "ci-host-1", ssh: "ci-host-1.example", role: "ci", data_root: "~/data" },
      marscodeRoot: fakeRepo,
      bundleCacheDir: bundleCache,
      deps: { runLocal: nodeProcessRunner },
    });
    expect(failedBuild.ok).toBe(false);
    expect(failedBuild.error).toContain("bundle build for");
    // A completed build of this commit is reused from the cache.
    const head = (
      await nodeProcessRunner({ command: "git", args: ["rev-parse", "HEAD"], cwd: fakeRepo })
    ).stdout.trim();
    for (const name of ["runlog", "playbook", "host-guards"]) {
      const dist = NodePath.join(bundleCache, head, "packages", name, "dist");
      NodeFS.mkdirSync(dist, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dist, "bin.mjs"), `// ${name}\n`);
    }
    // The playbook's design scan rides along with its CLI, built from the same commit.
    NodeFS.writeFileSync(
      NodePath.join(bundleCache, head, "packages", "playbook", "dist", "pb_design_scan.mjs"),
      "// scan\n",
    );
    NodeFS.writeFileSync(NodePath.join(bundleCache, head, ".complete"), "");

    let receivedStdin = "";
    const synced = await syncCiHostPayload({
      host: { name: "ci-host-1", ssh: "ci-host-1.example", role: "ci", data_root: "~/data" },
      marscodeRoot: fakeRepo,
      bundleCacheDir: bundleCache,
      deps: {
        runLocal: nodeProcessRunner,
        runRemote: async (_alias, _script, opts) => {
          receivedStdin = opts?.stdin ?? "";
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    expect(synced.ok).toBe(true);
    expect(synced.paths).toEqual([
      "infra/ci-host",
      "packages/runlog",
      "packages/host-guards",
      "packages/playbook",
      "packages/runlog/dist/bin.mjs",
      "packages/playbook/dist/bin.mjs",
      "packages/host-guards/dist/bin.mjs",
      "packages/playbook/dist/pb_design_scan.mjs",
    ]);
    const shipped = await nodeProcessRunner({
      command: "bash",
      args: ["-c", "base64 -d | tar -t"],
      cwd: fakeRepo,
      stdin: receivedStdin,
    });
    expect(shipped.stdout.split("\n").filter(Boolean)).toEqual(
      expect.arrayContaining([
        "infra/ci-host/ci-vp.sh",
        "packages/runlog/dist/bin.mjs",
        "packages/playbook/dist/bin.mjs",
        "packages/host-guards/dist/bin.mjs",
      ]),
    );

    const shippedScan = await nodeProcessRunner({
      command: "bash",
      args: ["-c", "base64 -d | tar -xO packages/playbook/dist/pb_design_scan.mjs"],
      cwd: fakeRepo,
      stdin: receivedStdin,
    });
    expect(shippedScan.stdout).toBe("// scan\n");

    // A cached build that lost one bundle is not reused: it is rebuilt (which fails here), and the
    // host's payload is never replaced.
    NodeFS.rmSync(NodePath.join(bundleCache, head, "packages", "playbook", "dist", "bin.mjs"));
    let remoteCalls = 0;
    const partial = await syncCiHostPayload({
      host: { name: "ci-host-1", ssh: "ci-host-1.example", role: "ci", data_root: "~/data" },
      marscodeRoot: fakeRepo,
      bundleCacheDir: bundleCache,
      deps: {
        runLocal: nodeProcessRunner,
        runRemote: async () => {
          remoteCalls += 1;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    expect(partial.ok).toBe(false);
    expect(partial.error).toContain("bundle build for");
    expect(remoteCalls).toBe(0);

    // Rejects option-like sourceRef before calling git archive.
    const badRef = await syncCiHostPayload({
      host: { name: "ci-host-1", ssh: "ci-host-1.example", role: "ci", data_root: "~/data" },
      marscodeRoot: fakeRepo,
      sourceRef: "--output=/tmp/evil.tar",
      bundleCacheDir: bundleCache,
      deps: { runLocal: nodeProcessRunner },
    });
    expect(badRef.ok).toBe(false);
    expect(badRef.error).toContain("invalid sourceRef");

    // Propagates WSL distro into root grant commands cleanly.
    const wslReq = buildRootGrantRequest(
      { jq: { root: { linux: "/usr/bin/apt-get install -y jq" } } },
      [
        {
          host: "win-wsl",
          ssh: "win-wsl.example",
          home: "/home/ci",
          os: "linux",
          wsl: "Ubuntu",
          tools: ["jq"],
        },
      ],
    );
    expect(wslReq.hosts[0]!.grant[0]).toContain("wsl.exe -d Ubuntu -u root -e");
    expect(wslReq.hosts[0]!.local[0]).toContain("wsl.exe -d Ubuntu -u root -e");
  });

  it("toggles host off/on state and produces schema-1 checkCiHosts output", async () => {
    const queueRoot = mkTempDir("sq-check-");
    const manifestPath = NodePath.join(queueRoot, "ci-hosts.json");
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: "local", ssh: null, role: "ci", data_root: "~/data" }],
        toolchain: {
          git: { version: ">=2.0", probe: "echo git version 2.45.0", install: null, base: true },
        },
      }),
    );

    expect(isHostOff(queueRoot, "local")).toBe(false);
    setCiHostAvailability({
      queueRoot,
      hostName: "local",
      enabled: false,
      manifestPath,
      nowIso: () => "2023-11-14T22:21:30Z",
    });
    expect(isHostOff(queueRoot, "local")).toBe(true);

    const report = await checkCiHosts({
      queueRoot,
      manifestPath,
      deps: {
        nowMs: () => 1_700_000_000_000,
        runLocal: nodeProcessRunner,
      },
    });
    expect(report.ok).toBe(true);
    expect(report.report?.schema).toBe(1);
    expect(report.report?.hosts).toHaveLength(1);
    expect(report.report?.hosts[0]!.ci_off).toBe(true);
    expect(report.report?.hosts[0]!.reached).toBe(true);
  });

  it("detects Linux system battery vs AC and ignores peripheral Device batteries in sampleHostTelemetry", async () => {
    if (!NodeFS.existsSync("/proc/loadavg")) return;
    const runWithPowerSupply = async (
      supplies: Readonly<Record<string, Readonly<Record<string, string>>>>,
    ) => {
      const psRoot = mkTempDir("sq-ps-");
      for (const [name, files] of Object.entries(supplies)) {
        const dir = NodePath.join(psRoot, name);
        NodeFS.mkdirSync(dir, { recursive: true });
        for (const [k, v] of Object.entries(files)) {
          NodeFS.writeFileSync(NodePath.join(dir, k), `${v}\n`);
        }
      }
      const res = await nodeProcessRunner({
        command: "sh",
        args: ["-c", HOST_LOAD_SH],
        cwd: psRoot,
        env: { SHIP_QUEUE_POWER_SUPPLY_ROOT: psRoot },
      });
      expect(res.exitCode).toBe(0);
      const telemetry = await sampleHostTelemetry(
        [{ name: "linux-box", ssh: null, role: "ci", data_root: "/data" }],
        {
          runLocal: async () => res,
        },
      );
      return telemetry.getNodesMap()["linux-box"]?.power;
    };

    expect(
      await runWithPowerSupply({
        AC: { type: "Mains", online: "0" },
        BAT0: { type: "Battery", scope: "System", status: "Discharging" },
      }),
    ).toBe("battery");
    expect(
      await runWithPowerSupply({
        AC: { type: "Mains", online: "1" },
        BAT0: { type: "Battery", scope: "System", status: "Discharging" },
      }),
    ).toBe("ac");
    expect(
      await runWithPowerSupply({
        hidpp_battery_0: { type: "Battery", scope: "Device", status: "Discharging" },
      }),
    ).toBe("ac");
  });

  it("resolves alias members in readInMemoryNodeLoads and returns ci_no_local_host for localOnly on remote-only manifests", () => {
    const queueRoot = mkTempDir("sq-remote-only-route-");
    const remoteOnlyManifest = validateCiHostsManifest({
      schema: 1,
      hosts: [
        {
          name: "vm-worker",
          ssh: "vm-worker",
          role: "ci",
          priority: 1,
          on: "laptop-alias",
          data_root: "/srv/ci",
        },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
      },
    }).manifest!;

    const nowSec = Math.floor(Date.parse("2026-12-23T20:00:00Z") / 1000);
    const loads = readInMemoryNodeLoads({
      manifest: remoteOnlyManifest,
      hostNames: ["vm-worker"],
      nowEpochSec: nowSec,
      telemetry: {
        getNodesMap: () => ({
          "Laptop-Host.local": {
            host: {
              name: "Laptop-Host.local",
              cpus: 10,
              cpu_pct: 95,
              cpu_hist: [95, 95],
              ts: "2026-12-23T19:59:50Z",
            },
            status: "up",
            is_local: true,
            members: ["laptop-alias"],
          },
          "vm-worker": {
            host: {
              name: "vm-worker",
              cpus: 8,
              cpu_pct: 1,
              cpu_hist: [1, 1],
              ts: "2026-12-23T19:59:50Z",
            },
            status: "up",
            is_local: false,
          },
        }),
        getLocalPower: () => ({ onBattery: "true" }),
      },
    });
    expect(loads.get("vm-worker")?.onBattery).toBe(true);
    expect(loads.get("vm-worker")?.busy).toBe(999);
    expect(loads.get("vm-worker")?.cores).toBe(10);

    const localOnlyResult = routeCiJob({
      queueRoot,
      manifest: remoteOnlyManifest,
      telemetry: { getNodesMap: () => ({}) },
      probesByHost: {
        "vm-worker": { __os: "linux", __arch: "arm64", git: "2.45.0" },
      },
      requiredTools: ["git"],
      localOnly: true,
      activeLeases: [],
      nowEpochSec: nowSec,
    });
    expect(localOnlyResult).toEqual({
      kind: "unqualified",
      reason: "ci_no_local_host",
      lacksByHost: {},
    });
  });

  it("routes by MarsCode Load Balancing host preferences and free cores, keeping loaded primary dev hosts free while preserving Fleet CI toggles", async () => {
    const queueRoot = mkTempDir("sq-route-pref-");
    const t3StateDir = mkTempDir("sq-t3-state-");
    const manifest = validateCiHostsManifest({
      schema: 1,
      hosts: [
        {
          name: "dev-16",
          ssh: null,
          role: "ci",
          priority: 4,
          data_root: "~/data",
        },
        {
          name: "worker-8",
          ssh: "worker-8.example",
          role: "ci",
          priority: 4,
          data_root: "~/data",
        },
        {
          name: "worker-20",
          ssh: "worker-20.example",
          role: "ci",
          priority: 2,
          data_root: "~/data",
        },
        {
          name: "laptop-10-linux",
          ssh: "laptop-10-linux.example",
          role: "ci",
          priority: 2,
          on: "laptop-10",
          data_root: "~/data",
        },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
      },
    }).manifest!;
    const manifestPath = NodePath.join(queueRoot, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
    // Matches MarsCode Load Balancing settings: worker-20 & worker-8 Prefer (100), dev-16 & laptop-10 Normal (50).
    NodeFS.writeFileSync(
      NodePath.join(t3StateDir, "client-settings.json"),
      JSON.stringify({
        loadBalancingEnabled: true,
        loadBalancingHostWeights: {
          "dev-16": 50,
          "worker-20": 100,
          "worker-8": 100,
          "laptop-10": 50,
        },
      }),
    );
    const hostWeights = readCiHostPreferences(manifest.hosts, { t3StateDir });
    expect(hostWeights.get("dev-16")).toBe(50);
    expect(hostWeights.get("worker-20")).toBe(100);
    expect(hostWeights.get("worker-8")).toBe(100);
    expect(hostWeights.get("laptop-10-linux")).toBe(50);

    const nowSec = 1_700_000_500;
    const ts = "2023-11-14T22:21:30Z";
    const probes = {
      "dev-16": { __os: "linux", __arch: "x86_64", git: "2.45.0" },
      "worker-8": { __os: "linux", __arch: "x86_64", git: "2.45.0" },
      "worker-20": { __os: "linux", __arch: "x86_64", git: "2.45.0" },
      "laptop-10-linux": { __os: "linux", __arch: "x86_64", git: "2.45.0" },
    };
    const mkNode = (name: string, cpus: number, pct: number): FleetNodeTelemetrySample => ({
      host: { name, cpus, cpu_pct: pct, cpu_hist: [pct, pct], ts },
      status: "ok",
      power: "ac",
    });

    // Prefer (100) 20-core worker beats everyone (100*16=1600 vs 50*16=800 vs 100*8=800).
    const first = routeCiJob({
      queueRoot,
      manifest,
      telemetry: {
        getNodesMap: () => ({
          "dev-16": mkNode("dev-16", 16, 0),
          "worker-8": mkNode("worker-8", 8, 0),
          "worker-20": mkNode("worker-20", 20, 20),
          "laptop-10": mkNode("laptop-10", 10, 0),
        }),
        getLocalPower: () => ({ onBattery: "false" }),
      },
      probesByHost: probes,
      requiredTools: ["git"],
      activeLeases: [],
      nowEpochSec: nowSec,
      recordSelection: false,
      hostWeights,
    });
    expect(first.kind).toBe("routed");
    if (first.kind === "routed") expect(first.target.host).toBe("worker-20");

    // When worker-20 is active (full) and dev-16 is idle (50*16=800, 16 free), dev-16 beats idle
    // worker-8 (100*8=800, 8 free) on the free-core tie-breaker.
    const idleDevBeatsSmallWorker = routeCiJob({
      queueRoot,
      manifest,
      telemetry: {
        getNodesMap: () => ({
          "dev-16": mkNode("dev-16", 16, 0),
          "worker-8": mkNode("worker-8", 8, 0),
          "worker-20": mkNode("worker-20", 20, 20),
          "laptop-10": mkNode("laptop-10", 10, 0),
        }),
        getLocalPower: () => ({ onBattery: "false" }),
      },
      probesByHost: probes,
      requiredTools: ["git"],
      activeLeases: [{ jobId: "j1", host: "worker-20", routedAtSec: nowSec - 10, ciDone: false }],
      nowEpochSec: nowSec,
      recordSelection: false,
      hostWeights,
    });
    expect(idleDevBeatsSmallWorker.kind).toBe("routed");
    if (idleDevBeatsSmallWorker.kind === "routed") {
      expect(idleDevBeatsSmallWorker.target.host).toBe("dev-16");
    }

    // When dev-16 is under local thread load (4/16 busy -> 50*12=600), CI goes to idle worker-8
    // (100*8=800) instead of piling onto dev-16.
    const loadedDevOffloadsToWorker = routeCiJob({
      queueRoot,
      manifest,
      telemetry: {
        getNodesMap: () => ({
          "dev-16": mkNode("dev-16", 16, 25),
          "worker-8": mkNode("worker-8", 8, 0),
          "worker-20": mkNode("worker-20", 20, 20),
          "laptop-10": mkNode("laptop-10", 10, 0),
        }),
        getLocalPower: () => ({ onBattery: "false" }),
      },
      probesByHost: probes,
      requiredTools: ["git"],
      activeLeases: [{ jobId: "j1", host: "worker-20", routedAtSec: nowSec - 10, ciDone: false }],
      nowEpochSec: nowSec,
      recordSelection: false,
      hostWeights,
    });
    expect(loadedDevOffloadsToWorker.kind).toBe("routed");
    if (loadedDevOffloadsToWorker.kind === "routed") {
      expect(loadedDevOffloadsToWorker.target.host).toBe("worker-8");
    }

    // When both workers are busy and dev-16 is heavily loaded (7/16 -> 50*9=450), CI overflows to laptop-10 (50*10=500).
    const heavyDevOffloadsToLaptop = routeCiJob({
      queueRoot,
      manifest,
      telemetry: {
        getNodesMap: () => ({
          "dev-16": mkNode("dev-16", 16, 43.75),
          "worker-8": mkNode("worker-8", 8, 50),
          "worker-20": mkNode("worker-20", 20, 60),
          "laptop-10": mkNode("laptop-10", 10, 0),
        }),
        getLocalPower: () => ({ onBattery: "false" }),
      },
      probesByHost: probes,
      requiredTools: ["git"],
      activeLeases: [
        { jobId: "j1", host: "worker-20", routedAtSec: nowSec - 10, ciDone: false },
        { jobId: "j2", host: "worker-8", routedAtSec: nowSec - 10, ciDone: false },
      ],
      nowEpochSec: nowSec,
      recordSelection: false,
      hostWeights,
    });
    expect(heavyDevOffloadsToLaptop.kind).toBe("routed");
    if (heavyDevOffloadsToLaptop.kind === "routed") {
      expect(heavyDevOffloadsToLaptop.target.host).toBe("laptop-10-linux");
    }

    // Manual only (0) maps to weight 1 rather than excluding a CI-enabled host (Fleet toggles control eligibility).
    NodeFS.writeFileSync(
      NodePath.join(t3StateDir, "client-settings.json"),
      JSON.stringify({
        loadBalancingEnabled: true,
        loadBalancingHostWeights: { "dev-16": 0, "worker-8": 25 },
      }),
    );
    const manualWeights = readCiHostPreferences(manifest.hosts, { t3StateDir });
    expect(manualWeights.get("dev-16")).toBe(1);
    expect(manualWeights.get("worker-8")).toBe(25);
    const manualStillRoutes = selectRouteTarget({
      manifest,
      queueRoot,
      candidates: [{ name: "dev-16", kind: "local", busy: 0, cores: 16, active: 0, limit: 8 }],
      hostWeights: manualWeights,
    });
    expect(manualStillRoutes.kind).toBe("selected");
    if (manualStillRoutes.kind === "selected") {
      expect(manualStillRoutes.target.host).toBe("dev-16");
    }

    // When Load Balancing is disabled in client-settings.json, readCiHostPreferences returns empty (all Normal 50).
    NodeFS.writeFileSync(
      NodePath.join(t3StateDir, "client-settings.json"),
      JSON.stringify({
        loadBalancingEnabled: false,
        loadBalancingHostWeights: { "worker-20": 100 },
      }),
    );
    expect(readCiHostPreferences(manifest.hosts, { t3StateDir }).size).toBe(0);

    // Default "local" manifest entries match localHostname, and user@host.example SSH aliases match short hostnames.
    NodeFS.writeFileSync(
      NodePath.join(t3StateDir, "client-settings.json"),
      JSON.stringify({
        loadBalancingEnabled: true,
        loadBalancingHostWeights: { "my-dev-box": 25, "ci-box": 100 },
      }),
    );
    const aliasWeights = readCiHostPreferences(
      [
        { name: "local", ssh: null },
        { name: "remote-1", ssh: "ci@ci-box.example.com" },
      ],
      { t3StateDir, localHostname: "my-dev-box.local" },
    );
    expect(aliasWeights.get("local")).toBe(25);
    expect(aliasWeights.get("remote-1")).toBe(100);

    // A young "local" fallback lease marks the manifest's ssh:null host (dev-16) as full during settle window.
    const localLeaseBlocksDev = routeCiJob({
      queueRoot,
      manifest,
      telemetry: {
        getNodesMap: () => ({
          "dev-16": mkNode("dev-16", 16, 0),
          "worker-8": mkNode("worker-8", 8, 0),
        }),
        getLocalPower: () => ({ onBattery: "false" }),
      },
      probesByHost: probes,
      requiredTools: ["git"],
      activeLeases: [{ jobId: "j-local", host: "local", routedAtSec: nowSec - 10, ciDone: false }],
      nowEpochSec: nowSec,
      recordSelection: false,
      hostWeights,
    });
    expect(localLeaseBlocksDev.kind).toBe("routed");
    if (localLeaseBlocksDev.kind === "routed") {
      expect(localLeaseBlocksDev.target.host).toBe("worker-8");
    }

    // When all hosts are saturated (full), weighted projected share beats lower-capacity hosts without inversion.
    const allFull = selectRouteTarget({
      manifest,
      queueRoot,
      candidates: [
        { name: "worker-8", kind: "remote", busy: 4, cores: 8, active: 2, limit: 4 },
        { name: "worker-20", kind: "remote", busy: 10, cores: 20, active: 2, limit: 10 },
        { name: "dev-16", kind: "local", busy: 8, cores: 16, active: 2, limit: 8 },
      ],
      hostWeights,
    });
    expect(allFull.kind).toBe("selected");
    if (allFull.kind === "selected") {
      expect(allFull.target.host).toBe("worker-20");
      expect(allFull.target.verdict).toBe("full");
    }

    // Fractional or non-finite inputs from direct selectRouteTarget callers never throw BigInt errors.
    const fractionalFull = selectRouteTarget({
      manifest,
      queueRoot,
      candidates: [
        { name: "worker-8", kind: "remote", busy: 4.5, cores: 8.2, active: 1.5, limit: 4 },
        { name: "worker-20", kind: "remote", busy: 10.7, cores: 20.4, active: 1.2, limit: 10 },
      ],
      hostWeights,
    });
    expect(fractionalFull.kind).toBe("selected");
    if (fractionalFull.kind === "selected") expect(fractionalFull.target.host).toBe("worker-20");

    // manifestCiPlacer reads t3StateDir preferences and attaches load-aware workerBudget.
    NodeFS.writeFileSync(
      NodePath.join(t3StateDir, "client-settings.json"),
      JSON.stringify({
        loadBalancingEnabled: true,
        loadBalancingHostWeights: { "dev-16": 50, "worker-20": 100, "worker-8": 100 },
      }),
    );
    const probeOut = "__os\tlinux\n__arch\tx86_64\ngit\t2.45.0\n";
    const placer = manifestCiPlacer({
      queueRoot,
      manifestPath,
      t3StateDir,
      discoverPeerLinkHosts: async () => ({ peers: [] }),
      telemetry: {
        getNodesMap: () => ({
          "dev-16": mkNode("dev-16", 16, 18.75),
          "worker-8": mkNode("worker-8", 8, 12.5),
          "worker-20": mkNode("worker-20", 20, 20),
        }),
        getLocalPower: () => ({ onBattery: "false" }),
      },
      deps: {
        nowMs: () => nowSec * 1000,
        runLocal: async () => ({ exitCode: 0, stdout: probeOut, stderr: "" }),
        runRemote: async () => ({ exitCode: 0, stdout: probeOut, stderr: "" }),
      },
    });
    const placed = await placer({
      jobId: "j-budget",
      decl: parseShipDeclaration("ship_repo=demo\n"),
      activeLeases: [],
    });
    expect(placed.kind).toBe("remote");
    if (placed.kind === "remote") {
      expect(placed.host.name).toBe("worker-20");
      expect(placed.workerBudget).toEqual({ cores: 14, workers: 7 });
      expect(placed.note).toContain("budget 14 cores / 7 workers");
    }
  });

  it("computes bounded 2..N load- and contention-aware CI worker budgets across device sizes", () => {
    // Idle large hosts scale up while preserving a small OS reserve.
    expect(computeCiWorkerBudget({ cores: 20, busy: 0, activeJobs: 0 })).toEqual({
      cores: 18,
      workers: 9,
    });
    expect(computeCiWorkerBudget({ cores: 16, busy: 0, activeJobs: 0 })).toEqual({
      cores: 14,
      workers: 7,
    });
    expect(computeCiWorkerBudget({ cores: 8, busy: 0, activeJobs: 0 })).toEqual({
      cores: 7,
      workers: 3,
    });
    expect(computeCiWorkerBudget({ cores: 4, busy: 0, activeJobs: 0 })).toEqual({
      cores: 4,
      workers: 2,
    });

    // Live load and concurrent active jobs scale down cleanly without dropping below 2 on multi-core hosts.
    expect(computeCiWorkerBudget({ cores: 16, busy: 3, activeJobs: 0 })).toEqual({
      cores: 11,
      workers: 5,
    });
    expect(computeCiWorkerBudget({ cores: 20, busy: 0, activeJobs: 1 })).toEqual({
      cores: 9,
      workers: 4,
    });
    expect(computeCiWorkerBudget({ cores: 20, busy: 18, activeJobs: 2 })).toEqual({
      cores: 2,
      workers: 2,
    });
    expect(computeCiWorkerBudget({ cores: 2, busy: 2, activeJobs: 3 })).toEqual({
      cores: 2,
      workers: 2,
    });
    // Single-core hosts clamp safely to 1, and explicit maxWorkers=1 is respected on multi-core hosts.
    expect(computeCiWorkerBudget({ cores: 1, busy: 0, activeJobs: 0 })).toEqual({
      cores: 1,
      workers: 1,
    });
    expect(computeCiWorkerBudget({ cores: 16, busy: 0, activeJobs: 0, maxWorkers: 1 })).toEqual({
      cores: 14,
      workers: 1,
    });
  });

  it("accounts for per-tool arch requirements when qualifying and routing CI hosts", () => {
    const queueRoot = mkTempDir("sq-tool-arch-route-");
    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "arm-box", ssh: "arm-box", role: "ci", priority: 1, data_root: "/srv/ci" },
        { name: "x86-box", ssh: null, role: "ci", priority: 2, data_root: "/data/Dev" },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        "android-sdk": {
          version: ">=35.0.0",
          os: ["linux"],
          arch: ["x86_64"],
          probe: "echo 35.0.0",
          install: "install-sdk 35.0.0",
        },
      },
    };
    const probesByHost = {
      "arm-box": { __os: "linux", __arch: "aarch64", git: "2.45.0", "android-sdk": "missing" },
      "x86-box": { __os: "linux", __arch: "x86_64", git: "2.45.0", "android-sdk": "35.0.0" },
    };

    // Requiring android-sdk alone excludes higher-priority arm-box and routes to x86-box.
    const qual = qualifyCiHosts({
      queueRoot,
      manifest,
      probesByHost,
      requiredTools: ["android-sdk"],
    });
    expect(qual.qualified.map((h) => h.name)).toEqual(["x86-box"]);

    // When only an arm64 host exists, requiring an x86_64-only tool fails with ci_host_wrong_arch.
    const armOnly = qualifyCiHosts({
      queueRoot,
      manifest: { ...manifest, hosts: [manifest.hosts[0]!] },
      probesByHost,
      requiredTools: ["android-sdk"],
    });
    expect(armOnly.qualified).toEqual([]);
    expect(armOnly.reason).toContain("ci_host_wrong_arch");
    expect(armOnly.reason).toContain("host=arm-box arch=aarch64");

    // Conflicting explicit arm64 + x86_64-only tool fails closed immediately with ci_host_wrong_arch,
    // even when a host is under maintenance without a cached probe.
    const conflict = qualifyCiHosts({
      queueRoot,
      manifest,
      probesByHost: { "arm-box": null, "x86-box": null },
      requiredArch: ["arm64"],
      requiredTools: ["android-sdk"],
      maintenanceHosts: new Set(["x86-box"]),
    });
    expect(conflict.qualified).toEqual([]);
    expect(conflict.allOff).toBe(false);
    expect(conflict.reason).toContain("ci_host_wrong_arch");
  });
});

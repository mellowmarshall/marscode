// oxlint-disable effecttsgo/node-builtin-import -- Behavioral tests for eligible-host tool drift detection, single-host stranding, bounded non-root convergence, and CLI subcommands.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import type { CiHostsManifest } from "./ciHosts.ts";
import { runHostsSubcommand } from "./cliSubcommands.ts";
import { dataRootUnderHome } from "./dataRootPolicy.ts";
import { setCiHostAvailability, writeProbeFile, type HostExecDeps } from "./hostProbe.ts";
import { provisionCiHost } from "./hostProvision.ts";
import { writeRegistration } from "./jobStore.ts";
import { PAYLOAD_BUNDLE_PATHS, payloadBundleCacheDir } from "./payloadBundles.ts";
import { collectRepoToolRequirements } from "./repoRequirements.ts";
import { evaluateToolDrift, formatToolDriftReport } from "./toolDrift.ts";
import {
  reconcileDueToolDrift,
  reconcileToolDrift,
  releaseInFlightHost,
  tryClaimInFlightHost,
} from "./toolDriftReconcile.ts";
import { readToolDriftReconcileState } from "./toolDriftReconcileState.ts";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

const FOUR_HOST_MANIFEST: CiHostsManifest = {
  schema: 1,
  hosts: [
    { name: "ci-x86-1", ssh: null, role: "ci", data_root: "/srv/ci" },
    { name: "ci-x86-2", ssh: "ci-x86-2", role: "ci", data_root: "/srv/ci", sudo: true },
    { name: "ci-x86-3", ssh: "ci-x86-3", role: "ci", data_root: "/srv/ci" },
    { name: "ci-arm-1", ssh: "ci-arm-1", role: "ci", data_root: "/srv/ci" },
  ],
  toolchain: {
    git: { version: ">=2.0", probe: "git --version", install: null, base: true },
    vp: {
      version: ">=0.1",
      probe: "vp --version",
      install: '"$CI_HOST_PAYLOAD/infra/ci-host/ci-vp.sh"',
      base: false,
    },
    docker: {
      version: ">=24.0",
      probe: "docker --version",
      install: null,
      base: false,
      root: { linux: "/usr/bin/apt-get install -y docker.io" },
    },
  },
};

function makeFakeHostEnv(
  stateByHost: Record<string, Record<string, string>>,
  options?: {
    readonly failInstallOn?: ReadonlySet<string>;
    readonly onInstall?: (host: string, script: string) => void;
    readonly nowMs?: () => number;
    readonly nowIso?: () => string;
  },
): {
  readonly deps: HostExecDeps;
  readonly commands: Array<{ readonly host: string; readonly script: string }>;
} {
  const commands: Array<{ readonly host: string; readonly script: string }> = [];
  const handleScript = async (host: string, script: string) => {
    commands.push({ host, script });
    const hostState = stateByHost[host];
    if (!hostState) return { exitCode: 255, stdout: "", stderr: "unreachable" };
    // Probe script prints __os, __arch, __home and tool rows.
    if (script.includes('printf "__os\\t%s\\n"')) {
      const stdout =
        Object.entries(hostState)
          .map(([k, v]) => `${k}\t${v}`)
          .join("\n") + "\n";
      return { exitCode: 0, stdout, stderr: "" };
    }
    // User tool install (ci-vp.sh).
    if (script.includes("ci-vp.sh")) {
      options?.onInstall?.(host, script);
      if (options?.failInstallOn?.has(host)) {
        return { exitCode: 1, stdout: "", stderr: "network error installing vp" };
      }
      hostState.vp = "0.1.18";
      return { exitCode: 0, stdout: "installed vp 0.1.18\n", stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  return {
    commands,
    deps: {
      homeDir: NodePath.join(NodeOS.tmpdir(), "sq-no-marscode-home"),
      nowMs: options?.nowMs ?? (() => 1_760_000_000_000),
      nowIso: options?.nowIso ?? (() => "2026-11-27T12:00:00.000Z"),
      runLocal: async (input) => handleScript("ci-x86-1", input.args[1] ?? ""),
      runRemote: async (alias, script) => handleScript(alias, script),
    },
  };
}

describe("eligible-host tool drift detection and single-host stranding", () => {
  it("detects single-host stranding across same-arch x86_64 hosts while excluding aarch64 peers and off hosts", () => {
    const tmp = mkTempDir("sq-drift-eval-");
    const queueRoot = NodePath.join(tmp, "queue");
    const repoDir = NodePath.join(tmp, "app-repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=acme-fixture/web-app\nship_ci_tool=vp@>=0.1\n",
    );
    writeRegistration(queueRoot, "acme-fixture/web-app", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme-fixture/web-app.git",
    });

    const repos = collectRepoToolRequirements({ queueRoot });
    expect(repos).toHaveLength(1);
    expect(repos[0]?.requiredTools).toEqual(["vp@>=0.1"]);

    const report = evaluateToolDrift({
      queueRoot,
      manifest: FOUR_HOST_MANIFEST,
      probesByHost: {
        "ci-x86-1": { __os: "linux", __arch: "x86_64", git: "2.45.0", vp: "0.1.18" },
        "ci-x86-2": { __os: "linux", __arch: "x86_64", git: "2.45.0", vp: "missing" },
        "ci-x86-3": { __os: "linux", __arch: "x86_64", git: "2.45.0", vp: "missing" },
        "ci-arm-1": { __os: "linux", __arch: "aarch64", git: "2.45.0", vp: "missing" },
      },
      repos,
      at: "2026-11-27T12:00:00.000Z",
    });

    expect(report.hasDrift).toBe(true);
    expect(report.hasSingleHostStranding).toBe(true);
    expect(report.repos[0]).toMatchObject({
      repo: "acme-fixture/web-app",
      satisfyingHosts: ["ci-x86-1"],
      driftedSameArchHosts: ["ci-x86-2", "ci-x86-3"],
      strandedOnSingleHost: true,
      zeroSatisfyingHosts: false,
      strandedHost: "ci-x86-1",
    });
    // aarch64 host is NOT flagged as x86_64 same-arch drift for this repo!
    expect(report.hosts.map((h) => h.host)).toEqual(["ci-x86-2", "ci-x86-3"]);
    expect(report.hosts[0]?.autoProvisionableTools).toEqual(["vp"]);
    expect(report.hosts[0]?.rootRequiredTools).toEqual([]);
    expect(formatToolDriftReport(report)).toContain(
      "STRANDED repo=acme-fixture/web-app host=ci-x86-1",
    );

    // Turning ci-x86-3 off moves it into offHosts rather than active drift.
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(FOUR_HOST_MANIFEST));
    setCiHostAvailability({
      queueRoot,
      hostName: "ci-x86-3",
      enabled: false,
      reason: "maintenance",
      manifestPath,
      nowIso: () => "2026-11-27T12:00:00.000Z",
    });
    const afterOff = evaluateToolDrift({
      queueRoot,
      manifest: FOUR_HOST_MANIFEST,
      probesByHost: {
        "ci-x86-1": { __os: "linux", __arch: "x86_64", git: "2.45.0", vp: "0.1.18" },
        "ci-x86-2": { __os: "linux", __arch: "x86_64", git: "2.45.0", vp: "missing" },
        "ci-x86-3": { __os: "linux", __arch: "x86_64", git: "2.45.0", vp: "missing" },
        "ci-arm-1": { __os: "linux", __arch: "aarch64", git: "2.45.0", vp: "missing" },
      },
      repos,
      at: "2026-11-27T12:00:00.000Z",
    });
    expect(afterOff.offHosts).toEqual(["ci-x86-3"]);
    expect(afterOff.hosts.map((h) => h.host)).toEqual(["ci-x86-2"]);
  });

  it("converges missing non-root tools automatically, NEVER runs root commands, and enforces backoff + sweep cadence", async () => {
    const tmp = mkTempDir("sq-drift-reconcile-");
    const queueRoot = NodePath.join(tmp, "queue");
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    const repoDir = NodePath.join(tmp, "app-repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.writeFileSync(manifestPath, JSON.stringify(FOUR_HOST_MANIFEST));
    // Repo requires BOTH user-level `vp` and root-only `docker` on x86_64!
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=acme-fixture/full-app\nship_ci_tool=vp@>=0.1\nship_ci_tool=docker@>=24.0\nship_ci_arch=x86_64\n",
    );
    writeRegistration(queueRoot, "acme-fixture/full-app", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme-fixture/full-app.git",
    });

    const hostState: Record<string, Record<string, string>> = {
      "ci-x86-1": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        vp: "0.1.18",
        docker: "26.0.0",
      },
      "ci-x86-2": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        vp: "missing",
        docker: "missing",
      },
      "ci-x86-3": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        vp: "missing",
        docker: "26.0.0",
      },
      "ci-arm-1": {
        __os: "linux",
        __arch: "aarch64",
        __home: "/srv/ci",
        git: "2.45.0",
        vp: "missing",
        docker: "missing",
      },
    };

    let nowMs = 1_760_000_000_000;
    const failSet = new Set<string>(["ci-x86-3"]);
    const fake = makeFakeHostEnv(hostState, {
      failInstallOn: failSet,
      nowMs: () => nowMs,
      nowIso: () => "2026-11-27T12:00:00.000Z",
    });

    // Pass 1: ci-x86-2 installs vp (user tool) and NEVER runs apt-get/sudo for docker; ci-x86-3 fails and enters backoff.
    const pass1 = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      maxHostsPerPass: 2,
      minRetryBackoffMs: 300_000,
      deps: fake.deps,
    });
    expect(pass1.attempted).toEqual(["ci-x86-2", "ci-x86-3"]);
    expect(pass1.provisioned).toEqual([{ host: "ci-x86-2", tools: ["vp"] }]);
    expect(pass1.failed).toHaveLength(1);
    expect(pass1.failed[0]?.host).toBe("ci-x86-3");
    // Root-required tool `docker` on ci-x86-2 (even though sudo: true!) was NEVER executed!
    expect(pass1.skippedRootRequired).toEqual([{ host: "ci-x86-2", tools: ["docker"] }]);
    expect(
      fake.commands.some((c) => c.script.includes("apt-get") || c.script.includes("sudo")),
    ).toBe(false);

    // Due-sweep cadence check immediately after pass 1 skips with zero SSH calls.
    const cmdCountBefore = fake.commands.length;
    const dueSkip = await reconcileDueToolDrift({
      queueRoot,
      manifestPath,
      sweepIntervalMs: 300_000,
      deps: fake.deps,
    });
    expect(dueSkip.skipped).toBe(true);
    expect(dueSkip.skipReason).toBe("interval");
    expect(fake.commands.length).toBe(cmdCountBefore);

    // Advance 60s (< 300s backoff): ci-x86-3 is still in backoff and skipped.
    nowMs += 60_000;
    const pass2 = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      minRetryBackoffMs: 300_000,
      deps: fake.deps,
    });
    expect(pass2.skippedBackoff).toEqual(["ci-x86-3"]);
    expect(pass2.attempted).toEqual([]);

    // Advance past backoff + clear transient failure: ci-x86-3 converges and clears single-host stranding!
    nowMs += 300_000;
    failSet.delete("ci-x86-3");
    const pass3 = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      minRetryBackoffMs: 300_000,
      deps: fake.deps,
    });
    expect(pass3.ok).toBe(true);
    expect(pass3.provisioned).toEqual([{ host: "ci-x86-3", tools: ["vp"] }]);
    // Now both ci-x86-1 and ci-x86-3 satisfy full-app -> no longer stranded on a single host!
    expect(pass3.after?.hasSingleHostStranding).toBe(false);
    expect(pass3.after?.repos[0]?.satisfyingHosts).toEqual(["ci-x86-1", "ci-x86-3"]);
    expect(readToolDriftReconcileState(queueRoot).hosts["ci-x86-3"]?.consecutiveFailures).toBe(0);
  });

  it("fails `hosts check` for a host whose data root is under a home directory", async () => {
    const tmp = mkTempDir("sq-dataroot-");
    const queueRoot = NodePath.join(tmp, "queue");
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    // The check reads the declared data_root, not the probed $HOME.
    const healthy = {
      __os: "linux",
      __arch: "x86_64",
      __home: "/home/ci",
      git: "2.45.0",
      vp: "0.1.18",
      docker: "26.0.0",
    };
    const fake = makeFakeHostEnv({
      "ci-x86-1": healthy,
      "ci-x86-2": healthy,
      "ci-x86-3": healthy,
      "ci-arm-1": { ...healthy, __arch: "aarch64" },
    });
    const check = async (manifest: CiHostsManifest) => {
      NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
      const out: string[] = [];
      const code = await runHostsSubcommand(
        queueRoot,
        ["check"],
        {
          stdout: (t) => out.push(t),
          stderr: (t) => out.push(t),
          env: { SHIP_QUEUE_CI_HOSTS: manifestPath, HOST_GUARDS_TEST: "1" },
          cwd: tmp,
        },
        fake.deps,
      );
      return { code, out: out.join("") };
    };
    const clean = await check(FOUR_HOST_MANIFEST);
    expect(clean.out).not.toContain("data_root under a home directory");
    const homed = await check({
      ...FOUR_HOST_MANIFEST,
      hosts: FOUR_HOST_MANIFEST.hosts.map((h) =>
        h.name === "ci-x86-3" ? { ...h, data_root: "~/Dev-data" } : h,
      ),
    });
    expect(homed.code).toBe(1);
    expect(homed.out).toContain(
      "ci-x86-3 (ci-x86-3): reached\n  needs-root: data_root under a home directory: ~/Dev-data",
    );
    expect(dataRootUnderHome("/home/ci/data")).toBe(true);
    expect(dataRootUnderHome("/Users/ci/data")).toBe(true);
    expect(dataRootUnderHome("//home/ci")).toBe(true);
    expect(dataRootUnderHome("/root/ci")).toBe(true);
    expect(dataRootUnderHome("/var/home/ci")).toBe(true);
    expect(dataRootUnderHome("/users/ci")).toBe(true);
    expect(dataRootUnderHome("/home2/ci")).toBe(false);
    expect(dataRootUnderHome("/srv/ci")).toBe(false);
    expect(dataRootUnderHome("/data/Dev")).toBe(false);
  });

  it("wires `ship-queue hosts drift [--json] [--reconcile]` and `hosts check --drift` CLI subcommands", async () => {
    const tmp = mkTempDir("sq-drift-cli-");
    const queueRoot = NodePath.join(tmp, "queue");
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    const repoDir = NodePath.join(tmp, "cli-repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.writeFileSync(manifestPath, JSON.stringify(FOUR_HOST_MANIFEST));
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=acme-fixture/cli-app\nship_ci_tool=vp@>=0.1\nship_ci_arch=x86_64\n",
    );
    writeRegistration(queueRoot, "acme-fixture/cli-app", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme-fixture/cli-app.git",
    });

    const hostState: Record<string, Record<string, string>> = {
      "ci-x86-1": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        vp: "0.1.18",
        docker: "26.0.0",
      },
      "ci-x86-2": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        vp: "missing",
        docker: "26.0.0",
      },
      "ci-x86-3": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        vp: "0.1.18",
        docker: "26.0.0",
      },
      "ci-arm-1": {
        __os: "linux",
        __arch: "aarch64",
        __home: "/srv/ci",
        git: "2.45.0",
        vp: "missing",
        docker: "26.0.0",
      },
    };
    const fake = makeFakeHostEnv(hostState);
    const runCli = async (args: ReadonlyArray<string>) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runHostsSubcommand(
        queueRoot,
        args,
        {
          stdout: (t) => out.push(t),
          stderr: (t) => err.push(t),
          env: { SHIP_QUEUE_CI_HOSTS: manifestPath, HOST_GUARDS_TEST: "1" },
          cwd: tmp,
        },
        fake.deps,
      );
      return { code, stdout: out.join(""), stderr: err.join("") };
    };

    // Detect drift via `hosts drift --json`.
    const driftBefore = await runCli(["drift", "--json"]);
    expect(driftBefore.code).toBe(1);
    const parsedBefore = JSON.parse(driftBefore.stdout) as {
      readonly hasDrift: boolean;
      readonly hosts: ReadonlyArray<{ readonly host: string }>;
    };
    expect(parsedBefore.hasDrift).toBe(true);
    expect(parsedBefore.hosts.map((h) => h.host)).toEqual(["ci-x86-2"]);

    // `hosts check --drift --json` embeds tool_drift.
    writeProbeFile(NodePath.join(queueRoot, "hosts", "ci-x86-2.probe"), hostState["ci-x86-2"]!);
    const checkWithDrift = await runCli(["check", "--drift", "--json"]);
    expect(checkWithDrift.code).toBe(1);
    const parsedCheck = JSON.parse(checkWithDrift.stdout) as {
      readonly tool_drift?: { readonly hasDrift: boolean };
    };
    expect(parsedCheck.tool_drift?.hasDrift).toBe(true);

    // Reconcile via `hosts drift --reconcile --json` -> exits 0 once aligned!
    const reconciled = await runCli(["drift", "--reconcile", "--json"]);
    expect(reconciled.code).toBe(0);
    const parsedRec = JSON.parse(reconciled.stdout) as {
      readonly ok: boolean;
      readonly after: { readonly hasDrift: boolean };
    };
    expect(parsedRec.ok).toBe(true);
    expect(parsedRec.after.hasDrift).toBe(false);
  });

  it("upgrades stricter repo version ranges, skips empty 0-tool installs, and respects shared in-flight host dedup", async () => {
    const tmp = mkTempDir("sq-drift-strict-");
    const queueRoot = NodePath.join(tmp, "queue");
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    const repoDir = NodePath.join(tmp, "strict-repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "ci-x86-1", ssh: null, role: "ci", data_root: "~/data" },
        { name: "ci-x86-2", ssh: "ci-x86-2", role: "ci", data_root: "~/data" },
        { name: "ci-x86-3", ssh: "ci-x86-3", role: "ci", data_root: "~/data" },
      ],
      toolchain: {
        git: { version: ">=2.0", probe: "git --version", install: null, base: true },
        node: {
          version: ">=20.0",
          probe: "node --version",
          install: '"$CI_HOST_PAYLOAD/infra/ci-host/ci-node.sh"',
          base: true,
        },
      },
    };
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
    // Repo requires node@>=22.0, stricter than manifest's >=20.0!
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=acme-fixture/strict-node\nship_ci_tool=node@>=22.0\nship_ci_arch=x86_64\n",
    );
    writeRegistration(queueRoot, "acme-fixture/strict-node", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme-fixture/strict-node.git",
    });

    const hostState: Record<string, Record<string, string>> = {
      "ci-x86-1": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        node: "22.14.0",
      },
      "ci-x86-2": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        node: "20.11.0",
      },
      "ci-x86-3": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        node: "20.11.0",
      },
    };

    // Drift evaluation must report state="missing" (not "ok") against the repo's stricter >=22.0 range!
    const evalBefore = evaluateToolDrift({
      queueRoot,
      manifest,
      probesByHost: hostState,
      repos: collectRepoToolRequirements({ queueRoot }),
      at: "2026-11-27T12:00:00.000Z",
    });
    expect(evalBefore.hasSingleHostStranding).toBe(true);
    const x86Two = evalBefore.hosts.find((h) => h.host === "ci-x86-2");
    expect(x86Two?.missing[0]).toMatchObject({
      tool: "node",
      spec: "node@>=20.0 >=22.0",
      have: "20.11.0",
      state: "missing",
      autoProvisionable: true,
    });

    // Claim ci-x86-3 as in-flight externally (e.g. manual provision) -> reconcile skips it cleanly.
    expect(tryClaimInFlightHost(queueRoot, "ci-x86-3")).toBe(true);
    const installedHosts: string[] = [];
    const execHost = async (host: string, script: string) => {
      if (script.includes('printf "__os\\t%s\\n"')) {
        return {
          exitCode: 0,
          stdout: `${Object.entries(hostState[host]!)
            .map(([k, v]) => `${k}\t${v}`)
            .join("\n")}\n`,
          stderr: "",
        };
      }
      if (script.includes("ci-node.sh")) {
        installedHosts.push(host);
        hostState[host]!.node = "22.14.0";
        return { exitCode: 0, stdout: "installed node 22.14.0\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const deps: HostExecDeps = {
      homeDir: tmp,
      nowMs: () => 1_760_000_000_000,
      nowIso: () => "2026-11-27T12:00:00.000Z",
      runLocal: async (input) => execHost("ci-x86-1", input.args[1] ?? ""),
      runRemote: async (alias, script) => execHost(alias, script),
    };

    try {
      const rec = await reconcileToolDrift({ queueRoot, manifestPath, deps });
      expect(rec.ok).toBe(true);
      expect(rec.skippedInFlight).toEqual(["ci-x86-3"]);
      expect(installedHosts).toEqual(["ci-x86-2"]);
      expect(rec.provisioned).toEqual([{ host: "ci-x86-2", tools: ["node"] }]);
    } finally {
      releaseInFlightHost(queueRoot, "ci-x86-3");
    }

    // 0-tool install case: stale cached probe shows 20.11.0, but live probe during provision already has 22.14.0.
    writeProbeFile(NodePath.join(queueRoot, "hosts", "ci-x86-3.probe"), {
      __os: "linux",
      __arch: "x86_64",
      __home: "/srv/ci",
      __prefix_drift: "ok",
      git: "2.45.0",
      node: "20.11.0",
    });
    hostState["ci-x86-3"]!.node = "22.14.0";
    const zeroInstall = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      freshProbe: false,
      deps: {
        ...deps,
        // Make cached probe fresh (< 300s TTL) so before-check uses cached 20.11.0 while provision's fresh probe sees 22.14.0.
        nowMs: () =>
          NodeFS.statSync(NodePath.join(queueRoot, "hosts", "ci-x86-3.probe")).mtimeMs + 1_000,
      },
    });
    expect(zeroInstall.ok).toBe(true);
    expect(zeroInstall.attempted).toEqual(["ci-x86-3"]);
    expect(zeroInstall.provisioned).toEqual([]);
  });

  it("refreshes host-guard shims during targeted drift reconcile and fails if a tool stays drifted", async () => {
    const tmp = mkTempDir("sq-drift-guards-");
    const queueRoot = NodePath.join(tmp, "queue");
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    const repoDir = NodePath.join(tmp, "repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "ci-x86-1", ssh: null, role: "ci", data_root: "~/data" },
        { name: "ci-x86-2", ssh: "ci-x86-2", role: "ci", data_root: "~/data" },
      ],
      toolchain: {
        git: { version: ">=2.0", probe: "git --version", install: null, base: true },
        pnpm: {
          version: ">=9.15 <10",
          probe: "pnpm --version",
          install: "echo install-pnpm",
        },
        jdk: {
          version: "=17.0.21",
          probe: "java -version",
          install: "echo install-jdk",
        },
      },
      guards: {
        install: "echo refresh-guards --refresh-real",
      },
    };
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=acme-fixture/guarded-tools\nship_ci_tool=pnpm@>=9.15 <10\nship_ci_tool=jdk@=17.0.21\nship_ci_arch=x86_64\n",
    );
    writeRegistration(queueRoot, "acme-fixture/guarded-tools", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme-fixture/guarded-tools.git",
    });

    const hostState: Record<string, Record<string, string>> = {
      "ci-x86-1": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        pnpm: "9.15.9",
        jdk: "17.0.21",
      },
      "ci-x86-2": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        pnpm: "12.25.1",
        jdk: "17.0.21",
      },
    };
    const commandsRun: string[] = [];
    let guardFixesPnpm = true;
    const execHost = async (host: string, script: string) => {
      if (script.includes('printf "__os\\t%s\\n"')) {
        return {
          exitCode: 0,
          stdout: `${Object.entries(hostState[host]!)
            .map(([k, v]) => `${k}\t${v}`)
            .join("\n")}\n`,
          stderr: "",
        };
      }
      if (script.includes("echo install-pnpm")) {
        commandsRun.push(`${host}:install-pnpm`);
        return { exitCode: 0, stdout: "install-pnpm\n", stderr: "" };
      }
      if (script.includes("echo install-jdk")) {
        commandsRun.push(`${host}:install-jdk`);
        return { exitCode: 0, stdout: "install-jdk\n", stderr: "" };
      }
      if (script.includes("echo refresh-guards --refresh-real")) {
        commandsRun.push(`${host}:refresh-guards`);
        if (guardFixesPnpm) hostState[host]!.pnpm = "9.15.9";
        return { exitCode: 0, stdout: "refresh-guards --refresh-real\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const deps: HostExecDeps = {
      homeDir: tmp,
      nowMs: () => 1_760_000_000_000,
      nowIso: () => "2026-11-27T12:00:00.000Z",
      runLocal: async (input) => execHost("ci-x86-1", input.args[1] ?? ""),
      runRemote: async (alias, script) => execHost(alias, script),
    };

    const rec = await reconcileToolDrift({ queueRoot, manifestPath, deps });
    expect(rec.ok).toBe(true);
    expect(commandsRun).toEqual(["ci-x86-2:install-pnpm", "ci-x86-2:refresh-guards"]);
    expect(rec.after?.hasDrift).toBe(false);

    commandsRun.length = 0;
    guardFixesPnpm = false;
    hostState["ci-x86-2"]!.pnpm = "12.25.1";
    hostState["ci-x86-2"]!.jdk = "17.0.19";
    const stillStuck = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      force: true,
      freshProbe: true,
      deps,
    });
    expect(stillStuck.ok).toBe(false);
    expect(commandsRun).toEqual([
      "ci-x86-2:install-pnpm",
      "ci-x86-2:install-jdk",
      "ci-x86-2:refresh-guards",
    ]);
    expect(stillStuck.failed).toHaveLength(1);
    expect(stillStuck.failed[0]?.error).toContain("still drifted after install");
    expect(stillStuck.failed[0]?.error).toContain("pnpm");
    expect(stillStuck.failed[0]?.error).toContain("jdk");
    const persisted = readToolDriftReconcileState(queueRoot);
    expect(persisted.hosts["ci-x86-2"]?.consecutiveFailures).toBe(1);
  });

  it("auto-resolves marscode checkout to sync stale payloads, skips current ones, warns on sync failure, and honors null", async () => {
    const tmp = mkTempDir("sq-drift-payload-sync-");
    const queueRoot = NodePath.join(tmp, "queue");
    const dataRoot = NodePath.join(tmp, "data");
    const marscodeRoot = NodePath.join(tmp, "Dev", "marscode");
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    const repoDir = NodePath.join(tmp, "repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(marscodeRoot, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(marscodeRoot, "infra", "ci-host"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(marscodeRoot, "infra", "ci-host", "ci-hosts.json"), "{}\n");

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "ci-x86-1", ssh: null, role: "ci", data_root: dataRoot },
        { name: "ci-x86-2", ssh: "ci-x86-2", role: "ci", data_root: dataRoot },
      ],
      toolchain: {
        git: { version: ">=2.0", probe: "git --version", install: null, base: true },
        pnpm: {
          version: ">=9.15 <10",
          probe: "pnpm --version",
          install: "echo install-pnpm",
        },
      },
    };
    const targetSha = "a".repeat(40);
    const cacheDir = NodePath.join(payloadBundleCacheDir(manifest.hosts, tmp)!, targetSha);
    for (const rel of PAYLOAD_BUNDLE_PATHS) {
      const full = NodePath.join(cacheDir, rel);
      NodeFS.mkdirSync(NodePath.dirname(full), { recursive: true });
      NodeFS.writeFileSync(full, "// bundle\n");
    }
    NodeFS.writeFileSync(NodePath.join(cacheDir, ".complete"), `${targetSha}\n`);
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=acme-fixture/payload-sync\nship_ci_tool=pnpm@>=9.15 <10\nship_ci_arch=x86_64\n",
    );
    writeRegistration(queueRoot, "acme-fixture/payload-sync", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme-fixture/payload-sync.git",
    });

    const hostState: Record<string, Record<string, string>> = {
      "ci-x86-1": { __os: "linux", __arch: "x86_64", __home: tmp, git: "2.45.0", pnpm: "9.15.9" },
      "ci-x86-2": { __os: "linux", __arch: "x86_64", __home: tmp, git: "2.45.0", pnpm: "12.25.1" },
    };
    let remotePayloadSha = "";
    let unpackCalls = 0;
    let failArchive = false;

    const execHost = async (host: string, script: string) => {
      if (script.includes(".marscode-payload-sha") && script.startsWith("cat ")) {
        return { exitCode: 0, stdout: remotePayloadSha ? `${remotePayloadSha}\n` : "", stderr: "" };
      }
      if (script.includes("tar -x -C")) {
        unpackCalls += 1;
        remotePayloadSha = targetSha;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (script.includes('printf "__os\\t%s\\n"')) {
        return {
          exitCode: 0,
          stdout: `${Object.entries(hostState[host]!)
            .map(([k, v]) => `${k}\t${v}`)
            .join("\n")}\n`,
          stderr: "",
        };
      }
      if (script.includes("echo install-pnpm")) {
        hostState[host]!.pnpm = "9.15.9";
        return { exitCode: 0, stdout: "installed\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const deps: HostExecDeps = {
      homeDir: tmp,
      nowMs: () => 1_760_000_000_000,
      nowIso: () => "2026-11-27T12:00:00.000Z",
      runLocal: async (input) => {
        if (input.command === "git" && input.args.includes("rev-parse")) {
          return { exitCode: 0, stdout: `${targetSha}\n`, stderr: "" };
        }
        if (input.command === "git" && input.args.includes("ls-tree")) {
          return {
            exitCode: 0,
            stdout: "infra/ci-host\npackages/playbook\npackages/runlog\npackages/host-guards\n",
            stderr: "",
          };
        }
        if (
          input.command === "bash" &&
          input.args[0] === "-c" &&
          input.args[1]?.includes("base64")
        ) {
          if (failArchive) {
            return { exitCode: 1, stdout: "", stderr: "archive failed" };
          }
          const outFile = input.args[6]!;
          NodeFS.writeFileSync(outFile, "ZmFrZS10YXI=", "utf8");
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return execHost("ci-x86-1", input.args[1] ?? "");
      },
      runRemote: async (alias, script) => execHost(alias, script),
    };

    const prevMarscodeRoot = process.env.MARSCODE_ROOT;
    delete process.env.MARSCODE_ROOT;
    try {
      const progress: string[] = [];
      const first = await reconcileToolDrift({
        queueRoot,
        manifestPath,
        freshProbe: true,
        onProgress: (line) => progress.push(line),
        deps,
      });
      expect(first.ok).toBe(true);
      expect(unpackCalls).toBe(1);
      expect(remotePayloadSha).toBe(targetSha);

      progress.length = 0;
      hostState["ci-x86-2"]!.pnpm = "12.25.1";
      const second = await reconcileToolDrift({
        queueRoot,
        manifestPath,
        force: true,
        freshProbe: true,
        onProgress: (line) => progress.push(line),
        deps,
      });
      expect(second.ok).toBe(true);
      expect(unpackCalls).toBe(1);
      expect(progress.some((l) => l.includes("sync result=current"))).toBe(true);

      progress.length = 0;
      remotePayloadSha = "";
      failArchive = true;
      hostState["ci-x86-2"]!.pnpm = "12.25.1";
      const warnContinue = await reconcileToolDrift({
        queueRoot,
        manifestPath,
        force: true,
        freshProbe: true,
        onProgress: (line) => progress.push(line),
        deps,
      });
      expect(warnContinue.ok).toBe(true);
      expect(hostState["ci-x86-2"]!.pnpm).toBe("9.15.9");
      expect(progress.some((l) => l.includes("sync result=warning: archive failed"))).toBe(true);

      progress.length = 0;
      failArchive = false;
      hostState["ci-x86-2"]!.pnpm = "12.25.1";
      const skippedByNull = await reconcileToolDrift({
        queueRoot,
        manifestPath,
        marscodeRoot: null,
        force: true,
        freshProbe: true,
        onProgress: (line) => progress.push(line),
        deps,
      });
      expect(skippedByNull.ok).toBe(true);
      expect(unpackCalls).toBe(1);
      expect(progress.some((l) => l.includes("sync result="))).toBe(false);
    } finally {
      if (prevMarscodeRoot === undefined) {
        delete process.env.MARSCODE_ROOT;
      } else {
        process.env.MARSCODE_ROOT = prevMarscodeRoot;
      }
    }
  });

  it("converges lagging installed manifest tools across all hosts even when repo ranges are looser", async () => {
    const tmp = mkTempDir("sq-drift-manifest-pins-");
    const queueRoot = NodePath.join(tmp, "queue");
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    const repoDir = NodePath.join(tmp, "repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "ci-x86-1", ssh: null, role: "ci", data_root: "~/data" },
        { name: "ci-x86-2", ssh: "ci-x86-2", role: "ci", data_root: "~/data" },
        { name: "ci-arm-1", ssh: "ci-arm-1", role: "ci", data_root: "~/data" },
      ],
      toolchain: {
        git: { version: ">=2.0", probe: "git --version", install: null, base: true },
        pnpm: {
          version: ">=9.15.9 <10",
          probe: "pnpm --version",
          install: "echo install-pnpm-9.15.9",
        },
        fly: {
          version: ">=0.4.117",
          probe: "fly version",
          install: "echo install-fly-0.4.117",
        },
      },
    };
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
    // Repo declares a looser pnpm range (>=9.15 <10) and does not declare fly at all.
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=acme-fixture/loose-range\nship_ci_tool=pnpm@>=9.15 <10\n",
    );
    writeRegistration(queueRoot, "acme-fixture/loose-range", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme-fixture/loose-range.git",
    });

    const hostState: Record<string, Record<string, string>> = {
      "ci-x86-1": {
        __os: "linux",
        __arch: "x86_64",
        __home: tmp,
        git: "2.45.0",
        pnpm: "9.15.9",
        fly: "0.4.117",
      },
      "ci-x86-2": {
        __os: "linux",
        __arch: "x86_64",
        __home: tmp,
        git: "2.45.0",
        pnpm: "9.15.0",
        fly: "0.4.108",
      },
      "ci-arm-1": {
        __os: "linux",
        __arch: "aarch64",
        __home: tmp,
        git: "2.45.0",
        pnpm: "9.15.0",
        fly: "0.4.117",
      },
    };
    const execHost = async (host: string, script: string) => {
      if (script.includes('printf "__os\\t%s\\n"')) {
        return {
          exitCode: 0,
          stdout: `${Object.entries(hostState[host]!)
            .map(([k, v]) => `${k}\t${v}`)
            .join("\n")}\n`,
          stderr: "",
        };
      }
      if (script.includes("install-pnpm-9.15.9")) {
        hostState[host]!.pnpm = "9.15.9";
        return { exitCode: 0, stdout: "installed pnpm 9.15.9\n", stderr: "" };
      }
      if (script.includes("install-fly-0.4.117")) {
        hostState[host]!.fly = "0.4.117";
        return { exitCode: 0, stdout: "installed fly 0.4.117\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const deps: HostExecDeps = {
      homeDir: tmp,
      nowMs: () => 1_760_000_000_000,
      nowIso: () => "2026-11-27T12:00:00.000Z",
      runLocal: async (input) => execHost("ci-x86-1", input.args[1] ?? ""),
      runRemote: async (alias, script) => execHost(alias, script),
    };

    // Repo routing still sees all 3 hosts as satisfying pnpm@>=9.15 <10, while fleet-toolchain flags the 2 lagging hosts.
    const before = evaluateToolDrift({
      queueRoot,
      manifest,
      probesByHost: hostState,
      repos: collectRepoToolRequirements({ queueRoot }),
      at: "2026-11-27T12:00:00.000Z",
    });
    expect(before.repos[0]?.satisfyingHosts).toEqual(["ci-arm-1", "ci-x86-1", "ci-x86-2"]);
    expect(before.hosts.map((h) => h.host)).toEqual(["ci-arm-1", "ci-x86-2"]);
    expect(before.hosts.find((h) => h.host === "ci-x86-2")?.autoProvisionableTools).toEqual([
      "fly",
      "pnpm",
    ]);
    expect(before.hosts.find((h) => h.host === "ci-arm-1")?.autoProvisionableTools).toEqual([
      "pnpm",
    ]);

    const rec = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      maxHostsPerPass: 10,
      freshProbe: true,
      deps,
    });
    expect(rec.ok).toBe(true);
    expect(rec.after?.hasDrift).toBe(false);
    expect(hostState["ci-x86-2"]!.pnpm).toBe("9.15.9");
    expect(hostState["ci-x86-2"]!.fly).toBe("0.4.117");
    expect(hostState["ci-arm-1"]!.pnpm).toBe("9.15.9");
  });

  it("blocks repeated root prompts on permanent apt failures and preserves cooldown on transient failures", async () => {
    const tmp = mkTempDir("sq-root-reprompt-");
    const queueRoot = NodePath.join(tmp, "queue");
    const repoDir = NodePath.join(tmp, "repo-app");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    writeRegistration(queueRoot, "app", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme/app.git",
    });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=app\nship_ci_tool=pdftoppm\nship_ci_tool=vp\n",
    );

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "hub", ssh: null, role: "ci", priority: 1, data_root: "/data/Dev" },
        {
          name: "guest",
          ssh: "guest",
          role: "ci",
          priority: 2,
          data_root: "/srv/ci",
          sudo: true,
        },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        vp: { version: ">=1.0.0", probe: "vp --version", install: "install-vp" },
        pdftoppm: {
          version: "*",
          probe: "pdftoppm -v",
          install: null,
          root: { linux: "/usr/bin/apt-get install -y missing-thirdparty-pkg" },
          os: ["linux"],
        },
      },
    };
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));

    let nowMs = 1_760_000_000_000;
    let aptMode: "permanent" | "transient" | "ok" = "permanent";
    let guestVp = "1.0.0";
    let guestPdftoppm = "missing";
    let approvalCount = 0;

    const deps: HostExecDeps = {
      homeDir: tmp,
      nowMs: () => nowMs,
      nowIso: () => "2026-12-07T12:00:00.000Z",
      runLocal: async () => ({
        exitCode: 0,
        stdout:
          "__os\tlinux\n__arch\taarch64\n__home\t/home/ci\ngit\t2.53.0\nvp\t1.0.0\npdftoppm\t26.01.0\n",
        stderr: "",
      }),
      runRemote: async (_ssh, script) => {
        if (script.includes('printf "__os\\t%s\\n"')) {
          return {
            exitCode: 0,
            stdout: `__os\tlinux\n__arch\taarch64\n__home\t/home/ci\ngit\t2.53.0\nvp\t${guestVp}\npdftoppm\t${guestPdftoppm}\n`,
            stderr: "",
          };
        }
        if (script.includes("install-vp")) {
          guestVp = "1.0.0";
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        if (script.includes("missing-thirdparty-pkg")) {
          if (aptMode === "permanent") {
            return {
              exitCode: 100,
              stdout: "",
              stderr: "E: Unable to locate package missing-thirdparty-pkg\n",
            };
          }
          if (aptMode === "transient") {
            return {
              exitCode: 100,
              stdout: "",
              stderr: "E: Could not get lock /var/lib/dpkg/lock-frontend\n",
            };
          }
          guestPdftoppm = "26.01.0";
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const requestRootApproval = async () => {
      approvalCount += 1;
      nowMs += 180_000;
      return { approved: true, approvedBy: "owner" };
    };

    const progress: string[] = [];
    const first = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      minRetryBackoffMs: 300_000,
      maxBackoffMs: 3_600_000,
      freshProbe: true,
      deps,
      onProgress: (line) => progress.push(line),
      requestRootApproval,
    });
    expect(first.ok).toBe(false);
    expect(approvalCount).toBe(1);
    expect(progress.some((l) => l.includes("result=blocked_until_changed"))).toBe(true);

    const stateAfterPermanent = readToolDriftReconcileState(queueRoot).hosts.guest;
    expect(stateAfterPermanent?.blockedRootRequestId).toBeTruthy();
    expect(stateAfterPermanent?.lastRootRequestId).toBe(stateAfterPermanent?.blockedRootRequestId);
    expect(stateAfterPermanent?.lastRootRequestAtMs).toBe(nowMs);
    expect(stateAfterPermanent?.nextEligibleAtMs).toBe(nowMs + 300_000);

    nowMs += 7_200_000;
    const suppressed = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      minRetryBackoffMs: 300_000,
      maxBackoffMs: 3_600_000,
      freshProbe: false,
      deps,
      requestRootApproval,
    });
    expect(suppressed.ok).toBe(true);
    expect(approvalCount).toBe(1);
    expect(suppressed.skippedRootRequired).toEqual([{ host: "guest", tools: ["pdftoppm"] }]);

    guestVp = "missing";
    const userOnlyWhileBlocked = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      minRetryBackoffMs: 300_000,
      maxBackoffMs: 3_600_000,
      freshProbe: true,
      deps,
      requestRootApproval,
    });
    expect(userOnlyWhileBlocked.ok).toBe(true);
    expect(approvalCount).toBe(1);
    expect(userOnlyWhileBlocked.provisioned).toEqual([{ host: "guest", tools: ["vp"] }]);
    expect(readToolDriftReconcileState(queueRoot).hosts.guest?.blockedRootRequestId).toBe(
      stateAfterPermanent?.blockedRootRequestId,
    );

    aptMode = "transient";
    const forcedTransient = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      minRetryBackoffMs: 300_000,
      maxBackoffMs: 3_600_000,
      force: true,
      freshProbe: false,
      deps,
      requestRootApproval,
    });
    expect(forcedTransient.ok).toBe(false);
    expect(approvalCount).toBe(2);
    const stateAfterTransient = readToolDriftReconcileState(queueRoot).hosts.guest;
    expect(stateAfterTransient?.blockedRootRequestId).toBeUndefined();
    expect(stateAfterTransient?.lastRootRequestId).toBeTruthy();

    nowMs += 600_000;
    const cooledDownTransient = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      minRetryBackoffMs: 300_000,
      maxBackoffMs: 3_600_000,
      freshProbe: false,
      deps,
      requestRootApproval,
    });
    expect(cooledDownTransient.ok).toBe(true);
    expect(approvalCount).toBe(2);

    aptMode = "ok";
    nowMs += 3_600_000;
    const recovered = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      minRetryBackoffMs: 300_000,
      maxBackoffMs: 3_600_000,
      freshProbe: false,
      deps,
      requestRootApproval,
    });
    expect(recovered.ok).toBe(true);
    expect(approvalCount).toBe(3);
    expect(recovered.provisioned).toEqual([{ host: "guest", tools: ["pdftoppm"] }]);
    expect(
      readToolDriftReconcileState(queueRoot).hosts.guest?.blockedRootRequestId,
    ).toBeUndefined();
  });

  it("does not block the root grant when a co-drifted user-level installer fails", async () => {
    const tmp = mkTempDir("sq-mixed-user-fail-");
    const queueRoot = NodePath.join(tmp, "queue");
    const repoDir = NodePath.join(tmp, "repo-app");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    writeRegistration(queueRoot, "app", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme/app.git",
    });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=app\nship_ci_tool=pdftoppm\nship_ci_tool=vp\n",
    );

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "hub", ssh: null, role: "ci", priority: 1, data_root: "/data/Dev" },
        {
          name: "guest",
          ssh: "guest",
          role: "ci",
          priority: 2,
          data_root: "/srv/ci",
          sudo: true,
        },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        vp: { version: ">=1.0.0", probe: "vp --version", install: "install-vp" },
        pdftoppm: {
          version: "*",
          probe: "pdftoppm -v",
          install: null,
          root: { linux: "/usr/bin/apt-get install -y poppler-utils" },
          os: ["linux"],
        },
      },
    };
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));

    const nowMs = 1_760_000_000_000;
    let guestPdftoppm = "missing";
    const deps: HostExecDeps = {
      homeDir: tmp,
      nowMs: () => nowMs,
      nowIso: () => "2026-12-07T12:00:00.000Z",
      runLocal: async () => ({
        exitCode: 0,
        stdout:
          "__os\tlinux\n__arch\taarch64\n__home\t/home/ci\ngit\t2.53.0\nvp\t1.0.0\npdftoppm\t26.01.0\n",
        stderr: "",
      }),
      runRemote: async (_ssh, script) => {
        if (script.includes('printf "__os\\t%s\\n"')) {
          return {
            exitCode: 0,
            stdout: `__os\tlinux\n__arch\taarch64\n__home\t/home/ci\ngit\t2.53.0\nvp\tmissing\npdftoppm\t${guestPdftoppm}\n`,
            stderr: "",
          };
        }
        if (script.includes("install-vp")) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "Permission denied: Unable to locate package cache\n",
          };
        }
        if (script.includes("poppler-utils")) {
          guestPdftoppm = "26.01.0";
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const res = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      freshProbe: true,
      deps,
      requestRootApproval: async () => ({ approved: true, approvedBy: "owner" }),
    });
    expect(res.ok).toBe(false);
    expect(res.failed[0]?.error).toContain("tool=vp result=failed:");
    expect(
      readToolDriftReconcileState(queueRoot).hosts.guest?.blockedRootRequestId,
    ).toBeUndefined();
  });

  it("skips root-required tools silently when requestRootApproval is omitted while auto-provisioning user-level tools", async () => {
    const tmp = mkTempDir("sq-bg-no-root-modal-");
    const queueRoot = NodePath.join(tmp, "queue");
    const repoDir = NodePath.join(tmp, "repo-app");
    NodeFS.mkdirSync(NodePath.join(queueRoot, "hosts"), { recursive: true });
    NodeFS.mkdirSync(repoDir, { recursive: true });
    writeRegistration(queueRoot, "example-app", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme/example-app.git",
    });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=example-app\nship_ci_tool=vp\nship_ci_tool=webkit2gtk-4.1\n",
    );

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        {
          name: "worker-arm",
          ssh: "worker-arm",
          role: "ci",
          priority: 1,
          data_root: "/srv/ci",
          sudo: true,
        },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        vp: {
          version: ">=1.8.0",
          probe: "vp --version",
          install: "echo install-vp",
        },
        "webkit2gtk-4.1": {
          version: "*",
          probe: "pkg-config --modversion webkit2gtk-4.1",
          install: null,
          optional: true,
          os: ["linux"],
          root: { linux: "/usr/bin/apt-get install -y libwebkit2gtk-4.1-dev" },
        },
      },
    };
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    let workerVp = "missing";
    const remoteCommands: string[] = [];
    const deps: HostExecDeps = {
      runRemote: async (_ssh, script) => {
        remoteCommands.push(script);
        if (script.includes('printf "__os\\t%s\\n"')) {
          return {
            exitCode: 0,
            stdout: `__os\tlinux\n__arch\taarch64\n__home\t/home/ci\ngit\t2.53.0\nvp\t${workerVp}\nwebkit2gtk-4.1\tmissing\n`,
            stderr: "",
          };
        }
        if (script.includes("install-vp")) {
          workerVp = "1.8.0";
          return { exitCode: 0, stdout: "ok\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const res = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      freshProbe: true,
      deps,
    });
    expect(res.ok).toBe(true);
    expect(res.provisioned).toEqual([{ host: "worker-arm", tools: ["vp"] }]);
    expect(res.skippedRootRequired).toEqual([{ host: "worker-arm", tools: ["webkit2gtk-4.1"] }]);
    expect(remoteCommands.some((cmd) => cmd.includes("apt-get"))).toBe(false);
  });

  it("bypasses sweep interval and host cooldown once per host when ci-hosts.json changes", async () => {
    const tmp = mkTempDir("sq-manifest-bump-");
    const queueRoot = NodePath.join(tmp, "queue");
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    const repoDir = NodePath.join(tmp, "repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".ship-queue.conf"),
      "ship_repo=owner/app\nship_ci_tool=vp@>=1.8.0\nship_ci_arch=x86_64\n",
    );
    writeRegistration(queueRoot, "owner/app", { primary: repoDir, remoteUrl: "git@example:o/a" });

    const writeManifest = (vpVersion: string) => {
      NodeFS.writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            schema: 1,
            hosts: [
              { name: "ci-x86-1", ssh: null, role: "ci", data_root: "/srv/ci" },
              { name: "ci-x86-2", ssh: "ci-x86-2", role: "ci", data_root: "/srv/ci" },
              { name: "ci-x86-3", ssh: "ci-x86-3", role: "ci", data_root: "/srv/ci" },
            ],
            toolchain: {
              git: { version: ">=2.0", probe: "git --version", install: null, base: true },
              vp: {
                version: vpVersion,
                probe: "vp --version",
                install: '"$CI_HOST_PAYLOAD/infra/ci-host/ci-vp.sh"',
                base: false,
              },
            },
          },
          null,
          2,
        ),
      );
    };
    writeManifest(">=1.8.0");

    const stateByHost: Record<string, Record<string, string>> = {
      "ci-x86-1": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/home/ci",
        git: "2.45.0",
        vp: "1.8.0",
      },
      "ci-x86-2": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/home/ci",
        git: "2.45.0",
        vp: "1.8.0",
      },
      "ci-x86-3": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/home/ci",
        git: "2.45.0",
        vp: "1.8.0",
      },
    };
    let targetVpVersion = "1.11.1";
    let nowMs = 1_800_000_000_000;
    const fake = makeFakeHostEnv(stateByHost, {
      nowMs: () => nowMs,
      onInstall: (host) => {
        stateByHost[host]!.vp = targetVpVersion;
      },
    });

    // Baseline pass records manifest digest for >=1.8.0; immediately after, interval skips.
    const baseline = await reconcileDueToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      sweepIntervalMs: 300_000,
      cooldownAfterSuccessMs: 600_000,
      maxHostsPerPass: 2,
      deps: fake.deps,
    });
    expect(baseline.ok).toBe(true);
    expect(baseline.attempted).toEqual([]);

    nowMs += 5_000;
    const skippedSame = await reconcileDueToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      sweepIntervalMs: 300_000,
      cooldownAfterSuccessMs: 600_000,
      maxHostsPerPass: 2,
      deps: fake.deps,
    });
    expect(skippedSame.skipped).toBe(true);
    expect(skippedSame.skipReason).toBe("interval");

    // Bump ci-hosts.json: next 5s tick reconciles first 2 hosts despite interval/cooldown.
    writeManifest(">=1.11.1");
    nowMs += 5_000;
    const wave1 = await reconcileDueToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      sweepIntervalMs: 300_000,
      cooldownAfterSuccessMs: 600_000,
      maxHostsPerPass: 2,
      deps: fake.deps,
    });
    expect(wave1.skipped).toBeUndefined();
    expect(wave1.attempted).toEqual(["ci-x86-1", "ci-x86-2"]);

    // Next 5s tick finishes the 3rd host because wave1 hit maxHostsPerPass.
    nowMs += 5_000;
    const wave2 = await reconcileDueToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      sweepIntervalMs: 300_000,
      cooldownAfterSuccessMs: 600_000,
      maxHostsPerPass: 2,
      deps: fake.deps,
    });
    expect(wave2.skipped).toBeUndefined();
    expect(wave2.attempted).toEqual(["ci-x86-3"]);

    // Subsequent tick returns to normal interval skipping.
    nowMs += 5_000;
    const wave3 = await reconcileDueToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      sweepIntervalMs: 300_000,
      cooldownAfterSuccessMs: 600_000,
      maxHostsPerPass: 2,
      deps: fake.deps,
    });
    expect(wave3.skipped).toBe(true);
    expect(wave3.skipReason).toBe("interval");

    // Targeted --repo reconcile does NOT stamp global or per-host lastManifestDigest.
    targetVpVersion = "1.12.0";
    writeManifest(">=1.12.0");
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".ship-queue.conf"),
      "ship_repo=owner/app\nship_ci_tool=vp@>=1.12.0\nship_ci_arch=x86_64\n",
    );
    nowMs += 5_000;
    const beforeTargeted = readToolDriftReconcileState(queueRoot);
    const targeted = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      targetRepo: "owner/app",
      maxHostsPerPass: 3,
      deps: fake.deps,
    });
    expect(targeted.attempted).toEqual(["ci-x86-1", "ci-x86-2", "ci-x86-3"]);
    const afterTargeted = readToolDriftReconcileState(queueRoot);
    expect(afterTargeted.lastManifestDigest).toBe(beforeTargeted.lastManifestDigest);
    expect(afterTargeted.hosts["ci-x86-1"]?.lastManifestDigest).toBe(
      beforeTargeted.hosts["ci-x86-1"]?.lastManifestDigest,
    );

    // An in-flight host does NOT cause 5-second spinning on reconcileDueToolDrift.
    targetVpVersion = "1.13.0";
    writeManifest(">=1.13.0");
    nowMs += 5_000;
    expect(tryClaimInFlightHost(queueRoot, "ci-x86-1")).toBe(true);
    try {
      const inFlightPass = await reconcileDueToolDrift({
        queueRoot,
        manifestPath,
        marscodeRoot: null,
        sweepIntervalMs: 300_000,
        cooldownAfterSuccessMs: 600_000,
        maxHostsPerPass: 3,
        deps: fake.deps,
      });
      expect(inFlightPass.skippedInFlight).toEqual(["ci-x86-1"]);
      expect(inFlightPass.attempted).toEqual(["ci-x86-2", "ci-x86-3"]);
      const commandsAfterFirst = fake.commands.length;
      nowMs += 5_000;
      const noSpin = await reconcileDueToolDrift({
        queueRoot,
        manifestPath,
        marscodeRoot: null,
        sweepIntervalMs: 300_000,
        cooldownAfterSuccessMs: 600_000,
        maxHostsPerPass: 3,
        deps: fake.deps,
      });
      expect(noSpin.skipped).toBe(true);
      expect(noSpin.skipReason).toBe("interval");
      expect(fake.commands.length).toBe(commandsAfterFirst);
    } finally {
      releaseInFlightHost(queueRoot, "ci-x86-1");
    }
  });

  it("excludes arm64 hosts from drift and provisioning for x86_64-only tools while reconciling missing x86_64 peers", async () => {
    const tmp = mkTempDir("sq-arch-drift-");
    const queueRoot = NodePath.join(tmp, "queue");
    const repoDir = NodePath.join(tmp, "repo-android");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    writeRegistration(queueRoot, "android-repo", {
      primary: repoDir,
      remoteUrl: "https://example.invalid/acme/android-repo.git",
    });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=android-repo\nship_ci_tool=android-sdk\n",
    );

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [
        { name: "ci-x86-1", ssh: null, role: "ci", priority: 1, data_root: "/data/Dev" },
        { name: "ci-x86-2", ssh: "ci-x86-2", role: "ci", priority: 2, data_root: "/srv/ci" },
        { name: "ci-arm-1", ssh: "ci-arm-1", role: "ci", priority: 1, data_root: "/srv/ci" },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        "android-sdk": {
          version: ">=35.0.0",
          os: ["linux"],
          arch: ["x86_64"],
          probe: "echo 35.0.0",
          install: "install-android-sdk 35.0.0",
        },
      },
    };
    const manifestPath = NodePath.join(tmp, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");

    const hostState: Record<string, Record<string, string>> = {
      "ci-x86-1": { __os: "linux", __arch: "x86_64", git: "2.45.0", "android-sdk": "35.0.0" },
      "ci-x86-2": { __os: "linux", __arch: "x86_64", git: "2.45.0", "android-sdk": "missing" },
      "ci-arm-1": { __os: "linux", __arch: "aarch64", git: "2.45.0", "android-sdk": "missing" },
    };

    const report = evaluateToolDrift({
      queueRoot,
      manifest,
      probesByHost: hostState,
      repos: collectRepoToolRequirements({ queueRoot }),
      at: "2027-01-01T12:00:00.000Z",
    });
    expect(report.repos[0]?.eligibleHosts).toEqual(["ci-x86-1", "ci-x86-2"]);
    expect(report.repos[0]?.satisfyingHosts).toEqual(["ci-x86-1"]);
    expect(report.repos[0]?.driftedSameArchHosts).toEqual(["ci-x86-2"]);
    expect(report.hosts.map((h) => h.host)).toEqual(["ci-x86-2"]);
    expect(report.hosts[0]?.autoProvisionableTools).toEqual(["android-sdk"]);

    // Synthetic fleet-toolchain drift also skips arm64 for x86_64-only android-sdk,
    // including day-0 rollout when ALL x86_64 hosts lack android-sdk while arm64 is healthy.
    const synthReport = evaluateToolDrift({
      queueRoot,
      manifest,
      probesByHost: hostState,
      repos: [],
      at: "2027-01-01T12:00:00.000Z",
    });
    expect(synthReport.hosts.map((h) => h.host)).toEqual(["ci-x86-2"]);

    const dayZeroReport = evaluateToolDrift({
      queueRoot,
      manifest,
      probesByHost: {
        "ci-x86-1": { __os: "linux", __arch: "x86_64", git: "2.45.0", "android-sdk": "missing" },
        "ci-x86-2": { __os: "linux", __arch: "x86_64", git: "2.45.0", "android-sdk": "missing" },
        "ci-arm-1": { __os: "linux", __arch: "aarch64", git: "2.45.0", "android-sdk": "missing" },
      },
      repos: [],
      at: "2027-01-01T12:00:00.000Z",
    });
    expect(dayZeroReport.hasDrift).toBe(true);
    expect(dayZeroReport.hosts.map((h) => h.host)).toEqual(["ci-x86-1", "ci-x86-2"]);
    expect(dayZeroReport.repos[0]?.strandedOnSingleHost).toBe(false);

    // Provisioning arm64 never attempts to install android-sdk.
    const armCmds: string[] = [];
    const armProv = await provisionCiHost({
      queueRoot,
      hostName: "ci-arm-1",
      manifestPath,
      deps: {
        homeDir: tmp,
        runRemote: async (_alias, script) => {
          armCmds.push(script);
          if (script.includes("exceptions.json")) {
            return { exitCode: 0, stdout: "MARSCODE_EXCEPTIONS_SYNC=unchanged\n", stderr: "" };
          }
          return {
            exitCode: 0,
            stdout:
              "__os\tlinux\n__arch\taarch64\n__prefix_drift\tok\ngit\t2.45.0\nandroid-sdk\tmissing\n",
            stderr: "",
          };
        },
      },
    });
    expect(armProv.ok, armProv.message).toBe(true);
    expect(armProv.installedTools).toEqual([]);
    expect(armCmds.some((c) => c.includes("install-android-sdk"))).toBe(false);
  });
});

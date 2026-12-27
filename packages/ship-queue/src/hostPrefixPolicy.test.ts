// oxlint-disable effecttsgo/node-builtin-import -- Real-filesystem behavioral tests for StrictModes host prefix policy, umask 022 enforcement, drift detection, and reconciliation.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { validateCiHostsManifest, type CiHostsManifest } from "./ciHosts.ts";
import { applyToolCatalog, trackedToolCatalog } from "./ciHostsCatalog.ts";
import { reconcileMarscodeToolsOnHost } from "./ciHostSync.ts";
import { runShipQueueCli } from "./cli.ts";
import {
  buildHostProbeScript,
  evaluateHostCheckEntry,
  parseProbeOutput,
  probeCiHost,
  writeProbeFile,
  type HostExecDeps,
} from "./hostProbe.ts";
import {
  buildHostPrefixProbeScript,
  buildHostPrefixRepairScript,
  formatPrefixDriftRow,
  HOST_UMASK,
  parsePrefixDrift,
  validatePrefixPolicy,
} from "./hostPrefixPolicy.ts";
import { provisionCiHost } from "./hostProvision.ts";
import { createPassClaim } from "./passRecord.ts";
import { processStartTicks } from "./processIdentity.ts";
import { evaluateToolDrift, formatToolDriftReport } from "./toolDrift.ts";
import { reconcileToolDrift } from "./toolDriftReconcile.ts";
import { readToolDriftReconcileState } from "./toolDriftReconcileState.ts";
import { buildHostRootGrantPlan, formatRootDriftApprovalReason } from "./toolDriftRootApproval.ts";
import { buildToolchainShellSetup } from "./toolchainEnv.ts";

const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function runBash(script: string, homeDir: string): NodeChildProcess.SpawnSyncReturns<string> {
  return NodeChildProcess.spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, HOME: homeDir },
  });
}

function modeOf(p: string): number {
  return NodeFS.lstatSync(p).mode & 0o777;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("prefix_policy schema and tracked catalog", () => {
  it("validates closed prefix_policy schema and rejects unsafe or duplicate entries", () => {
    expect(validatePrefixPolicy(undefined).errors).toEqual([]);
    expect(
      validatePrefixPolicy({ strict_dirs_if_present: [".local/share/tool", ".config/tool"] }),
    ).toEqual({
      policy: { strict_dirs_if_present: [".local/share/tool", ".config/tool"] },
      errors: [],
    });
    expect(validatePrefixPolicy({ unknown: true }).errors[0]).toContain("unknown field");
    expect(validatePrefixPolicy({ strict_dirs_if_present: ["/etc/foo"] }).errors[0]).toContain(
      "safe relative",
    );
    expect(
      validatePrefixPolicy({ strict_dirs_if_present: [".local/../escape"] }).errors[0],
    ).toContain("'.' or '..'");
    expect(
      validatePrefixPolicy({ strict_dirs_if_present: [".config/a", ".config/a"] }).errors[0],
    ).toContain("duplicated");
  });

  it("merges tracked catalog prefix_policy and warns when host-local manifest overrides it without toolchain", () => {
    const merged = applyToolCatalog({
      schema: 1,
      hosts: [{ name: "ci-a", ssh: null, role: "ci", data_root: "/srv/ci" }],
    });
    expect(merged.catalogApplied).toBe(true);
    const validated = validateCiHostsManifest(merged.raw);
    expect(validated.ok).toBe(true);
    expect(validated.manifest?.prefix_policy?.strict_dirs_if_present).toEqual([
      ".config/cerno",
      ".local/share/cerno",
      ".local/share/cerno/models",
    ]);

    const warned = applyToolCatalog({
      schema: 1,
      hosts: [{ name: "ci-a", ssh: null, role: "ci", data_root: "/srv/ci" }],
      prefix_policy: { strict_dirs_if_present: [".local/custom"] },
    });
    expect(warned.catalogApplied).toBe(false);
    expect(warned.warnings[0]).toContain("prefix_policy without a toolchain");
    expect(validateCiHostsManifest(trackedToolCatalog()).errors).toContain(
      "hosts is not a non-empty list",
    );
  });
});

describe("TOCTOU-safe host prefix probe and repair scripts", () => {
  it("detects and tightens group/world-writable dirs while preserving 0700/0750 and never following symlinks", () => {
    const root = mkTempDir("sq-prefix-");
    const home = NodePath.join(root, "home");
    const outside = NodePath.join(root, "outside");
    NodeFS.mkdirSync(home, { mode: 0o750 });
    NodeFS.chmodSync(home, 0o750);
    NodeFS.mkdirSync(outside, { mode: 0o775 });
    NodeFS.chmodSync(outside, 0o775);

    const localDir = NodePath.join(home, ".local");
    const shareDir = NodePath.join(localDir, "share");
    const modelsDir = NodePath.join(shareDir, "cerno", "models");
    const privateConfig = NodePath.join(home, ".config");
    NodeFS.mkdirSync(modelsDir, { recursive: true });
    NodeFS.chmodSync(localDir, 0o775);
    NodeFS.chmodSync(shareDir, 0o775);
    NodeFS.chmodSync(NodePath.join(shareDir, "cerno"), 0o775);
    NodeFS.chmodSync(modelsDir, 0o775);
    NodeFS.mkdirSync(privateConfig, { mode: 0o700 });
    NodeFS.chmodSync(privateConfig, 0o700);
    const symTarget = NodePath.join(home, ".local", "lib");
    NodeFS.symlinkSync(outside, symTarget);

    const policy = { strict_dirs_if_present: [".local/share/cerno", ".local/share/cerno/models"] };
    const probeRes = runBash(buildHostPrefixProbeScript(policy), home);
    expect(probeRes.status).toBe(0);
    const parsedProbe = parseProbeOutput(probeRes.stdout);
    expect(parsedProbe.__prefix_drift).toBe(
      "mode:.local:0775,mode:.local/share:0775,mode:.local/share/cerno:0775,mode:.local/share/cerno/models:0775,symlink:.local/lib",
    );

    const repairRes = runBash(buildHostPrefixRepairScript(policy), home);
    expect(repairRes.status).toBe(0);
    expect(repairRes.stdout).toContain("repaired=");
    expect(repairRes.stdout).toContain("unresolved=symlink:.local/lib");

    expect(modeOf(home)).toBe(0o750);
    expect(modeOf(privateConfig)).toBe(0o700);
    expect(modeOf(localDir)).toBe(0o755);
    expect(modeOf(shareDir)).toBe(0o755);
    expect(modeOf(NodePath.join(shareDir, "cerno"))).toBe(0o755);
    expect(modeOf(modelsDir)).toBe(0o755);
    // Symlink target MUST remain untouched!
    expect(modeOf(outside)).toBe(0o775);

    const afterProbe = runBash(buildHostPrefixProbeScript(policy), home);
    expect(parseProbeOutput(afterProbe.stdout).__prefix_drift).toBe("symlink:.local/lib");

    // Replacing symlink with a real dir yields clean "ok".
    NodeFS.unlinkSync(symTarget);
    NodeFS.mkdirSync(symTarget, { mode: 0o755 });
    expect(
      parseProbeOutput(runBash(buildHostPrefixProbeScript(policy), home).stdout).__prefix_drift,
    ).toBe("ok");
  });

  it("captures ambient umask 0002 before buildToolchainShellSetup enforces umask 022", () => {
    const setup = buildToolchainShellSetup();
    expect(setup.startsWith(`umask ${HOST_UMASK};`)).toBe(true);
    expect(setup).not.toContain("'");

    const manifest: CiHostsManifest = {
      schema: 1,
      hosts: [{ name: "ci-a", ssh: null, role: "ci", data_root: "/srv/ci" }],
      toolchain: {
        git: { version: ">=2.0", probe: "git --version", install: null, base: true },
      },
    };
    const home = mkTempDir("sq-umask-home-");
    const script = `umask 0002\n${buildHostProbeScript(manifest)}\nprintf "__after_umask\\t%s\\n" "$(umask)"`;
    const res = runBash(script, home);
    expect(res.status).toBe(0);
    const parsed = parseProbeOutput(res.stdout);
    expect(parsed.__umask).toBe("0002");
    expect(parsed.__after_umask).toBe("0022");
    expect(parsed.__prefix_drift).toBe("ok");
  });
});

describe("hosts check, drift, provision, and reconcile integration", () => {
  const manifest: CiHostsManifest = {
    schema: 1,
    hosts: [
      { name: "ci-a", ssh: null, role: "ci", data_root: "/srv/ci" },
      { name: "ci-b", ssh: "ci-b", role: "ci", data_root: "/srv/ci" },
    ],
    toolchain: {
      git: { version: ">=2.0", probe: "git --version", install: null, base: true },
    },
    prefix_policy: {
      strict_dirs_if_present: [".local/share/cerno", ".local/share/cerno/models"],
    },
  };

  it("invalidates cached probes lacking __prefix_drift and surfaces prefix drift rows in hosts check", async () => {
    const queueRoot = mkTempDir("sq-probe-cache-");
    const manifestPath = NodePath.join(queueRoot, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));
    writeProbeFile(NodePath.join(queueRoot, "hosts", "ci-b.probe"), {
      __os: "linux",
      __arch: "x86_64",
      git: "2.45.0",
    });

    let remoteCalls = 0;
    const deps: HostExecDeps = {
      runRemote: async () => {
        remoteCalls += 1;
        return {
          exitCode: 0,
          stdout:
            "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tmode:.local:0775,owner:.config:1001,symlink:.local/lib\ngit\t2.45.0\n",
          stderr: "",
        };
      },
    };
    const refreshed = await probeCiHost({
      queueRoot,
      manifest,
      manifestPath,
      host: manifest.hosts[1]!,
      fresh: false,
      deps,
    });
    expect(remoteCalls).toBe(1);
    expect(refreshed?.__prefix_drift).toBe(
      "mode:.local:0775,owner:.config:1001,symlink:.local/lib",
    );

    const check = evaluateHostCheckEntry({
      host: manifest.hosts[1]!,
      manifest,
      probe: refreshed,
      off: null,
      probedAt: "2026-12-27T00:00:00.000Z",
    });
    expect(check.hasDrift).toBe(true);
    expect(check.entry.drift).toEqual([
      formatPrefixDriftRow(parsePrefixDrift("mode:.local:0775")[0]!, "ci-b"),
      formatPrefixDriftRow(parsePrefixDrift("owner:.config:1001")[0]!, "ci-b"),
      formatPrefixDriftRow(parsePrefixDrift("symlink:.local/lib")[0]!, "ci-b"),
    ]);
  });

  it("auto-heals mode:* prefix drift even when all tool versions are ok and does not spin on symlink:* drift", async () => {
    const queueRoot = mkTempDir("sq-prefix-reconcile-");
    const manifestPath = NodePath.join(queueRoot, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));

    const hostState: Record<string, Record<string, string>> = {
      "ci-a": { __os: "linux", __arch: "x86_64", git: "2.45.0", __prefix_drift: "ok" },
      "ci-b": {
        __os: "linux",
        __arch: "x86_64",
        git: "2.45.0",
        __prefix_drift: "mode:.local:0775,mode:.local/share:0775",
      },
    };
    const repairCalls: string[] = [];
    const handle = async (hostName: string, script: string) => {
      const state = hostState[hostName]!;
      if (script.includes('printf "__os\\t%s\\n"')) {
        return {
          exitCode: 0,
          stdout: `${Object.entries(state)
            .map(([k, v]) => `${k}\t${v}`)
            .join("\n")}\n`,
          stderr: "",
        };
      }
      if (script.includes("prefix-perms: repaired=")) {
        repairCalls.push(hostName);
        state.__prefix_drift = "ok";
        return { exitCode: 0, stdout: "prefix-perms: repaired=.local:0775->0755\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const deps: HostExecDeps = {
      runLocal: async (req) => handle("ci-a", req.args[1] ?? ""),
      runRemote: async (ssh, script) => handle(ssh, script),
    };

    const before = evaluateToolDrift({
      queueRoot,
      manifest,
      probesByHost: hostState,
      repos: [{ repo: "demo", requiredTools: ["git"], requiredArch: ["x86_64"] }],
    });
    expect(before.hasDrift).toBe(true);
    expect(before.hosts[0]?.autoRepairablePrefix).toBe(true);
    expect(formatToolDriftReport(before)).toContain(
      "prefix=mode:.local:0775,mode:.local/share:0775",
    );

    const rec = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      targetRepo: "demo",
      freshProbe: true,
      deps,
    });
    expect(rec.ok).toBe(true);
    expect(repairCalls).toEqual(["ci-b"]);
    expect(rec.provisioned).toEqual([{ host: "ci-b", tools: ["prefix-perms"] }]);
    expect(rec.after?.hasDrift).toBe(false);

    // Non-auto-repairable symlink drift reports hasDrift: true without spinning provisionCiHost.
    hostState["ci-b"]!.__prefix_drift = "symlink:.local/share";
    repairCalls.length = 0;
    const symRec = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      targetRepo: "demo",
      freshProbe: true,
      force: true,
      deps,
    });
    expect(symRec.before?.hasDrift).toBe(true);
    expect(symRec.before?.hosts[0]?.autoRepairablePrefix).toBe(false);
    expect(symRec.attempted).toEqual([]);
    expect(repairCalls).toEqual([]);
  });

  it("fails provisionCiHost loudly when prefix drift remains and runs prefix repair in reconcileMarscodeToolsOnHost", async () => {
    const queueRoot = mkTempDir("sq-prefix-fail-");
    const manifestPath = NodePath.join(queueRoot, "ci-hosts.json");
    NodeFS.writeFileSync(manifestPath, JSON.stringify(manifest));

    const calls: string[] = [];
    const deps: HostExecDeps = {
      runRemote: async (_ssh, script) => {
        if (script.includes('printf "__os\\t%s\\n"')) {
          return {
            exitCode: 0,
            stdout: "__os\tlinux\n__arch\tx86_64\ngit\t2.45.0\n__prefix_drift\tsymlink:.local\n",
            stderr: "",
          };
        }
        if (script.includes("prefix-perms: repaired=")) {
          calls.push("prefix-repair");
          return { exitCode: 0, stdout: "prefix-perms: unresolved=symlink:.local\n", stderr: "" };
        }
        calls.push("other");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const prov = await provisionCiHost({
      queueRoot,
      hostName: "ci-b",
      manifestPath,
      allowRoot: false,
      deps,
    });
    expect(prov.ok).toBe(false);
    expect(prov.message).toContain("unresolved prefix drift (symlink:.local)");

    calls.length = 0;
    const rec = await reconcileMarscodeToolsOnHost({
      host: manifest.hosts[1]!,
      manifest,
      deps,
    });
    expect(rec.ok).toBe(true);
    expect(calls[0]).toBe("prefix-repair");
  });

  it("repairs 0775 $HOME, nested strict_dirs_if_present, detects notdir, and handles missing python3", () => {
    const root = mkTempDir("sq-prefix-edges-");
    const home = NodePath.join(root, "home");
    NodeFS.mkdirSync(NodePath.join(home, ".custom", "nested", "dir"), { recursive: true });
    NodeFS.chmodSync(home, 0o775);
    NodeFS.chmodSync(NodePath.join(home, ".custom"), 0o775);
    NodeFS.chmodSync(NodePath.join(home, ".custom", "nested"), 0o775);
    NodeFS.chmodSync(NodePath.join(home, ".custom", "nested", "dir"), 0o775);
    NodeFS.mkdirSync(NodePath.join(home, ".local"), { mode: 0o755 });
    NodeFS.writeFileSync(NodePath.join(home, ".local", "lib"), "not-a-dir");

    const policy = { strict_dirs_if_present: [".custom/nested/dir"] };
    const probeOut = parseProbeOutput(runBash(buildHostPrefixProbeScript(policy), home).stdout);
    expect(probeOut.__prefix_drift).toBe(
      "mode:.:0775,mode:.custom:0775,mode:.custom/nested:0775,mode:.custom/nested/dir:0775,notdir:.local/lib",
    );

    const repairRes = runBash(buildHostPrefixRepairScript(policy), home);
    expect(repairRes.status).toBe(0);
    expect(modeOf(home)).toBe(0o755);
    expect(modeOf(NodePath.join(home, ".custom", "nested", "dir"))).toBe(0o755);
    expect(repairRes.stdout).toContain("unresolved=notdir:.local/lib");

    // Missing python3: probe degrades to unknown with exit 0; repair fails loudly with exit 1.
    const emptyBin = NodePath.join(root, "empty-bin");
    NodeFS.mkdirSync(emptyBin, { mode: 0o755 });
    const noPyProbe = NodeChildProcess.spawnSync(
      "/bin/bash",
      ["-c", buildHostPrefixProbeScript(policy)],
      {
        encoding: "utf8",
        env: { HOME: home, PATH: emptyBin },
      },
    );
    expect(noPyProbe.status).toBe(0);
    expect(parseProbeOutput(noPyProbe.stdout).__prefix_drift).toBe("unknown");
    const noPyRepair = NodeChildProcess.spawnSync(
      "/bin/bash",
      ["-c", buildHostPrefixRepairScript(policy)],
      {
        encoding: "utf8",
        env: { HOME: home, PATH: emptyBin },
      },
    );
    expect(noPyRepair.status).toBe(1);
    expect(noPyRepair.stderr).toContain("python3 missing");
  });

  it("handles mixed drift, no-op repair, owner drift, fchmod backoff, root-grant filtering, and >200-char __prefix_drift in createPassClaim", async () => {
    const queueRoot = mkTempDir("sq-prefix-mixed-");
    const manifestPath = NodePath.join(queueRoot, "ci-hosts.json");
    const mixedManifest: CiHostsManifest = {
      ...manifest,
      toolchain: {
        git: { version: ">=2.0", probe: "git --version", install: null, base: true },
        vp: {
          version: ">=0.1",
          probe: "vp --version",
          install: "echo install-vp",
          base: false,
        },
        nginx: {
          version: ">=1.28",
          probe: "nginx -v",
          install: null,
          base: false,
          root: { linux: "/usr/bin/apt-get install -y nginx" },
        },
      },
    };
    NodeFS.writeFileSync(manifestPath, JSON.stringify(mixedManifest));

    // >200-char __prefix_drift (full drifted host) must never break createPassClaim.
    const hugeDrift = Array.from({ length: 12 }, (_, i) => `mode:.local/share/dir-${i}:0775`).join(
      ",",
    );
    expect(hugeDrift.length).toBeGreaterThan(200);
    const claim = createPassClaim({
      tools: {
        __os: "linux",
        __arch: "x86_64",
        __umask: "0002",
        __prefix_drift: hugeDrift,
        git: "2.45.0",
      },
      repo: "demo",
      stage: "ci",
      tree: "a".repeat(40),
      command: "echo ok",
      context: "b".repeat(40),
      nowEpochSec: 1_700_000_000,
    });
    expect("__prefix_drift" in claim.tools).toBe(false);
    expect("__umask" in claim.tools).toBe(false);
    expect(claim.tools.git).toBe("2.45.0");

    // Root-grant context must exclude synthetic host-prefix-policy repo label.
    const driftWithRoot = evaluateToolDrift({
      queueRoot,
      manifest: mixedManifest,
      probesByHost: {
        "ci-a": {
          __os: "linux",
          __arch: "x86_64",
          git: "2.45.0",
          vp: "0.1.18",
          nginx: "1.28.0",
          __prefix_drift: "ok",
        },
        "ci-b": {
          __os: "linux",
          __arch: "x86_64",
          git: "2.45.0",
          vp: "0.1.18",
          nginx: "missing",
          __prefix_drift: "owner:.config:1001",
        },
      },
      repos: [{ repo: "demo", requiredTools: ["git", "nginx"], requiredArch: ["x86_64"] }],
    });
    expect(driftWithRoot.hosts[0]?.autoRepairablePrefix).toBe(false);
    expect(driftWithRoot.hosts[0]?.prefixDrift?.[0]?.requiresRoot).toBe(true);
    const grantPlan = buildHostRootGrantPlan({
      manifest: mixedManifest,
      host: mixedManifest.hosts[1]!,
      probe: {
        __os: "linux",
        __arch: "x86_64",
        git: "2.45.0",
        vp: "0.1.18",
        nginx: "missing",
        __prefix_drift: "owner:.config:1001",
      },
      rootTools: ["nginx"],
    });
    const reason = formatRootDriftApprovalReason(
      driftWithRoot.hosts[0]!.host,
      grantPlan!.tools,
      driftWithRoot.hosts[0]!.affectedRepos,
    );
    expect(reason).not.toContain("host-prefix-policy");
    expect(reason).toContain("demo");

    // Mixed drift (mode + symlink + missing vp): reconcile repairs mode and vp, refreshes afterReport, does NOT backoff.
    const hostState: Record<string, Record<string, string>> = {
      "ci-a": {
        __os: "linux",
        __arch: "x86_64",
        git: "2.45.0",
        vp: "0.1.18",
        nginx: "1.28.0",
        __prefix_drift: "ok",
      },
      "ci-b": {
        __os: "linux",
        __arch: "x86_64",
        git: "2.45.0",
        vp: "missing",
        nginx: "1.28.0",
        __prefix_drift: "mode:.local:0775,symlink:.local/lib",
      },
    };
    const mixedDeps: HostExecDeps = {
      runLocal: async () => ({
        exitCode: 0,
        stdout: `${Object.entries(hostState["ci-a"]!)
          .map(([k, v]) => `${k}\t${v}`)
          .join("\n")}\n`,
        stderr: "",
      }),
      runRemote: async (_ssh, script) => {
        if (script.includes('printf "__os\\t%s\\n"')) {
          return {
            exitCode: 0,
            stdout: `${Object.entries(hostState["ci-b"]!)
              .map(([k, v]) => `${k}\t${v}`)
              .join("\n")}\n`,
            stderr: "",
          };
        }
        if (script.includes("prefix-perms: repaired=")) {
          hostState["ci-b"]!.__prefix_drift = "symlink:.local/lib";
          return {
            exitCode: 0,
            stdout:
              "prefix-perms: repaired=.local:0775->0755\nprefix-perms: unresolved=symlink:.local/lib\n",
            stderr: "",
          };
        }
        if (script.includes("install-vp")) {
          hostState["ci-b"]!.vp = "0.1.18";
          return { exitCode: 0, stdout: "installed vp\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const mixedRec = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      freshProbe: true,
      deps: mixedDeps,
    });
    expect(mixedRec.ok).toBe(true);
    expect(mixedRec.provisioned).toEqual([{ host: "ci-b", tools: ["vp", "prefix-perms"] }]);
    expect(mixedRec.after?.hosts[0]?.prefixDrift?.map((i) => i.raw)).toEqual([
      "symlink:.local/lib",
    ]);
    expect(readToolDriftReconcileState(queueRoot).hosts["ci-b"]?.consecutiveFailures).toBe(0);

    // No-op repair (prints "prefix-perms: ok") must not report prefixRepaired: true or force a redundant probe.
    hostState["ci-b"]!.__prefix_drift = "ok";
    let remoteProbes = 0;
    const noopDeps: HostExecDeps = {
      homeDir: queueRoot,
      runRemote: async (_ssh, script) => {
        if (script.includes('printf "__os\\t%s\\n"')) {
          remoteProbes += 1;
          return {
            exitCode: 0,
            stdout: `${Object.entries(hostState["ci-b"]!)
              .map(([k, v]) => `${k}\t${v}`)
              .join("\n")}\n`,
            stderr: "",
          };
        }
        if (script.includes("prefix-perms: repaired=")) {
          return { exitCode: 0, stdout: "prefix-perms: ok\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "MARSCODE_EXCEPTIONS_SYNC=removed\n", stderr: "" };
      },
    };
    const noopProv = await provisionCiHost({
      queueRoot,
      hostName: "ci-b",
      manifestPath,
      allowRoot: false,
      deps: noopDeps,
    });
    expect(noopProv.ok, noopProv.message).toBe(true);
    expect(noopProv.prefixRepaired).toBeUndefined();
    expect(remoteProbes).toBe(1);

    // Failed fchmod in repair mode fails provisionCiHost and persists backoff in reconcileToolDrift.
    hostState["ci-b"]!.__prefix_drift = "mode:.local:0775";
    const failDeps: HostExecDeps = {
      runRemote: async (_ssh, script) => {
        if (script.includes('printf "__os\\t%s\\n"')) {
          return {
            exitCode: 0,
            stdout: `${Object.entries(hostState["ci-b"]!)
              .map(([k, v]) => `${k}\t${v}`)
              .join("\n")}\n`,
            stderr: "",
          };
        }
        return {
          exitCode: 1,
          stdout: "",
          stderr: "prefix-perms: failed to chmod ~/.local: Operation not permitted\n",
        };
      },
    };
    const failRec = await reconcileToolDrift({
      queueRoot,
      manifestPath,
      marscodeRoot: null,
      freshProbe: true,
      force: true,
      deps: failDeps,
    });
    expect(failRec.ok).toBe(false);
    expect(readToolDriftReconcileState(queueRoot).hosts["ci-b"]?.consecutiveFailures).toBe(1);
  });

  it("tightens .local/share/ship-queue/{live,versions} and prints usage on hosts drift --help", async () => {
    const tmp = mkTempDir("sq-prefix-sub-");
    const home = NodePath.join(tmp, "home");
    const liveDir = NodePath.join(home, ".local", "share", "ship-queue", "live");
    const versionsDir = NodePath.join(home, ".local", "share", "ship-queue", "versions");
    NodeFS.mkdirSync(liveDir, { recursive: true });
    NodeFS.mkdirSync(versionsDir, { recursive: true });
    NodeFS.chmodSync(home, 0o750);
    for (const rel of [".local", ".local/share", ".local/share/ship-queue"]) {
      NodeFS.chmodSync(NodePath.join(home, rel), 0o755);
    }
    NodeFS.chmodSync(liveDir, 0o775);
    NodeFS.chmodSync(versionsDir, 0o775);

    const probe = runBash(buildHostPrefixProbeScript({}), home);
    expect(probe.status).toBe(0);
    expect(probe.stdout).toContain("mode:.local/share/ship-queue/live:0775");
    expect(probe.stdout).toContain("mode:.local/share/ship-queue/versions:0775");

    const repair = runBash(buildHostPrefixRepairScript({}), home);
    expect(repair.status).toBe(0);
    expect(modeOf(liveDir)).toBe(0o755);
    expect(modeOf(versionsDir)).toBe(0o755);

    let out = "";
    let err = "";
    const code = await runShipQueueCli(["hosts", "drift", "--help"], {
      io: {
        stdout: (t) => {
          out += t;
        },
        stderr: (t) => {
          err += t;
        },
        env: {},
        cwd: tmp,
      },
    });
    expect(code, err).toBe(0);
    expect(out).toContain("ship-queue hosts <");

    // Option values like `--reason -h` must not be mistaken for a standalone help flag.
    let offOut = "";
    let offErr = "";
    const offCode = await runShipQueueCli(["hosts", "off", "nonexistent-host", "--reason", "-h"], {
      io: {
        stdout: (t) => {
          offOut += t;
        },
        stderr: (t) => {
          offErr += t;
        },
        env: {},
        cwd: tmp,
      },
    });
    expect(offOut).not.toContain("ship-queue hosts <");
    expect(offCode !== 0 || offErr.length > 0).toBe(true);
    // Live kernel startTicks must be populated on both Linux (/proc) and macOS (libproc).
    const ticks = processStartTicks(process.pid);
    expect(ticks).toMatch(/^\d+$/);
  });
});

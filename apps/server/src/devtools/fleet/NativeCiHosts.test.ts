// oxlint-disable effecttsgo/node-builtin-import -- Server NativeCiHosts direct @t3tools/ship-queue integration tests (zero shell-out).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { registerShipQueueDepsScheduler } from "../DevtoolsShipQueueRoutes.ts";
import {
  hostProbeFilePath,
  setCiHostAvailability,
  writeProbeFile,
} from "@t3tools/ship-queue/hostProbe";
import type { ProcessRunner } from "@t3tools/ship-queue/types";

import { NativeCiHosts, readCiHostsManifest } from "./NativeCiHosts.ts";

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

function spawnProcess(input: Parameters<ProcessRunner>[0]): ReturnType<ProcessRunner> {
  return new Promise((resolve) => {
    const child = NodeChildProcess.spawn(input.command, [...input.args], {
      cwd: input.cwd,
      env: input.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    if (input.stdin !== undefined) {
      child.stdin.write(input.stdin);
    }
    child.stdin.end();
    child.on("close", (code) => resolve({ exitCode: code ?? 1, stdout, stderr }));
    child.on("error", (err) => resolve({ exitCode: 1, stdout, stderr: err.message }));
  });
}

describe("NativeCiHosts direct @t3tools/ship-queue integration (zero shell-out)", () => {
  it("runs check, setCi off/on, and provision natively via @t3tools/ship-queue without calling any ship-queue binary", async () => {
    const dir = mkTempDir("t3-native-cihosts-");
    const queueRoot = NodePath.join(dir, "sq");
    const stateFile = NodePath.join(dir, "hosts-check.json");
    const manifestPath = NodePath.join(dir, "ci-hosts.json");
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: "local", ssh: null, role: "ci", data_root: "~/data" }],
        toolchain: {
          git: { version: ">=2.0", probe: "echo git version 2.45.0", install: null, base: true },
          vp: {
            version: ">=0.1",
            probe: "echo vp v0.1.18",
            install: "echo installed-vp",
            base: false,
          },
        },
      }),
    );

    // Confirm canonical reader parses the manifest.
    expect(readCiHostsManifest(manifestPath).map((h) => h.name)).toEqual(["local"]);

    const spawnedCommands: string[] = [];
    const trackedRunner: ProcessRunner = async (input) => {
      spawnedCommands.push(input.command);
      return spawnProcess(input);
    };

    const ciHosts = new NativeCiHosts({
      stateFile,
      queueRoot,
      manifestPath,
      hostExecDeps: {
        homeDir: dir,
        nowMs: () => 1_700_000_000_000,
        runLocal: trackedRunner,
      },
    });

    const checkRes = await ciHosts.check("local");
    expect(checkRes.ok).toBe(true);
    // Zero shell-outs to any `ship-queue` binary!
    expect(spawnedCommands.some((c) => c.includes("ship-queue"))).toBe(false);

    const offRes = await ciHosts.setCi("local", false);
    expect(offRes.ok).toBe(true);
    const panelOff = ciHosts.getPanel();
    expect(panelOff.report?.hosts[0]?.ci_off).toBe(true);

    const onRes = await ciHosts.setCi("local", true);
    expect(onRes.ok).toBe(true);
    const panelOn = ciHosts.getPanel();
    expect(panelOn.report?.hosts[0]?.ci_off).toBe(false);

    const provRes = await ciHosts.provision("local");
    expect(provRes.ok).toBe(true);
    expect(spawnedCommands.some((c) => c.includes("ship-queue"))).toBe(false);
  });

  it("auto-resolves ~/Dev/marscode for stale-payload sync during manual provision when MARSCODE_ROOT is unset", async () => {
    const dir = mkTempDir("t3-native-cihosts-payload-");
    const queueRoot = NodePath.join(dir, "sq");
    const stateFile = NodePath.join(dir, "hosts-check.json");
    const manifestPath = NodePath.join(dir, "ci-hosts.json");
    const marscodeDir = NodePath.join(dir, "Dev", "marscode");
    NodeFS.mkdirSync(NodePath.join(marscodeDir, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(marscodeDir, "infra", "ci-host"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(marscodeDir, "infra", "ci-host", "ci-hosts.json"), "{}\n");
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

    const prevEnv = process.env.MARSCODE_ROOT;
    delete process.env.MARSCODE_ROOT;
    const targetSha = "a".repeat(40);
    let sawRevParse = false;
    let sawPayloadShaRead = false;
    const progress: string[] = [];
    try {
      const ciHosts = new NativeCiHosts({
        stateFile,
        queueRoot,
        manifestPath,
        hostExecDeps: {
          homeDir: dir,
          nowMs: () => 1_700_000_000_000,
          runLocal: async (input) => {
            if (input.command === "git" && input.args.includes("rev-parse")) {
              sawRevParse = true;
              return { exitCode: 0, stdout: `${targetSha}\n`, stderr: "" };
            }
            const script = input.args[1] ?? "";
            if (script.includes(".marscode-payload-sha")) {
              sawPayloadShaRead = true;
              return { exitCode: 0, stdout: `${targetSha}\n`, stderr: "" };
            }
            if (script.includes('printf "__os\\t%s\\n"')) {
              return {
                exitCode: 0,
                stdout: "__os\tdarwin\n__arch\tarm64\n__home\t/Users/dev\ngit\t2.45.0\n",
                stderr: "",
              };
            }
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      });

      const res = await ciHosts.provision("local", (line) => progress.push(line));
      expect(res.ok).toBe(true);
      expect(sawRevParse).toBe(true);
      expect(sawPayloadShaRead).toBe(true);
      expect(progress.some((line) => line.includes("sync result=current"))).toBe(true);
    } finally {
      if (prevEnv !== undefined) process.env.MARSCODE_ROOT = prevEnv;
    }
  });

  it("keeps strict sync-failure semantics when MARSCODE_ROOT is explicitly set", async () => {
    const dir = mkTempDir("t3-native-cihosts-explicit-root-");
    const queueRoot = NodePath.join(dir, "sq");
    const stateFile = NodePath.join(dir, "hosts-check.json");
    const manifestPath = NodePath.join(dir, "ci-hosts.json");
    const badRoot = NodePath.join(dir, "broken-marscode");
    NodeFS.mkdirSync(badRoot, { recursive: true });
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

    const prevEnv = process.env.MARSCODE_ROOT;
    process.env.MARSCODE_ROOT = badRoot;
    try {
      const ciHosts = new NativeCiHosts({
        stateFile,
        queueRoot,
        manifestPath,
        hostExecDeps: {
          homeDir: dir,
          nowMs: () => 1_700_000_000_000,
          runLocal: async (input) => {
            if (input.command === "git") {
              return { exitCode: 128, stdout: "", stderr: "not a git repository" };
            }
            return {
              exitCode: 0,
              stdout: "__os\tlinux\n__arch\tx86_64\n__home\t/home/dev\ngit\t2.45.0\n",
              stderr: "",
            };
          },
        },
      });
      const res = await ciHosts.provision("local");
      expect(res.ok).toBe(false);
      expect(res.message).toContain("sync result=failed");
    } finally {
      if (prevEnv !== undefined) process.env.MARSCODE_ROOT = prevEnv;
      else delete process.env.MARSCODE_ROOT;
    }
  });

  it("lists manifest hosts with their live CI state before any hosts check, so CI switches show", async () => {
    const dir = mkTempDir("t3-native-cihosts-seed-");
    const queueRoot = NodePath.join(dir, "sq");
    const manifestPath = NodePath.join(dir, "ci-hosts.json");
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "host-a", ssh: null },
          { name: "host-b", ssh: "host-b" },
        ],
      }),
    );
    const ciHosts = new NativeCiHosts({
      stateFile: NodePath.join(dir, "hosts-check.json"),
      queueRoot,
      manifestPath,
    });

    const before = ciHosts.getPanel().report?.hosts ?? [];
    expect(before.map((h) => [h.name, h.ci_off])).toEqual([
      ["host-a", false],
      ["host-b", false],
    ]);
    expect(before.every((h) => h.reached === undefined)).toBe(true);

    expect((await ciHosts.setCi("host-b", false)).ok).toBe(true);
    const off = ciHosts.getPanel().report?.hosts.find((h) => h.name === "host-b");
    expect(off).toMatchObject({ ci_off: true, ci_off_by: "t3code" });

    expect((await ciHosts.setCi("host-b", true)).ok).toBe(true);
    expect(ciHosts.getPanel().report?.hosts.find((h) => h.name === "host-b")?.ci_off).toBe(false);
  });

  it("caches the manifest host panel until the manifest or a host's .off marker changes", () => {
    const dir = mkTempDir("t3-native-cihosts-cache-");
    const queueRoot = NodePath.join(dir, "sq");
    const manifestPath = NodePath.join(dir, "ci-hosts.json");
    const writeManifest = (names: ReadonlyArray<string>) =>
      NodeFS.writeFileSync(
        manifestPath,
        JSON.stringify({ schema: 1, hosts: names.map((name) => ({ name, ssh: null })) }),
      );
    writeManifest(["host-a", "host-b"]);
    const ciHosts = new NativeCiHosts({
      stateFile: NodePath.join(dir, "hosts-check.json"),
      queueRoot,
      manifestPath,
    });

    const first = ciHosts.getPanel().report;
    // Unchanged sources: the same report object, so no manifest or per-host .off read happened.
    expect(ciHosts.getPanel().report).toBe(first);
    expect(ciHosts.getPanel().report).toBe(first);

    // Another process turns host-b off through ship-queue; the hosts directory changes.
    const off = setCiHostAvailability({
      queueRoot,
      hostName: "host-b",
      enabled: false,
      reason: "maintenance",
      actor: "other-agent",
      manifestPath,
    });
    expect(off.ok).toBe(true);
    const afterOff = ciHosts.getPanel().report;
    expect(afterOff).not.toBe(first);
    expect(afterOff?.hosts.find((h) => h.name === "host-b")).toMatchObject({
      ci_off: true,
      ci_off_by: "other-agent",
      ci_off_reason: "maintenance",
    });
    expect(ciHosts.getPanel().report).toBe(afterOff);

    writeManifest(["host-a", "host-b", "host-c"]);
    const afterManifest = ciHosts.getPanel().report;
    expect(afterManifest?.hosts.map((h) => h.name)).toEqual(["host-a", "host-b", "host-c"]);

    expect(setCiHostAvailability({ queueRoot, hostName: "host-b", enabled: true }).ok).toBe(true);
    expect(ciHosts.getPanel().report?.hosts.find((h) => h.name === "host-b")?.ci_off).toBe(false);
  });

  it("overlays live .off markers onto already-probed hosts from an aged hosts-check.json and never reverts CLI toggles on sibling setCi", async () => {
    const dir = mkTempDir("t3-native-cihosts-aged-");
    const queueRoot = NodePath.join(dir, "sq");
    const stateFile = NodePath.join(dir, "hosts-check.json");
    const manifestPath = NodePath.join(dir, "ci-hosts.json");
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "host-a", ssh: null, role: "ci", data_root: "~/data" },
          { name: "host-b", ssh: "host-b-new", role: "ci", data_root: "~/data" },
        ],
        toolchain: {
          git: { version: ">=2.0", probe: "git --version", install: null, base: true },
        },
      }),
    );
    // Persisted report from 12 days ago with both hosts probed and ci_off=false, plus a deleted host.
    NodeFS.writeFileSync(
      stateFile,
      JSON.stringify({
        schema: 1,
        at: "2026-12-04T06:05:47.165Z",
        manifest: manifestPath,
        hosts: [
          {
            name: "host-a",
            ssh: null,
            reached: true,
            probed_at: "2026-12-04T06:05:47.165Z",
            platform: "linux",
            arch: "x86_64",
            tools: [],
            drift: [],
            notes: [],
            ci_off: false,
            ci_off_at: null,
            ci_off_by: null,
            ci_off_reason: null,
          },
          {
            name: "host-b",
            ssh: "host-b-old",
            reached: false,
            probed_at: "2026-12-04T06:05:47.165Z",
            platform: null,
            arch: null,
            tools: [],
            drift: [],
            notes: [],
            ci_off: false,
            ci_off_at: null,
            ci_off_by: null,
            ci_off_reason: null,
          },
          {
            name: "host-removed",
            ssh: "host-removed",
            reached: true,
            probed_at: "2026-12-04T06:05:47.165Z",
            ci_off: false,
          },
        ],
        settings: [],
      }),
    );

    const ciHosts = new NativeCiHosts({ stateFile, queueRoot, manifestPath });

    // Removed manifest host is dropped immediately and manifest ssh update applies.
    const initial = ciHosts.getPanel().report?.hosts ?? [];
    expect(initial.map((h) => h.name)).toEqual(["host-a", "host-b"]);
    expect(initial.find((h) => h.name === "host-b")?.ssh).toBe("host-b-new");

    // External CLI turns host-a off while hosts-check.json stays untouched from Dec 4.
    expect(
      setCiHostAvailability({
        queueRoot,
        hostName: "host-a",
        enabled: false,
        reason: "cli maintenance",
        actor: "cli-user",
        manifestPath,
      }).ok,
    ).toBe(true);
    const afterCliOff = ciHosts.getPanel().report?.hosts ?? [];
    expect(afterCliOff.find((h) => h.name === "host-a")).toMatchObject({
      ci_off: true,
      ci_off_by: "cli-user",
      ci_off_reason: "cli maintenance",
    });

    // External CLI writes a fresher .probe for host-b (previously reached=false in Dec 4 report).
    const probePath = hostProbeFilePath(queueRoot, "host-b");
    writeProbeFile(probePath, {
      __os: "linux",
      __arch: "x86_64",
      __home: "/srv/ci",
      git: "2.45.0",
    });
    const afterProbe = ciHosts.getPanel().report?.hosts.find((h) => h.name === "host-b");
    expect(afterProbe).toMatchObject({
      reached: true,
      platform: "linux",
      arch: "x86_64",
      ci_off: false,
    });

    // UI turns host-a off -> CLI turns host-a back on -> UI toggles sibling host-b.
    // Toggling host-b must NEVER revert host-a back to ci_off=true.
    expect(
      setCiHostAvailability({ queueRoot, hostName: "host-a", enabled: true, manifestPath }).ok,
    ).toBe(true);
    expect((await ciHosts.setCi("host-a", false)).ok).toBe(true);
    expect(
      setCiHostAvailability({ queueRoot, hostName: "host-a", enabled: true, manifestPath }).ok,
    ).toBe(true);
    expect((await ciHosts.setCi("host-b", false)).ok).toBe(true);

    const finalHosts = ciHosts.getPanel().report?.hosts ?? [];
    expect(finalHosts.find((h) => h.name === "host-a")?.ci_off).toBe(false);
    expect(finalHosts.find((h) => h.name === "host-b")?.ci_off).toBe(true);
  });

  it("lets a newer hosts-check.json reached=false beat an older leftover .probe in getToolDriftReport", () => {
    const dir = mkTempDir("t3-native-drift-stale-probe-");
    const queueRoot = NodePath.join(dir, "sq");
    const stateFile = NodePath.join(dir, "hosts-check.json");
    const manifestPath = NodePath.join(dir, "ci-hosts.json");
    const repoDir = NodePath.join(dir, "sample-repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=acme-fixture/app\nship_ci_tool=vp@>=0.1\nship_ci_arch=x86_64\n",
    );
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "ci-1", ssh: null, role: "ci", data_root: "~/data" },
          { name: "ci-2", ssh: "ci-2", role: "ci", data_root: "~/data" },
        ],
        toolchain: {
          git: { version: ">=2.0", probe: "git --version", install: null, base: true },
          vp: { version: ">=0.1", probe: "vp --version", install: "ci-vp.sh", base: false },
        },
      }),
    );

    const probe1 = hostProbeFilePath(queueRoot, "ci-1");
    const probe2 = hostProbeFilePath(queueRoot, "ci-2");
    writeProbeFile(probe1, { __os: "linux", __arch: "x86_64", git: "2.45.0", vp: "0.1.18" });
    writeProbeFile(probe2, { __os: "linux", __arch: "x86_64", git: "2.45.0", vp: "0.1.18" });
    // 2026-12-01T00:00:00Z in epoch seconds (older than the 2026-12-10 hosts-check.json below).
    const oldEpochSec = 1_796_083_200;
    NodeFS.utimesSync(probe1, oldEpochSec, oldEpochSec);
    NodeFS.utimesSync(probe2, oldEpochSec, oldEpochSec);

    // Newer hosts-check.json marks ci-2 unreachable (reached: false), while ci-2.probe still exists from Dec 1.
    NodeFS.writeFileSync(
      stateFile,
      JSON.stringify({
        schema: 1,
        at: "2026-12-10T00:00:00.000Z",
        manifest: manifestPath,
        hosts: [
          {
            name: "ci-1",
            ssh: null,
            reached: true,
            probed_at: "2026-12-10T00:00:00.000Z",
            platform: "linux",
            arch: "x86_64",
            tools: [
              { name: "git", version: "2.45.0", state: "ok" },
              { name: "vp", version: "0.1.18", state: "ok" },
            ],
            drift: [],
            ci_off: false,
          },
          {
            name: "ci-2",
            ssh: "ci-2",
            reached: false,
            probed_at: "2026-12-10T00:00:00.000Z",
            platform: null,
            arch: null,
            tools: [],
            drift: [],
            ci_off: false,
          },
        ],
        settings: [],
      }),
    );

    const ciHosts = new NativeCiHosts({
      stateFile,
      queueRoot,
      manifestPath,
      repoDirs: [{ repo: "acme-fixture/app", primary: repoDir }],
    });
    const drift = ciHosts.getToolDriftReport("2026-12-10T00:05:00.000Z");
    expect(drift).not.toBeNull();
    // Only ci-1 is eligible now because ci-2's newer reached=false overrides its Dec 1 .probe file.
    expect(drift?.hosts.map((h) => h.host)).toEqual([]);
    expect(drift?.repos[0]?.eligibleHosts).toEqual(["ci-1"]);
  });

  it.skipIf(process.getuid?.() === 0)(
    "returns a panel when the queue root cannot be traversed",
    () => {
      const dir = mkTempDir("t3-native-cihosts-eacces-");
      const queueRoot = NodePath.join(dir, "sq");
      NodeFS.mkdirSync(NodePath.join(queueRoot, "hosts"), { recursive: true });
      const manifestPath = NodePath.join(dir, "ci-hosts.json");
      NodeFS.writeFileSync(
        manifestPath,
        JSON.stringify({ schema: 1, hosts: [{ name: "host-a", ssh: null }] }),
      );
      const ciHosts = new NativeCiHosts({
        stateFile: NodePath.join(dir, "hosts-check.json"),
        queueRoot,
        manifestPath,
      });
      NodeFS.chmodSync(queueRoot, 0o000);
      try {
        expect(() => ciHosts.getPanel()).not.toThrow();
      } finally {
        NodeFS.chmodSync(queueRoot, 0o755);
      }
    },
  );

  it("detects and reconciles non-root tool drift natively via NativeCiHosts without bypassing root approval", async () => {
    const dir = mkTempDir("t3-native-drift-");
    const queueRoot = NodePath.join(dir, "sq");
    const stateFile = NodePath.join(dir, "hosts-check.json");
    const manifestPath = NodePath.join(dir, "ci-hosts.json");
    const repoDir = NodePath.join(dir, "sample-repo");
    NodeFS.mkdirSync(repoDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(repoDir, ".tree-guard.conf"),
      "ship_repo=acme-fixture/server-app\nship_ci_tool=vp@>=0.1\nship_ci_arch=x86_64\n",
    );
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "ci-x86-1", ssh: null, role: "ci", data_root: "~/data" },
          { name: "ci-x86-2", ssh: "ci-x86-2", role: "ci", data_root: "~/data" },
        ],
        toolchain: {
          git: { version: ">=2.0", probe: "git --version", install: null, base: true },
          vp: { version: ">=0.1", probe: "vp --version", install: "ci-vp.sh", base: false },
        },
      }),
    );

    const state: Record<string, Record<string, string>> = {
      "ci-x86-1": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        vp: "0.1.18",
      },
      "ci-x86-2": {
        __os: "linux",
        __arch: "x86_64",
        __home: "/srv/ci",
        git: "2.45.0",
        vp: "missing",
      },
    };
    const exec = async (host: string, script: string) => {
      if (script.includes('printf "__os\\t%s\\n"')) {
        return {
          exitCode: 0,
          stdout: `${Object.entries(state[host]!)
            .map(([k, v]) => `${k}\t${v}`)
            .join("\n")}\n`,
          stderr: "",
        };
      }
      if (script.includes("ci-vp.sh")) {
        state[host]!.vp = "0.1.18";
        return { exitCode: 0, stdout: "installed vp\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const ciHosts = new NativeCiHosts({
      stateFile,
      queueRoot,
      manifestPath,
      repoDirs: [{ repo: "acme-fixture/server-app", primary: repoDir }],
      hostExecDeps: {
        homeDir: dir,
        nowMs: () => 1_760_000_000_000,
        nowIso: () => "2026-11-27T12:00:00.000Z",
        runLocal: async (input) => exec("ci-x86-1", input.args[1] ?? ""),
        runRemote: async (alias, script) => exec(alias, script),
      },
    });

    await ciHosts.check();
    // Verify HostCheckEntry records normalized arch so fallback to hosts-check.json preserves arch info.
    const checkedHosts = ciHosts.getPanel().report?.hosts ?? [];
    expect(checkedHosts.map((h) => h.arch)).toEqual(["x86_64", "x86_64"]);

    const before = ciHosts.getToolDriftReport("2026-11-27T12:00:00.000Z");
    expect(before?.hasSingleHostStranding).toBe(true);
    expect(before?.hosts.map((h) => h.host)).toEqual(["ci-x86-2"]);

    // Even if .probe files are removed, fallback to hosts-check.json still detects x86_64 stranding!
    NodeFS.rmSync(NodePath.join(queueRoot, "hosts", "ci-x86-1.probe"), { force: true });
    NodeFS.rmSync(NodePath.join(queueRoot, "hosts", "ci-x86-2.probe"), { force: true });
    const fallbackDrift = ciHosts.getToolDriftReport("2026-11-27T12:00:00.000Z");
    expect(fallbackDrift?.hasSingleHostStranding).toBe(true);
    expect(fallbackDrift?.hosts[0]?.arch).toBe("x86_64");

    let changedCount = 0;
    const rec = await ciHosts.reconcileToolDrift({ onChanged: () => (changedCount += 1) });
    expect(rec.ok).toBe(true);
    expect(rec.provisioned).toEqual([{ host: "ci-x86-2", tools: ["vp"] }]);
    expect(changedCount).toBe(1);

    const after = ciHosts.getToolDriftReport("2026-11-27T12:05:00.000Z");
    expect(after?.hasDrift).toBe(false);
    expect(after?.hasSingleHostStranding).toBe(false);
  });

  it("reads the live git-committed catalog from marscodeRoot across check, getPanel, and getToolDriftReport and invalidates caches when origin/main advances", async () => {
    const dir = mkTempDir("t3-native-live-catalog-");
    const queueRoot = NodePath.join(dir, "sq");
    const stateFile = NodePath.join(dir, "hosts-check.json");
    const manifestPath = NodePath.join(dir, "ci-hosts.json");
    const marscodeRoot = NodePath.join(dir, "marscode");
    const catalogPath = NodePath.join(marscodeRoot, "infra", "ci-host", "ci-hosts.json");
    NodeFS.mkdirSync(NodePath.dirname(catalogPath), { recursive: true });

    const git = (args: ReadonlyArray<string>) => {
      const res = NodeChildProcess.spawnSync("git", [...args], {
        cwd: marscodeRoot,
        encoding: "utf8",
      });
      if (res.status !== 0) throw new Error(`git failed: ${res.stderr}`);
      return res.stdout.trim();
    };
    const writeCatalog = (uvVer: string) => {
      NodeFS.writeFileSync(
        catalogPath,
        JSON.stringify({
          schema: 1,
          toolchain: {
            uv: {
              version: `>=${uvVer}`,
              base: true,
              probe: "uv --version",
              install: `install-uv ${uvVer}`,
            },
          },
        }),
        "utf8",
      );
    };
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "ci@example.test"]);
    git(["config", "user.name", "CI"]);
    writeCatalog("0.90.0");
    git(["add", "."]);
    git(["commit", "-q", "-m", "uv 0.90.0"]);
    git(["update-ref", "refs/remotes/origin/main", git(["rev-parse", "HEAD"])]);
    // Uncommitted working-tree edit must be ignored by NativeCiHosts.
    writeCatalog("0.0.1");

    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: "local", ssh: null, role: "ci", data_root: "~/data" }],
      }),
      "utf8",
    );

    const ciHosts = new NativeCiHosts({
      stateFile,
      queueRoot,
      manifestPath,
      marscodeRoot,
      hostExecDeps: {
        homeDir: dir,
        nowMs: () => 1_798_000_000_000,
        nowIso: () => "2026-12-27T12:00:00.000Z",
        runLocal: async () => ({
          exitCode: 0,
          stdout: "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tok\nuv\t0.90.0\n",
          stderr: "",
        }),
      },
    });

    const check1 = await ciHosts.check("local");
    expect(check1.ok).toBe(true);
    const drift1 = ciHosts.getToolDriftReport("2026-12-27T12:00:00.000Z");
    expect(drift1?.hasDrift).toBe(false);
    expect(drift1?.catalogStale).toBeUndefined();
    const panel1 = ciHosts.getPanel().report;
    expect(panel1?.catalog_stale).toBeUndefined();
    const panelTools1 = (panel1?.hosts[0]?.tools ?? []) as Array<{
      readonly name: string;
      readonly range: string;
    }>;
    expect(panelTools1.find((t) => t.name === "uv")?.range).toBe(">=0.90.0");

    // Advance origin/main to 0.91.0 -> NativeCiHosts panel + drift caches invalidate immediately
    // and mark measurements catalog-stale until a fresh probe runs under the new catalog.
    writeCatalog("0.91.0");
    git(["add", "."]);
    git(["commit", "-q", "-m", "uv 0.91.0"]);
    git(["update-ref", "refs/remotes/origin/main", git(["rev-parse", "HEAD"])]);

    const drift2 = ciHosts.getToolDriftReport("2026-12-27T12:00:05.000Z");
    expect(drift2?.hasDrift).toBe(true);
    expect(drift2?.catalogStale).toBe(true);
    expect(drift2?.hosts[0]?.missing[0]?.spec).toBe("uv@>=0.91.0");
    const panel2 = ciHosts.getPanel().report;
    expect(panel2?.catalog_stale).toBe(true);
    expect(panel2?.hosts[0]?.catalog_stale).toBe(true);
    expect(panel2?.catalog_fingerprint).toBe(panel1?.catalog_fingerprint);
    const panelTools2 = (panel2?.hosts[0]?.tools ?? []) as Array<{
      readonly name: string;
      readonly range: string;
      readonly state: string;
    }>;
    expect(panelTools2.find((t) => t.name === "uv")?.range).toBe(">=0.91.0");
    expect(panelTools2.find((t) => t.name === "uv")?.state).toBe("missing");

    // Host goes unreachable later -> advancing origin/main must NEVER resurrect it from pre-outage .probe!
    const probePath = hostProbeFilePath(queueRoot, "local");
    const preOutageSec = Math.floor(Date.parse("2026-12-27T12:00:00.000Z") / 1000);
    NodeFS.utimesSync(probePath, preOutageSec, preOutageSec);
    NodeFS.writeFileSync(
      stateFile,
      JSON.stringify({
        schema: 1,
        at: "2026-12-27T12:05:00.000Z",
        manifest: manifestPath,
        hosts: [{ name: "local", ssh: null, reached: false, probed_at: null, tools: [] }],
      }),
      "utf8",
    );
    writeCatalog("0.92.0");
    git(["add", "."]);
    git(["commit", "-q", "-m", "uv 0.92.0"]);
    git(["update-ref", "refs/remotes/origin/main", git(["rev-parse", "HEAD"])]);

    expect(ciHosts.getPanel().report?.hosts[0]?.reached).toBe(false);
  });

  it("preserves per-host catalog fingerprints on partial checks and report-fallback drift probes", async () => {
    const dir = mkTempDir("t3-partial-fp-");
    const queueRoot = NodePath.join(dir, "sq");
    const stateFile = NodePath.join(dir, "hosts-check.json");
    const manifestPath = NodePath.join(dir, "ci-hosts.json");
    const marscodeRoot = NodePath.join(dir, "marscode");
    NodeFS.mkdirSync(NodePath.join(marscodeRoot, "infra", "ci-host"), { recursive: true });
    const git = (args: ReadonlyArray<string>) => {
      const res = NodeChildProcess.spawnSync("git", ["-C", marscodeRoot, ...args], {
        encoding: "utf8",
      });
      if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
      return res.stdout.trim();
    };
    const writeCatalog = (uvVer: string) => {
      NodeFS.writeFileSync(
        NodePath.join(marscodeRoot, "infra", "ci-host", "ci-hosts.json"),
        JSON.stringify({
          schema: 1,
          hosts: [],
          toolchain: {
            uv: { version: `>=${uvVer}`, base: true, probe: "uv --version", install: "ci-uv.sh" },
          },
        }),
        "utf8",
      );
    };
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "ci@example.test"]);
    git(["config", "user.name", "CI"]);
    writeCatalog("0.90.0");
    git(["add", "."]);
    git(["commit", "-q", "-m", "v1"]);
    const sha1 = git(["rev-parse", "HEAD"]);
    git(["update-ref", "refs/remotes/origin/main", sha1]);

    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "host-a", ssh: null, role: "ci", data_root: "~/data" },
          { name: "host-b", ssh: "host-b-ssh", role: "ci", data_root: "~/data" },
        ],
      }),
      "utf8",
    );

    const ciHosts = new NativeCiHosts({
      stateFile,
      queueRoot,
      manifestPath,
      marscodeRoot,
      hostExecDeps: {
        homeDir: dir,
        nowMs: () => 1_798_000_000_000,
        nowIso: () => "2026-12-27T12:00:00.000Z",
        runLocal: async () => ({
          exitCode: 0,
          stdout: "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tok\nuv\t0.91.0\n",
          stderr: "",
        }),
        runRemote: async () => ({
          exitCode: 0,
          stdout: "__os\tlinux\n__arch\tx86_64\n__prefix_drift\tok\nuv\t0.91.0\n",
          stderr: "",
        }),
      },
    });

    // Full check under sha1.
    expect((await ciHosts.check()).ok).toBe(true);
    const oldFp = `git:${sha1}`;
    expect(ciHosts.getPanel().report?.catalog_fingerprint).toBe(oldFp);

    // Advance catalog to sha2 and check ONLY host-a.
    writeCatalog("0.91.0");
    git(["add", "."]);
    git(["commit", "-q", "-m", "v2"]);
    const sha2 = git(["rev-parse", "HEAD"]);
    git(["update-ref", "refs/remotes/origin/main", sha2]);
    const newFp = `git:${sha2}`;

    expect((await ciHosts.check("host-a")).ok).toBe(true);
    // Remove host-b.probe so panel falls back to merged hosts-check.json: host-b must remain stale!
    NodeFS.rmSync(hostProbeFilePath(queueRoot, "host-b"), { force: true });

    const partialPanel = ciHosts.getPanel().report;
    expect(partialPanel?.catalog_stale).toBe(true);
    expect(partialPanel?.catalog_fingerprint).toBe(oldFp);
    const rowA = partialPanel?.hosts.find((h) => h.name === "host-a");
    const rowB = partialPanel?.hosts.find((h) => h.name === "host-b");
    expect(rowA?.catalog_stale).toBeUndefined();
    expect(rowA?.catalog_fingerprint).toBe(newFp);
    expect(rowB?.catalog_stale).toBe(true);
    expect(rowB?.catalog_fingerprint).toBe(oldFp);

    // Checking host-b completes the fleet update; removing BOTH .probe files to exercise
    // report-fallback probesFromHostsReport must NOT falsely flag catalogStale.
    expect((await ciHosts.check("host-b")).ok).toBe(true);
    NodeFS.rmSync(hostProbeFilePath(queueRoot, "host-a"), { force: true });
    NodeFS.rmSync(hostProbeFilePath(queueRoot, "host-b"), { force: true });

    const finalPanel = ciHosts.getPanel().report;
    expect(finalPanel?.catalog_stale).toBeUndefined();
    expect(finalPanel?.catalog_fingerprint).toBe(newFp);
    const fallbackDrift = ciHosts.getToolDriftReport("2026-12-27T12:01:00.000Z");
    expect(fallbackDrift?.hasDrift).toBe(false);
    expect(fallbackDrift?.catalogStale).toBeUndefined();
  });

  effectIt.effect(
    "registers ship-queue-deps-auto-update and ship-queue-tool-drift-reconcile with Scheduler",
    () =>
      Effect.gen(function* () {
        const queueRoot = mkTempDir("t3-sched-");
        const registered: string[] = [];
        yield* Effect.scoped(
          registerShipQueueDepsScheduler(queueRoot).pipe(
            Effect.provideService(
              Scheduler.Scheduler,
              Scheduler.Scheduler.of({
                register: (name) =>
                  Effect.sync(() => {
                    registered.push(name);
                  }),
              }),
            ),
          ),
        );
        expect(registered).toEqual([
          "ship-queue-deps-auto-update",
          "ship-queue-tool-drift-reconcile",
        ]);
      }),
  );
});

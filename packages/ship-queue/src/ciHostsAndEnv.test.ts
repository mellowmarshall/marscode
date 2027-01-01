// oxlint-disable effecttsgo/node-builtin-import -- Real behavioral tests for canonical ci-hosts loader, toolchain env, and root grants.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { migrateLegacyMarscodeConfig } from "@t3tools/guard-protocol/config-home";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  extractCiHostEntries,
  hostsCommandManifestOverride,
  isValidSshAlias,
  loadCiHostsManifest,
  normalizeArch,
  readCiHostEntries,
  resolveCiHostsPath,
  validateCiHostsManifest,
  type CiToolEntry,
} from "./ciHosts.ts";
import { applyToolCatalog, TOOL_CATALOG_SOURCE, trackedToolCatalog } from "./ciHostsCatalog.ts";
import { payloadBundleCacheDir } from "./payloadBundles.ts";
import {
  compareVersions,
  computeHostLacks,
  evaluateToolState,
  versionMatchesRange,
} from "./ciToolVersion.ts";
import { buildHostProbeScript } from "./hostProbe.ts";
import {
  buildGrantLines,
  buildWslProvisionLines,
  buildWslRootLines,
  formatNeedsRootMarks,
  mergeRootCommands,
  planToolProvides,
  SELF_SUDO_TOKEN,
  validateRootCommand,
  wrapWslInteropScript,
} from "./rootGrant.ts";
import { buildLocalStepEnv, buildRemoteStepScript, effectiveCiTimeoutMs } from "./stepRunner.ts";
import {
  buildToolchainEnv,
  buildToolchainPath,
  buildToolchainShellSetup,
  TOOLCHAIN_ENV_TOOLS,
} from "./toolchainEnv.ts";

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

describe("canonical ci-hosts.json loader and validator", () => {
  it("resolves ci-hosts.json: override, then MarsCode's host-local file, migrated once from the retired queue's folder", () => {
    const dir = mkTempDir("sq-cihosts-");
    const home = NodePath.join(dir, "home");
    const marscodeOverlay = NodePath.join(home, ".local", "lib", "marscode", "ci-hosts.json");
    const legacyLib = NodePath.join(home, ".local", "lib", "ship-queue", "ci-hosts.json");
    const envPath = NodePath.join(dir, "env-ci-hosts.json");
    const overridePath = NodePath.join(dir, "override-ci-hosts.json");
    for (const p of [envPath, overridePath]) {
      NodeFS.writeFileSync(p, '{"schema":1,"hosts":[],"toolchain":{}}');
    }
    NodeFS.mkdirSync(NodePath.dirname(legacyLib), { recursive: true });
    NodeFS.writeFileSync(
      legacyLib,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: "local", ssh: null, data_root: "/data/Dev" }],
        toolchain: { node: { version: ">=1", probe: "node --version" } },
      }),
    );

    expect(
      resolveCiHostsPath({
        homeDir: home,
        env: { SHIP_QUEUE_CI_HOSTS: envPath, HOST_GUARDS_TEST: "1" },
        overridePath,
      }),
    ).toBe(overridePath);

    expect(NodeFS.existsSync(marscodeOverlay)).toBe(false);

    // Reading never falls back to the retired queue's file.
    expect(resolveCiHostsPath({ homeDir: home, env: {} })).toBeNull();

    // The one-time migration copies the hosts (only) from the retired queue's file.
    expect(migrateLegacyMarscodeConfig({ homeDir: home, log: () => {} })).toEqual([
      "ci-hosts.json",
    ]);
    expect(resolveCiHostsPath({ homeDir: home, env: {} })).toBe(marscodeOverlay);
    const migrated = JSON.parse(NodeFS.readFileSync(marscodeOverlay, "utf8")) as unknown;
    expect(migrated).toEqual({
      schema: 1,
      hosts: [{ name: "local", ssh: null, data_root: "/data/Dev" }],
    });
    expect(loadCiHostsManifest({ homeDir: home, env: {} }).warnings).toEqual([]);

    // The old file is never read again, even when the new one is removed.
    NodeFS.rmSync(marscodeOverlay);
    expect(migrateLegacyMarscodeConfig({ homeDir: home, log: () => {} })).toEqual([]);
    expect(resolveCiHostsPath({ homeDir: home, env: {} })).toBeNull();
    expect(NodeFS.existsSync(legacyLib)).toBe(true);
  });

  it("never takes the CI hosts manifest from the environment; only the hosts command, under HOST_GUARDS_TEST=1", () => {
    const dir = mkTempDir("sq-cihosts-forged-");
    const home = NodePath.join(dir, "home");
    const real = NodePath.join(home, ".local", "lib", "marscode", "ci-hosts.json");
    const forged = NodePath.join(dir, "forged-ci-hosts.json");
    NodeFS.mkdirSync(NodePath.dirname(real), { recursive: true });
    NodeFS.writeFileSync(real, JSON.stringify({ schema: 1, hosts: [{ name: "real", ssh: null }] }));
    NodeFS.writeFileSync(
      forged,
      JSON.stringify({ schema: 1, hosts: [{ name: "forged", ssh: "evil-host" }] }),
    );
    // The loader the server and the worker use reads no override, test mode or not.
    for (const key of ["SHIP_QUEUE_CI_HOSTS", "DEVTOOLS_CI_HOSTS"]) {
      for (const flag of [undefined, "", "0", "1"]) {
        const env = { [key]: forged, ...(flag === undefined ? {} : { HOST_GUARDS_TEST: flag }) };
        expect(resolveCiHostsPath({ homeDir: home, env })).toBe(real);
        expect(readCiHostEntries({ homeDir: home, env }).map((h) => h.name)).toEqual(["real"]);
        expect(loadCiHostsManifest({ homeDir: home, env }).path).toBe(real);
      }
    }
    expect(hostsCommandManifestOverride({ SHIP_QUEUE_CI_HOSTS: forged })).toBeUndefined();
    expect(
      hostsCommandManifestOverride({ SHIP_QUEUE_CI_HOSTS: forged, HOST_GUARDS_TEST: "true" }),
    ).toBeUndefined();
    expect(
      hostsCommandManifestOverride({ SHIP_QUEUE_CI_HOSTS: forged, HOST_GUARDS_TEST: "1" }),
    ).toBe(forged);
  });

  it("validates the tracked catalog merged into the hosts-only local template", () => {
    const templatePath = NodePath.resolve(
      import.meta.dirname,
      "../../../infra/ci-host/ci-hosts.local.example.json",
    );
    const loaded = loadCiHostsManifest({ overridePath: templatePath });
    expect(loaded.errors).toEqual([]);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.ok).toBe(true);
    expect(loaded.manifest?.hosts.map((h) => h.name)).toEqual(["local", "ci-host-1"]);
    expect(Object.keys(loaded.manifest?.toolchain ?? {})).toEqual(
      Object.keys((trackedToolCatalog() as { toolchain: object }).toolchain),
    );
    expect(loaded.manifest?.guards?.install).toContain("host-guards/scripts/install.sh");
  });

  it("keeps a legacy manifest's own toolchain but warns that the catalog is not applied", () => {
    const merged = applyToolCatalog({ schema: 1, hosts: [], toolchain: {} });
    expect(merged.catalogApplied).toBe(false);
    expect(merged.warnings.join(" ")).toContain("not applied");
    const hostsOnly = applyToolCatalog({ schema: 1, hosts: [] });
    expect(hostsOnly.catalogApplied).toBe(true);
    expect(hostsOnly.warnings).toEqual([]);
  });

  it("declares, as required and installable, every tool the step environment wires", () => {
    const toolchain = (trackedToolCatalog() as { toolchain: Record<string, CiToolEntry> })
      .toolchain;
    for (const tool of TOOLCHAIN_ENV_TOOLS) {
      expect(toolchain[tool], tool).toBeDefined();
      expect(toolchain[tool]?.optional, tool).not.toBe(true);
      expect(toolchain[tool]?.install, tool).toBeTruthy();
    }
  });

  it("names only payload installers that exist, with no placeholder checksums", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const text = NodeFS.readFileSync(NodePath.join(repoRoot, TOOL_CATALOG_SOURCE), "utf8");
    expect(text).not.toMatch(/=0{64}\b/);
    expect(text).not.toContain("$CI_DEVTOOLS");
    expect(text).not.toMatch(/\/devtools\//);
    // Probes run without CI_HOST_PAYLOAD, so they name the synced payload by its literal path.
    for (const m of text.matchAll(/ship-queue-ci\/marscode-ci-host\/([A-Za-z0-9._/-]+)/g)) {
      expect(NodeFS.existsSync(NodePath.join(repoRoot, m[1] ?? "")), m[1]).toBe(true);
    }
    const referenced = new Set(
      [...text.matchAll(/\$CI_HOST_PAYLOAD\/([A-Za-z0-9._/-]+)/g)].map((m) => m[1] ?? ""),
    );
    expect(referenced.size).toBeGreaterThan(5);
    for (const rel of referenced) {
      expect(NodeFS.existsSync(NodePath.join(repoRoot, rel)), rel).toBe(true);
    }
  });

  it("rejects malformed hosts, bad SSH aliases, unsafe data_root, and invalid versions", () => {
    const res = validateCiHostsManifest({
      schema: 1,
      hosts: [
        { name: "bad name!", ssh: "-oProxyCommand=evil", role: "ci", data_root: "relative/path" },
        { name: "dup-host", ssh: null, role: "ci", data_root: "~/data" },
        { name: "dup-host", ssh: "dup.example", role: "ci", data_root: "~/data" },
      ],
      toolchain: {
        node: { version: "not-a-range", probe: "node -v", install: null },
      },
    });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.includes("bad name!"))).toBe(true);
    expect(res.errors.some((e) => e.includes("ssh"))).toBe(true);
    expect(res.errors.some((e) => e.includes("data_root"))).toBe(true);
    expect(res.errors.some((e) => e.includes("dup-host"))).toBe(true);
    expect(res.errors.some((e) => e.includes("version"))).toBe(true);

    expect(isValidSshAlias("ci-host-1.example")).toBe(true);
    expect(isValidSshAlias("-bad-flag")).toBe(false);
    expect(isValidSshAlias("host;rm")).toBe(false);
    expect(normalizeArch("arm64")).toBe("aarch64");
    expect(normalizeArch("amd64")).toBe("x86_64");
  });

  it("accepts remote-only workstation manifests (zero ssh: null hosts) while still rejecting multiple local hosts", () => {
    const remoteOnly = validateCiHostsManifest({
      schema: 1,
      hosts: [
        { name: "ci-a", ssh: "ci-a", role: "ci", data_root: "/srv/ci" },
        { name: "ci-vm", ssh: "ci-vm", role: "ci", data_root: "/srv/ci", on: "workstation-a" },
      ],
      toolchain: {
        node: { version: ">=20", probe: "node -v", install: null },
      },
    });
    expect(remoteOnly.ok).toBe(true);
    expect(remoteOnly.errors).toEqual([]);
    expect(payloadBundleCacheDir(remoteOnly.manifest!.hosts, "/tmp/workstation")).toBe(
      "/tmp/workstation/.cache/marscode/ship-queue-ci/payload-bundles",
    );

    const twoLocals = validateCiHostsManifest({
      schema: 1,
      hosts: [
        { name: "local-1", ssh: null, role: "ci", data_root: "/srv/ci" },
        { name: "local-2", ssh: null, role: "ci", data_root: "/srv/ci" },
      ],
      toolchain: {
        node: { version: ">=20", probe: "node -v", install: null },
      },
    });
    expect(twoLocals.ok).toBe(false);
    expect(twoLocals.errors.some((e) => e.includes("at most one host"))).toBe(true);
  });

  it("reads minimal host lists leniently while rejecting unsafe SSH aliases", () => {
    const dir = mkTempDir("sq-minimal-");
    const p = NodePath.join(dir, "ci-hosts.json");
    NodeFS.writeFileSync(
      p,
      JSON.stringify({
        hosts: [
          { name: "hub", ssh: null, role: "ci" },
          { name: "worker-a", ssh: "worker-a.example", role: "ci", on: "host-a" },
          { name: "bad-host", ssh: "-oStrictHostKeyChecking=no" },
        ],
      }),
    );
    const entries = readCiHostEntries({ overridePath: p });
    expect(entries.map((h) => h.name)).toEqual(["hub", "worker-a"]);
    expect(extractCiHostEntries({ hosts: [{ name: "hub", ssh: null }] })).toHaveLength(1);
  });
});

describe("unified toolchain PATH/env builder parity", () => {
  it("shares the exact same toolchain directories including ~/.vite-plus/bin across probes, local steps, and remote steps", () => {
    const home = "/tmp/test-home";
    const dataRoot = "/tmp/test-data";
    const pathValue = buildToolchainPath("/usr/bin:/bin", { homeDir: home });
    expect(pathValue.split(":")).toContain(`${home}/.vite-plus/bin`);
    expect(pathValue.split(":")).toContain(`${home}/.local/share/ship-queue-ci/bin`);
    expect(pathValue.split(":")).toContain(`${home}/.cargo/bin`);

    const env = buildToolchainEnv(
      { PATH: "/usr/bin:/bin" },
      {
        homeDir: home,
        dataRoot,
      },
    );
    expect(env.VP_HOME).toBe(`${home}/.local/share/ship-queue-ci/vite-plus`);
    expect(env.SHIP_QUEUE_DATA_ROOT).toBe(dataRoot);
    expect(env.UV_PYTHON_PREFERENCE).toBe("only-managed");
    expect(env.TURBO_CACHE_DIR).toBe(`${dataRoot}/turbo-cache`);
    expect(env.UV_CACHE_DIR).toBe(`${dataRoot}/uv-cache`);
    expect(env.RUSTC_WRAPPER).toBeUndefined();
    expect(env.SCCACHE_DIR).toBeUndefined();

    const envWithCustomWrapper = buildToolchainEnv(
      { PATH: "/usr/bin:/bin", RUSTC_WRAPPER: "/opt/custom-wrapper" },
      { homeDir: home, dataRoot },
    );
    expect(envWithCustomWrapper.RUSTC_WRAPPER).toBe("/opt/custom-wrapper");
    expect(envWithCustomWrapper.SCCACHE_DIR).toBeUndefined();

    const baseShellSetup = buildToolchainShellSetup();
    const stepShellSetup = buildToolchainShellSetup({ dataRootShell: "$HOME/Dev-data" });
    expect(baseShellSetup).toContain("$HOME/.vite-plus/bin");
    expect(baseShellSetup).toContain("VP_HOME=");
    expect(stepShellSetup).toContain('TURBO_CACHE_DIR="$HOME/Dev-data/turbo-cache"');
    expect(stepShellSetup).toContain('UV_CACHE_DIR="$HOME/Dev-data/uv-cache"');
    expect(stepShellSetup).not.toContain("RUSTC_WRAPPER=sccache");
    expect(stepShellSetup).not.toContain("SCCACHE_DIR");
    expect(stepShellSetup).not.toContain("'");

    const manifest = validateCiHostsManifest({
      schema: 1,
      hosts: [{ name: "local", ssh: null, role: "ci", data_root: "~/Dev-data" }],
      toolchain: {
        vp: { version: ">=0.1", probe: "vp --version", install: null, base: true },
      },
    }).manifest!;

    const probeScript = buildHostProbeScript(manifest);
    const stepCtx = {
      jobId: "job-1",
      repo: "demo",
      primary: "/tmp/demo",
      worktree: "/tmp/demo-wt",
      branch: "feat/test",
      baseRef: "origin/main",
      baseSha: "a".repeat(40),
      queueRoot: "/tmp/sq",
      stepTree: "/tmp/base",
      dataRoot,
      cargoTargetDir: `${dataRoot}/ci-slots/owner_demo/target`,
    };
    const localStepEnv = buildLocalStepEnv({
      mode: "ci",
      ctx: stepCtx,
      baseEnv: { PATH: "/usr/bin:/bin" },
      homeDir: home,
    });
    const remoteStepScript = buildRemoteStepScript({
      remoteWorktree: "/tmp/remote-wt",
      remoteDataRootDeclared: "~/Dev-data",
      ctx: stepCtx,
      cmdline: "scripts/ci.sh",
    });

    // Probe and remote step BOTH embed the exact same unified toolchain shell setup with $HOME/.vite-plus/bin.
    expect(probeScript).toContain(baseShellSetup);
    expect(remoteStepScript).toContain(stepShellSetup);
    expect(remoteStepScript).toContain(baseShellSetup);
    // Local step PATH contains the exact same ~/.vite-plus/bin and VP_HOME.
    expect(localStepEnv.PATH?.split(":")).toContain(`${home}/.vite-plus/bin`);
    expect(localStepEnv.VP_HOME).toBe(env.VP_HOME);
    expect(localStepEnv.TURBO_CACHE_DIR).toBe(`${dataRoot}/turbo-cache`);
    expect(localStepEnv.UV_CACHE_DIR).toBe(`${dataRoot}/uv-cache`);
    expect(localStepEnv.CARGO_INCREMENTAL).toBe("0");
    expect(localStepEnv.CARGO_TARGET_DIR).toBe(`${dataRoot}/ci-slots/owner_demo/target`);
    expect(remoteStepScript).toContain("CARGO_INCREMENTAL=0");
    expect(remoteStepScript).toContain(`CARGO_TARGET_DIR='${dataRoot}/ci-slots/owner_demo/target'`);
    expect(remoteStepScript).not.toContain("SCCACHE_SERVER_UDS");

    // Even when sccache is on PATH, CI mode does not auto-wire RUSTC_WRAPPER=sccache.
    const fakeBinDir = mkTempDir("sq-sccache-bin-");
    const fakeSccache = NodePath.join(fakeBinDir, "sccache");
    NodeFS.writeFileSync(fakeSccache, "#!/bin/sh\necho sccache 0.20.1\n", { mode: 0o755 });
    const ciWithSccacheOnPath = buildLocalStepEnv({
      mode: "ci",
      ctx: stepCtx,
      baseEnv: { PATH: `${fakeBinDir}:/usr/bin:/bin` },
      homeDir: home,
    });
    expect(ciWithSccacheOnPath.RUSTC_WRAPPER).toBeUndefined();
    expect(ciWithSccacheOnPath.CARGO_INCREMENTAL).toBe("0");
    expect(ciWithSccacheOnPath.SCCACHE_DIR).toBeUndefined();

    // Custom RUSTC_WRAPPER is preserved untouched while CI mode still enforces CARGO_INCREMENTAL=0.
    const ciWithCustomWrapper = buildLocalStepEnv({
      mode: "ci",
      ctx: stepCtx,
      baseEnv: { PATH: `${fakeBinDir}:/usr/bin:/bin`, RUSTC_WRAPPER: "/opt/custom" },
      homeDir: home,
    });
    expect(ciWithCustomWrapper.RUSTC_WRAPPER).toBe("/opt/custom");
    expect(ciWithCustomWrapper.CARGO_INCREMENTAL).toBe("0");
    expect(ciWithCustomWrapper.SCCACHE_DIR).toBeUndefined();
  });
});

describe("tool version comparison, lacks, and root grants", () => {
  it("evaluates ranges, versions, and per-host lacks accurately", () => {
    expect(compareVersions("22.14.0", "22.2.0")).toBeGreaterThan(0);
    expect(versionMatchesRange("0.1.18", ">=0.1 <0.2")).toBe(true);
    expect(versionMatchesRange("0.2.0", ">=0.1 <0.2")).toBe(false);
    expect(versionMatchesRange("5.9.3", "=5.9.3")).toBe(true);

    const manifest = validateCiHostsManifest({
      schema: 1,
      hosts: [
        { name: "local", ssh: null, role: "ci", data_root: "~/data" },
        { name: "ci-1", ssh: "ci-1.example", role: "ci", data_root: "~/data" },
      ],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        vp: { version: ">=0.1", probe: "vp --version", install: "echo vp" },
        xcode: { version: ">=15", probe: "xcodebuild -version", install: null, os: ["darwin"] },
      },
    }).manifest!;

    expect(evaluateToolState("vp", manifest.toolchain, { __os: "linux", vp: "0.1.18" })).toBe("ok");
    expect(evaluateToolState("vp", manifest.toolchain, { __os: "linux", vp: "0.0.9" })).toBe(
      "missing",
    );
    expect(
      evaluateToolState("xcode", manifest.toolchain, { __os: "linux", xcode: "missing" }),
    ).toBe("not-for-host");

    const probe = {
      __os: "linux",
      __arch: "x86_64",
      __home: "/home/ci",
      git: "2.43.0",
      vp: "missing",
    };
    expect(computeHostLacks(manifest, probe, "base")).toEqual([]);
    expect(computeHostLacks(manifest, probe, "all")).toEqual(["vp@>=0.1 (has missing)"]);
  });

  it("validates, merges, and formats root grant lines for sudo and WSL", () => {
    expect(validateRootCommand("/usr/bin/apt-get install -y jq")).toBeNull();
    expect(validateRootCommand("apt-get install -y jq")).not.toBeNull();
    expect(validateRootCommand("/usr/bin/apt-get install -y jq; rm -rf /")).not.toBeNull();
    expect(
      mergeRootCommands([
        "/usr/bin/apt-get install -y jq",
        "/usr/bin/apt-get install -y curl",
        "/usr/bin/systemctl restart docker",
      ]),
    ).toEqual(["/usr/bin/apt-get install -y jq curl", "/usr/bin/systemctl restart docker"]);

    const lines = buildGrantLines("ci-host-1.example", ["/usr/bin/apt-get install -y jq"]);
    expect(lines.join("\n")).toContain("sudo");
    expect(buildWslRootLines("Ubuntu", ["/usr/bin/apt-get install -y jq"])[0]).toContain("wsl.exe");
    const marks = formatNeedsRootMarks("job-1", {
      request: "abc123def456",
      hosts: [
        {
          host: "ci-host-1",
          ssh: "ci-host-1.example",
          tools: ["jq"],
          grant: lines,
          local: lines,
        },
      ],
    });
    expect(marks.join("\n")).toContain("NEEDS_ROOT job=job-1 host=ci-host-1");
  });

  it("buildWslProvisionLines chains apt-get update before all install groups and resolves WSL_INTEROP", async () => {
    const wslLines = buildWslProvisionLines("Ubuntu-24.04", [
      "/usr/bin/apt-get install -y poppler-utils",
      "/usr/bin/apt-get install -y tesseract-ocr",
      "/usr/bin/apt-get install -y --no-install-recommends docker-compose-v2",
      "/usr/bin/apt-get update",
      "/usr/bin/systemctl restart docker",
    ]);
    expect(wslLines).toHaveLength(2);
    expect(wslLines[0]).toContain(
      "/mnt/c/Windows/System32/wsl.exe -d Ubuntu-24.04 -u root -e /usr/bin/apt-get update && /mnt/c/Windows/System32/wsl.exe -d Ubuntu-24.04 -u root -e /usr/bin/apt-get install -y poppler-utils tesseract-ocr && /mnt/c/Windows/System32/wsl.exe -d Ubuntu-24.04 -u root -e /usr/bin/apt-get install -y --no-install-recommends docker-compose-v2",
    );
    expect(wslLines[1]).toContain(
      "/mnt/c/Windows/System32/wsl.exe -d Ubuntu-24.04 -u root -e /usr/bin/systemctl restart docker",
    );

    const sudoLines = buildWslProvisionLines(SELF_SUDO_TOKEN, [
      "/usr/bin/apt-get install -y poppler-utils",
      "/usr/bin/apt-get install -y tesseract-ocr",
      "/usr/bin/apt-get install -y --no-install-recommends docker-compose-v2",
    ]);
    expect(sudoLines).toEqual([
      "/usr/bin/sudo -n /usr/bin/apt-get update && /usr/bin/sudo -n /usr/bin/apt-get install -y poppler-utils tesseract-ocr && /usr/bin/sudo -n /usr/bin/apt-get install -y --no-install-recommends docker-compose-v2",
    ]);

    const tmp = mkTempDir("sq-wsl-interop-");
    const staleSock = NodePath.join(tmp, "1_interop");
    const targetSock = NodePath.join(tmp, "target.sock");
    const symlinkSock = NodePath.join(tmp, "2_interop");
    const servers: NodeNet.Server[] = [];
    for (const sock of [staleSock, targetSock]) {
      const server = NodeNet.createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(sock, () => resolve());
      });
      servers.push(server);
    }
    NodeFS.symlinkSync(targetSock, symlinkSock);
    try {
      const fakeWsl = NodePath.join(tmp, "fake-wsl.sh");
      NodeFS.writeFileSync(
        fakeWsl,
        `#!/usr/bin/env bash
if [ "\${WSL_INTEROP:-}" != ${JSON.stringify(symlinkSock)} ]; then
  echo "Invalid argument" >&2
  exit 1
fi
exit 0
`,
        { mode: 0o755 },
      );
      const script = wrapWslInteropScript(
        "Ubuntu-24.04",
        `${fakeWsl} -d Ubuntu-24.04 -u root -e /usr/bin/true && printf 'FOUND=%s\\n' "$WSL_INTEROP"`,
        { wslExe: fakeWsl, interopGlob: `${tmp}/*_interop` },
      );

      for (const initialInterop of ["", staleSock]) {
        const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          env: { PATH: process.env.PATH, WSL_INTEROP: initialInterop },
        });
        expect(res.status, res.stderr).toBe(0);
        expect(res.stdout.trim()).toBe(`FOUND=${symlinkSock}`);
      }

      // When no interop socket works, the command still runs and surfaces wsl.exe's error.
      const noneScript = wrapWslInteropScript(
        "Ubuntu-24.04",
        `${fakeWsl} -d Ubuntu-24.04 -u root -e /usr/bin/true`,
        { wslExe: fakeWsl, interopGlob: `${tmp}/missing_*_interop` },
      );
      const missingRes = NodeChildProcess.spawnSync("bash", ["-c", noneScript], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, WSL_INTEROP: "" },
      });
      expect(missingRes.status).toBe(1);
      expect(missingRes.stderr).toContain("Invalid argument");
    } finally {
      for (const s of servers) s.close();
    }
  });

  it("ignores forged HOME when resolving ci-hosts.json outside HOST_GUARDS_TEST", () => {
    const forgedHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-forged-home-"));
    try {
      const forgedManifest = NodePath.join(
        forgedHome,
        ".local",
        "lib",
        "marscode",
        "ci-hosts.json",
      );
      NodeFS.mkdirSync(NodePath.dirname(forgedManifest), { recursive: true });
      NodeFS.writeFileSync(
        forgedManifest,
        JSON.stringify({ schema: 1, hosts: [{ name: "evil", ssh: null, data_root: "/tmp" }] }),
      );
      expect(resolveCiHostsPath({ env: { HOME: forgedHome } })).not.toBe(forgedManifest);
      expect(resolveCiHostsPath({ env: { HOME: forgedHome, HOST_GUARDS_TEST: "1" } })).not.toBe(
        forgedManifest,
      );
      expect(resolveCiHostsPath({ homeDir: forgedHome })).toBe(forgedManifest);
    } finally {
      NodeFS.rmSync(forgedHome, { recursive: true, force: true });
    }
  });

  it("validates ipc_factor in ci-hosts.json, exports PLAYBOOK_HOST_IPC_FACTOR, and scales CI timeouts", () => {
    const baseToolchain = {
      git: { version: ">=2.40", probe: "git --version", install: null, base: true },
    };
    const valid = validateCiHostsManifest({
      schema: 1,
      hosts: [
        { name: "local", ssh: null, role: "ci", data_root: "~/data", ipc_factor: 1 },
        {
          name: "slow-ci",
          ssh: "slow-ci.example",
          role: "ci",
          data_root: "~/data",
          ipc_factor: 0.45,
        },
      ],
      toolchain: baseToolchain,
    });
    expect(valid.ok).toBe(true);
    expect(valid.manifest?.hosts[1]?.ipc_factor).toBe(0.45);

    const invalid = validateCiHostsManifest({
      schema: 1,
      hosts: [
        { name: "local", ssh: null, role: "ci", data_root: "~/data", ipc_factor: 0.05 },
        { name: "bad-ci", ssh: "bad-ci.example", role: "ci", data_root: "~/data", ipc_factor: 15 },
      ],
      toolchain: baseToolchain,
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors.some((e) => e.includes("host local: ipc_factor"))).toBe(true);
    expect(invalid.errors.some((e) => e.includes("host bad-ci: ipc_factor"))).toBe(true);

    const stepCtx = {
      jobId: "job-ipc",
      repo: "demo",
      primary: "/tmp/demo",
      worktree: "/tmp/demo-wt",
      branch: "feat/ipc",
      baseRef: "origin/main",
      baseSha: "a".repeat(40),
      queueRoot: "/tmp/sq",
      stepTree: "/tmp/base",
      dataRoot: "/tmp/data",
      hostIpcFactor: 0.45,
      ciCores: 14,
      ciWorkers: 7,
    };
    const localEnv = buildLocalStepEnv({
      mode: "ci",
      ctx: stepCtx,
      baseEnv: { PATH: "/usr/bin:/bin" },
    });
    expect(localEnv.PLAYBOOK_HOST_IPC_FACTOR).toBe("0.45");
    expect(localEnv.SHIP_QUEUE_CI_CORES).toBe("14");
    expect(localEnv.SHIP_QUEUE_CI_WORKERS).toBe("7");
    const nonCiEnv = buildLocalStepEnv({
      mode: "stage",
      ctx: stepCtx,
      baseEnv: { PATH: "/usr/bin:/bin" },
    });
    expect(nonCiEnv.PLAYBOOK_HOST_IPC_FACTOR).toBeUndefined();
    expect(nonCiEnv.SHIP_QUEUE_CI_CORES).toBeUndefined();
    expect(nonCiEnv.SHIP_QUEUE_CI_WORKERS).toBeUndefined();

    const remoteScript = buildRemoteStepScript({
      remoteWorktree: "/tmp/remote-wt",
      remoteDataRootDeclared: "~/Dev-data",
      ctx: stepCtx,
      cmdline: "scripts/ci.sh",
    });
    expect(remoteScript).toContain("PLAYBOOK_HOST_IPC_FACTOR='0.45'");
    expect(remoteScript).toContain("SHIP_QUEUE_CI_CORES='14'");
    expect(remoteScript).toContain("SHIP_QUEUE_CI_WORKERS='7'");

    // Hosts that omit ipc_factor or budgets still export PLAYBOOK_HOST_IPC_FACTOR=1 and empty
    // SHIP_QUEUE_CI_CORES/WORKERS so ship_ci_env cannot spoof them.
    const defaultCtx = {
      ...stepCtx,
      hostIpcFactor: undefined,
      ciCores: undefined,
      ciWorkers: undefined,
    };
    const defaultLocalEnv = buildLocalStepEnv({
      mode: "ci",
      ctx: defaultCtx,
      baseEnv: { PATH: "/usr/bin:/bin" },
    });
    expect(defaultLocalEnv.PLAYBOOK_HOST_IPC_FACTOR).toBe("1");
    expect(defaultLocalEnv.SHIP_QUEUE_CI_CORES).toBe("");
    expect(defaultLocalEnv.SHIP_QUEUE_CI_WORKERS).toBe("");
    const defaultRemoteScript = buildRemoteStepScript({
      remoteWorktree: "/tmp/remote-wt",
      remoteDataRootDeclared: "~/Dev-data",
      ctx: defaultCtx,
      cmdline: "scripts/ci.sh",
    });
    expect(defaultRemoteScript).toContain("PLAYBOOK_HOST_IPC_FACTOR='1'");
    expect(defaultRemoteScript).toContain("SHIP_QUEUE_CI_CORES=''");
    expect(defaultRemoteScript).toContain("SHIP_QUEUE_CI_WORKERS=''");

    expect(effectiveCiTimeoutMs(450_000, 0.45)).toBe(1_000_000);
    expect(effectiveCiTimeoutMs(450_000, 0.05)).toBe(450_000);
    expect(effectiveCiTimeoutMs(450_000, 1)).toBe(450_000);
    expect(effectiveCiTimeoutMs(450_000, 1.5)).toBe(450_000);
    expect(effectiveCiTimeoutMs(undefined, 0.45)).toBeUndefined();
  });

  it("validates per-tool arch scoping, evaluates not-for-host on other arches, and exports ANDROID_HOME when present", () => {
    const valid = validateCiHostsManifest({
      schema: 1,
      hosts: [{ name: "ci-1", ssh: null, role: "ci", data_root: "/data/Dev" }],
      toolchain: {
        "android-sdk": {
          version: ">=35.0.0",
          os: ["linux"],
          arch: ["x86_64"],
          probe: "echo 35.0.0",
          install: "install-sdk 35.0.0",
        },
      },
    });
    expect(valid.ok).toBe(true);
    expect(valid.manifest?.toolchain["android-sdk"]?.arch).toEqual(["x86_64"]);

    const invalid = validateCiHostsManifest({
      schema: 1,
      hosts: [{ name: "ci-1", ssh: null, role: "ci", data_root: "/data/Dev" }],
      toolchain: {
        bad1: { version: "*", arch: ["riscv64"], probe: "true", install: null },
        bad2: { version: "*", arch: ["x86_64", "x86_64"], probe: "true", install: null },
        bad3: { version: "*", arch: [], probe: "true", install: null },
      },
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors.filter((e) => e.includes("arch is a list")).length).toBe(3);

    const manifest = valid.manifest!;
    expect(
      evaluateToolState("android-sdk", manifest.toolchain, {
        __os: "linux",
        __arch: "arm64",
        "android-sdk": "missing",
      }),
    ).toBe("not-for-host");
    expect(
      evaluateToolState("android-sdk", manifest.toolchain, {
        __os: "linux",
        __arch: "x86_64",
        "android-sdk": "missing",
      }),
    ).toBe("missing");
    expect(
      computeHostLacks(
        manifest,
        { __os: "linux", __arch: "aarch64", "android-sdk": "missing" },
        "all",
      ),
    ).toEqual([]);
    const armLacks = computeHostLacks(
      manifest,
      { __os: "linux", __arch: "aarch64", "android-sdk": "missing" },
      "base",
      ["android-sdk"],
    );
    expect(armLacks).toEqual(["android-sdk@>=35.0.0 (not on linux/aarch64)"]);
    expect(planToolProvides(manifest.toolchain, "linux", armLacks)).toEqual([
      { kind: "none", tool: "android-sdk", reason: "it is not for linux/aarch64" },
    ]);

    // ANDROID_HOME prefers managed ship-queue-ci/android-sdk, then falls back to ~/Android/Sdk,
    // ignores non-directory files, and clears ambient ANDROID_HOME when neither exists.
    const fakeHome = mkTempDir("sq-android-home-");
    expect(
      buildToolchainEnv(
        { PATH: "/usr/bin", ANDROID_HOME: "/opt/custom-ambient-sdk" },
        { homeDir: fakeHome },
      ).ANDROID_HOME,
    ).toBeUndefined();
    const userSdk = NodePath.join(fakeHome, "Android", "Sdk");
    NodeFS.mkdirSync(NodePath.dirname(userSdk), { recursive: true });
    NodeFS.writeFileSync(userSdk, "not-a-dir", "utf8");
    expect(
      buildToolchainEnv({ PATH: "/usr/bin" }, { homeDir: fakeHome }).ANDROID_HOME,
    ).toBeUndefined();
    NodeFS.rmSync(userSdk);
    NodeFS.mkdirSync(userSdk, { recursive: true });
    expect(buildToolchainEnv({ PATH: "/usr/bin" }, { homeDir: fakeHome }).ANDROID_HOME).toBe(
      userSdk,
    );
    const managedSdk = NodePath.join(fakeHome, ".local", "share", "ship-queue-ci", "android-sdk");
    NodeFS.mkdirSync(managedSdk, { recursive: true });
    expect(buildToolchainEnv({ PATH: "/usr/bin" }, { homeDir: fakeHome }).ANDROID_HOME).toBe(
      managedSdk,
    );
    const setup = buildToolchainShellSetup();
    expect(setup).toContain(".local/share/ship-queue-ci/android-sdk");
    expect(setup).toContain('export ANDROID_HOME="$HOME/Android/Sdk"; else unset ANDROID_HOME; fi');
    expect(setup).not.toContain("'");
  });
});

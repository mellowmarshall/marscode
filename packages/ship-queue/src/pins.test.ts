// oxlint-disable effecttsgo/node-builtin-import -- Real behavioral tests for sq_pins.json validation, extraction, digests, and Renovate rules.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import type { CiToolEntry } from "./ciHosts.ts";
import {
  extractPinnedInstallVersion,
  rangeEnforcesMinimum,
  validateCatalogFloorParity,
  versionMatchesRange,
} from "./ciToolVersion.ts";
import {
  buildPinPackageRules,
  buildRenovateCustomManagers,
  computePinDigests,
  extractCurrentPinValue,
  extractPinVersions,
  loadPinsSpec,
  reconcileDeclaredPins,
  validateCatalogPinCoverage,
} from "./pins.ts";

describe("sq_pins.json specification validation, version extraction, digests, and Renovate managers", () => {
  it("validates the committed infra/ci-host/sq_pins.json and computes pin versions, digests, and managers", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const specPath = NodePath.join(repoRoot, "infra", "ci-host", "sq_pins.json");
    const spec = loadPinsSpec(specPath);
    expect(spec.schema).toBe(1);
    expect(spec.pins.length).toBeGreaterThan(10);

    const vpPin = spec.pins.find((p) => p.name === "vp");
    expect(vpPin).toBeDefined();
    expect(vpPin?.depName).toBe("voidzero-dev/vite-plus");

    expect(spec.pins.find((p) => p.name === "sccache")).toBeUndefined();

    const goPin = spec.pins.find((p) => p.name === "go");
    expect(goPin).toBeDefined();
    expect(goPin?.depName).toBe("go");
    expect(goPin?.datasource).toBe("golang-version");

    const versitygwPin = spec.pins.find((p) => p.name === "versitygw");
    expect(versitygwPin).toBeDefined();
    expect(versitygwPin?.depName).toBe("versity/versitygw");

    const catalogText = NodeFS.readFileSync(
      NodePath.join(repoRoot, "infra", "ci-host", "ci-hosts.json"),
      "utf8",
    );
    const catalogToolchain = (
      JSON.parse(catalogText) as { toolchain: Record<string, { install: string }> }
    ).toolchain;
    expect(catalogToolchain.sccache).toBeUndefined();
    const vpPinned = extractCurrentPinValue(catalogText, vpPin!);
    expect(vpPinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(catalogToolchain.vp!.install).toContain(`ci-vp.sh" ${vpPinned} `);
    const digests = computePinDigests({ "infra/ci-host/ci-hosts.json": catalogText }, spec);
    expect(digests["pin:vp"]).toMatch(/^[0-9a-f]{64}$/);

    const managers = buildRenovateCustomManagers(spec);
    expect(managers).toHaveLength(spec.pins.length);
    expect(managers.some((m) => m.depNameTemplate === "voidzero-dev/vite-plus")).toBe(true);
  });

  it("marks a declared pin that Renovate did not assess as incomplete", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const spec = loadPinsSpec(NodePath.join(repoRoot, "infra", "ci-host", "sq_pins.json"));
    const pinFiles = [...new Set(spec.pins.map((pin) => pin.file))];
    const files = new Map(
      pinFiles.map((file) => [file, NodeFS.readFileSync(NodePath.join(repoRoot, file))] as const),
    );
    const assessed = new Map(
      spec.pins.map((pin) => [
        `${pin.file}\0${pin.depName}`,
        extractCurrentPinValue(files.get(pin.file)!.toString("utf8"), pin)!,
      ]),
    );
    expect(reconcileDeclaredPins(spec, files, assessed)).toEqual([]);
    const vp = spec.pins.find((pin) => pin.name === "vp")!;
    const fly = spec.pins.find((pin) => pin.name === "fly")!;
    const noFleetTools = new Map(files);
    noFleetTools.delete(fly.file);
    expect(reconcileDeclaredPins(spec, noFleetTools, assessed)).toContain(
      `${fly.file}: ${fly.depName} (the pin's file is not in the commit)`,
    );
    const noVp = new Map(assessed);
    noVp.delete(`${vp.file}\0${vp.depName}`);
    expect(reconcileDeclaredPins(spec, files, noVp)).toEqual([
      `${vp.file}: ${vp.depName} (Renovate reported no lookup for this pin)`,
    ]);
    const otherVp = new Map(assessed).set(`${vp.file}\0${vp.depName}`, "0.0.1");
    expect(reconcileDeclaredPins(spec, files, otherVp)[0]).toContain("Renovate read 0.0.1");
    const broken = new Map(files).set(vp.file, Buffer.from("{}\n"));
    expect(reconcileDeclaredPins(spec, broken, assessed)).toContain(
      `${vp.file}: ${vp.depName} (the pin's pattern matches no version)`,
    );
  });

  it("passes the pin limits to Renovate, so it picks the newest allowed release", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const spec = loadPinsSpec(NodePath.join(repoRoot, "infra", "ci-host", "sq_pins.json"));
    const rules = buildPinPackageRules(spec);
    const forDep = (depName: string) =>
      rules.filter((r) => (r.matchDepNames as string[] | undefined)?.includes(depName));
    expect(forDep("pnpm")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ matchUpdateTypes: ["major"], enabled: false }),
        expect.objectContaining({
          matchCurrentVersion: "/^v?0\\./",
          matchUpdateTypes: ["minor"],
          enabled: false,
        }),
        expect.objectContaining({ separateMinorPatch: true }),
      ]),
    );
    expect(forDep("astral-sh/uv")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ matchUpdateTypes: ["major", "minor"], enabled: true }),
      ]),
    );
    expect(forDep("go")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ matchUpdateTypes: ["major", "minor"], enabled: true }),
      ]),
    );
    const ffmpegPin = spec.pins.find((pin) => pin.depName === "BtbN/FFmpeg-Builds")!;
    const ffmpeg = forDep("BtbN/FFmpeg-Builds");
    expect(ffmpeg.some((r) => r.enabled === false)).toBe(false);
    expect(ffmpeg).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ matchUpdateTypes: ["major", "minor"], enabled: true }),
      ]),
    );
    const cargoAuditRules = forDep("cargo-audit");
    expect(cargoAuditRules).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ allowedVersions: "/^0\\./" }),
        expect.objectContaining({ matchUpdateTypes: ["major", "minor"], enabled: true }),
      ]),
    );
    const cargoAuditPin = spec.pins.find((pin) => pin.name === "cargo-audit")!;
    expect(cargoAuditPin.versioning).toBe("semver");
    const ranges = ffmpeg.map((r) => r.allowedVersions).filter((v) => typeof v === "string");
    expect(ranges).toEqual(
      ffmpegPin.allowedVersions ? [ffmpegPin.allowedVersions] : [expect.any(String)],
    );
    for (const rule of rules) {
      expect(spec.pins.some((pin) => (rule.matchFileNames as string[])[0] === pin.file)).toBe(true);
    }
  });

  it("anchors every pin in a tracked file, exactly once", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const spec = loadPinsSpec(NodePath.join(repoRoot, "infra", "ci-host", "sq_pins.json"));
    for (const pin of spec.pins) {
      const target = NodePath.join(repoRoot, pin.file);
      expect(NodeFS.existsSync(target), `${pin.name}: ${pin.file}`).toBe(true);
      const text = NodeFS.readFileSync(target, "utf8");
      const hits = [...text.matchAll(new RegExp(pin.match, "g"))];
      expect(hits.length, `${pin.name}: anchor matches in ${pin.file}`).toBe(1);
      expect(extractPinVersions({ ...spec, pins: [pin] }, repoRoot)).toHaveLength(1);
    }
  });

  it("enforces floor parity across every pinned tool in ci-hosts.json and sq_pins.json", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const spec = loadPinsSpec(NodePath.join(repoRoot, "infra", "ci-host", "sq_pins.json"));
    const catalogToolchain = (
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(repoRoot, "infra", "ci-host", "ci-hosts.json"), "utf8"),
      ) as { toolchain: Record<string, CiToolEntry> }
    ).toolchain;

    const noFloorTools = new Set<string>();
    for (const pin of spec.pins) {
      if (pin.no_floor) {
        for (const toolName of pin.lines) noFloorTools.add(toolName);
      }
    }

    expect(validateCatalogFloorParity(catalogToolchain, noFloorTools)).toEqual([]);

    // Also validate sq_pins.json `floor.tools` entries whose pinned version lives in a helper script.
    for (const pin of spec.pins) {
      const floor = pin.floor as
        | { tools?: ReadonlyArray<string>; from?: string; pattern?: string }
        | undefined;
      if (!floor?.tools?.length) continue;
      const targetText = NodeFS.readFileSync(NodePath.join(repoRoot, pin.file), "utf8");
      const searchScope =
        pin.file === "infra/ci-host/ci-hosts.json"
          ? targetText
              .split("\n")
              .filter((line) => pin.lines.some((tool) => line.includes(`"${tool}":`)))
              .join("\n")
          : targetText;
      let pinned = extractCurrentPinValue(targetText, pin);
      if (floor.from) {
        const derivedEntry = pin.derived?.find((d) => d.name === floor.from) as
          | { read?: string }
          | undefined;
        expect(derivedEntry?.read, `${pin.name}: missing derived.${floor.from}`).toBeTruthy();
        const dm = new RegExp(derivedEntry!.read!).exec(searchScope);
        expect(dm?.[1], `${pin.name}: derived.${floor.from} did not match`).toBeTruthy();
        pinned = dm![1]!;
      }
      if (floor.pattern) {
        const m = new RegExp(floor.pattern).exec(pinned);
        expect(m?.[1], `${pin.name}: floor.pattern did not match ${pinned}`).toBeTruthy();
        pinned = m![1]!;
      }
      for (const toolName of floor.tools) {
        const entry = catalogToolchain[toolName];
        expect(entry, `missing catalog tool ${toolName} for pin ${pin.name}`).toBeDefined();
        expect(
          versionMatchesRange(pinned, entry!.version),
          `${toolName} floor ${entry!.version} must accept pinned ${pinned}`,
        ).toBe(true);
        expect(
          rangeEnforcesMinimum(entry!.version, pinned),
          `${toolName} floor ${entry!.version} must reject versions older than ${pinned}`,
        ).toBe(true);
      }
    }

    // Direct unit checks for all install extraction formats and exact lower-bound edge cases.
    const catalogText = NodeFS.readFileSync(
      NodePath.join(repoRoot, "infra", "ci-host", "ci-hosts.json"),
      "utf8",
    );
    const pinVal = (name: string) =>
      extractCurrentPinValue(
        catalogText,
        spec.pins.find((p) => p.name === name)!,
      );
    expect(extractPinnedInstallVersion(catalogToolchain.cargo!.install)).toBe(pinVal("cargo"));
    expect(extractPinnedInstallVersion(catalogToolchain.go!.install)).toBe(pinVal("go"));
    expect(extractPinnedInstallVersion(catalogToolchain["cargo-audit"]!.install)).toBe(
      pinVal("cargo-audit"),
    );
    expect(extractPinnedInstallVersion(catalogToolchain.semgrep!.install)).toBe(pinVal("semgrep"));
    expect(extractPinnedInstallVersion(catalogToolchain.squawk!.install)).toBe(pinVal("squawk"));
    const ffmpegBuild = /\bv=(n[0-9][0-9A-Za-z.-]*);/.exec(
      catalogToolchain.ffmpeg!.install ?? "",
    )?.[1];
    expect(ffmpegBuild).toBeTruthy();
    expect(catalogToolchain.ffmpeg!.probe).toContain(ffmpegBuild!);
    expect(catalogToolchain.ffprobe!.probe).toContain(ffmpegBuild!);
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Linux-only probe shell behavior test outside Effect runtime.
    if (NodeOS.platform() === "linux") {
      const probeDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-ffmpeg-probe-"));
      try {
        const emptyBin = NodePath.join(probeDir, "empty-bin");
        const wrongBin = NodePath.join(probeDir, "wrong-bin");
        const rightBin = NodePath.join(probeDir, "right-bin");
        NodeFS.mkdirSync(emptyBin);
        NodeFS.mkdirSync(wrongBin);
        NodeFS.mkdirSync(rightBin);
        for (const tool of ["ffmpeg", "ffprobe"] as const) {
          NodeFS.writeFileSync(
            NodePath.join(wrongBin, tool),
            `#!/bin/sh\necho "${tool} version n8.1.3-0-g0000000000-20260101"\n`,
            { mode: 0o755 },
          );
          NodeFS.writeFileSync(
            NodePath.join(rightBin, tool),
            `#!/bin/sh\necho "${tool} version ${ffmpegBuild}-20261130"\n`,
            { mode: 0o755 },
          );
          const runProbe = (dir: string) =>
            NodeChildProcess.spawnSync("sh", ["-c", catalogToolchain[tool]!.probe], {
              encoding: "utf8",
              env: { PATH: `${dir}:/usr/bin:/bin` },
            });
          expect(runProbe(emptyBin).status).not.toBe(0);
          expect(runProbe(wrongBin).status).not.toBe(0);
          const ok = runProbe(rightBin);
          expect(ok.status).toBe(0);
          expect(ok.stdout).toContain(ffmpegBuild!);
        }
      } finally {
        NodeFS.rmSync(probeDir, { recursive: true, force: true });
      }
    }
    expect(extractPinnedInstallVersion(catalogToolchain.ffmpeg!.install)).toBe(
      catalogToolchain.ffmpeg!.version.replace(/^>=/, ""),
    );
    expect(catalogToolchain.gitleaks!.version).toBe(`>=${pinVal("gitleaks")}`);
    expect(extractPinnedInstallVersion(catalogToolchain.biome!.install)).toBe(pinVal("biome"));
    expect(extractPinnedInstallVersion(catalogToolchain.pnpm!.install)).toBe(pinVal("pnpm"));
    expect(extractPinnedInstallVersion('v="1.2.3" && echo ok')).toBe("1.2.3");
    expect(extractPinnedInstallVersion("npm install -g '@biomejs/biome@2.6.6'")).toBe("2.6.6");
    expect(extractPinnedInstallVersion("bash ci-tool.sh 1.2.3;")).toBe("1.2.3");
    expect(extractPinnedInstallVersion("cargo install --locked --version=0.22.2 cargo-audit")).toBe(
      "0.22.2",
    );
    expect(
      extractPinnedInstallVersion("cargo install --locked --version =0.22.2 cargo-audit"),
    ).toBe("0.22.2");
    expect(extractPinnedInstallVersion("cargo install --locked cargo-audit@0.22.2")).toBe("0.22.2");
    expect(extractPinnedInstallVersion("cargo install --locked foo && echo --version 9.9.9")).toBe(
      null,
    );
    expect(extractPinnedInstallVersion("uv tool install --force 'semgrep==1.181.0'")).toBe(
      "1.181.0",
    );
    expect(extractPinnedInstallVersion("uv tool install --force 'Django[argon2]==5.1.2'")).toBe(
      "5.1.2",
    );
    expect(extractPinnedInstallVersion("uv tool install --force foo && echo bar==9.9.9")).toBe(
      null,
    );

    // Every non-apt, non-refresh tool in ci-hosts.json must have an automated pin (or unmanaged note).
    const pinFilesByRel: Record<string, string> = {};
    for (const rel of new Set(spec.pins.map((p) => p.file))) {
      pinFilesByRel[rel] = NodeFS.readFileSync(NodePath.join(repoRoot, rel), "utf8");
    }
    expect(validateCatalogPinCoverage(catalogToolchain, spec, pinFilesByRel)).toEqual([]);

    const emptyFileErrors = validateCatalogPinCoverage({ node: catalogToolchain.node! }, spec, {});
    expect(emptyFileErrors).toHaveLength(1);
    expect(emptyFileErrors[0]).toContain("node");

    const uncoveredErrors = validateCatalogPinCoverage(
      {
        rogue: {
          version: ">=1.0.0",
          probe: "rogue --version",
          install: "cargo install --locked --version 1.0.0 rogue",
        },
      },
      spec,
      pinFilesByRel,
    );
    expect(uncoveredErrors).toHaveLength(1);
    expect(uncoveredErrors[0]).toContain("rogue");

    const withoutRustPins = {
      ...spec,
      pins: spec.pins.filter((p) => p.name !== "rust" && p.name !== "cargo"),
    };
    const bootstrapOnlyErrors = validateCatalogPinCoverage(
      { rust: catalogToolchain.rust!, cargo: catalogToolchain.cargo! },
      withoutRustPins,
      pinFilesByRel,
    );
    expect(bootstrapOnlyErrors).toHaveLength(2);
    expect(bootstrapOnlyErrors[0]).toContain(pinVal("rust")!);

    expect(rangeEnforcesMinimum(">=8.0.5", "8.1")).toBe(false);
    expect(rangeEnforcesMinimum(">=8.1", "8.1")).toBe(true);
    expect(rangeEnforcesMinimum(">=1.99.0.1", "1.99.1")).toBe(false);
    expect(rangeEnforcesMinimum(">=1.0.20261001", "1.1.0")).toBe(false);
    expect(rangeEnforcesMinimum("*", "0.0.0")).toBe(false);
    expect(rangeEnforcesMinimum("=1.99.1", "1.99.1")).toBe(true);
    expect(rangeEnforcesMinimum(">=9.15.9 <10", "9.15.9")).toBe(true);
    expect(rangeEnforcesMinimum(">1.99.0", "1.99.1")).toBe(false);

    const staleErrors = validateCatalogFloorParity({
      cargo: { ...catalogToolchain.cargo!, version: ">=1.85" },
      tooHigh: { ...catalogToolchain.cargo!, version: ">=2.0.0" },
      wildcardZero: { version: "*", probe: "t --version", install: "v=0.0.0; true" },
    });
    expect(staleErrors).toHaveLength(3);
    expect(staleErrors[0]).toContain("cargo");
    expect(staleErrors[1]).toContain("does not match");
    expect(staleErrors[2]).toContain("wildcardZero");
  });

  it("ci-rust.sh upgrades a host default older than the pinned floor while preserving a newer default", () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const scriptPath = NodePath.join(repoRoot, "infra", "ci-host", "ci-rust.sh");

    const runCase = (opts: {
      readonly initialDefault: string | null;
      readonly initialRustcVer: string | null;
      readonly initialCargoVer?: string | null | undefined;
      readonly components?: ReadonlyArray<string> | undefined;
    }) => {
      const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-ci-rust-"));
      try {
        const fakeBin = NodePath.join(tmp, "bin");
        const stateDir = NodePath.join(tmp, "state");
        const repoDir = NodePath.join(tmp, "repo");
        NodeFS.mkdirSync(fakeBin, { recursive: true });
        NodeFS.mkdirSync(stateDir, { recursive: true });
        NodeFS.mkdirSync(repoDir, { recursive: true });
        // Directory-local override returns 1.99.1 if called without +<toolchain>, proving cwd isolation.
        NodeFS.writeFileSync(
          NodePath.join(repoDir, "rust-toolchain.toml"),
          '[toolchain]\nchannel = "1.99.1"\n',
        );
        if (opts.initialDefault) {
          NodeFS.writeFileSync(NodePath.join(stateDir, "default"), `${opts.initialDefault}\n`);
        }
        if (opts.initialRustcVer) {
          NodeFS.writeFileSync(NodePath.join(stateDir, "rustc_ver"), `${opts.initialRustcVer}\n`);
        }
        const cargoVer =
          opts.initialCargoVer === undefined ? opts.initialRustcVer : opts.initialCargoVer;
        if (cargoVer) {
          NodeFS.writeFileSync(NodePath.join(stateDir, "cargo_ver"), `${cargoVer}\n`);
        }

        const rustupShim = `#!/usr/bin/env bash
set -euo pipefail
[ "\${RUSTUP_AUTO_INSTALL:-}" = "0" ] || { echo "RUSTUP_AUTO_INSTALL must be 0" >&2; exit 9; }
state="${stateDir}"
case "\${1:-}" in
  --version) echo "rustup 1.29.3 (fake)" ;;
  toolchain) exit 0 ;;
  default)
    if [ $# -ge 2 ]; then
      echo "$2" > "$state/default"
      echo "$2" > "$state/rustc_ver"
      echo "$2" > "$state/cargo_ver"
      echo "$2" >> "$state/set_calls"
      exit 0
    fi
    if [ -f "$state/default" ]; then
      printf '%s (default)\\ninfo: extra diagnostic line\\n' "$(cat "$state/default")"
      exit 0
    fi
    exit 1
    ;;
  component)
    echo "clippy-x86_64-unknown-linux-gnu"
    echo "rustfmt-x86_64-unknown-linux-gnu"
    ;;
  *) exit 0 ;;
esac
`;
        const makeToolShim = (tool: "rustc" | "cargo", verFile: string) => `#!/usr/bin/env bash
set -euo pipefail
[ "\${RUSTUP_AUTO_INSTALL:-}" = "0" ] || { echo "RUSTUP_AUTO_INSTALL must be 0" >&2; exit 9; }
state="${stateDir}"
case "\${1:-}" in
  +1.99.1) echo "${tool} 1.99.1 (fake)" ;;
  +*)
    [ -f "$state/default" ] || exit 1
    want="+$(cat "$state/default")"
    [ "$1" = "$want" ] || { echo "unexpected toolchain arg: $1 (want $want)" >&2; exit 8; }
    [ -f "$state/${verFile}" ] || exit 1
    echo "${tool} $(cat "$state/${verFile}") (fake)"
    ;;
  *)
    # Bare invocation obeys cwd rust-toolchain.toml, so ci-rust.sh must not rely on it.
    echo "${tool} 1.99.1 (cwd-override)"
    ;;
esac
`;
        NodeFS.writeFileSync(NodePath.join(fakeBin, "rustup"), rustupShim, { mode: 0o755 });
        NodeFS.writeFileSync(NodePath.join(fakeBin, "rustc"), makeToolShim("rustc", "rustc_ver"), {
          mode: 0o755,
        });
        NodeFS.writeFileSync(NodePath.join(fakeBin, "cargo"), makeToolShim("cargo", "cargo_ver"), {
          mode: 0o755,
        });

        const res = NodeChildProcess.spawnSync(
          "bash",
          [
            scriptPath,
            "1.99.1",
            ...(opts.components ?? []),
            "rustup=1.29.3",
            "x86_64-unknown-linux-gnu=" + "a".repeat(64),
            "aarch64-unknown-linux-gnu=" + "b".repeat(64),
            "aarch64-apple-darwin=" + "c".repeat(64),
          ],
          {
            cwd: repoDir,
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
            },
          },
        );
        expect(res.status, res.stderr).toBe(0);
        const setCalls = NodeFS.existsSync(NodePath.join(stateDir, "set_calls"))
          ? NodeFS.readFileSync(NodePath.join(stateDir, "set_calls"), "utf8").trim().split("\n")
          : [];
        return {
          finalDefault: NodeFS.readFileSync(NodePath.join(stateDir, "default"), "utf8").trim(),
          setCalls,
        };
      } finally {
        NodeFS.rmSync(tmp, { recursive: true, force: true });
      }
    };

    // Older default (1.95.0 < 1.99.1) is upgraded even with rust-toolchain.toml in cwd.
    expect(
      runCase({ initialDefault: "stable-x86_64-unknown-linux-gnu", initialRustcVer: "1.95.0" }),
    ).toEqual({ finalDefault: "1.99.1", setCalls: ["1.99.1"] });
    // Equal default (1.99.1) is preserved without rewriting default.
    expect(
      runCase({ initialDefault: "1.99.1-x86_64-unknown-linux-gnu", initialRustcVer: "1.99.1" }),
    ).toEqual({ finalDefault: "1.99.1-x86_64-unknown-linux-gnu", setCalls: [] });
    // Newer default (1.101.0) is preserved without rewriting default.
    expect(
      runCase({
        initialDefault: "stable-x86_64-unknown-linux-gnu",
        initialRustcVer: "1.101.0",
        components: ["clippy", "rustfmt"],
      }),
    ).toEqual({ finalDefault: "stable-x86_64-unknown-linux-gnu", setCalls: [] });
    // Missing default is set to pinned release.
    expect(runCase({ initialDefault: null, initialRustcVer: null })).toEqual({
      finalDefault: "1.99.1",
      setCalls: ["1.99.1"],
    });
    // Broken/uninstalled default or missing/lagging cargo is upgraded.
    expect(runCase({ initialDefault: "broken-toolchain", initialRustcVer: null })).toEqual({
      finalDefault: "1.99.1",
      setCalls: ["1.99.1"],
    });
    expect(
      runCase({
        initialDefault: "custom-toolchain",
        initialRustcVer: "1.101.0",
        initialCargoVer: "1.95.0",
      }),
    ).toEqual({ finalDefault: "1.99.1", setCalls: ["1.99.1"] });
    // Nightly prereleases: newer preserved, older upgraded; 2-part non-semver falls back safely.
    expect(
      runCase({
        initialDefault: "nightly-x86_64-unknown-linux-gnu",
        initialRustcVer: "1.103.0-nightly",
      }),
    ).toEqual({ finalDefault: "nightly-x86_64-unknown-linux-gnu", setCalls: [] });
    expect(
      runCase({
        initialDefault: "nightly-x86_64-unknown-linux-gnu",
        initialRustcVer: "1.95.0-nightly",
      }),
    ).toEqual({ finalDefault: "1.99.1", setCalls: ["1.99.1"] });
    expect(runCase({ initialDefault: "weird-toolchain", initialRustcVer: "1.99" })).toEqual({
      finalDefault: "1.99.1",
      setCalls: ["1.99.1"],
    });
  });

  it("ci-go.sh verifies sha256, installs go/gofmt on the data root, and preserves host-guard shims", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const scriptPath = NodePath.join(repoRoot, "infra", "ci-host", "ci-go.sh");
    const tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ci-go-")));
    const fakeHome = NodePath.join(tmp, "home");
    const dataRoot = NodePath.join(tmp, "data");
    const stageRoot = NodePath.join(tmp, "stage");
    NodeFS.mkdirSync(NodePath.join(stageRoot, "go", "bin"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(fakeHome, ".local", "bin"), { recursive: true });
    NodeFS.mkdirSync(dataRoot, { recursive: true });

    NodeFS.writeFileSync(
      NodePath.join(stageRoot, "go", "bin", "go"),
      '#!/usr/bin/env bash\n[ -z "${GOROOT:-}" ] || { echo "GOROOT leaked: $GOROOT" >&2; exit 2; }\n[ "${GOTOOLCHAIN:-}" = local ] || { echo "GOTOOLCHAIN not local" >&2; exit 3; }\necho \'go version go1.27.5 linux/amd64\'\n',
      { mode: 0o755 },
    );
    NodeFS.writeFileSync(
      NodePath.join(stageRoot, "go", "bin", "gofmt"),
      "#!/usr/bin/env bash\nexit 0\n",
      { mode: 0o755 },
    );
    const tarPath = NodePath.join(tmp, "go1.27.5.tar.gz");
    const tarRes = NodeChildProcess.spawnSync("tar", ["-czf", tarPath, "-C", stageRoot, "go"], {
      encoding: "utf8",
    });
    expect(tarRes.status, tarRes.stderr).toBe(0);
    const tarBytes = NodeFS.readFileSync(tarPath);
    const goodSum = NodeCrypto.createHash("sha256").update(tarBytes).digest("hex");

    const server = NodeHttp.createServer((req, res) => {
      if (req.url && req.url.startsWith("/dl.google.com/go/go1.27.5.")) {
        res.writeHead(200, { "Content-Type": "application/gzip" });
        res.end(tarBytes);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected server address");
    const mirror = `http://127.0.0.1:${addr.port}`;

    const runGoScript = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
      new Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }>(
        (resolve) => {
          NodeChildProcess.execFile(
            "bash",
            [scriptPath, ...args],
            { encoding: "utf8", env },
            (err, stdout, stderr) => {
              const code =
                err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number"
                  ? ((err as unknown as { code: number }).code ?? 1)
                  : err
                    ? 1
                    : 0;
              resolve({ status: code, stdout, stderr });
            },
          );
        },
      );

    try {
      const env = {
        ...process.env,
        HOME: fakeHome,
        SHIP_QUEUE_DATA_ROOT: dataRoot,
        DEVTOOLS_INSTALL_SANDBOX: "1",
        SHIP_QUEUE_CI_MIRROR: mirror,
        GOROOT: "/nonexistent/stale-goroot",
      };
      const badRes = await runGoScript(
        [
          "1.27.5",
          `linux-x64=${"0".repeat(64)}`,
          `linux-arm64=${"0".repeat(64)}`,
          `darwin-arm64=${"0".repeat(64)}`,
        ],
        env,
      );
      expect(badRes.status).not.toBe(0);
      expect(badRes.stderr).toContain("not the pinned");

      // Place a MarsCode host-guard shim at ~/.local/bin/gofmt; ci-go.sh must keep it intact.
      const guardShim = NodePath.join(fakeHome, ".local", "bin", "gofmt");
      const guardBody = "#!/usr/bin/env bash\n# MarsCode host guard shim\nexit 0\n";
      NodeFS.writeFileSync(guardShim, guardBody, { mode: 0o755 });

      const okRes = await runGoScript(
        ["1.27.5", `linux-x64=${goodSum}`, `linux-arm64=${goodSum}`, `darwin-arm64=${goodSum}`],
        env,
      );
      expect(okRes.status, okRes.stderr).toBe(0);
      expect(okRes.stdout).toContain("installed go: go version go1.27.5");
      expect(
        NodeFS.readlinkSync(
          NodePath.join(fakeHome, ".local", "share", "ship-queue-ci", "bin", "go"),
        ),
      ).toContain("/ship-queue-ci/go/bin/go");
      expect(NodeFS.readlinkSync(NodePath.join(fakeHome, ".local", "bin", "go"))).toContain(
        "/ship-queue-ci/go/bin/go",
      );
      expect(NodeFS.readFileSync(guardShim, "utf8")).toBe(guardBody);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ci-android-sdk.sh verifies sha256, installs packages on data root, links Android/Sdk safely, and passes the catalog probe", async () => {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Linux x86_64 installer behavioral test.
    if (NodeOS.platform() !== "linux" || NodeOS.arch() !== "x64") return;
    const repoRoot = NodePath.resolve(import.meta.dirname, "../../..");
    const scriptPath = NodePath.join(repoRoot, "infra", "ci-host", "ci-android-sdk.sh");
    const catalog = JSON.parse(
      NodeFS.readFileSync(NodePath.join(repoRoot, "infra", "ci-host", "ci-hosts.json"), "utf8"),
    ) as { toolchain: Record<string, CiToolEntry> };
    const tmp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ci-android-")),
    );
    const fakeHome = NodePath.join(tmp, "home");
    const dataRoot = NodePath.join(tmp, "data");
    const fakeJdkBin = NodePath.join(fakeHome, ".local", "share", "ship-queue-ci", "jdk", "bin");
    NodeFS.mkdirSync(fakeJdkBin, { recursive: true });
    NodeFS.mkdirSync(dataRoot, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(fakeJdkBin, "java"),
      "#!/usr/bin/env bash\necho 'openjdk version \"17.0.21\"' >&2\n",
      { mode: 0o755 },
    );

    // Build a real zip archive containing cmdline-tools/bin/sdkmanager via Python zipfile.
    const zipPath = NodePath.join(tmp, "commandlinetools-linux-17093898_latest.zip");
    const zipScript = `
import os, stat, sys, zipfile
zf_path = sys.argv[1]
sdkmanager = """#!/usr/bin/env bash
set -euo pipefail
root=""
mode=""
pkgs=()
for a in "$@"; do
  case "$a" in
    --sdk_root=*) root="\${a#--sdk_root=}" ;;
    --licenses) mode="licenses" ;;
    --install) mode="install" ;;
    *) pkgs+=("$a") ;;
  esac
done
[ -n "$root" ] || exit 2
[ -n "\${JAVA_HOME:-}" ] || { echo "missing JAVA_HOME" >&2; exit 3; }
if [ "$mode" = "licenses" ]; then
  mkdir -p "$root/licenses"
  echo accepted > "$root/licenses/android-sdk-license"
  exit 0
fi
for p in "\${pkgs[@]}"; do
  case "$p" in
    platform-tools)
      mkdir -p "$root/platform-tools"
      printf '#!/usr/bin/env bash\\necho adb\\n' > "$root/platform-tools/adb"
      chmod 0755 "$root/platform-tools/adb"
      ;;
    platforms\\;android-*)
      api="\${p#platforms;android-}"
      mkdir -p "$root/platforms/android-$api"
      echo jar > "$root/platforms/android-$api/android.jar"
      ;;
    build-tools\\;*)
      ver="\${p#build-tools;}"
      mkdir -p "$root/build-tools/$ver"
      printf '#!/usr/bin/env bash\\necho aapt2\\n' > "$root/build-tools/$ver/aapt2"
      chmod 0755 "$root/build-tools/$ver/aapt2"
      ;;
  esac
done
"""
with zipfile.ZipFile(zf_path, "w") as zf:
    info = zipfile.ZipInfo("cmdline-tools/bin/sdkmanager")
    info.external_attr = (stat.S_IFREG | 0o755) << 16
    zf.writestr(info, sdkmanager)
`;
    const mkZip = NodeChildProcess.spawnSync("python3", ["-c", zipScript, zipPath], {
      encoding: "utf8",
    });
    expect(mkZip.status, mkZip.stderr).toBe(0);
    const zipBytes = NodeFS.readFileSync(zipPath);
    const goodSum = NodeCrypto.createHash("sha256").update(zipBytes).digest("hex");

    const server = NodeHttp.createServer((req, res) => {
      if (
        req.url === "/dl.google.com/android/repository/commandlinetools-linux-17093898_latest.zip"
      ) {
        res.writeHead(200, { "Content-Type": "application/zip" });
        res.end(zipBytes);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected server address");
    const mirror = `http://127.0.0.1:${addr.port}`;

    const runScript = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv) =>
      new Promise<{ readonly status: number; readonly stdout: string; readonly stderr: string }>(
        (resolve) => {
          NodeChildProcess.execFile(
            "bash",
            [scriptPath, ...args],
            { encoding: "utf8", env },
            (err, stdout, stderr) => {
              const code =
                err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number"
                  ? ((err as unknown as { code: number }).code ?? 1)
                  : err
                    ? 1
                    : 0;
              resolve({ status: code, stdout, stderr });
            },
          );
        },
      );

    try {
      const env = {
        ...process.env,
        HOME: fakeHome,
        PATH: `${fakeJdkBin}:${process.env.PATH ?? ""}`,
        SHIP_QUEUE_DATA_ROOT: dataRoot,
        DEVTOOLS_INSTALL_SANDBOX: "1",
        SHIP_QUEUE_CI_MIRROR: mirror,
      };
      const badRes = await runScript(
        ["35.0.0", "35", "17093898", `linux-x64=${"0".repeat(64)}`],
        env,
      );
      expect(badRes.status).not.toBe(0);
      expect(badRes.stderr).toContain("not the pinned");

      const okRes = await runScript(["35.0.0", "35", "17093898", `linux-x64=${goodSum}`], env);
      expect(okRes.status, okRes.stderr).toBe(0);
      expect(okRes.stdout).toContain("installed android-sdk: build-tools 35.0.0, android-35");
      expect(
        NodeFS.readlinkSync(
          NodePath.join(fakeHome, ".local", "share", "ship-queue-ci", "android-sdk"),
        ),
      ).toBe(NodePath.join(dataRoot, "ship-queue-ci", "android-sdk"));
      expect(NodeFS.readlinkSync(NodePath.join(fakeHome, "Android", "Sdk"))).toBe(
        NodePath.join(fakeHome, ".local", "share", "ship-queue-ci", "android-sdk"),
      );

      // The exact ci-hosts.json probe command passes and prints 35.0.0.
      const probeRes = NodeChildProcess.spawnSync(
        "bash",
        ["-c", catalog.toolchain["android-sdk"]!.probe],
        { encoding: "utf8", env: { ...env, ANDROID_HOME: "" } },
      );
      expect(probeRes.status, probeRes.stderr).toBe(0);
      expect(probeRes.stdout.trim()).toBe("35.0.0");

      // A real non-symlink ~/Android/Sdk directory is never replaced.
      NodeFS.rmSync(NodePath.join(fakeHome, "Android", "Sdk"));
      NodeFS.mkdirSync(NodePath.join(fakeHome, "Android", "Sdk"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(fakeHome, "Android", "Sdk", "keep.txt"), "user");
      const repeatRes = await runScript(["35.0.0", "35", "17093898", `linux-x64=${goodSum}`], env);
      expect(repeatRes.status, repeatRes.stderr).toBe(0);
      expect(NodeFS.lstatSync(NodePath.join(fakeHome, "Android", "Sdk")).isSymbolicLink()).toBe(
        false,
      );
      expect(
        NodeFS.readFileSync(NodePath.join(fakeHome, "Android", "Sdk", "keep.txt"), "utf8"),
      ).toBe("user");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      NodeFS.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

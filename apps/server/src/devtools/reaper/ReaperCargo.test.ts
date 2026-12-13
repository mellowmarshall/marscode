// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { defaultCargoRoots, reapCargo, type CargoReapOptions } from "./ReaperCargo.ts";
import {
  anyCargoRootUnderPressure,
  isPressureCargoCooldownElapsed,
} from "./ReaperCargoPressure.ts";
import { parseReaperCargoRoots, readReaperCargoRootsSync } from "./ReaperCargoPolicy.ts";

const NOW_MS = Date.parse("2030-06-01T00:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 86_400_000;
const uid = process.getuid!();
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempDir(prefix: string): string {
  const dir = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ageTree(root: string, ageMs: number): void {
  const seconds = (NOW_MS - ageMs) / 1000;
  for (const entry of NodeFS.readdirSync(root, { recursive: true, withFileTypes: true })) {
    NodeFS.lutimesSync(NodePath.join(entry.parentPath, entry.name), seconds, seconds);
  }
  NodeFS.utimesSync(root, seconds, seconds);
}

/** A real cargo layout: .rustc_info.json, debug/{deps,.fingerprint,build,incremental}, .cargo-lock. */
function makeBuildDir(root: string, name: string): string {
  const target = NodePath.join(root, name);
  const debug = NodePath.join(target, "debug");
  for (const sub of ["deps", ".fingerprint", "build/foo-1a2b", "incremental/foo-3c4d/s-x"]) {
    NodeFS.mkdirSync(NodePath.join(debug, sub), { recursive: true });
  }
  NodeFS.writeFileSync(NodePath.join(target, ".rustc_info.json"), "{}");
  NodeFS.writeFileSync(
    NodePath.join(target, "CACHEDIR.TAG"),
    "Signature: 8a477f597d28d172789f06886806bc55",
  );
  NodeFS.writeFileSync(NodePath.join(debug, ".cargo-lock"), "");
  NodeFS.writeFileSync(NodePath.join(debug, "deps", "libfoo.rlib"), Buffer.alloc(8192, 1));
  NodeFS.writeFileSync(
    NodePath.join(debug, "incremental", "foo-3c4d", "s-x", "query.bin"),
    Buffer.alloc(4096, 2),
  );
  return target;
}

function makeRust1100BuildDir(root: string, name: string, payloadBytes = 8192): string {
  const target = NodePath.join(root, name);
  const debug = NodePath.join(target, "debug");
  for (const sub of ["build/demo-crate/0000000000000001/out", "incremental/demo-0a1b2c3d/s-x"]) {
    NodeFS.mkdirSync(NodePath.join(debug, sub), { recursive: true });
  }
  NodeFS.writeFileSync(NodePath.join(target, ".rustc_info.json"), "{}");
  NodeFS.writeFileSync(
    NodePath.join(target, "CACHEDIR.TAG"),
    "Signature: 8a477f597d28d172789f06886806bc55",
  );
  NodeFS.writeFileSync(NodePath.join(debug, ".cargo-lock"), "");
  NodeFS.writeFileSync(NodePath.join(debug, ".cargo-build-lock"), "");
  NodeFS.writeFileSync(NodePath.join(debug, ".cargo-artifact-lock"), "");
  NodeFS.writeFileSync(
    NodePath.join(debug, "build", "demo-crate", "0000000000000001", "out", "demo.rlib"),
    Buffer.alloc(payloadBytes, 7),
  );
  NodeFS.writeFileSync(
    NodePath.join(debug, "incremental", "demo-0a1b2c3d", "s-x", "query.bin"),
    Buffer.alloc(4096, 8),
  );
  return target;
}

const options = (
  roots: ReadonlyArray<string>,
  home: string,
  over: Partial<CargoReapOptions> = {},
): CargoReapOptions => ({
  roots,
  uid,
  platform: HostProcess.Platform.defaultValue(),
  homeDir: home,
  env: {},
  nowMs: NOW_MS,
  dryRun: false,
  log: () => undefined,
  statFs: async () => ({ totalBytes: 1_000_000, usedBytes: 500_000, availBytes: 500_000 }),
  processScan: async () => ({ paths: new Set(["/usr/bin/unrelated"]), otherProcesses: 3 }),
  namedPaths: { homeDir: home, unitSources: [], linkDirs: [], crontab: async () => "" },
  ...over,
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("reapCargo", () => {
  it("empties a build folder unchanged for 14 days but keeps it and its .cargo-lock", async () => {
    const root = tempDir("t3-cargo-");
    const home = tempDir("t3-cargo-home-");
    const target = makeBuildDir(root, "app-target");
    ageTree(target, 20 * DAY);

    const result = await reapCargo(options([root], home));

    expect(result.build_dirs).toBe(1);
    expect(result.removed).toBe(1);
    expect(result.removed_bytes).toBeGreaterThan(0);
    expect(NodeFS.existsSync(NodePath.join(target, "debug", ".cargo-lock"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(target, ".rustc_info.json"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(target, "debug", "deps"))).toBe(false);
  });

  it("drops only incremental sessions older than 7 days in a folder built recently", async () => {
    const root = tempDir("t3-cargo-incr-");
    const home = tempDir("t3-cargo-home-");
    const target = makeBuildDir(root, "target");
    const fresh = NodePath.join(target, "debug", "incremental", "bar-9z8y");
    ageTree(target, 10 * DAY);
    NodeFS.mkdirSync(fresh);
    NodeFS.writeFileSync(NodePath.join(fresh, "q.bin"), "x");
    const recent = (NOW_MS - DAY) / 1000;
    NodeFS.utimesSync(NodePath.join(fresh, "q.bin"), recent, recent);
    NodeFS.utimesSync(fresh, recent, recent);
    NodeFS.utimesSync(NodePath.join(target, "debug", "deps", "libfoo.rlib"), recent, recent);
    const incrMtime = NodeFS.statSync(NodePath.join(target, "debug", "incremental")).mtimeMs;

    const result = await reapCargo(options([root], home));

    expect(result.removed).toBe(0);
    expect(result.incremental).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(target, "debug", "incremental", "foo-3c4d"))).toBe(
      false,
    );
    expect(NodeFS.existsSync(fresh)).toBe(true);
    const kept = NodeFS.statSync(NodePath.join(target, "debug", "incremental")).mtimeMs;
    expect(Math.abs(kept - incrMtime)).toBeLessThan(1);
  });

  it("prunes stale nested/flat build-script hashes and superseded deps in an active build folder", async () => {
    const root = tempDir("t3-cargo-active-");
    const home = tempDir("t3-cargo-home-");
    const target = makeBuildDir(root, "shared-target");
    const debug = NodePath.join(target, "debug");
    ageTree(target, 2 * DAY);

    // New Cargo build-dir layout: build/<crate>/<16-hex-hash>/ (keep 3 newest, prune older >7d)
    const nestedDirs = [
      [NodePath.join(debug, "build", "acme-cli", "0000000000000001"), 12],
      [NodePath.join(debug, "build", "acme-cli", "0000000000000002"), 10],
      [NodePath.join(debug, "build", "acme-cli", "0000000000000003"), 9],
      [NodePath.join(debug, "build", "acme-cli", "0000000000000004"), 1],
    ] as const;
    for (const [dir, ageDays] of nestedDirs) {
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "out.bin"), Buffer.alloc(4096, 3));
      ageTree(dir, ageDays * DAY);
    }

    // Flat build layout: build/<crate>-<16-hex-hash>/ (keep 4 newest for 2 host/target configs, prune older >7d)
    const flatDirs = [
      [NodePath.join(debug, "build", "z3-aaaaaaaaaaaaaaaa"), 14],
      [NodePath.join(debug, "build", "z3-bbbbbbbbbbbbbbbb"), 11],
      [NodePath.join(debug, "build", "z3-cccccccccccccccc"), 10],
      [NodePath.join(debug, "build", "z3-dddddddddddddddd"), 8],
      [NodePath.join(debug, "build", "z3-eeeeeeeeeeeeeeee"), 1],
    ] as const;
    for (const [dir, ageDays] of flatDirs) {
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "out.bin"), Buffer.alloc(4096, 4));
      ageTree(dir, ageDays * DAY);
    }

    // Deps: keep 2 newest per (stem, ext) for dual host/target feature sets; never delete single-version, unhashed, or hardlinked files.
    const depOldest = NodePath.join(debug, "deps", "libserde-1111111111111111.rlib");
    const depHost = NodePath.join(debug, "deps", "libserde-2222222222222222.rlib");
    const depTarget = NodePath.join(debug, "deps", "libserde-3333333333333333.rlib");
    const depStableOnly = NodePath.join(debug, "deps", "libstable-4444444444444444.rlib");
    const depUnhashed = NodePath.join(debug, "deps", "plain.rlib");
    const depHardlinked = NodePath.join(debug, "deps", "libserde-0000000000000000.rlib");
    for (const [file, ageDays] of [
      [depOldest, 12],
      [depHost, 10],
      [depTarget, 1],
      [depStableOnly, 30],
      [depUnhashed, 30],
      [depHardlinked, 20],
    ] as const) {
      NodeFS.writeFileSync(file, Buffer.alloc(8192, 5));
      const sec = (NOW_MS - ageDays * DAY) / 1000;
      NodeFS.utimesSync(file, sec, sec);
    }
    NodeFS.linkSync(depHardlinked, NodePath.join(debug, "uplifted-serde.rlib"));

    const result = await reapCargo(options([root], home));

    expect(result.removed).toBe(0);
    expect(result.incremental).toBe(3);
    expect(result.incremental_bytes).toBeGreaterThan(0);
    expect(NodeFS.existsSync(nestedDirs[0][0])).toBe(false);
    expect(NodeFS.existsSync(nestedDirs[1][0])).toBe(true);
    expect(NodeFS.existsSync(nestedDirs[2][0])).toBe(true);
    expect(NodeFS.existsSync(nestedDirs[3][0])).toBe(true);
    expect(NodeFS.existsSync(flatDirs[0][0])).toBe(false);
    expect(NodeFS.existsSync(flatDirs[1][0])).toBe(true);
    expect(NodeFS.existsSync(flatDirs[2][0])).toBe(true);
    expect(NodeFS.existsSync(flatDirs[3][0])).toBe(true);
    expect(NodeFS.existsSync(flatDirs[4][0])).toBe(true);
    expect(NodeFS.existsSync(depOldest)).toBe(false);
    expect(NodeFS.existsSync(depHost)).toBe(true);
    expect(NodeFS.existsSync(depTarget)).toBe(true);
    expect(NodeFS.existsSync(depStableOnly)).toBe(true);
    expect(NodeFS.existsSync(depUnhashed)).toBe(true);
    expect(NodeFS.existsSync(depHardlinked)).toBe(true);
  });

  it("skips a folder a process, a systemd unit, the crontab or a command link uses", async () => {
    const root = tempDir("t3-cargo-use-");
    const home = tempDir("t3-cargo-home-");
    const units = tempDir("t3-cargo-units-");
    const links = tempDir("t3-cargo-links-");
    const byProcess = makeBuildDir(root, "a-target");
    const byUnit = makeBuildDir(root, "b-target");
    const byCron = makeBuildDir(root, "c-target");
    const byLink = makeBuildDir(root, "d-target");
    for (const dir of [byProcess, byUnit, byCron, byLink]) ageTree(dir, 30 * DAY);
    NodeFS.mkdirSync(NodePath.join(units, "api.service.d"));
    NodeFS.writeFileSync(
      NodePath.join(units, "api.service.d", "override.conf"),
      `[Service]\nExecStart=${byUnit}/debug/api --port=9\n`,
    );
    NodeFS.symlinkSync(
      NodePath.join(byLink, "debug", "deps", "libfoo.rlib"),
      NodePath.join(links, "foo"),
    );

    const result = await reapCargo(
      options([root], home, {
        processScan: async () => ({
          paths: new Set([NodePath.join(byProcess, "debug", ".cargo-lock")]),
          otherProcesses: 5,
        }),
        namedPaths: {
          homeDir: home,
          unitSources: [{ dir: units, suffix: ".service", dropIns: true }],
          linkDirs: [links],
          crontab: async () => `0 3 * * * ${byCron}/debug/nightly\n`,
        },
      }),
    );

    expect(result.skipped_in_use).toBe(4);
    expect(result.removed).toBe(0);
    for (const dir of [byProcess, byUnit, byCron, byLink]) {
      expect(NodeFS.existsSync(NodePath.join(dir, "debug", "deps", "libfoo.rlib"))).toBe(true);
    }
  });

  it("never treats a project folder as build output, and removes nothing when it reads no process", async () => {
    const root = tempDir("t3-cargo-proj-");
    const home = tempDir("t3-cargo-home-");
    const project = makeBuildDir(root, "crate");
    NodeFS.writeFileSync(NodePath.join(project, "Cargo.toml"), '[package]\nname = "crate"\n');
    const target = makeBuildDir(root, "other-target");
    ageTree(root, 30 * DAY);

    const blind = await reapCargo(
      options([root], home, { processScan: async () => ({ paths: new Set(), otherProcesses: 0 }) }),
    );
    expect(blind.build_dirs).toBe(1);
    expect(blind.aborted_reason).toBe("read no process but this one");
    expect(NodeFS.existsSync(NodePath.join(target, "debug", "deps"))).toBe(true);

    const dry = await reapCargo(options([root], home, { dryRun: true }));
    expect(dry.removed).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(target, "debug", "deps"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(project, "debug", "deps"))).toBe(true);
  });

  it("detects, trims, and reaps Rust 1.100 build-dir layout without deps or .fingerprint", async () => {
    const root = tempDir("t3-cargo-1100-");
    const home = tempDir("t3-cargo-home-");
    const stale = makeRust1100BuildDir(root, "stale-1100");
    ageTree(stale, 20 * DAY);

    const active = makeRust1100BuildDir(root, "active-1100");
    const debug = NodePath.join(active, "debug");
    ageTree(active, 10 * DAY);
    const freshIncr = NodePath.join(debug, "incremental", "fresh-9z8y");
    NodeFS.mkdirSync(freshIncr, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(freshIncr, "q.bin"), "ok");
    for (const [hash, ageDays] of [
      ["0000000000000002", 9],
      ["0000000000000003", 8],
      ["0000000000000004", 1],
    ] as const) {
      const dir = NodePath.join(debug, "build", "demo-crate", hash);
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "out.bin"), Buffer.alloc(4096, 9));
      ageTree(dir, ageDays * DAY);
    }
    ageTree(freshIncr, DAY);

    const result = await reapCargo(options([root], home));

    expect(result.build_dirs).toBe(2);
    expect(result.removed).toBe(1);
    expect(result.incremental).toBe(2);
    expect(NodeFS.existsSync(NodePath.join(stale, ".rustc_info.json"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(stale, "debug", ".cargo-lock"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(stale, "debug", ".cargo-build-lock"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(stale, "debug", ".cargo-artifact-lock"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(debug, "build", "demo-crate", "0000000000000001"))).toBe(
      false,
    );
    expect(NodeFS.existsSync(NodePath.join(debug, "build", "demo-crate", "0000000000000004"))).toBe(
      true,
    );
    expect(NodeFS.existsSync(NodePath.join(debug, "incremental", "demo-0a1b2c3d"))).toBe(false);
    expect(NodeFS.existsSync(freshIncr)).toBe(true);
  });

  it("reaps unmanaged Cargo build directories under wt-targets while protecting managed entries", async () => {
    const root = tempDir("t3-cargo-wt-");
    const home = tempDir("t3-cargo-home-");
    const wtTargets = NodePath.join(root, "sample-repo", "wt-targets");
    NodeFS.mkdirSync(wtTargets, { recursive: true });

    const unmanaged = makeRust1100BuildDir(wtTargets, "ad-hoc-branch");
    ageTree(unmanaged, 20 * DAY);

    const managedDir = NodePath.join(wtTargets, "0123456789abcdef");
    NodeFS.mkdirSync(managedDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(managedDir, "meta.json"),
      JSON.stringify({ worktreePath: "/tmp/wt", repoName: "sample-repo", mode: "isolated" }),
    );
    const managedTarget = makeBuildDir(managedDir, "target");
    ageTree(managedDir, 30 * DAY);

    const overlayDir = NodePath.join(wtTargets, "fedcba9876543210");
    NodeFS.mkdirSync(NodePath.join(overlayDir, "work"), { recursive: true });
    const overlayUpper = makeBuildDir(overlayDir, "upper");
    ageTree(overlayDir, 30 * DAY);

    const result = await reapCargo(options([root], home));

    expect(result.build_dirs).toBe(1);
    expect(result.removed).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(unmanaged, ".rustc_info.json"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(managedTarget, ".rustc_info.json"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(overlayUpper, ".rustc_info.json"))).toBe(true);

    const deepInsideOverlay = makeBuildDir(
      NodePath.join(overlayUpper, "wasm32-unknown-unknown"),
      "nested-target",
    );
    ageTree(deepInsideOverlay, 30 * DAY);
    const directRoot = await reapCargo(
      options([NodePath.join(overlayUpper, "wasm32-unknown-unknown")], home),
    );
    expect(directRoot.build_dirs).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(deepInsideOverlay, ".rustc_info.json"))).toBe(true);
  });

  it("LRU-evicts idle Cargo targets under disk pressure while sparing recent, in-use, and above-low-water survivors", async () => {
    const root = tempDir("t3-cargo-pressure-");
    const home = tempDir("t3-cargo-home-");
    const oldest = makeRust1100BuildDir(root, "oldest-target", 65_536);
    const middle = makeRust1100BuildDir(root, "middle-target", 65_536);
    const newerIdle = makeRust1100BuildDir(root, "newer-idle-target", 65_536);
    const tooRecent = makeRust1100BuildDir(root, "active-recent-target", 65_536);
    const inUse = makeRust1100BuildDir(root, "in-use-target", 65_536);

    ageTree(oldest, 10 * HOUR);
    ageTree(middle, 6 * HOUR);
    ageTree(newerIdle, 3 * HOUR);
    ageTree(tooRecent, 20 * 60_000);
    ageTree(inUse, 12 * HOUR);

    const totalBytes = 1_000_000;
    const usedBytes = 810_000;
    const availBytes = 190_000;

    const dry = await reapCargo(
      options([root], home, {
        dryRun: true,
        pressureHighWaterPct: 80,
        pressureLowWaterPct: 70,
        pressureMinIdleMs: HOUR,
        statFs: async () => ({ totalBytes, usedBytes, availBytes }),
        processScan: async () => ({
          paths: new Set([NodePath.join(inUse, "debug", ".cargo-build-lock")]),
          otherProcesses: 4,
        }),
      }),
    );

    expect(dry.skipped_in_use).toBe(1);
    expect(dry.removed).toBe(2);
    expect(
      dry.items
        .filter((i) => i.action === "would-remove" && i.reason === "disk-pressure-lru")
        .map((i) => NodePath.basename(i.path)),
    ).toEqual(["oldest-target", "middle-target"]);
    expect(NodeFS.existsSync(NodePath.join(oldest, ".rustc_info.json"))).toBe(true);

    const live = await reapCargo(
      options([root], home, {
        dryRun: false,
        pressureHighWaterPct: 80,
        pressureLowWaterPct: 70,
        pressureMinIdleMs: HOUR,
        statFs: async () => ({ totalBytes, usedBytes, availBytes }),
        processScan: async () => ({
          paths: new Set([NodePath.join(inUse, "debug", ".cargo-build-lock")]),
          otherProcesses: 4,
        }),
      }),
    );

    expect(live.removed).toBe(2);
    expect(NodeFS.existsSync(NodePath.join(oldest, ".rustc_info.json"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(middle, ".rustc_info.json"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(newerIdle, ".rustc_info.json"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(tooRecent, ".rustc_info.json"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(inUse, ".rustc_info.json"))).toBe(true);
  });

  it("detects disk pressure using effective non-root capacity", async () => {
    const root = tempDir("t3-cargo-pressure-check-");
    expect(
      await anyCargoRootUnderPressure([root], 80, async () => ({
        totalBytes: 1_000,
        usedBytes: 760,
        availBytes: 190,
      })),
    ).toBe(true);
    expect(
      await anyCargoRootUnderPressure([root], 80, async () => ({
        totalBytes: 1_000,
        usedBytes: 700,
        availBytes: 250,
      })),
    ).toBe(false);
  });

  it("refreshes the process scan before pressure eviction and fails closed if untrusted", async () => {
    const root = tempDir("t3-cargo-pressure-race-");
    const home = tempDir("t3-cargo-home-");
    const startedMidPass = makeRust1100BuildDir(root, "started-mid-pass", 65_536);
    const stillIdle = makeRust1100BuildDir(root, "still-idle", 65_536);
    ageTree(startedMidPass, 10 * HOUR);
    ageTree(stillIdle, 6 * HOUR);

    let scanCalls = 0;
    const raceResult = await reapCargo(
      options([root], home, {
        pressureHighWaterPct: 80,
        pressureLowWaterPct: 75,
        pressureMinIdleMs: HOUR,
        statFs: async () => ({ totalBytes: 1_000_000, usedBytes: 810_000, availBytes: 190_000 }),
        processScan: async () => {
          scanCalls += 1;
          return scanCalls === 1
            ? { paths: new Set(["/usr/bin/unrelated"]), otherProcesses: 4 }
            : {
                paths: new Set([NodePath.join(startedMidPass, "debug", ".cargo-lock")]),
                otherProcesses: 4,
              };
        },
      }),
    );

    expect(scanCalls).toBe(2);
    expect(raceResult.skipped_in_use).toBe(1);
    expect(raceResult.removed).toBe(1);
    expect(NodeFS.existsSync(NodePath.join(startedMidPass, ".rustc_info.json"))).toBe(true);
    expect(NodeFS.existsSync(NodePath.join(stillIdle, ".rustc_info.json"))).toBe(false);

    const thirdIdle = makeRust1100BuildDir(root, "third-idle", 65_536);
    ageTree(thirdIdle, 8 * HOUR);
    let blindCalls = 0;
    const blindResult = await reapCargo(
      options([root], home, {
        pressureHighWaterPct: 80,
        pressureLowWaterPct: 70,
        pressureMinIdleMs: HOUR,
        statFs: async () => ({ totalBytes: 1_000_000, usedBytes: 850_000, availBytes: 150_000 }),
        processScan: async () => {
          blindCalls += 1;
          return blindCalls === 1
            ? { paths: new Set(["/usr/bin/unrelated"]), otherProcesses: 4 }
            : { paths: new Set(), otherProcesses: 0 };
        },
      }),
    );

    expect(blindCalls).toBe(2);
    expect(blindResult.removed).toBe(0);
    expect(NodeFS.existsSync(NodePath.join(thirdIdle, ".rustc_info.json"))).toBe(true);
  });

  it("enforces pressure Cargo cooldown across aborted attempts without a success stamp", () => {
    expect(
      isPressureCargoCooldownElapsed({
        nowMs: NOW_MS,
        lastAttemptMs: NOW_MS - 5_000,
        lastSuccessMs: null,
        cooldownMs: HOUR,
      }),
    ).toBe(false);
    expect(
      isPressureCargoCooldownElapsed({
        nowMs: NOW_MS,
        lastAttemptMs: NOW_MS - HOUR,
        lastSuccessMs: null,
        cooldownMs: HOUR,
      }),
    ).toBe(true);
    expect(
      isPressureCargoCooldownElapsed({
        nowMs: NOW_MS,
        lastAttemptMs: null,
        lastSuccessMs: NOW_MS - 10 * 60_000,
        cooldownMs: HOUR,
      }),
    ).toBe(false);
  });
});

describe("cargo roots from the policy file", () => {
  it("reads absolute [cargo] roots and adds existing ones to the built-in roots", async () => {
    const extra = tempDir("reaper-cargo-root-");
    const policy = NodePath.join(tempDir("reaper-cargo-policy-"), "policy.toml");
    NodeFS.writeFileSync(
      policy,
      [
        "[docker]",
        'roots = ["/ignored"]',
        "[cargo]",
        `roots = ["${extra}/", "relative/target", "/", "/missing-root-x"] # host-local`,
      ].join("\n"),
    );
    expect(readReaperCargoRootsSync(policy)).toEqual([extra, "/missing-root-x"]);
    expect(parseReaperCargoRoots("[docker]\nkeep_labels = []\n")).toEqual([]);
    expect(readReaperCargoRootsSync(NodePath.join(extra, "absent.toml"))).toEqual([]);
    const home = tempDir("reaper-cargo-home-");
    const roots = await defaultCargoRoots(home, {}, readReaperCargoRootsSync(policy));
    expect(roots).toContain(extra);
    expect(roots).not.toContain("/missing-root-x");
  });
});

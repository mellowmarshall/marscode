// @effect-diagnostics nodeBuiltinImport:off - Real behavioral tests for sq_pins.json validation, extraction, digests, and Renovate rules.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPinPackageRules,
  buildRenovateCustomManagers,
  computePinDigests,
  extractCurrentPinValue,
  extractPinVersions,
  loadPinsSpec,
  reconcileDeclaredPins,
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

    const sccachePin = spec.pins.find((p) => p.name === "sccache");
    expect(sccachePin).toBeDefined();
    expect(sccachePin?.depName).toBe("mozilla/sccache");

    const versitygwPin = spec.pins.find((p) => p.name === "versitygw");
    expect(versitygwPin).toBeDefined();
    expect(versitygwPin?.depName).toBe("versity/versitygw");

    const catalogText = NodeFS.readFileSync(
      NodePath.join(repoRoot, "infra", "ci-host", "ci-hosts.json"),
      "utf8",
    );
    const sccacheInstall = (
      JSON.parse(catalogText) as { toolchain: Record<string, { install: string }> }
    ).toolchain.sccache!.install;
    const sccachePinned = extractCurrentPinValue(catalogText, sccachePin!);
    expect(sccachePinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(sccacheInstall).toContain(`ci-sccache.sh" ${sccachePinned} `);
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
    expect(forDep("astral-sh/uv")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ matchUpdateTypes: ["major"], enabled: false }),
        expect.objectContaining({
          matchCurrentVersion: "/^v?0\\./",
          matchUpdateTypes: ["minor"],
          enabled: false,
        }),
      ]),
    );
    expect(forDep("astral-sh/uv")).toEqual(
      expect.arrayContaining([expect.objectContaining({ separateMinorPatch: true })]),
    );
    const ffmpegPin = spec.pins.find((pin) => pin.depName === "BtbN/FFmpeg-Builds")!;
    const ffmpeg = forDep("BtbN/FFmpeg-Builds");
    expect(ffmpeg.some((r) => r.enabled === false)).toBe(false);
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
});

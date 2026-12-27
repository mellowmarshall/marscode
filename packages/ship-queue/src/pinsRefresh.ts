// oxlint-disable effecttsgo/node-builtin-import -- Rewrites moved CI host tool pins (versions, derived values, vendor SHA-256 sums, and manifest floors) atomically.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { CiToolEntry } from "./ciHosts.ts";
import { validateCatalogFloorParity } from "./ciToolVersion.ts";
import {
  extractCurrentPinValue,
  loadPinsSpec,
  type PinKeySet,
  type PinSpecEntry,
  type PinsSpec,
} from "./pins.ts";
import { fetchPinRelease, type PinReleaseData, type PinVendorOptions } from "./pinsVendor.ts";

const CI_HOSTS_REL = "infra/ci-host/ci-hosts.json";
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const VERSION_NUM_RE = /[0-9]+(?:\.[0-9]+)*/;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitLinesKeepEndings(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

function assertMonthEnd(value: string): void {
  const parts = value
    .split("-")
    .slice(0, 3)
    .map((n) => Number.parseInt(n, 10));
  const [year, month, day] = parts;
  if (!year || !month || !day || month < 1 || month > 12) {
    throw new Error(`${value} is not a YYYY-MM-DD-HH-MM month-end date`);
  }
  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lastDay = month === 2 ? (isLeap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  if (day !== lastDay) {
    throw new Error(
      `${value} is not the last day of its month (only month-end autobuilds are kept)`,
    );
  }
}

function lineSelector(pin: PinSpecEntry, name: string): RegExp {
  if (pin.file.endsWith(".json")) {
    return new RegExp(`^\\s*"${escapeRegex(name)}": \\{`);
  }
  return new RegExp(`^\\s*"${escapeRegex(name)} [^"]*"\\) `);
}

function pinRegion(lines: ReadonlyArray<string>, pin: PinSpecEntry): number[] {
  const out: number[] = [];
  for (const name of pin.lines) {
    const sel = lineSelector(pin, name);
    const hits: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (sel.test(lines[i]!)) hits.push(i);
    }
    const want = pin.file.endsWith(".json") ? 1 : Object.keys(pin.assets).length;
    if (hits.length !== want) {
      throw new Error(`${pin.name}: ${hits.length} lines for ${name} in ${pin.file}, not ${want}`);
    }
    out.push(...hits);
  }
  return out.toSorted((a, b) => a - b);
}

function tokenSub(text: string, oldTok: string, newTok: string): string {
  const rx = new RegExp(`(?<![0-9a-f.])${escapeRegex(oldTok)}(?![0-9A-Za-z]|\\.[0-9])`, "g");
  return text.replace(rx, () => newTok);
}

function readDerivedOld(block: string, pin: PinSpecEntry): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of pin.derived ?? []) {
    const name = String(d.name);
    const rx = new RegExp(String(d.read), "g");
    const found = new Set<string>();
    for (const m of block.matchAll(rx)) {
      if (m[1] !== undefined) found.add(m[1]);
    }
    if (found.size !== 1) {
      throw new Error(
        `${pin.name}: ${name} reads ${[...found].toSorted().join(",") || "nothing"} in its lines, not one value`,
      );
    }
    out[name] = [...found][0]!;
  }
  return out;
}

function sumRegex(pin: PinSpecEntry, platform: string): RegExp {
  const writer = pin.writer as {
    kind: string;
    keys?: Record<string, string>;
    labels?: Record<string, string>;
  };
  if (writer.kind === "words") {
    const key = writer.keys?.[platform] ?? "";
    return new RegExp(`(?<![A-Za-z0-9_-])${escapeRegex(key)}=([0-9a-f]+)\\b`, "g");
  }
  if (writer.kind === "case") {
    const label = writer.labels?.[platform] ?? "";
    return new RegExp(`${escapeRegex(label)} a=[^ ;]+ sum=([0-9a-f]+)\\b`, "g");
  }
  const label = `${pin.lines[0] ?? ""} ${writer.labels?.[platform] ?? ""}`;
  return new RegExp(`"${escapeRegex(label)}"\\) echo "(\\S+) ([0-9a-f]+) `, "g");
}

function writeSums(
  block: string,
  pin: PinSpecEntry,
  sums: Readonly<Record<string, string>>,
  urls: Readonly<Record<string, string>>,
): string {
  let text = block;
  const writer = pin.writer as { kind: string; labels?: Record<string, string> };
  for (const [platform, sumVal] of Object.entries(sums)) {
    if (!HEX_SHA256_RE.test(sumVal)) {
      throw new Error(`${pin.name}: ${platform} sum ${JSON.stringify(sumVal)} is not a sha256`);
    }
    const rx = sumRegex(pin, platform);
    let count = 0;
    if (writer.kind === "fleet") {
      const label = `${pin.lines[0] ?? ""} ${writer.labels?.[platform] ?? ""}`;
      text = text.replace(rx, () => {
        count += 1;
        return `"${label}") echo "${urls[platform]} ${sumVal} `;
      });
    } else {
      text = text.replace(rx, (full, oldSum: string) => {
        count += 1;
        const idx = full.lastIndexOf(oldSum);
        return `${full.slice(0, idx)}${sumVal}${full.slice(idx + oldSum.length)}`;
      });
    }
    if (count === 0) {
      throw new Error(`${pin.name}: no place for the ${platform} sum in its lines`);
    }
  }
  return text;
}

function floorVersionFor(
  pin: PinSpecEntry,
  value: string,
  derived: Readonly<Record<string, string>>,
): string {
  const floor = pin.floor as { tools?: ReadonlyArray<string>; from?: string; pattern?: string };
  const from = floor.from ?? "value";
  let source = from === "value" ? value : derived[from];
  if (source === undefined) {
    throw new Error(`${pin.name}: its floor reads ${from}, which it does not derive`);
  }
  if (floor.pattern) {
    const m = new RegExp(floor.pattern).exec(source);
    source = m?.[1] ?? "";
  }
  const num = VERSION_NUM_RE.exec(source.replace(/^v/, ""));
  if (!num?.[0]) {
    throw new Error(`${pin.name}: no version in ${JSON.stringify(source)} for its manifest floor`);
  }
  return num[0];
}

function raisedRange(range: string, v: string): string {
  const trimmed = range.trim();
  if (trimmed === "*") return `>=${v}`;
  const terms = trimmed.split(/\s+/);
  if (terms.some((t) => /^[0-9.]+$/.test(t))) {
    throw new Error(
      `the range ${JSON.stringify(range)} is a version prefix, which refresh cannot raise to ${v}`,
    );
  }
  if (terms.some((t) => t.startsWith("="))) return range;
  const upper = terms.filter((t) => t.startsWith("<"));
  return [`>=${v}`, ...upper].join(" ");
}

function writeManifestFloors(lines: string[], pin: PinSpecEntry, version: string): void {
  const floor = pin.floor as { tools?: ReadonlyArray<string> } | undefined;
  for (const tool of floor?.tools ?? []) {
    const sel = new RegExp(`^\\s*"${escapeRegex(tool)}": \\{`);
    const hits: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (sel.test(lines[i]!)) hits.push(i);
    }
    if (hits.length !== 1) {
      throw new Error(`${CI_HOSTS_REL}: tool ${tool} has ${hits.length} lines, not one`);
    }
    const idx = hits[0]!;
    const line = lines[idx]!;
    const m = /"version": "([^"]*)"/.exec(line);
    if (!m?.[1]) {
      throw new Error(`${CI_HOSTS_REL}: tool ${tool} has no version range`);
    }
    const nextRange = raisedRange(m[1], version);
    const valStart = m.index + '"version": "'.length;
    lines[idx] = `${line.slice(0, valStart)}${nextRange}${line.slice(valStart + m[1].length)}`;
  }
}

export interface RefreshPinsOptions {
  readonly root: string;
  readonly base?: string | undefined;
  readonly specPath?: string | undefined;
  readonly spec?: PinsSpec | undefined;
  readonly names?: ReadonlySet<string> | undefined;
  readonly vendor?: PinVendorOptions | undefined;
  readonly fetchRelease?:
    | ((
        pin: PinSpecEntry,
        value: string,
        held: Readonly<Record<string, string>>,
        keys: Readonly<Record<string, PinKeySet>> | undefined,
      ) => Promise<PinReleaseData>)
    | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

export interface RefreshedPinSummary {
  readonly name: string;
  readonly oldValue: string;
  readonly newValue: string;
  readonly file: string;
}

/**
 * Rewrites every pin in `sq_pins.json` whose anchor moved since `base` (or explicitly named in
 * `names`): replaces all occurrences of the version and derived values across the pin's lines,
 * writes fresh vendor-verified platform SHA-256 sums and fleet URLs, raises manifest floors, and
 * validates `ci-hosts.json` floor parity before writing anything to disk.
 */
export async function refreshChangedPins(
  options: RefreshPinsOptions,
): Promise<ReadonlyArray<RefreshedPinSummary>> {
  const base = (options.base ?? "HEAD").trim();
  if (!base || base.startsWith("-") || /[\s\0\\]/.test(base) || base.includes("..")) {
    throw new Error(`invalid base git ref: ${JSON.stringify(options.base)}`);
  }
  const specPath =
    options.specPath ?? NodePath.join(options.root, "infra", "ci-host", "sq_pins.json");
  const spec = options.spec ?? loadPinsSpec(specPath);
  if (options.names && options.names.size > 0) {
    const known = new Set(spec.pins.map((p) => p.name));
    const unknown = [...options.names].filter((n) => !known.has(n)).toSorted();
    if (unknown.length > 0) {
      throw new Error(`unknown pin(s): ${unknown.join(", ")}`);
    }
  }
  const fetchRelease =
    options.fetchRelease ??
    ((pin, val, held, keys) => fetchPinRelease(pin, val, held, keys, options.vendor));

  const files = [...new Set([...spec.pins.map((p) => p.file), CI_HOSTS_REL])].toSorted();
  const nowTexts: Record<string, string> = {};
  const thenTexts: Record<string, string> = {};
  for (const rel of files) {
    const abs = NodePath.join(options.root, rel);
    if (!NodeFS.existsSync(abs)) continue;
    nowTexts[rel] = NodeFS.readFileSync(abs, "utf8");
    const show = NodeChildProcess.spawnSync(
      "git",
      ["-C", options.root, "show", "--end-of-options", `${base}:${rel}`],
      {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 30_000,
      },
    );
    if (show.status !== 0) {
      throw new Error(`git show ${base}:${rel} failed: ${show.stderr.trim() || show.status}`);
    }
    thenTexts[rel] = show.stdout;
  }

  const out: Record<string, string> = { ...nowTexts };
  const refreshed: RefreshedPinSummary[] = [];

  for (const pin of spec.pins) {
    if (!(pin.file in out)) continue;
    if (options.names && !options.names.has(pin.name)) continue;
    const text = out[pin.file]!;
    const value = extractCurrentPinValue(text, pin);
    const oldValue = extractCurrentPinValue(thenTexts[pin.file]!, pin);
    if (!options.names && value === oldValue) continue;
    if (pin.monthEnd) assertMonthEnd(value);

    const lines = splitLinesKeepEndings(text);
    const idx = pinRegion(lines, pin);
    let block = idx.map((i) => lines[i]!).join("");
    const olds = readDerivedOld(block, pin);
    const rel = await fetchRelease(pin, value, olds, spec.keys);

    if (oldValue !== value) {
      block = tokenSub(block, oldValue, value);
    }
    for (const [k, was] of Object.entries(olds)) {
      const next = rel.values[k];
      if (next !== undefined && was !== next) {
        block = tokenSub(block, was, next);
      }
    }
    if ((pin.writer as { kind: string }).kind !== "none") {
      block = writeSums(block, pin, rel.sums, rel.urls);
    }
    const parts = splitLinesKeepEndings(block);
    if (parts.length !== idx.length) {
      throw new Error(`${pin.name}: pin refresh changed line count`);
    }
    for (let j = 0; j < idx.length; j += 1) {
      lines[idx[j]!] = parts[j]!;
    }
    out[pin.file] = lines.join("");

    if (pin.floor && CI_HOSTS_REL in out) {
      const manifestLines = splitLinesKeepEndings(out[CI_HOSTS_REL]!);
      writeManifestFloors(manifestLines, pin, floorVersionFor(pin, value, rel.values));
      out[CI_HOSTS_REL] = manifestLines.join("");
    }

    const derivedSummary = Object.entries(olds)
      .filter(([k, was]) => rel.values[k] !== undefined && rel.values[k] !== was)
      .map(([k, was]) => `, ${k} ${was} -> ${rel.values[k]}`)
      .join("");
    options.log?.(`refreshed ${pin.name} ${oldValue} -> ${value}${derivedSummary}`);
    refreshed.push({ name: pin.name, oldValue, newValue: value, file: pin.file });
  }

  if (CI_HOSTS_REL in out && out[CI_HOSTS_REL] !== nowTexts[CI_HOSTS_REL]) {
    const parsed = JSON.parse(out[CI_HOSTS_REL]!) as {
      toolchain?: Record<string, CiToolEntry>;
    };
    const noFloor = new Set<string>();
    for (const pin of spec.pins) {
      if (pin.no_floor) {
        for (const t of pin.lines) noFloor.add(t);
      }
    }
    const floorErrs = validateCatalogFloorParity(parsed.toolchain ?? {}, noFloor);
    if (floorErrs.length > 0) {
      throw new Error(`refreshed manifest failed floor parity: ${floorErrs.join("; ")}`);
    }
  }

  for (const [rel, nextText] of Object.entries(out)) {
    if (nextText !== nowTexts[rel]) {
      const abs = NodePath.join(options.root, rel);
      const mode = NodeFS.statSync(abs).mode & 0o777;
      const tmp = `${abs}.${process.pid}.tmp`;
      try {
        NodeFS.writeFileSync(tmp, nextText, { encoding: "utf8", mode });
        NodeFS.chmodSync(tmp, mode);
        NodeFS.renameSync(tmp, abs);
      } catch (err) {
        NodeFS.rmSync(tmp, { force: true });
        throw err;
      }
    }
  }
  return refreshed;
}

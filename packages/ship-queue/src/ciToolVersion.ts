// Toolchain version range evaluation, tool check state, and host lack computation.
import type { CiHostsManifest, CiToolEntry } from "./ciHosts.ts";

const TERM_RE_SRC = "(>=|<=|>|<|=)?[0-9]+(\\.[0-9]+)*";
export const VERSION_RANGE_RE = new RegExp(`^(\\*|${TERM_RE_SRC}( +${TERM_RE_SRC})*)$`);
const VERSION_NUM_RE = /^[0-9]+(\.[0-9]+)*$/;
const VERSION_TERM_RE = /^(>=|<=|>|<|=)?(.*)$/;

export type ToolCheckState =
  | "ok"
  | "missing"
  | "needs-root"
  | "optional"
  | "not-for-host"
  | "unknown";

function versionParts(v: string): number[] {
  return v.split(".").map((n) => Number.parseInt(n, 10));
}

export function compareVersions(a: string, b: string): number {
  const ka = versionParts(a);
  const kb = versionParts(b);
  const len = Math.max(ka.length, kb.length);
  for (let i = 0; i < len; i += 1) {
    const va = ka[i] ?? 0;
    const vb = kb[i] ?? 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

export function versionMatchesRange(version: string, range: string): boolean {
  if (range === "*") return version !== "missing";
  if (!VERSION_NUM_RE.test(version)) return false;
  for (const term of range.split(/\s+/)) {
    if (!term) continue;
    const match = VERSION_TERM_RE.exec(term);
    if (!match) return false;
    const op = match[1];
    const target = match[2] ?? "";
    const cmp = compareVersions(version, target);
    if (!op) {
      const targetParts = versionParts(target);
      const actualParts = versionParts(version);
      for (let i = 0; i < targetParts.length; i += 1) {
        if ((actualParts[i] ?? 0) !== targetParts[i]) return false;
      }
      continue;
    }
    if (
      (op === ">=" && cmp < 0) ||
      (op === ">" && cmp <= 0) ||
      (op === "<=" && cmp > 0) ||
      (op === "<" && cmp >= 0) ||
      (op === "=" && cmp !== 0)
    ) {
      return false;
    }
  }
  return true;
}

const TOOL_ARCH_ALIASES: Readonly<Record<string, string>> = {
  arm64: "aarch64",
  amd64: "x86_64",
  x64: "x86_64",
};

function canonicalToolArch(raw: string | undefined): string {
  const lowered = (raw ?? "").trim().toLowerCase();
  return TOOL_ARCH_ALIASES[lowered] ?? lowered;
}

export function isToolOutOfScope(
  tool: CiToolEntry,
  hostOs: string | undefined,
  hostArch?: string | undefined,
): boolean {
  if (hostOs && tool.os && tool.os.length > 0 && !tool.os.includes(hostOs)) return true;
  const arch = canonicalToolArch(hostArch);
  if (arch && tool.arch && tool.arch.length > 0 && !tool.arch.includes(arch)) return true;
  return false;
}

/** True when any required tool spec is out of scope for `(hostOs, hostArch)`. */
export function hasOutOfScopeTool(
  toolchain: Readonly<Record<string, CiToolEntry>>,
  requiredTools: ReadonlyArray<string>,
  hostOs: string | undefined,
  hostArch?: string | undefined,
): boolean {
  if (!hostOs && !hostArch) return false;
  for (const spec of requiredTools) {
    const parsed = parseToolSpec(spec, toolchain);
    if (!parsed.ok) continue;
    const tool = toolchain[parsed.name];
    if (tool && isToolOutOfScope(tool, hostOs, hostArch)) return true;
  }
  return false;
}

/** Filters `toolSpecs` down to specs applicable to `(hostOs, hostArch)`. */
export function filterInScopeToolSpecs(
  toolchain: Readonly<Record<string, CiToolEntry>>,
  toolSpecs: ReadonlyArray<string>,
  hostOs: string | undefined,
  hostArch?: string | undefined,
): ReadonlyArray<string> {
  return toolSpecs.filter((spec) => {
    const parsed = parseToolSpec(spec, toolchain);
    if (!parsed.ok) return true;
    const tool = toolchain[parsed.name];
    return !tool || !isToolOutOfScope(tool, hostOs, hostArch);
  });
}

/**
 * Intersects explicit `requiredArch` with per-tool `arch` constraints from `requiredTools`.
 * Returns `null` when unconstrained; an empty set means conflicting constraints (no host fits).
 */
export function effectiveRequiredArches(
  requiredArch: ReadonlyArray<string> | undefined,
  requiredTools: ReadonlyArray<string>,
  toolchain: Readonly<Record<string, CiToolEntry>>,
): ReadonlySet<string> | null {
  const explicit = (requiredArch ?? []).map(canonicalToolArch).filter(Boolean);
  let allowed: Set<string> | null = explicit.length > 0 ? new Set(explicit) : null;
  for (const spec of requiredTools) {
    const parsed = parseToolSpec(spec, toolchain);
    if (!parsed.ok) continue;
    const toolArches = toolchain[parsed.name]?.arch;
    if (!toolArches || toolArches.length === 0) continue;
    const toolSet = new Set(toolArches.map(canonicalToolArch).filter(Boolean));
    allowed =
      allowed === null ? toolSet : new Set([...allowed].filter((arch) => toolSet.has(arch)));
  }
  return allowed;
}

export function evaluateToolState(
  name: string,
  toolchain: Readonly<Record<string, CiToolEntry>>,
  probe: Readonly<Record<string, string>>,
): ToolCheckState {
  const tool = toolchain[name];
  if (!tool) return "unknown";
  if (isToolOutOfScope(tool, probe.__os, probe.__arch)) return "not-for-host";
  const value = probe[name];
  if (value === undefined) return "unknown";
  if (versionMatchesRange(value, tool.version)) return "ok";
  if (tool.optional) return "optional";
  if (tool.install) return "missing";
  const waits = (tool.needs ?? []).some((depName) => {
    const dep = toolchain[depName];
    return Boolean(dep?.install && !versionMatchesRange(probe[depName] ?? "missing", dep.version));
  });
  return waits ? "missing" : "needs-root";
}

export function parseToolSpec(
  spec: string,
  toolchain: Readonly<Record<string, CiToolEntry>>,
):
  | { readonly ok: true; readonly name: string; readonly range: string }
  | { readonly ok: false; readonly error: string } {
  const atIdx = spec.indexOf("@");
  const name = atIdx >= 0 ? spec.slice(0, atIdx) : spec;
  const range = atIdx >= 0 ? spec.slice(atIdx + 1) : "";
  const entry = toolchain[name];
  if (!entry) {
    const known = Object.keys(toolchain).toSorted().join(" ");
    return { ok: false, error: `${name} is not a tool the CI hosts declare (${known})` };
  }
  if (range && !VERSION_RANGE_RE.test(range)) {
    return {
      ok: false,
      error: `${JSON.stringify(range)} is not a version range (>=V, <V, =V, V or *)`,
    };
  }
  return { ok: true, name, range: range || entry.version };
}

export function computeHostLacks(
  manifest: CiHostsManifest,
  probe: Readonly<Record<string, string>>,
  mode: "base" | "all",
  extraSpecs: ReadonlyArray<string> = [],
): ReadonlyArray<string> {
  const want = new Map<string, string>();
  for (const [name, tool] of Object.entries(manifest.toolchain)) {
    if (mode === "all" ? !tool.optional : Boolean(tool.base)) {
      want.set(name, tool.version);
    }
  }
  const lacks: string[] = [];
  const asked = new Set<string>();
  for (const rawSpec of extraSpecs) {
    const parsed = parseToolSpec(rawSpec, manifest.toolchain);
    if (!parsed.ok) {
      lacks.push(`${rawSpec} (not in the manifest: ${parsed.error})`);
      continue;
    }
    asked.add(parsed.name);
    const prev = want.get(parsed.name);
    if (prev && prev !== parsed.range) {
      const merged = `${prev} ${parsed.range}`
        .split(/\s+/)
        .filter((t) => t && t !== "*")
        .join(" ");
      want.set(parsed.name, merged || "*");
    } else {
      want.set(parsed.name, parsed.range);
    }
  }
  const hostOs = probe.__os;
  const hostArch = canonicalToolArch(probe.__arch);
  const hostPlatform = [hostOs, hostArch].filter(Boolean).join("/");
  for (const [name, range] of want) {
    const tool = manifest.toolchain[name];
    if (!tool) continue;
    if (isToolOutOfScope(tool, hostOs, hostArch)) {
      if (asked.has(name)) lacks.push(`${name}@${range} (not on ${hostPlatform || "host"})`);
      continue;
    }
    const have = probe[name] ?? "missing";
    if (!versionMatchesRange(have, range)) {
      lacks.push(`${name}@${range} (has ${have})`);
    }
  }
  return lacks;
}

/**
 * Extracts a pinned release version (`MAJOR.MINOR[.PATCH]`) from a catalog entry's `install`
 * command, covering `ci-*.sh <ver>`, `v=<ver>` / `v=n<ver>-...`, `npm install ... <pkg>@<ver>`,
 * `cargo install ... --version <ver>`, and `uv tool install ... <pkg>==<ver>`.
 */
export function extractPinnedInstallVersion(install: string | null | undefined): string | null {
  if (!install) return null;
  const scriptMatch =
    /\bci-[a-z0-9-]+\.sh["']?\s+(?:[a-z][a-z0-9-]*\s+)?([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?:[+;\s]|$)/.exec(
      install,
    );
  if (scriptMatch?.[1]) return scriptMatch[1];
  const varMatch = /(?:^|[;\s])v=["']?n?([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?:["';\-\s]|$)/.exec(install);
  if (varMatch?.[1]) return varMatch[1];
  const npmMatch =
    /\bnpm\s+install\b[^;&|\n]*\s["']?(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?:["'\s;&|]|$)/.exec(
      install,
    );
  if (npmMatch?.[1]) return npmMatch[1];
  const cargoFlagMatch =
    /\bcargo\s+install\b[^;&|\n]*\s--version(?:=|\s+)["']?=?([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?:["'\s;&|]|$)/.exec(
      install,
    );
  if (cargoFlagMatch?.[1]) return cargoFlagMatch[1];
  const cargoAtMatch =
    /\bcargo\s+install\b[^;&|\n]*\s["']?[a-z0-9._-]+@([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?:["'\s;&|]|$)/.exec(
      install,
    );
  if (cargoAtMatch?.[1]) return cargoAtMatch[1];
  const uvToolMatch =
    /\buv\s+tool\s+install\b[^;&|\n]*\s["']?[A-Za-z0-9._-]+(?:\[[A-Za-z0-9._,-]+\])?==([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?:["'\s;&|]|$)/.exec(
      install,
    );
  if (uvToolMatch?.[1]) return uvToolMatch[1];
  return null;
}

/**
 * Returns true when `range` strictly rejects every version older than `minVersion` (exact lower
 * bound via `>=`, `=`, or bare prefix term with `target >= minVersion`, never `*` or bare `>`).
 */
export function rangeEnforcesMinimum(range: string, minVersion: string): boolean {
  if (range === "*" || !VERSION_NUM_RE.test(minVersion)) return false;
  for (const term of range.split(/\s+/)) {
    if (!term) continue;
    const match = VERSION_TERM_RE.exec(term);
    if (!match) return false;
    const op = match[1];
    const target = match[2] ?? "";
    if (!VERSION_NUM_RE.test(target)) continue;
    if ((op === ">=" || op === "=" || !op) && compareVersions(target, minVersion) >= 0) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies that every catalog tool whose `install` command pins a release rejects versions older
 * than that pinned release (unless exempted in `noFloorTools`) and accepts the pinned release.
 */
export function validateCatalogFloorParity(
  toolchain: Readonly<Record<string, CiToolEntry>>,
  noFloorTools: ReadonlySet<string> = new Set(),
): ReadonlyArray<string> {
  const errors: string[] = [];
  for (const [name, entry] of Object.entries(toolchain)) {
    if (noFloorTools.has(name)) continue;
    const pinned = extractPinnedInstallVersion(entry.install);
    if (!pinned) continue;
    if (!versionMatchesRange(pinned, entry.version)) {
      errors.push(
        `tool ${name}: floor ${JSON.stringify(entry.version)} does not match its own pinned install version ${pinned}`,
      );
      continue;
    }
    if (!rangeEnforcesMinimum(entry.version, pinned)) {
      errors.push(
        `tool ${name}: floor ${JSON.stringify(entry.version)} accepts versions older than its pinned install version ${pinned}`,
      );
    }
  }
  return errors;
}

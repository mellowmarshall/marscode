// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Persistent per-repo observed CI tool/apt dependencies and dynamic manifest expansion for host sync.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { CiHostsManifest, CiToolEntry } from "./ciHosts.ts";
import { toolBinaryNames } from "./ciPathConfinement.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { repoKey } from "./jobStore.ts";

const OBSERVED_DEPS_FILE = "observed-deps.json";
const APT_TOOL_PREFIX = "apt:";

/** Strict Debian/Ubuntu binary package name (never starts with '-', zero shell metacharacters). */
const APT_PKG_RE = /^[a-z0-9][a-z0-9+.-]{1,127}$/;
const ARCH_TRIPLET_PREFIX_RE =
  /^(?:aarch64|x86_64|arm|i386|i686|riscv64|powerpc64le|s390x)-linux-gnu(?:eabi(?:hf)?)?-(.+)$/;
const VERSIONED_COMPILER_RE = /^(gcc|g\+\+|cpp|clang|clang\+\+)-[0-9]+$/;
/**
 * Excludes tooling wrappers, host-arch-specific compiler internals, distro-release-pinned runtime
 * versions, and raw SONAME-numbered shared-library packages (`libfoo5`, `libicu76`, `libssl3t64`)
 * whose package names differ across Ubuntu 24.04 and 26.04 (keeps `-dev` headers and plugin pkgs).
 */
const IGNORED_APT_PKG_RE =
  /^(?:strace|cerno|dpkg|apt|tailscale|tailscale-archive-keyring|marscode-.*|linux-.*|python3\.[0-9]+.*|libpython3\.[0-9]+.*|postgresql-[0-9]+.*|gcc-[0-9]+.*|g\+\+-[0-9]+.*|cpp-[0-9]+.*|clang-[0-9]+.*|llvm-[0-9]+.*|golang-[0-9.]+.*|openjdk-[0-9]+.*|.*-(?:aarch64|x86-64|amd64|arm64|i386|riscv64)-linux-gnu(?:eabi(?:hf)?)?)$/;
const ABI_SONAME_LIB_RE = /^lib[a-z0-9.+_-]*[0-9](?:t64)?$/;
const DOTTED_VERSIONED_PKG_RE = /[a-z]-?[0-9]+\.[0-9a-z]+/;

export interface ObservedRepoDeps {
  readonly schema: 1;
  readonly updatedAt: string;
  readonly tools: ReadonlyArray<string>;
  readonly aptPackages: ReadonlyArray<string>;
}

export interface RawObservedTracePayload {
  readonly execBins: ReadonlyArray<string>;
  readonly aptPackages: ReadonlyArray<string>;
}

export function isSafeAptPackageName(pkg: string): boolean {
  if (!APT_PKG_RE.test(pkg)) return false;
  if (IGNORED_APT_PKG_RE.test(pkg)) return false;
  if (!pkg.endsWith("-dev") && (ABI_SONAME_LIB_RE.test(pkg) || DOTTED_VERSIONED_PKG_RE.test(pkg))) {
    return false;
  }
  return true;
}

export function observedAptToolName(pkg: string): string {
  return `${APT_TOOL_PREFIX}${pkg}`;
}

export function isObservedAptToolName(toolName: string): boolean {
  return toolName.startsWith(APT_TOOL_PREFIX);
}

/** Canonical repo identifier shared by live CI (`ciSteps.ts`), `pass run`, and `repoRequirements.ts`. */
export function canonicalObservedRepoKey(
  decl: Pick<ShipDeclaration, "ghRepo" | "repo">,
  fallbackRepo: string,
): string {
  return repoKey(decl.ghRepo.trim() || fallbackRepo.trim() || decl.repo.trim());
}

function observedDepsPath(queueRoot: string, repo: string): string {
  return NodePath.join(queueRoot, "repos", repoKey(repo), OBSERVED_DEPS_FILE);
}

/** Normalizes an executed binary basename by stripping arch-triplet and GCC/Clang version suffixes. */
export function normalizeObservedBinName(binName: string): string {
  const stripped = binName.replace(ARCH_TRIPLET_PREFIX_RE, "$1");
  const verMatch = VERSIONED_COMPILER_RE.exec(stripped);
  return verMatch ? verMatch[1]! : stripped;
}

/** Extracts package names from a catalog tool's Linux `apt-get install` root command, if any. */
function extractLinuxAptPackages(entry: CiToolEntry): ReadonlyArray<string> {
  const cmd = entry.root?.linux?.trim() ?? "";
  if (!cmd.startsWith("/usr/bin/apt-get install ")) return [];
  const pkgs: string[] = [];
  for (const word of cmd.split(/\s+/).slice(2)) {
    if (!word || word.startsWith("-")) continue;
    const eq = word.indexOf("=");
    const pkg = (eq >= 0 ? word.slice(0, eq) : word).trim();
    if (APT_PKG_RE.test(pkg)) pkgs.push(pkg);
  }
  return pkgs;
}

interface CatalogObservedLookup {
  readonly binToTool: ReadonlyMap<string, string>;
  readonly aptPkgToTool: ReadonlyMap<string, string>;
  readonly allCatalogBins: ReadonlySet<string>;
}

/** Builds deterministic binary-name and apt-package reverse indexes from `ci-hosts.json` toolchain entries. */
export function buildCatalogObservedLookup(
  toolchain: Readonly<Record<string, CiToolEntry>>,
): CatalogObservedLookup {
  const binToTool = new Map<string, string>();
  const aptPkgToTool = new Map<string, string>();
  const allCatalogBins = new Set<string>();

  const entries = Object.entries(toolchain).toSorted(([aName, a], [bName, b]) => {
    const aOpt = a.optional ? 1 : 0;
    const bOpt = b.optional ? 1 : 0;
    if (aOpt !== bOpt) return aOpt - bOpt;
    return aName.localeCompare(bName);
  });

  for (const [toolName, entry] of entries) {
    if (isObservedAptToolName(toolName)) continue;
    for (const bin of toolBinaryNames(toolName, entry)) {
      allCatalogBins.add(bin);
      if (!binToTool.has(bin)) binToTool.set(bin, toolName);
    }
    for (const pkg of extractLinuxAptPackages(entry)) {
      if (!aptPkgToTool.has(pkg)) aptPkgToTool.set(pkg, toolName);
    }
  }
  return { binToTool, aptPkgToTool, allCatalogBins };
}

/** Maps raw observed binaries and apt packages into catalog tools and uncataloged apt packages. */
export function classifyObservedPayload(input: {
  readonly payload: RawObservedTracePayload;
  readonly toolchain: Readonly<Record<string, CiToolEntry>>;
}): { readonly tools: ReadonlyArray<string>; readonly aptPackages: ReadonlyArray<string> } {
  const lookup = buildCatalogObservedLookup(input.toolchain);
  const tools = new Set<string>();
  const aptPackages = new Set<string>();

  for (const rawBin of input.payload.execBins) {
    const bin = rawBin.trim();
    if (!bin) continue;
    const tool = lookup.binToTool.get(bin) ?? lookup.binToTool.get(normalizeObservedBinName(bin));
    if (tool && !input.toolchain[tool]?.base) {
      tools.add(tool);
    }
  }

  for (const rawPkg of input.payload.aptPackages) {
    const pkg = rawPkg.trim().split(":")[0] ?? "";
    if (!pkg) continue;
    const catalogTool = lookup.aptPkgToTool.get(pkg);
    if (catalogTool) {
      if (!input.toolchain[catalogTool]?.base) tools.add(catalogTool);
      continue;
    }
    if (isSafeAptPackageName(pkg)) {
      aptPackages.add(pkg);
    }
  }

  return {
    tools: [...tools].toSorted(),
    aptPackages: [...aptPackages].toSorted(),
  };
}

function parseObservedRepoDepsJson(raw: unknown): ObservedRepoDeps | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.schema !== 1) return null;
  const rawTools = Array.isArray(rec.tools) ? rec.tools : [];
  const rawApts = Array.isArray(rec.aptPackages) ? rec.aptPackages : [];
  const tools = [
    ...new Set(
      rawTools
        .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        .map((t) => t.trim()),
    ),
  ].toSorted();
  const aptPackages = [
    ...new Set(
      rawApts
        .filter((p): p is string => typeof p === "string")
        .map((p) => p.trim())
        .filter(isSafeAptPackageName),
    ),
  ].toSorted();
  return {
    schema: 1,
    updatedAt: typeof rec.updatedAt === "string" ? rec.updatedAt : "",
    tools,
    aptPackages,
  };
}

function writeObservedDepsAtomic(filePath: string, next: ObservedRepoDeps): void {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  NodeFS.renameSync(tmp, filePath);
}

/** Reads `<queueRoot>/repos/<repoKey>/observed-deps.json`, returning `null` if absent or unreadable. */
export function readObservedRepoDeps(queueRoot: string, repo: string): ObservedRepoDeps | null {
  const filePath = observedDepsPath(queueRoot, repo);
  if (!NodeFS.existsSync(filePath)) return null;
  try {
    return parseObservedRepoDepsJson(JSON.parse(NodeFS.readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}

/** Append-only atomic merge into `<queueRoot>/repos/<repoKey>/observed-deps.json`. */
export function mergeObservedRepoDeps(input: {
  readonly queueRoot: string;
  readonly repo: string;
  readonly tools: ReadonlyArray<string>;
  readonly aptPackages: ReadonlyArray<string>;
  readonly nowIso?: (() => string) | undefined;
}): ObservedRepoDeps {
  const existing = readObservedRepoDeps(input.queueRoot, input.repo);
  const tools = [
    ...new Set([...(existing?.tools ?? []), ...input.tools.map((t) => t.trim()).filter(Boolean)]),
  ].toSorted();
  const aptPackages = [
    ...new Set([
      ...(existing?.aptPackages ?? []),
      ...input.aptPackages.map((p) => p.trim()).filter(isSafeAptPackageName),
    ]),
  ].toSorted();

  const unchanged =
    existing !== null &&
    existing.tools.length === tools.length &&
    existing.aptPackages.length === aptPackages.length &&
    existing.tools.every((v, i) => v === tools[i]) &&
    existing.aptPackages.every((v, i) => v === aptPackages[i]);

  if (unchanged && existing) return existing;

  const next: ObservedRepoDeps = {
    schema: 1,
    updatedAt: (input.nowIso ?? (() => new Date().toISOString()))(),
    tools,
    aptPackages,
  };
  writeObservedDepsAtomic(observedDepsPath(input.queueRoot, input.repo), next);
  return next;
}

/** Removes an observed tool or apt package from one repo (or clears the repo's observed file). */
export function pruneObservedRepoDepsEntry(input: {
  readonly queueRoot: string;
  readonly repo: string;
  readonly removeEntry?: string | undefined;
  readonly clearAll?: boolean | undefined;
  readonly nowIso?: (() => string) | undefined;
}): boolean {
  const filePath = observedDepsPath(input.queueRoot, input.repo);
  if (!NodeFS.existsSync(filePath)) return false;
  if (input.clearAll) {
    NodeFS.rmSync(filePath, { force: true });
    return true;
  }
  const target = input.removeEntry?.trim() ?? "";
  if (!target) return false;
  const existing = readObservedRepoDeps(input.queueRoot, input.repo);
  if (!existing) return false;
  const aptName = target.startsWith(APT_TOOL_PREFIX)
    ? target.slice(APT_TOOL_PREFIX.length)
    : target;
  const tools = existing.tools.filter((t) => t !== target);
  const aptPackages = existing.aptPackages.filter((p) => p !== aptName);
  if (
    tools.length === existing.tools.length &&
    aptPackages.length === existing.aptPackages.length
  ) {
    return false;
  }
  if (tools.length === 0 && aptPackages.length === 0) {
    NodeFS.rmSync(filePath, { force: true });
    return true;
  }
  writeObservedDepsAtomic(filePath, {
    schema: 1,
    updatedAt: (input.nowIso ?? (() => new Date().toISOString()))(),
    tools,
    aptPackages,
  });
  return true;
}

/** Reads all `<queueRoot>/repos/<repo>/observed-deps.json` records keyed by repo directory name. */
export function readAllObservedDeps(queueRoot: string): ReadonlyMap<string, ObservedRepoDeps> {
  const reposDir = NodePath.join(queueRoot, "repos");
  const out = new Map<string, ObservedRepoDeps>();
  if (!NodeFS.existsSync(reposDir)) return out;
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(reposDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const filePath = NodePath.join(reposDir, entry.name, OBSERVED_DEPS_FILE);
    if (!NodeFS.existsSync(filePath)) continue;
    try {
      const parsed = parseObservedRepoDepsJson(JSON.parse(NodeFS.readFileSync(filePath, "utf8")));
      if (parsed) out.set(entry.name, parsed);
    } catch {
      // ignore corrupted file
    }
  }
  return out;
}

/** Builds a synthetic Linux `apt:<pkg>` toolchain entry for host probing and root drift provisioning. */
function buildObservedAptToolEntry(pkg: string): CiToolEntry {
  return {
    version: "*",
    probe: `dpkg-query -W -f='\${Status}\\t\${Version}\\n' ${pkg} 2>/dev/null | awk -F '\\t' '$1 == "install ok installed" { print $2; found=1 } END { exit(found ? 0 : 1) }'`,
    install: null,
    root: { linux: `/usr/bin/apt-get install -y ${pkg}` },
    os: ["linux"],
  };
}

/**
 * Expands a `CiHostsManifest` in memory with synthetic `apt:<pkg>` entries for every uncataloged
 * Debian/Ubuntu package observed across `<queueRoot>/repos/<repo>/observed-deps.json`.
 */
export function expandManifestWithObservedDeps(
  manifest: CiHostsManifest,
  queueRoot: string,
): CiHostsManifest {
  const allObserved = readAllObservedDeps(queueRoot);
  if (allObserved.size === 0) return manifest;
  const lookup = buildCatalogObservedLookup(manifest.toolchain);
  const extraEntries: Record<string, CiToolEntry> = {};
  for (const obs of allObserved.values()) {
    for (const pkg of obs.aptPackages) {
      if (!isSafeAptPackageName(pkg)) continue;
      if (lookup.aptPkgToTool.has(pkg)) continue;
      const toolName = observedAptToolName(pkg);
      if (toolName in manifest.toolchain || toolName in extraEntries) continue;
      extraEntries[toolName] = buildObservedAptToolEntry(pkg);
    }
  }
  if (Object.keys(extraEntries).length === 0) return manifest;
  return {
    ...manifest,
    toolchain: {
      ...manifest.toolchain,
      ...extraEntries,
    },
  };
}

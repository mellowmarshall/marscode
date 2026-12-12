// oxlint-disable effecttsgo/node-builtin-import -- OSV vulnerability scanner runner, JSON parser, and base-vs-head diff helpers.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface DepVulnerabilitySummary {
  readonly id: string;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly packageName: string;
  readonly packageVersion: string;
  readonly ecosystem: string;
  readonly sourcePath: string;
  readonly maxSeverity?: string | undefined;
  readonly summary?: string | undefined;
}
import { nodeProcessRunner } from "./nodeProcess.ts";
import type { ProcessRunner } from "./types.ts";

const OSV_SCAN_TIMEOUT_MS = 60_000;

export type OsvTreeScanResult =
  | { readonly ok: true; readonly findings: ReadonlyArray<DepVulnerabilitySummary> }
  | { readonly ok: false; readonly reason: string; readonly unavailable?: boolean | undefined };

interface RawOsvGroup {
  readonly ids?: ReadonlyArray<string>;
  readonly aliases?: ReadonlyArray<string>;
  readonly max_severity?: string;
}

interface RawOsvVuln {
  readonly id?: string;
  readonly aliases?: ReadonlyArray<string>;
  readonly summary?: string;
}

interface RawOsvPackageEntry {
  readonly package?: {
    readonly name?: string;
    readonly version?: string;
    readonly ecosystem?: string;
  };
  readonly groups?: ReadonlyArray<RawOsvGroup>;
  readonly vulnerabilities?: ReadonlyArray<RawOsvVuln>;
}

interface RawOsvResult {
  readonly source?: { readonly path?: string };
  readonly packages?: ReadonlyArray<RawOsvPackageEntry>;
}

interface RawOsvReport {
  readonly results?: ReadonlyArray<RawOsvResult>;
}

function isExecutable(filePath: string): boolean {
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveOsvScannerBin(
  explicit?: string,
  homeDir: string = NodeOS.homedir(),
): string {
  const fromArg = explicit?.trim();
  if (fromArg) return fromArg;
  const fromEnv = process.env.OSV_SCANNER_BIN?.trim();
  if (fromEnv) return fromEnv;
  const candidates = [
    NodePath.join(homeDir, ".local", "bin", "osv-scanner"),
    NodePath.join(homeDir, ".local", "share", "ship-queue-ci", "bin", "osv-scanner"),
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  return "osv-scanner";
}

function normalizeSourcePath(rawPath: string, rootDir: string): string {
  if (!rawPath) return "";
  let base = rootDir;
  let target = rawPath;
  try {
    base = NodeFS.realpathSync(rootDir);
  } catch {
    // keep raw rootDir
  }
  try {
    target = NodeFS.realpathSync(rawPath);
  } catch {
    // keep raw path
  }
  const rel = NodePath.isAbsolute(target) ? NodePath.relative(base, target) : target;
  return rel.replaceAll("\\", "/");
}

export function parseOsvScannerJson(
  stdout: string,
  rootDir: string,
): ReadonlyArray<DepVulnerabilitySummary> {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed = JSON.parse(trimmed) as RawOsvReport;
  const results = Array.isArray(parsed.results) ? parsed.results : [];
  const seen = new Set<string>();
  const out: DepVulnerabilitySummary[] = [];

  for (const entry of results) {
    const sourcePath = normalizeSourcePath(entry.source?.path ?? "", rootDir);
    for (const pkg of entry.packages ?? []) {
      const packageName = pkg.package?.name?.trim() ?? "";
      const packageVersion = pkg.package?.version?.trim() ?? "";
      const ecosystem = pkg.package?.ecosystem?.trim() ?? "";
      if (!packageName) continue;

      const vulnById = new Map<string, RawOsvVuln>();
      for (const v of pkg.vulnerabilities ?? []) {
        if (v.id?.trim()) vulnById.set(v.id.trim(), v);
      }

      const groups = Array.isArray(pkg.groups) && pkg.groups.length > 0 ? pkg.groups : null;
      if (groups) {
        for (const group of groups) {
          const id = group.ids
            ?.find((s: string) => typeof s === "string" && s.trim().length > 0)
            ?.trim();
          if (!id) continue;
          const key = `${sourcePath}\0${ecosystem}\0${packageName}\0${packageVersion}\0${id}`;
          if (seen.has(key)) continue;
          seen.add(key);

          const aliasSet = new Set<string>();
          for (const candidate of [...(group.ids ?? []), ...(group.aliases ?? [])]) {
            const c = typeof candidate === "string" ? candidate.trim() : "";
            if (c && c !== id) aliasSet.add(c);
          }
          const summary = (group.ids ?? [])
            .map((gid: string) => vulnById.get(gid.trim())?.summary?.trim())
            .find((s: string | undefined): s is string => Boolean(s));
          const maxSeverity = group.max_severity?.trim() || undefined;
          const aliases = [...aliasSet].toSorted();
          out.push({
            id,
            ...(aliases.length > 0 ? { aliases } : {}),
            packageName,
            packageVersion,
            ecosystem,
            sourcePath,
            ...(maxSeverity ? { maxSeverity } : {}),
            ...(summary ? { summary } : {}),
          });
        }
      } else {
        for (const v of pkg.vulnerabilities ?? []) {
          const id = v.id?.trim() ?? "";
          if (!id) continue;
          const key = `${sourcePath}\0${ecosystem}\0${packageName}\0${packageVersion}\0${id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const aliases = (v.aliases ?? [])
            .map((a: string) => a.trim())
            .filter((a: string) => a.length > 0 && a !== id)
            .toSorted();
          const summary = v.summary?.trim() || undefined;
          out.push({
            id,
            ...(aliases.length > 0 ? { aliases } : {}),
            packageName,
            packageVersion,
            ecosystem,
            sourcePath,
            ...(summary ? { summary } : {}),
          });
        }
      }
    }
  }

  return out.toSorted(
    (a, b) =>
      a.sourcePath.localeCompare(b.sourcePath) ||
      a.packageName.localeCompare(b.packageName) ||
      a.id.localeCompare(b.id),
  );
}

export async function scanTreeWithOsv(input: {
  readonly tree: string;
  readonly run?: ProcessRunner | undefined;
  readonly osvBin?: string | undefined;
}): Promise<OsvTreeScanResult> {
  const run = input.run ?? nodeProcessRunner;
  const bin = resolveOsvScannerBin(input.osvBin);
  let res;
  try {
    res = await run({
      command: bin,
      args: [
        "scan",
        "source",
        "--format",
        "json",
        "--recursive",
        "--allow-no-lockfiles",
        "--no-call-analysis=all",
        input.tree,
      ],
      cwd: input.tree,
      timeoutMs: OSV_SCAN_TIMEOUT_MS,
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return { ok: false, unavailable: true, reason: `osv-scanner not found (${bin})` };
    }
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }

  if (res.exitCode !== 0 && res.exitCode !== 1) {
    const tail = `${res.stderr}\n${res.stdout}`.trim().split("\n").slice(-3).join(" | ");
    return {
      ok: false,
      reason: tail || `osv-scanner exited ${res.exitCode}`,
    };
  }
  try {
    const findings = parseOsvScannerJson(res.stdout, input.tree);
    return { ok: true, findings };
  } catch (err) {
    return {
      ok: false,
      reason: `osv-scanner produced invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function vulnIdentifiers(v: DepVulnerabilitySummary): ReadonlyArray<string> {
  return [v.id, ...(v.aliases ?? [])];
}

/**
 * Returns vulnerabilities in `headFindings` that were not already present on the same
 * `(sourcePath, ecosystem, packageName)` in `baseFindings` (matching across IDs and aliases).
 */
export function findIntroducedVulnerabilities(
  baseFindings: ReadonlyArray<DepVulnerabilitySummary>,
  headFindings: ReadonlyArray<DepVulnerabilitySummary>,
): ReadonlyArray<DepVulnerabilitySummary> {
  const baseKeys = new Set<string>();
  for (const v of baseFindings) {
    const prefix = `${v.sourcePath}\0${v.ecosystem}\0${v.packageName}\0`;
    for (const ident of vulnIdentifiers(v)) {
      baseKeys.add(`${prefix}${ident}`);
    }
  }
  return headFindings.filter((v) => {
    const prefix = `${v.sourcePath}\0${v.ecosystem}\0${v.packageName}\0`;
    return !vulnIdentifiers(v).some((ident) => baseKeys.has(`${prefix}${ident}`));
  });
}

export function formatOsvFinding(v: DepVulnerabilitySummary): string {
  const sev = v.maxSeverity ? ` [severity ${v.maxSeverity}]` : "";
  const cve = v.aliases?.find((a) => a.startsWith("CVE-"));
  const ids = cve ? `${v.id} (${cve})` : v.id;
  const ver = v.packageVersion ? `@${v.packageVersion}` : "";
  const where = v.sourcePath ? ` in ${v.sourcePath}` : "";
  const summary = v.summary ? `: ${v.summary}` : "";
  return `${ids}${sev} ${v.packageName}${ver}${where}${summary}`;
}

/** Deterministic waiver key (`<id>@<packageName>`) for an OSV advisory finding. */
export function osvAdvisoryKey(v: DepVulnerabilitySummary): string {
  return `${v.id.trim()}@${v.packageName.trim()}`;
}

/**
 * Returns true for informational non-CVE `unmaintained` advisories (no CVSS severity and no CVE
 * alias) that should warn rather than hard-block shipping.
 */
export function isUnmaintainedOnlyAdvisory(v: DepVulnerabilitySummary): boolean {
  if (v.maxSeverity && v.maxSeverity.trim().length > 0) return false;
  if (v.id.startsWith("CVE-")) return false;
  if (v.aliases?.some((a) => a.startsWith("CVE-"))) return false;
  return /\bunmaintained\b/i.test(v.summary ?? "");
}

export function partitionOsvFindings(findings: ReadonlyArray<DepVulnerabilitySummary>): {
  readonly blocking: ReadonlyArray<DepVulnerabilitySummary>;
  readonly warnings: ReadonlyArray<DepVulnerabilitySummary>;
} {
  const blocking: DepVulnerabilitySummary[] = [];
  const warnings: DepVulnerabilitySummary[] = [];
  for (const finding of findings) {
    if (isUnmaintainedOnlyAdvisory(finding)) warnings.push(finding);
    else blocking.push(finding);
  }
  return { blocking, warnings };
}

function isOsvConfigRelPath(relPath: string): boolean {
  const base = NodePath.posix.basename(relPath.replaceAll("\\", "/"));
  return base === "osv-scanner.toml" || base === ".osv-scanner.toml";
}

/**
 * Extracts `osv-scanner.toml` / `.osv-scanner.toml` files committed at `ref` into `destTree` so
 * `osv-scanner` respects repo-committed (or owner-approved HEAD) ignore rules during temp-tree scans.
 */
export async function copyOsvConfigsIntoTree(input: {
  readonly run: ProcessRunner;
  readonly repoDir: string;
  readonly ref: string;
  readonly destTree: string;
}): Promise<ReadonlyArray<string>> {
  const ls = await input.run({
    command: "git",
    args: ["-C", input.repoDir, "ls-tree", "-r", "-z", "--name-only", input.ref],
    cwd: input.repoDir,
  });
  if (ls.exitCode !== 0) return [];
  const configPaths = ls.stdout
    .split("\0")
    .filter((p) => p.length > 0 && !p.startsWith("/") && !p.split("/").includes(".."))
    .filter(isOsvConfigRelPath)
    .toSorted();
  const copied: string[] = [];
  for (const rel of configPaths) {
    const show = await input.run({
      command: "git",
      args: ["-C", input.repoDir, "show", `${input.ref}:${rel}`],
      cwd: input.repoDir,
    });
    if (show.exitCode !== 0) continue;
    const dest = NodePath.join(input.destTree, rel);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.writeFileSync(dest, show.stdout, "utf8");
    copied.push(rel);
  }
  return copied;
}

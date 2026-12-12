// oxlint-disable effecttsgo/node-builtin-import -- Runtime binary discovery and config migration operate on local OS files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  isLegacyDevtoolsGuardShim,
  isMarsCodeGuardShim,
  type PluginCliPaths,
} from "./PluginCliCatalog.ts";

export type PluginNodeRuntime =
  | { readonly kind: "node"; readonly nodeBin: string }
  | { readonly kind: "electron"; readonly execPath: string };

const UNTRUSTED_RUNTIME_PREFIXES = [
  "/tmp/",
  "/var/tmp/",
  "/private/tmp/",
  "/private/var/tmp/",
  "/var/folders/",
  "/private/var/folders/",
  "/Volumes/",
];

function isUntrustedRuntimePath(filePath: string): boolean {
  return UNTRUSTED_RUNTIME_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = NodeFS.statSync(filePath);
    if (!stat.isFile()) return false;
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isGuardShimPath(filePath: string): boolean {
  return isMarsCodeGuardShim(filePath) || isLegacyDevtoolsGuardShim(filePath);
}

function extractRecordedRealBinary(
  shimPath: string,
  varName: string,
  homeDir: string,
): string | null {
  if (!isGuardShimPath(shimPath)) return null;
  try {
    const text = NodeFS.readFileSync(shimPath, "utf8");
    const match = new RegExp(`^${varName}='([^']+)'$`, "m").exec(text);
    const recorded = match?.[1]?.trim();
    if (!recorded || !NodePath.isAbsolute(recorded)) return null;
    if (!isExecutableFile(recorded) || isGuardShimPath(recorded)) return null;
    return resolveTrueNodeExecutable(recorded, homeDir);
  } catch {
    return null;
  }
}

export function buildEnrichedToolPath(homeDir: string, currentPath: string | undefined): string {
  const candidates = [
    ...(currentPath ? currentPath.split(":").filter(Boolean) : []),
    NodePath.join(homeDir, ".local", "bin"),
    NodePath.join(homeDir, ".local", "share", "ship-queue-ci", "node", "bin"),
    NodePath.join(homeDir, ".local", "share", "ship-queue-ci", "bin"),
    NodePath.join(homeDir, ".local", "share", "ship-queue-ci", "npm", "bin"),
    NodePath.join(homeDir, ".local", "share", "vite-plus", "bin"),
    NodePath.join(homeDir, ".vite-plus", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out.join(":");
}

function resolveTrueNodeExecutable(candidate: string, homeDir: string): string | null {
  try {
    const probe = NodeChildProcess.spawnSync(
      "/usr/bin/env",
      ["-i", "PATH=/usr/bin:/bin", `HOME=${homeDir}`, candidate, "-p", "process.execPath"],
      { encoding: "utf8", timeout: 5_000 },
    );
    if (probe.status !== 0) return null;
    const probed = probe.stdout.trim();
    if (!probed || !isExecutableFile(probed)) return null;
    const realProbed = NodeFS.realpathSync(probed);
    if (!isExecutableFile(realProbed) || isGuardShimPath(realProbed)) return null;
    if (isUntrustedRuntimePath(realProbed)) return null;
    const realCandidate = NodeFS.realpathSync(candidate);
    if (
      realCandidate === realProbed &&
      NodePath.isAbsolute(candidate) &&
      !isUntrustedRuntimePath(candidate) &&
      !isGuardShimPath(candidate)
    ) {
      return candidate;
    }
    return realProbed;
  } catch {
    return null;
  }
}

export function resolvePluginNodeRuntime(input: {
  readonly paths: PluginCliPaths;
  readonly homeDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly execPath?: string;
  readonly isElectron?: boolean;
}): PluginNodeRuntime | null {
  const recorded = extractRecordedRealBinary(
    NodePath.join(input.paths.binDir, "node"),
    "REAL_NODE",
    input.homeDir,
  );
  if (recorded !== null) {
    return { kind: "node", nodeBin: recorded };
  }

  const searchPath = buildEnrichedToolPath(input.homeDir, input.env.PATH);
  for (const dir of searchPath.split(":").filter(Boolean)) {
    const candidate = NodePath.join(dir, "node");
    if (!isExecutableFile(candidate) || isGuardShimPath(candidate)) continue;
    const resolved = resolveTrueNodeExecutable(candidate, input.homeDir);
    if (resolved !== null) {
      return { kind: "node", nodeBin: resolved };
    }
  }

  const execPath = input.execPath ?? process.execPath;
  const isElectron = input.isElectron ?? "electron" in process.versions;
  if (!isElectron && NodePath.basename(execPath).toLowerCase() === "node") {
    try {
      const real = NodeFS.realpathSync(execPath);
      if (isExecutableFile(real) && !isUntrustedRuntimePath(real)) {
        return { kind: "node", nodeBin: real };
      }
    } catch {
      return null;
    }
  }
  if (isElectron && execPath && !isUntrustedRuntimePath(execPath) && isExecutableFile(execPath)) {
    try {
      if (!isUntrustedRuntimePath(NodeFS.realpathSync(execPath))) {
        return { kind: "electron", execPath };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function resolveQueueRoot(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const fromEnv = env.SHIP_QUEUE_ROOT?.trim();
  return fromEnv || NodePath.join(homeDir, ".local", "share", "ship-queue");
}

function expandTildePath(value: string, homeDir: string): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return NodePath.join(homeDir, value.slice(2));
  return value;
}

function findFirstExecutable(candidates: ReadonlyArray<string>, fallback: string): string {
  for (const candidate of candidates) {
    if (isExecutableFile(candidate) && !isGuardShimPath(candidate)) {
      return candidate;
    }
  }
  return fallback;
}

export function migrateLegacyHostGuardsConf(
  paths: PluginCliPaths,
  homeDir: string,
  env: Readonly<Record<string, string | undefined>> = {},
): boolean {
  if (NodeFS.existsSync(paths.hostGuardsConfigPath)) return false;
  if (!NodeFS.existsSync(paths.legacyHostGuardsConfPath)) return false;

  let rawText: string;
  try {
    rawText = NodeFS.readFileSync(paths.legacyHostGuardsConfPath, "utf8");
  } catch {
    return false;
  }

  const entries = new Map<string, string>();
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key && value) entries.set(key, value);
  }

  const owner = entries.get("owner")?.toLowerCase();
  const orgsRaw = entries.get("orgs");
  const orgs = Array.from(
    new Set([
      ...(orgsRaw
        ? orgsRaw
            .split(/[:,]/)
            .map((v) => v.trim().toLowerCase())
            .filter(Boolean)
        : []),
      ...(owner ? [owner] : []),
    ]),
  );
  const exemptRepos = (entries.get("exempt_repos") ?? "")
    .split(/[:,]/)
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  const scanRoots = (entries.get("scan_roots") ?? "")
    .split(":")
    .map((v) => v.trim())
    .filter(Boolean)
    .map((v) => expandTildePath(v, homeDir));

  const config: Record<string, unknown> = {
    orgs,
    exemptRepos,
    sourceRoot: expandTildePath(entries.get("source_root") ?? "~/Dev", homeDir),
    dataRoot: expandTildePath(entries.get("data_root") ?? "~/Dev-data", homeDir),
    queueRoot: entries.get("queue_root")
      ? expandTildePath(entries.get("queue_root")!, homeDir)
      : resolveQueueRoot(homeDir, env),
    stateDir: expandTildePath(entries.get("state_dir") ?? "~/.local/state/host-guards", homeDir),
    realGit:
      entries.get("real_git") ||
      findFirstExecutable(
        ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"],
        "/usr/bin/git",
      ),
    realGh:
      entries.get("real_gh") ||
      findFirstExecutable(
        ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"],
        "/usr/bin/gh",
      ),
    ...(scanRoots.length > 0 ? { scanRoots } : {}),
  };

  NodeFS.mkdirSync(NodePath.dirname(paths.hostGuardsConfigPath), { recursive: true });
  const tmpPath = `${paths.hostGuardsConfigPath}.next.${process.pid}`;
  try {
    NodeFS.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    NodeFS.chmodSync(tmpPath, 0o600);
    NodeFS.renameSync(tmpPath, paths.hostGuardsConfigPath);
    return true;
  } catch {
    NodeFS.rmSync(tmpPath, { force: true });
    return false;
  }
}

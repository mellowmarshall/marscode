// oxlint-disable effecttsgo/node-builtin-import -- Path resolution, Rust workspace detection, and metadata store for linked worktree Cargo targets.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const SKIP_SCAN_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  ".venv",
  "venv",
  "dist",
  "build",
]);
const SAFE_NAME_RE = /[^A-Za-z0-9._-]/g;

export interface CargoWorktreeOverlayOptions {
  readonly dataRoot?: string | undefined;
  readonly runtimeDir?: string | undefined;
  readonly repoHint?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly fuseOverlayfsBin?: string | undefined;
  readonly fusermountBin?: string | undefined;
}

export interface WorktreeCargoPaths {
  readonly repoName: string;
  readonly wtHash: string;
  readonly worktreePath: string;
  readonly dataRoot: string;
  readonly repoDataDir: string;
  readonly baseTargetDir: string;
  readonly wtDir: string;
  readonly upperDir: string;
  readonly workDir: string;
  readonly fallbackTargetDir: string;
  readonly metaPath: string;
  readonly mountPath: string;
}

export interface WorktreeCargoMeta {
  readonly worktreePath: string;
  readonly repoName: string;
  readonly mountPath: string;
  readonly wtDir: string;
  readonly mode: "overlay" | "isolated";
  readonly createdAt: string;
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.trim().replace(SAFE_NAME_RE, "_");
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "repo";
}

function canonicalizeWorktreePath(worktreePath: string): string {
  const resolved = NodePath.resolve(worktreePath);
  try {
    return NodeFS.realpathSync(resolved);
  } catch {
    const parent = NodePath.dirname(resolved);
    const base = NodePath.basename(resolved);
    try {
      return NodePath.join(NodeFS.realpathSync(parent), base);
    } catch {
      return resolved;
    }
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return NodeFS.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isDirectory(dirPath: string): boolean {
  try {
    return NodeFS.lstatSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function isNonEmptyDirectory(dirPath: string): boolean {
  try {
    return NodeFS.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

export function isLinkedGitWorktreeSync(worktreePath: string): boolean {
  return isRegularFile(NodePath.join(worktreePath, ".git"));
}

/** Detects a Rust workspace at root or depth-1 subdir (e.g. `backend/Cargo.toml`, `server/Cargo.toml`). */
export function detectRustWorktree(worktreePath: string): boolean {
  if (isRegularFile(NodePath.join(worktreePath, "Cargo.toml"))) return true;
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(worktreePath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_SCAN_DIRS.has(entry.name)) continue;
    if (isRegularFile(NodePath.join(worktreePath, entry.name, "Cargo.toml"))) return true;
  }
  return false;
}

function repoNameFromGitFile(dirPath: string): string | null {
  try {
    const text = NodeFS.readFileSync(NodePath.join(dirPath, ".git"), "utf8");
    const match = text.match(/^gitdir:\s*(.+)$/m);
    if (match?.[1]) {
      const gitDir = NodePath.resolve(dirPath, match[1].trim());
      const parts = gitDir.split(NodePath.sep);
      const gitIdx = parts.lastIndexOf(".git");
      if (gitIdx > 0 && parts[gitIdx - 1]) {
        return sanitizeSegment(parts[gitIdx - 1]!);
      }
    }
  } catch {
    // Missing or regular .git directory.
  }
  return null;
}

function deriveRepoName(worktreePath: string, repoHint?: string): string {
  const fromWt = repoNameFromGitFile(worktreePath);
  if (fromWt) return fromWt;
  if (repoHint) {
    const resolvedHint = NodePath.resolve(repoHint);
    const fromHint = repoNameFromGitFile(resolvedHint);
    if (fromHint) return fromHint;
    return sanitizeSegment(NodePath.basename(resolvedHint));
  }
  return sanitizeSegment(NodePath.basename(NodePath.dirname(worktreePath)));
}

function readHostGuardsDataRoot(homeDir: string): string | null {
  try {
    const cfgPath = NodePath.join(homeDir, ".local", "lib", "marscode", "host-guards.json");
    const parsed = JSON.parse(NodeFS.readFileSync(cfgPath, "utf8")) as { dataRoot?: unknown };
    if (typeof parsed.dataRoot === "string" && parsed.dataRoot.trim().length > 0) {
      const resolved = NodePath.resolve(parsed.dataRoot.trim());
      if (isDirectory(resolved)) return resolved;
    }
  } catch {
    // Host guards config absent or unreadable.
  }
  return null;
}

export function resolveCargoDataRoot(options?: CargoWorktreeOverlayOptions): string {
  if (options?.dataRoot) return NodePath.resolve(options.dataRoot);
  const env = options?.env ?? process.env;
  const explicit = env.T3_CARGO_DATA_ROOT?.trim() || env.SHIP_QUEUE_DATA_ROOT?.trim();
  if (explicit) return NodePath.resolve(explicit);
  const homeDir = env.HOME?.trim() || NodeOS.homedir();
  const guardDataRoot = readHostGuardsDataRoot(homeDir);
  if (guardDataRoot) return guardDataRoot;
  const cacheHome = env.XDG_CACHE_HOME?.trim() || NodePath.join(homeDir, ".cache");
  return NodePath.join(cacheHome, "marscode", "cargo-worktrees");
}

export function resolveRuntimeDir(options?: CargoWorktreeOverlayOptions): string {
  if (options?.runtimeDir) return NodePath.resolve(options.runtimeDir);
  const env = options?.env ?? process.env;
  const xdgRuntime = env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntime && isDirectory(xdgRuntime)) return xdgRuntime;
  if (typeof process.getuid === "function") {
    const runUser = `/run/user/${process.getuid()}`;
    if (isDirectory(runUser)) return runUser;
  }
  return NodeOS.tmpdir();
}

export function resolveWorktreeCargoPaths(
  worktreePath: string,
  options?: CargoWorktreeOverlayOptions,
): WorktreeCargoPaths {
  const canonical = canonicalizeWorktreePath(worktreePath);
  const repoName = deriveRepoName(canonical, options?.repoHint);
  const wtHash = NodeCrypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  const dataRoot = resolveCargoDataRoot(options);
  const repoDataDir = NodePath.join(dataRoot, repoName);
  const wtDir = NodePath.join(repoDataDir, "wt-targets", wtHash);
  const runtimeDir = resolveRuntimeDir(options);
  return {
    repoName,
    wtHash,
    worktreePath: canonical,
    dataRoot,
    repoDataDir,
    baseTargetDir: NodePath.join(repoDataDir, "base-target"),
    wtDir,
    upperDir: NodePath.join(wtDir, "upper"),
    workDir: NodePath.join(wtDir, "work"),
    fallbackTargetDir: NodePath.join(wtDir, "target"),
    metaPath: NodePath.join(wtDir, "meta.json"),
    mountPath: NodePath.join(runtimeDir, "t3-cargo-overlays", repoName, wtHash),
  };
}

export function writeWorktreeCargoMeta(metaPath: string, meta: WorktreeCargoMeta): void {
  NodeFS.mkdirSync(NodePath.dirname(metaPath), { recursive: true });
  const tmp = `${metaPath}.tmp.${process.pid}`;
  NodeFS.writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`);
  NodeFS.renameSync(tmp, metaPath);
}

export function readWorktreeCargoMeta(metaPath: string): WorktreeCargoMeta | null {
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(metaPath, "utf8")) as Partial<WorktreeCargoMeta>;
    if (
      typeof parsed.worktreePath === "string" &&
      typeof parsed.mountPath === "string" &&
      typeof parsed.wtDir === "string"
    ) {
      return {
        worktreePath: parsed.worktreePath,
        repoName: typeof parsed.repoName === "string" ? parsed.repoName : "repo",
        mountPath: parsed.mountPath,
        wtDir: parsed.wtDir,
        mode: parsed.mode === "overlay" ? "overlay" : "isolated",
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
      };
    }
  } catch {
    // Missing or malformed metadata.
  }
  return null;
}

export function findWtDirByHash(
  dataRoot: string,
  wtHash: string,
): { wtDir: string; mountPath: string } | null {
  let repos: NodeFS.Dirent[];
  try {
    repos = NodeFS.readdirSync(dataRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const repo of repos) {
    if (!repo.isDirectory()) continue;
    const wtDir = NodePath.join(dataRoot, repo.name, "wt-targets", wtHash);
    if (!isDirectory(wtDir)) continue;
    const meta = readWorktreeCargoMeta(NodePath.join(wtDir, "meta.json"));
    return {
      wtDir,
      mountPath: meta?.mountPath ?? "",
    };
  }
  return null;
}

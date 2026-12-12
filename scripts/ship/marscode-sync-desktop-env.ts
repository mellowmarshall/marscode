// Pure host PATH, glibc parsing, and desktop artifact environment helpers for marscode-sync.
// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge helpers run from extracted base tree without Effect/node_modules.
import * as NodePath from "node:path";

export function parseGlibcVersionFromLdd(lddStdout: string): string | null {
  const firstLine = lddStdout.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const match = /(\d+\.\d+)\s*$/.exec(firstLine);
  return match?.[1] ?? null;
}

export function prependPathDirs(
  existingPath: string | undefined,
  preferredDirs: ReadonlyArray<string>,
): string {
  const current = (existingPath ?? "").split(":").filter(Boolean);
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const dir of [...preferredDirs, ...current]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    merged.push(dir);
  }
  return merged.join(":");
}

export function buildDesktopArtifactEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  options: {
    readonly homeDir: string;
    readonly tmpDir: string;
    readonly hostGlibcVersion: string | null;
    readonly extraPathDirs?: ReadonlyArray<string>;
  },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) env[key] = value;
  }
  // Host-level CARGO_TARGET_DIR redirects resource-monitor output away from build-desktop-artifact.ts.
  delete env.CARGO_TARGET_DIR;
  // Keep desktop artifact output pinned to <worktree>/release/.
  delete env.T3CODE_DESKTOP_OUTPUT_DIR;
  delete env.T3CODE_DESKTOP_MOCK_UPDATES;
  env.TMPDIR = options.tmpDir;
  env.VP_GIT_HOOKS = "0";
  if (!env.T3CODE_LINUX_GLIBC_CEILING && options.hostGlibcVersion) {
    env.T3CODE_LINUX_GLIBC_CEILING = options.hostGlibcVersion;
  }
  env.PATH = prependPathDirs(env.PATH, [
    ...(options.extraPathDirs ?? []),
    NodePath.join(options.homeDir, ".local", "share", "ship-queue-ci", "bin"),
    NodePath.join(options.homeDir, ".local", "share", "vite-plus", "bin"),
    NodePath.join(options.homeDir, ".vite-plus", "bin"),
    NodePath.join(options.homeDir, ".cargo", "bin"),
  ]);
  return env;
}

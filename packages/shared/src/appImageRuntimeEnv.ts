const APPIMAGE_RUNTIME_ENV_KEYS = ["APPIMAGE", "APPDIR", "ARGV0", "OWD"] as const;
const APPIMAGE_PATH_LIKE_ENV_SEPARATORS = {
  PATH: /:/,
  LD_LIBRARY_PATH: /[:;]/,
  XDG_DATA_DIRS: /:/,
  GSETTINGS_SCHEMA_DIR: /:/,
} as const;
const OWN_APPIMAGE_MOUNT_DIR_RE = /^\.mount_(?:T3-|T3Code|MarsCo).+/;

interface NormalizedPosixPath {
  readonly absolute: boolean;
  readonly parts: readonly string[];
}

function normalizePosixPath(value: string): NormalizedPosixPath {
  return {
    absolute: value.startsWith("/"),
    parts: value.split("/").filter((part) => part !== "" && part !== "."),
  };
}

function isPathSegmentUnderAppDir(
  normalized: NormalizedPosixPath,
  appDir: NormalizedPosixPath,
): boolean {
  if (
    normalized.absolute !== appDir.absolute ||
    normalized.parts.length < appDir.parts.length ||
    normalized.parts.includes("..")
  ) {
    return false;
  }
  return appDir.parts.every((part, index) => normalized.parts[index] === part);
}

function isTmpAppImageMountSegment(normalized: NormalizedPosixPath, ownOnly: boolean): boolean {
  if (
    !normalized.absolute ||
    normalized.parts.length < 2 ||
    normalized.parts.includes("..") ||
    normalized.parts[0] !== "tmp"
  ) {
    return false;
  }
  const mountDir = normalized.parts[1]!;
  if (ownOnly) return OWN_APPIMAGE_MOUNT_DIR_RE.test(mountDir);
  return mountDir.startsWith(".mount_") && mountDir.length > ".mount_".length;
}

export function stripAppImageRuntimeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const hasRuntimeKeys = env.APPIMAGE !== undefined || env.APPDIR !== undefined;
  const appDir = env.APPDIR ? normalizePosixPath(env.APPDIR) : undefined;
  const hasMountCandidate =
    !hasRuntimeKeys &&
    Object.keys(APPIMAGE_PATH_LIKE_ENV_SEPARATORS).some((key) => env[key]?.includes(".mount_"));
  if (!hasRuntimeKeys && !hasMountCandidate) return env;

  let scrubbed: NodeJS.ProcessEnv | undefined = hasRuntimeKeys ? { ...env } : undefined;
  if (scrubbed) {
    for (const key of APPIMAGE_RUNTIME_ENV_KEYS) {
      scrubbed[key] = undefined;
    }
  }

  for (const [key, separator] of Object.entries(APPIMAGE_PATH_LIKE_ENV_SEPARATORS)) {
    const value = (scrubbed ?? env)[key];
    if (value === undefined) continue;
    const segments = value.split(separator);
    const kept = segments.filter((segment) => {
      const normalized = normalizePosixPath(segment);
      if (appDir && appDir.parts.length > 0 && isPathSegmentUnderAppDir(normalized, appDir)) {
        return false;
      }
      return !isTmpAppImageMountSegment(normalized, !hasRuntimeKeys);
    });
    if (kept.length === segments.length) continue;
    scrubbed ??= { ...env };
    if (kept.length === 0) {
      scrubbed[key] = undefined;
    } else {
      scrubbed[key] = kept.length === 1 && kept[0] === "" ? ":" : kept.join(":");
    }
  }

  return scrubbed ?? env;
}

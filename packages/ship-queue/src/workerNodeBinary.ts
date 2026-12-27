// oxlint-disable effecttsgo/node-builtin-import -- Host Node/Bun executable validation and temp/AppImage path confinement for detached queue workers.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const APPIMAGE_MOUNT_RE = /^\/tmp\/\.mount_[^/]+(\/|$)/;
const TRUSTED_NODE_EXE_RE = /^(?:node|bun)(?:\.exe)?$/i;
const UNTRUSTED_TEMP_PREFIXES = [
  "/tmp",
  "/var/tmp",
  "/private/tmp",
  "/private/var/tmp",
  "/dev/shm",
  "/var/folders",
  "/private/var/folders",
] as const;

export function isUntrustedTempDir(dir: string): boolean {
  const trimmed = dir.trim();
  if (!trimmed || !NodePath.isAbsolute(trimmed)) return true;
  const normalized = NodePath.posix.normalize(trimmed);
  return UNTRUSTED_TEMP_PREFIXES.some((p) => normalized === p || normalized.startsWith(`${p}/`));
}

export function isExecutableFile(candidate: string): boolean {
  try {
    if (!NodeFS.statSync(candidate).isFile()) return false;
    NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function safeRealpath(filePath: string): string {
  try {
    return NodeFS.realpathSync(filePath);
  } catch {
    return "";
  }
}

export function isTrustedWorkerNodeExecutable(
  filePath: string | undefined,
  isExecutable: (path: string) => boolean = isExecutableFile,
  realpath: (path: string) => string = safeRealpath,
): filePath is string {
  if (!filePath || !NodePath.isAbsolute(filePath) || isUntrustedTempDir(filePath)) return false;
  if (!TRUSTED_NODE_EXE_RE.test(NodePath.basename(filePath))) return false;
  if (!isExecutable(filePath)) return false;
  let resolved = "";
  try {
    resolved = realpath(filePath);
  } catch {
    return false;
  }
  return (
    Boolean(resolved) &&
    !isUntrustedTempDir(resolved) &&
    TRUSTED_NODE_EXE_RE.test(NodePath.basename(resolved))
  );
}

/**
 * Resolves a host `node`/`bun` executable outside temporary and AppImage mounts for detached workers.
 * Inside an Electron AppImage server (`process.execPath === "/tmp/.mount_.../t3code"`), falling
 * back to `process.execPath` spawns a worker that `marscode-host-guard` rejects as untrusted.
 */
export function resolveWorkerNodeBinary(
  env: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly execPath?: string | undefined;
    readonly homeDir?: string | undefined;
    readonly isExecutable?: ((path: string) => boolean) | undefined;
    readonly realpath?: ((path: string) => string) | undefined;
  },
): string | null {
  const isExecutable = options?.isExecutable ?? isExecutableFile;
  const realpath = options?.realpath ?? safeRealpath;
  const checkTrusted = (candidate: string) =>
    isTrustedWorkerNodeExecutable(candidate, isExecutable, realpath);
  const execPath = options?.execPath ?? process.execPath;
  if (checkTrusted(execPath)) return execPath;
  const home = options?.homeDir ?? NodeOS.homedir();
  if (home) {
    const ciNode = NodePath.join(home, ".local", "share", "ship-queue-ci", "node", "bin", "node");
    if (checkTrusted(ciNode)) return ciNode;
  }
  for (const dir of (env.PATH ?? "").split(NodePath.delimiter)) {
    if (!dir || APPIMAGE_MOUNT_RE.test(dir) || isUntrustedTempDir(dir)) continue;
    const candidate = NodePath.join(dir, "node");
    if (checkTrusted(candidate)) return candidate;
  }
  for (const candidate of ["/usr/local/bin/node", "/usr/bin/node"]) {
    if (checkTrusted(candidate)) return candidate;
  }
  return null;
}

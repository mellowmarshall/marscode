// oxlint-disable effecttsgo/node-builtin-import -- Synchronous crash-safe AppImage install runs inside electron-updater's doInstall hook.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import { AppImageUpdater } from "electron-updater";

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const COPY_CHUNK_BYTES = 1024 * 1024;
const IGNORABLE_DIR_FSYNC_CODES = new Set(["EINVAL", "EROFS", "EBADF"]);
const ORPHAN_SUFFIX_RE = /^(\d+)\.[A-Za-z0-9_-]+$/;
const MAX_ORPHAN_SCAN_ENTRIES = 256;
const MAX_ORPHAN_UNLINKS = 8;
const CLOSE_INHERITED_FDS_THEN_EXEC =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

type SpawnLog = (
  cmd: string,
  args?: Array<string>,
  env?: NodeJS.ProcessEnv,
  ...rest: Array<unknown>
) => Promise<boolean>;

export interface AppImageDoInstallOptions {
  readonly isSilent: boolean;
  readonly isForceRunAfter: boolean;
  readonly isAdminRightsRequired: boolean;
}

export interface AppImageUpdaterInternals {
  readonly installerPath: string | null;
  readonly downloadedUpdateHelper?: {
    readonly file?: string | null;
    readonly downloadedFileInfo?: {
      readonly isAdminRightsRequired?: boolean;
      readonly sha512?: string;
    } | null;
    readonly getUpdateInfoFile?: () => string;
  } | null;
  readonly _logger?: {
    readonly info?: (message: string) => void;
    readonly warn?: (message: string) => void;
    readonly error?: (message: string) => void;
  } | null;
  emit: (event: string, ...args: Array<unknown>) => boolean;
  dispatchError: (error: Error) => void;
  spawnLog: SpawnLog;
  doInstall: (options: AppImageDoInstallOptions) => boolean;
}

export interface AppImageInstallFs {
  readonly accessSync: typeof NodeFS.accessSync;
  readonly closeSync: typeof NodeFS.closeSync;
  readonly fchmodSync: typeof NodeFS.fchmodSync;
  readonly fstatSync: typeof NodeFS.fstatSync;
  readonly fsyncSync: typeof NodeFS.fsyncSync;
  readonly openSync: typeof NodeFS.openSync;
  readonly opendirSync: typeof NodeFS.opendirSync;
  readonly readSync: typeof NodeFS.readSync;
  readonly renameSync: typeof NodeFS.renameSync;
  readonly rmSync: typeof NodeFS.rmSync;
  readonly statSync: typeof NodeFS.statSync;
  readonly unlinkSync: typeof NodeFS.unlinkSync;
  readonly writeSync: typeof NodeFS.writeSync;
}

export interface AppImageInstallDeps {
  readonly env?: () => NodeJS.ProcessEnv;
  readonly pid?: number;
  readonly randomSuffix?: () => string;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly fs?: Partial<AppImageInstallFs>;
  readonly execFileSync?: typeof NodeChildProcess.execFileSync;
}

export interface ReplaceAppImageInput {
  readonly appImageFile: string | undefined;
  readonly installerPath: string;
  readonly isAdminRightsRequired?: boolean;
  readonly expectedSha512?: string;
  readonly updateInfoPath?: string;
  readonly onWarn?: (message: string) => void;
}

export interface ReplaceAppImageResult {
  readonly destination: string;
  readonly filenameUpdated: boolean;
  readonly dirSynced: boolean;
}

interface PatchedAppImageUpdaterState {
  fallbackEnv: NodeJS.ProcessEnv | undefined;
  readonly originalSpawnLog: SpawnLog;
}

const patchedUpdaters = new WeakMap<object, PatchedAppImageUpdaterState>();

function resolveFs(overrides?: Partial<AppImageInstallFs>): AppImageInstallFs {
  return {
    accessSync: overrides?.accessSync ?? NodeFS.accessSync,
    closeSync: overrides?.closeSync ?? NodeFS.closeSync,
    fchmodSync: overrides?.fchmodSync ?? NodeFS.fchmodSync,
    fstatSync: overrides?.fstatSync ?? NodeFS.fstatSync,
    fsyncSync: overrides?.fsyncSync ?? NodeFS.fsyncSync,
    openSync: overrides?.openSync ?? NodeFS.openSync,
    opendirSync: overrides?.opendirSync ?? NodeFS.opendirSync,
    readSync: overrides?.readSync ?? NodeFS.readSync,
    renameSync: overrides?.renameSync ?? NodeFS.renameSync,
    rmSync: overrides?.rmSync ?? NodeFS.rmSync,
    statSync: overrides?.statSync ?? NodeFS.statSync,
    unlinkSync: overrides?.unlinkSync ?? NodeFS.unlinkSync,
    writeSync: overrides?.writeSync ?? NodeFS.writeSync,
  };
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function createUpdaterError(message: string, code: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function validateAppImageEnvPath(appImageFile: string | undefined): string {
  if (!appImageFile) {
    throw createUpdaterError("APPIMAGE env is not defined", "ERR_UPDATER_OLD_FILE_NOT_FOUND");
  }
  if (!NodePath.isAbsolute(appImageFile) || appImageFile.includes("\0")) {
    throw createUpdaterError(
      `APPIMAGE env is not a valid absolute path: "${appImageFile}"`,
      "ERR_UPDATER_OLD_FILE_NOT_FOUND",
    );
  }
  return appImageFile;
}

function resolveAppImageDestination(appImageFile: string, installerPath: string): string {
  const existingBaseName = NodePath.basename(appImageFile);
  const installerBaseName = NodePath.basename(installerPath);
  if (installerBaseName === existingBaseName || !/\d+\.\d+\.\d+/.test(existingBaseName)) {
    return appImageFile;
  }
  return NodePath.join(NodePath.dirname(appImageFile), installerBaseName);
}

function resolveTargetMode(appImageFile: string, fs: Pick<AppImageInstallFs, "statSync">): number {
  try {
    const existingMode = fs.statSync(appImageFile).mode & 0o777;
    if ((existingMode & 0o111) !== 0) {
      return existingMode | 0o700;
    }
  } catch {
    return 0o755;
  }
  return 0o755;
}

function isSameFile(
  pathA: string,
  pathB: string,
  fs: Pick<AppImageInstallFs, "statSync">,
): boolean {
  try {
    const statA = fs.statSync(pathA);
    const statB = fs.statSync(pathB);
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return NodePath.resolve(pathA) === NodePath.resolve(pathB);
  }
}

function cleanupOrphanTempFiles(
  targetDir: string,
  baseName: string,
  fs: Pick<AppImageInstallFs, "opendirSync" | "rmSync">,
  isPidAlive: (pid: number) => boolean,
): void {
  const prefix = `.${baseName}.update.`;
  let dir: NodeFS.Dir | undefined;
  try {
    dir = fs.opendirSync(targetDir);
    let scanned = 0;
    let unlinked = 0;
    while (scanned < MAX_ORPHAN_SCAN_ENTRIES && unlinked < MAX_ORPHAN_UNLINKS) {
      const entry = dir.readSync();
      if (entry === null) break;
      scanned += 1;
      const name = String(entry.name);
      if (!name.startsWith(prefix)) continue;
      const match = ORPHAN_SUFFIX_RE.exec(name.slice(prefix.length));
      if (!match?.[1]) continue;
      const pid = Number(match[1]);
      if (isPidAlive(pid)) continue;
      try {
        fs.rmSync(NodePath.join(targetDir, name), { force: true });
        unlinked += 1;
      } catch {}
    }
  } catch {
  } finally {
    if (dir) {
      try {
        dir.closeSync();
      } catch {}
    }
  }
}

export function fsyncDirSync(
  dirPath: string,
  fs: Pick<AppImageInstallFs, "openSync" | "fsyncSync" | "closeSync"> = NodeFS,
): void {
  const flags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_DIRECTORY ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(dirPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && IGNORABLE_DIR_FSYNC_CODES.has(code)) return;
    throw error;
  }
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && IGNORABLE_DIR_FSYNC_CODES.has(code)) return;
    throw error;
  } finally {
    fs.closeSync(fd);
  }
}

export function replaceAppImageAtomically(
  input: ReplaceAppImageInput,
  deps: AppImageInstallDeps = {},
): ReplaceAppImageResult {
  const fs = resolveFs(deps.fs);
  const appImageFile = validateAppImageEnvPath(input.appImageFile);
  if (!input.installerPath) {
    throw new Error("No update filepath provided, can't quit and install");
  }

  const targetDir = NodePath.dirname(appImageFile);
  const destination = resolveAppImageDestination(appImageFile, input.installerPath);

  try {
    fs.accessSync(targetDir, NodeFS.constants.W_OK | NodeFS.constants.X_OK);
  } catch (cause) {
    const message = input.isAdminRightsRequired
      ? `Cannot install AppImage update into "${targetDir}": administrator privileges required`
      : `Cannot install AppImage update into "${targetDir}": target directory is not writable`;
    throw new Error(message, { cause });
  }

  const srcFd = fs.openSync(input.installerPath, "r");
  let tmpPath = "";
  let dstFd: number | null = null;
  let renamed = false;

  try {
    const srcStat = fs.fstatSync(srcFd);
    if (!srcStat.isFile() || srcStat.size < ELF_MAGIC.length) {
      throw new Error(
        `Downloaded AppImage is not a valid non-empty regular file: ${input.installerPath}`,
      );
    }

    const header = Buffer.alloc(ELF_MAGIC.length);
    const headerBytes = fs.readSync(srcFd, header, 0, ELF_MAGIC.length, 0);
    if (headerBytes < ELF_MAGIC.length || !header.equals(ELF_MAGIC)) {
      throw new Error(`Downloaded AppImage is not a valid ELF binary: ${input.installerPath}`);
    }

    const targetMode = resolveTargetMode(appImageFile, fs);
    const pid = deps.pid ?? process.pid;
    const suffix = deps.randomSuffix?.() ?? NodeCrypto.randomBytes(6).toString("hex");
    tmpPath = NodePath.join(
      targetDir,
      `.${NodePath.basename(destination)}.update.${pid}.${suffix}`,
    );

    dstFd = fs.openSync(
      tmpPath,
      NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL,
      targetMode,
    );

    const hash = input.expectedSha512 ? NodeCrypto.createHash("sha512") : null;
    const chunk = Buffer.allocUnsafe(Math.min(COPY_CHUNK_BYTES, Math.max(srcStat.size, 4096)));
    let offset = 0;
    while (offset < srcStat.size) {
      const readLen = fs.readSync(srcFd, chunk, 0, chunk.length, offset);
      if (readLen === 0) break;
      hash?.update(chunk.subarray(0, readLen));
      let written = 0;
      while (written < readLen) {
        written += fs.writeSync(dstFd, chunk, written, readLen - written);
      }
      offset += readLen;
    }

    const trailingProbe = Buffer.allocUnsafe(1);
    if (offset !== srcStat.size || fs.readSync(srcFd, trailingProbe, 0, 1, offset) !== 0) {
      throw new Error(
        `Staged AppImage size mismatch: expected ${srcStat.size} bytes, copied ${offset} bytes`,
      );
    }

    if (hash && input.expectedSha512) {
      const actualSha512 = hash.digest("base64");
      if (actualSha512 !== input.expectedSha512) {
        throw new Error(
          `Staged AppImage sha512 mismatch: expected ${input.expectedSha512}, got ${actualSha512}`,
        );
      }
    }

    const dstStat = fs.fstatSync(dstFd);
    if (dstStat.size !== srcStat.size || dstStat.size < ELF_MAGIC.length) {
      throw new Error(
        `Staged AppImage verification failed: expected ${srcStat.size} bytes, found ${dstStat.size} bytes`,
      );
    }

    fs.fchmodSync(dstFd, targetMode);
    fs.fsyncSync(dstFd);
    fs.closeSync(dstFd);
    dstFd = null;

    fs.renameSync(tmpPath, destination);
    renamed = true;
  } catch (error) {
    if (dstFd !== null) {
      try {
        fs.closeSync(dstFd);
      } catch {}
    }
    if (tmpPath && !renamed) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {}
    }
    throw error;
  } finally {
    fs.closeSync(srcFd);
  }

  let dirSynced = false;
  try {
    fsyncDirSync(targetDir, fs);
    dirSynced = true;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    input.onWarn?.(`Post-rename directory fsync failed for "${targetDir}": ${detail}`);
  }

  const filenameUpdated = destination !== appImageFile;
  if (dirSynced) {
    if (filenameUpdated) {
      try {
        fs.unlinkSync(appImageFile);
        fsyncDirSync(targetDir, fs);
      } catch {}
    }
    if (!isSameFile(input.installerPath, destination, fs)) {
      try {
        fs.unlinkSync(input.installerPath);
      } catch {}
    }
    if (input.updateInfoPath) {
      try {
        fs.unlinkSync(input.updateInfoPath);
      } catch {}
    }
    cleanupOrphanTempFiles(
      targetDir,
      NodePath.basename(destination),
      fs,
      deps.isPidAlive ?? defaultIsPidAlive,
    );
  }

  return { destination, filenameUpdated, dirSynced };
}

export function installCrashSafeAppImageUpdater(
  updater: AppImageUpdater | AppImageUpdaterInternals,
  options: {
    readonly fallbackEnv?: NodeJS.ProcessEnv;
    readonly deps?: AppImageInstallDeps;
  } = {},
): void {
  const internals = updater as unknown as AppImageUpdaterInternals;
  const existing = patchedUpdaters.get(internals);
  if (existing) {
    if (options.fallbackEnv !== undefined) {
      existing.fallbackEnv = options.fallbackEnv;
    }
    return;
  }

  const originalSpawnLog =
    updater instanceof AppImageUpdater
      ? (AppImageUpdater.prototype as unknown as { spawnLog: SpawnLog }).spawnLog
      : internals.spawnLog;
  const state: PatchedAppImageUpdaterState = {
    fallbackEnv: options.fallbackEnv,
    originalSpawnLog,
  };
  patchedUpdaters.set(internals, state);

  internals.spawnLog = function (cmd, args = [], env, ...rest) {
    const baseEnv = env ?? state.fallbackEnv ?? options.deps?.env?.() ?? process.env;
    const cleanEnv = stripAppImageRuntimeEnv(baseEnv);
    return state.originalSpawnLog.call(
      this,
      "bash",
      ["-p", "-c", CLOSE_INHERITED_FDS_THEN_EXEC, cmd, cmd, ...args],
      cleanEnv,
      ...rest,
    );
  };

  internals.doInstall = function (installOptions) {
    const installerPath = this.installerPath;
    if (installerPath == null) {
      this.dispatchError(new Error("No update filepath provided, can't quit and install"));
      return false;
    }
    const currentEnv = options.deps?.env?.() ?? process.env;
    const updateInfoPath =
      typeof this.downloadedUpdateHelper?.getUpdateInfoFile === "function"
        ? this.downloadedUpdateHelper.getUpdateInfoFile()
        : undefined;
    const rawSha512 = this.downloadedUpdateHelper?.downloadedFileInfo?.sha512;
    const expectedSha512 =
      typeof rawSha512 === "string" && rawSha512.length > 0 ? rawSha512 : undefined;
    const result = replaceAppImageAtomically(
      {
        appImageFile: currentEnv.APPIMAGE,
        installerPath,
        isAdminRightsRequired: installOptions.isAdminRightsRequired,
        ...(expectedSha512 ? { expectedSha512 } : {}),
        ...(updateInfoPath ? { updateInfoPath } : {}),
        onWarn: (message) => this._logger?.warn?.(message),
      },
      options.deps,
    );
    if (result.filenameUpdated) {
      this.emit("appimage-filename-updated", result.destination);
    }
    const env: NodeJS.ProcessEnv = {
      ...currentEnv,
      APPIMAGE_SILENT_INSTALL: "true",
    };
    if (installOptions.isForceRunAfter) {
      void this.spawnLog(result.destination, [], env).catch((error: unknown) => {
        this._logger?.error?.(
          `Failed to relaunch updated AppImage: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    } else {
      env.APPIMAGE_EXIT_AFTER_INSTALL = "true";
      const runExecFileSync = options.deps?.execFileSync ?? NodeChildProcess.execFileSync;
      runExecFileSync(result.destination, [], { env: stripAppImageRuntimeEnv(env) });
    }
    return true;
  };
}

// oxlint-disable effecttsgo/node-builtin-import -- Replaces Squirrel.Mac for adhoc-signed generic-feed macOS builds by extracting the verified ZIP and swapping the .app bundle.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import type { MacUpdater } from "electron-updater";

import { parseAppUpdateYmlEntries } from "../updates/appUpdateYml.ts";

const CODESIGN_TIMEOUT_MS = 15_000;
const DITTO_TIMEOUT_MS = 120_000;
const PLUTIL_TIMEOUT_MS = 15_000;
const EXEC_MAX_BUFFER = 4 * 1024 * 1024;

export interface MacUpdateDownloadedEvent {
  readonly downloadedFile: string;
  readonly version: string;
}

export interface MacUpdaterInternals {
  readonly app: {
    readonly isPackaged: boolean;
    readonly appUpdateConfigPath: string;
    readonly quit: () => void;
  };
  readonly nativeUpdater?: {
    readonly emit: (event: string, ...args: Array<unknown>) => boolean;
  };
  readonly downloadedUpdateHelper?: {
    readonly file?: string | null;
  } | null;
  readonly _logger?: {
    readonly info?: (message: string) => void;
    readonly warn?: (message: string) => void;
    readonly error?: (message: string) => void;
  } | null;
  updateDownloaded: (
    zipFileInfo: unknown,
    event: MacUpdateDownloadedEvent,
  ) => Promise<Array<string>>;
  dispatchUpdateDownloaded: (event: MacUpdateDownloadedEvent) => void;
}

export interface MacAppInfoPlist {
  readonly bundleId: string;
  readonly shortVersion: string;
  readonly executable: string;
}

export interface MacZipUpdaterDeps {
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
  readonly pid?: number;
  readonly readFile?: (filePath: string) => Promise<string>;
  readonly inspectCodesign?: (appBundlePath: string) => Promise<string | null>;
  readonly extractZip?: (zipPath: string, destinationDir: string) => Promise<void>;
  readonly readInfoPlist?: (plistPath: string) => Promise<MacAppInfoPlist>;
  readonly spawnSwapper?: (args: ReadonlyArray<string>) => void;
  readonly scheduleQuit?: (fn: () => void) => void;
}

interface PendingMacDownload {
  readonly downloadedFile: string;
  readonly version: string;
}

type ExplicitFeedMode = "unset" | "inherit" | "generic" | "non-generic";

interface MacZipState {
  active: boolean;
  checkedFeedMode: ExplicitFeedMode;
  appBundlePath: string | null;
  patched: boolean;
  originalUpdateDownloaded: MacUpdaterInternals["updateDownloaded"] | null;
  installing: boolean;
  pendingDownload: PendingMacDownload | null;
}

const updaterStates = new WeakMap<object, MacZipState>();

function getOrCreateState(updater: object): MacZipState {
  let state = updaterStates.get(updater);
  if (!state) {
    state = {
      active: false,
      checkedFeedMode: "unset",
      appBundlePath: null,
      patched: false,
      originalUpdateDownloaded: null,
      installing: false,
      pendingDownload: null,
    };
    updaterStates.set(updater, state);
  }
  return state;
}

/**
 * Resolves the enclosing `<Name>.app` bundle path from `process.execPath`.
 * Rejects read-only mounted DMG (`/Volumes/...`) and App Translocation paths.
 */
export function resolveRunningMacAppBundle(execPath: string): string | null {
  if (!execPath || !execPath.startsWith("/")) return null;
  const normalized = NodePath.posix.normalize(execPath);
  if (normalized.startsWith("/Volumes/") || normalized.includes("/AppTranslocation/")) {
    return null;
  }
  const macOsDir = NodePath.posix.dirname(normalized);
  if (NodePath.posix.basename(macOsDir) !== "MacOS") return null;
  const contentsDir = NodePath.posix.dirname(macOsDir);
  if (NodePath.posix.basename(contentsDir) !== "Contents") return null;
  const appBundlePath = NodePath.posix.dirname(contentsDir);
  if (!appBundlePath.endsWith(".app") || appBundlePath === "/.app") return null;
  return appBundlePath;
}

/** Extracts the `provider:` scalar from `app-update.yml`, lowercased. */
export function parseAppUpdateProvider(rawYaml: string): string | null {
  const provider = parseAppUpdateYmlEntries(rawYaml).provider;
  return provider ? provider.toLowerCase() : null;
}

/**
 * Returns true only for adhoc-signed macOS bundles, never for Apple Developer ID signed builds.
 * Official signed builds continue using Squirrel.Mac untouched.
 */
const APPLE_CODESIGN_AUTHORITY_PATTERN =
  /^Authority=(?:Developer ID Application:|Apple Development:|Apple Distribution:|Mac Developer:|3rd Party Mac Developer Application:|Developer ID Certification Authority|Apple Worldwide Developer Relations)/m;

export function isAdhocCodesignOutput(output: string): boolean {
  if (APPLE_CODESIGN_AUTHORITY_PATTERN.test(output)) return false;
  if (/^Signature=adhoc$/m.test(output)) return true;
  return /^TeamIdentifier=not set$/m.test(output);
}

function execFileAsync(
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      command,
      [...args],
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: EXEC_MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || stdout || error.message).trim();
          reject(new Error(`${command} failed: ${detail}`));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

async function defaultInspectCodesign(appBundlePath: string): Promise<string | null> {
  try {
    const { stdout, stderr } = await execFileAsync(
      "codesign",
      ["-dv", "--verbose=2", appBundlePath],
      CODESIGN_TIMEOUT_MS,
    );
    return `${stdout}\n${stderr}`;
  } catch {
    return null;
  }
}

async function defaultExtractZip(zipPath: string, destinationDir: string): Promise<void> {
  await execFileAsync("ditto", ["-x", "-k", zipPath, destinationDir], DITTO_TIMEOUT_MS);
}

async function defaultReadInfoPlist(plistPath: string): Promise<MacAppInfoPlist> {
  const { stdout } = await execFileAsync(
    "plutil",
    ["-convert", "json", "-o", "-", plistPath],
    PLUTIL_TIMEOUT_MS,
  );
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  const bundleId =
    typeof parsed.CFBundleIdentifier === "string" ? parsed.CFBundleIdentifier.trim() : "";
  const shortVersion =
    typeof parsed.CFBundleShortVersionString === "string"
      ? parsed.CFBundleShortVersionString.trim()
      : "";
  const executable =
    typeof parsed.CFBundleExecutable === "string" ? parsed.CFBundleExecutable.trim() : "";
  return { bundleId, shortVersion, executable };
}

/**
 * Detached POSIX shell swapper passed positional arguments (no shell interpolation):
 * `$1` parent PID, `$2` target `.app`, `$3` staged `.app`, `$4` staging dir, `$5` relaunch (`1`/`0`).
 */
export const MAC_APP_SWAP_SCRIPT = [
  "set -eu",
  'PARENT_PID="$1"',
  'APP_PATH="$2"',
  'STAGED_APP="$3"',
  'STAGE_DIR="$4"',
  'RELAUNCH="$5"',
  'APP_PARENT="$(dirname "$APP_PATH")"',
  'APP_OLD="$APP_PARENT/.t3-update-prev-$$.app"',
  "WAITED=0",
  'while kill -0 "$PARENT_PID" 2>/dev/null; do',
  '  if [ "$WAITED" -ge 300 ]; then',
  '    rm -rf "$STAGE_DIR" 2>/dev/null || true',
  "    exit 1",
  "  fi",
  "  sleep 0.2",
  "  WAITED=$((WAITED + 1))",
  "done",
  "sleep 0.2",
  "trap '' HUP INT TERM",
  'rm -rf "$APP_OLD" 2>/dev/null || true',
  'if [ -e "$APP_PATH" ]; then',
  '  if ! mv "$APP_PATH" "$APP_OLD"; then',
  '    rm -rf "$STAGE_DIR" 2>/dev/null || true',
  '    if [ "$RELAUNCH" = "1" ]; then open -a "$APP_PATH" >/dev/null 2>&1 || true; fi',
  "    exit 1",
  "  fi",
  "fi",
  'if ! mv "$STAGED_APP" "$APP_PATH"; then',
  '  if [ -e "$APP_OLD" ]; then',
  '    mv "$APP_OLD" "$APP_PATH" 2>/dev/null || true',
  "  fi",
  '  rm -rf "$STAGE_DIR" 2>/dev/null || true',
  '  if [ "$RELAUNCH" = "1" ]; then open -a "$APP_PATH" >/dev/null 2>&1 || true; fi',
  "  exit 1",
  "fi",
  'rm -rf "$APP_OLD" "$STAGE_DIR" 2>/dev/null || true',
  'if [ "$RELAUNCH" = "1" ]; then',
  '  open -a "$APP_PATH" >/dev/null 2>&1 || true',
  "fi",
].join("\n");

function defaultSpawnSwapper(args: ReadonlyArray<string>): void {
  const child = NodeChildProcess.spawn("/bin/sh", ["-c", MAC_APP_SWAP_SCRIPT, "_", ...args], {
    detached: true,
    stdio: "ignore",
  });
  child.on("error", () => undefined);
  child.unref();
}

async function shouldUseMacZipUpdater(
  updater: MacUpdaterInternals,
  options: { readonly explicitGenericFeed?: boolean } = {},
  deps: MacZipUpdaterDeps = {},
): Promise<{ readonly eligible: boolean; readonly appBundlePath: string | null }> {
  const platform = deps.platform ?? HostProcess.Platform.defaultValue();
  if (platform !== "darwin" || !updater.app.isPackaged) {
    return { eligible: false, appBundlePath: null };
  }
  const appBundlePath = resolveRunningMacAppBundle(deps.execPath ?? process.execPath);
  if (!appBundlePath) {
    return { eligible: false, appBundlePath: null };
  }
  let isGenericFeed: boolean;
  if (options.explicitGenericFeed === true) {
    isGenericFeed = true;
  } else if (options.explicitGenericFeed === false) {
    isGenericFeed = false;
  } else {
    try {
      const readFile = deps.readFile ?? ((p) => NodeFSP.readFile(p, "utf8"));
      const rawYaml = await readFile(updater.app.appUpdateConfigPath);
      isGenericFeed = parseAppUpdateProvider(rawYaml) === "generic";
    } catch {
      isGenericFeed = false;
    }
  }
  if (!isGenericFeed) {
    return { eligible: false, appBundlePath: null };
  }
  const inspectCodesign = deps.inspectCodesign ?? defaultInspectCodesign;
  const codesignOutput = await inspectCodesign(appBundlePath);
  if (codesignOutput === null || !isAdhocCodesignOutput(codesignOutput)) {
    return { eligible: false, appBundlePath: null };
  }
  return { eligible: true, appBundlePath };
}

/**
 * Checks whether an adhoc-signed macOS generic-feed build should bypass Squirrel.Mac's localhost
 * proxy on download completion and record the SHA-512-verified `.zip` for direct swap install.
 */
export async function prepareMacUpdaterForDownload(
  updater: MacUpdater | MacUpdaterInternals,
  options: { readonly explicitGenericFeed?: boolean | undefined } = {},
  deps: MacZipUpdaterDeps = {},
): Promise<boolean> {
  const internals = updater as unknown as MacUpdaterInternals;
  const state = getOrCreateState(internals);
  const feedMode: ExplicitFeedMode =
    options.explicitGenericFeed === true
      ? "generic"
      : options.explicitGenericFeed === false
        ? "non-generic"
        : "inherit";
  if (state.checkedFeedMode !== feedMode) {
    const decision = await shouldUseMacZipUpdater(
      internals,
      options.explicitGenericFeed === undefined
        ? {}
        : { explicitGenericFeed: options.explicitGenericFeed },
      deps,
    );
    state.active = decision.eligible;
    state.appBundlePath = decision.appBundlePath;
    state.checkedFeedMode = feedMode;
    if (!decision.eligible) {
      state.pendingDownload = null;
    }
  }
  if (!state.active) return false;
  if (!state.patched) {
    state.originalUpdateDownloaded = internals.updateDownloaded;
    internals.updateDownloaded = async function (this: MacUpdaterInternals, zipFileInfo, event) {
      if (!state.active) {
        return state.originalUpdateDownloaded!.call(this, zipFileInfo, event);
      }
      state.pendingDownload = {
        downloadedFile: event.downloadedFile,
        version: event.version,
      };
      internals._logger?.info?.(
        `Adhoc macOS generic-feed update verified at ${event.downloadedFile} (${event.version})`,
      );
      internals.dispatchUpdateDownloaded(event);
      return [];
    };
    state.patched = true;
  }
  return true;
}

export function isMacZipUpdaterActive(updater: object): boolean {
  return updaterStates.get(updater)?.active === true;
}

async function findSingleAppBundle(stageDir: string): Promise<string> {
  const entries = await NodeFSP.readdir(stageDir, { withFileTypes: true });
  const appDirs = entries.filter(
    (entry) => entry.isDirectory() && entry.name !== "__MACOSX" && entry.name.endsWith(".app"),
  );
  if (appDirs.length !== 1 || !appDirs[0]) {
    throw new Error(`Expected exactly one .app bundle in update archive, found ${appDirs.length}`);
  }
  return NodePath.join(stageDir, appDirs[0].name);
}

/**
 * Extracts and validates the SHA-512-verified `.zip` downloaded by `electron-updater`, spawns a
 * detached POSIX swapper that waits for this process to exit before atomically replacing `.app`,
 * and triggers Electron quit.
 */
export async function installDownloadedMacZip(
  updater: MacUpdater | MacUpdaterInternals,
  options: { readonly isForceRunAfter: boolean },
  deps: MacZipUpdaterDeps = {},
): Promise<void> {
  const internals = updater as unknown as MacUpdaterInternals;
  const state = getOrCreateState(internals);
  if (!state.active || !state.appBundlePath) {
    throw new Error("macOS ZIP updater is not active for this build");
  }
  if (state.installing) return;

  const downloadedFile =
    state.pendingDownload?.downloadedFile ?? internals.downloadedUpdateHelper?.file ?? null;
  if (!downloadedFile) {
    throw new Error("No downloaded macOS update archive available to install");
  }
  const zipStat = await NodeFSP.stat(downloadedFile).catch(() => null);
  if (!zipStat?.isFile()) {
    throw new Error(`Downloaded macOS update archive is missing: ${downloadedFile}`);
  }

  state.installing = true;
  let stageDir: string | null = null;
  let handedOff = false;
  try {
    const appBundlePath = state.appBundlePath;
    const appParentDir = NodePath.dirname(appBundlePath);
    stageDir = await NodeFSP.mkdtemp(NodePath.join(appParentDir, ".t3-update-"));

    const extractZip = deps.extractZip ?? defaultExtractZip;
    await extractZip(downloadedFile, stageDir);

    const stagedAppPath = await findSingleAppBundle(stageDir);
    const readInfoPlist = deps.readInfoPlist ?? defaultReadInfoPlist;
    const [currentPlist, stagedPlist] = await Promise.all([
      readInfoPlist(NodePath.join(appBundlePath, "Contents", "Info.plist")),
      readInfoPlist(NodePath.join(stagedAppPath, "Contents", "Info.plist")),
    ]);

    if (!currentPlist.bundleId || stagedPlist.bundleId !== currentPlist.bundleId) {
      throw new Error(
        `Update bundle identifier mismatch (expected ${currentPlist.bundleId || "unknown"}, got ${stagedPlist.bundleId || "missing"})`,
      );
    }
    const expectedVersion = state.pendingDownload?.version?.trim() ?? "";
    if (expectedVersion.length > 0 && stagedPlist.shortVersion !== expectedVersion) {
      throw new Error(
        `Update bundle version mismatch (expected ${expectedVersion}, got ${stagedPlist.shortVersion || "missing"})`,
      );
    }
    if (
      !stagedPlist.executable ||
      stagedPlist.executable.includes("/") ||
      stagedPlist.executable.includes("..")
    ) {
      throw new Error(`Invalid CFBundleExecutable in staged app: ${stagedPlist.executable}`);
    }
    const executablePath = NodePath.join(
      stagedAppPath,
      "Contents",
      "MacOS",
      stagedPlist.executable,
    );
    const execStat = await NodeFSP.lstat(executablePath).catch(() => null);
    if (!execStat?.isFile()) {
      throw new Error(`Staged app executable is missing: ${executablePath}`);
    }

    const parentPid = String(deps.pid ?? process.pid);
    const relaunchFlag = options.isForceRunAfter ? "1" : "0";
    const spawnSwapper = deps.spawnSwapper ?? defaultSpawnSwapper;
    spawnSwapper([parentPid, appBundlePath, stagedAppPath, stageDir, relaunchFlag]);
    handedOff = true;

    const scheduleQuit = deps.scheduleQuit ?? ((fn) => setImmediate(fn));
    scheduleQuit(() => {
      internals.nativeUpdater?.emit("before-quit-for-update");
      internals.app.quit();
    });
  } catch (error) {
    if (stageDir && !handedOff) {
      await NodeFSP.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    if (!handedOff) {
      state.installing = false;
    }
  }
}

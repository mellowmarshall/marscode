// oxlint-disable effecttsgo/node-builtin-import -- macOS /Volumes share inspection outside Effect runtime
// oxlint-disable effecttsgo/global-date -- wall-clock budget for bounded macOS mount fallback
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";

import { isTimeoutError, runArchiveFsOp } from "../usage/usageArchiveFsGuard.ts";

const DEFAULT_MOUNT_TIMEOUT_MS = 5_000;
const DARWIN_REMOTE_FS_TYPES = new Set(["smbfs", "nfs", "afpfs", "webdav"]);
const DARWIN_FUSE_FS_TYPES = new Set(["macfuse", "osxfuse"]);
const DARWIN_VOLATILE_FS_TYPES = new Set([
  "tmpfs",
  "devfs",
  "autofs",
  "synthfs",
  "nullfs",
  "fdesc",
]);
const DARWIN_PERSISTENT_PROTOCOLS = new Set([
  "apple fabric",
  "atapi",
  "fibre channel",
  "firewire",
  "nvme",
  "pci-express",
  "sas",
  "sata",
  "scsi",
  "secure digital",
  "thunderbolt",
  "usb",
]);
/** `host:path` (sshfs, rclone, URLs) or `//server/share`; local FUSE sources are `/dev/...`, a local path, or a bare name. */
const DARWIN_FUSE_NETWORK_SOURCE = /^(?:[^/\s][^\s]*?:|\/\/)/;
const MOUNT_LINE_RE = /^(.*?) on (.+) \(([^)]*)\)\s*$/;

export interface DarwinMountEntry {
  readonly source: string;
  readonly mountPoint: string;
  readonly fsType: string;
  readonly remote: boolean;
  readonly shareName: string | null;
}

function extractShareName(source: string): string | null {
  const trimmed = source.replace(/\/+$/, "");
  if (trimmed.length === 0) return null;
  const slash = trimmed.lastIndexOf("/");
  const colon = trimmed.lastIndexOf(":");
  const sep = Math.max(slash, colon);
  const raw = sep === -1 ? trimmed : trimmed.slice(sep + 1);
  if (raw.length === 0) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function parseDarwinMountOutput(mountOutput: string): readonly DarwinMountEntry[] {
  const entries: DarwinMountEntry[] = [];
  for (const line of mountOutput.split("\n")) {
    const match = MOUNT_LINE_RE.exec(line);
    if (!match) continue;
    const source = match[1] ?? "";
    const mountPoint = match[2] ?? "";
    const fsType = (match[3] ?? "").split(",")[0]?.trim() ?? "";
    // `-o local` only changes how Finder lists the volume; the source decides where data lives.
    const remote =
      DARWIN_REMOTE_FS_TYPES.has(fsType) ||
      (DARWIN_FUSE_FS_TYPES.has(fsType) && DARWIN_FUSE_NETWORK_SOURCE.test(source));
    entries.push({
      source,
      mountPoint,
      fsType,
      remote,
      shareName: remote ? extractShareName(source) : null,
    });
  }
  return entries;
}

/**
 * Whether macOS `mount` output lists `target` as a network share. macFUSE/osxfuse also back local
 * volumes (NTFS disks, encrypted folders), so those count only when their source names a remote host.
 */
export function darwinMountIsRemote(mountOutput: string, target: string): boolean {
  return parseDarwinMountOutput(mountOutput).some(
    (entry) => entry.mountPoint === target && entry.remote,
  );
}

/** True when `target` is listed in macOS `mount` output as a non-volatile mounted filesystem. */
export function darwinMountIsPersistentLocal(mountOutput: string, target: string): boolean {
  return parseDarwinMountOutput(mountOutput).some(
    (entry) => entry.mountPoint === target && !DARWIN_VOLATILE_FS_TYPES.has(entry.fsType),
  );
}

/** True when `diskutil info` reports a physical hardware bus protocol (rejects RAM disks and disk images). */
export function darwinDiskInfoIsPersistent(diskutilOutput: string): boolean {
  let protocol: string | null = null;
  for (const line of diskutilOutput.split("\n")) {
    const match = /^\s*Protocol:\s*(.+?)\s*$/i.exec(line);
    if (match && match[1]) {
      protocol = match[1].toLowerCase();
      break;
    }
  }
  return protocol !== null && DARWIN_PERSISTENT_PROTOCOLS.has(protocol);
}

export async function readDarwinDiskInfo(
  mountPoint: string,
  timeoutMs: number = DEFAULT_MOUNT_TIMEOUT_MS,
): Promise<string> {
  return await runArchiveFsOp(
    () =>
      new Promise<string>((resolve, reject) => {
        NodeChildProcess.execFile(
          "/usr/sbin/diskutil",
          ["info", mountPoint],
          { timeout: timeoutMs, encoding: "utf8" },
          (error, out) => {
            if (error) reject(error);
            else resolve(out);
          },
        );
      }),
    timeoutMs,
    "archive diskutil info",
  );
}

export async function readDarwinMountOutput(
  timeoutMs: number = DEFAULT_MOUNT_TIMEOUT_MS,
): Promise<string> {
  return await runArchiveFsOp(
    () =>
      new Promise<string>((resolve, reject) => {
        NodeChildProcess.execFile(
          "/sbin/mount",
          [],
          { timeout: timeoutMs, encoding: "utf8" },
          (error, out) => {
            if (error) reject(error);
            else resolve(out);
          },
        );
      }),
    timeoutMs,
    "archive mount inspect",
  );
}

function volumeMatchesShare(volumeName: string, shareName: string): boolean {
  const volLower = volumeName.toLowerCase();
  const shareLower = shareName.toLowerCase();
  if (volLower === shareLower) return true;
  if (!volLower.startsWith(`${shareLower}-`)) return false;
  return /^\d+$/.test(volLower.slice(shareLower.length + 1));
}

function parseDarwinVolumePath(
  targetPath: string,
): { readonly volumeName: string; readonly rest: string } | null {
  const normalized = NodePath.posix.normalize(targetPath);
  if (!normalized.startsWith("/Volumes/")) return null;
  const remainder = normalized.slice("/Volumes/".length);
  if (remainder.length === 0) return null;
  const slash = remainder.indexOf("/");
  const volumeName = slash === -1 ? remainder : remainder.slice(0, slash);
  const rest = slash === -1 ? "" : remainder.slice(slash + 1);
  if (volumeName.length === 0 || volumeName === "." || volumeName === "..") return null;
  return { volumeName, rest };
}

export type DarwinVolumeResolveResult =
  | { readonly kind: "resolved"; readonly path: string; readonly source: string }
  | { readonly kind: "timeout" }
  | { readonly kind: "none" };

/**
 * Resolves macOS suffixed `/Volumes/<share>-N` remounts under one deadline, refusing already-mounted
 * configured shares, local disks, and ambiguous multi-server matches.
 */
export async function resolveDarwinArchiveVolumePath(input: {
  readonly targetPath: string;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly expectedSource?: string | null;
  /** Require a matching saved `expectedSource` (set true for write/move passes so an unknown server cannot be targeted). */
  readonly requireExpectedSource?: boolean;
  readonly readMountOutput?: (timeoutMs: number) => Promise<string>;
  readonly pathExists?: (candidate: string, timeoutMs: number) => Promise<boolean>;
}): Promise<DarwinVolumeResolveResult> {
  const platform = input.platform ?? HostProcess.Platform.defaultValue();
  if (platform !== "darwin") return { kind: "none" };
  const parsed = parseDarwinVolumePath(input.targetPath);
  if (parsed === null) return { kind: "none" };

  const expectedSource = input.expectedSource?.trim() || null;
  const expectedShare = expectedSource === null ? null : extractShareName(expectedSource);
  const enforceExpectedSource =
    expectedSource !== null &&
    expectedShare !== null &&
    volumeMatchesShare(parsed.volumeName, expectedShare);
  if (input.requireExpectedSource === true && !enforceExpectedSource) {
    return { kind: "none" };
  }

  const totalTimeoutMs = input.timeoutMs ?? DEFAULT_MOUNT_TIMEOUT_MS;
  const deadlineMs = Date.now() + totalTimeoutMs;
  const remainingMs = () => Math.max(1, deadlineMs - Date.now());

  const readMount = input.readMountOutput ?? readDarwinMountOutput;
  let mountOutput: string;
  try {
    mountOutput = await readMount(remainingMs());
  } catch (error) {
    return isTimeoutError(error) ? { kind: "timeout" } : { kind: "none" };
  }

  const configuredMountPoint = NodePath.posix.join("/Volumes", parsed.volumeName);
  const entries = parseDarwinMountOutput(mountOutput);
  // Never fall back to a different volume when the configured volume is still a live remote share.
  if (entries.some((entry) => entry.mountPoint === configuredMountPoint && entry.remote)) {
    return { kind: "none" };
  }

  // Only derive a shorter share name from a verified saved source; never strip genuine `-N` share names.
  const targetShare = enforceExpectedSource ? expectedShare : parsed.volumeName;
  const matches: DarwinMountEntry[] = [];
  for (const entry of entries) {
    if (!entry.remote || !entry.mountPoint.startsWith("/Volumes/")) continue;
    const candidateName = entry.mountPoint.slice("/Volumes/".length);
    if (candidateName.includes("/") || candidateName === parsed.volumeName) continue;
    if (entry.shareName === null || entry.shareName.toLowerCase() !== targetShare.toLowerCase()) {
      continue;
    }
    if (!volumeMatchesShare(candidateName, targetShare)) continue;
    if (enforceExpectedSource && entry.source !== expectedSource) continue;
    matches.push(entry);
  }

  // Require an unambiguous match so two servers exporting the same share name never cross-write.
  if (matches.length !== 1) return { kind: "none" };
  const match = matches[0]!;
  const candidatePath = parsed.rest
    ? NodePath.posix.join(match.mountPoint, parsed.rest)
    : match.mountPoint;

  if (Date.now() >= deadlineMs) return { kind: "timeout" };
  const pathExists =
    input.pathExists ??
    (async (candidate: string, timeoutMs: number) => {
      try {
        await runArchiveFsOp(() => NodeFSP.stat(candidate), timeoutMs, "archive volume stat");
        return true;
      } catch (error) {
        if (isTimeoutError(error)) throw error;
        return false;
      }
    });

  try {
    const exists = await pathExists(candidatePath, remainingMs());
    return exists
      ? { kind: "resolved", path: candidatePath, source: match.source }
      : { kind: "none" };
  } catch (error) {
    return isTimeoutError(error) ? { kind: "timeout" } : { kind: "none" };
  }
}

const REMOTE_SOURCE_FILE = ["state", "session-archive", "remote-source"] as const;

function remoteSourceStatePath(homeDir: string): string {
  return NodePath.join(homeDir, ".local", ...REMOTE_SOURCE_FILE);
}

export async function readSavedRemoteSource(homeDir: string): Promise<string | null> {
  try {
    const text = (await NodeFSP.readFile(remoteSourceStatePath(homeDir), "utf8")).trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

export async function saveRemoteSource(homeDir: string, source: string): Promise<void> {
  const trimmed = source.trim();
  if (trimmed.length === 0) return;
  const filePath = remoteSourceStatePath(homeDir);
  const existing = await readSavedRemoteSource(homeDir);
  if (existing === trimmed) return;
  await NodeFSP.mkdir(NodePath.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await NodeFSP.writeFile(tmp, `${trimmed}\n`, "utf8");
  await NodeFSP.rename(tmp, filePath);
}

async function readDanglingLinkTarget(
  dir: string,
  timeoutMs: number,
): Promise<{ readonly target?: string; readonly timedOut?: boolean }> {
  let current = NodePath.resolve(dir);
  const tail: string[] = [];
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const link = await runArchiveFsOp(() => NodeFSP.lstat(current), timeoutMs, "archive lstat");
      if (link.isSymbolicLink()) {
        const target = await runArchiveFsOp(
          () => NodeFSP.readlink(current),
          timeoutMs,
          "archive readlink",
        );
        const resolvedTarget = NodePath.resolve(NodePath.dirname(current), target);
        return {
          target:
            tail.length === 0
              ? resolvedTarget
              : NodePath.join(resolvedTarget, ...tail.toReversed()),
        };
      }
      return {};
    } catch (error) {
      if (isTimeoutError(error)) return { timedOut: true };
      const parent = NodePath.dirname(current);
      if (parent === current) break;
      tail.push(NodePath.basename(current));
      current = parent;
    }
  }
  return {};
}

/** Resolves a dangling macOS archive symlink/path under `/Volumes/` within one bounded timeout. */
export async function resolveDanglingDarwinArchivePath(input: {
  readonly dir: string;
  readonly timeoutMs: number;
  readonly platform?: NodeJS.Platform;
  readonly homeDir: string;
  readonly readMountOutput?: (timeoutMs: number) => Promise<string>;
  readonly pathExists?: (candidate: string, timeoutMs: number) => Promise<boolean>;
}): Promise<DarwinVolumeResolveResult> {
  const platform = input.platform ?? HostProcess.Platform.defaultValue();
  if (platform !== "darwin") return { kind: "none" };
  const linkInfo = await readDanglingLinkTarget(input.dir, input.timeoutMs);
  if (linkInfo.timedOut) return { kind: "timeout" };
  const target = linkInfo.target ?? NodePath.resolve(input.dir);
  const expectedSource = await readSavedRemoteSource(input.homeDir);
  return await resolveDarwinArchiveVolumePath({
    targetPath: target,
    platform,
    timeoutMs: input.timeoutMs,
    expectedSource,
    ...(input.readMountOutput === undefined ? {} : { readMountOutput: input.readMountOutput }),
    ...(input.pathExists === undefined ? {} : { pathExists: input.pathExists }),
  });
}

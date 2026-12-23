export interface DiscoveredMount {
  readonly mount: string;
  readonly label?: string;
  readonly isT3Storage: boolean;
  readonly isWslDrive?: boolean;
}

const LINUX_STORAGE_FS_TYPES = new Set([
  "ext2",
  "ext3",
  "ext4",
  "xfs",
  "btrfs",
  "f2fs",
  "jfs",
  "reiserfs",
  "vfat",
  "exfat",
  "ntfs",
  "ntfs3",
  "fuseblk",
  "bcachefs",
  "apfs",
  "hfs",
  "hfsplus",
  "ufs",
  "nilfs2",
]);

const LINUX_IGNORED_MOUNT_PREFIXES = [
  "/boot",
  "/efi",
  "/recovery",
  "/snap",
  "/dev",
  "/proc",
  "/sys",
  "/run",
  "/etc",
  "/usr",
  "/var/lib/docker",
  "/var/lib/containers",
  "/var/lib/kubelet",
  "/var/lib/snapd",
  "/var/snap",
] as const;

export const unescapeMountField = (value: string) =>
  value.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));

const normalizePosixPath = (path: string) =>
  path.length > 1 && path.endsWith("/") ? path.replace(/\/+$/, "") : path;

const posixPathContains = (parent: string, target: string) => {
  const base = normalizePosixPath(parent);
  const child = normalizePosixPath(target);
  return base === "/" || child === base || child.startsWith(`${base}/`);
};

const linuxMountDedupKey = (
  majorMinor: string,
  fsType: string,
  mountSource: string,
  mountPoint: string,
) => {
  if (majorMinor && (!majorMinor.startsWith("0:") || fsType === "9p")) return `dev:${majorMinor}`;
  if (mountSource.startsWith("/dev/")) return `src:${mountSource}`;
  return `mount:${mountPoint}`;
};

const prefersMountCandidate = (
  candidate: { readonly mount: string; readonly root: string },
  current: { readonly mount: string; readonly root: string },
) => {
  if ((candidate.mount === "/") !== (current.mount === "/")) return candidate.mount === "/";
  if ((candidate.root === "/") !== (current.root === "/")) return candidate.root === "/";
  if (candidate.mount.length !== current.mount.length) {
    return candidate.mount.length < current.mount.length;
  }
  return candidate.mount < current.mount;
};

/**
 * Local storage mounts from Linux `/proc/self/mountinfo`, deduplicated across bind mounts and
 * btrfs subvolumes. Matches `t3Dirs` before deduplicating so a bind mount such as
 * `~/.t3 -> /work/.t3` maps back to `/work`.
 */
export function parseLinuxMounts(
  mountInfo: string,
  t3Dirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  interface RawLinuxMount {
    readonly mount: string;
    readonly root: string;
    readonly fsType: string;
    readonly source: string;
    readonly options: ReadonlyArray<string>;
    readonly isWslDrive: boolean;
    readonly key: string;
  }

  const visibleByMount = new Map<string, RawLinuxMount>();
  for (const line of mountInfo.split("\n")) {
    if (!line.trim()) continue;
    const fields = line.split(" ");
    const separator = fields.indexOf("-", 6);
    if (separator === -1) continue;
    const majorMinor = fields[2] ?? "";
    const root = unescapeMountField(fields[3] ?? "");
    const mount = normalizePosixPath(unescapeMountField(fields[4] ?? ""));
    if (!mount.startsWith("/")) continue;
    const options = (fields[5] ?? "").split(",");
    const fsType = fields[separator + 1] ?? "";
    const source = unescapeMountField(fields[separator + 2] ?? "");
    const superOptions = (fields[separator + 3] ?? "").split(/[,;]/);
    visibleByMount.set(mount, {
      mount,
      root,
      fsType,
      source,
      options,
      isWslDrive:
        fsType === "drvfs" ||
        (fsType === "9p" &&
          superOptions.includes("aname=drvfs") &&
          superOptions.some((option) => /^path=[A-Za-z]:\\?$/.test(option))),
      key: linuxMountDedupKey(majorMinor, fsType, source, mount),
    });
  }
  const visible = [...visibleByMount.values()];

  const t3Keys = new Set<string>();
  for (const dir of t3Dirs) {
    let deepest: RawLinuxMount | null = null;
    for (const entry of visible) {
      if (!posixPathContains(entry.mount, dir)) continue;
      if (deepest === null || entry.mount.length > deepest.mount.length) deepest = entry;
    }
    if (deepest !== null) t3Keys.add(deepest.key);
  }

  const kept = new Map<string, RawLinuxMount>();
  for (const entry of visible) {
    if (!LINUX_STORAGE_FS_TYPES.has(entry.fsType) && !entry.isWslDrive) continue;
    if (/^\/dev\/(?:loop|zram|ram|sr)\d*/.test(entry.source)) continue;
    if (entry.options.includes("ro") && entry.mount !== "/") continue;
    const isT3 = t3Keys.has(entry.key);
    if (
      !isT3 &&
      !posixPathContains("/run/media", entry.mount) &&
      LINUX_IGNORED_MOUNT_PREFIXES.some((prefix) => posixPathContains(prefix, entry.mount))
    ) {
      continue;
    }
    const existing = kept.get(entry.key);
    if (existing === undefined || prefersMountCandidate(entry, existing)) {
      kept.set(entry.key, entry);
    }
  }

  return [...kept.values()].map((entry) => ({
    mount: entry.mount,
    isT3Storage: t3Keys.has(entry.key),
    ...(entry.isWslDrive ? { isWslDrive: true } : {}),
  }));
}

const darwinMountDedupKey = (device: string, fsType: string) => {
  if (fsType === "apfs") {
    const container = /^\/dev\/(disk\d+)s\d+/.exec(device)?.[1];
    if (container) return `apfs:${container}`;
  }
  return device;
};

/**
 * Local storage mounts from macOS `/sbin/mount`. Excludes `nobrowse` system/simulator volumes
 * and read-only disk images, and collapses volumes that share an APFS container.
 */
export function parseDarwinMounts(
  output: string,
  t3Dirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  interface RawDarwinMount {
    readonly device: string;
    readonly mount: string;
    readonly fsType: string;
    readonly flags: ReadonlySet<string>;
    readonly key: string;
  }

  const parsed: Array<RawDarwinMount> = [];
  for (const line of output.split("\n")) {
    const match = /^(.+?) on (\/.*) \(([^()]+)\)$/.exec(line.trim());
    if (!match) continue;
    const device = match[1]!;
    const mount = normalizePosixPath(match[2]!);
    const parts = match[3]!.split(",").map((part) => part.trim());
    const fsType = parts[0] ?? "";
    const flags = new Set(parts.slice(1));
    parsed.push({
      device,
      mount,
      fsType,
      flags,
      key: darwinMountDedupKey(device, fsType),
    });
  }

  const t3Keys = new Set<string>();
  for (const dir of t3Dirs) {
    let deepest: RawDarwinMount | null = null;
    for (const entry of parsed) {
      if (!posixPathContains(entry.mount, dir)) continue;
      if (deepest === null || entry.mount.length > deepest.mount.length) deepest = entry;
    }
    if (deepest !== null) t3Keys.add(deepest.key);
  }

  const kept = new Map<string, RawDarwinMount>();
  for (const entry of parsed) {
    if (!entry.device.startsWith("/dev/")) continue;
    if (!entry.flags.has("local")) continue;
    if (entry.flags.has("nobrowse")) continue;
    if (entry.flags.has("read-only") && entry.mount !== "/") continue;
    const isT3 = t3Keys.has(entry.key);
    if (entry.mount !== "/" && !entry.mount.startsWith("/Volumes/") && !isT3) continue;
    const existing = kept.get(entry.key);
    if (
      existing === undefined ||
      prefersMountCandidate({ mount: entry.mount, root: "/" }, { mount: existing.mount, root: "/" })
    ) {
      kept.set(entry.key, entry);
    }
  }

  return [...kept.values()].map((entry) => {
    const volumeName = entry.mount.startsWith("/Volumes/")
      ? entry.mount.slice("/Volumes/".length).trim()
      : "";
    return {
      mount: entry.mount,
      ...(volumeName ? { label: volumeName } : {}),
      isT3Storage: t3Keys.has(entry.key),
    };
  });
}

const windowsDriveLetter = (path: string) => /^([A-Za-z]):/.exec(path.trim())?.[1]?.toUpperCase();

/** Local fixed drives from PowerShell `[System.IO.DriveInfo]::GetDrives()` TSV output. */
import type { WindowsFixedDrive } from "./windowsFixedDrives.ts";

export function buildWindowsMounts(
  drives: ReadonlyArray<WindowsFixedDrive>,
  t3Dirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  const t3Letters = new Set<string>();
  for (const dir of t3Dirs) {
    const letter = windowsDriveLetter(dir);
    if (letter) t3Letters.add(letter);
  }
  const kept = new Map<string, DiscoveredMount>();
  for (const drive of drives) {
    const rawMount = drive.mount.trim();
    const rawLabel = drive.label.trim();
    if (!/^[A-Za-z]:\\?$/.test(rawMount)) continue;
    const letter = rawMount[0]!.toUpperCase();
    if (kept.has(letter)) continue;
    kept.set(letter, {
      mount: `${letter}:\\`,
      ...(rawLabel ? { label: rawLabel } : {}),
      isT3Storage: t3Letters.has(letter),
    });
  }
  return [...kept.values()];
}

export function parseWindowsDrives(
  output: string,
  t3Dirs: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredMount> {
  const drives: Array<WindowsFixedDrive> = [];
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const tab = rawLine.indexOf("\t");
    const mount = (tab === -1 ? rawLine : rawLine.slice(0, tab)).trim();
    const label = tab === -1 ? "" : rawLine.slice(tab + 1).trim();
    drives.push({ mount, label });
  }
  return buildWindowsMounts(drives, t3Dirs);
}

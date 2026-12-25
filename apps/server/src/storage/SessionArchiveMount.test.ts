// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  archiveFsSlotUsage,
  clearArchiveProbeCache,
  isArchivePathCachedOffline,
  runArchiveFsOp,
} from "../usage/usageArchiveFsGuard.ts";
import { boundedRealPath } from "../usage/usageArchiveWalk.ts";
import {
  darwinDiskInfoIsPersistent,
  darwinMountIsPersistentLocal,
  darwinMountIsRemote,
  resolveDarwinArchiveVolumePath,
} from "./SessionArchiveDarwinVolume.ts";
import { ArchiveMount } from "./SessionArchiveMount.ts";

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  clearArchiveProbeCache();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempArchiveRoot(): string {
  const dir = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-archive-mount-")),
  );
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const syncDeviceOf = async (target: string) => {
  try {
    return NodeFS.statSync(target).dev;
  } catch {
    return null;
  }
};

async function openLocalMount(): Promise<ArchiveMount> {
  const mount = await ArchiveMount.open({
    archiveRoot: tempArchiveRoot(),
    host: "host-a",
    allowLocal: true,
    deviceOf: syncDeviceOf,
  });
  if (typeof mount === "string") throw new Error(mount);
  return mount;
}

describe("ArchiveMount.ensureDir", () => {
  it("creates each level below the host folder and frees every archive FS slot", async () => {
    const mount = await openLocalMount();
    NodeFS.mkdirSync(NodePath.join(mount.hostDir, "claude"));
    const nested = NodePath.join(mount.hostDir, "claude", "-work", "2029");

    await mount.ensureDir(nested);

    expect(NodeFS.statSync(nested).isDirectory()).toBe(true);
    expect(archiveFsSlotUsage()).toEqual({ active: 0, waiting: 0 });
  });

  it("times out a nested mkdir while the archive share is stalled instead of hanging", async () => {
    const mount = await openLocalMount();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const releases: Array<() => void> = [];
    const held = [0, 1].map(() =>
      runArchiveFsOp(
        () => new Promise<void>((resolve) => releases.push(resolve)),
        60_000,
        "stalled share op",
      ),
    );

    const pending = mount.ensureDir(NodePath.join(mount.hostDir, "claude", "-work"));
    const outcome = expect(pending).rejects.toThrow("archive mkdir timed out");
    await vi.advanceTimersByTimeAsync(5_000);
    await outcome;

    expect(NodeFS.existsSync(NodePath.join(mount.hostDir, "claude"))).toBe(false);
    for (const release of releases) release();
    await Promise.all(held);
    expect(archiveFsSlotUsage()).toEqual({ active: 0, waiting: 0 });
  });
});

describe("darwinMountIsRemote", () => {
  const mountOutput = [
    "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
    "//guest@host-a/archive on /Volumes/smb-archive (smbfs, nodev, nosuid, mounted by guest)",
    "host-a:/srv/archive on /Volumes/nfs-archive (nfs, nodev, nosuid, mounted by guest)",
    "guest@host-a:/srv/archive on /Volumes/sshfs-archive (macfuse, nodev, nosuid, synchronous, mounted by guest)",
    "remote:srv/archive on /Volumes/rclone archive (osxfuse, nodev, nosuid, mounted by guest)",
    "/dev/disk4s1 on /Volumes/ntfs-disk (macfuse, local, nodev, nosuid, synchronous, mounted by guest)",
    "cryfs@macfuse0 on /Volumes/vault (macfuse, nodev, nosuid, synchronous, mounted by guest)",
    "/srv/archive on /Volumes/bindfs-archive (osxfuse, nodev, nosuid, mounted by guest)",
    "guest@host-a:/srv/archive on /Volumes/flagged-local (macfuse, local, nodev, nosuid)",
    "tmpfs on /Volumes/ramdisk (tmpfs, local)",
  ].join("\n");

  it("detects kernel network shares and FUSE mounts whose source names a remote host", () => {
    for (const target of [
      "/Volumes/smb-archive",
      "/Volumes/nfs-archive",
      "/Volumes/flagged-local",
      "/Volumes/sshfs-archive",
      "/Volumes/rclone archive",
    ]) {
      expect(darwinMountIsRemote(mountOutput, target), target).toBe(true);
    }
  });

  it("does not treat local macFUSE/osxfuse volumes or local disks as network shares", () => {
    for (const target of [
      "/",
      "/Volumes/ntfs-disk",
      "/Volumes/vault",
      "/Volumes/bindfs-archive",
      "/Volumes/not-mounted",
    ]) {
      expect(darwinMountIsRemote(mountOutput, target), target).toBe(false);
    }
  });

  it("rejects volatile filesystems and macOS RAM disks / disk images", () => {
    expect(darwinMountIsPersistentLocal(mountOutput, "/Volumes/ntfs-disk")).toBe(true);
    expect(darwinMountIsPersistentLocal(mountOutput, "/Volumes/ramdisk")).toBe(false);
    expect(
      darwinDiskInfoIsPersistent(
        "   Mount Point:               /Volumes/backup\n   Protocol:                  USB\n",
      ),
    ).toBe(true);
    expect(
      darwinDiskInfoIsPersistent(
        "   Mount Point:               /Volumes/ramdisk\n   Protocol:                  Disk Image\n",
      ),
    ).toBe(false);
    expect(darwinDiskInfoIsPersistent("   Mount Point:               /Volumes/unknown\n")).toBe(
      false,
    );
  });
});

describe("resolveDarwinArchiveVolumePath", () => {
  it("resolves a unique suffixed remote share mount when the base /Volumes path is missing", async () => {
    const mountOutput = [
      "/dev/disk3s1s1 on / (apfs, sealed, local)",
      "//guest@nas.local/archive on /Volumes/archive-1 (smbfs, nodev, nosuid)",
    ].join("\n");
    const resolved = await resolveDarwinArchiveVolumePath({
      targetPath: "/Volumes/archive/agent-sessions",
      platform: "darwin",
      readMountOutput: async () => mountOutput,
      pathExists: async (candidate) => candidate === "/Volumes/archive-1/agent-sessions",
    });
    expect(resolved).toEqual({
      kind: "resolved",
      path: "/Volumes/archive-1/agent-sessions",
      source: "//guest@nas.local/archive",
    });
  });

  it("snaps back from a suffixed volume path when the clean base share returns for the saved source", async () => {
    const mountOutput = "//guest@nas.local/archive on /Volumes/archive (smbfs, nodev, nosuid)\n";
    const resolved = await resolveDarwinArchiveVolumePath({
      targetPath: "/Volumes/archive-1/agent-sessions/host-a",
      platform: "darwin",
      expectedSource: "//guest@nas.local/archive",
      readMountOutput: async () => mountOutput,
      pathExists: async (candidate) => candidate === "/Volumes/archive/agent-sessions/host-a",
    });
    expect(resolved).toEqual({
      kind: "resolved",
      path: "/Volumes/archive/agent-sessions/host-a",
      source: "//guest@nas.local/archive",
    });
  });

  it("preserves numeric suffixes on genuine share names and never redirects them to a shorter share", async () => {
    // Genuine share `//nas/archive-1` offline while unrelated `//other/archive` is mounted -> refuse
    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/archive-1/agent-sessions",
        platform: "darwin",
        expectedSource: "//nas/archive-1",
        readMountOutput: async () => "//other/archive on /Volumes/archive (smbfs)\n",
        pathExists: async () => true,
      }),
    ).toEqual({ kind: "none" });

    // Without saved source, `/Volumes/archive-1` still never strips `-1` to match `//other/archive`
    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/archive-1/agent-sessions",
        platform: "darwin",
        readMountOutput: async () => "//other/archive on /Volumes/archive (smbfs)\n",
        pathExists: async () => true,
      }),
    ).toEqual({ kind: "none" });

    // Genuine `//nas/archive-1` remounted as `/Volumes/archive-1-1` resolves cleanly
    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/archive-1/agent-sessions",
        platform: "darwin",
        expectedSource: "//nas/archive-1",
        readMountOutput: async () =>
          [
            "//other/archive on /Volumes/archive (smbfs)",
            "//nas/archive-1 on /Volumes/archive-1-1 (smbfs)",
          ].join("\n"),
        pathExists: async (candidate) => candidate === "/Volumes/archive-1-1/agent-sessions",
      }),
    ).toEqual({
      kind: "resolved",
      path: "/Volumes/archive-1-1/agent-sessions",
      source: "//nas/archive-1",
    });

    // Write/move passes require a saved expectedSource so an unknown server cannot be targeted
    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/archive/agent-sessions",
        platform: "darwin",
        expectedSource: null,
        requireExpectedSource: true,
        readMountOutput: async () => "//other@rogue/archive on /Volumes/archive-1 (smbfs)\n",
        pathExists: async () => true,
      }),
    ).toEqual({ kind: "none" });
  });

  it("refuses unrelated share names, live configured shares, and ambiguous multi-server matches", async () => {
    // Different remote share name (archive-2024 != archive)
    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/archive/s",
        platform: "darwin",
        readMountOutput: async () => "//guest@nas/archive-2024 on /Volumes/archive-2024 (smbfs)\n",
        pathExists: async () => true,
      }),
    ).toEqual({ kind: "none" });

    // Configured share is still mounted remotely; missing subfolder must not jump to data-1
    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/data/s",
        platform: "darwin",
        readMountOutput: async () =>
          [
            "//guest@nas-a/data on /Volumes/data (smbfs)",
            "//guest@nas-b/data on /Volumes/data-1 (smbfs)",
          ].join("\n"),
        pathExists: async () => true,
      }),
    ).toEqual({ kind: "none" });

    // Two servers exporting the same share name without saved expectedSource -> ambiguous, refuse
    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/data/s",
        platform: "darwin",
        readMountOutput: async () =>
          [
            "//guest@nas-a/data on /Volumes/data-1 (smbfs)",
            "//guest@nas-b/data on /Volumes/data-2 (smbfs)",
          ].join("\n"),
        pathExists: async () => true,
      }),
    ).toEqual({ kind: "none" });

    // With saved expectedSource, picks the exact server+share unambiguously
    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/data/s",
        platform: "darwin",
        expectedSource: "//guest@nas-b/data",
        readMountOutput: async () =>
          [
            "//guest@nas-a/data on /Volumes/data-1 (smbfs)",
            "//guest@nas-b/data on /Volumes/data-2 (smbfs)",
          ].join("\n"),
        pathExists: async () => true,
      }),
    ).toEqual({
      kind: "resolved",
      path: "/Volumes/data-2/s",
      source: "//guest@nas-b/data",
    });

    // Saved source for another share must never redirect a different configured volume
    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/backup/sessions",
        platform: "darwin",
        expectedSource: "//guest@nas-a/data",
        readMountOutput: async () => "//guest@nas-a/data on /Volumes/data (smbfs)\n",
        pathExists: async () => true,
      }),
    ).toEqual({ kind: "none" });

    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/backup/sessions",
        platform: "darwin",
        expectedSource: "//guest@nas-a/data",
        readMountOutput: async () =>
          [
            "//guest@nas-a/data on /Volumes/data (smbfs)",
            "//guest@nas-a/backup on /Volumes/backup-1 (smbfs)",
          ].join("\n"),
        pathExists: async () => true,
      }),
    ).toEqual({
      kind: "resolved",
      path: "/Volumes/backup-1/sessions",
      source: "//guest@nas-a/backup",
    });

    expect(
      await resolveDarwinArchiveVolumePath({
        targetPath: "/Volumes/USB/sessions",
        platform: "darwin",
        expectedSource: "//guest@nas-a/data",
        readMountOutput: async () => "//guest@nas-a/data on /Volumes/data (smbfs)\n",
        pathExists: async () => true,
      }),
    ).toEqual({ kind: "none" });
  });

  it("marks the path offline in boundedRealPath when darwin fallback mount inspect times out", async () => {
    const dir = NodePath.join(tempArchiveRoot(), "remote-link");
    NodeFS.symlinkSync("/Volumes/archive/agent-sessions/host-a", dir);
    const nowMs = 1_700_000_000_000;
    const result = await boundedRealPath(NodePath.join(dir, "claude"), {
      platform: "darwin",
      nowMs,
      timeoutMs: 100,
      homeDir: tempArchiveRoot(),
      readDarwinMountOutput: async () => {
        throw new Error("archive mount inspect timed out");
      },
    });
    expect(result).toBeUndefined();
    expect(isArchivePathCachedOffline(NodePath.join(dir, "claude"), nowMs)).toBe(true);
  });
});

describe("ArchiveMount.open allowLocalMount", () => {
  it("allows a dedicated persistent local volume distinct from root, home, and tmp", async () => {
    const mountRoot = tempArchiveRoot();
    const archiveDir = NodePath.join(mountRoot, "agent-sessions");
    NodeFS.mkdirSync(archiveDir);
    const mount = await ArchiveMount.open({
      archiveRoot: archiveDir,
      host: "host-a",
      homeDir: "/fake-home",
      platform: "linux",
      allowLocal: false,
      allowLocalMount: true,
      deviceOf: async (target) => {
        if (target === mountRoot || target.startsWith(`${mountRoot}${NodePath.sep}`)) return 200;
        return 100;
      },
      isRemoteShare: async () => false,
      isPersistentLocal: async () => true,
    });
    expect(typeof mount).not.toBe("string");
  });

  it("rejects RAM disks, failed device lookups, bare root folders, and nested parent mounts", async () => {
    const mountRoot = tempArchiveRoot();
    const archiveDir = NodePath.join(mountRoot, "agent-sessions");
    const nestedDir = NodePath.join(mountRoot, "nas", "agent-sessions");
    NodeFS.mkdirSync(archiveDir);
    NodeFS.mkdirSync(nestedDir, { recursive: true });

    // Volatile RAM disk (e.g. /dev/shm tmpfs)
    expect(
      await ArchiveMount.open({
        archiveRoot: archiveDir,
        host: "host-a",
        homeDir: "/fake-home",
        platform: "linux",
        allowLocal: false,
        allowLocalMount: true,
        deviceOf: async (target) =>
          target === mountRoot || target.startsWith(`${mountRoot}${NodePath.sep}`) ? 200 : 100,
        isRemoteShare: async () => false,
        isPersistentLocal: async () => false,
      }),
    ).toBe("the archive folder is not a mounted share");

    // Failed homeDir device lookup must fail closed
    expect(
      await ArchiveMount.open({
        archiveRoot: archiveDir,
        host: "host-a",
        homeDir: "/fake-home",
        platform: "linux",
        allowLocal: false,
        allowLocalMount: true,
        deviceOf: async (target) => {
          if (target === "/fake-home") return null;
          return target === mountRoot || target.startsWith(`${mountRoot}${NodePath.sep}`)
            ? 200
            : 100;
        },
        isRemoteShare: async () => false,
        isPersistentLocal: async () => true,
      }),
    ).toBe("the archive folder is not a mounted share");

    // Unmounted /data/nas falling through to /data (nested deeper than direct child of mountPoint)
    expect(
      await ArchiveMount.open({
        archiveRoot: nestedDir,
        host: "host-a",
        homeDir: "/fake-home",
        platform: "linux",
        allowLocal: false,
        allowLocalMount: true,
        deviceOf: async (target) =>
          target === mountRoot || target.startsWith(`${mountRoot}${NodePath.sep}`) ? 200 : 100,
        isRemoteShare: async () => false,
        isPersistentLocal: async () => true,
      }),
    ).toBe("the archive folder is not a mounted share");

    // Bare directory on root/home device
    expect(
      await ArchiveMount.open({
        archiveRoot: archiveDir,
        host: "host-a",
        homeDir: "/fake-home",
        platform: "linux",
        allowLocal: false,
        allowLocalMount: true,
        deviceOf: async () => 100,
        isRemoteShare: async () => false,
        isPersistentLocal: async () => true,
      }),
    ).toBe("the archive folder is not a mounted share");
  });
});

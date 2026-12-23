// oxlint-disable effecttsgo/node-builtin-import -- Exercises crash-safe synchronous AppImage install directly against Node fs.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  fsyncDirSync,
  installCrashSafeAppImageUpdater,
  replaceAppImageAtomically,
  type AppImageDoInstallOptions,
  type AppImageUpdaterInternals,
} from "./AppImageInstall.ts";

const ELF_HEADER = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTempDir(prefix = "t3-appimage-install-test-"): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeElf(label: string): Buffer {
  return Buffer.concat([ELF_HEADER, Buffer.from(label)]);
}

function createFakeUpdater(input: {
  readonly installerPath: string | null;
  readonly updateInfoPath?: string;
  readonly sha512?: string;
  readonly onLogWarn?: (message: string) => void;
  readonly onLogError?: (message: string) => void;
}) {
  const emitted: Array<{ readonly event: string; readonly args: Array<unknown> }> = [];
  const errors: Array<Error> = [];
  const spawned: Array<{
    readonly cmd: string;
    readonly args: Array<string>;
    readonly env: NodeJS.ProcessEnv | undefined;
  }> = [];
  let quitHandler: ((exitCode: number) => void) | null = null;
  let quitAndInstallCalled = false;

  const updater: AppImageUpdaterInternals & {
    autoInstallOnAppQuit: boolean;
    install: (isSilent?: boolean, isForceRunAfter?: boolean) => boolean;
    quitAndInstall: (isSilent?: boolean, isForceRunAfter?: boolean) => void;
    addQuitHandler: () => void;
    triggerAppQuit: (exitCode: number) => void;
  } = {
    autoInstallOnAppQuit: true,
    installerPath: input.installerPath,
    downloadedUpdateHelper:
      input.installerPath === null
        ? null
        : {
            file: input.installerPath,
            downloadedFileInfo: {
              isAdminRightsRequired: false,
              ...(input.sha512 ? { sha512: input.sha512 } : {}),
            },
            ...(input.updateInfoPath ? { getUpdateInfoFile: () => input.updateInfoPath! } : {}),
          },
    _logger: {
      info: () => undefined,
      warn: (message: string) => input.onLogWarn?.(message),
      error: (message: string) => input.onLogError?.(message),
    },
    emit(event, ...args) {
      emitted.push({ event, args });
      return true;
    },
    dispatchError(error) {
      errors.push(error);
    },
    async spawnLog(cmd, args = [], env) {
      spawned.push({ cmd, args, env });
      return true;
    },
    doInstall() {
      throw new Error("unpatched doInstall should not be called");
    },
    install(isSilent = false, isForceRunAfter = false) {
      if (quitAndInstallCalled) return false;
      if (this.installerPath == null || this.downloadedUpdateHelper?.downloadedFileInfo == null) {
        this.dispatchError(new Error("No update filepath provided, can't quit and install"));
        return false;
      }
      quitAndInstallCalled = true;
      try {
        return this.doInstall({
          isSilent,
          isForceRunAfter,
          isAdminRightsRequired:
            this.downloadedUpdateHelper.downloadedFileInfo.isAdminRightsRequired === true,
        });
      } catch (error) {
        this.dispatchError(error instanceof Error ? error : new Error(String(error)));
        return false;
      }
    },
    quitAndInstall(isSilent = false, isForceRunAfter = false) {
      const ok = this.install(isSilent, isSilent ? isForceRunAfter : true);
      if (!ok) quitAndInstallCalled = false;
    },
    addQuitHandler() {
      if (!this.autoInstallOnAppQuit) return;
      quitHandler = (exitCode) => {
        if (quitAndInstallCalled || !this.autoInstallOnAppQuit || exitCode !== 0) return;
        this.install(true, false);
      };
    },
    triggerAppQuit(exitCode) {
      quitHandler?.(exitCode);
    },
  };

  return { updater, emitted, errors, spawned };
}

describe("AppImageInstall crash-safe replacement", () => {
  it("stages into target directory, fsyncs temp file before rename, fsyncs dir after rename, preserves open old inode, and cleans up pending files", () => {
    const root = makeTempDir();
    const appDir = NodePath.join(root, "app");
    const pendingDir = NodePath.join(root, "pending");
    NodeFS.mkdirSync(appDir, { recursive: true });
    NodeFS.mkdirSync(pendingDir, { recursive: true });

    const appImagePath = NodePath.join(appDir, "MarsCode-main.AppImage");
    const pendingPath = NodePath.join(pendingDir, "T3-Code-Nightly-x86_64.AppImage");
    const updateInfoPath = NodePath.join(pendingDir, "update-info.json");
    const oldBytes = makeElf("OLD_RUNNING_BINARY");
    const newBytes = makeElf("NEW_UPDATED_BINARY_PAYLOAD");

    NodeFS.writeFileSync(appImagePath, oldBytes, { mode: 0o750 });
    NodeFS.chmodSync(appImagePath, 0o750);
    NodeFS.writeFileSync(pendingPath, newBytes, { mode: 0o755 });
    NodeFS.writeFileSync(
      updateInfoPath,
      JSON.stringify({ fileName: "T3-Code-Nightly-x86_64.AppImage" }),
    );

    const oldFd = NodeFS.openSync(appImagePath, "r");
    cleanups.push(() => NodeFS.closeSync(oldFd));

    const events: Array<string> = [];
    let stagedTmpPath = "";
    const fdLabels = new Map<number, string>();

    const result = replaceAppImageAtomically(
      {
        appImageFile: appImagePath,
        installerPath: pendingPath,
        updateInfoPath,
      },
      {
        pid: 4242,
        randomSuffix: () => "abc123",
        fs: {
          openSync: ((path: NodeFS.PathLike, flags: NodeFS.OpenMode, mode?: NodeFS.Mode) => {
            const fd = NodeFS.openSync(path, flags, mode);
            const pathStr = String(path);
            if (pathStr.includes(".update.4242.abc123")) {
              stagedTmpPath = pathStr;
              fdLabels.set(fd, "tmp");
              events.push(`open-tmp:${NodePath.dirname(pathStr)}`);
            } else if (pathStr === appDir) {
              fdLabels.set(fd, "dir");
              events.push("open-dir");
            }
            return fd;
          }) as typeof NodeFS.openSync,
          fchmodSync: (fd, mode) => {
            if (fdLabels.get(fd) === "tmp") events.push(`fchmod:${(mode as number).toString(8)}`);
            NodeFS.fchmodSync(fd, mode);
          },
          fsyncSync: (fd) => {
            const label = fdLabels.get(fd);
            if (label) events.push(`fsync-${label}`);
            NodeFS.fsyncSync(fd);
          },
          closeSync: (fd) => {
            if (fdLabels.get(fd) === "tmp") events.push("close-tmp");
            fdLabels.delete(fd);
            NodeFS.closeSync(fd);
          },
          renameSync: (oldPath, newPath) => {
            events.push(
              `rename:${NodePath.basename(String(oldPath))}->${NodePath.basename(String(newPath))}`,
            );
            NodeFS.renameSync(oldPath, newPath);
          },
          unlinkSync: (path) => {
            events.push(`unlink:${NodePath.basename(String(path))}`);
            NodeFS.unlinkSync(path);
          },
        },
      },
    );

    expect(result).toEqual({ destination: appImagePath, filenameUpdated: false, dirSynced: true });
    expect(NodePath.dirname(stagedTmpPath)).toBe(appDir);
    expect(events).toEqual([
      `open-tmp:${appDir}`,
      "fchmod:750",
      "fsync-tmp",
      "close-tmp",
      "rename:.MarsCode-main.AppImage.update.4242.abc123->MarsCode-main.AppImage",
      "open-dir",
      "fsync-dir",
      "unlink:T3-Code-Nightly-x86_64.AppImage",
      "unlink:update-info.json",
    ]);

    expect(NodeFS.readFileSync(appImagePath)).toEqual(newBytes);
    expect(NodeFS.statSync(appImagePath).mode & 0o777).toBe(0o750);
    expect(NodeFS.existsSync(pendingPath)).toBe(false);
    expect(NodeFS.existsSync(updateInfoPath)).toBe(false);
    expect(NodeFS.readdirSync(appDir)).toEqual(["MarsCode-main.AppImage"]);

    const oldReadBack = Buffer.alloc(oldBytes.length);
    NodeFS.readSync(oldFd, oldReadBack, 0, oldBytes.length, 0);
    expect(oldReadBack).toEqual(oldBytes);
  });

  it("rolls back temp file and leaves existing AppImage and pending file intact on fsync or rename failure", () => {
    for (const failAt of ["fsync", "rename"] as const) {
      const root = makeTempDir();
      const appDir = NodePath.join(root, "app");
      const pendingDir = NodePath.join(root, "pending");
      NodeFS.mkdirSync(appDir, { recursive: true });
      NodeFS.mkdirSync(pendingDir, { recursive: true });

      const appImagePath = NodePath.join(appDir, "MarsCode-main.AppImage");
      const pendingPath = NodePath.join(pendingDir, "update.AppImage");
      const oldBytes = makeElf("OLD_STABLE");
      const newBytes = makeElf("NEW_CANDIDATE");
      NodeFS.writeFileSync(appImagePath, oldBytes, { mode: 0o755 });
      NodeFS.writeFileSync(pendingPath, newBytes, { mode: 0o755 });

      const ioError = Object.assign(new Error(`injected ${failAt} EIO`), { code: "EIO" });
      expect(() =>
        replaceAppImageAtomically(
          { appImageFile: appImagePath, installerPath: pendingPath },
          {
            fs:
              failAt === "fsync"
                ? {
                    fsyncSync: () => {
                      throw ioError;
                    },
                  }
                : {
                    renameSync: () => {
                      throw ioError;
                    },
                  },
          },
        ),
      ).toThrow(`injected ${failAt} EIO`);

      expect(NodeFS.readFileSync(appImagePath)).toEqual(oldBytes);
      expect(NodeFS.readFileSync(pendingPath)).toEqual(newBytes);
      expect(NodeFS.readdirSync(appDir)).toEqual(["MarsCode-main.AppImage"]);
    }
  });

  it("rejects empty, non-ELF, missing, and non-regular sources without touching existing AppImage", () => {
    const root = makeTempDir();
    const appDir = NodePath.join(root, "app");
    const pendingDir = NodePath.join(root, "pending");
    NodeFS.mkdirSync(appDir, { recursive: true });
    NodeFS.mkdirSync(pendingDir, { recursive: true });

    const appImagePath = NodePath.join(appDir, "MarsCode-main.AppImage");
    const oldBytes = makeElf("STABLE_APPIMAGE");
    NodeFS.writeFileSync(appImagePath, oldBytes, { mode: 0o755 });

    const zeroFile = NodePath.join(pendingDir, "zero.AppImage");
    NodeFS.writeFileSync(zeroFile, "");
    const htmlFile = NodePath.join(pendingDir, "error.AppImage");
    NodeFS.writeFileSync(htmlFile, "<!DOCTYPE html><html>502 Bad Gateway</html>");
    const scriptFile = NodePath.join(pendingDir, "script.AppImage");
    NodeFS.writeFileSync(scriptFile, "#!/bin/sh\necho nope\n");
    const subDir = NodePath.join(pendingDir, "dir.AppImage");
    NodeFS.mkdirSync(subDir);

    for (const badPath of [
      zeroFile,
      htmlFile,
      scriptFile,
      subDir,
      NodePath.join(pendingDir, "missing.AppImage"),
    ]) {
      expect(() =>
        replaceAppImageAtomically({ appImageFile: appImagePath, installerPath: badPath }),
      ).toThrow();
    }

    expect(() =>
      replaceAppImageAtomically({ appImageFile: undefined, installerPath: zeroFile }),
    ).toThrow(/APPIMAGE env is not defined/);
    expect(() =>
      replaceAppImageAtomically({
        appImageFile: "relative/MarsCode.AppImage",
        installerPath: zeroFile,
      }),
    ).toThrow(/not a valid absolute path/);

    expect(NodeFS.readFileSync(appImagePath)).toEqual(oldBytes);
    expect(NodeFS.readdirSync(appDir)).toEqual(["MarsCode-main.AppImage"]);
  });

  it("fails safely without modifying existing AppImage when target directory is not writable", () => {
    const root = makeTempDir();
    const appDir = NodePath.join(root, "readonly-app");
    const pendingDir = NodePath.join(root, "pending");
    NodeFS.mkdirSync(appDir, { recursive: true });
    NodeFS.mkdirSync(pendingDir, { recursive: true });

    const appImagePath = NodePath.join(appDir, "MarsCode-main.AppImage");
    const pendingPath = NodePath.join(pendingDir, "new.AppImage");
    const oldBytes = makeElf("OLD_BINARY");
    const newBytes = makeElf("NEW_BINARY");
    NodeFS.writeFileSync(appImagePath, oldBytes, { mode: 0o755 });
    NodeFS.writeFileSync(pendingPath, newBytes, { mode: 0o755 });

    const accessDenied = Object.assign(new Error("EACCES"), { code: "EACCES" });
    expect(() =>
      replaceAppImageAtomically(
        { appImageFile: appImagePath, installerPath: pendingPath, isAdminRightsRequired: true },
        {
          fs: {
            accessSync: () => {
              throw accessDenied;
            },
          },
        },
      ),
    ).toThrow(/administrator privileges required/);

    expect(NodeFS.readFileSync(appImagePath)).toEqual(oldBytes);
    expect(NodeFS.readFileSync(pendingPath)).toEqual(newBytes);
  });

  it("updates versioned filenames cleanly and removes old version only after new file is committed", () => {
    const root = makeTempDir();
    const appDir = NodePath.join(root, "app");
    const pendingDir = NodePath.join(root, "pending");
    NodeFS.mkdirSync(appDir, { recursive: true });
    NodeFS.mkdirSync(pendingDir, { recursive: true });

    const oldPath = NodePath.join(appDir, "MarsCode-1.0.0.AppImage");
    const pendingPath = NodePath.join(pendingDir, "MarsCode-1.0.1.AppImage");
    const expectedNewPath = NodePath.join(appDir, "MarsCode-1.0.1.AppImage");
    NodeFS.writeFileSync(oldPath, makeElf("V100"), { mode: 0o755 });
    NodeFS.writeFileSync(pendingPath, makeElf("V101"), { mode: 0o755 });

    const result = replaceAppImageAtomically({
      appImageFile: oldPath,
      installerPath: pendingPath,
    });

    expect(result).toEqual({
      destination: expectedNewPath,
      filenameUpdated: true,
      dirSynced: true,
    });
    expect(NodeFS.existsSync(oldPath)).toBe(false);
    expect(NodeFS.readFileSync(expectedNewPath)).toEqual(makeElf("V101"));
    expect(NodeFS.existsSync(pendingPath)).toBe(false);
  });

  it("fsyncDirSync ignores EINVAL/EROFS/EBADF but propagates EIO and ENOSPC", () => {
    for (const ignorable of ["EINVAL", "EROFS", "EBADF"] as const) {
      expect(() =>
        fsyncDirSync("/tmp", {
          openSync: (() => 99) as unknown as typeof NodeFS.openSync,
          fsyncSync: () => {
            throw Object.assign(new Error(ignorable), { code: ignorable });
          },
          closeSync: () => undefined,
        }),
      ).not.toThrow();
    }

    for (const fatal of ["EIO", "ENOSPC"] as const) {
      expect(() =>
        fsyncDirSync("/tmp", {
          openSync: (() => 99) as unknown as typeof NodeFS.openSync,
          fsyncSync: () => {
            throw Object.assign(new Error(fatal), { code: fatal });
          },
          closeSync: () => undefined,
        }),
      ).toThrow(fatal);
    }
  });

  it("covers both quitAndInstall and autoInstallOnAppQuit paths when patched onto AppImageUpdater", () => {
    const root1 = makeTempDir();
    const app1 = NodePath.join(root1, "MarsCode-main.AppImage");
    const pending1 = NodePath.join(root1, "pending-1.AppImage");
    const info1 = NodePath.join(root1, "update-info.json");
    NodeFS.writeFileSync(app1, makeElf("OLD1"), { mode: 0o755 });
    NodeFS.writeFileSync(pending1, makeElf("NEW1"), { mode: 0o755 });
    NodeFS.writeFileSync(info1, "{}");

    const {
      updater: quitUpdater,
      spawned,
      errors,
    } = createFakeUpdater({
      installerPath: pending1,
      updateInfoPath: info1,
    });
    const env1: NodeJS.ProcessEnv = {
      APPIMAGE: app1,
      APPDIR: "/tmp/.mount_MarsCoOld",
      LD_LIBRARY_PATH: "/tmp/.mount_MarsCoOld/usr/lib:/usr/local/lib",
    };
    installCrashSafeAppImageUpdater(quitUpdater, { deps: { env: () => env1 } });
    installCrashSafeAppImageUpdater(quitUpdater, { deps: { env: () => env1 } });

    quitUpdater.quitAndInstall(true, true);
    expect(errors).toEqual([]);
    expect(NodeFS.readFileSync(app1)).toEqual(makeElf("NEW1"));
    expect(NodeFS.existsSync(pending1)).toBe(false);
    expect(NodeFS.existsSync(info1)).toBe(false);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.cmd).toBe("bash");
    expect(spawned[0]?.args.at(-1)).toBe(app1);
    expect(spawned[0]?.env?.APPIMAGE).toBeUndefined();
    expect(spawned[0]?.env?.APPDIR).toBeUndefined();
    expect(spawned[0]?.env?.LD_LIBRARY_PATH).toBe("/usr/local/lib");
    expect(spawned[0]?.env?.APPIMAGE_SILENT_INSTALL).toBe("true");

    const root2 = makeTempDir();
    const app2 = NodePath.join(root2, "MarsCode-1.0.0.AppImage");
    const pending2 = NodePath.join(root2, "MarsCode-1.0.1.AppImage");
    const newApp2 = NodePath.join(root2, "MarsCode-1.0.1.AppImage");
    NodeFS.writeFileSync(app2, makeElf("OLD2"), { mode: 0o755 });
    NodeFS.writeFileSync(pending2, makeElf("NEW2"), { mode: 0o755 });

    const execCalls: Array<{
      readonly cmd: string;
      readonly args: ReadonlyArray<string>;
      readonly env: NodeJS.ProcessEnv | undefined;
    }> = [];
    const {
      updater: autoUpdaterMock,
      emitted,
      errors: autoErrors,
    } = createFakeUpdater({
      installerPath: pending2,
    });
    installCrashSafeAppImageUpdater(autoUpdaterMock, {
      deps: {
        env: () => ({
          APPIMAGE: app2,
          APPDIR: "/tmp/.mount_MarsCoQuit",
        }),
        execFileSync: ((
          cmd: string,
          args: ReadonlyArray<string>,
          opts?: { env?: NodeJS.ProcessEnv },
        ) => {
          execCalls.push({ cmd, args, env: opts?.env });
          return Buffer.alloc(0);
        }) as unknown as typeof import("node:child_process").execFileSync,
      },
    });
    autoUpdaterMock.addQuitHandler();
    autoUpdaterMock.triggerAppQuit(0);

    expect(autoErrors).toEqual([]);
    expect(NodeFS.readFileSync(newApp2)).toEqual(makeElf("NEW2"));
    expect(NodeFS.existsSync(app2)).toBe(false);
    expect(emitted).toEqual([{ event: "appimage-filename-updated", args: [newApp2] }]);
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]?.cmd).toBe(newApp2);
    expect(execCalls[0]?.env?.APPIMAGE_SILENT_INSTALL).toBe("true");
    expect(execCalls[0]?.env?.APPIMAGE_EXIT_AFTER_INSTALL).toBe("true");
    expect(execCalls[0]?.env?.APPIMAGE).toBeUndefined();
    expect(execCalls[0]?.env?.APPDIR).toBeUndefined();
  });

  it("handles missing installerPath cleanly via dispatchError", () => {
    const { updater, errors } = createFakeUpdater({ installerPath: null });
    installCrashSafeAppImageUpdater(updater);
    const ok = updater.doInstall({
      isSilent: true,
      isForceRunAfter: true,
      isAdminRightsRequired: false,
    } satisfies AppImageDoInstallOptions);
    expect(ok).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/No update filepath provided/);
  });

  it("suppresses unhandled rejection if spawnLog rejects asynchronously", async () => {
    const root = makeTempDir();
    const appPath = NodePath.join(root, "MarsCode-main.AppImage");
    const pendingPath = NodePath.join(root, "new.AppImage");
    NodeFS.writeFileSync(appPath, makeElf("OLD"), { mode: 0o755 });
    NodeFS.writeFileSync(pendingPath, makeElf("NEW"), { mode: 0o755 });

    const logged = Promise.withResolvers<string>();
    const { updater } = createFakeUpdater({
      installerPath: pendingPath,
      onLogError: (message) => logged.resolve(message),
    });
    updater.spawnLog = vi.fn(async () => {
      throw new Error("spawn ENOENT");
    });

    installCrashSafeAppImageUpdater(updater, {
      deps: { env: () => ({ APPIMAGE: appPath }) },
    });
    expect(updater.install(true, true)).toBe(true);
    expect(await logged.promise).toContain("spawn ENOENT");
  });

  it("rejects sha512 mismatch during staged copy without modifying existing AppImage", () => {
    const root = makeTempDir();
    const appDir = NodePath.join(root, "app");
    const pendingDir = NodePath.join(root, "pending");
    NodeFS.mkdirSync(appDir, { recursive: true });
    NodeFS.mkdirSync(pendingDir, { recursive: true });

    const appImagePath = NodePath.join(appDir, "MarsCode-main.AppImage");
    const pendingPath = NodePath.join(pendingDir, "truncated.AppImage");
    const oldBytes = makeElf("STABLE_BINARY");
    const truncatedBytes = Buffer.concat([ELF_HEADER, Buffer.alloc(60, 0x41)]);
    const expectedFullBytes = makeElf("FULL_EXPECTED_BINARY");
    const expectedSha512 = NodeCrypto.createHash("sha512")
      .update(expectedFullBytes)
      .digest("base64");

    NodeFS.writeFileSync(appImagePath, oldBytes, { mode: 0o755 });
    NodeFS.writeFileSync(pendingPath, truncatedBytes, { mode: 0o755 });

    const { updater, errors, spawned } = createFakeUpdater({
      installerPath: pendingPath,
      sha512: expectedSha512,
    });
    installCrashSafeAppImageUpdater(updater, {
      deps: { env: () => ({ APPIMAGE: appImagePath }) },
    });

    expect(updater.install(true, true)).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/sha512 mismatch/);
    expect(spawned).toEqual([]);
    expect(NodeFS.readFileSync(appImagePath)).toEqual(oldBytes);
    expect(NodeFS.readFileSync(pendingPath)).toEqual(truncatedBytes);
    expect(NodeFS.readdirSync(appDir)).toEqual(["MarsCode-main.AppImage"]);
  });

  it("logs warning, preserves pending files, and still relaunches when post-rename dir fsync fails", () => {
    const root = makeTempDir();
    const appDir = NodePath.join(root, "app");
    const pendingDir = NodePath.join(root, "pending");
    NodeFS.mkdirSync(appDir, { recursive: true });
    NodeFS.mkdirSync(pendingDir, { recursive: true });

    const appImagePath = NodePath.join(appDir, "MarsCode-main.AppImage");
    const pendingPath = NodePath.join(pendingDir, "update.AppImage");
    const updateInfoPath = NodePath.join(pendingDir, "update-info.json");
    const newBytes = makeElf("NEW_AFTER_DIR_FSYNC_FAIL");
    NodeFS.writeFileSync(appImagePath, makeElf("OLD"), { mode: 0o755 });
    NodeFS.writeFileSync(pendingPath, newBytes, { mode: 0o755 });
    NodeFS.writeFileSync(updateInfoPath, "{}");

    const warnings: Array<string> = [];
    const { updater, errors, spawned } = createFakeUpdater({
      installerPath: pendingPath,
      updateInfoPath,
      onLogWarn: (msg) => warnings.push(msg),
    });

    installCrashSafeAppImageUpdater(updater, {
      deps: {
        env: () => ({ APPIMAGE: appImagePath }),
        fs: {
          openSync: ((path: NodeFS.PathLike, flags: NodeFS.OpenMode, mode?: NodeFS.Mode) => {
            if (String(path) === appDir) {
              throw Object.assign(new Error("EACCES dir open"), { code: "EACCES" });
            }
            return NodeFS.openSync(path, flags, mode);
          }) as typeof NodeFS.openSync,
        },
      },
    });

    expect(updater.install(true, true)).toBe(true);
    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Post-rename directory fsync failed/);
    expect(NodeFS.readFileSync(appImagePath)).toEqual(newBytes);
    expect(NodeFS.existsSync(pendingPath)).toBe(true);
    expect(NodeFS.existsSync(updateInfoPath)).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args.at(-1)).toBe(appImagePath);
  });

  it("removes dead-PID orphan temp files while leaving live-PID temp files untouched", () => {
    const root = makeTempDir();
    const appDir = NodePath.join(root, "app");
    const pendingDir = NodePath.join(root, "pending");
    NodeFS.mkdirSync(appDir, { recursive: true });
    NodeFS.mkdirSync(pendingDir, { recursive: true });

    const appImagePath = NodePath.join(appDir, "MarsCode-main.AppImage");
    const pendingPath = NodePath.join(pendingDir, "new.AppImage");
    const deadOrphan = NodePath.join(appDir, ".MarsCode-main.AppImage.update.999999.dead01");
    const liveTemp = NodePath.join(appDir, ".MarsCode-main.AppImage.update.12345.live01");
    const unrelatedFile = NodePath.join(appDir, ".MarsCode-main.AppImage.sha");
    NodeFS.writeFileSync(appImagePath, makeElf("OLD"), { mode: 0o755 });
    NodeFS.writeFileSync(pendingPath, makeElf("NEW"), { mode: 0o755 });
    NodeFS.writeFileSync(deadOrphan, "stale-partial");
    NodeFS.writeFileSync(liveTemp, "in-flight");
    NodeFS.writeFileSync(unrelatedFile, "sha");

    replaceAppImageAtomically(
      { appImageFile: appImagePath, installerPath: pendingPath },
      {
        isPidAlive: (pid) => pid === 12345,
      },
    );

    expect(NodeFS.existsSync(deadOrphan)).toBe(false);
    expect(NodeFS.existsSync(liveTemp)).toBe(true);
    expect(NodeFS.existsSync(unrelatedFile)).toBe(true);
  });

  it("bounds orphan cleanup directory scans and unlinks per update and always closes Dir", () => {
    const root1 = makeTempDir();
    const appDir1 = NodePath.join(root1, "app");
    const pendingDir1 = NodePath.join(root1, "pending");
    NodeFS.mkdirSync(appDir1, { recursive: true });
    NodeFS.mkdirSync(pendingDir1, { recursive: true });
    const appPath1 = NodePath.join(appDir1, "MarsCode-main.AppImage");
    const pendingPath1 = NodePath.join(pendingDir1, "new.AppImage");
    NodeFS.writeFileSync(appPath1, makeElf("OLD1"), { mode: 0o755 });
    NodeFS.writeFileSync(pendingPath1, makeElf("NEW1"), { mode: 0o755 });

    let scanReads = 0;
    let scanClosed = false;
    replaceAppImageAtomically(
      { appImageFile: appPath1, installerPath: pendingPath1 },
      {
        isPidAlive: () => false,
        fs: {
          opendirSync: (() => ({
            readSync: () => {
              scanReads += 1;
              return { name: `unrelated-${scanReads}.bin` } as NodeFS.Dirent;
            },
            closeSync: () => {
              scanClosed = true;
            },
          })) as unknown as typeof NodeFS.opendirSync,
        },
      },
    );
    expect(scanReads).toBe(256);
    expect(scanClosed).toBe(true);

    const root2 = makeTempDir();
    const appDir2 = NodePath.join(root2, "app");
    const pendingDir2 = NodePath.join(root2, "pending");
    NodeFS.mkdirSync(appDir2, { recursive: true });
    NodeFS.mkdirSync(pendingDir2, { recursive: true });
    const appPath2 = NodePath.join(appDir2, "MarsCode-main.AppImage");
    const pendingPath2 = NodePath.join(pendingDir2, "new.AppImage");
    NodeFS.writeFileSync(appPath2, makeElf("OLD2"), { mode: 0o755 });
    NodeFS.writeFileSync(pendingPath2, makeElf("NEW2"), { mode: 0o755 });
    for (let i = 0; i < 12; i += 1) {
      NodeFS.writeFileSync(
        NodePath.join(appDir2, `.MarsCode-main.AppImage.update.999999.dead${i}`),
        "orphan",
      );
    }

    let unlinkReads = 0;
    let unlinkClosed = false;
    const removedOrphans: Array<string> = [];
    replaceAppImageAtomically(
      { appImageFile: appPath2, installerPath: pendingPath2 },
      {
        isPidAlive: () => false,
        fs: {
          opendirSync: ((path: NodeFS.PathLike) => {
            const realDir = NodeFS.opendirSync(path);
            return {
              readSync: () => {
                unlinkReads += 1;
                return realDir.readSync();
              },
              closeSync: () => {
                unlinkClosed = true;
                realDir.closeSync();
              },
            };
          }) as unknown as typeof NodeFS.opendirSync,
          rmSync: (path, options) => {
            if (String(path).includes(".update.999999.")) {
              removedOrphans.push(NodePath.basename(String(path)));
            }
            NodeFS.rmSync(path, options);
          },
        },
      },
    );
    expect(removedOrphans).toHaveLength(8);
    expect(unlinkClosed).toBe(true);
    expect(unlinkReads).toBeLessThanOrEqual(12);
    const remainingOrphans = NodeFS.readdirSync(appDir2).filter((name) =>
      name.includes(".update.999999."),
    );
    expect(remainingOrphans).toHaveLength(4);
  });

  it("does not unlink newly installed AppImage when installerPath points to destination through a symlinked directory", () => {
    const root = makeTempDir();
    const realDir = NodePath.join(root, "real");
    const linkDir = NodePath.join(root, "link");
    NodeFS.mkdirSync(realDir, { recursive: true });
    NodeFS.symlinkSync(realDir, linkDir);

    const appImagePath = NodePath.join(realDir, "MarsCode-main.AppImage");
    const aliasedInstallerPath = NodePath.join(linkDir, "MarsCode-main.AppImage");
    const payload = makeElf("SAME_FILE_VIA_SYMLINK_DIR");
    NodeFS.writeFileSync(appImagePath, payload, { mode: 0o755 });

    const result = replaceAppImageAtomically({
      appImageFile: appImagePath,
      installerPath: aliasedInstallerPath,
    });

    expect(result.destination).toBe(appImagePath);
    expect(NodeFS.existsSync(appImagePath)).toBe(true);
    expect(NodeFS.readFileSync(appImagePath)).toEqual(payload);
  });
});

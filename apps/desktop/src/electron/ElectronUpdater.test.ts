// oxlint-disable effecttsgo/node-builtin-import -- Intercepts the spawn electron-updater requires natively and builds a real ELF test binary.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { autoUpdater } from "electron-updater";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import { vi } from "vite-plus/test";

// electron-updater requires Electron natively, outside vi.mock's reach, and builds its
// autoUpdater singleton as soon as it is imported.
const { nativeUpdater, electronAppEvents } = vi.hoisted(() => {
  const NodeModule = process.getBuiltinModule("node:module");
  const NodeEvents = process.getBuiltinModule("node:events");
  const require = NodeModule.createRequire(import.meta.url);
  const electronPath = NodeModule.createRequire(require.resolve("electron-updater")).resolve(
    "electron",
  );
  const appEvents = new NodeEvents.EventEmitter();
  const electronModule = new NodeModule.Module(electronPath);
  electronModule.filename = electronPath;
  electronModule.loaded = true;
  electronModule.exports = {
    app: {
      getVersion: () => "1.0.0",
      getName: () => "T3 Code",
      isPackaged: true,
      quit: () => undefined,
      once: (event: string, listener: (...args: Array<unknown>) => void) =>
        appEvents.once(event, listener),
      on: (event: string, listener: (...args: Array<unknown>) => void) =>
        appEvents.on(event, listener),
    },
    autoUpdater: new NodeEvents.EventEmitter(),
  };
  require.cache[electronPath] = electronModule;
  return {
    nativeUpdater: electronModule.exports.autoUpdater as InstanceType<
      typeof NodeEvents.EventEmitter
    >,
    electronAppEvents: appEvents as InstanceType<typeof NodeEvents.EventEmitter>,
  };
});

import * as ElectronUpdater from "./ElectronUpdater.ts";

const childProcess = NodeModule.createRequire(import.meta.url)("node:child_process") as {
  spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => NodeChildProcess.ChildProcess;
};

const ELF_PROBE_C_SOURCE = [
  "#include <dirent.h>",
  "#include <stdio.h>",
  "#include <stdlib.h>",
  'static const char *get_or_unset(const char *name) { const char *v = getenv(name); return v ? v : "<unset>"; }',
  "int main(void) {",
  '  const char *fd_path = getenv("T3_TEST_FD_REPORT");',
  '  const char *env_path = getenv("T3_TEST_ENV_REPORT");',
  "  if (fd_path) {",
  '    DIR *d = opendir("/proc/self/fd");',
  '    FILE *f = fopen(fd_path, "w");',
  "    if (d && f) {",
  "      struct dirent *e;",
  "      while ((e = readdir(d)) != NULL) {",
  "        if (e->d_name[0] != '.') fprintf(f, \"%s\\n\", e->d_name);",
  "      }",
  "    }",
  "    if (f) fclose(f);",
  "    if (d) closedir(d);",
  "  }",
  "  if (env_path) {",
  '    FILE *f = fopen(env_path, "w");',
  "    if (f) {",
  '      fprintf(f, "APPIMAGE=%s\\n", get_or_unset("APPIMAGE"));',
  '      fprintf(f, "APPDIR=%s\\n", get_or_unset("APPDIR"));',
  '      fprintf(f, "LD_LIBRARY_PATH=%s\\n", get_or_unset("LD_LIBRARY_PATH"));',
  '      fprintf(f, "GSETTINGS_SCHEMA_DIR=%s\\n", get_or_unset("GSETTINGS_SCHEMA_DIR"));',
  '      fprintf(f, "APPIMAGE_SILENT_INSTALL=%s\\n", get_or_unset("APPIMAGE_SILENT_INSTALL"));',
  '      fprintf(f, "APPIMAGE_EXIT_AFTER_INSTALL=%s\\n", get_or_unset("APPIMAGE_EXIT_AFTER_INSTALL"));',
  "      fclose(f);",
  "    }",
  "  }",
  "  return 0;",
  "}",
  "",
].join("\n");

function compileLinuxElfProbe(outputPath: string): void {
  NodeChildProcess.execFileSync("cc", ["-x", "c", "-", "-o", outputPath], {
    input: ELF_PROBE_C_SOURCE,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "darwin")(
  "ElectronUpdater macOS install",
  () => {
    it.effect(
      "retries a failed macOS install without fetching the staged archive again and stages a replacement",
      () =>
        Effect.gen(function* () {
          const updater = yield* ElectronUpdater.ElectronUpdater;
          autoUpdater.logger = null;
          yield* updater.setAutoInstallOnAppQuit(false);
          const checkForUpdates = vi
            .fn(() => nativeUpdater.emit("update-downloaded"))
            .mockImplementationOnce(() =>
              nativeUpdater.emit("error", new Error("Local feed unavailable")),
            );
          const quitAndInstall = vi.fn().mockImplementationOnce(() => {
            nativeUpdater.emit("error", new Error("Installer refused to relaunch"));
          });
          Object.assign(nativeUpdater, { checkForUpdates, quitAndInstall });
          const before = nativeUpdater.listenerCount("update-downloaded");
          const failure = yield* Effect.flip(updater.prepareInstall);
          assert.equal(failure._tag, "ElectronUpdaterQuitAndInstallError");
          assert.equal(nativeUpdater.listenerCount("update-downloaded"), before);
          assert.equal(quitAndInstall.mock.calls.length, 0);
          checkForUpdates.mockClear();
          checkForUpdates.mockImplementationOnce(() => true);
          const slow = yield* updater.prepareInstall.pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust("45 seconds");
          assert.equal((yield* Fiber.join(slow))._tag, "ElectronUpdaterQuitAndInstallError");
          const retry = yield* updater.prepareInstall.pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          assert.equal(checkForUpdates.mock.calls.length, 1);
          nativeUpdater.emit("update-downloaded");
          yield* Fiber.join(retry);
          assert.equal(nativeUpdater.listenerCount("update-downloaded"), before);
          assert.equal(quitAndInstall.mock.calls.length, 0);
          const onError = vi.fn();
          yield* updater.on("error", onError);
          const install = updater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
          yield* install;
          assert.equal(onError.mock.calls.length, 1);

          yield* updater.prepareInstall;
          yield* install;
          assert.equal(checkForUpdates.mock.calls.length, 1);
          assert.equal(quitAndInstall.mock.calls.length, 2);

          autoUpdater.emit("update-downloaded", {
            version: "1.0.2",
            downloadedFile: "/cache/update.zip",
            files: [],
            path: "update.zip",
            sha512: "test",
            releaseDate: "2026-12-14T00:00:00Z",
          });
          yield* updater.prepareInstall;
          assert.equal(checkForUpdates.mock.calls.length, 2);
        }).pipe(Effect.provide(ElectronUpdater.layer)),
    );
  },
);

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "ElectronUpdater AppImage install",
  () => {
    it.live(
      "relaunches the installed AppImage ELF without the updating process's descriptors",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-install-" });
          const appImagePath = path.join(dir, "T3-Code.AppImage");
          const pendingDir = path.join(dir, "pending");
          const stagedPath = path.join(pendingDir, "T3-Code-1.0.1.AppImage");
          const fdReportPath = path.join(dir, "relaunched-fds.txt");
          const envReportPath = path.join(dir, "relaunched-env.txt");
          const oldBytes = Buffer.concat([
            Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
            Buffer.from("old AppImage"),
          ]);
          yield* fileSystem.makeDirectory(pendingDir, { recursive: true });
          yield* fileSystem.writeFile(appImagePath, oldBytes);
          yield* Effect.sync(() => compileLinuxElfProbe(stagedPath));
          const newBytes = Buffer.from(yield* fileSystem.readFile(stagedPath));
          const expectedSha512 = NodeCrypto.createHash("sha512").update(newBytes).digest("base64");

          yield* Effect.acquireRelease(
            Effect.sync(() => {
              vi.stubEnv("APPIMAGE", appImagePath);
              vi.stubEnv("APPDIR", "/tmp/.mount_MarsCoOld123");
              vi.stubEnv(
                "LD_LIBRARY_PATH",
                "/tmp/.mount_MarsCoOld123/usr/lib:/tmp/.mount_MarsCoOlder456/usr/lib:/opt/user/lib",
              );
              vi.stubEnv(
                "GSETTINGS_SCHEMA_DIR",
                "/tmp/.mount_MarsCoOld123/usr/share/glib-2.0/schemas",
              );
              vi.stubEnv("T3_TEST_FD_REPORT", fdReportPath);
              vi.stubEnv("T3_TEST_ENV_REPORT", envReportPath);
            }),
            () => Effect.sync(() => vi.unstubAllEnvs()),
          );

          autoUpdater.logger = null;
          Object.assign(autoUpdater, {
            quitAndInstallCalled: false,
            downloadedUpdateHelper: {
              file: stagedPath,
              downloadedFileInfo: { isAdminRightsRequired: false, sha512: expectedSha512 },
            },
          });

          const relaunched = yield* Deferred.make<void>();
          const realSpawn = childProcess.spawn;
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              childProcess.spawn = (command, args, options) => {
                const child = realSpawn(
                  "bash",
                  ["-c", 'exec 7</dev/null; exec "$@"', "leaky-parent", command, ...args],
                  options,
                );
                child.once("exit", () => Deferred.doneUnsafe(relaunched, Effect.void));
                return child;
              };
              NodeModule.syncBuiltinESMExports();
            }),
            () =>
              Effect.sync(() => {
                childProcess.spawn = realSpawn;
                NodeModule.syncBuiltinESMExports();
              }),
          );

          const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
          yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });
          yield* Deferred.await(relaunched);

          assert.deepEqual(Buffer.from(yield* fileSystem.readFile(appImagePath)), newBytes);
          assert.strictEqual(yield* fileSystem.exists(stagedPath), false);
          const descriptors = (yield* fileSystem.readFileString(fdReportPath)).trim().split("\n");
          assert.notInclude(
            descriptors,
            "7",
            `relaunched AppImage inherited the updating process's fd 7 (open fds: ${descriptors.join(" ")})`,
          );
          const envReport = (yield* fileSystem.readFileString(envReportPath)).trim().split("\n");
          assert.deepEqual(envReport, [
            "APPIMAGE=<unset>",
            "APPDIR=<unset>",
            "LD_LIBRARY_PATH=/opt/user/lib",
            "GSETTINGS_SCHEMA_DIR=<unset>",
            "APPIMAGE_SILENT_INSTALL=true",
            "APPIMAGE_EXIT_AFTER_INSTALL=<unset>",
          ]);
        }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );

    it.live("installs crash-safely on real autoInstallOnAppQuit quit event", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-autoquit-" });
        const appImagePath = path.join(dir, "T3-Code.AppImage");
        const pendingDir = path.join(dir, "pending");
        const stagedPath = path.join(pendingDir, "T3-Code-1.0.2.AppImage");
        const envReportPath = path.join(dir, "autoquit-env.txt");
        const oldBytes = Buffer.concat([
          Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
          Buffer.from("old AppImage"),
        ]);
        yield* fileSystem.makeDirectory(pendingDir, { recursive: true });
        yield* fileSystem.writeFile(appImagePath, oldBytes);
        yield* Effect.sync(() => compileLinuxElfProbe(stagedPath));
        const newBytes = Buffer.from(yield* fileSystem.readFile(stagedPath));
        const expectedSha512 = NodeCrypto.createHash("sha512").update(newBytes).digest("base64");

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            vi.stubEnv("APPIMAGE", appImagePath);
            vi.stubEnv("APPDIR", "/tmp/.mount_MarsCoQuit999");
            vi.stubEnv("LD_LIBRARY_PATH", "/tmp/.mount_MarsCoQuit999/usr/lib:/opt/user/lib");
            vi.stubEnv(
              "GSETTINGS_SCHEMA_DIR",
              "/tmp/.mount_MarsCoQuit999/usr/share/glib-2.0/schemas",
            );
            vi.stubEnv("T3_TEST_ENV_REPORT", envReportPath);
          }),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        electronAppEvents.removeAllListeners("quit");
        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          quitAndInstallCalled: false,
          quitHandlerAdded: false,
          downloadedUpdateHelper: {
            file: stagedPath,
            downloadedFileInfo: { isAdminRightsRequired: false, sha512: expectedSha512 },
          },
        });

        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.setAutoInstallOnAppQuit(true);
        (autoUpdater as unknown as { addQuitHandler: () => void }).addQuitHandler();
        assert.strictEqual(electronAppEvents.listenerCount("quit"), 1);

        electronAppEvents.emit("quit", {}, 0);

        assert.deepEqual(Buffer.from(yield* fileSystem.readFile(appImagePath)), newBytes);
        assert.strictEqual(yield* fileSystem.exists(stagedPath), false);
        const envReport = (yield* fileSystem.readFileString(envReportPath)).trim().split("\n");
        assert.deepEqual(envReport, [
          "APPIMAGE=<unset>",
          "APPDIR=<unset>",
          "LD_LIBRARY_PATH=/opt/user/lib",
          "GSETTINGS_SCHEMA_DIR=<unset>",
          "APPIMAGE_SILENT_INSTALL=true",
          "APPIMAGE_EXIT_AFTER_INSTALL=true",
        ]);
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );

    it.live("preserves the existing AppImage when the staged update is empty or non-ELF", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-appimage-invalid-" });
        const appImagePath = path.join(dir, "T3-Code.AppImage");
        const stagedPath = path.join(dir, "T3-Code-corrupt.AppImage");
        const oldBytes = Buffer.concat([
          Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
          Buffer.from("working AppImage"),
        ]);
        yield* fileSystem.writeFile(appImagePath, oldBytes);
        yield* fileSystem.chmod(appImagePath, 0o755);
        yield* fileSystem.writeFile(stagedPath, new Uint8Array(0));

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            vi.stubEnv("APPIMAGE", appImagePath);
          }),
          () => Effect.sync(() => vi.unstubAllEnvs()),
        );

        autoUpdater.logger = null;
        Object.assign(autoUpdater, {
          quitAndInstallCalled: false,
          downloadedUpdateHelper: {
            file: stagedPath,
            downloadedFileInfo: { isAdminRightsRequired: false },
          },
        });

        const errors: Array<unknown> = [];
        const electronUpdater = yield* ElectronUpdater.ElectronUpdater;
        yield* electronUpdater.on("error", (err) => errors.push(err));
        yield* electronUpdater.quitAndInstall({ isSilent: true, isForceRunAfter: true });

        assert.strictEqual(errors.length, 1);
        assert.deepEqual(Buffer.from(yield* fileSystem.readFile(appImagePath)), oldBytes);
        assert.strictEqual(yield* fileSystem.exists(stagedPath), true);
      }).pipe(Effect.provide([ElectronUpdater.layer, NodeServices.layer])),
    );
  },
);

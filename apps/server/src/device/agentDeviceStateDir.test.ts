import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { ensureAgentDeviceStateDir, tightenDirectoryPermissions } from "./agentDeviceStateDir.ts";

describe("agentDeviceStateDir permissions", () => {
  it.effect("tightens group-writable MarsCode ancestors without modifying external parents", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-state-perms-" });
      const externalParent = path.join(root, "home");
      const baseDir = path.join(externalParent, ".t3");
      const stateDir = path.join(baseDir, "userdata");
      const deviceDir = path.join(stateDir, "device");
      const agentDir = path.join(deviceDir, "agent-device");

      yield* fs.makeDirectory(agentDir, { recursive: true });
      yield* fs.chmod(externalParent, 0o775);
      yield* fs.chmod(baseDir, 0o775);
      yield* fs.chmod(stateDir, 0o775);
      yield* fs.chmod(deviceDir, 0o775);
      yield* fs.chmod(agentDir, 0o775);

      const resolved = yield* ensureAgentDeviceStateDir({ fs, path, baseDir, stateDir });
      expect(resolved).toBe(agentDir);

      expect((yield* fs.lstat(externalParent)).mode & 0o777).toBe(0o775);
      expect((yield* fs.lstat(baseDir)).mode & 0o777).toBe(0o755);
      expect((yield* fs.lstat(stateDir)).mode & 0o777).toBe(0o700);
      expect((yield* fs.lstat(deviceDir)).mode & 0o777).toBe(0o700);
      expect((yield* fs.lstat(agentDir)).mode & 0o777).toBe(0o700);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves an already-private base directory and never follows symlinks", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-state-symlink-" });
      const baseDir = path.join(root, ".t3");
      const stateDir = path.join(baseDir, "userdata");
      const symlinkTarget = path.join(root, "target");
      const symlinkPath = path.join(root, "link");

      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.chmod(baseDir, 0o700);
      yield* fs.makeDirectory(symlinkTarget, { recursive: true });
      yield* fs.chmod(symlinkTarget, 0o775);
      yield* fs.symlink(symlinkTarget, symlinkPath);

      yield* ensureAgentDeviceStateDir({ fs, path, baseDir, stateDir });
      yield* tightenDirectoryPermissions(fs, symlinkPath, { mode: "owner-only" });

      expect((yield* fs.lstat(baseDir)).mode & 0o777).toBe(0o700);
      expect((yield* fs.lstat(symlinkTarget)).mode & 0o777).toBe(0o775);

      const symlinkBase = path.join(root, "linked-t3");
      const symlinkStateDir = path.join(symlinkBase, "userdata");
      yield* fs.symlink(symlinkTarget, symlinkBase);
      yield* fs.makeDirectory(symlinkStateDir, { recursive: true });
      yield* fs.chmod(symlinkStateDir, 0o775);

      yield* ensureAgentDeviceStateDir({
        fs,
        path,
        baseDir: symlinkBase,
        stateDir: symlinkStateDir,
      });

      expect((yield* fs.lstat(symlinkTarget)).mode & 0o777).toBe(0o775);
      expect((yield* fs.lstat(symlinkStateDir)).mode & 0o777).toBe(0o700);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("skips POSIX permission changes on win32", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-state-win32-" });
      const baseDir = path.join(root, ".t3");
      const stateDir = path.join(baseDir, "userdata");

      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.chmod(baseDir, 0o775);
      yield* fs.chmod(stateDir, 0o775);

      yield* ensureAgentDeviceStateDir({ fs, path, baseDir, stateDir, platform: "win32" });

      expect((yield* fs.lstat(baseDir)).mode & 0o777).toBe(0o775);
      expect((yield* fs.lstat(stateDir)).mode & 0o777).toBe(0o775);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ensureServerDirectories strips group/other write bits from baseDir", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-server-dirs-" });
      const baseDir = path.join(root, ".t3");
      yield* fs.makeDirectory(baseDir, { recursive: true });
      yield* fs.chmod(baseDir, 0o775);

      const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      yield* ServerConfig.ensureServerDirectories(paths);

      expect((yield* fs.lstat(baseDir)).mode & 0o777).toBe(0o755);
      expect((yield* fs.lstat(paths.stateDir)).mode & 0o777).toBe(0o700);

      yield* fs.chmod(baseDir, 0o700);
      yield* ServerConfig.ensureServerDirectories(paths);
      expect((yield* fs.lstat(baseDir)).mode & 0o777).toBe(0o700);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

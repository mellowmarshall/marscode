import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

import { agentDeviceStateDir } from "./DeviceToolchain.ts";

export type DirectoryPermissionMode = "strip-group-other-write" | "owner-only";

export const tightenDirectoryPermissions = Effect.fn("tightenDirectoryPermissions")(function* (
  fs: FileSystem.FileSystem,
  directory: string,
  options: {
    readonly mode: DirectoryPermissionMode;
    readonly platform?: NodeJS.Platform;
  },
) {
  const platform = options.platform ?? (yield* HostProcess.Platform);
  if (platform === "win32") return;
  const info = yield* fs.lstat(directory).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== "Directory") return;
  const current = info.value.mode & 0o7777;
  const target = options.mode === "owner-only" ? 0o700 : current & ~0o022;
  if (current === target) return;
  yield* fs.chmod(directory, target);
});

export const ensureAgentDeviceStateDir = Effect.fn("ensureAgentDeviceStateDir")(
  function* (options: {
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
    readonly baseDir: string;
    readonly stateDir: string;
    readonly platform?: NodeJS.Platform;
  }) {
    const { fs, path } = options;
    const stateDir = agentDeviceStateDir(path, options.stateDir);
    const deviceDir = path.dirname(stateDir);
    yield* fs.makeDirectory(stateDir, { recursive: true, mode: 0o700 }).pipe(Effect.ignore);

    const tighten = (directory: string, mode: DirectoryPermissionMode) =>
      tightenDirectoryPermissions(fs, directory, {
        mode,
        ...(options.platform === undefined ? {} : { platform: options.platform }),
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not restrict agent-device directory permissions.", {
            directory,
            cause,
          }),
        ),
      );

    const baseRoot = path.parse(options.baseDir).root;
    if (options.baseDir !== options.stateDir && options.baseDir !== baseRoot) {
      yield* tighten(options.baseDir, "strip-group-other-write");
    }
    yield* tighten(options.stateDir, "owner-only");
    yield* tighten(deviceDir, "owner-only");
    yield* tighten(stateDir, "owner-only");
    return stateDir;
  },
);

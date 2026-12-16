import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";

export const resolveDeviceJavaHome = Effect.fn("deviceJavaEnv.resolveDeviceJavaHome")(function* (
  options: { readonly includeSystemPaths?: boolean } = {},
): Effect.fn.Return<
  string | null,
  never,
  FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
> {
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const includeSystemPaths = options.includeSystemPaths ?? true;

  if (environment.JAVA_HOME?.trim()) return null;

  const resolvedOnPath = yield* resolveCommandPath("java", { env: environment });
  if (resolvedOnPath !== null) {
    if (hostPlatform !== "darwin" || resolvedOnPath !== "/usr/bin/java") {
      return null;
    }
    const runner = yield* ProcessRunner.ProcessRunner;
    const launcherWorks = yield* runner
      .run({
        command: resolvedOnPath,
        args: ["-version"],
        env: environment,
        timeout: Duration.seconds(2),
      })
      .pipe(
        Effect.map((result) => result.code === 0),
        Effect.orElseSucceed(() => false),
      );
    if (launcherWorks) return null;
  }

  const home = (environment.HOME ?? environment.USERPROFILE ?? "").trim();
  const programFiles = environment.ProgramFiles?.trim() ?? "";
  const javaBinary = hostPlatform === "win32" ? "java.exe" : "java";

  const candidateHomes =
    hostPlatform === "win32"
      ? [
          ...(programFiles ? [path.join(programFiles, "Android", "Android Studio", "jbr")] : []),
          ...(home ? [path.join(home, "Android", "jdk")] : []),
        ]
      : [
          ...(home ? [path.join(home, ".local", "share", "ship-queue-ci", "jdk")] : []),
          ...(home ? [path.join(home, ".local", "opt", "android-studio", "jbr")] : []),
          ...(includeSystemPaths
            ? [
                "/opt/android-studio/jbr",
                "/Applications/Android Studio.app/Contents/jbr/Contents/Home",
              ]
            : []),
          ...(home
            ? [
                path.join(
                  home,
                  "Applications",
                  "Android Studio.app",
                  "Contents",
                  "jbr",
                  "Contents",
                  "Home",
                ),
                path.join(home, "Android", "jdk"),
              ]
            : []),
        ];

  for (const candidateHome of candidateHomes) {
    const candidateBin = path.join(candidateHome, "bin", javaBinary);
    if ((yield* resolveCommandPath(candidateBin, { env: environment })) !== null) {
      return candidateHome;
    }
  }

  return null;
});

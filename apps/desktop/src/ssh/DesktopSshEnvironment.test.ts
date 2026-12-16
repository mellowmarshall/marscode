import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { CLI_RELEASE_BASE_URL_ENV } from "@t3tools/shared/cliRelease";
import { describe, expect, it } from "@effect/vitest";

import type * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { resolveDesktopSshCliRunnerEffect } from "./DesktopSshEnvironment.ts";

function makeEnvironment(
  overrides: Partial<DesktopEnvironment.DesktopEnvironment["Service"]> = {},
): DesktopEnvironment.DesktopEnvironment["Service"] {
  return {
    isDevelopment: false,
    isPackaged: true,
    appVersion: "1.2.3",
    appUpdateYmlPath: "/app/resources/app-update.yml",
    devRemoteT3ServerEntryPath: Option.none(),
    ...overrides,
  } as DesktopEnvironment.DesktopEnvironment["Service"];
}

function makeFs(files: Readonly<Record<string, string>>) {
  return FileSystem.makeNoop({
    readFileString: (filePath) =>
      filePath in files
        ? Effect.succeed(files[filePath]!)
        : Effect.fail({ _tag: "PlatformError" } as never),
  });
}

describe("resolveDesktopSshCliRunnerEffect", () => {
  it.effect(
    "uses generic app-update.yml release feed for packaged builds when env override is absent",
    () =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = {};
        const runner = yield* resolveDesktopSshCliRunnerEffect(makeEnvironment(), env).pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            makeFs({
              "/app/resources/app-update.yml":
                "provider: generic\nurl: 'https://updates.example.test/marscode'\n",
            }),
          ),
        );
        expect(runner).toEqual({
          archiveVersion: "1.2.3",
          releaseBaseUrl: "https://updates.example.test/marscode",
        });
      }),
  );

  it.effect(
    "prefers trimmed CLI_RELEASE_BASE_URL_ENV over app-update.yml and reflects late env changes",
    () =>
      Effect.gen(function* () {
        const env: NodeJS.ProcessEnv = {};
        const environment = makeEnvironment();
        const fs = makeFs({
          "/app/resources/app-update.yml":
            "provider: generic\nurl: https://updates.example.test/default\n",
        });

        const first = yield* resolveDesktopSshCliRunnerEffect(environment, env).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        expect(first).toEqual({
          archiveVersion: "1.2.3",
          releaseBaseUrl: "https://updates.example.test/default",
        });

        env[CLI_RELEASE_BASE_URL_ENV] = "  https://override.example.test/custom  ";
        const second = yield* resolveDesktopSshCliRunnerEffect(environment, env).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        expect(second).toEqual({
          archiveVersion: "1.2.3",
          releaseBaseUrl: "https://override.example.test/custom",
        });
      }),
  );

  it.effect("keeps development script runner ahead of env and app-update.yml", () =>
    Effect.gen(function* () {
      const runner = yield* resolveDesktopSshCliRunnerEffect(
        makeEnvironment({
          isDevelopment: true,
          isPackaged: false,
          devRemoteT3ServerEntryPath: Option.some("/dev/apps/server/dist/bin.mjs"),
        }),
        { [CLI_RELEASE_BASE_URL_ENV]: "https://override.example.test" },
      ).pipe(Effect.provideService(FileSystem.FileSystem, makeFs({})));

      expect(runner).toMatchObject({
        nodeScriptPath: "/dev/apps/server/dist/bin.mjs",
      });
    }),
  );

  it.effect("omits releaseBaseUrl when app-update.yml uses github provider or is missing", () =>
    Effect.gen(function* () {
      const runner = yield* resolveDesktopSshCliRunnerEffect(makeEnvironment(), {}).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          makeFs({
            "/app/resources/app-update.yml": "provider: github\nowner: pingdotgg\nrepo: t3code\n",
          }),
        ),
      );
      expect(runner).toEqual({ archiveVersion: "1.2.3" });
    }),
  );
});

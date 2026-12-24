import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  autoEnableDetectedProviders,
  detectInstalledOptionalProviders,
} from "./autoEnableProviders.ts";

const makeExecutable = (dir: string, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = path.join(dir, name);
    yield* fs.writeFileString(target, "#!/bin/sh\nexit 0\n");
    yield* fs.chmod(target, 0o755);
  });

it.effect("detects installed optional providers while respecting existing config and policy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-enable-" });
    const homeDir = path.join(root, "home");
    const binDir = path.join(root, "bin");
    const stateDir = path.join(root, "t3", "userdata");
    yield* fs.makeDirectory(path.join(root, "t3", "tools", "antigravity-acp"), { recursive: true });
    yield* fs.makeDirectory(homeDir, { recursive: true });
    yield* fs.makeDirectory(binDir, { recursive: true });
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* makeExecutable(binDir, "muse");
    yield* makeExecutable(binDir, "opencode");
    yield* makeExecutable(binDir, "pi");

    const detected = yield* detectInstalledOptionalProviders(
      {
        providerInstances: {
          [ProviderInstanceId.make("muse")]: {
            driver: ProviderDriverKind.make("muse"),
            enabled: false,
          },
        },
        autoProvisionedProviderInstanceIds: [],
      },
      {
        env: { PATH: binDir, CURSOR_API_KEY: "test-key" },
        homeDir,
        stateDir,
      },
      (driver) => driver !== "opencode",
    );

    expect(detected.map((entry) => entry.instanceId)).toEqual([
      ProviderInstanceId.make("antigravity"),
      ProviderInstanceId.make("cursor"),
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("autoEnableDetectedProviders persists only unconfigured detected instances", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-auto-enable-live-" });
    const homeDir = path.join(root, "home");
    const binDir = path.join(root, "bin");
    const stateDir = path.join(root, "t3", "userdata");
    yield* fs.makeDirectory(path.join(homeDir, ".pi"), { recursive: true });
    yield* fs.makeDirectory(binDir, { recursive: true });
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* makeExecutable(binDir, "muse");
    yield* makeExecutable(binDir, "pi");
    yield* makeExecutable(binDir, "kiro-cli");

    const settingsLayer = ServerSettings.layerTest({
      providerInstances: {
        [ProviderInstanceId.make("muse")]: {
          driver: ProviderDriverKind.make("muse"),
          enabled: false,
        },
      },
    });

    const result = yield* Effect.gen(function* () {
      const settingsService = yield* ServerSettings.ServerSettingsService;
      const enabled = yield* autoEnableDetectedProviders();
      const afterFirst = yield* settingsService.getSettings;
      yield* settingsService.updateProviderInstance({
        operation: "remove",
        instanceId: ProviderInstanceId.make("kiro"),
      });
      const enabledAgain = yield* autoEnableDetectedProviders();
      const afterDelete = yield* settingsService.getSettings;
      return { enabled, afterFirst, enabledAgain, afterDelete };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          settingsLayer,
          ServerConfig.layerTest(root, { prefix: "t3-auto-enable-cfg-" }),
          ManagedPolicy.layerTest(),
        ),
      ),
      Effect.provideService(HostProcess.HomeDirectory, homeDir),
      Effect.provideService(HostProcess.Environment, { PATH: binDir }),
    );

    expect(result.enabled).toEqual([
      ProviderInstanceId.make("kiro"),
      ProviderInstanceId.make("pi"),
    ]);
    expect(result.afterFirst.providerInstances[ProviderInstanceId.make("muse")]?.enabled).toBe(
      false,
    );
    expect(result.afterFirst.providerInstances[ProviderInstanceId.make("kiro")]).toEqual({
      driver: ProviderDriverKind.make("kiro"),
      enabled: true,
    });
    expect(result.afterFirst.providerInstances[ProviderInstanceId.make("pi")]).toEqual({
      driver: ProviderDriverKind.make("pi"),
      enabled: true,
    });
    expect(result.enabledAgain).toEqual([]);
    expect(result.afterDelete.providerInstances[ProviderInstanceId.make("kiro")]).toBeUndefined();
  }).pipe(Effect.provide(NodeServices.layer)),
);

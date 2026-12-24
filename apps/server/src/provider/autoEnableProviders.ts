import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCommandAvailable } from "@t3tools/shared/shell";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ManagedProviders from "../policy/managedProviders.ts";
import * as Settings from "../serverSettings.ts";

const DETECTION_TIMEOUT = Duration.seconds(5);
const DETECTION_CONCURRENCY = 4;

const OPTIONAL_BUILT_IN_DRIVERS: ReadonlyArray<ProviderDriverKind> = [
  "antigravity",
  "muse",
  "opencode",
  "kiro",
  "pi",
  "cursor",
].map((driver) => ProviderDriverKind.make(driver));

const CLI_REQUIRED_FOR_PEER_SYNC: ReadonlySet<ProviderDriverKind> = new Set(
  ["muse", "opencode", "kiro", "pi", "fx"].map((driver) => ProviderDriverKind.make(driver)),
);

export interface OptionalProviderDetectionContext {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly stateDir: string;
}

const existsSafe = (targetPath: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.exists(targetPath)).pipe(
    Effect.orElseSucceed(() => false),
  );

const commandAvailableSafe = (command: string, env: NodeJS.ProcessEnv) =>
  isCommandAvailable(command, { env }).pipe(Effect.orElseSucceed(() => false));

const isOptionalDriverLocallyPresent = Effect.fn(
  "autoEnableProviders.isOptionalDriverLocallyPresent",
)(function* (driver: ProviderDriverKind, ctx: OptionalProviderDetectionContext) {
  const path = yield* Path.Path;
  switch (driver) {
    case "antigravity": {
      if (yield* commandAvailableSafe("agy", ctx.env)) return true;
      const t3Root = path.dirname(ctx.stateDir);
      const candidates = [
        path.join(ctx.homeDir, ".local", "bin", "agy"),
        path.join(t3Root, "tools", "antigravity-acp"),
      ];
      for (const candidate of candidates) {
        if (yield* existsSafe(candidate)) return true;
      }
      return false;
    }
    case "muse":
      return yield* commandAvailableSafe("muse", ctx.env);
    case "opencode":
      return yield* commandAvailableSafe("opencode", ctx.env);
    case "kiro":
      return yield* commandAvailableSafe("kiro-cli", ctx.env);
    case "pi": {
      if (!(yield* commandAvailableSafe("pi", ctx.env))) return false;
      return yield* existsSafe(path.join(ctx.homeDir, ".pi"));
    }
    case "fx":
      return yield* existsSafe(path.join(ctx.homeDir, ".fx"));
    case "cursor":
      return (ctx.env["CURSOR_API_KEY"]?.trim().length ?? 0) > 0;
    default:
      return false;
  }
});

export const isDriverAvailableForPeerSync = Effect.fn(
  "autoEnableProviders.isDriverAvailableForPeerSync",
)(function* (driver: ProviderDriverKind, ctx: OptionalProviderDetectionContext) {
  if (!CLI_REQUIRED_FOR_PEER_SYNC.has(driver)) return true;
  return yield* isOptionalDriverLocallyPresent(driver, ctx).pipe(
    Effect.timeoutOption(DETECTION_TIMEOUT),
    Effect.map((result) => result._tag === "Some" && result.value),
  );
});

export const detectInstalledOptionalProviders = Effect.fn(
  "autoEnableProviders.detectInstalledOptionalProviders",
)(function* (
  settings: Pick<ServerSettings, "providerInstances" | "autoProvisionedProviderInstanceIds">,
  ctx: OptionalProviderDetectionContext,
  isAllowed: (driver: ProviderDriverKind) => boolean = () => true,
) {
  const autoProvisioned = new Set(settings.autoProvisionedProviderInstanceIds);
  const candidates = OPTIONAL_BUILT_IN_DRIVERS.filter((driver) => {
    if (!isAllowed(driver)) return false;
    const instanceId = defaultInstanceIdForDriver(driver);
    return (
      !Object.hasOwn(settings.providerInstances, instanceId) && !autoProvisioned.has(instanceId)
    );
  });
  const checked = yield* Effect.forEach(
    candidates,
    (driver) =>
      isOptionalDriverLocallyPresent(driver, ctx).pipe(
        Effect.timeoutOption(DETECTION_TIMEOUT),
        Effect.map((present) =>
          present._tag === "Some" && present.value
            ? ({
                driver,
                instanceId: defaultInstanceIdForDriver(driver),
              } as const)
            : null,
        ),
      ),
    { concurrency: DETECTION_CONCURRENCY },
  );
  return checked.filter(
    (
      entry,
    ): entry is { readonly driver: ProviderDriverKind; readonly instanceId: ProviderInstanceId } =>
      entry !== null,
  );
});

export const autoEnableDetectedProviders = Effect.fn(
  "autoEnableProviders.autoEnableDetectedProviders",
)(function* () {
  const serverSettings = yield* Settings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const homeDir = yield* HostProcess.HomeDirectory;
  const rawEnv = yield* HostProcess.Environment;
  const env = ManagedProviders.providerHostEnvironment(serverSettings.managedPolicy, rawEnv);
  const initialSettings = yield* serverSettings.getSettings;
  const detected = yield* detectInstalledOptionalProviders(
    initialSettings,
    { env, homeDir, stateDir: config.stateDir },
    (driver) =>
      ManagedProviders.disallowedDriverReason(serverSettings.managedPolicy, driver) === undefined,
  );
  if (detected.length === 0) return [] as ReadonlyArray<ProviderInstanceId>;

  const enabled: Array<ProviderInstanceId> = [];
  for (const { driver, instanceId } of detected) {
    const applied =
      serverSettings.provisionProviderInstance !== undefined
        ? yield* serverSettings
            .provisionProviderInstance(instanceId, { driver, enabled: true })
            .pipe(Effect.orElseSucceed(() => false))
        : false;
    if (applied) enabled.push(instanceId);
  }
  return enabled;
});

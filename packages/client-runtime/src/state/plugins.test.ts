import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { isAnyPluginEnabled, isPluginEnabled, pluginEnabledEnvironmentIds } from "./plugins.ts";

function makeConfig(
  options: {
    readonly devtools?: boolean;
    readonly plugins?: Partial<ServerConfig["settings"]["plugins"]>;
  } = {},
): Pick<ServerConfig, "environment" | "settings"> {
  return {
    environment: {
      environmentId: EnvironmentId.make("env-1"),
      label: "env-1",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: {
        repositoryIdentity: true,
        ...(options.devtools !== undefined ? { devtools: options.devtools } : {}),
      },
    },
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      plugins: {
        ...DEFAULT_SERVER_SETTINGS.plugins,
        ...options.plugins,
      },
    },
  };
}

describe("client-runtime plugin helpers", () => {
  it("returns false when serverConfig is missing or devtools capability is absent", () => {
    expect(isPluginEnabled(null, "cerno")).toBe(false);
    expect(isPluginEnabled(undefined, "cerno")).toBe(false);
    expect(isPluginEnabled(makeConfig({ devtools: false }), "cerno")).toBe(false);
    expect(isPluginEnabled(makeConfig({}), "cerno")).toBe(false);
  });

  it("defaults enabled when devtools is advertised and honors per-plugin disable", () => {
    const enabledCfg = makeConfig({ devtools: true });
    expect(isPluginEnabled(enabledCfg, "cerno")).toBe(true);
    expect(isPluginEnabled(enabledCfg, "playbook")).toBe(true);
    expect(isPluginEnabled(enabledCfg, "shipQueue")).toBe(true);
    expect(isPluginEnabled(enabledCfg, "hostGuards")).toBe(true);

    const disabledCerno = makeConfig({
      devtools: true,
      plugins: {
        cerno: {
          enabled: false,
          trackLiveWatchers: true,
          keepSessionsWhileWatching: true,
        },
      },
    });
    expect(isPluginEnabled(disabledCerno, "cerno")).toBe(false);
    expect(isPluginEnabled(disabledCerno, "playbook")).toBe(true);
  });

  it("filters environments and checks global availability", () => {
    const envA = EnvironmentId.make("env-a");
    const envB = EnvironmentId.make("env-b");
    const envs = [
      {
        environmentId: envA,
        serverConfig: makeConfig({
          devtools: true,
          plugins: {
            cerno: {
              enabled: false,
              trackLiveWatchers: true,
              keepSessionsWhileWatching: true,
            },
          },
        }),
      },
      {
        environmentId: envB,
        serverConfig: makeConfig({ devtools: true }),
      },
    ];
    expect(isAnyPluginEnabled(envs, "cerno")).toBe(true);
    expect(pluginEnabledEnvironmentIds(envs, "cerno")).toEqual([envB]);
    expect(isAnyPluginEnabled([envs[0]!], "cerno")).toBe(false);
  });
});

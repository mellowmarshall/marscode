import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { mergeLoadBalancingHostWeights, sameHostWeights } from "./loadBalancingPreferences";

describe("mergeLoadBalancingHostWeights", () => {
  it("projects environment weights onto labels and capability hostnames without erasing offline hosts", () => {
    const envA = "env-a" as EnvironmentId;
    const envB = "env-b" as EnvironmentId;
    const envC = "env-c" as EnvironmentId;
    const tabA = mergeLoadBalancingHostWeights(
      {},
      [
        {
          environmentId: envA,
          label: "dev-workstation",
          serverConfig: null,
        },
        {
          environmentId: envB,
          label: "Build Box",
          serverConfig: { environment: { label: "build-box-host" } },
        },
        {
          environmentId: envC,
          label: "Laptop",
          serverConfig: null,
        },
      ],
      {
        [envA]: 50,
        [envB]: 100,
        [envC]: 0,
      },
      (id) => (id === envC ? "laptop-host" : undefined),
    );

    expect(tabA).toEqual({
      "dev-workstation": 50,
      "Build Box": 100,
      "build-box-host": 100,
      Laptop: 0,
      "laptop-host": 0,
    });

    // A second tab with unhydrated serverConfig/capabilities preserves existing hostnames and
    // converges cleanly with zero oscillation.
    const tabB = mergeLoadBalancingHostWeights(
      tabA,
      [
        { environmentId: envA, label: "dev-workstation", serverConfig: null },
        { environmentId: envB, label: "Build Box", serverConfig: null },
        { environmentId: envC, label: "Laptop", serverConfig: null },
      ],
      { [envA]: 50, [envB]: 100, [envC]: 0 },
      () => undefined,
    );
    expect(sameHostWeights(tabA, tabB)).toBe(true);
  });
});

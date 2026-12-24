import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { describe, expect, it, vi } from "vite-plus/test";

import { canMaintainEnvironment, findEnvironmentUpdate } from "./environment-maintenance";

describe("environment maintenance access", () => {
  it("requires a connected authenticated session with operate permission", () => {
    const session = {
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "session",
      },
      scopes: [AuthOrchestrationOperateScope],
    };
    expect(canMaintainEnvironment(session, true)).toBe(true);
    expect(canMaintainEnvironment(session, false)).toBe(false);
    expect(canMaintainEnvironment({ ...session, authenticated: false }, true)).toBe(false);
    expect(canMaintainEnvironment({ ...session, scopes: [] }, true)).toBe(false);
    const { scopes: _, ...legacy } = session;
    expect(canMaintainEnvironment(legacy, true)).toBe(false);
    expect(canMaintainEnvironment(null, true)).toBe(false);
  });

  it.each([
    { permissions: ["environment:maintain"], expected: true },
    { permissions: ["providers:manage"], expected: false },
  ] as const)(
    "honors exact permissions over legacy scopes: $permissions",
    ({ permissions, expected }) => {
      expect(
        canMaintainEnvironment(
          {
            authenticated: true,
            auth: {
              policy: "remote-reachable",
              bootstrapMethods: [],
              sessionMethods: [],
              sessionCookieName: "session",
              serverUpdateScope: "environment:maintain",
            },
            scopes: ["orchestration:operate"],
            permissions,
          },
          true,
        ),
      ).toBe(expected);
    },
  );
});

describe("environment release checks", () => {
  const server = (serverVersion: string, releaseFeedLookup = true) => ({
    serverVersion,
    capabilities: releaseFeedLookup ? { releaseFeedLookup } : {},
  });

  it("asks the server for the release its update feed offers on the server's track", async () => {
    const specs: Array<string> = [];
    const readFeedRelease = async (spec: "latest" | "nightly") => {
      specs.push(spec);
      return spec === "nightly" ? { version: "1.0.0-nightly.20260924.2" } : { version: "1.0.0" };
    };
    expect(await findEnvironmentUpdate(server("1.0.0-nightly.20260923.1"), readFeedRelease)).toBe(
      "1.0.0-nightly.20260924.2",
    );
    expect(
      await findEnvironmentUpdate(server("1.0.0-nightly.20260924.2"), readFeedRelease),
    ).toBeNull();
    expect(await findEnvironmentUpdate(server("0.9.0"), readFeedRelease)).toBe("1.0.0");
    expect(specs).toEqual(["nightly", "nightly", "latest"]);
  });

  it("offers nothing the feed does not publish and never asks a server without a feed lookup", async () => {
    const readFeedRelease = vi.fn(async () => null);
    await expect(findEnvironmentUpdate(server("1.0.0"), readFeedRelease)).rejects.toThrow(
      "No stable release was found.",
    );
    await expect(
      findEnvironmentUpdate(server("1.0.0-preview.20260923.1"), readFeedRelease),
    ).rejects.toThrow("No preview release was found.");
    await expect(
      findEnvironmentUpdate(server("1.0.0-nightly.20260923.1", false), readFeedRelease),
    ).rejects.toThrow("This server cannot check its update feed. Update T3 Code on that machine.");
    expect(readFeedRelease).toHaveBeenCalledTimes(1);
  });
});

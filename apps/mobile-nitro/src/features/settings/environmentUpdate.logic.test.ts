import { describe, expect, it, vi } from "vite-plus/test";

import { findEnvironmentFeedUpdate } from "./environmentUpdate.logic.ts";

describe("findEnvironmentFeedUpdate", () => {
  const server = (serverVersion: string, releaseFeedLookup = true) => ({
    serverVersion,
    capabilities: releaseFeedLookup ? { releaseFeedLookup } : {},
  });

  it("asks the server for the newest release on its track", async () => {
    const specs: Array<string> = [];
    const readFeedRelease = async (spec: "latest" | "nightly") => {
      specs.push(spec);
      return spec === "nightly" ? { version: "1.0.0-nightly.20260924.2" } : { version: "1.0.0" };
    };
    expect(
      await findEnvironmentFeedUpdate(server("1.0.0-nightly.20260923.1"), readFeedRelease),
    ).toEqual({ _tag: "Found", version: "1.0.0-nightly.20260924.2" });
    expect(
      await findEnvironmentFeedUpdate(server("1.0.0-nightly.20260924.2"), readFeedRelease),
    ).toEqual({ _tag: "Found", version: null });
    expect(await findEnvironmentFeedUpdate(server("0.9.0"), readFeedRelease)).toEqual({
      _tag: "Found",
      version: "1.0.0",
    });
    expect(specs).toEqual(["nightly", "nightly", "latest"]);
  });

  it("fails closed when the feed has no release or the server lacks feed lookup", async () => {
    const readFeedRelease = vi.fn(async () => null);
    expect(await findEnvironmentFeedUpdate(server("1.0.0"), readFeedRelease)).toEqual({
      _tag: "ReleaseNotFound",
      channel: "stable",
    });
    expect(
      await findEnvironmentFeedUpdate(server("1.0.0-preview.20260923.1"), readFeedRelease),
    ).toEqual({ _tag: "ReleaseNotFound", channel: "preview" });
    expect(
      await findEnvironmentFeedUpdate(server("1.0.0-nightly.20260923.1", false), readFeedRelease),
    ).toEqual({ _tag: "UnsupportedFeedLookup" });
    expect(readFeedRelease).toHaveBeenCalledTimes(1);
  });
});

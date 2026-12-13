import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  decodeGlmUsageLimits,
  extractGlmUsageExtensionMethod,
  probeGlmUsageLimits,
} from "./usageLimits.ts";

describe("provider-acp-registry usageLimits", () => {
  it("extracts the advertised _glm/usage extension method from initialize capabilities", () => {
    expect(
      extractGlmUsageExtensionMethod({
        agentCapabilities: {
          _meta: {
            "glm-acp-agent/usage": { version: 1, method: "_glm/usage" },
          },
        },
      }),
    ).toBe("_glm/usage");

    expect(
      extractGlmUsageExtensionMethod({
        agentCapabilities: {
          _meta: {
            "glm-acp-agent/usage": { version: 2, method: "_glm/usage" },
          },
        },
      }),
    ).toBeUndefined();

    expect(
      extractGlmUsageExtensionMethod({
        agentCapabilities: {
          _meta: {
            "glm-acp-agent/usage": { version: 1, method: "glm/usage" },
          },
        },
      }),
    ).toBeUndefined();

    expect(extractGlmUsageExtensionMethod({})).toBeUndefined();
  });

  it("decodes GLM quota windows and clamps out-of-range percentages", () => {
    const decoded = decodeGlmUsageLimits(
      {
        version: 1,
        checkedAt: "2026-12-13T20:00:00.000Z",
        stale: false,
        windows: [
          {
            id: "credit_limit-3-5",
            label: "5-hour Model quota",
            kind: "session",
            windowDurationMins: 300,
            usedPercent: 25,
            resetsAt: "2026-12-14T01:00:00.000Z",
          },
          {
            id: "credit_limit-weekly",
            label: "Weekly Model quota",
            kind: "weekly",
            windowDurationMins: 10080,
            usedPercent: 140,
            resetsAt: "2026-12-20T00:00:00.000Z",
          },
          {
            id: "credit_limit-3-5",
            label: "Duplicate ignored",
            kind: "session",
            usedPercent: 99,
          },
        ],
      },
      "2026-12-13T20:01:00.000Z",
    );

    expect(decoded).toEqual({
      checkedAt: "2026-12-13T20:00:00.000Z",
      windows: [
        {
          id: "credit_limit-3-5",
          kind: "session",
          label: "5-hour Model quota",
          usedPercent: 25,
          resetsAt: "2026-12-14T01:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "credit_limit-weekly",
          kind: "weekly",
          label: "Weekly Model quota",
          usedPercent: 100,
          resetsAt: "2026-12-20T00:00:00.000Z",
          windowDurationMins: 10080,
        },
      ],
    });
  });

  it("maps unavailable GLM quota payloads without losing error classification", () => {
    const unsupported = decodeGlmUsageLimits(
      {
        version: 1,
        checkedAt: "2026-12-13T20:00:00.000Z",
        stale: false,
        windows: [],
        unavailable: {
          reason: "unsupportedEndpoint",
          message: "Custom base URL does not expose Coding Plan quota.",
        },
      },
      "2026-12-13T20:01:00.000Z",
    );
    expect(unsupported).toEqual({
      checkedAt: "2026-12-13T20:00:00.000Z",
      windows: [],
      unavailable: {
        reason: "unsupported",
        message: "Custom base URL does not expose Coding Plan quota.",
      },
    });

    const missingCreds = decodeGlmUsageLimits(
      {
        version: 1,
        checkedAt: "2026-12-13T20:00:00.000Z",
        stale: false,
        windows: [],
        unavailable: {
          reason: "missingCredentials",
          message: "Sign in to read GLM quota.",
        },
      },
      "2026-12-13T20:01:00.000Z",
    );
    expect(missingCreds).toEqual({
      checkedAt: "2026-12-13T20:00:00.000Z",
      windows: [],
      unavailable: {
        reason: "probeFailed",
        message: "Sign in to read GLM quota.",
      },
    });
  });

  it.effect("probes _glm/usage via runtime.request and handles request failure gracefully", () =>
    Effect.gen(function* () {
      const ok = yield* probeGlmUsageLimits(
        {
          request: (method, payload) => {
            expect(method).toBe("_glm/usage");
            expect(payload).toEqual({});
            return Effect.succeed({
              version: 1,
              checkedAt: "2026-12-13T20:00:00.000Z",
              stale: false,
              windows: [
                {
                  id: "credit_limit-3-5",
                  label: "5-hour Model quota",
                  kind: "session",
                  windowDurationMins: 300,
                  usedPercent: 12,
                },
              ],
            });
          },
        },
        "_glm/usage",
      );
      expect(ok?.windows).toHaveLength(1);
      expect(ok?.windows[0]?.usedPercent).toBe(12);

      const failed = yield* probeGlmUsageLimits(
        {
          request: () => Effect.fail(new Error("boom") as never),
        },
        "_glm/usage",
      );
      expect(failed?.windows).toEqual([]);
      expect(failed?.unavailable?.reason).toBe("probeFailed");
    }),
  );
});

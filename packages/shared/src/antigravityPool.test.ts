import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  antigravityPoolCanonicalInstanceId,
  antigravityPoolHealthForModel,
  rankAntigravityPoolAccounts,
} from "./antigravityPool.ts";
import { resolveNewThreadModelSelection } from "./newThreadModelSelection.ts";

const NOW = Date.parse("2026-09-03T12:00:00.000Z");
const CHECKED_AT = "2026-09-03T11:55:00.000Z";

function hoursFromNow(hours: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(NOW + hours * 60 * 60_000));
}

function modelEntry(
  slug: string,
  overrides: Partial<ServerProviderModel> = {},
): ServerProviderModel {
  return {
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
    ...overrides,
  };
}

function windowEntry(
  id: string,
  usedPercent: number,
  resetsAt?: string,
  kind: ServerProviderUsageWindow["kind"] = "session",
): ServerProviderUsageWindow {
  return {
    id,
    kind,
    label: id,
    usedPercent,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function agyProvider(
  instanceId: string,
  windows: readonly ServerProviderUsageWindow[],
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("antigravity"),
    displayName: instanceId,
    enabled: true,
    installed: true,
    version: "1.5.30",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [
      modelEntry("gemini-4-neon", { isDefault: true }),
      modelEntry("gemini-4-carbon"),
      modelEntry("gemini-4-argon"),
    ],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: CHECKED_AT,
      windows,
    },
    ...overrides,
  };
}

describe("antigravityPool", () => {
  it("prefers the healthy account whose applicable quota resets soonest", () => {
    const ag1 = agyProvider("antigravity", [
      windowEntry("gemini-5h", 40, hoursFromNow(4)),
      windowEntry("gemini-weekly", 20, hoursFromNow(120), "weekly"),
    ]);
    const ag2 = agyProvider("antigravity_2", [
      windowEntry("gemini-5h", 50, hoursFromNow(1)),
      windowEntry("gemini-weekly", 30, hoursFromNow(120), "weekly"),
    ]);
    const ag3 = agyProvider("antigravity_3", [
      windowEntry("gemini-5h", 0, undefined),
      windowEntry("gemini-weekly", 0, undefined, "weekly"),
    ]);

    const ranked = rankAntigravityPoolAccounts({
      providers: [ag1, ag2, ag3],
      now: NOW,
      model: "gemini-4-neon",
    });

    expect(ranked.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity_2",
      "antigravity",
      "antigravity_3",
    ]);
  });

  it("balances load across accounts with equivalent reset timers by remaining quota and active load", () => {
    const ag1 = agyProvider("antigravity", [windowEntry("gemini-5h", 20, hoursFromNow(2))]);
    const ag2 = agyProvider("antigravity_2", [windowEntry("gemini-5h", 20, hoursFromNow(2.25))]);
    const ag3 = agyProvider("antigravity_3", [windowEntry("gemini-5h", 60, hoursFromNow(2.1))]);

    const idleRank = rankAntigravityPoolAccounts({
      providers: [ag1, ag2, ag3],
      now: NOW,
      model: "gemini-4-neon",
      loadByInstance: {
        antigravity: { activeCount: 1, lastAssignedAtMs: NOW - 10_000 },
        antigravity_2: { activeCount: 0, lastAssignedAtMs: NOW - 60_000 },
        antigravity_3: { activeCount: 0, lastAssignedAtMs: NOW - 30_000 },
      },
    });

    expect(idleRank.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity_2",
      "antigravity",
      "antigravity_3",
    ]);
  });

  it("round-robins across fresh untimed accounts using active load and LRU", () => {
    const ag1 = agyProvider("antigravity", [windowEntry("gemini-5h", 0)]);
    const ag2 = agyProvider("antigravity_2", [windowEntry("gemini-5h", 0)]);
    const ag3 = agyProvider("antigravity_3", [windowEntry("gemini-5h", 0)]);

    const first = rankAntigravityPoolAccounts({
      providers: [ag1, ag2, ag3],
      now: NOW,
      model: "gemini-4-neon",
    });
    expect(first[0]?.provider.instanceId).toBe("antigravity");

    const second = rankAntigravityPoolAccounts({
      providers: [ag1, ag2, ag3],
      now: NOW,
      model: "gemini-4-neon",
      loadByInstance: {
        antigravity: { activeCount: 1, lastAssignedAtMs: NOW - 1000 },
      },
    });
    expect(second[0]?.provider.instanceId).toBe("antigravity_2");

    const third = rankAntigravityPoolAccounts({
      providers: [ag1, ag2, ag3],
      now: NOW,
      model: "gemini-4-neon",
      loadByInstance: {
        antigravity: { activeCount: 1, lastAssignedAtMs: NOW - 2000 },
        antigravity_2: { activeCount: 1, lastAssignedAtMs: NOW - 1000 },
      },
    });
    expect(third[0]?.provider.instanceId).toBe("antigravity_3");
  });

  it("prioritizes sooner weekly reset over an active or earlier 5-hour session window", () => {
    const expiringWeekly = agyProvider("antigravity", [
      windowEntry("gemini-5h", 1, hoursFromNow(5)),
      windowEntry("gemini-weekly", 33, hoursFromNow(41), "weekly"),
    ]);
    const freshWeeklyEarlier5h = agyProvider("antigravity_2", [
      windowEntry("gemini-5h", 2, hoursFromNow(3.5)),
      windowEntry("gemini-weekly", 30, hoursFromNow(153), "weekly"),
    ]);
    const untouched5h = agyProvider("antigravity_3", [
      windowEntry("gemini-5h", 0, undefined),
      windowEntry("gemini-weekly", 40, hoursFromNow(24), "weekly"),
    ]);

    const ranked = rankAntigravityPoolAccounts({
      providers: [expiringWeekly, freshWeeklyEarlier5h, untouched5h],
      now: NOW,
      model: "gemini-4-neon",
    });

    expect(ranked.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity_3",
      "antigravity",
      "antigravity_2",
    ]);
  });

  it("drains accounts down to 0% before spilling over, while avoiding exhausted, cooled-down, and optional low-headroom accounts", () => {
    const nearEmpty = agyProvider("antigravity", [windowEntry("gemini-5h", 95, hoursFromNow(0.5))]);
    const fractionLeft = agyProvider("antigravity_5", [
      windowEntry("gemini-5h", 99.6, hoursFromNow(1.5)),
    ]);
    const exhausted = agyProvider("antigravity_2", [
      windowEntry("gemini-5h", 100, hoursFromNow(0.5)),
    ]);
    const cooledDown = agyProvider("antigravity_3", [
      windowEntry("gemini-5h", 10, hoursFromNow(1)),
    ]);
    const healthy = agyProvider("antigravity_4", [windowEntry("gemini-5h", 30, hoursFromNow(3))]);

    const defaultRanked = rankAntigravityPoolAccounts({
      providers: [nearEmpty, fractionLeft, exhausted, cooledDown, healthy],
      now: NOW,
      model: "gemini-4-neon",
      cooldownUntilByInstance: { antigravity_3: NOW + 60_000 },
    });

    expect(defaultRanked.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity",
      "antigravity_5",
      "antigravity_4",
    ]);

    const bufferedRanked = rankAntigravityPoolAccounts({
      providers: [nearEmpty, exhausted, cooledDown, healthy],
      now: NOW,
      model: "gemini-4-neon",
      lowHeadroomPct: 10,
      cooldownUntilByInstance: { antigravity_3: NOW + 60_000 },
    });

    expect(bufferedRanked.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity_4",
      "antigravity",
    ]);
  });

  it("routes model-scoped buckets independently for Carbon vs Neon", () => {
    const ag1 = agyProvider("antigravity", [
      windowEntry("gemini-5h", 100, hoursFromNow(1)),
      windowEntry("gemini-carbon-5h", 10, hoursFromNow(1)),
    ]);
    const ag2 = agyProvider("antigravity_2", [
      windowEntry("gemini-5h", 20, hoursFromNow(3)),
      windowEntry("gemini-carbon-5h", 90, hoursFromNow(3)),
    ]);

    const neon = rankAntigravityPoolAccounts({
      providers: [ag1, ag2],
      now: NOW,
      model: "gemini-4-neon",
    });
    const carbon = rankAntigravityPoolAccounts({
      providers: [ag1, ag2],
      now: NOW,
      model: "gemini-4-carbon",
    });

    expect(neon.map((entry) => entry.provider.instanceId)).toEqual(["antigravity_2"]);
    expect(carbon.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity",
      "antigravity_2",
    ]);
  });

  it("keeps canonical Antigravity default in resolveNewThreadModelSelection while any pooled member is healthy, and falls back only when all exhaust", () => {
    const ag1 = agyProvider("antigravity", [windowEntry("gemini-5h", 100, hoursFromNow(2))]);
    const ag2 = agyProvider("antigravity_2", [windowEntry("gemini-5h", 30, hoursFromNow(4))]);
    const claude: ServerProvider = {
      ...ag1,
      instanceId: ProviderInstanceId.make("claudeAgent"),
      driver: ProviderDriverKind.make("claudeAgent"),
      models: [modelEntry("claude-opus-5-5", { isDefault: true })],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [windowEntry("five_hour", 10, hoursFromNow(3))],
      },
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      antigravityAccountPoolingEnabled: true,
      providerInstances: {
        [ProviderInstanceId.make("antigravity")]: {
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          config: {},
        },
        [ProviderInstanceId.make("antigravity_2")]: {
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          config: {},
        },
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: {},
        },
      },
    };
    const defaultSelection = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-neon",
    };

    const pooledHealthy = resolveNewThreadModelSelection({
      defaultSelection,
      fallbackSelection: {
        instanceId: claude.instanceId,
        model: "claude-opus-5-5",
      },
      providers: [ag1, ag2, claude],
      settings,
      now: NOW,
    });
    expect(pooledHealthy.selection).toEqual(defaultSelection);
    expect(pooledHealthy.fallback).toBeNull();

    const ag2Exhausted = agyProvider("antigravity_2", [
      windowEntry("gemini-5h", 100, hoursFromNow(1)),
    ]);
    const allExhausted = resolveNewThreadModelSelection({
      defaultSelection,
      fallbackSelection: {
        instanceId: claude.instanceId,
        model: "claude-opus-5-5",
      },
      providers: [ag1, ag2Exhausted, claude],
      settings,
      now: NOW,
    });
    expect(allExhausted.selection).toEqual({
      instanceId: claude.instanceId,
      model: "claude-opus-5-5",
    });
    expect(allExhausted.fallback?.resetsAt).toBe(hoursFromNow(1));

    expect(antigravityPoolCanonicalInstanceId([ag2, ag1], settings)).toBe("antigravity");
    const health = antigravityPoolHealthForModel({
      providers: [ag1, ag2],
      now: NOW,
      model: "gemini-4-neon",
      settings,
    });
    expect(health.bestRemainingPct).toBe(70);
    expect(health.allExhausted).toBe(false);
  });

  it("ignores hidden 3p-* windows when model is omitted and respects overageAllowed", () => {
    const ag1 = agyProvider("antigravity", [
      windowEntry("gemini-5h", 25, hoursFromNow(3)),
      windowEntry("3p-5h", 100, hoursFromNow(1)),
      windowEntry("gemini-carbon-5h", 100, hoursFromNow(1)),
    ]);
    const ag2 = agyProvider("antigravity_2", [
      { ...windowEntry("gemini-5h", 100, hoursFromNow(2)), overageAllowed: true },
    ]);

    const untargetedHealth = antigravityPoolHealthForModel({
      providers: [ag1],
      now: NOW,
    });
    expect(untargetedHealth.allExhausted).toBe(false);
    expect(untargetedHealth.bestRemainingPct).toBe(75);
    expect(untargetedHealth.eligibleMembers.map((p) => p.instanceId)).toEqual(["antigravity"]);

    const ranked = rankAntigravityPoolAccounts({
      providers: [ag1, ag2],
      now: NOW,
    });
    expect(ranked.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity",
      "antigravity_2",
    ]);
  });

  it("preserves pooled Antigravity fallback model and options when non-Antigravity default exhausts and primary Antigravity is exhausted", () => {
    const codex: ServerProvider = {
      ...agyProvider("antigravity", []),
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      models: [modelEntry("gpt-6.3-astra", { isDefault: true })],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [windowEntry("primary", 100, hoursFromNow(2))],
      },
    };
    const ag1Exhausted = agyProvider("antigravity", [
      windowEntry("gemini-5h", 100, hoursFromNow(2)),
    ]);
    const ag2Healthy = agyProvider("antigravity_2", [
      windowEntry("gemini-5h", 20, hoursFromNow(3)),
    ]);
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      antigravityAccountPoolingEnabled: true,
      providerInstances: {
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: {},
        },
        [ProviderInstanceId.make("antigravity")]: {
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          config: {},
        },
        [ProviderInstanceId.make("antigravity_2")]: {
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          config: {},
        },
      },
    };
    const fallbackSelection = {
      instanceId: ProviderInstanceId.make("antigravity"),
      model: "gemini-4-carbon",
      options: [{ id: "thought_level", value: "high" }],
    };

    const result = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: codex.instanceId, model: "gpt-6.3-astra" },
      fallbackSelection,
      providers: [codex, ag1Exhausted, ag2Healthy],
      settings,
      now: NOW,
    });

    expect(result.selection).toEqual(fallbackSelection);
    expect(result.fallback?.provider.instanceId).toBe("codex");
  });

  it("uses 5-hour session reset to break ties within the 30m weekly equivalence band and enforces the 31m boundary", () => {
    const withinBandA = agyProvider("antigravity", [
      windowEntry("gemini-5h", 20, hoursFromNow(4)),
      windowEntry("gemini-weekly", 30, hoursFromNow(40), "weekly"),
    ]);
    const withinBandB = agyProvider("antigravity_2", [
      windowEntry("gemini-5h", 20, hoursFromNow(1)),
      windowEntry("gemini-weekly", 30, hoursFromNow(40 + 20 / 60), "weekly"),
    ]);
    const outsideBandC = agyProvider("antigravity_3", [
      windowEntry("gemini-5h", 20, hoursFromNow(0.5)),
      windowEntry("gemini-weekly", 30, hoursFromNow(40 + 31 / 60), "weekly"),
    ]);

    const rankedWithin = rankAntigravityPoolAccounts({
      providers: [withinBandA, withinBandB],
      now: NOW,
      model: "gemini-4-neon",
    });
    expect(rankedWithin.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity_2",
      "antigravity",
    ]);

    const rankedOutside = rankAntigravityPoolAccounts({
      providers: [withinBandA, outsideBandC],
      now: NOW,
      model: "gemini-4-neon",
    });
    expect(rankedOutside.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity",
      "antigravity_3",
    ]);
  });

  it("classifies monthly and >=24h windows as long-cadence, ranks active weekly ahead of 5h-only, and clamps invalid resetEquivalenceMs", () => {
    const monthly = agyProvider("antigravity", [
      windowEntry("gemini-5h", 10, hoursFromNow(4)),
      windowEntry("gemini-monthly", 20, hoursFromNow(48), "monthly"),
    ]);
    const multiDayOther = agyProvider("antigravity_2", [
      windowEntry("gemini-5h", 10, hoursFromNow(1)),
      {
        ...windowEntry("gemini-custom", 20, hoursFromNow(72), "other"),
        windowDurationMins: 24 * 60,
      },
    ]);
    const sessionOnly = agyProvider("antigravity_3", [
      windowEntry("gemini-5h", 10, hoursFromNow(0.5)),
    ]);

    const ranked = rankAntigravityPoolAccounts({
      providers: [sessionOnly, multiDayOther, monthly],
      now: NOW,
      model: "gemini-4-neon",
    });
    expect(ranked.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity",
      "antigravity_2",
      "antigravity_3",
    ]);

    const negativeBand = rankAntigravityPoolAccounts({
      providers: [monthly, multiDayOther],
      now: NOW,
      model: "gemini-4-neon",
      resetEquivalenceMs: -60_000,
    });
    const nanBand = rankAntigravityPoolAccounts({
      providers: [monthly, multiDayOther],
      now: NOW,
      model: "gemini-4-neon",
      resetEquivalenceMs: Number.NaN,
    });
    expect(negativeBand.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity",
      "antigravity_2",
    ]);
    expect(nanBand.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity",
      "antigravity_2",
    ]);
  });

  it("excludes exhausted hub sub-accounts from overageOnly and reset aggregation without mixing resets across sub-accounts", () => {
    const hubEndpoint = "http://127.0.0.1:8317";
    const overageHub: ServerProvider = {
      ...agyProvider("antigravity", []),
      auth: { status: "authenticated", endpoint: hubEndpoint },
      usageLimits: undefined,
    };
    const directHealthy = agyProvider("antigravity_2", [
      windowEntry("gemini-5h", 20, hoursFromNow(4)),
      windowEntry("gemini-weekly", 20, hoursFromNow(24), "weekly"),
    ]);
    const overageSources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub-1"),
        kind: "cliproxy",
        label: "Hub",
        origin: hubEndpoint,
        checkedAt: CHECKED_AT,
        accounts: [
          {
            id: "exhausted-sub",
            driver: ProviderDriverKind.make("antigravity"),
            models: ["gemini-4-neon"],
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                windowEntry("gemini-5h", 100, hoursFromNow(1)),
                windowEntry("gemini-weekly", 100, hoursFromNow(2), "weekly"),
              ],
            },
          },
          {
            id: "overage-sub",
            driver: ProviderDriverKind.make("antigravity"),
            models: ["gemini-4-neon"],
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                { ...windowEntry("gemini-5h", 100, hoursFromNow(3)), overageAllowed: true },
              ],
            },
          },
        ],
      },
    ];

    const overageRanked = rankAntigravityPoolAccounts({
      providers: [overageHub, directHealthy],
      now: NOW,
      model: "gemini-4-neon",
      usageLimitSources: overageSources,
    });
    expect(overageRanked.map((entry) => [entry.provider.instanceId, entry.healthTier])).toEqual([
      ["antigravity_2", 0],
      ["antigravity", 2],
    ]);

    const mixedHealthySources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("hub-1"),
        kind: "cliproxy",
        label: "Hub",
        origin: hubEndpoint,
        checkedAt: CHECKED_AT,
        accounts: [
          {
            id: "exhausted-fast-reset-sub",
            driver: ProviderDriverKind.make("antigravity"),
            models: ["gemini-4-neon"],
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                windowEntry("gemini-5h", 100, hoursFromNow(0.5)),
                windowEntry("gemini-weekly", 100, hoursFromNow(2), "weekly"),
              ],
            },
          },
          {
            id: "healthy-soon-weekly-slow-5h-sub",
            driver: ProviderDriverKind.make("antigravity"),
            models: ["gemini-4-neon"],
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                windowEntry("gemini-5h", 20, hoursFromNow(4.5)),
                windowEntry("gemini-weekly", 30, hoursFromNow(48), "weekly"),
              ],
            },
          },
          {
            id: "healthy-late-weekly-fast-5h-sub",
            driver: ProviderDriverKind.make("antigravity"),
            models: ["gemini-4-neon"],
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [
                windowEntry("gemini-5h", 20, hoursFromNow(1)),
                windowEntry("gemini-weekly", 30, hoursFromNow(150), "weekly"),
              ],
            },
          },
        ],
      },
    ];

    const mixedRanked = rankAntigravityPoolAccounts({
      providers: [overageHub, directHealthy],
      now: NOW,
      model: "gemini-4-neon",
      usageLimitSources: mixedHealthySources,
    });
    expect(mixedRanked.map((entry) => entry.provider.instanceId)).toEqual([
      "antigravity_2",
      "antigravity",
    ]);
    const hubEntry = mixedRanked.find((entry) => entry.provider.instanceId === "antigravity")!;
    expect(hubEntry.weeklyResetMs).toBe(Date.parse(hoursFromNow(48)));
    expect(hubEntry.sessionResetMs).toBe(Date.parse(hoursFromNow(4.5)));
  });
});

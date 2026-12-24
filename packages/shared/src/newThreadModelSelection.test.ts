import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageWindow,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import { resolveNewThreadModelSelection } from "./newThreadModelSelection.ts";

const NOW = Date.parse("2026-09-03T12:00:00.000Z");
const CHECKED_AT = "2026-09-03T11:55:00.000Z";
const RESETS_LATER = "2026-09-03T16:00:00.000Z";
const RESETS_EARLIER = "2026-09-03T13:30:00.000Z";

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
  resetsAt: string | undefined = RESETS_LATER,
): ServerProviderUsageWindow {
  return {
    id,
    kind: "session",
    label: id,
    usedPercent,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  };
}

function makeProvider(
  instanceId: string,
  driver: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: CHECKED_AT,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("resolveNewThreadModelSelection", () => {
  it("falls back automatically to same-driver healthy instance then highest-quota ready provider when fallbackSelection is null", () => {
    const antigravity = makeProvider("antigravity", "antigravity", {
      models: [modelEntry("gemini-4-neon", { isDefault: true }), modelEntry("claude-sonnet-4-6")],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          windowEntry("gemini-5h", 100, RESETS_LATER),
          windowEntry("3p-weekly", 10, RESETS_LATER),
        ],
      },
    });
    const antigravity2 = makeProvider("antigravity_2", "antigravity", {
      models: [modelEntry("gemini-4-neon", { isDefault: true })],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [windowEntry("gemini-5h", 20, RESETS_LATER)],
      },
    });
    const codex = makeProvider("codex", "codex", {
      models: [modelEntry("gpt-5.4", { isDefault: true })],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [windowEntry("primary", 40, RESETS_LATER)],
      },
    });
    const claude = makeProvider("claudeAgent", "claudeAgent", {
      models: [modelEntry("claude-opus-4-6", { isDefault: true })],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [windowEntry("five_hour", 10, RESETS_LATER)],
      },
    });
    const grok = makeProvider("grok", "grok", {
      models: [modelEntry("grok-4")],
    });
    const defaultSelection = {
      instanceId: antigravity.instanceId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    };

    // Prefers healthy same-driver instance (`antigravity_2`) and preserves matching model + options.
    const sameDriverPick = resolveNewThreadModelSelection({
      defaultSelection,
      fallbackSelection: null,
      providers: [antigravity, antigravity2, codex, claude, grok],
      now: NOW,
    });
    expect(sameDriverPick.selection).toEqual({
      instanceId: antigravity2.instanceId,
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "high" }],
    });
    expect(sameDriverPick.fallback).toEqual({
      provider: antigravity,
      resetsAt: RESETS_LATER,
    });

    // When antigravity_2 is also exhausted, picks highest remaining metered ready provider (`claudeAgent` 90% > `codex` 60%).
    const exhaustedAg2 = {
      ...antigravity2,
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [windowEntry("gemini-5h", 100, RESETS_LATER)],
      },
    };
    const crossDriverPick = resolveNewThreadModelSelection({
      defaultSelection,
      fallbackSelection: null,
      providers: [antigravity, exhaustedAg2, codex, claude, grok],
      now: NOW,
    });
    expect(crossDriverPick.selection).toEqual({
      instanceId: claude.instanceId,
      model: "claude-opus-4-6",
    });
    expect(crossDriverPick.fallback?.provider.instanceId).toBe(antigravity.instanceId);
  });

  it("avoids near-empty same-driver instances (<10% left) and prefers unmetered ready providers over nearly exhausted ones", () => {
    const ag1 = makeProvider("antigravity", "antigravity", {
      models: [modelEntry("gemini-4-neon", { isDefault: true })],
      usageLimits: { checkedAt: CHECKED_AT, windows: [windowEntry("gemini-5h", 100)] },
    });
    const ag2Low = makeProvider("antigravity_2", "antigravity", {
      models: [modelEntry("gemini-4-neon", { isDefault: true })],
      usageLimits: { checkedAt: CHECKED_AT, windows: [windowEntry("gemini-5h", 97)] },
    });
    const codexLow = makeProvider("codex", "codex", {
      models: [modelEntry("gpt-5.4", { isDefault: true })],
      usageLimits: { checkedAt: CHECKED_AT, windows: [windowEntry("primary", 95)] },
    });
    const grokUnmetered = makeProvider("grok", "grok", {
      models: [modelEntry("grok-4")],
    });
    const acp = makeProvider("acpRegistry_glm_agent", "acpRegistry", {
      auth: { status: "unknown" },
      models: [modelEntry("glm-5")],
    });

    const result = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: ag1.instanceId, model: "gemini-4-neon" },
      fallbackSelection: null,
      providers: [ag1, ag2Low, codexLow, grokUnmetered, acp],
      now: NOW,
    });
    expect(result.selection).toEqual({
      instanceId: grokUnmetered.instanceId,
      model: "grok-4",
    });
  });

  it("falls back to explicit fallbackSelection first when healthy, otherwise skips an exhausted fallback", () => {
    const codex = makeProvider("codex", "codex", {
      models: [modelEntry("gpt-5.4", { isDefault: true })],
      usageLimits: { checkedAt: CHECKED_AT, windows: [windowEntry("primary", 100)] },
    });
    const claude = makeProvider("claudeAgent", "claudeAgent", {
      models: [modelEntry("claude-opus-4-6", { isDefault: true })],
      usageLimits: { checkedAt: CHECKED_AT, windows: [windowEntry("five_hour", 100)] },
    });
    const grok = makeProvider("grok", "grok", {
      models: [modelEntry("grok-4")],
    });

    const skippedExhaustedFallback = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: codex.instanceId, model: "gpt-5.4" },
      fallbackSelection: { instanceId: claude.instanceId, model: "claude-opus-4-6" },
      providers: [codex, claude, grok],
      now: NOW,
    });
    expect(skippedExhaustedFallback.selection).toEqual({
      instanceId: grok.instanceId,
      model: "grok-4",
    });
  });

  it("uses another non-exhausted model bucket on the same instance only when no other provider qualifies", () => {
    const ag1 = makeProvider("antigravity", "antigravity", {
      models: [modelEntry("gemini-4-neon", { isDefault: true }), modelEntry("claude-sonnet-4-6")],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [windowEntry("gemini-5h", 100), windowEntry("3p-weekly", 15)],
      },
    });
    const claudeExhausted = makeProvider("claudeAgent", "claudeAgent", {
      models: [modelEntry("claude-opus-4-6", { isDefault: true })],
      usageLimits: { checkedAt: CHECKED_AT, windows: [windowEntry("five_hour", 100)] },
    });

    const result = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: ag1.instanceId, model: "gemini-4-neon" },
      fallbackSelection: null,
      providers: [ag1, claudeExhausted],
      now: NOW,
    });
    expect(result.selection).toEqual({
      instanceId: ag1.instanceId,
      model: "claude-sonnet-4-6",
    });
  });

  it("respects antigravity argon/carbon sub-pools and claudeAgent scoped seven_day windows", () => {
    const ag = makeProvider("antigravity", "antigravity", {
      models: [
        modelEntry("gemini-3-argon"),
        modelEntry("gemini-4-carbon"),
        modelEntry("gemini-4-neon", { isDefault: true }),
      ],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [windowEntry("gemini-weekly", 100)],
      },
    });
    const claude = makeProvider("claudeAgent", "claudeAgent", {
      models: [modelEntry("claude-opus-4-5", { isDefault: true }), modelEntry("claude-sonnet-4-5")],
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [
          windowEntry("seven_day_opus_4_5", 100),
          windowEntry("seven_day_fable", 100),
          windowEntry("seven_day_cowork", 100),
        ],
      },
    });

    // Plain gemini-weekly does not block gemini-3-argon or gemini-4-carbon, only gemini-4-neon.
    expect(
      resolveNewThreadModelSelection({
        defaultSelection: { instanceId: ag.instanceId, model: "gemini-3-argon" },
        fallbackSelection: null,
        providers: [ag, claude],
        now: NOW,
      }).selection,
    ).toEqual({ instanceId: ag.instanceId, model: "gemini-3-argon" });

    expect(
      resolveNewThreadModelSelection({
        defaultSelection: { instanceId: ag.instanceId, model: "gemini-4-neon" },
        fallbackSelection: null,
        providers: [ag],
        now: NOW,
      }).selection,
    ).toEqual({ instanceId: ag.instanceId, model: "gemini-3-argon" });

    // `seven_day_opus_4_5` blocks `claude-opus-4-5` -> falls back to `claude-sonnet-4-5`;
    // `seven_day_opus_4_5` + `seven_day_fable` + `seven_day_cowork` do not block `claude-sonnet-4-5`.
    expect(
      resolveNewThreadModelSelection({
        defaultSelection: { instanceId: claude.instanceId, model: "claude-opus-4-5" },
        fallbackSelection: null,
        providers: [claude],
        now: NOW,
      }).selection,
    ).toEqual({ instanceId: claude.instanceId, model: "claude-sonnet-4-5" });

    expect(
      resolveNewThreadModelSelection({
        defaultSelection: { instanceId: claude.instanceId, model: "claude-sonnet-4-5" },
        fallbackSelection: null,
        providers: [claude],
        now: NOW,
      }).selection,
    ).toEqual({ instanceId: claude.instanceId, model: "claude-sonnet-4-5" });
  });

  it("detects exhaustion via hub and exact-identity UsageLimitSources without cross-instance bleed", () => {
    const endpoint = "http://127.0.0.1:8317";
    const agPrimary = makeProvider("antigravity", "antigravity", {
      auth: { status: "authenticated", email: "user-a@example.com" },
      models: [modelEntry("gemini-4-neon", { isDefault: true })],
    });
    const agSecondary = makeProvider("antigravity_2", "antigravity", {
      auth: { status: "authenticated", email: "user-b@example.com" },
      models: [modelEntry("gemini-4-neon", { isDefault: true })],
    });
    const hubClaude = makeProvider("claude_hub", "claudeAgent", {
      auth: { status: "authenticated", endpoint },
      models: [modelEntry("claude-opus-4-6", { isDefault: true })],
    });

    const sourceAccount = (
      id: string,
      driver: string,
      usedPercent: number,
      extra: Partial<UsageLimitSourceAccount> = {},
    ): UsageLimitSourceAccount => ({
      id,
      driver: ProviderDriverKind.make(driver),
      usageLimits: {
        checkedAt: CHECKED_AT,
        windows: [windowEntry("five_hour", usedPercent, RESETS_EARLIER)],
      },
      ...extra,
    });

    const sources: UsageLimitSourceSnapshots = [
      {
        id: UsageLimitSourceId.make("cliproxy"),
        kind: "cliproxy",
        label: "CLIProxy",
        origin: endpoint,
        checkedAt: CHECKED_AT,
        accounts: [
          sourceAccount("ag-a", "antigravity", 100, {
            email: "user-a@example.com",
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [windowEntry("gemini-5h", 100, RESETS_LATER)],
            },
          }),
          sourceAccount("claude-1", "claudeAgent", 100, {
            usageLimits: {
              checkedAt: CHECKED_AT,
              windows: [windowEntry("five_hour", 100, RESETS_LATER)],
            },
          }),
          sourceAccount("claude-2", "claudeAgent", 100),
        ],
      },
    ];

    // Matched email on antigravity triggers fallback to antigravity_2 (different email -> stays clean!).
    const picked = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: agPrimary.instanceId, model: "gemini-4-neon" },
      fallbackSelection: null,
      providers: [agPrimary, agSecondary, hubClaude],
      usageLimitSources: sources,
      now: NOW,
    });
    expect(picked.selection).toEqual({
      instanceId: agSecondary.instanceId,
      model: "gemini-4-neon",
    });

    // When all routed hub accounts for claude_hub are exhausted, claude_hub falls back cleanly.
    const hubPicked = resolveNewThreadModelSelection({
      defaultSelection: { instanceId: hubClaude.instanceId, model: "claude-opus-4-6" },
      fallbackSelection: null,
      providers: [agPrimary, agSecondary, hubClaude],
      usageLimitSources: sources,
      now: NOW,
    });
    expect(hubPicked.selection).toEqual({
      instanceId: agSecondary.instanceId,
      model: "gemini-4-neon",
    });
    expect(hubPicked.fallback?.resetsAt).toBe(RESETS_EARLIER);
  });

  it("gates unavailable-provider fallback and null-default selection behind explicit flags", () => {
    const disabledDefault = makeProvider("codex", "codex", {
      enabled: false,
      models: [modelEntry("gpt-5.4", { isDefault: true })],
    });
    const healthy = makeProvider("cursor", "cursor", {
      models: [modelEntry("cursor-default", { isDefault: true })],
    });
    const onlyBadSub = makeProvider("opencode", "opencode", {
      subProviders: [{ name: "bad", unavailableReason: "signed out" }],
      models: [modelEntry("bad-model", { isDefault: true, subProvider: "bad" })],
    });
    const subDisabled = makeProvider("fx", "fx", {
      subProviders: [{ name: "bad", unavailableReason: "signed out" }],
      models: [
        modelEntry("bad-model", { isDefault: true, subProvider: "bad" }),
        modelEntry("good-model"),
      ],
    });
    const defaultSelection = { instanceId: disabledDefault.instanceId, model: "gpt-5.4" };
    const enabledTestSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [healthy.instanceId]: { driver: healthy.driver, enabled: true, config: {} },
        [onlyBadSub.instanceId]: { driver: onlyBadSub.driver, enabled: true, config: {} },
        [subDisabled.instanceId]: { driver: subDisabled.driver, enabled: true, config: {} },
      },
    };

    // UI callers preserve unavailable defaults without emitting a false usage-exhausted banner.
    expect(
      resolveNewThreadModelSelection({
        defaultSelection,
        fallbackSelection: null,
        providers: [disabledDefault, healthy],
        settings: enabledTestSettings,
        now: NOW,
      }),
    ).toEqual({ selection: defaultSelection, fallback: null });

    // Server callers (`fallbackWhenUnavailable: true`) pick healthy ready provider (`fallback: null`),
    // while still respecting project/settings disabled providers (DEFAULT_SERVER_SETTINGS disables cursor).
    expect(
      resolveNewThreadModelSelection({
        defaultSelection,
        fallbackSelection: null,
        providers: [disabledDefault, onlyBadSub, healthy],
        settings: DEFAULT_SERVER_SETTINGS,
        now: NOW,
        fallbackWhenUnavailable: true,
      }),
    ).toEqual({ selection: defaultSelection, fallback: null });

    expect(
      resolveNewThreadModelSelection({
        defaultSelection,
        fallbackSelection: null,
        providers: [disabledDefault, onlyBadSub, healthy],
        settings: enabledTestSettings,
        now: NOW,
        fallbackWhenUnavailable: true,
      }),
    ).toEqual({
      selection: { instanceId: healthy.instanceId, model: "cursor-default" },
      fallback: null,
    });

    // `allowDefaultProviderSelection` + `nullWhenAllUnavailable` handles missing default & all-exhausted.
    expect(
      resolveNewThreadModelSelection({
        defaultSelection: null,
        fallbackSelection: null,
        providers: [disabledDefault, subDisabled],
        now: NOW,
        allowDefaultProviderSelection: true,
        nullWhenAllUnavailable: true,
      }).selection,
    ).toEqual({ instanceId: subDisabled.instanceId, model: "good-model" });

    expect(
      resolveNewThreadModelSelection({
        defaultSelection: null,
        fallbackSelection: null,
        providers: [disabledDefault],
        now: NOW,
        allowDefaultProviderSelection: true,
        nullWhenAllUnavailable: true,
      }),
    ).toEqual({ selection: null, fallback: null });
  });
});

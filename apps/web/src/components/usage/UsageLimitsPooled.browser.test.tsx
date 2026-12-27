import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";
const resetsIn5d = "2026-10-30T16:00:00.000Z";
const resetsIn3h = "2026-10-25T19:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

function makeProvider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("default"),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude Code",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

function cleanStorage(): Disposable {
  window.localStorage.clear();
  return {
    [Symbol.dispose]() {
      window.localStorage.clear();
    },
  };
}

describe("UsageLimitsPooled", () => {
  it("names the managed ChatGPT connections it covers", async () => {
    using _storage = cleanStorage();
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(
        screen.getByText(
          "T3 Code cannot show limits for ChatGPT connections. View your usage in ChatGPT, or use a Codex CLI subscription login to see limits here.",
        ),
      )
      .toBeVisible();
  });

  it("drops Antigravity 3P Claude & GPT bars and renders Gemini weekly with a thin 5-hour sub-bar", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              makeProvider({
                instanceId: ProviderInstanceId.make("antigravity"),
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Antigravity",
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "gemini-weekly",
                      kind: "weekly",
                      label: "Gemini · Weekly",
                      usedPercent: 44,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 7 * 24 * 60,
                    },
                    {
                      id: "gemini-5h",
                      kind: "session",
                      label: "Gemini · 5-hour",
                      usedPercent: 23,
                      resetsAt: resetsIn3h,
                      windowDurationMins: 5 * 60,
                    },
                    {
                      id: "3p-weekly",
                      kind: "weekly",
                      label: "Claude & GPT (shared) · Weekly",
                      usedPercent: 3,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 7 * 24 * 60,
                    },
                    {
                      id: "3p-5h",
                      kind: "session",
                      label: "Claude & GPT (shared) · 5-hour",
                      usedPercent: 0,
                      resetsAt: resetsIn3h,
                      windowDurationMins: 5 * 60,
                    },
                  ],
                },
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByText("Antigravity")).toBeVisible();
    await expect.element(screen.getByText("56%")).toBeVisible();
    await expect.element(screen.getByText("5-hour")).toBeVisible();
    await expect.element(screen.getByText("77%")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Claude & GPT");
  });

  it("defaults multi-account Claude to stacked, supports naming/blurring, and toggles to combined pool", async () => {
    using _storage = cleanStorage();
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              makeProvider({
                instanceId: ProviderInstanceId.make("claude_work"),
                auth: { status: "authenticated", email: "work@example.com" },
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "seven_day",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 43,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 7 * 24 * 60,
                    },
                    {
                      id: "five_hour",
                      kind: "session",
                      label: "Session",
                      usedPercent: 16,
                      resetsAt: resetsIn3h,
                      windowDurationMins: 5 * 60,
                    },
                  ],
                },
              }),
              makeProvider({
                instanceId: ProviderInstanceId.make("claude_personal"),
                auth: { status: "authenticated", email: "personal@example.com" },
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "seven_day",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 1,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 7 * 24 * 60,
                    },
                  ],
                },
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    // Stacked by default shows both accounts separately and keeps emails redacted until revealed
    await expect.element(screen.getByText("57%")).toBeVisible();
    await expect.element(screen.getByText("99%")).toBeVisible();
    expect(screen.container.textContent).not.toContain("work@example.com");

    // Switch to Combined pool via toggle
    await screen.getByRole("button", { name: "Combined" }).click();
    await expect.element(screen.getByText("78%")).toBeVisible();
    await expect.element(screen.getByText("Combined pool")).toBeVisible();

    // Rename the first account inline
    const renameButtons = screen.getByRole("button", { name: "Rename account" }).all();
    await renameButtons[0]!.click();
    const input = screen.getByRole("textbox", { name: "Account name" });
    await input.fill("Work");
    await screen.getByRole("button", { name: "Save account name" }).click();
    await expect.element(screen.getByText("Work")).toBeVisible();
  });

  it("renders inline in-app sign-in recovery for unauthenticated Codex environments", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("env-1"),
        {
          entry: { target: { label: "host-b" } },
          serverConfig: {
            providers: [
              makeProvider({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex",
                status: "error",
                auth: { status: "unauthenticated" },
                message: "Codex CLI is not authenticated. Run `codex login` and try again.",
              }),
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-2"),
        {
          entry: { target: { label: "host-c-wsl" } },
          serverConfig: {
            providers: [
              makeProvider({
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                displayName: "Codex",
                status: "error",
                auth: { status: "unauthenticated" },
                message: "Codex CLI is not authenticated. Run `codex login` and try again.",
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByText("2 environments need Codex sign-in")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Sign in in T3" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "host-b" })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "host-c-wsl" })).toBeVisible();
  });

  it("shows no sign-in notice for a machine that is not connected", async () => {
    const signedOut = {
      providers: [
        makeProvider({
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          status: "error",
          auth: { status: "unauthenticated" },
          message: "Codex CLI is not authenticated. Run `codex login` and try again.",
        }),
      ],
    };
    const presentations = new Map([
      [
        EnvironmentId.make("env-1"),
        {
          entry: { target: { label: "host-live" } },
          connection: { phase: "connected" },
          serverConfig: signedOut,
        },
      ],
      [
        EnvironmentId.make("env-2"),
        {
          entry: { target: { label: "host-dropped" } },
          connection: { phase: "error" },
          serverConfig: signedOut,
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByText("Codex needs sign-in on host-live")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "host-live" })).toBeVisible();
    expect(screen.getByRole("button", { name: "host-dropped" }).elements()).toHaveLength(0);
  });

  it("renders GLM Agent ACP registry limits under its agent name instead of generic ACP Registry", async () => {
    using _storage = cleanStorage();
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              makeProvider({
                instanceId: ProviderInstanceId.make("acpRegistry_glm_agent"),
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName: "GLM Agent",
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "credit_limit-3-5",
                      kind: "session",
                      label: "5-hour Model quota",
                      usedPercent: 25,
                      resetsAt: resetsIn3h,
                      windowDurationMins: 300,
                    },
                    {
                      id: "credit_limit-weekly",
                      kind: "weekly",
                      label: "Weekly Model quota",
                      usedPercent: 40,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 10080,
                    },
                  ],
                },
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByRole("heading", { name: "GLM Agent" })).toBeVisible();
    await expect.element(screen.getByText("60%")).toBeVisible();
    await expect.element(screen.getByText("5-hour Model quota")).toBeVisible();
  });

  it("defaults Antigravity to a multi-segment stacked usage bar when Antigravity account pooling is enabled", async () => {
    using _storage = cleanStorage();
    const resetsIn1h = "2026-10-25T17:00:00.000Z";
    const resetsIn4h = "2026-10-25T20:00:00.000Z";
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            settings: { antigravityAccountPoolingEnabled: true },
            providers: [
              makeProvider({
                instanceId: ProviderInstanceId.make("antigravity"),
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Agy 1",
                auth: { status: "authenticated", email: "one@example.com" },
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "gemini-weekly",
                      kind: "weekly",
                      label: "Gemini · Weekly",
                      usedPercent: 40,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 7 * 24 * 60,
                    },
                    {
                      id: "gemini-5h",
                      kind: "session",
                      label: "Gemini · 5-hour",
                      usedPercent: 20,
                      resetsAt: resetsIn4h,
                      windowDurationMins: 5 * 60,
                    },
                  ],
                },
              }),
              makeProvider({
                instanceId: ProviderInstanceId.make("antigravity_2"),
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Agy 2",
                auth: { status: "authenticated", email: "two@example.com" },
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "gemini-weekly",
                      kind: "weekly",
                      label: "Gemini · Weekly",
                      usedPercent: 10,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 7 * 24 * 60,
                    },
                    {
                      id: "gemini-5h",
                      kind: "session",
                      label: "Gemini · 5-hour",
                      usedPercent: 50,
                      resetsAt: resetsIn1h,
                      windowDurationMins: 5 * 60,
                    },
                  ],
                },
              }),
              makeProvider({
                instanceId: ProviderInstanceId.make("antigravity_3"),
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Agy 3",
                auth: { status: "authenticated", email: "three@example.com" },
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "gemini-weekly",
                      kind: "weekly",
                      label: "Gemini · Weekly",
                      usedPercent: 10,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 7 * 24 * 60,
                    },
                    {
                      id: "gemini-5h",
                      kind: "session",
                      label: "Gemini · 5-hour",
                      usedPercent: 0,
                      windowDurationMins: 5 * 60,
                    },
                  ],
                },
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByText("Combined pool")).toBeVisible();
    await expect.element(screen.getByText("80%")).toBeVisible();
    const segments = screen.container.querySelectorAll("[data-stacked-segment]");
    expect(segments.length).toBeGreaterThanOrEqual(3);

    await screen.getByRole("button", { name: "Stacked" }).click();
    await expect.element(screen.getByText("60%")).toBeVisible();
  });

  it("keeps identical account segment colors across main bar, sub-bars, and legend when an account lacks a secondary window", async () => {
    using _storage = cleanStorage();
    const resetsIn1h = "2026-10-25T17:00:00.000Z";
    const resetsIn4h = "2026-10-25T20:00:00.000Z";
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            settings: { antigravityAccountPoolingEnabled: true },
            providers: [
              makeProvider({
                instanceId: ProviderInstanceId.make("antigravity"),
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Agy 1",
                auth: { status: "authenticated", email: "one@example.com" },
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "gemini-weekly",
                      kind: "weekly",
                      label: "Gemini · Weekly",
                      usedPercent: 20,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 7 * 24 * 60,
                    },
                  ],
                },
              }),
              makeProvider({
                instanceId: ProviderInstanceId.make("antigravity_2"),
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Agy 2",
                auth: { status: "authenticated", email: "two@example.com" },
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "gemini-weekly",
                      kind: "weekly",
                      label: "Gemini · Weekly",
                      usedPercent: 20,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 7 * 24 * 60,
                    },
                    {
                      id: "gemini-5h",
                      kind: "session",
                      label: "Gemini · 5-hour",
                      usedPercent: 30,
                      resetsAt: resetsIn1h,
                      windowDurationMins: 5 * 60,
                    },
                  ],
                },
              }),
              makeProvider({
                instanceId: ProviderInstanceId.make("antigravity_3"),
                driver: ProviderDriverKind.make("antigravity"),
                displayName: "Agy 3",
                auth: { status: "authenticated", email: "three@example.com" },
                usageLimits: {
                  checkedAt,
                  windows: [
                    {
                      id: "gemini-weekly",
                      kind: "weekly",
                      label: "Gemini · Weekly",
                      usedPercent: 20,
                      resetsAt: resetsIn5d,
                      windowDurationMins: 7 * 24 * 60,
                    },
                    {
                      id: "gemini-5h",
                      kind: "session",
                      label: "Gemini · 5-hour",
                      usedPercent: 40,
                      resetsAt: resetsIn4h,
                      windowDurationMins: 5 * 60,
                    },
                  ],
                },
              }),
            ],
          },
        },
      ],
    ]);

    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect.element(screen.getByText("Combined pool")).toBeVisible();
    const twoSegments = [
      ...screen.container.querySelectorAll<HTMLElement>(
        '[data-stacked-segment="desk:antigravity_2"]',
      ),
    ];
    const threeSegments = [
      ...screen.container.querySelectorAll<HTMLElement>(
        '[data-stacked-segment="desk:antigravity_3"]',
      ),
    ];
    expect(twoSegments).toHaveLength(2);
    expect(threeSegments).toHaveLength(2);
    expect(twoSegments[0]!.style.backgroundColor).toBe(twoSegments[1]!.style.backgroundColor);
    expect(threeSegments[0]!.style.backgroundColor).toBe(threeSegments[1]!.style.backgroundColor);
    expect(twoSegments[0]!.style.backgroundColor).not.toBe(threeSegments[0]!.style.backgroundColor);
  });
});

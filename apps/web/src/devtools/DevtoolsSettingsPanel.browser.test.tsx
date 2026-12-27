import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { buildProviderChoices, RoleModelCard } from "./DevtoolsSettingsPanel";

function makeAgy(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("antigravity"),
    displayName,
    enabled: true,
    installed: true,
    version: "1.5.30",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-25T16:00:00.000Z",
    models: [
      {
        slug: "gemini-4-neon",
        name: "Gemini 4 Neon",
        isCustom: false,
        isDefault: true,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
  };
}

describe("DevtoolsSettingsPanel Antigravity provider choices", () => {
  it("shows all enabled Antigravity accounts for both Playbook Challenge and Ship Queue when pooling is off", async () => {
    const providers = [makeAgy("antigravity", "Agy 1"), makeAgy("antigravity_2", "Agy 2")];
    const challengeChoices = buildProviderChoices(providers, true, false);
    const reviewChoices = buildProviderChoices(providers, false, false);

    await using _screen = await render(
      <div>
        <RoleModelCard
          title="Playbook Challenge"
          description="Playbook challenge models"
          roleConfig={{
            default: { provider: "codex", model: "auto:astra", effort: "medium" },
            fallbacks: [],
            min_remaining_pct: 10,
          }}
          resolved={null}
          providers={challengeChoices}
          onChange={() => {}}
        />
        <RoleModelCard
          title="Ship Queue Adversarial Review"
          description="Ship Queue review models"
          roleConfig={{
            default: { provider: "claudeAgent", model: "claude-fable-5-2", effort: "high" },
            fallbacks: [],
            min_remaining_pct: 10,
          }}
          resolved={null}
          providers={reviewChoices}
          onChange={() => {}}
        />
      </div>,
    );

    await page.getByRole("combobox", { name: "Playbook Challenge default provider" }).click();
    await expect.element(page.getByRole("option", { name: "Agy 1" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Agy 2" })).toBeVisible();
    await page.getByRole("option", { name: "Agy 1" }).click();

    await page
      .getByRole("combobox", { name: "Ship Queue Adversarial Review default provider" })
      .click();
    await expect.element(page.getByRole("option", { name: "Agy 1" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Agy 2" })).toBeVisible();
  });

  it("collapses Antigravity accounts into one Antigravity option for both Playbook Challenge and Ship Queue when pooling is on", async () => {
    const providers = [makeAgy("antigravity", "Agy 1"), makeAgy("antigravity_2", "Agy 2")];
    const challengeChoices = buildProviderChoices(providers, true, true);
    const reviewChoices = buildProviderChoices(providers, false, true);

    await using _screen = await render(
      <div>
        <RoleModelCard
          title="Playbook Challenge"
          description="Playbook challenge models"
          roleConfig={{
            default: { provider: "codex", model: "auto:astra", effort: "medium" },
            fallbacks: [],
            min_remaining_pct: 10,
          }}
          resolved={null}
          providers={challengeChoices}
          onChange={() => {}}
        />
        <RoleModelCard
          title="Ship Queue Adversarial Review"
          description="Ship Queue review models"
          roleConfig={{
            default: { provider: "claudeAgent", model: "claude-fable-5-2", effort: "high" },
            fallbacks: [],
            min_remaining_pct: 10,
          }}
          resolved={null}
          providers={reviewChoices}
          onChange={() => {}}
        />
      </div>,
    );

    await page.getByRole("combobox", { name: "Playbook Challenge default provider" }).click();
    await expect.element(page.getByRole("option", { name: "Antigravity" })).toBeVisible();
    expect(page.getByRole("option", { name: "Agy 1" }).elements()).toHaveLength(0);
    expect(page.getByRole("option", { name: "Agy 2" }).elements()).toHaveLength(0);
    await page.getByRole("option", { name: "Antigravity" }).click();

    await page
      .getByRole("combobox", { name: "Ship Queue Adversarial Review default provider" })
      .click();
    await expect.element(page.getByRole("option", { name: "Antigravity" })).toBeVisible();
    expect(page.getByRole("option", { name: "Agy 1" }).elements()).toHaveLength(0);
    expect(page.getByRole("option", { name: "Agy 2" }).elements()).toHaveLength(0);
  });
});

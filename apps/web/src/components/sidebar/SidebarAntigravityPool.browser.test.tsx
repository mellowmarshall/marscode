import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { deriveProviderEntriesByEnvironment } from "../../providerInstances";
import { makeThreadFixture } from "../../test-fixtures";
import { TooltipProvider } from "../ui/tooltip";
import { SidebarProviderStack, SidebarThreadTooltip } from "./SidebarThreadRowTooltip";

const ENV = EnvironmentId.make("env-local");
const AG1 = ProviderInstanceId.make("antigravity");
const AG2 = ProviderInstanceId.make("antigravity_2");
const AG3 = ProviderInstanceId.make("antigravity_3");
const CODEX = ProviderInstanceId.make("codex");
const AGY_DRIVER = ProviderDriverKind.make("antigravity");
const CODEX_DRIVER = ProviderDriverKind.make("codex");

function makeProvider(
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  displayName: string,
  accentColor?: string,
): ServerProvider {
  return {
    instanceId,
    driver,
    displayName,
    ...(accentColor ? { accentColor } : {}),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
}

const pooledEntries = deriveProviderEntriesByEnvironment([
  [
    ENV,
    [
      makeProvider(AG1, AGY_DRIVER, "agy1", "#ff0000"),
      makeProvider(AG2, AGY_DRIVER, "agy2", "#00ff00"),
      makeProvider(CODEX, CODEX_DRIVER, "Codex"),
    ],
    {
      providerInstances: {
        [AG1]: { driver: AGY_DRIVER, enabled: true, config: {} },
        [AG2]: { driver: AGY_DRIVER, enabled: true, config: {} },
        [CODEX]: { driver: CODEX_DRIVER, enabled: true, config: {} },
      },
      projectSettingsOverrides: {},
      antigravityAccountPoolingEnabled: true,
    },
  ],
]).get(ENV)!;

describe("SidebarAntigravityPool", () => {
  it("preserves prior cross-provider icon across 3+ pooled Antigravity hops and hides per-account badges", async () => {
    const thread = makeThreadFixture({
      id: ThreadId.make("thread-pooled-chain"),
      environmentId: ENV,
      projectId: ProjectId.make("project-pooled"),
      title: "Pooled Antigravity chain",
      modelSelection: { instanceId: AG2, model: "gemini-4-neon" },
      providerInstanceHistory: [CODEX, AG1, AG3, AG2],
    });

    const screen = await render(
      <TooltipProvider delay={0}>
        <div data-testid="stack">
          <SidebarProviderStack thread={thread} providerEntryByInstanceId={pooledEntries} />
        </div>
        <div data-testid="tooltip">
          <SidebarThreadTooltip
            thread={thread}
            project={null}
            projectDisplayName={null}
            environmentLabel={null}
            environmentMachine="linux"
            providerEntry={pooledEntries.get(AG2) ?? null}
            providerEntryByInstanceId={pooledEntries}
            showInstanceBadge={false}
            modelInstanceId={AG2}
            modelLabel="Gemini 4 Neon"
            branchMismatch={null}
            terminalStatus={null}
            terminalProcessCount={0}
          />
        </div>
      </TooltipProvider>,
    );

    const stack = screen.getByTestId("stack").element();
    // Codex + current Antigravity = 2 icons; AG1 and removed AG3 are collapsed away.
    expect(stack.querySelectorAll("svg")).toHaveLength(2);
    expect(stack.textContent?.trim()).toBe("");

    const tooltipText = screen.getByTestId("tooltip").element().textContent ?? "";
    expect(tooltipText).toContain("Gemini 4 Neon");
    expect(tooltipText).not.toContain("antigravity_2");
    expect(tooltipText).not.toContain("antigravity_3");
    expect(tooltipText).not.toContain("Handed off from Antigravity");
    expect(tooltipText).toContain("Handed off from Codex");
  });

  it("collapses multiple pooled Antigravity hops (including removed accounts) when currently on Codex", async () => {
    const thread = makeThreadFixture({
      id: ThreadId.make("thread-pooled-to-codex"),
      environmentId: ENV,
      projectId: ProjectId.make("project-pooled"),
      title: "Pooled Antigravity to Codex",
      modelSelection: { instanceId: CODEX, model: "gpt-6.3-astra" },
      providerInstanceHistory: [AG1, AG2, AG3, CODEX],
    });

    const screen = await render(
      <TooltipProvider delay={0}>
        <div data-testid="stack">
          <SidebarProviderStack thread={thread} providerEntryByInstanceId={pooledEntries} />
        </div>
        <div data-testid="tooltip">
          <SidebarThreadTooltip
            thread={thread}
            project={null}
            projectDisplayName={null}
            environmentLabel={null}
            environmentMachine="linux"
            providerEntry={pooledEntries.get(CODEX) ?? null}
            providerEntryByInstanceId={pooledEntries}
            showInstanceBadge={false}
            modelInstanceId={CODEX}
            modelLabel="GPT 6.3 Astra"
            branchMismatch={null}
            terminalStatus={null}
            terminalProcessCount={0}
          />
        </div>
      </TooltipProvider>,
    );

    const stack = screen.getByTestId("stack").element();
    // One collapsed Antigravity icon + current Codex = 2 icons.
    expect(stack.querySelectorAll("svg")).toHaveLength(2);

    const tooltipText = screen.getByTestId("tooltip").element().textContent ?? "";
    expect(tooltipText).toContain("Handed off from Antigravity");
    expect(tooltipText).not.toContain("Antigravity, Antigravity");
    expect(tooltipText).not.toContain("antigravity_3");
  });
});

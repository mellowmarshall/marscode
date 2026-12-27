import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { TooltipProvider } from "../ui/tooltip";
import {
  SidebarProviderStack,
  SidebarThreadTooltip,
  type SidebarProviderEntry,
} from "./SidebarThreadRowTooltip";

const ENV = EnvironmentId.make("env-local");
const AG1 = ProviderInstanceId.make("antigravity");
const AG2 = ProviderInstanceId.make("antigravity_2");
const CODEX = ProviderInstanceId.make("codex");
const AGY_DRIVER = ProviderDriverKind.make("antigravity");
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const pooledEntries = new Map<string, SidebarProviderEntry>([
  [
    AG1,
    {
      instanceId: AG1,
      driverKind: AGY_DRIVER,
      enabled: true,
      displayName: "Antigravity",
      accentColor: undefined,
      isPooledAntigravity: true,
      models: [],
    },
  ],
  [
    AG2,
    {
      instanceId: AG2,
      driverKind: AGY_DRIVER,
      enabled: true,
      displayName: "Antigravity",
      accentColor: undefined,
      isPooledAntigravity: true,
      models: [],
    },
  ],
  [
    CODEX,
    {
      instanceId: CODEX,
      driverKind: CODEX_DRIVER,
      enabled: true,
      displayName: "Codex",
      accentColor: undefined,
      models: [],
    },
  ],
]);

describe("SidebarAntigravityPool", () => {
  it("hides per-account badges and internal Antigravity handoffs when pooling is enabled", async () => {
    const thread = makeThreadFixture({
      id: ThreadId.make("thread-pooled"),
      environmentId: ENV,
      projectId: ProjectId.make("project-pooled"),
      title: "Pooled Antigravity thread",
      modelSelection: { instanceId: AG2, model: "gemini-4-neon" },
      providerInstanceHistory: [CODEX, AG1, AG2],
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
    // Codex (prior non-Antigravity hop) + current Antigravity = 2 icons; AG1 internal hop is omitted.
    expect(stack.querySelectorAll("svg")).toHaveLength(2);
    expect(stack.textContent?.trim()).toBe("");

    const tooltipText = screen.getByTestId("tooltip").element().textContent ?? "";
    expect(tooltipText).toContain("Gemini 4 Neon");
    expect(tooltipText).not.toContain("antigravity_2");
    expect(tooltipText).not.toContain("Handed off from Antigravity");
    expect(tooltipText).toContain("Handed off from Codex");
  });
});

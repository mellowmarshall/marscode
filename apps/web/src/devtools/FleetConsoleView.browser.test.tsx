import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const ENV = EnvironmentId.make("env-local");
let mockHostGuardsEnabled = true;
let mockMrpEnabled = true;
const fetchSpy = vi.fn();

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    useLocation: () => "/",
    useNavigate: () => vi.fn(),
  };
});

vi.mock("../plugins/usePlugin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../plugins/usePlugin")>();
  return {
    ...actual,
    useIsPluginEnabled: (pluginId: string) =>
      pluginId === "hostGuards"
        ? mockHostGuardsEnabled
        : pluginId === "mrp"
          ? mockMrpEnabled
          : true,
  };
});

vi.mock("../state/environments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/environments")>();
  return {
    ...actual,
    usePrimaryEnvironmentId: () => ENV,
    useConnectedEnvironmentIds: () => [ENV],
    useEnvironments: () => ({ environments: [{ environmentId: ENV, label: "Local" }] }),
  };
});

vi.mock("./devtoolsClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./devtoolsClient")>();
  return {
    ...actual,
    fetchDevtoolsJson: (...args: unknown[]) => fetchSpy(...args),
  };
});

vi.mock("./devtoolsStreams", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./devtoolsStreams")>();
  return {
    ...actual,
    useSharedCapabilities: () => ({ capabilities: { host: "local" }, unsupported: false }),
    useSharedDevdeck: () => ({ status: "ready", error: null, panels: null }),
    refreshSharedDevdeck: () => Promise.resolve(),
  };
});

vi.mock("./useFleetHostJobs", () => ({
  useFleetHostJobs: () => ({ jobs: [], targets: [], refresh: () => Promise.resolve() }),
}));

import "~/index.css";
import { render } from "../../test/render";
import { SidebarProvider } from "../components/ui/sidebar";
import { TooltipProvider } from "../components/ui/tooltip";
import { openFleetConsole, setConsoleSection } from "./devtoolsStore";
import FleetConsoleView from "./FleetConsoleView";
import { _resetGuardAuditCachesForTests } from "./guardAuditCache";
import { FALLBACK_PLAYBOOK_SECTIONS } from "./guardAuditTypes";

describe("FleetConsoleView Exceptions tab gating and navigation", () => {
  it("shows Exceptions tab when hostGuards is enabled and falls back to Machines when disabled", async () => {
    _resetGuardAuditCachesForTests();
    fetchSpy.mockReset();
    fetchSpy.mockImplementation((_env: string, subPath: string) => {
      if (subPath === "/guards/audit") {
        return Promise.resolve({ ok: true, status: 200, data: { entries: [], stats: null } });
      }
      if (subPath === "/guards/exceptions") {
        return Promise.resolve({
          ok: true,
          status: 200,
          data: {
            path: "/home/dev/.local/lib/exceptions.json",
            entries: { repos: {} },
            waivers: [],
            sections: FALLBACK_PLAYBOOK_SECTIONS,
            knownRepos: ["alpha"],
            playbookRepos: ["alpha"],
          },
        });
      }
      return Promise.resolve({ ok: false, status: 404, data: null, error: "Not found" });
    });

    mockHostGuardsEnabled = true;
    openFleetConsole({ section: "machines" });

    await using screen = await render(
      <SidebarProvider>
        <TooltipProvider delay={0}>
          <FleetConsoleView />
        </TooltipProvider>
      </SidebarProvider>,
    );

    const exceptionsTab = page.getByRole("tab", { name: "Exceptions" });
    await expect.element(exceptionsTab).toBeVisible();
    await userEvent.click(exceptionsTab);
    await expect.element(exceptionsTab).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByText("Policy Exceptions")).toBeVisible();
    await expect.element(page.getByText("1 playbook repos")).toBeVisible();

    // Disabling hostGuards while on "exceptions" hides the tab and falls back to "machines".
    mockHostGuardsEnabled = false;
    setConsoleSection("exceptions");
    await screen.rerender(
      <SidebarProvider>
        <TooltipProvider delay={0}>
          <FleetConsoleView />
        </TooltipProvider>
      </SidebarProvider>,
    );
    await expect.element(page.getByRole("tab", { name: "Exceptions" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("tab", { name: /Machines/i }))
      .toHaveAttribute("aria-selected", "true");
  });
});

describe("FleetConsoleView Training tab gating", () => {
  it("shows the Training tab when mrp is enabled and falls back to Machines when disabled", async () => {
    fetchSpy.mockReset();
    fetchSpy.mockImplementation((_env: string, subPath: string) => {
      if (subPath === "/mrp/runs") {
        return Promise.resolve({
          ok: true,
          status: 200,
          data: { runs: [], configuredRoots: [], envRoots: [] },
        });
      }
      return Promise.resolve({ ok: false, status: 404, data: null, error: "Not found" });
    });
    mockHostGuardsEnabled = true;
    mockMrpEnabled = true;
    openFleetConsole({ section: "machines" });

    const tree = () => (
      <SidebarProvider>
        <TooltipProvider delay={0}>
          <FleetConsoleView />
        </TooltipProvider>
      </SidebarProvider>
    );
    await using screen = await render(tree());

    const trainingTab = page.getByRole("tab", { name: "Training" });
    await userEvent.click(trainingTab);
    await expect.element(trainingTab).toHaveAttribute("aria-selected", "true");
    await expect.element(page.getByText("No run directories configured")).toBeVisible();

    mockMrpEnabled = false;
    setConsoleSection("training");
    await screen.rerender(tree());
    await expect.element(page.getByRole("tab", { name: "Training" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("tab", { name: /Machines/i }))
      .toHaveAttribute("aria-selected", "true");
  });
});

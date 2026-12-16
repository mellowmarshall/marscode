import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type PluginId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { formatDayAwareTimestamp } from "../timestampFormat";

const updateSettingsSpy = vi.fn<(patch: ServerSettingsPatch) => void>();
const fetchSpy = vi.fn();

let mockSettings: ServerSettings = DEFAULT_SERVER_SETTINGS;
let mockMixedFields = new Set<string>();
let mockServerHasPlugins = true;
let mockJobs: Array<Record<string, unknown>> = [];

vi.mock("../components/settings/SettingsScopeContext", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../components/settings/SettingsScopeContext")>();
  return {
    ...actual,
    useSettingsScope: () => ({
      target: { environmentId: EnvironmentId.make("env-1") },
      connectedEnvironments: [
        {
          environmentId: EnvironmentId.make("env-1"),
          serverConfig: {
            environment: { capabilities: { devtools: mockServerHasPlugins } },
            settings: mockSettings,
          },
        },
      ],
    }),
  };
});

vi.mock("../components/settings/useScopedSettings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/settings/useScopedSettings")>();
  return {
    ...actual,
    useScopedSettings: () => mockSettings,
    useUpdateScopedSettings: () => updateSettingsSpy,
    useScopedPluginFieldMixed: (plugin: PluginId, field: string) =>
      mockMixedFields.has(`${plugin}.${field}`),
  };
});

vi.mock("../devtools/devtoolsClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../devtools/devtoolsClient")>();
  return {
    ...actual,
    fetchDevtoolsJson: (...args: unknown[]) => fetchSpy(...args),
  };
});

vi.mock("../devtools/jobs/jobsStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../devtools/jobs/jobsStore")>();
  return {
    ...actual,
    useSharedJobs: () => ({
      jobs: mockJobs,
      live: true,
      error: null,
      loading: false,
      lastEventAt: null,
    }),
  };
});

import "~/index.css";
import { render } from "../../test/render";
import { PluginsSettingsPanel } from "../components/settings/PluginsSettingsPanel";
import { CernoFindingsPanel } from "./cerno/CernoFindingsPanel";

describe("PluginsSettingsPanel", () => {
  it("renders all 5 plugins, blocks turning off Ship Queue while Host guards is on, and toggles Cerno and MRP Training", async () => {
    updateSettingsSpy.mockReset();
    fetchSpy.mockReset();
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        enabled: true,
        localCapture: true,
        shareOptIn: false,
        captureDir: "~/.local/share/cerno",
        days: 7,
        host: "dev-host",
        totals: { captures: 0, pass: 0, fail: 0, alerts: 0, disagreements: 0, streamBytes: 0 },
        byHarness: [],
        recentFindings: [],
        facets: { hosts: [], harnesses: [] },
      },
    });
    mockSettings = DEFAULT_SERVER_SETTINGS;
    mockMixedFields = new Set();
    mockServerHasPlugins = true;

    await using _screen = await render(<PluginsSettingsPanel />, { router: "/settings/plugins" });

    await expect.element(page.getByRole("heading", { name: "Cerno" })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Playbook" })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Ship Queue" })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Host guards" })).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "MRP Training" })).toBeVisible();

    const shipSwitch = page.getByRole("switch", { name: "Ship Queue" });
    await expect.element(shipSwitch).toBeDisabled();

    const cernoSwitch = page.getByRole("switch", { name: "Cerno" });
    await expect.element(cernoSwitch).toBeEnabled();
    await userEvent.click(cernoSwitch);
    expect(updateSettingsSpy).toHaveBeenCalledWith({
      plugins: { cerno: { enabled: false } },
    });

    await userEvent.click(page.getByRole("switch", { name: "MRP Training" }));
    expect(updateSettingsSpy).toHaveBeenCalledWith({
      plugins: { mrp: { enabled: false } },
    });
  });

  it("shows Mixed badge when environments disagree and disables toggles when server lacks devtools", async () => {
    updateSettingsSpy.mockReset();
    fetchSpy.mockResolvedValue({ ok: false, status: 404, data: null, error: "Not found" });
    mockSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      plugins: {
        ...DEFAULT_SERVER_SETTINGS.plugins,
        hostGuards: { enabled: false },
      },
    };
    mockMixedFields = new Set(["playbook.enabled"]);
    mockServerHasPlugins = true;

    await using screen = await render(<PluginsSettingsPanel />, { router: "/settings/plugins" });
    await expect.element(page.getByText("Mixed")).toBeVisible();
    // With hostGuards off, Ship Queue toggle is enabled.
    await expect.element(page.getByRole("switch", { name: "Ship Queue" })).toBeEnabled();
    await screen.unmount();

    mockServerHasPlugins = false;
    mockMixedFields = new Set();
    await using _screen2 = await render(<PluginsSettingsPanel />, { router: "/settings/plugins" });
    expect(page.getByText("Server has no plugins").elements().length).toBe(5);
    await expect.element(page.getByRole("switch", { name: "Cerno" })).toBeDisabled();
  });
});

describe("CernoFindingsPanel", () => {
  it("shows live cerno watchers alongside finished captures and filters disagreements", async () => {
    fetchSpy.mockReset();
    mockJobs = [
      {
        id: "cerno:watcher-1",
        source: "host",
        kind: "cerno",
        title: "cerno watch pytest",
        state: "running",
        startedAt: "2026-11-28T10:00:00.000Z",
        binding: { host: "dev-host", threadId: "thread-123" },
        cerno: {
          state: "ALERT",
          label: "Alert",
          tone: "warning",
          summary: "2 tests failing",
          hangLoop: false,
          needsInput: false,
        },
      },
      {
        id: "ship:42",
        source: "ship-queue",
        kind: "ship",
        title: "ship-queue #42",
        state: "running",
        startedAt: "2026-11-28T10:01:00.000Z",
        binding: { host: "dev-host", threadId: "thread-456" },
        cerno: {
          state: "CLEAN",
          label: "Clean",
          tone: "success",
          summary: "watching CI",
          hangLoop: false,
          needsInput: false,
        },
      },
    ];
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      data: {
        enabled: true,
        localCapture: true,
        shareOptIn: false,
        captureDir: "~/.local/share/cerno",
        days: 7,
        host: "dev-host",
        totals: {
          captures: 2,
          pass: 1,
          fail: 1,
          alerts: 1,
          disagreements: 1,
          streamBytes: 4096,
        },
        byHarness: [
          {
            key: "vitest",
            captures: 2,
            pass: 1,
            fail: 1,
            alerts: 1,
            disagreements: 1,
            streamBytes: 4096,
          },
        ],
        recentFindings: [
          {
            sourceId: "src-pass",
            timestampUtc: "2026-11-28T10:00:00Z",
            host: "dev-host",
            harness: "vitest",
            mode: "watch",
            rawOutcome: "PASS",
            finalOutcome: "PASS",
            disagreement: false,
            alerts: 0,
            streamBytes: 1024,
            exitCode: 0,
          },
          {
            sourceId: "src-disagree",
            timestampUtc: "2026-11-28T10:05:00Z",
            host: "dev-host",
            harness: "vitest",
            mode: "watch",
            rawOutcome: "PASS",
            finalOutcome: "FAIL",
            disagreement: true,
            alerts: 1,
            streamBytes: 3072,
            exitCode: 1,
          },
        ],
        facets: { hosts: ["dev-host"], harnesses: ["vitest"] },
      },
    });

    await using _screen = await render(
      <CernoFindingsPanel environmentIds={[EnvironmentId.make("env-1")]} windowDays={7} />,
      { router: "/usage" },
    );

    await expect.element(page.getByText("cerno watch pytest")).toBeVisible();
    await expect.element(page.getByText("ship-queue #42")).toBeVisible();
    await expect.element(page.getByText("2 tests failing")).toBeVisible();
    await expect.element(page.getByText("disagreed (PASS)")).toBeVisible();
    await expect.element(page.getByText("2 captures")).toBeVisible();
    await expect
      .element(page.getByText(formatDayAwareTimestamp("2026-11-28T10:00:00Z", "locale")))
      .toBeVisible();
    await expect.element(page.getByText("2026-11-28 10:00:00")).not.toBeInTheDocument();
  });
});

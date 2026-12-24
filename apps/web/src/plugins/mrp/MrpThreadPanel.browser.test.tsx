import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import "../../devtools/fleetDeck.css";
import { fakeTimers, render } from "../../../test/render";
import type { DevtoolsFetchResult } from "../../devtools/devtoolsClient";
import { appendCapped } from "./mrpChartMath";
import { createMrpClient, type MrpTransport } from "./mrpClient";
import { MrpDetectedRuns, MrpPollIntervalPicker, MrpRunRootsEditor } from "./MrpSettingsControls";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { MrpThreadView } from "./MrpThreadPanel";
import { MrpThreadRailCard } from "./MrpThreadRailSection";
import { MrpToolbar } from "./MrpToolbar";
import type {
  MrpMetricPoint,
  MrpRunCardsResponse,
  MrpRunSummary,
  MrpRunsResponse,
  MrpWorkspaceCardsResponse,
} from "./mrpTypes";

const FIXED_NOW_MS = 1_765_000_000_000;

function fakeEventSourceClass() {
  const instances: Array<EventTarget & { url: string; emit: (t: string, p: unknown) => void }> = [];
  class FakeEventSource extends EventTarget {
    readyState = 0;
    onopen: ((ev: Event) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    constructor(readonly url: string) {
      super();
      instances.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.(new Event("open"));
      });
    }
    emit(type: string, payload: unknown) {
      this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(payload) }));
    }
    close() {
      this.readyState = 2;
    }
  }
  return { FakeEventSource, instances };
}

function transportFor(
  runsResponse: MrpRunsResponse,
  extra: {
    readonly runCards?: MrpRunCardsResponse;
    readonly workspaceCards?: MrpWorkspaceCardsResponse;
    readonly queries?: Array<{ readonly subPath: string; readonly query: unknown }>;
  } = {},
): MrpTransport {
  const byPath = (subPath: string): unknown =>
    subPath === "/mrp/runs"
      ? runsResponse
      : subPath === "/mrp/cards"
        ? extra.workspaceCards
        : subPath.endsWith("/cards")
          ? extra.runCards
          : undefined;
  return {
    fetchJson: <T,>(
      subPath: string,
      options: { readonly query?: Readonly<Record<string, string>> | undefined },
    ): Promise<DevtoolsFetchResult<T>> => {
      extra.queries?.push({ subPath, query: options.query });
      const data = byPath(subPath);
      return Promise.resolve(
        data === undefined
          ? { ok: false, status: 404, data: null, error: "Not found" }
          : { ok: true, status: 200, data: data as T },
      );
    },
    resolveStream: (subPath, query) =>
      Promise.resolve({
        url: `http://env.test/api/devtools${subPath}?${new URLSearchParams(query).toString()}`,
        withCredentials: false,
      }),
    refreshStreamAccess: () => undefined,
  };
}

function summary(overrides: Partial<MrpRunSummary> = {}): MrpRunSummary {
  return {
    runId: "run-alpha-abc123",
    name: "run-alpha",
    group: "proj",
    status: "live",
    updatedAtMs: FIXED_NOW_MS,
    sizeBytes: 1024,
    latestStep: 19,
    latestMetrics: { loss: 1.2 },
    totalSteps: 1000,
    ...overrides,
  };
}

const METRIC_KEYS = ["loss", "lr", "grad_norm", "wall_tok_per_sec", "acc_ema", "custom_drift"];

function points(from: number, to: number): Array<MrpMetricPoint> {
  const out: Array<MrpMetricPoint> = [];
  for (let step = from; step < to; step += 1) {
    out.push({
      step,
      metrics: {
        loss: 3 - step * 0.05,
        lr: 0.001,
        grad_norm: 1 + (step % 3) * 0.1,
        wall_tok_per_sec: 12_000 + step,
        acc_ema: 0.4 + step * 0.01,
        custom_drift: step - 10,
      },
    });
  }
  return out;
}

function setRange(testId: string, value: number) {
  const input = document.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, String(value));
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function pathD(testId: string): string | null {
  return document.querySelector(`[data-testid="${testId}"]`)?.getAttribute("d") ?? null;
}

describe("MrpThreadView", () => {
  it("renders charts and updates them live from SSE, with smoothing, log, pause, and metric chips", async () => {
    const { FakeEventSource, instances } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const client = createMrpClient(
      transportFor({
        runs: [summary(), summary({ runId: "run-beta-def456", name: "run-beta", status: "idle" })],
        configuredRoots: ["/runs"],
        envRoots: [],
      }),
    );
    const runStream = () => {
      const es = instances.find((s) => s.url.includes("runId="));
      if (!es) throw new Error("run stream not opened");
      return es;
    };
    const runsStream = () => {
      const es = instances.find((s) => !s.url.includes("runId="));
      if (!es) throw new Error("runs stream not opened");
      return es;
    };
    const container = document.createElement("div");
    container.dataset.fd = "root";
    container.style.cssText = "width: 1280px; height: 900px; display: flex;";
    await using screen = await render(<MrpThreadView client={client} />, { container });

    await expect.element(screen.getByTestId("mrp-run-run-alpha")).toBeVisible();
    await expect.element(screen.getByTestId("mrp-run-status-live")).toBeVisible();
    await vi.waitFor(() => expect(runStream().url).toContain("runId=run-alpha-abc123"));
    expect(instances.some((s) => !s.url.includes("runId="))).toBe(true);

    runStream().emit("snapshot", {
      type: "snapshot",
      run: summary(),
      metricKeys: METRIC_KEYS,
      points: points(0, 20),
      totalRows: 20,
      downsampled: false,
    });

    for (const key of ["loss", "lr", "grad_norm", "wall_tok_per_sec"]) {
      await expect.element(screen.getByTestId(`mrp-chart-${key}`)).toBeVisible();
    }
    expect(document.querySelector('[data-testid="mrp-chart-acc_ema"]')).toBeNull();
    await expect.element(screen.getByTestId("mrp-latest-step")).toMatchTextContent(/step\W*19\b/);
    expect(pathD("mrp-line-raw-loss")).toMatch(/^M0\.0 /);
    expect(pathD("mrp-line-smooth-loss")).not.toBeNull();
    const strokes = ["loss", "lr", "grad_norm", "wall_tok_per_sec"].map(
      (key) =>
        getComputedStyle(document.querySelector(`[data-testid="mrp-line-smooth-${key}"]`)!).stroke,
    );
    for (const stroke of strokes) expect(stroke).toMatch(/^(rgb|oklch|color)\(/);
    expect(new Set(strokes).size).toBe(4);
    const before = pathD("mrp-line-raw-loss");

    // Reordering concurrent live runs on runs_changed must NOT flap the active run stream (M1).
    const countBeforeReorder = instances.length;
    runsStream().emit("runs_changed", {
      type: "runs_changed",
      runs: [
        summary({ runId: "run-beta-def456", name: "run-beta", status: "live" }),
        summary({ runId: "run-alpha-abc123", name: "run-alpha", status: "live" }),
      ],
    });
    await expect.element(screen.getByTestId("mrp-run-run-beta")).toBeVisible();
    expect(instances.length).toBe(countBeforeReorder);

    runStream().emit("metrics_append", {
      type: "metrics_append",
      run: summary({ latestStep: 20 }),
      points: [{ step: 20, metrics: { loss: 0.123, lr: 0.0009, grad_norm: 1, custom_drift: 10 } }],
      metricKeys: METRIC_KEYS,
      totalRows: 21,
    });
    await expect.element(screen.getByTestId("mrp-latest-step")).toMatchTextContent(/step\W*20\b/);
    await expect.element(screen.getByTestId("mrp-chart-latest-loss")).toHaveTextContent("0.123");
    await expect.element(screen.getByTestId("mrp-chart-last-step-loss")).toHaveTextContent("20");
    expect(pathD("mrp-line-raw-loss")).not.toBe(before);
    const firstCell = document.querySelector('[data-testid="mrp-recent-table"] tbody tr td');
    expect(firstCell?.textContent).toBe("20");

    setRange("mrp-smoothing", 0);
    await vi.waitFor(() => expect(pathD("mrp-line-smooth-loss")).toBeNull());
    setRange("mrp-smoothing", 0.9);
    await vi.waitFor(() => expect(pathD("mrp-line-smooth-loss")).not.toBeNull());

    await userEvent.click(screen.getByTestId("mrp-metric-chip-lr"));
    await vi.waitFor(() =>
      expect(document.querySelector('[data-testid="mrp-chart-lr"]')).toBeNull(),
    );
    await userEvent.click(screen.getByTestId("mrp-metric-chip-custom_drift"));
    await expect.element(screen.getByTestId("mrp-chart-custom_drift")).toBeVisible();

    await userEvent.click(screen.getByTestId("mrp-log-toggle"));
    await expect.element(screen.getByTestId("mrp-chart-log-fallback-custom_drift")).toBeVisible();
    expect(document.querySelector('[data-testid="mrp-chart-log-fallback-loss"]')).toBeNull();
    await expect.element(screen.getByTestId("mrp-chart-loss")).toMatchTextContent(/log/);

    await userEvent.click(screen.getByTestId("mrp-live-toggle"));
    await expect.element(screen.getByTestId("mrp-live-toggle")).toMatchTextContent(/Paused/);
    runStream().emit("metrics_append", {
      type: "metrics_append",
      run: summary({ latestStep: 21 }),
      points: [{ step: 21, metrics: { loss: 0.111 } }],
      metricKeys: METRIC_KEYS,
      totalRows: 22,
    });
    await expect
      .element(screen.getByTestId("mrp-live-toggle"))
      .toMatchTextContent(/Paused\W*\(\W*1\W*pending\)/);
    await expect.element(screen.getByTestId("mrp-latest-step")).toMatchTextContent(/step\W*20\b/);

    // Switching to another run while paused must still render its initial snapshot (m2).
    await userEvent.click(screen.getByTestId("mrp-run-run-beta"));
    await vi.waitFor(() =>
      expect(instances.some((s) => s.url.includes("runId=run-beta-def456"))).toBe(true),
    );
    const betaStream = instances.find((s) => s.url.includes("runId=run-beta-def456"))!;
    betaStream.emit("snapshot", {
      type: "snapshot",
      run: summary({ runId: "run-beta-def456", name: "run-beta", latestStep: 5 }),
      metricKeys: ["loss"],
      points: [{ step: 5, metrics: { loss: 2.5 } }],
      totalRows: 1,
      downsampled: false,
    });
    await expect.element(screen.getByTestId("mrp-chart-latest-loss")).toHaveTextContent("2.5");

    // Switch back to run-alpha and unpause to verify normal resume flow.
    await userEvent.click(screen.getByTestId("mrp-run-run-alpha"));
    await vi.waitFor(() =>
      expect(
        instances.filter((s) => s.url.includes("runId=run-alpha-abc123")).length,
      ).toBeGreaterThanOrEqual(2),
    );
    const alphaStream2 = instances.filter((s) => s.url.includes("runId=run-alpha-abc123")).at(-1)!;
    alphaStream2.emit("snapshot", {
      type: "snapshot",
      run: summary({ latestStep: 20 }),
      metricKeys: METRIC_KEYS,
      points: [
        ...points(0, 20),
        { step: 20, metrics: { loss: 0.123, lr: 0.0009, grad_norm: 1, custom_drift: 10 } },
      ],
      totalRows: 21,
      downsampled: false,
    });
    await expect.element(screen.getByTestId("mrp-latest-step")).toMatchTextContent(/step\W*20\b/);
    alphaStream2.emit("metrics_append", {
      type: "metrics_append",
      run: summary({ latestStep: 21 }),
      points: [{ step: 21, metrics: { loss: 0.111 } }],
      metricKeys: METRIC_KEYS,
      totalRows: 22,
    });
    await userEvent.click(screen.getByTestId("mrp-live-toggle"));
    await expect.element(screen.getByTestId("mrp-latest-step")).toMatchTextContent(/step\W*21\b/);
    await expect.element(screen.getByTestId("mrp-chart-latest-loss")).toHaveTextContent("0.111");

    alphaStream2.emit("run_reset", {
      type: "run_reset",
      run: summary({ latestStep: 0 }),
      metricKeys: ["loss"],
      points: [{ step: 0, metrics: { loss: 9 } }],
      totalRows: 1,
      downsampled: false,
    });
    await expect.element(screen.getByTestId("mrp-chart-latest-loss")).toHaveTextContent("9");
    await expect.element(screen.getByTestId("mrp-point-single-loss")).toBeVisible();

    const capped = appendCapped(points(0, 50), points(50, 500), 100);
    expect(capped.length).toBeLessThanOrEqual(100);
    expect(capped[0]!.step).toBe(0);
    expect(capped.at(-1)!.step).toBe(499);

    await userEvent.hover(screen.getByTestId("mrp-chart-plot-loss"));
    await expect
      .element(screen.getByTestId("mrp-chart-tooltip-loss"))
      .toMatchTextContent(/step\W*0\W*raw\W*9\W*smoothed\W*9/);
  });

  it("shows the workspace auto-discovery empty state when no runs are found", async () => {
    const { FakeEventSource, instances } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const queries: Array<{ subPath: string; query: unknown }> = [];
    const client = createMrpClient(
      transportFor({ runs: [], configuredRoots: [], envRoots: [] }, { queries }),
      "/work/ml-repo",
    );
    await using screen = await render(<MrpThreadView client={client} />);
    await expect.element(screen.getByTestId("mrp-empty-state")).toBeVisible();
    await expect.element(screen.getByText("No training runs found")).toBeVisible();
    await expect.element(screen.getByText(/this thread's workspace/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Open MRP settings" })).toBeVisible();
    expect(queries[0]).toEqual({ subPath: "/mrp/runs", query: { workspace: "/work/ml-repo" } });
    // M2: no SSE stream opens when zero runs are discovered.
    expect(instances.length).toBe(0);
  });

  it("opens on the Cards tab for a preferred run and renders run and workspace cards", async () => {
    const { FakeEventSource, instances } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const queries: Array<{ subPath: string; query: unknown }> = [];
    const client = createMrpClient(
      transportFor(
        {
          runs: [
            summary({ inWorkspace: true }),
            summary({ runId: "run-beta-def456", name: "run-beta", inWorkspace: true }),
          ],
          configuredRoots: [],
          envRoots: [],
        },
        {
          queries,
          runCards: {
            runId: "run-beta-def456",
            cardIds: { model_card_id: "tiny-lm-v2", run_card_id: "run-77" },
            cards: { model: { d_model: 512, n_layers: 8 }, data: { tokens: 1_000_000 } },
            meta: {
              runId: "beta-001",
              command: "python train.py --cfg tiny",
              createdUtc: "2026-12-01T00:00:00Z",
              repoSha: "abc1234def",
              repoDirty: true,
              initMode: "scratch",
              schemaVersion: 3,
              cardsFingerprint: "fp-42",
              toolchain: { torch: "2.9.0" },
            },
            paramCount: {
              total: 52_000_000,
              nonembed: 40_000_000,
              embeddings: 12_000_000,
              byComponent: { attn: 20_000_000, mlp: 20_000_000 },
            },
            trainerState: {
              globalStep: 120,
              maxSteps: 1000,
              epoch: 0.5,
              evalSteps: 50,
              bestMetric: 2.1,
              bestGlobalStep: 100,
              bestModelCheckpoint: "checkpoint-100",
            },
            optimizerAudit: null,
          },
          workspaceCards: {
            truncated: false,
            cards: [
              {
                id: "cards-model_tiny-a",
                name: "model_tiny",
                group: null,
                relativePath: "cards/model_tiny.json",
                updatedAtMs: FIXED_NOW_MS,
                summary: "Tiny LM model card",
                inWorkspace: true,
                data: { description: "Tiny LM model card", d_model: 512 },
              },
              {
                id: "cards-corpus-b",
                name: "corpus",
                group: null,
                relativePath: "cards/data/corpus.json",
                updatedAtMs: FIXED_NOW_MS,
                summary: "Corpus v1",
                inWorkspace: true,
                data: { title: "Corpus v1", shards: [1, 2, 3] },
              },
            ],
          },
        },
      ),
      "/work/ml-repo",
    );
    await using screen = await render(
      <MrpThreadView client={client} preferredRunId="run-beta-def456" preferredTab="cards" />,
    );

    await expect
      .element(screen.getByTestId("mrp-tab-cards"))
      .toHaveAttribute("aria-selected", "true");
    await expect
      .element(screen.getByTestId("mrp-run-run-beta"))
      .toHaveAttribute("aria-selected", "true");
    await expect.element(screen.getByTestId("mrp-run-meta")).toMatchTextContent(/beta-001/);
    await expect
      .element(screen.getByTestId("mrp-run-meta"))
      .toMatchTextContent(/abc1234def \(dirty\)/);
    await expect.element(screen.getByTestId("mrp-card-params")).toMatchTextContent(/52\.0M/);
    await expect.element(screen.getByTestId("mrp-card-params")).toMatchTextContent(/attn/);
    expect(queries.find((q) => q.subPath === "/mrp/runs/run-beta-def456/cards")?.query).toEqual({
      workspace: "/work/ml-repo",
    });

    await userEvent.click(
      screen.getByTestId("mrp-card-model").getByRole("button", { name: /model/ }),
    );
    await expect.element(screen.getByTestId("mrp-card-model")).toMatchTextContent(/n_layers\W*8/);
    await expect.element(screen.getByTestId("mrp-card-model")).toMatchTextContent(/tiny-lm-v2/);
    await userEvent.click(screen.getByTestId("mrp-card-model-raw-toggle"));
    await expect
      .element(screen.getByTestId("mrp-card-model-raw"))
      .toMatchTextContent(/"d_model": 512/);

    await expect
      .element(screen.getByTestId("mrp-workspace-card-view"))
      .toMatchTextContent(/Tiny LM model card/);
    await userEvent.click(screen.getByTestId("mrp-workspace-card-corpus"));
    await expect
      .element(screen.getByTestId("mrp-workspace-card-view"))
      .toMatchTextContent(/cards\/data\/corpus\.json/);
    await expect
      .element(screen.getByTestId("mrp-workspace-card-view"))
      .toMatchTextContent(/\[1, 2, 3\]/);

    await userEvent.click(screen.getByTestId("mrp-tab-metrics"));
    await vi.waitFor(() =>
      expect(instances.some((s) => s.url.includes("runId=run-beta-def456"))).toBe(true),
    );
    instances
      .find((s) => s.url.includes("runId=run-beta-def456"))!
      .emit("snapshot", {
        type: "snapshot",
        run: summary({ runId: "run-beta-def456", name: "run-beta", latestStep: 7 }),
        metricKeys: ["loss"],
        points: [{ step: 7, metrics: { loss: 1.5 } }],
        totalRows: 1,
        downsampled: false,
      });
    await expect.element(screen.getByTestId("mrp-latest-step")).toMatchTextContent(/step\W*7\b/);
    await expect.element(screen.getByTestId("mrp-chart-latest-loss")).toHaveTextContent("1.5");
  });
});

describe("MrpToolbar", () => {
  it("collapses long metric lists behind a +N more pill and keeps selected chips visible", async () => {
    const keys = Array.from({ length: 12 }, (_, i) => `metric_${String(i).padStart(2, "0")}`);
    const toggled: Array<string> = [];
    await using screen = await render(
      <MrpToolbar
        paused={false}
        onPausedChange={() => {}}
        pendingCount={0}
        smoothing={0.6}
        onSmoothingChange={() => {}}
        logScale={false}
        onLogScaleChange={() => {}}
        metricKeys={keys}
        selectedMetrics={["metric_10"]}
        onToggleMetric={(key) => toggled.push(key)}
      />,
    );

    const chipCount = () =>
      document.querySelectorAll('[data-testid^="mrp-metric-chip-metric_"]').length;
    await expect.element(screen.getByTestId("mrp-metric-chips-more")).toHaveTextContent("+3 more");
    expect(chipCount()).toBe(9);
    await expect
      .element(screen.getByTestId("mrp-metric-chip-metric_10"))
      .toHaveTextContent("Metric 10");
    expect(document.querySelector('[data-testid="mrp-metric-chip-metric_11"]')).toBeNull();

    await userEvent.click(screen.getByTestId("mrp-metric-chips-more"));
    await expect.element(screen.getByTestId("mrp-metric-chip-metric_11")).toBeVisible();
    expect(chipCount()).toBe(12);
    await userEvent.click(screen.getByTestId("mrp-metric-chip-metric_11"));
    expect(toggled).toEqual(["metric_11"]);
    await userEvent.click(screen.getByTestId("mrp-metric-chips-more"));
    expect(chipCount()).toBe(9);
  });
});

describe("MRP settings controls", () => {
  it("adds and removes run roots, changes the poll interval, and shows detected runs", async () => {
    const onRoots = vi.fn<(roots: ReadonlyArray<string>) => void>();
    const onInterval = vi.fn<(ms: number) => void>();
    const client = createMrpClient(
      transportFor({
        runs: [summary(), summary({ runId: "run-beta-def456", status: "completed" })],
        configuredRoots: ["/data/runs"],
        envRoots: [],
      }),
    );
    await using screen = await render(
      <div>
        <MrpRunRootsEditor roots={["/data/runs"]} onChange={onRoots} />
        <MrpPollIntervalPicker value={1000} onChange={onInterval} />
        <MrpDetectedRuns client={client} refreshKey="/data/runs" />
      </div>,
    );

    await expect
      .element(screen.getByTestId("mrp-detected-runs"))
      .toMatchTextContent(/2\W*runs\W*·\W*1\W*live/);
    await expect.element(screen.getByText("/data/runs")).toBeVisible();

    await userEvent.fill(screen.getByRole("textbox", { name: "New run root" }), "  /srv/exp  ");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(onRoots).toHaveBeenLastCalledWith(["/data/runs", "/srv/exp"]);

    await userEvent.fill(screen.getByRole("textbox", { name: "New run root" }), "/data/runs");
    await userEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(onRoots).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole("button", { name: "Remove /data/runs" }));
    expect(onRoots).toHaveBeenLastCalledWith([]);

    await expect
      .element(screen.getByRole("button", { name: "1s" }))
      .toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "2s" }));
    expect(onInterval).toHaveBeenLastCalledWith(2000);
  });

  it("blocks run-root edits in multi-environment scope and clears active poll state when mixed", async () => {
    const onRoots = vi.fn<(roots: ReadonlyArray<string>) => void>();
    const onInterval = vi.fn<(ms: number) => void>();
    await using screen = await render(
      <div>
        <MrpRunRootsEditor roots={["/data/runs"]} disabled onChange={onRoots} />
        <MrpPollIntervalPicker value={1000} mixed onChange={onInterval} />
      </div>,
    );
    await expect.element(screen.getByTestId("mrp-run-roots-multi-env")).toBeVisible();
    expect(document.querySelector('input[aria-label="New run root"]')).toBeNull();
    await expect
      .element(screen.getByRole("button", { name: "1s" }))
      .toHaveAttribute("aria-pressed", "false");
  });
});

describe("MrpThreadRailCard", () => {
  it("summarizes the workspace's live run and opens the MRP panel tab on the thread", async () => {
    const { FakeEventSource, instances } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const threadRef = scopeThreadRef(EnvironmentId.make("env-mrp"), ThreadId.make("thread-mrp"));
    const client = createMrpClient(
      transportFor({
        runs: [
          summary({
            runId: "root-run-xyz",
            name: "root-run",
            status: "live",
            latestMetrics: { loss: 9 },
          }),
          summary({
            inWorkspace: true,
            latestStep: 420,
            latestMetrics: { loss: 1.2345, ce: 1.1, wall_tok_per_sec: 15_000, lr: 0.0003 },
            cardIds: { model_card_id: "tiny-lm-v2", run_card_id: "run-77", data_card_id: "d" },
          }),
        ],
        configuredRoots: ["/runs"],
        envRoots: [],
      }),
      "/work/ml-repo",
    );
    await using screen = await render(
      <MrpThreadRailCard
        client={client}
        onOpen={(target) => useRightPanelStore.getState().openMrp(threadRef, target)}
      />,
    );

    const rail = screen.getByTestId("mrp-thread-rail");
    await expect.element(rail).toMatchTextContent(/Training · MRP/);
    await expect.element(rail).toMatchTextContent(/run-alpha/);
    expect(rail.element().textContent).not.toContain("root-run");
    await expect.element(screen.getByTestId("mrp-rail-step")).toHaveTextContent("420/1k");
    await expect.element(screen.getByTestId("mrp-rail-metric-loss")).toHaveTextContent("Loss1.234");
    await expect.element(screen.getByTestId("mrp-rail-metric-ce")).toHaveTextContent("CE1.1");
    await expect
      .element(screen.getByTestId("mrp-rail-metric-wall_tok_per_sec"))
      .toHaveTextContent("Tok/s15k");
    expect(rail.element().textContent).not.toContain("wall_tok_per_sec");
    expect(rail.element().textContent).not.toContain("model:");
    await expect.element(screen.getByTestId("mrp-rail-progress")).toBeVisible();
    expect(document.querySelector('[data-testid="mrp-rail-others"]')).toBeNull();
    await expect.element(screen.getByTestId("mrp-run-status-live")).toBeVisible();
    await userEvent.hover(screen.getByTestId("mrp-rail-header"));
    const railTooltip = screen.getByTestId("mrp-rail-tooltip");
    await expect.element(railTooltip).toMatchTextContent(/model: tiny-lm-v2/);
    await expect.element(railTooltip).toMatchTextContent(/run: run-77/);
    await vi.waitFor(() => expect(instances.length).toBeGreaterThan(0));

    await userEvent.click(screen.getByTestId("mrp-rail-cards"));
    let panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
    expect(panel.isOpen).toBe(true);
    expect(panel.activeSurfaceId).toBe("mrp");
    expect(panel.surfaces.find((s) => s.kind === "mrp")).toEqual({
      id: "mrp",
      kind: "mrp",
      runId: "run-alpha-abc123",
      tab: "cards",
      requestSeq: 1,
    });

    await userEvent.click(screen.getByTestId("mrp-rail-watch"));
    panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
    expect(panel.surfaces.filter((s) => s.kind === "mrp")).toEqual([
      { id: "mrp", kind: "mrp", runId: "run-alpha-abc123", tab: "metrics", requestSeq: 2 },
    ]);
  });

  it("re-applies repeat rail clicks after manual tab switches and shares one runs SSE stream", async () => {
    const { FakeEventSource, instances } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const threadRef = scopeThreadRef(EnvironmentId.make("env-mrp"), ThreadId.make("thread-shared"));
    const client = createMrpClient(
      transportFor({
        runs: [
          summary({ inWorkspace: true }),
          summary({ runId: "run-beta-def456", name: "run-beta", inWorkspace: true }),
        ],
        configuredRoots: ["/runs"],
        envRoots: [],
      }),
      "/work/ml-repo",
    );

    function Harness() {
      const panel = useRightPanelStore((state) =>
        selectThreadRightPanelState(state.byThreadKey, threadRef),
      );
      const mrp = panel.surfaces.find((s) => s.kind === "mrp");
      return (
        <div>
          <MrpThreadRailCard
            client={client}
            onOpen={(target) => useRightPanelStore.getState().openMrp(threadRef, target)}
          />
          <MrpThreadView
            client={client}
            preferredRunId={mrp?.kind === "mrp" ? mrp.runId : undefined}
            preferredTab={mrp?.kind === "mrp" ? mrp.tab : undefined}
            requestSeq={mrp?.kind === "mrp" ? mrp.requestSeq : undefined}
          />
        </div>
      );
    }

    await using screen = await render(<Harness />);
    await expect.element(screen.getByTestId("mrp-rail-cards")).toBeVisible();
    await expect.element(screen.getByTestId("mrp-rail-others")).toHaveTextContent("+1");
    await vi.waitFor(() =>
      expect(instances.filter((s) => s.url.includes("runId=")).length).toBe(1),
    );
    // Rail + panel share a single runs SSE stream (M2).
    expect(instances.filter((s) => !s.url.includes("runId=")).length).toBe(1);

    // Rail Cards -> manual Watch Metrics -> repeat Rail Cards must switch back to Cards (M1).
    await userEvent.click(screen.getByTestId("mrp-rail-cards"));
    await expect.element(screen.getByTestId("mrp-cards-viewer")).toBeVisible();
    await userEvent.click(screen.getByTestId("mrp-tab-metrics"));
    await expect.element(screen.getByTestId("mrp-watch-metrics")).toBeVisible();
    await userEvent.click(screen.getByTestId("mrp-rail-cards"));
    await expect.element(screen.getByTestId("mrp-cards-viewer")).toBeVisible();
  });

  it("renders nothing and opens no stream when the workspace has no runs", async () => {
    const { FakeEventSource, instances } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const queries: Array<{ subPath: string; query: unknown }> = [];
    const client = createMrpClient(
      transportFor(
        { runs: [summary({ name: "root-only" })], configuredRoots: ["/runs"], envRoots: [] },
        { queries },
      ),
      "/work/plain-repo",
    );
    await using screen = await render(
      <div data-testid="rail-host">
        <MrpThreadRailCard client={client} onOpen={() => undefined} />
      </div>,
    );
    await vi.waitFor(() => expect(queries.length).toBeGreaterThan(0));
    await expect.element(screen.getByTestId("rail-host")).toBeEmptyDOMElement();
    expect(instances.length).toBe(0);
  });

  it("hides unrelated live runs on scoped rail card, opens zero SSE streams, and defaults panel to thread-matched run", async () => {
    const { FakeEventSource, instances } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const otherLive = summary({
      runId: "domstep-id",
      name: "domstep-lw-v5-s0",
      status: "live",
      inWorkspace: true,
      updatedAtMs: FIXED_NOW_MS,
    });
    const ownStopped = summary({
      runId: "ngpt-id",
      name: "nanogpt-pr438-s0",
      status: "idle",
      inWorkspace: true,
      latestStep: 751,
      latestMetrics: { loss: 3.649 },
      updatedAtMs: FIXED_NOW_MS - 60_000,
    });
    const queries: Array<{ subPath: string; query: unknown }> = [];
    const client = createMrpClient(
      transportFor(
        { runs: [otherLive, ownStopped], configuredRoots: ["/runs"], envRoots: [] },
        {
          queries,
          runCards: {
            runId: "ngpt-id",
            cardIds: { run_card_id: "pr438" },
            cards: { run: { max_steps: 2275 } },
            meta: null,
            paramCount: null,
            trainerState: null,
            optimizerAudit: null,
          },
          workspaceCards: { truncated: false, cards: [] },
        },
      ),
      "/work/model-lab",
    );

    await using emptyRail = await render(
      <div data-testid="empty-scoped-rail">
        <MrpThreadRailCard client={client} targetLayers={[]} onOpen={() => undefined} />
      </div>,
    );
    await vi.waitFor(() => expect(queries.length).toBeGreaterThan(0));
    await expect.element(emptyRail.getByTestId("empty-scoped-rail")).toBeEmptyDOMElement();
    // Scoped rail with zero matching runs opens zero SSE streams.
    expect(instances.length).toBe(0);

    await using unmatchedPanel = await render(<MrpThreadView client={client} targetLayers={[]} />);
    await expect.element(unmatchedPanel.getByTestId("mrp-thread-unmatched-state")).toBeVisible();
    await vi.waitFor(() => {
      expect(
        unmatchedPanel.getByTestId("mrp-run-domstep-lw-v5-s0").element().textContent,
      ).toContain("other thread");
    });

    const matchedLayers = [
      {
        threadId: "parent-thread",
        inherited: true,
        targets: [{ verb: "train" as const, runHint: "nanogpt-pr438-s0", cardHint: null }],
      },
    ];
    await using scoped = await render(
      <div>
        <MrpThreadRailCard client={client} targetLayers={matchedLayers} onOpen={() => undefined} />
        <MrpThreadView client={client} targetLayers={matchedLayers} preferredTab="cards" />
      </div>,
    );
    await expect
      .element(scoped.getByTestId("mrp-rail-header"))
      .toHaveTextContent("nanogpt-pr438-s0751/1k");
    await vi.waitFor(() => {
      expect(scoped.getByTestId("mrp-run-domstep-lw-v5-s0").element().textContent).toContain(
        "other thread",
      );
      expect(scoped.getByTestId("mrp-cards-progress-step").element().textContent).toContain(
        "751/1k",
      );
    });
  });

  it("polls live Cards, preserves prior data on transient poll failure, and stops polling when idle", async () => {
    using _timers = fakeTimers();
    let cardFetches = 0;
    let failNext = false;
    const client = createMrpClient(
      {
        fetchJson: <T,>(subPath: string): Promise<DevtoolsFetchResult<T>> => {
          if (subPath.endsWith("/cards") && subPath !== "/mrp/cards") {
            cardFetches += 1;
            if (failNext) {
              return Promise.resolve({
                ok: false,
                status: 500,
                data: null,
                error: "transient error",
              });
            }
            return Promise.resolve({
              ok: true,
              status: 200,
              data: {
                runId: "live-1",
                cardIds: { run_card_id: "card-v1" },
                cards: { run: { max_steps: 100 } },
                meta: null,
                paramCount: null,
                trainerState: null,
                optimizerAudit: null,
              } as T,
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            data: { truncated: false, cards: [] } as T,
          });
        },
        resolveStream: () =>
          Promise.resolve({ url: "http://env.test/sse", withCredentials: false }),
        refreshStreamAccess: () => undefined,
      },
      "/work/model-lab",
    );

    const { MrpCardsViewer } = await import("./MrpCardsViewer");
    const liveRun = summary({ runId: "live-1", status: "live", latestStep: 10, totalSteps: 100 });
    await using screen = await render(
      <MrpCardsViewer client={client} runId="live-1" run={liveRun} />,
    );
    await vi.waitFor(() => expect(cardFetches).toBe(1));
    await expect.element(screen.getByTestId("mrp-card-run")).toBeVisible();

    failNext = true;
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(cardFetches).toBe(2));
    // Prior card data stays rendered alongside the transient error notice.
    await expect.element(screen.getByTestId("mrp-card-run")).toBeVisible();
    await expect.element(screen.getByText("transient error")).toBeVisible();

    const idleRun = { ...liveRun, status: "idle" as const };
    await screen.rerender(<MrpCardsViewer client={client} runId="live-1" run={idleRun} />);
    const fetchesAfterIdle = cardFetches;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(cardFetches).toBe(fetchesAfterIdle);
  });
});

import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import "../../devtools/fleetDeck.css";
import { render } from "../../../test/render";
import type { DevtoolsFetchResult } from "../../devtools/devtoolsClient";
import { appendCapped } from "./mrpChartMath";
import { createMrpClient, type MrpTransport } from "./mrpClient";
import { MrpDetectedRuns, MrpPollIntervalPicker, MrpRunRootsEditor } from "./MrpSettingsControls";
import { MrpTrainingView } from "./MrpTrainingPanel";
import type { MrpMetricPoint, MrpRunSummary, MrpRunsResponse } from "./mrpTypes";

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

function transportFor(runsResponse: MrpRunsResponse): MrpTransport {
  return {
    fetchJson: <T,>(subPath: string): Promise<DevtoolsFetchResult<T>> =>
      Promise.resolve(
        subPath === "/mrp/runs"
          ? { ok: true, status: 200, data: runsResponse as T }
          : { ok: false, status: 404, data: null, error: "Not found" },
      ),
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

describe("MrpTrainingView", () => {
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
    await using screen = await render(<MrpTrainingView client={client} />, { container });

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

  it("shows the settings empty state when no run roots are configured", async () => {
    const { FakeEventSource } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const client = createMrpClient(transportFor({ runs: [], configuredRoots: [], envRoots: [] }));
    await using screen = await render(<MrpTrainingView client={client} />);
    await expect.element(screen.getByTestId("mrp-empty-state")).toBeVisible();
    await expect.element(screen.getByText("No run directories configured")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Open MRP settings" })).toBeVisible();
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

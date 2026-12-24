import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import type { DevtoolsFetchResult } from "../../devtools/devtoolsClient";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { createMrpClient, type MrpTransport } from "./mrpClient";
import { MrpThreadView } from "./MrpThreadPanel";
import { MrpTimelineWidgetCards } from "./MrpTimelineWidget";
import type { MrpTimelineTarget } from "./mrpTimelineCommand";
import type {
  MrpMetricPoint,
  MrpRunMetricsResponse,
  MrpRunSummary,
  MrpWorkspaceCardsResponse,
} from "./mrpTypes";

const FIXED_NOW_MS = 1_765_000_000_000;
const METRIC_KEYS = ["loss", "lr", "grad_norm"];

type FakeSource = EventTarget & {
  url: string;
  readyState: number;
  emit: (t: string, p: unknown) => void;
};

function fakeEventSourceClass() {
  const instances: Array<FakeSource> = [];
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
  const open = (perRun: boolean) =>
    instances.filter((s) => s.url.includes("runId=") === perRun && s.readyState !== 2);
  return { FakeEventSource, instances, open };
}

function summary(overrides: Partial<MrpRunSummary> = {}): MrpRunSummary {
  return {
    runId: "exp.run-a-abc123",
    name: "run-a",
    group: "exp",
    status: "live",
    updatedAtMs: FIXED_NOW_MS,
    sizeBytes: 1024,
    latestStep: 19,
    latestMetrics: { loss: 1.25, lr: 0.0003, ce: 1.1 },
    totalSteps: 1000,
    inWorkspace: true,
    cardIds: { model_card_id: "tiny-lm", run_card_id: "run-77" },
    ...overrides,
  };
}

function points(from: number, to: number): Array<MrpMetricPoint> {
  const out: Array<MrpMetricPoint> = [];
  for (let step = from; step < to; step += 1) {
    out.push({ step, metrics: { loss: 3 - step * 0.05, lr: 0.001, grad_norm: 1 + step * 0.01 } });
  }
  return out;
}

function snapshot(run: MrpRunSummary, count: number): MrpRunMetricsResponse {
  return {
    run,
    metricKeys: METRIC_KEYS,
    points: points(0, count),
    totalRows: count,
    downsampled: false,
  };
}

function transportFor(
  runs: ReadonlyArray<MrpRunSummary>,
  extra: {
    readonly metrics?: MrpRunMetricsResponse;
    readonly workspaceCards?: MrpWorkspaceCardsResponse;
    readonly paths?: Array<string>;
  } = {},
): MrpTransport {
  const byPath = (subPath: string): unknown =>
    subPath === "/mrp/runs"
      ? { runs, configuredRoots: [], envRoots: [] }
      : subPath === "/mrp/cards"
        ? extra.workspaceCards
        : subPath.endsWith("/metrics")
          ? extra.metrics
          : undefined;
  return {
    fetchJson: <T,>(subPath: string): Promise<DevtoolsFetchResult<T>> => {
      extra.paths?.push(subPath);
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

function pathD(testId: string): string | null {
  return document.querySelector(`[data-testid="${testId}"]`)?.getAttribute("d") ?? null;
}

function mrpSurface(threadRef: ReturnType<typeof scopeThreadRef>) {
  return selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  ).surfaces.find((s) => s.kind === "mrp");
}

const trainTarget: MrpTimelineTarget = {
  verb: "train",
  runHint: "runs/exp/run-a",
  cardHint: null,
};

describe("MrpTimelineWidgetCards", () => {
  it("streams a live train run inline and opens the sidebar on the matched run", async () => {
    const { FakeEventSource, open } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const threadRef = scopeThreadRef(EnvironmentId.make("env-mrp"), ThreadId.make("thread-live"));
    const client = createMrpClient(
      transportFor([summary({ runId: "other-run", name: "other", group: null }), summary()]),
      "/work/ml",
    );
    await using screen = await render(
      <MrpTimelineWidgetCards client={client} threadRef={threadRef} targets={[trainTarget]} />,
    );

    const card = screen.getByTestId("mrp-timeline-run");
    await expect.element(card).toMatchTextContent(/exp\/run-a/);
    await expect.element(card).toMatchTextContent(/mrp train/);
    await expect.element(card).toMatchTextContent(/model: tiny-lm/);
    await expect.element(screen.getByTestId("mrp-run-status-live")).toBeVisible();
    await expect
      .element(screen.getByTestId("mrp-timeline-metric-loss"))
      .toMatchTextContent(/Loss\W*1\.25/);
    await vi.waitFor(() => expect(open(true).length).toBe(1));
    const runStream = open(true)[0]!;
    expect(runStream.url).toContain("runId=exp.run-a-abc123");

    runStream.emit("snapshot", snapshot(summary(), 20));
    await expect.element(screen.getByTestId("mrp-chart-loss")).toBeVisible();
    await expect.element(screen.getByTestId("mrp-chart-lr")).toBeVisible();
    expect(document.querySelector('[data-testid="mrp-chart-grad_norm"]')).toBeNull();
    const before = pathD("mrp-line-raw-loss");
    expect(before).toMatch(/^M0\.0 /);

    runStream.emit("metrics_append", {
      type: "metrics_append",
      run: summary({ latestStep: 20, latestMetrics: { loss: 0.5 } }),
      points: [{ step: 20, metrics: { loss: 0.123, lr: 0.0009, grad_norm: 1 } }],
      metricKeys: METRIC_KEYS,
      totalRows: 21,
    });
    await expect
      .element(screen.getByTestId("mrp-timeline-step"))
      .toMatchTextContent(/step\W*20\/1k/);
    await expect.element(screen.getByTestId("mrp-chart-latest-loss")).toHaveTextContent("0.123");
    expect(pathD("mrp-line-raw-loss")).not.toBe(before);

    await userEvent.click(screen.getByTestId("mrp-timeline-watch"));
    expect(mrpSurface(threadRef)).toMatchObject({ runId: "exp.run-a-abc123", tab: "metrics" });
    await userEvent.click(screen.getByTestId("mrp-timeline-cards"));
    expect(mrpSurface(threadRef)).toMatchObject({ runId: "exp.run-a-abc123", tab: "cards" });

    await userEvent.click(screen.getByTestId("mrp-timeline-run-toggle"));
    await vi.waitFor(() => expect(open(true).length).toBe(0));
    expect(document.querySelector('[data-testid="mrp-chart-loss"]')).toBeNull();
  });

  it("shares one runs stream and one per-run stream with the thread panel", async () => {
    const { FakeEventSource, instances, open } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const threadRef = scopeThreadRef(EnvironmentId.make("env-mrp"), ThreadId.make("thread-share"));
    const client = createMrpClient(transportFor([summary()]), "/work/ml");
    await using screen = await render(
      <div>
        <MrpTimelineWidgetCards client={client} threadRef={threadRef} targets={[trainTarget]} />
        <MrpThreadView client={client} preferredRunId="exp.run-a-abc123" />
      </div>,
    );

    await expect.element(screen.getByTestId("mrp-thread-panel")).toBeVisible();
    await vi.waitFor(() => expect(open(true).length).toBe(1));
    open(true)[0]!.emit("snapshot", snapshot(summary(), 12));
    await expect.element(screen.getByTestId("mrp-latest-step")).toMatchTextContent(/step\W*19\b/);
    await vi.waitFor(() =>
      expect(document.querySelectorAll('[data-testid="mrp-chart-loss"]').length).toBe(2),
    );
    expect(open(false).length).toBe(1);
    expect(open(true).length).toBe(1);
    expect(instances.filter((s) => s.url.includes("runId=")).length).toBe(1);
    expect(client.activeSubscriptions()).toBeGreaterThanOrEqual(3);
  });

  it("loads a finished run once without opening a per-run stream", async () => {
    const { FakeEventSource, instances } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const threadRef = scopeThreadRef(EnvironmentId.make("env-mrp"), ThreadId.make("thread-done"));
    const done = summary({ status: "completed", latestStep: 999 });
    const paths: Array<string> = [];
    const client = createMrpClient(
      transportFor([done], { metrics: snapshot(done, 30), paths }),
      "/work/ml",
    );
    await using screen = await render(
      <MrpTimelineWidgetCards
        client={client}
        threadRef={threadRef}
        targets={[{ verb: "watch-metrics", runHint: "runs/exp/run-a", cardHint: null }]}
      />,
    );

    await expect.element(screen.getByTestId("mrp-timeline-run")).toMatchTextContent(/Completed/);
    await expect.element(screen.getByTestId("mrp-chart-loss")).toBeVisible();
    await expect
      .element(screen.getByTestId("mrp-timeline-run"))
      .toMatchTextContent(/watch-metrics/);
    expect(paths.filter((p) => p.endsWith("/metrics"))).toEqual([
      "/mrp/runs/exp.run-a-abc123/metrics",
    ]);
    expect(instances.filter((s) => s.url.includes("runId=")).length).toBe(0);
  });

  it("waits for an explicit run hint instead of showing an unrelated run", async () => {
    const { FakeEventSource } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const threadRef = scopeThreadRef(EnvironmentId.make("env-mrp"), ThreadId.make("thread-wait"));
    const client = createMrpClient(transportFor([summary()]), "/work/ml");
    await using screen = await render(
      <MrpTimelineWidgetCards
        client={client}
        threadRef={threadRef}
        targets={[{ verb: "train", runHint: "runs/exp/run-new", cardHint: null }]}
      />,
    );

    const waiting = screen.getByTestId("mrp-timeline-waiting");
    await expect.element(waiting).toMatchTextContent(/Waiting for metrics\.jsonl/);
    await expect.element(waiting).toMatchTextContent(/runs\/exp\/run-new/);
    expect(document.querySelector('[data-testid="mrp-timeline-run"]')).toBeNull();
    await userEvent.click(screen.getByTestId("mrp-timeline-open-sidebar"));
    expect(mrpSurface(threadRef)).toMatchObject({ tab: "metrics" });
  });

  it("does not hijack settled null-hint widgets with a later live run, but attaches on a live turn", async () => {
    const { FakeEventSource, instances } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const threadRef = scopeThreadRef(EnvironmentId.make("env-mrp"), ThreadId.make("thread-null"));
    const client = createMrpClient(transportFor([summary({ status: "live" })]), "/work/ml");

    await using settled = await render(
      <MrpTimelineWidgetCards
        client={client}
        threadRef={threadRef}
        targets={[{ verb: "train", runHint: null, cardHint: null }]}
        isLiveTurn={false}
      />,
    );
    await expect.element(settled.getByTestId("mrp-timeline-open-sidebar")).toBeVisible();
    expect(document.querySelector('[data-testid="mrp-timeline-run"]')).toBeNull();
    expect(instances.length).toBe(0);

    await using active = await render(
      <MrpTimelineWidgetCards
        client={client}
        threadRef={threadRef}
        targets={[{ verb: "train", runHint: null, cardHint: null }]}
        isLiveTurn
      />,
    );
    await expect.element(active.getByTestId("mrp-timeline-run")).toBeVisible();
    await vi.waitFor(() =>
      expect(instances.some((s) => s.url.includes("runId=exp.run-a-abc123"))).toBe(true),
    );
  });

  it("shows a matched-only sync target on its experiment variant and nothing when unmatched", async () => {
    const { FakeEventSource } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const threadRef = scopeThreadRef(EnvironmentId.make("env-mrp"), ThreadId.make("thread-sync"));
    const variant = summary({
      runId: "proj.exp_v2.variant_a-abc",
      name: "variant_a",
      group: "proj/exp_v2",
      latestMetrics: { fwd_loss: 0.42, rollout_loss: 0.9 },
    });
    const client = createMrpClient(transportFor([summary(), variant]), "/work/ml");
    const syncTarget: MrpTimelineTarget = {
      verb: "watch-metrics",
      runHint: "/storage/ml-repo/proj/runs/exp_v2",
      cardHint: null,
      onlyWhenMatched: true,
    };
    await using matched = await render(
      <MrpTimelineWidgetCards client={client} threadRef={threadRef} targets={[syncTarget]} />,
    );
    const card = matched.getByTestId("mrp-timeline-run");
    await expect.element(card).toMatchTextContent(/proj\/exp_v2\/variant_a/);
    await expect
      .element(matched.getByTestId("mrp-timeline-metric-fwd_loss"))
      .toMatchTextContent(/Fwd loss\W*0\.42/);
    await matched.unmount();

    const paths: Array<string> = [];
    const emptyClient = createMrpClient(transportFor([summary()], { paths }), "/work/other");
    await using unmatched = await render(
      <div data-testid="unmatched-host">
        <MrpTimelineWidgetCards
          client={emptyClient}
          threadRef={threadRef}
          targets={[{ ...syncTarget, runHint: "/storage/ml-repo/proj/runs/exp_v9" }]}
        />
      </div>,
    );
    await vi.waitFor(() => expect(paths).toContain("/mrp/runs"));
    await vi.waitFor(() => expect(emptyClient.activeSubscriptions()).toBeGreaterThan(0));
    const host = unmatched.getByTestId("unmatched-host").element();
    expect(host.childElementCount).toBe(0);
    expect(document.querySelector('[data-testid="mrp-timeline-waiting"]')).toBeNull();
  });

  it("previews the matching workspace card and opens the Cards tab", async () => {
    const { FakeEventSource } = fakeEventSourceClass();
    using _es = vi.spyOn(window, "EventSource").mockImplementation(FakeEventSource as never);
    const threadRef = scopeThreadRef(EnvironmentId.make("env-mrp"), ThreadId.make("thread-card"));
    const client = createMrpClient(
      transportFor([summary({ status: "idle" })], {
        workspaceCards: {
          truncated: false,
          cards: [
            {
              id: "cards/data.json",
              name: "data",
              group: null,
              relativePath: "cards/data.json",
              updatedAtMs: FIXED_NOW_MS,
              summary: null,
              inWorkspace: true,
              data: { dataset: "wiki" },
            },
            {
              id: "cards/model_card.json",
              name: "model_card",
              group: null,
              relativePath: "cards/model_card.json",
              updatedAtMs: FIXED_NOW_MS,
              summary: null,
              inWorkspace: true,
              data: { d_model: 512, n_layers: 8 },
            },
          ],
        },
      }),
      "/work/ml",
    );
    await using screen = await render(
      <MrpTimelineWidgetCards
        client={client}
        threadRef={threadRef}
        targets={[{ verb: "card", runHint: null, cardHint: "cards/model_card.json" }]}
      />,
    );

    const preview = screen.getByTestId("mrp-timeline-card-preview");
    await expect.element(preview).toMatchTextContent(/model_card/);
    await expect.element(preview).toMatchTextContent(/d_model\W*512/);
    expect(preview.element().textContent).not.toContain("wiki");
    await userEvent.click(screen.getByTestId("mrp-timeline-open-cards"));
    expect(mrpSurface(threadRef)).toEqual({
      id: "mrp",
      kind: "mrp",
      tab: "cards",
      requestSeq: 1,
    });
  });
});

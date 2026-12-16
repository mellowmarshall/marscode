import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMrpClient, type MrpTransport } from "./mrpClient";
import type { MrpRunMetricsResponse } from "./mrpTypes";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private readonly handlers = new Map<string, Array<(ev: MessageEvent<string>) => void>>();
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, handler: EventListener): void {
    const list = this.handlers.get(type) ?? [];
    list.push(handler as (ev: MessageEvent<string>) => void);
    this.handlers.set(type, list);
  }

  emit(type: string, data: unknown): void {
    const ev = { data: JSON.stringify(data) } as MessageEvent<string>;
    for (const handler of this.handlers.get(type) ?? []) handler(ev);
  }

  close(): void {
    this.closed = true;
  }
}

const SAMPLE_SNAPSHOT: MrpRunMetricsResponse = {
  run: {
    runId: "run-1",
    name: "run-1",
    group: null,
    status: "live",
    updatedAtMs: 1_765_843_200_000,
    sizeBytes: 1024,
    latestStep: 1,
    latestMetrics: { loss: 0.5 },
    totalSteps: 10,
  },
  points: [{ step: 1, metrics: { loss: 0.5 } }],
  metricKeys: ["loss"],
  totalRows: 1,
  downsampled: false,
};

describe("createMrpClient stream error probing", () => {
  const origEventSource = globalThis.EventSource;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    (globalThis as unknown as { EventSource: typeof FakeEventSource }).EventSource =
      FakeEventSource;
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { EventSource: typeof EventSource }).EventSource = origEventSource;
  });

  it("stops retrying and calls onMissing once on confirmed 404 missing run, clearing stale snapshot", async () => {
    const fetchJson = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      data: { error: "Run not found" },
      error: "Run not found",
    });
    const transport: MrpTransport = {
      fetchJson,
      resolveStream: async (subPath, query) => ({
        url: `http://127.0.0.1/api/devtools${subPath}?${new URLSearchParams(query).toString()}`,
        withCredentials: true,
      }),
      refreshStreamAccess: vi.fn(),
    };
    const client = createMrpClient(transport, "/repo/ws");
    const onMissing = vi.fn();
    const unsub = client.subscribeRunEvents("run-1", {
      onSnapshot: () => {},
      onAppend: () => {},
      onMissing,
    });
    await vi.advanceTimersByTimeAsync(10);
    const es = FakeEventSource.instances[0]!;
    es.emit("snapshot", SAMPLE_SNAPSHOT);
    es.onerror?.();
    await vi.advanceTimersByTimeAsync(10);

    expect(fetchJson).toHaveBeenCalledWith(
      "/mrp/runs/run-1/metrics",
      expect.objectContaining({ query: { workspace: "/repo/ws", maxPoints: "1" } }),
    );
    expect(onMissing).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    unsub();
  });

  it("stops retrying without calling onMissing on 404 plugin_disabled or 403, and retries on 500", async () => {
    const fetchJson = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        data: { ok: false, code: "plugin_disabled", plugin: "mrp" },
        error: 'Plugin "mrp" is disabled',
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        data: null,
        error: "Internal error",
      });
    const transport: MrpTransport = {
      fetchJson,
      resolveStream: async (subPath, query) => ({
        url: `http://127.0.0.1/api/devtools${subPath}?${new URLSearchParams(query).toString()}`,
        withCredentials: true,
      }),
      refreshStreamAccess: vi.fn(),
    };
    const client = createMrpClient(transport);
    const onMissingDisabled = vi.fn();
    const unsub1 = client.subscribeRunEvents("run-disabled", {
      onSnapshot: () => {},
      onAppend: () => {},
      onMissing: onMissingDisabled,
    });
    await vi.advanceTimersByTimeAsync(10);
    FakeEventSource.instances[0]!.onerror?.();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onMissingDisabled).not.toHaveBeenCalled();
    expect(FakeEventSource.instances).toHaveLength(1);
    unsub1();

    const unsub2 = client.subscribeRunEvents("run-transient", {
      onSnapshot: () => {},
      onAppend: () => {},
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(FakeEventSource.instances).toHaveLength(2);
    FakeEventSource.instances[1]!.onerror?.();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeEventSource.instances).toHaveLength(3);
    unsub2();
  });

  it("ignores a late 404 probe after unsubscribe", async () => {
    const probeDeferred: { resolve?: (value: unknown) => void } = {};
    const transport: MrpTransport = {
      fetchJson: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            probeDeferred.resolve = resolve;
          }),
      ),
      resolveStream: async (subPath, query) => ({
        url: `http://127.0.0.1/api/devtools${subPath}?${new URLSearchParams(query).toString()}`,
        withCredentials: true,
      }),
      refreshStreamAccess: vi.fn(),
    };
    const client = createMrpClient(transport);
    const onMissing = vi.fn();
    const unsub = client.subscribeRunEvents("run-late", {
      onSnapshot: () => {},
      onAppend: () => {},
      onMissing,
    });
    await vi.advanceTimersByTimeAsync(10);
    FakeEventSource.instances[0]!.onerror?.();
    unsub();
    probeDeferred.resolve?.({
      ok: false,
      status: 404,
      data: { error: "Run not found" },
      error: "not found",
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(onMissing).not.toHaveBeenCalled();
  });
});

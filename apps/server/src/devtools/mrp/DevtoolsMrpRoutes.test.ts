// oxlint-disable effecttsgo/node-builtin-import -- Real temp-dir HTTP + SSE tests for `/api/devtools/mrp/*` through the DevtoolsHttp handler.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import { makePluginStreamAbortGate } from "../../plugins/PluginGate.ts";
import * as ServerSettingsSvc from "../../serverSettings.ts";
import * as DevtoolsHttp from "../DevtoolsHttp.ts";
import { createSseLimiter } from "../DevtoolsHttpContext.ts";
import { GuardGrantBroker } from "../GuardGrantBroker.ts";
import * as JobRegistry from "../jobs/JobRegistry.ts";
import type { MrpRunMetricsResponse, MrpRunsResponse, MrpSseEvent } from "./MrpTypes.ts";

const cleanupDirs: Array<string> = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    NodeFS.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function mkTempDir(): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mrp-http-"));
  cleanupDirs.push(dir);
  return NodeFS.realpathSync(dir);
}

function row(step: number, loss: number): string {
  return `${JSON.stringify({ step, loss, lr: 0.0003 })}\n`;
}

function makeRun(root: string, rel: string, lines: string): string {
  const dir = NodePath.join(root, rel);
  NodeFS.mkdirSync(dir, { recursive: true });
  const metricsPath = NodePath.join(dir, "metrics.jsonl");
  NodeFS.writeFileSync(metricsPath, lines);
  return metricsPath;
}

function settingsWith(mrp: Partial<ServerSettings["plugins"]["mrp"]>): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    plugins: {
      ...DEFAULT_SERVER_SETTINGS.plugins,
      mrp: { ...DEFAULT_SERVER_SETTINGS.plugins.mrp, ...mrp },
    },
  };
}

function sseReader(res: Response) {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const next = async (): Promise<MrpSseEvent | "closed"> => {
    while (true) {
      const sep = buffer.indexOf("\n\n");
      if (sep !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const data = frame
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice(6);
        if (data) return JSON.parse(data) as MrpSseEvent;
        continue;
      }
      const chunk = await reader.read();
      if (chunk.done) return "closed";
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  return {
    next: () => Effect.promise(next),
    cancel: () => Effect.promise(() => reader.cancel()),
  };
}

/** Builds the real devtools handler with an in-memory settings service and a live `mrp` stream gate. */
const makeHarness = Effect.fn("DevtoolsMrpRoutes.test.makeHarness")(function* (
  initial: ServerSettings,
) {
  const ref = yield* Ref.make(initial);
  const pubsub = yield* PubSub.unbounded<ServerSettings>();
  const settingsService = {
    getSettings: Ref.get(ref),
    subscribeChanges: Effect.map(PubSub.subscribe(pubsub), Stream.fromSubscription),
  } as unknown as ServerSettingsSvc.ServerSettingsService["Service"];
  const mrpGate = yield* makePluginStreamAbortGate((s) => s.plugins.mrp.enabled).pipe(
    Effect.provideService(ServerSettingsSvc.ServerSettingsService, settingsService),
  );
  const registry = JobRegistry.makeJobRegistry({ enableShipBridge: false });
  yield* Effect.addFinalizer(() => Effect.promise(() => registry.dispose()));
  const handler = DevtoolsHttp.makeHandler(
    new GuardGrantBroker({}),
    registry,
    createSseLimiter(),
    undefined,
    undefined,
    undefined,
    undefined,
    mrpGate,
  );

  const get = (path: string, scopes?: ReadonlyArray<AuthEnvironmentScope>) => {
    const makeSession = () =>
      Effect.succeed({
        sessionId: "sess-mrp",
        subject: "owner",
        method: "browser-session-cookie" as const,
        scopes: scopes ?? [AuthOrchestrationReadScope, AuthDiagnosticsReadScope],
        issuedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    const layers = Layer.mergeAll(
      Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
        authenticateHttpRequest: makeSession,
        authenticateWebSocketUpgrade: makeSession,
      } as unknown as typeof EnvironmentAuth.EnvironmentAuth.Service),
      Layer.succeed(SessionStore.SessionStore, {
        cookieName: "t3_session",
        legacyCookieName: undefined,
        awaitInvalidation: () => Effect.never,
      } as unknown as typeof SessionStore.SessionStore.Service),
      Path.layer,
    );
    return handler.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request(`http://localhost/api/devtools${path}`)),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(ServerSettingsSvc.ServerSettingsService, settingsService),
      Effect.provide(layers),
      Effect.map((response) => HttpServerResponse.toWeb(response)),
      Effect.exit,
    );
  };

  const ok = (path: string) =>
    get(path).pipe(
      Effect.flatMap((exit) =>
        exit._tag === "Success" ? Effect.succeed(exit.value) : Effect.die(exit.cause),
      ),
    );
  const json = <T>(path: string) =>
    ok(path).pipe(
      Effect.flatMap((res) =>
        Effect.promise(async () => ({ status: res.status, body: (await res.json()) as T })),
      ),
    );
  const update = (next: ServerSettings) =>
    Ref.set(ref, next).pipe(Effect.andThen(PubSub.publish(pubsub, next)));
  return { get, ok, json, update };
});

describe("/api/devtools/mrp", () => {
  it.effect("lists runs, serves bounded metrics, validates run ids, and enforces scopes", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      let lines = "";
      for (let i = 0; i < 2200; i += 1) lines += row(i, 5 - i / 1000);
      makeRun(root, "proj/runs/run-1", lines);
      makeRun(root, "run-2", row(0, 1));
      const h = yield* makeHarness(settingsWith({ runRoots: [root, "relative"] }));

      const list = yield* h.json<MrpRunsResponse>("/mrp/runs");
      expect(list.status).toBe(200);
      expect(list.body.configuredRoots).toEqual([root]);
      expect(list.body.runs.map((r) => r.name).toSorted()).toEqual(["run-1", "run-2"]);
      const run1 = list.body.runs.find((r) => r.name === "run-1")!;
      expect(run1.group).toBe("proj");
      expect(run1.status).toBe("live");
      expect(run1.latestStep).toBe(2199);

      const metrics = yield* h.json<MrpRunMetricsResponse>(
        `/mrp/runs/${run1.runId}/metrics?maxPoints=500`,
      );
      expect(metrics.status).toBe(200);
      expect(metrics.body.totalRows).toBe(2200);
      expect(metrics.body.downsampled).toBe(true);
      expect(metrics.body.points.length).toBeLessThanOrEqual(500);
      expect(metrics.body.points[0]!.step).toBe(0);
      expect(metrics.body.points.at(-1)!.step).toBe(2199);
      expect(metrics.body.metricKeys).toEqual(["loss", "lr"]);

      expect((yield* h.ok("/mrp/runs/..%2F..%2Fetc/metrics")).status).toBe(400);
      expect((yield* h.ok("/mrp/runs/unknown-abc/metrics")).status).toBe(404);
      expect((yield* h.ok("/mrp/events?runId=bad%2Fid")).status).toBe(400);
      expect((yield* h.ok("/mrp/events?runId=unknown-abc")).status).toBe(404);

      for (const path of ["/mrp/runs", `/mrp/events?runId=${run1.runId}`]) {
        const denied = yield* h.get(path, [AuthOrchestrationReadScope]);
        expect(denied._tag, path).toBe("Failure");
        if (denied._tag === "Failure")
          expect(String(denied.cause)).toContain(AuthDiagnosticsReadScope);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("streams snapshot, live metrics_append, and run_reset over SSE", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      const metricsPath = makeRun(root, "run-live", row(0, 4) + row(1, 3.5));
      const h = yield* makeHarness(settingsWith({ runRoots: [root], pollIntervalMs: 250 }));
      const runId = (yield* h.json<MrpRunsResponse>("/mrp/runs")).body.runs[0]!.runId;

      const res = yield* h.ok(`/mrp/events?runId=${runId}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const sse = sseReader(res);

      const snapshot = yield* sse.next();
      if (snapshot === "closed" || snapshot.type !== "snapshot") throw new Error("no snapshot");
      expect(snapshot.points.map((p) => p.step)).toEqual([0, 1]);

      NodeFS.appendFileSync(metricsPath, row(2, 3.25) + '{"step":3,"loss":');
      const append = yield* sse.next();
      if (append === "closed" || append.type !== "metrics_append") throw new Error("no append");
      expect(append.points).toEqual([{ step: 2, metrics: { loss: 3.25, lr: 0.0003 } }]);
      expect(append.run.latestStep).toBe(2);
      expect(append.totalRows).toBe(3);

      NodeFS.appendFileSync(metricsPath, "3.0}\n");
      const completed = yield* sse.next();
      if (completed === "closed" || completed.type !== "metrics_append") {
        throw new Error("no row 3");
      }
      expect(completed.points).toEqual([{ step: 3, metrics: { loss: 3 } }]);

      NodeFS.writeFileSync(metricsPath, row(0, 9));
      const reset = yield* sse.next();
      if (reset === "closed" || reset.type !== "run_reset") throw new Error("no reset");
      expect(reset.points).toEqual([{ step: 0, metrics: { loss: 9, lr: 0.0003 } }]);
      expect(reset.totalRows).toBe(1);

      NodeFS.unlinkSync(metricsPath);
      const missing = yield* sse.next();
      if (missing === "closed" || missing.type !== "run_missing") throw new Error("no missing");
      expect(missing.runId).toBe(runId);

      NodeFS.writeFileSync(metricsPath, row(0, 7.5));
      const recovered = yield* sse.next();
      if (recovered === "closed" || recovered.type !== "run_reset") throw new Error("no recover");
      expect(recovered.points).toEqual([{ step: 0, metrics: { loss: 7.5, lr: 0.0003 } }]);
      yield* sse.cancel();
    }).pipe(Effect.scoped),
  );

  it.effect("streams runs_changed without a runId", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      makeRun(root, "run-a", row(0, 1));
      const h = yield* makeHarness(settingsWith({ runRoots: [root] }));
      const res = yield* h.ok("/mrp/events");
      expect(res.status).toBe(200);
      const sse = sseReader(res);
      const first = yield* sse.next();
      if (first === "closed" || first.type !== "runs_changed") throw new Error("no runs");
      expect(first.runs.map((r) => r.name)).toEqual(["run-a"]);

      makeRun(root, "run-b", row(0, 1));
      const second = yield* sse.next();
      if (second === "closed" || second.type !== "runs_changed") throw new Error("no update");
      expect(second.runs.map((r) => r.name).toSorted()).toEqual(["run-a", "run-b"]);

      const secondRoot = mkTempDir();
      makeRun(secondRoot, "run-c", row(0, 2));
      yield* h.update(settingsWith({ runRoots: [root, secondRoot] }));
      const third = yield* sse.next();
      if (third === "closed" || third.type !== "runs_changed") throw new Error("no root update");
      expect(third.runs.map((r) => r.name).toSorted()).toEqual(["run-a", "run-b", "run-c"]);
      yield* sse.cancel();
    }).pipe(Effect.scoped),
  );

  it.effect("returns plugin_disabled and closes open streams when mrp is turned off", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      makeRun(root, "run-a", row(0, 1));
      const enabled = settingsWith({ runRoots: [root] });
      const h = yield* makeHarness(enabled);
      const runId = (yield* h.json<MrpRunsResponse>("/mrp/runs")).body.runs[0]!.runId;
      const sse = sseReader(yield* h.ok(`/mrp/events?runId=${runId}`));
      const snapshot = yield* sse.next();
      expect(snapshot !== "closed" && snapshot.type).toBe("snapshot");

      yield* h.update(settingsWith({ runRoots: [root], enabled: false }));
      expect(yield* sse.next()).toBe("closed");

      for (const path of ["/mrp/runs", `/mrp/events?runId=${runId}`]) {
        const off = yield* h.json<{ code?: string; plugin?: string }>(path);
        expect(off.status, path).toBe(404);
        expect(off.body.code).toBe("plugin_disabled");
        expect(off.body.plugin).toBe("mrp");
      }

      yield* h.update(enabled);
      expect((yield* h.ok("/mrp/runs")).status).toBe(200);
    }).pipe(Effect.scoped),
  );
});

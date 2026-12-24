// oxlint-disable effecttsgo/node-builtin-import -- Real temp-dir HTTP + SSE tests for `/api/devtools/mrp/*` through the DevtoolsHttp handler.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as SessionStore from "../../auth/SessionStore.ts";
import { makePluginStreamAbortGate } from "../../plugins/PluginGate.ts";
import * as ServerSettingsSvc from "../../serverSettings.ts";
import * as DevtoolsHttp from "../DevtoolsHttp.ts";
import { createSseLimiter } from "../DevtoolsHttpContext.ts";
import { GuardGrantBroker } from "../GuardGrantBroker.ts";
import * as KnownWorkspaces from "../../workspace/KnownWorkspaces.ts";
import * as JobRegistry from "../jobs/JobRegistry.ts";
import type {
  MrpRunCardsResponse,
  MrpRunMetricsResponse,
  MrpRunsResponse,
  MrpSseEvent,
  MrpWorkspaceCardsResponse,
} from "./MrpTypes.ts";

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
  knownWorkspaceRoots: ReadonlyArray<string> | null = [],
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
    const workspaces =
      knownWorkspaceRoots === null
        ? Layer.empty
        : Layer.succeed(KnownWorkspaces.KnownWorkspaces, {
            contains: (realPath: string) =>
              Effect.succeed(
                knownWorkspaceRoots.some(
                  (r) => realPath === r || realPath.startsWith(`${r}${NodePath.sep}`),
                ),
              ),
            assertContains: (cwd: string) =>
              knownWorkspaceRoots.some((r) => cwd === r || cwd.startsWith(`${r}${NodePath.sep}`))
                ? Effect.void
                : Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd })),
          });
    return handler.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request(`http://localhost/api/devtools${path}`)),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(ServerSettingsSvc.ServerSettingsService, settingsService),
      Effect.provide(Layer.merge(layers, workspaces)),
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

  it.effect("streams metrics_append then run_reset when the file is atomically replaced", () =>
    Effect.gen(function* () {
      const root = mkTempDir();
      const metricsPath = makeRun(root, "proj/runs/exp_v2/variant_a", row(0, 4));
      const h = yield* makeHarness(settingsWith({ runRoots: [root], pollIntervalMs: 250 }));
      const listed = (yield* h.json<MrpRunsResponse>("/mrp/runs")).body.runs[0]!;
      expect([listed.group, listed.name]).toEqual(["proj/exp_v2", "variant_a"]);

      const sse = sseReader(yield* h.ok(`/mrp/events?runId=${listed.runId}`));
      const snapshot = yield* sse.next();
      if (snapshot === "closed" || snapshot.type !== "snapshot") throw new Error("no snapshot");
      expect(snapshot.points.map((p) => p.step)).toEqual([0]);

      NodeFS.appendFileSync(metricsPath, row(1, 3.5) + row(2, 3));
      const append = yield* sse.next();
      if (append === "closed" || append.type !== "metrics_append") throw new Error("no append");
      expect(append.points.map((p) => p.step)).toEqual([1, 2]);
      expect(append.totalRows).toBe(3);

      const tmp = `${metricsPath}.tmp`;
      NodeFS.writeFileSync(tmp, row(0, 8) + row(1, 7) + row(2, 6) + row(3, 5));
      NodeFS.renameSync(tmp, metricsPath);
      const reset = yield* sse.next();
      if (reset === "closed" || reset.type !== "run_reset") throw new Error("no reset");
      expect(reset.points.map((p) => p.metrics.loss)).toEqual([8, 7, 6, 5]);
      expect(reset.totalRows).toBe(4);

      NodeFS.appendFileSync(metricsPath, row(4, 4.5));
      const after = yield* sse.next();
      if (after === "closed" || after.type !== "metrics_append") throw new Error("no re-append");
      expect(after.points).toEqual([{ step: 4, metrics: { loss: 4.5, lr: 0.0003 } }]);
      expect(after.totalRows).toBe(5);
      yield* sse.cancel();
    }).pipe(Effect.scoped),
  );

  it.effect("orders live and newest runs first and tags companion repo roots", () =>
    Effect.gen(function* () {
      const base = mkTempDir();
      const workspace = NodePath.join(base, "src", "ml-repo");
      const companion = NodePath.join(base, "storage", "ml-repo");
      const unrelated = NodePath.join(base, "storage", "other-repo");
      const old = 1_577_836_800;
      const wsPath = makeRun(workspace, "runs/ws-old", row(0, 2));
      NodeFS.utimesSync(wsPath, old, old);
      const idlePath = makeRun(companion, "proj/runs/exp_v2/variant_a", row(0, 3));
      NodeFS.utimesSync(idlePath, old + 60, old + 60);
      makeRun(unrelated, "runs/other-live", row(0, 1));
      makeRun(companion, "proj/runs/exp_v2/variant_b", row(0, 3));
      const h = yield* makeHarness(settingsWith({ runRoots: [companion, unrelated] }), [workspace]);

      const ws = `workspace=${encodeURIComponent(workspace)}`;
      const runs = (yield* h.json<MrpRunsResponse>(`/mrp/runs?${ws}`)).body.runs;
      expect(runs.map((r) => [r.name, r.status, r.inWorkspace ?? false])).toEqual([
        ["variant_b", "live", true],
        ["other-live", "live", false],
        ["variant_a", "idle", true],
        ["ws-old", "idle", true],
      ]);
      expect(runs[0]!.group).toBe("proj/exp_v2");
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

  it.effect("scopes discovery to a validated ?workspace= and refuses unknown workspaces", () =>
    Effect.gen(function* () {
      const workspace = mkTempDir();
      const configured = mkTempDir();
      makeRun(workspace, "runs/ws-direct", row(0, 2));
      makeRun(workspace, "projects/lm/runs/ws-nested", row(0, 3));
      const cfgPath = makeRun(configured, "cfg-run", row(0, 1));
      NodeFS.utimesSync(cfgPath, 1_577_836_800, 1_577_836_800);
      const outside = mkTempDir();
      const h = yield* makeHarness(settingsWith({ runRoots: [configured] }), [workspace]);

      const scoped = yield* h.json<MrpRunsResponse>(
        `/mrp/runs?workspace=${encodeURIComponent(workspace)}`,
      );
      expect(scoped.status).toBe(200);
      expect(
        scoped.body.runs
          .map((r) => r.name)
          .slice(0, 2)
          .toSorted(),
      ).toEqual(["ws-direct", "ws-nested"]);
      expect(scoped.body.runs.at(-1)!.name).toBe("cfg-run");
      expect(scoped.body.runs.at(-1)!.inWorkspace).toBeUndefined();
      const nested = scoped.body.runs.find((r) => r.name === "ws-nested")!;
      expect(nested.inWorkspace).toBe(true);
      expect(nested.group).toBe("lm");
      expect(JSON.stringify(scoped.body.runs)).not.toContain(workspace);

      const unscoped = yield* h.json<MrpRunsResponse>("/mrp/runs");
      expect(unscoped.body.runs.map((r) => r.name)).toEqual(["cfg-run"]);

      const ws = `workspace=${encodeURIComponent(workspace)}`;
      const metrics = yield* h.json<MrpRunMetricsResponse>(
        `/mrp/runs/${nested.runId}/metrics?${ws}`,
      );
      expect(metrics.status).toBe(200);
      expect(metrics.body.points).toEqual([{ step: 0, metrics: { loss: 3, lr: 0.0003 } }]);
      expect((yield* h.ok(`/mrp/runs/${nested.runId}/metrics`)).status).toBe(404);

      const runsSse = sseReader(yield* h.ok(`/mrp/events?${ws}`));
      const first = yield* runsSse.next();
      if (first === "closed" || first.type !== "runs_changed") throw new Error("no runs");
      expect(first.runs.filter((r) => r.inWorkspace).length).toBe(2);
      yield* runsSse.cancel();
      const runSse = sseReader(yield* h.ok(`/mrp/events?runId=${nested.runId}&${ws}`));
      const snap = yield* runSse.next();
      expect(snap !== "closed" && snap.type).toBe("snapshot");
      yield* runSse.cancel();

      const denied = `workspace=${encodeURIComponent(outside)}`;
      for (const path of [
        `/mrp/runs?${denied}`,
        `/mrp/cards?${denied}`,
        `/mrp/runs/${nested.runId}/cards?${denied}`,
        `/mrp/events?${denied}`,
      ]) {
        expect((yield* h.ok(path)).status, path).toBe(403);
      }
      expect((yield* h.ok("/mrp/runs?workspace=relative%2Fdir")).status).toBe(400);

      const noRegistry = yield* makeHarness(settingsWith({ runRoots: [configured] }), null);
      expect((yield* noRegistry.ok(`/mrp/runs?${ws}`)).status).toBe(503);
      expect((yield* noRegistry.ok(`/mrp/events?${ws}`)).status).toBe(503);
      expect((yield* noRegistry.ok("/mrp/runs")).status).toBe(200);
    }).pipe(Effect.scoped),
  );

  it.effect("serves run cards and workspace cards without paths, symlinks, or oversize files", () =>
    Effect.gen(function* () {
      const workspace = mkTempDir();
      const secret = mkTempDir();
      makeRun(workspace, "runs/carded", row(0, 2));
      const runDir = NodePath.join(workspace, "runs", "carded");
      const write = (path: string, value: unknown) => {
        NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
        NodeFS.writeFileSync(path, JSON.stringify(value));
      };
      write(NodePath.join(runDir, "run_manifest.json"), {
        run_id: "carded-001",
        command: "python train.py --cfg tiny",
        created_utc: "2026-12-01T00:00:00Z",
        repo_sha: "abc1234",
        repo_dirty: false,
        init_mode: "scratch",
        schema_version: 3,
        cards_fingerprint: "fp-42",
        toolchain: { torch: "2.9.0" },
        card_ids: { model_card_id: "tiny-lm-v2", run_card_id: "run-77", bogus: 5 },
        cards: { model: { d_model: 512, n_layers: 8 }, data: { tokens: 1_000_000 } },
      });
      write(NodePath.join(runDir, "param_count.json"), {
        total: 52_000_000,
        nonembed: 40_000_000,
        embeddings: 12_000_000,
        by_component: { attn: 20_000_000, mlp: 20_000_000, note: "x" },
      });
      write(NodePath.join(runDir, "trainer_state.json"), {
        global_step: 120,
        max_steps: 1000,
        epoch: 0.5,
        eval_steps: 50,
        best_metric: 2.1,
        best_global_step: 100,
        best_model_checkpoint: "checkpoint-100",
        log_history: Array.from({ length: 2000 }, (_, i) => ({ step: i, loss: 3 })),
      });
      NodeFS.writeFileSync(
        NodePath.join(runDir, "optimizer_audit.json"),
        JSON.stringify({ pad: "x".repeat(300 * 1024) }),
      );
      write(NodePath.join(secret, "leak.json"), { secret: true });

      write(NodePath.join(workspace, "cards", "model_tiny.json"), {
        description: "Tiny LM model card",
        d_model: 512,
      });
      write(NodePath.join(workspace, "cards", "data", "corpus.json"), { title: "Corpus v1" });
      write(NodePath.join(workspace, "projects", "lm", "cards", "run_base.json"), { lr: 3e-4 });
      write(NodePath.join(workspace, "cards", "a", "b", "too_deep.json"), { deep: true });
      NodeFS.writeFileSync(
        NodePath.join(workspace, "cards", "huge.json"),
        JSON.stringify({ pad: "x".repeat(300 * 1024) }),
      );
      NodeFS.symlinkSync(
        NodePath.join(secret, "leak.json"),
        NodePath.join(workspace, "cards", "link.json"),
      );
      NodeFS.symlinkSync(secret, NodePath.join(workspace, "cards", "linkdir"));

      makeRun(workspace, "runs/model-carded", row(0, 2));
      write(NodePath.join(workspace, "runs", "model-carded", "run_manifest.json"), {
        cards: { model: { param_count: 7_000_000, nonembed_params: 5_000_000, embeddings: 2e6 } },
      });

      const h = yield* makeHarness(settingsWith({ runRoots: [] }), [workspace]);
      const ws = `workspace=${encodeURIComponent(workspace)}`;
      const runs = yield* h.json<MrpRunsResponse>(`/mrp/runs?${ws}`);
      const run = runs.body.runs.find((r) => r.name === "carded")!;
      expect(run.cardIds).toEqual({ model_card_id: "tiny-lm-v2", run_card_id: "run-77" });

      const cards = yield* h.json<MrpRunCardsResponse>(`/mrp/runs/${run.runId}/cards?${ws}`);
      expect(cards.status).toBe(200);
      expect(cards.body.cardIds.model_card_id).toBe("tiny-lm-v2");
      expect(Object.keys(cards.body.cards)).toEqual(["model", "data"]);
      expect(cards.body.meta).toMatchObject({
        runId: "carded-001",
        repoSha: "abc1234",
        repoDirty: false,
        schemaVersion: 3,
        cardsFingerprint: "fp-42",
        toolchain: { torch: "2.9.0" },
      });
      expect(cards.body.paramCount).toEqual({
        total: 52_000_000,
        nonembed: 40_000_000,
        embeddings: 12_000_000,
        byComponent: { attn: 20_000_000, mlp: 20_000_000 },
      });
      expect(cards.body.trainerState).toEqual({
        globalStep: 120,
        maxSteps: 1000,
        epoch: 0.5,
        evalSteps: 50,
        bestMetric: 2.1,
        bestGlobalStep: 100,
        bestModelCheckpoint: "checkpoint-100",
      });
      expect(JSON.stringify(cards.body)).not.toContain("log_history");
      expect(cards.body.optimizerAudit).toBeNull();
      expect((yield* h.ok(`/mrp/runs/unknown-abc/cards?${ws}`)).status).toBe(404);
      expect((yield* h.ok(`/mrp/runs/..%2Fx/cards?${ws}`)).status).toBe(400);

      const wsCards = yield* h.json<MrpWorkspaceCardsResponse>(`/mrp/cards?${ws}`);
      expect(wsCards.status).toBe(200);
      expect(wsCards.body.cards.map((c) => c.relativePath)).toEqual([
        "cards/model_tiny.json",
        "cards/data/corpus.json",
        "projects/lm/cards/run_base.json",
      ]);
      const model = wsCards.body.cards.find((c) => c.name === "model_tiny")!;
      expect(model.summary).toBe("Tiny LM model card");
      expect(model.inWorkspace).toBe(true);
      expect(model.data).toEqual({ description: "Tiny LM model card", d_model: 512 });
      expect(wsCards.body.cards.find((c) => c.name === "run_base")!.group).toBe("lm");
      const serialized = JSON.stringify(wsCards.body);
      expect(serialized).not.toContain(workspace);
      expect(serialized).not.toContain("secret");

      const modelCarded = runs.body.runs.find((r) => r.name === "model-carded")!;
      const fallback = yield* h.json<MrpRunCardsResponse>(
        `/mrp/runs/${modelCarded.runId}/cards?${ws}`,
      );
      expect(fallback.body.paramCount).toEqual({
        total: 7_000_000,
        nonembed: 5_000_000,
        embeddings: 2_000_000,
        byComponent: {},
      });
    }).pipe(Effect.scoped),
  );
});

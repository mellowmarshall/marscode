// oxlint-disable effecttsgo/node-builtin-import -- the suite seeds and grows real
// transcript trees on disk, outside the service's Effect FileSystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  UsageDay,
  UsageReadError,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as CodexSampleUsage from "./CodexSampleUsage.ts";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import { totalTokens, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as UsageService from "./UsageService.ts";
import { DESKTOP_HOST_SCOPE_ENV, physicalSourceIdOf } from "./usageTranscriptReader.ts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import { grokUsageFormat } from "./grokTranscriptUsage.ts";
import { makeScanCacheWriter, SCAN_CACHE_FILE_NAME } from "./usageScanCache.ts";
import { USAGE_SQLITE_INDEX_FILE, UsageSqliteIndex } from "./usageSqliteIndex.ts";
import { BUILT_IN_USAGE_DRIVERS } from "../provider/builtInDrivers.ts";

const testTranscriptFormats = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
    driver.usage?.kind === "transcripts"
      ? [[driver.usage.provider, driver.usage.format] as const]
      : [],
  ),
);
testTranscriptFormats.set("grok", grokUsageFormat);

async function exportSqliteCacheAsJson(stateDir: string): Promise<string> {
  const index = new UsageSqliteIndex(stateDir);
  try {
    const files = new Map(
      index
        .loadFilesRange(testTranscriptFormats, -Infinity, Infinity)
        .map((f) => [f.path, f.entry]),
    );
    const meta = index.loadMeta();
    return [...makeScanCacheWriter()(files, meta)].join("");
  } finally {
    index.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      await NodeFSP.rm(NodePath.join(stateDir, `${USAGE_SQLITE_INDEX_FILE}${suffix}`), {
        force: true,
      });
    }
  }
}

const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJsonString = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

function claudeLine(
  id: number,
  outputTokens: number,
  model = "claude-fable-5",
  sessionId = "session-1",
): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: `req_${id}`,
    sessionId,
    message: {
      id: `msg_${id}`,
      model,
      usage: { input_tokens: 10, output_tokens: outputTokens },
    },
  })}\n`;
}

/** One content-block line of message `msg_1`; Claude Code writes several per message. */
function claudeCopy(usage: Readonly<Record<string, unknown>>): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: "req_1",
    sessionId: "session-1",
    message: { id: "msg_1", model: "claude-fable-5", usage },
  })}\n`;
}

// A subagent message: its stream-start copy, then its final copy.
const PARTIAL_USAGE = {
  input_tokens: 2,
  cache_creation_input_tokens: 1097,
  cache_read_input_tokens: 67934,
  output_tokens: 3,
};
const COMPLETE_USAGE = {
  ...PARTIAL_USAGE,
  output_tokens: 264,
  output_tokens_details: { thinking_tokens: 120 },
};
const COPY_RATES = {
  "claude-fable-5": {
    input_cost_per_token: 1e-5,
    output_cost_per_token: 5e-5,
    cache_read_input_token_cost: 1e-6,
    cache_creation_input_token_cost: 1.25e-5,
  },
};
const COMPLETE_COST_USD = 2 * 1e-5 + 67934 * 1e-6 + 1097 * 1.25e-5 + 264 * 5e-5;
const COMPLETE_TOTALS = {
  uncachedInputTokens: 2,
  cachedInputTokens: 67934,
  cacheCreationTokens: 1097,
  outputTokens: 264,
  reasoningTokens: 120,
};

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};

const HOURLY: UsageSummaryInput = {
  ...WINDOW,
  resolution: "hour",
  sinceTime: "2026-08-01T09:00:00Z",
  untilTime: "2026-08-01T11:00:00Z",
};

const setup = Effect.gen(function* () {
  const home = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-service-test-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );
  const transcriptDir = NodePath.join(home, "claude", "projects", "proj");
  yield* Effect.promise(() => NodeFSP.mkdir(transcriptDir, { recursive: true }));
  return {
    home,
    transcript: NodePath.join(transcriptDir, "session.jsonl"),
    settings: {
      providerInstances: {
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { homePath: NodePath.join(home, "claude") },
        },
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { homePath: NodePath.join(home, "codex") },
        },
      },
    },
  };
});

const writeAntigravityStep = async (conversations: string) => {
  await NodeFSP.mkdir(conversations, { recursive: true });
  const db = new NodeSqlite.DatabaseSync(NodePath.join(conversations, "profile.db"));
  try {
    db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
    const metadata = new Uint8Array([
      0x4a,
      4,
      0x10,
      100,
      0x18,
      7,
      ...Buffer.from("420608a087b7d306", "hex"),
    ]);
    db.prepare("INSERT INTO steps VALUES (?, ?)").run(0, metadata);
  } finally {
    db.close();
  }
};

const layerCursorUsageAccounts = <E, R>(
  reader: Layer.Layer<CursorAccountReader.CursorAccountReader, E, R>,
) => Layer.fresh(CursorUsageAccounts.layer).pipe(Layer.provide(reader));

const makeWithCursor = (read: CursorAccountReader.CursorAccountReader["Service"]["read"]) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      layerCursorUsageAccounts(Layer.succeed(CursorAccountReader.CursorAccountReader, { read })),
    );
    const accounts = Context.get(context, CursorUsageAccounts.CursorUsageAccounts);
    const service = yield* UsageService.make.pipe(Effect.provideContext(context));
    return {
      ...service,
      awaitPersisted: Effect.andThen(service.awaitPersisted, accounts.awaitPersisted),
    };
  });

const withDefaultInstances = <S extends { readonly providerInstances: object }>(
  settings: S,
  ...drivers: ReadonlyArray<string>
): S => ({
  ...settings,
  providerInstances: {
    ...Object.fromEntries(
      drivers.map((driver) => [
        ProviderInstanceId.make(driver),
        { driver: ProviderDriverKind.make(driver) },
      ]),
    ),
    ...settings.providerInstances,
  },
});

const layerService = (input: {
  readonly prefix: string;
  readonly home: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly onRatesFetch?: (request: HttpClientRequest.HttpClientRequest) => void;
  readonly ratesDocument?: unknown;
  readonly ratesStatus?: () => number;
  readonly ratesResponse?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<Response, HttpClientError.HttpClientError>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly hostname?: string;
  readonly secretStore?: Partial<ServerSecretStore.ServerSecretStore["Service"]>;
  readonly museUsageHome?: MuseUsageHome.MuseUsageHome["Service"];
}) =>
  layerCursorUsageAccounts(CursorAccountReader.layer).pipe(
    Layer.provideMerge(AntigravityUsage.layer),
    Layer.provideMerge(
      Layer.succeed(
        MuseUsageHome.MuseUsageHome,
        input.museUsageHome ??
          MuseUsageHome.MuseUsageHome.of({
            resolve: () => Effect.succeedSome(undefined),
          }),
      ),
    ),
    Layer.provideMerge(ProviderHostLive.layer),
    Layer.provideMerge(CodexUsageHistory.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
    Layer.provideMerge(
      BackgroundPolicy.layer.pipe(
        Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
      ),
    ),
    Layer.provideMerge(
      input.secretStore
        ? Layer.effect(
            ServerSecretStore.ServerSecretStore,
            Effect.map(ServerSecretStore.ServerSecretStore, (base) =>
              ServerSecretStore.ServerSecretStore.of({
                ...base,
                ...input.secretStore,
              }),
            ),
          ).pipe(Layer.provide(ServerSecretStore.layer))
        : ServerSecretStore.layer,
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), NodePath.join(input.home, input.prefix)),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, input.platform ?? "linux")),
    Layer.provideMerge(Layer.succeed(HostProcess.Hostname, input.hostname ?? "usage-test-host")),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, input.home)),
    Layer.provideMerge(ServerSettings.layerTest(input.settings)),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.suspend(() => {
            input.onRatesFetch?.(request);
            const response = input.ratesResponse
              ? input.ratesResponse(request)
              : Effect.succeed(
                  Response.json(input.ratesDocument ?? {}, {
                    status: input.ratesStatus?.() ?? 200,
                  }),
                );
            return response.pipe(
              Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
            );
          }),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(HostProcess.Environment, {
        HOME: input.home,
        GROK_HOME: NodePath.join(input.home, "grok"),
        PI_CODING_AGENT_DIR: NodePath.join(input.home, "pi"),
        OPENCODE_DATA_DIR: NodePath.join(input.home, "opencode"),
        ANTIGRAVITY_DATA_DIR: NodePath.join(input.home, "antigravity"),
        XDG_CONFIG_HOME: NodePath.join(input.home, "config"),
        APPDATA: NodePath.join(input.home, "config"),
        ...input.environment,
      }),
    ),
  );

const BEFORE_NARROW_WINDOW = Date.parse("2026-08-01T10:00:00Z") / 1000;
const NARROW_WINDOW_MTIME = Date.parse("2026-09-01T10:00:00Z") / 1000;
const NARROW_WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-09-01"),
  untilDay: UsageDay.make("2026-09-02"),
};

/** Records the transcripts the reader opens; `beforeRead` can hold a read while a test acts. */
const watchTranscripts = (beforeRead?: (name: string) => Promise<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      // The reader opens files through node:fs/promises, whose ESM exports follow this object.
      const fsPromises: { open: typeof NodeFSP.open } = NodeModule.createRequire(import.meta.url)(
        "node:fs/promises",
      );
      const { open } = fsPromises;
      const watch = {
        opened: [] as Array<{ name: string; reads: number }>,
        openNow: 0,
        peakOpen: 0,
        restore: () => {
          fsPromises.open = open;
          NodeModule.syncBuiltinESMExports();
        },
      };
      fsPromises.open = async (path, ...rest) => {
        const handle = await open(path, ...rest);
        const name = NodePath.basename(String(path));
        if (!name.endsWith(".jsonl")) return handle;
        const file = { name, reads: 0 };
        watch.opened.push(file);
        watch.openNow += 1;
        watch.peakOpen = Math.max(watch.peakOpen, watch.openNow);
        const read = handle.read.bind(handle);
        const close = handle.close.bind(handle);
        return Object.assign(handle, {
          read: async (...args: Parameters<typeof read>) => {
            file.reads += 1;
            await beforeRead?.(name);
            return read(...args);
          },
          close: async () => {
            await close();
            watch.openNow -= 1;
          },
        });
      };
      NodeModule.syncBuiltinESMExports();
      return watch;
    }),
    ({ restore }) => Effect.sync(restore),
  );

function totalOutputTokens(summary: { buckets: readonly { totals: { outputTokens: number } }[] }) {
  return summary.buckets.reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);
}

const CURSOR_NOW = Date.parse("2026-08-02T12:00:00Z");
const HOUR_MS = 60 * 60 * 1000;

function makeFakeCursor() {
  const state = {
    accountKey: "account-a",
    events: [] as { readonly timestampMs: number; readonly outputTokens: number }[],
    error: null as string | null,
    gate: undefined as Deferred.Deferred<void> | undefined,
    started: undefined as Deferred.Deferred<void> | undefined,
    calls: [] as { readonly sinceMs: number; readonly untilMs: number }[],
    credentials: [] as unknown[],
  };
  const read = (credential: unknown, sinceMs: number, untilMs: number) =>
    Effect.gen(function* () {
      state.calls.push({ sinceMs, untilMs });
      if (state.started !== undefined) yield* Deferred.succeed(state.started, undefined);
      state.credentials.push(credential);
      if (state.gate !== undefined) yield* Deferred.await(state.gate);
      const { accountKey, error } = state;
      if (error !== null) return { accountKey, records: [], missing: false, error };
      const occurrences = new Map<string, number>();
      const records = state.events
        .filter(({ timestampMs }) => timestampMs >= sinceMs && timestampMs <= untilMs)
        .map(({ timestampMs, outputTokens }): UsageRecord => {
          const key = `${timestampMs}:${outputTokens}`;
          const occurrence = occurrences.get(key) ?? 0;
          occurrences.set(key, occurrence + 1);
          return {
            provider: "cursor",
            timestampMs,
            model: "claude-fable-5",
            sessionId: "conversation-1",
            totals: {
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens,
              reasoningTokens: 0,
            },
            reportedCostUsd: null,
            speed: "standard",
            dedupeKey: `cursor-account:${accountKey}:${key}:${occurrence}`,
          };
        });
      return { accountKey, records, missing: false, error: null };
    });
  return { state, read };
}

function cursorSource(summary: { readonly sources: readonly UsageSource[] }) {
  return summary.sources.find((source) => source.fingerprint.provider === "cursor");
}

function cursorSources(summary: { readonly sources: readonly UsageSource[] }) {
  return summary.sources.filter((source) => source.fingerprint.provider === "cursor");
}

const seedCodexHistory = (input: {
  id: string;
  nativeTurnId?: string;
  sessionId?: string;
  model?: string;
  options?: readonly { id: string; value: string | boolean }[];
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { id } = input;
    const selection = {
      instanceId: "codex",
      model: input.model ?? "gpt-6-astra",
      options: input.options ?? [{ id: "serviceTier", value: "priority" }],
    };
    const run = {
      id: `run-${id}`,
      activeAttemptId: `attempt-${id}`,
      status: "running",
      modelSelection: selection,
    };
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({
      attempt_id: run.activeAttemptId,
      thread_id: `thread-${id}`,
      run_id: run.id,
      attempt_ordinal: 1,
      root_node_id: `node-${id}`,
      provider: "codex",
      provider_thread_id: `provider-thread-${id}`,
      provider_turn_id: `turn-${id}`,
      status: "completed",
      payload_json: encodeUnknownJsonString({ nativeThreadId: input.sessionId ?? "session" }),
    })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
      provider_turn_id: `turn-${id}`,
      thread_id: `thread-${id}`,
      provider_thread_id: `provider-thread-${id}`,
      node_id: `node-${id}`,
      run_attempt_id: run.activeAttemptId,
      ordinal: 1,
      status: "completed",
      payload_json: encodeUnknownJsonString({
        nativeTurnRef: { driver: "codex", nativeId: input.nativeTurnId ?? id, strength: "strong" },
      }),
    })}`;
    const changedSelection = {
      ...selection,
      options: [{ id: "serviceTier", value: "ultrafast" }],
    };
    // These selections disagree so reading the current projection or the wrong event is visible.
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
      run_id: run.id,
      thread_id: `thread-${id}`,
      ordinal: 1,
      provider: "codex",
      provider_thread_id: `provider-thread-${id}`,
      status: "completed",
      requested_at: "2026-08-01T10:00:00Z",
      payload_json: encodeUnknownJsonString({
        ...run,
        status: "completed",
        modelSelection: { ...selection, options: [] },
      }),
    })}`;
    for (const [index, payload] of [
      { ...run, activeAttemptId: "earlier-attempt", modelSelection: changedSelection },
      { ...run, status: "queued", modelSelection: changedSelection },
      run,
      { ...run, modelSelection: changedSelection },
    ].entries()) {
      yield* sql`INSERT INTO orchestration_events ${sql.insert({
        event_id: `event-${id}-${index}`,
        aggregate_kind: "thread",
        stream_id: `thread-${id}`,
        stream_version: index + 1,
        event_type: "run.updated",
        occurred_at: "2026-08-01T10:00:00Z",
        actor_kind: "system",
        metadata_json: "{}",
        application_event_version: 2,
        payload_json: encodeUnknownJsonString(payload),
      })}`;
    }
  });

/** A finished Grok Build turn with 1M input tokens. */
const seedCursorTurn = (input: {
  readonly id: string;
  readonly sessionId: string;
  readonly startedAtMs: number;
  readonly outputTokens: number;
  readonly instanceId?: string;
  readonly deleted?: boolean;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { id, instanceId = "cursor" } = input;
    const at = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
    const owner = {
      thread_id: `thread-${id}`,
      provider: instanceId,
      provider_instance_id: instanceId,
    };
    const providerThreadId = `provider-thread-${id}`;
    const run = {
      id: `run-${id}`,
      activeAttemptId: `attempt-${id}`,
      status: "running",
      modelSelection: { instanceId, model: "grok-4.7" },
    };
    yield* sql`INSERT INTO orchestration_v2_projection_provider_threads ${sql.insert({
      ...owner,
      provider_thread_id: providerThreadId,
      driver: "cursor",
      status: "idle",
      updated_at: at(input.startedAtMs),
      payload_json: encodeUnknownJsonString({ nativeThreadRef: { nativeId: input.sessionId } }),
    })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({
      ...owner,
      attempt_id: run.activeAttemptId,
      run_id: run.id,
      attempt_ordinal: 1,
      root_node_id: `node-${id}`,
      provider_thread_id: providerThreadId,
      status: "completed",
      payload_json: encodeUnknownJsonString({ nativeThreadId: input.sessionId }),
    })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
      provider_turn_id: `turn-${id}`,
      thread_id: owner.thread_id,
      provider_thread_id: providerThreadId,
      node_id: `node-${id}`,
      run_attempt_id: run.activeAttemptId,
      ordinal: 1,
      status: "completed",
      started_at: at(input.startedAtMs),
      completed_at: at(input.startedAtMs + 60_000),
      payload_json: encodeUnknownJsonString({
        turnTokenUsage: {
          usageScope: "main_agent",
          usageStatus: "complete",
          hasSubagents: false,
          inputTokens: 1_000_000,
          cachedInputTokens: 800_000,
          cacheCreationTokens: 0,
          outputTokens: input.outputTokens,
        },
      }),
    })}`;
    if (input.deleted) {
      yield* sql`INSERT INTO orchestration_events ${sql.insert({
        event_id: `event-${id}`,
        aggregate_kind: "thread",
        stream_id: owner.thread_id,
        stream_version: 1,
        event_type: "run.updated",
        occurred_at: at(input.startedAtMs),
        actor_kind: "system",
        metadata_json: "{}",
        application_event_version: 2,
        payload_json: encodeUnknownJsonString(run),
      })}`;
    } else {
      yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
        ...owner,
        run_id: run.id,
        ordinal: 1,
        provider_thread_id: providerThreadId,
        status: "completed",
        requested_at: at(input.startedAtMs),
        payload_json: encodeUnknownJsonString(run),
      })}`;
    }
  });

describe("Codex usage history", () => {
  const historyLayer = CodexUsageHistory.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
  const request = (nativeTurnId: string) => ({
    sessionId: "session",
    nativeTurnId,
    model: "gpt-6-astra",
  });

  it.effect("resolves a batch from each attempt's first running selection", () =>
    Effect.gen(function* () {
      yield* seedCodexHistory({ id: "fast" });
      yield* seedCodexHistory({
        id: "ultrafast",
        options: [{ id: "serviceTier", value: "ultrafast" }],
      });
      yield* seedCodexHistory({ id: "legacy-option", options: [{ id: "fastMode", value: true }] });
      yield* seedCodexHistory({ id: "standard", options: [] });
      yield* seedCodexHistory({ id: "missing-first" });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = json_remove(payload_json, '$.modelSelection')
        WHERE event_id = 'event-missing-first-2'
      `;
      const requests = [
        "fast",
        "ultrafast",
        "legacy-option",
        "standard",
        "fast",
        "missing-first",
      ].map(request);
      const history = yield* CodexUsageHistory.CodexUsageHistory;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const resolved = yield* history.resolve(requests).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      assert.strictEqual(resolved.size, requests.length - 1);
      assert.deepStrictEqual(
        requests.map((item) => resolved.get(item)),
        ["fast", "ultrafast", "fast", "standard", "fast", undefined],
      );
      assert.strictEqual(statements.length, 1);
      const [query, params] = statements[0]!;
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        params,
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.notInclude(plan, "CORRELATED SCALAR SUBQUERY");
      assert.match(plan, /SEARCH event USING INDEX .*stream_id=\?/);
    }).pipe(Effect.provide(historyLayer)),
  );

  it.effect("leaves ambiguous, mismatched, and missing V2 evidence unresolved", () =>
    Effect.gen(function* () {
      for (const id of [
        "valid",
        "duplicate-model",
        "duplicate-session",
        "imported",
        "v1-event",
        "queued",
        "missing-selection",
      ]) {
        yield* seedCodexHistory({ id });
      }
      yield* seedCodexHistory({
        id: "second-model",
        nativeTurnId: "duplicate-model",
        model: "other-model",
      });
      yield* seedCodexHistory({
        id: "second-session",
        nativeTurnId: "duplicate-session",
        sessionId: "other-session",
      });
      yield* seedCodexHistory({ id: "wrong-model", model: "other-model" });
      yield* seedCodexHistory({ id: "wrong-session", sessionId: "other-session" });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_provider_turns
        SET run_attempt_id = NULL WHERE provider_turn_id = 'turn-imported'`;
      yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE attempt_id = 'attempt-imported'`;
      yield* sql`UPDATE orchestration_events SET application_event_version = 1
        WHERE stream_id = 'thread-v1-event'`;
      yield* sql`UPDATE orchestration_events
        SET payload_json = json_set(payload_json, '$.status', 'queued')
        WHERE stream_id = 'thread-queued'`;
      yield* sql`UPDATE orchestration_events
        SET payload_json = json_remove(payload_json, '$.modelSelection')
        WHERE event_id = 'event-missing-selection-2'`;
      const requests = [
        "valid",
        "duplicate-model",
        "duplicate-session",
        "wrong-model",
        "wrong-session",
        "missing-turn",
        "imported",
        "v1-event",
        "queued",
        "missing-selection",
      ].map(request);
      const history = yield* CodexUsageHistory.CodexUsageHistory;
      const resolved = yield* history.resolve(requests);
      assert.deepStrictEqual([...resolved], [[requests[0], "fast"]]);
    }).pipe(Effect.provide(historyLayer)),
  );

  it.effect(
    "reports SQL failures through the typed channel and can resolve again after repair",
    () =>
      Effect.gen(function* () {
        yield* seedCodexHistory({ id: "retry" });
        const history = yield* CodexUsageHistory.CodexUsageHistory;
        const sql = yield* SqlClient.SqlClient;
        const input = request("retry");
        yield* sql`ALTER TABLE orchestration_events RENAME TO unavailable_events`;
        const error = yield* Effect.flip(history.resolve([input]));
        assert.instanceOf(error, CodexUsageHistory.CodexUsageHistoryReadError);
        assert.strictEqual(error.requestedTurnCount, 1);
        yield* sql`ALTER TABLE unavailable_events RENAME TO orchestration_events`;
        assert.strictEqual((yield* history.resolve([input])).get(input), "fast");
      }).pipe(Effect.provide(historyLayer)),
  );
});

describe("UsageService", () => {
  it.effect("isolates sample receipts when another Codex instance has denied usageAccess", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      yield* TestClock.setTime(Date.parse("2026-08-01T10:00:00Z"));
      yield* Effect.gen(function* () {
        const receipts = yield* CodexSampleUsage.CodexSampleUsage.pipe(
          Effect.provide(CodexSampleUsage.layer),
        );
        // Differs from the allowed "codex" only by case.
        const hiddenId = ProviderInstanceId.make("Codex");
        const hidden = {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          config: { homePath: NodePath.join(home, "codex-hidden") },
        };
        const config = yield* ServerSettings.ServerSettingsService;
        const setHidden = (instance: {
          readonly driver: ProviderDriverKind;
          readonly enabled?: boolean;
          readonly usageAccess?: "allowed" | "denied";
          readonly config?: { readonly homePath: string };
        }) =>
          Effect.flatMap(config.getSettings, (current) =>
            config.updateSettings({
              providerInstances: { ...current.providerInstances, [hiddenId]: instance },
            }),
          );
        for (const [instanceId, outputTokens] of [
          [ProviderInstanceId.make("codex"), 5],
          [hiddenId, 13],
        ] as const) {
          yield* receipts.record({
            instanceId,
            nativeThreadId: String(instanceId),
            nativeTurnId: "turn",
            model: "gpt-6-astra",
            serviceTier: undefined,
            response: {
              responseId: String(instanceId),
              inputTokens: 100,
              cachedInputTokens: 80,
              outputTokens,
            },
          });
        }
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const folded = (id: string) =>
          CodexSampleUsage.instanceDirectory(NodePath, stateDir, id).toLowerCase();
        assert.notStrictEqual(folded("codex"), folded(hiddenId));
        const service = yield* UsageService.make;
        // Usage access defaults to allowed unless explicitly denied.
        yield* setHidden(hidden);
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 18);
        yield* setHidden({ ...hidden, usageAccess: "denied" });
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 5);
        yield* setHidden({ ...hidden, usageAccess: "allowed" });
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 18);
      }).pipe(Effect.provide(layerService({ prefix: "sample-isolation", home, settings })));
    }).pipe(Effect.scoped),
  );

  it.effect("counts Codex samples once across refreshes, native copies, and cache restarts", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      yield* TestClock.setTime(Date.parse("2026-08-01T10:00:00Z"));
      yield* Effect.gen(function* () {
        const receipts = yield* CodexSampleUsage.CodexSampleUsage.pipe(
          Effect.provide(CodexSampleUsage.layer),
        );
        const sample = {
          instanceId: ProviderInstanceId.make("codex"),
          nativeThreadId: "sample-session",
          nativeTurnId: "sample-turn",
          model: "gpt-6-astra",
          serviceTier: "priority",
          response: {
            responseId: "sample-response",
            inputTokens: 100,
            cachedInputTokens: 80,
            outputTokens: 17,
            text: null,
          },
        };
        const service = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 0);
        // A sample that emits no suggestion still consumes tokens.
        yield* receipts.record(sample);
        const first = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(first), 17);
        const bucket = first.buckets.find((item) => item.provider === "codex");
        assert.ok(bucket);
        assert.strictEqual(bucket.totals.uncachedInputTokens, 20);
        assert.strictEqual(bucket.totals.cachedInputTokens, 80);
        assert.strictEqual(bucket.costUsd, 34);
        assert.strictEqual(bucket.fastCostUsd, 34);
        yield* receipts.record(sample);
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const receipt = yield* fs.readFileString(
          NodePath.join(
            CodexSampleUsage.instanceDirectory(NodePath, stateDir, "codex"),
            "sample-session.jsonl",
          ),
        );
        const sessions = NodePath.join(home, "codex", "sessions");
        yield* fs.makeDirectory(sessions, { recursive: true });
        yield* fs.writeFileString(NodePath.join(sessions, "native-copy.jsonl"), receipt);
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 17);
        yield* service.awaitPersisted;
        const restarted = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 17);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "sample-usage",
            home,
            settings,
            ratesDocument: {
              "gpt-6-astra": {
                input_cost_per_token: 0,
                output_cost_per_token: 1,
                input_cost_per_token_priority: 0,
                output_cost_per_token_priority: 2,
              },
            },
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "refreshes stale cached LiteLLM rates in the background without blocking readSummary",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T00:00:00Z"));
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() =>
          NodeFSP.writeFile(transcript, claudeLine(1, 5, "claude-fable-5")),
        );
        const releaseFetch = yield* Deferred.make<void>();
        const fetchStarted = yield* Deferred.make<void>();
        let fetchCount = 0;
        const serviceLayer = layerService({
          prefix: "usage-service-bg-rates",
          home,
          settings,
          ratesResponse: () => {
            fetchCount += 1;
            if (fetchCount === 1) {
              return Effect.succeed(
                Response.json({
                  "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
                }),
              );
            }
            return Deferred.succeed(fetchStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFetch)),
              Effect.as(
                Response.json({
                  "claude-fable-5": { input_cost_per_token: 2e-5, output_cost_per_token: 1e-4 },
                }),
              ),
            );
          },
        });

        const first = yield* UsageService.make.pipe(Effect.provide(serviceLayer));
        const initial = yield* first.readSummary(WINDOW);
        assert.strictEqual(initial.pricing.status, "fresh");
        assert.closeTo(initial.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);

        // Advance past the 24h TTL: the next scan answers immediately with cached rates while
        // the slow network refresh completes in the background.
        yield* TestClock.adjust(Duration.hours(25));
        const stale = yield* first.readSummary(WINDOW);
        assert.strictEqual(stale.pricing.status, "cached");
        assert.closeTo(stale.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);

        yield* Deferred.await(fetchStarted);
        // A concurrent read while the background fetch holds ratesLock also answers immediately
        // with cached rates instead of blocking on the slow HTTP request.
        const concurrent = yield* first.readSummary({
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-01"),
        });
        assert.strictEqual(concurrent.pricing.status, "cached");
        assert.closeTo(concurrent.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);

        yield* Deferred.succeed(releaseFetch, undefined);
        // Waiting on refreshRates synchronizes on ratesLock without triggering a third HTTP fetch.
        const refreshedPricing = yield* first.refreshRates;
        assert.strictEqual(refreshedPricing.status, "fresh");
        assert.strictEqual(fetchCount, 2);
        const after = yield* first.readSummary(WINDOW);
        assert.strictEqual(after.pricing.status, "fresh");
        assert.closeTo(after.buckets[0]?.costUsd ?? -1, 0.0007, 1e-12);
      }),
  );

  it.effect(
    "does not restore saved Cursor usage after the API key becomes an unresolved secret",
    () =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        yield* TestClock.setTime(CURSOR_NOW);
        const prefix = "usage-service-cursor-unresolved-key";
        const cursor = makeFakeCursor();
        cursor.state.events = [{ timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 }];
        yield* Effect.gen(function* () {
          const first = yield* makeWithCursor(cursor.read);
          const original = yield* first.readSummary({ ...WINDOW, awaitRefresh: true });
          assert.isTrue(original.buckets.some((bucket) => bucket.provider === "cursor"));
          yield* first.awaitPersisted;
        }).pipe(
          Effect.provide(
            layerService({
              prefix,
              home,
              settings: withDefaultInstances(settings, "cursor"),
              platform: "darwin",
              environment: { CURSOR_API_KEY: "inherited-key" },
            }),
          ),
        );

        const unresolvedSettings = withDefaultInstances(settings, "cursor");
        const restored = yield* Effect.gen(function* () {
          const restarted = yield* makeWithCursor(makeFakeCursor().read);
          return yield* restarted.readSummary({ ...WINDOW, provisional: true });
        }).pipe(
          Effect.provide(
            layerService({
              prefix,
              home,
              settings: {
                ...unresolvedSettings,
                providerInstances: {
                  ...unresolvedSettings.providerInstances,
                  [ProviderInstanceId.make("cursor")]: {
                    driver: ProviderDriverKind.make("cursor"),
                    environment: [
                      {
                        name: "CURSOR_API_KEY",
                        value: {
                          provider: SecretProviderId.make("personal"),
                          reference: "op://Private/Cursor/credential",
                        },
                        sensitive: true,
                      },
                    ],
                  },
                },
              },
              platform: "darwin",
              environment: { CURSOR_API_KEY: "inherited-key" },
            }),
          ),
        );
        assert.isFalse(restored.buckets.some((bucket) => bucket.provider === "cursor"));
      }),
  );

  it.effect(
    "does not count a denied Antigravity instance's T3-managed profile beside an allowed one",
    () =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        const prefix = "usage-service-antigravity-denied-test";
        const conversations = NodePath.join(
          home,
          prefix,
          "userdata",
          "providers",
          "antigravity",
          // sha256("antigravity"), the default instance's profile key.
          "ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32",
          "antigravity-acp",
          "conversations",
        );
        yield* Effect.promise(() => writeAntigravityStep(conversations));
        const denied = {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              usageAccess: "denied" as const,
            },
            // Allowed, so the scan runs and has to skip the denied instance's profile.
            [ProviderInstanceId.make("antigravity-work")]: {
              driver: ProviderDriverKind.make("antigravity"),
            },
          },
        };
        yield* Effect.gen(function* () {
          const summary = yield* (yield* UsageService.make).readSummary(WINDOW);
          assert.isFalse(summary.buckets.some((bucket) => bucket.provider === "antigravity"));
          assert.notInclude(
            summary.sources.map((source) => source.fingerprint.resolvedHomePath),
            conversations,
          );
        }).pipe(Effect.provide(layerService({ prefix, home, settings: denied })));
      }),
  );

  it.effect("keeps disjoint statistics out of daily totals and refuses overlap", () =>
    Effect.gen(function* () {
      const { home, settings, transcript } = yield* setup;
      const folder = NodePath.join(home, ".claude");
      const input = {
        ...WINDOW,
        includeHistoricalTotals: true,
        sinceDay: UsageDay.make("2026-01-01"),
      };
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, claudeLine(1, 5));
        await NodeFSP.symlink(NodePath.join(home, "claude"), folder, "junction");
        await NodeFSP.writeFile(
          NodePath.join(folder, "stats-cache.json"),
          encodeUnknownJsonString({
            firstSessionDate: "2026-02-01T11:00:00Z",
            lastComputedDate: "2026-04-02",
            totalSessions: 3,
            dailyModelTokens: [{ date: "2026-02-01", tokensByModel: { "claude-fable-5": 20 } }],
            modelUsage: {
              "claude-fable-5": {
                inputTokens: 9,
                outputTokens: 11,
                cacheReadInputTokens: 300,
                cacheCreationInputTokens: 12,
              },
            },
          }),
        );
      });
      const config = {
        ...settings.providerInstances,
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { homePath: folder },
        },
      };
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const oldClient = yield* service.readSummary({ ...input, includeHistoricalTotals: false });
        assert.strictEqual(totalOutputTokens(oldClient), 5);
        const upgraded = yield* service.readSummary({ ...input, provisional: true });
        assert.isTrue(upgraded.sources.some((s) => s.refreshing));
        assert.isTrue(upgraded.buckets.some((b) => b.periodStart !== undefined));
        const summary = yield* service.readSummary(input);
        const merged = mergeUsage(
          [{ label: "local", environmentId: EnvironmentId.make("local"), summary }],
          summary.contractVersion,
        );
        assert.strictEqual(merged.totalTokens, 347);
        assert.strictEqual(merged.sessions, 4);
        assert.deepStrictEqual(
          merged.daily.map((d) => d.totalTokens),
          [15],
        );
        const legacy = yield* service.readSummary({
          ...input,
          includeHistoricalTotals: false,
          provisional: true,
        });
        assert.strictEqual(totalOutputTokens(legacy), 5);
        assert.isFalse(legacy.buckets.some((b) => b.periodStart !== undefined));
        const narrow = yield* service.readSummary({ ...WINDOW, includeHistoricalTotals: true });
        assert.strictEqual(totalOutputTokens(narrow), 5);
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            NodePath.join(folder, "projects", "proj", "session.jsonl"),
            claudeLine(2, 11, "claude-other").replace(
              "2026-08-01T10:00:00Z",
              "2026-04-03T01:00:00Z",
            ),
          ),
        );
        const overlapping = yield* service.readSummary({ ...input, awaitRefresh: true });
        assert.isFalse(overlapping.buckets.some((b) => b.periodStart !== undefined));
        assert.strictEqual(totalOutputTokens(overlapping), 16);
        const filtered = yield* service.readSummary({
          ...input,
          awaitRefresh: true,
          modelFilter: { include: [{ model: "claude-fable-5" }] },
        });
        assert.isFalse(filtered.buckets.some((b) => b.periodStart !== undefined));
        assert.strictEqual(totalOutputTokens(filtered), 5);
        yield* service.awaitPersisted;
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "claude-history",
            home,
            settings: { providerInstances: config, usageHistoryRetentionDays: "unlimited" },
          }),
        ),
      );
    }),
  );

  it.effect(
    "restores recent minutes across restarts and drops expired usage before refreshing",
    () =>
      Effect.gen(function* () {
        const { home, settings, transcript } = yield* setup;
        yield* TestClock.setTime(Date.parse("2026-08-02T10:00:00Z"));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            transcript,
            claudeLine(1, 50) +
              claudeLine(2, 17).replace("2026-08-01T10:00:00Z", "2026-08-01T11:26:00Z") +
              claudeLine(3, 13).replace("2026-08-01T10:00:00Z", "2026-08-01T11:56:00Z"),
          ),
        );
        yield* Effect.gen(function* () {
          const window = {
            ...WINDOW,
            sinceDay: UsageDay.make("2026-08-01"),
            resolution: "hour" as const,
            sinceTime: "2026-08-01T10:00:00Z",
            untilTime: "2026-08-02T10:00:00Z",
          };
          const prior = yield* UsageService.make;
          yield* prior.readSummary(WINDOW);
          yield* prior.awaitPersisted;
          const service = yield* UsageService.make;
          const indexed = yield* service.readSummary({ ...window, provisional: true });
          assert.strictEqual(totalOutputTokens(indexed), 80);
          assert.isTrue(
            indexed.sources.some((source) => source.refreshing && source.status === "partial"),
          );
          const first = yield* service.readSummary(window);
          assert.strictEqual(totalOutputTokens(first), 80);
          yield* service.awaitPersisted;
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, USAGE_SQLITE_INDEX_FILE));
          try {
            assert.isDefined(db.prepare("SELECT 1 FROM usage_baselines WHERE slot='recent'").get());
            db.exec("DELETE FROM usage_recent");
          } finally {
            db.close();
          }
          yield* TestClock.adjust(Duration.minutes(25));
          const restarted = yield* UsageService.make;
          const shifted = {
            ...window,
            sinceTime: "2026-08-01T10:25:00Z",
            untilTime: "2026-08-02T10:25:00Z",
          };
          const preview = yield* restarted.readSummary({ ...shifted, provisional: true });
          assert.strictEqual(totalOutputTokens(preview), 30);
          assert.isFalse(preview.sources.some((s) => s.refreshing && s.status === "partial"));
          assert.strictEqual(preview.buckets.length, 1);
          assert.strictEqual(preview.buckets[0]?.sessions, 1);
          assert.isTrue(preview.sources.some((s) => s.refreshing));
          assert.isUndefined(preview.revision);
          assert.strictEqual(preview.buckets[0]?.hourStart, "2026-08-01T11:25:00.000Z");
          const fresh = yield* restarted.readSummary({ ...shifted, awaitRefresh: true });
          assert.deepStrictEqual(preview.buckets, fresh.buckets);
          yield* restarted.awaitPersisted;
        }).pipe(Effect.provide(layerService({ prefix: "recent-usage", home, settings })));
      }),
  );

  it.effect("retains All and rolling previews across eviction, relocation and repricing", () =>
    Effect.gen(function* () {
      const { home, settings, transcript } = yield* setup;
      yield* TestClock.setTime(Date.parse("2026-08-02T09:00:00Z"));
      const all = {
        ...WINDOW,
        sinceDay: UsageDay.make("2024-01-01"),
        includeHistoricalTotals: true,
      };
      const recent = {
        ...WINDOW,
        resolution: "hour" as const,
        sinceDay: UsageDay.make("2026-08-01"),
        sinceTime: "2026-08-01T09:00:00Z",
        untilTime: "2026-08-02T09:00:00Z",
      };
      const options = {
        prefix: "usage-retained",
        home,
        settings: { ...settings, usageHistoryRetentionDays: "unlimited" as const },
      };
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        yield* service.readSummary(all);
        yield* service.awaitPersisted;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, USAGE_SQLITE_INDEX_FILE));
        try {
          db.exec("DELETE FROM usage_baselines");
        } finally {
          db.close();
        }
      }).pipe(Effect.provide(layerService(options)));
      yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 17)));
      yield* Effect.gen(function* () {
        const upgraded = yield* UsageService.make;
        for (const input of [all, recent]) {
          const preview = yield* upgraded.readSummary({ ...input, provisional: true });
          assert.strictEqual(totalOutputTokens(preview), 5);
          assert.isTrue(preview.sources.some((s) => s.refreshing));
        }
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, USAGE_SQLITE_INDEX_FILE));
        try {
          db.exec("DELETE FROM usage_daily_views; DELETE FROM usage_recent");
        } finally {
          db.close();
        }
        const config = yield* ServerSettings.ServerSettingsService;
        yield* config.updateSettings({
          usageModelAliases: { "claude-fable-5": "repriced" },
          usagePriceOverrides: {
            repriced: { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
          },
        });
        const restarted = yield* UsageService.make;
        for (const input of [all, recent]) {
          const preview = yield* restarted.readSummary({ ...input, provisional: true });
          assert.strictEqual(totalOutputTokens(preview), 5);
          assert.isUndefined(preview.revision);
          assert.isTrue(preview.sources.some((s) => s.refreshing));
        }
        const refreshed = yield* restarted.readSummary({ ...all, maxStaleMs: 60_000 });
        assert.isFalse(refreshed.sources.some((s) => s.refreshing));
        assert.strictEqual(totalOutputTokens(refreshed), 22);
        assert.strictEqual(refreshed.buckets[0]?.model, "repriced");
        assert.closeTo(refreshed.buckets[0]!.costUsd, 0.000216, 1e-12);
        yield* restarted.awaitPersisted;
        const next = yield* UsageService.make;
        assert.strictEqual(
          totalOutputTokens(yield* next.readSummary({ ...all, provisional: true })),
          22,
        );
        yield* config.updateSettings({
          providerInstances: {
            ...settings.providerInstances,
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              usageAccess: "denied",
            },
          },
        });
        const denied = yield* UsageService.make;
        assert.isEmpty((yield* denied.readSummary({ ...all, provisional: true })).buckets);
        yield* denied.awaitPersisted;
        const index = new UsageSqliteIndex(stateDir);
        try {
          index.daily.prune();
          const check = new NodeSqlite.DatabaseSync(
            NodePath.join(stateDir, USAGE_SQLITE_INDEX_FILE),
          );
          try {
            assert.isUndefined(check.prepare("SELECT slot FROM usage_baselines LIMIT 1").get());
          } finally {
            check.close();
          }
        } finally {
          index.close();
        }
      }).pipe(
        Effect.provide(
          layerService({
            ...options,
            environment: { T3CODE_HOME: NodePath.join(home, "relocated") },
          }),
        ),
      );
    }),
  );

  it.effect("keeps pricing metadata paired with the rates used during a concurrent refresh", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const sessions = NodePath.join(home, "codex", "sessions");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sessions, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(sessions, "session.jsonl"),
          [
            { type: "session_meta", payload: { id: "session", model_provider: "openai" } },
            { type: "turn_context", payload: { model: "gpt-6-astra", turn_id: "turn" } },
            {
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: { last_token_usage: { input_tokens: 0, output_tokens: 1 } },
              },
            },
          ]
            .map((record) => encodeUnknownJsonString(record))
            .join("\n") + "\n",
        );
      });
      let rate = 0;
      yield* Effect.gen(function* () {
        const resolving = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const service = yield* UsageService.make.pipe(
          Effect.provideService(CodexUsageHistory.CodexUsageHistory, {
            resolve: () =>
              Deferred.succeed(resolving, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(new Map()),
              ),
          }),
        );
        const initialPricing = yield* service.refreshRates;
        yield* TestClock.adjust(61_000);
        const pending = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Deferred.await(resolving);
        yield* service.refreshRates;
        yield* Deferred.succeed(release, undefined);
        const original = yield* Fiber.join(pending);
        assert.strictEqual(original.buckets[0]?.costUsd, 1);
        assert.strictEqual(original.pricing.fetchedAt, initialPricing.fetchedAt);
        const updated = yield* service.readSummary({ ...WINDOW, maxStaleMs: 60_000 });
        assert.strictEqual(updated.buckets[0]?.costUsd, 2);
        assert.notStrictEqual(updated.pricing.fetchedAt, initialPricing.fetchedAt);
        const unchanged = yield* service.readSummary({
          ...WINDOW,
          maxStaleMs: 60_000,
          ifRevision: updated.revision!,
        });
        assert.isTrue(unchanged.notModified);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "concurrent-rates",
            home,
            settings: { ...settings, usageHistoryRetentionDays: "unlimited" },
            ratesResponse: () =>
              Effect.succeed(
                Response.json({
                  "gpt-6-astra": { input_cost_per_token: 0, output_cost_per_token: ++rate },
                }),
              ),
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("counts compressed Codex rollouts across refresh, rewrites, and cache restarts", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const sessions = NodePath.join(home, "codex", "sessions");
      const compressedPath = NodePath.join(sessions, "compressed.jsonl.zst");
      const usage = (output_tokens: number, timestamp = "2026-08-01T10:00:00Z") =>
        encodeUnknownJsonString({
          type: "event_msg",
          timestamp,
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 10, output_tokens } },
          },
        }) + "\n";
      const rollout = (id: string, output: number) =>
        [
          { type: "session_meta", payload: { id } },
          { type: "turn_context", payload: { model: "gpt-6-astra" } },
        ]
          .map((line) => encodeUnknownJsonString(line))
          .join("\n") +
        "\n" +
        usage(output);
      const compressed = rollout("compressed-session", 23);
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sessions, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(sessions, "plain.jsonl"),
          rollout("plain-session", 17),
        );
        await NodeFSP.writeFile(compressedPath, NodeZlib.zstdCompressSync(compressed));
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const first = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(first), 40);
        assert.strictEqual(
          first.sources.find((source) => source.fingerprint.provider === "codex")?.distinctSessions,
          2,
        );
        assert.deepStrictEqual((yield* service.readSummary(WINDOW)).buckets, first.buckets);
        yield* service.awaitPersisted;
        // The same rollout may remain in a plain file while compression finishes.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(sessions, "copy.jsonl"), compressed),
        );
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 40);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            compressedPath,
            NodeZlib.zstdCompressSync(compressed + usage(31, "2026-08-01T10:00:05Z")),
          ),
        );
        const rewritten = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(rewritten), 71);
        assert.deepStrictEqual((yield* service.readSummary(WINDOW)).buckets, rewritten.buckets);
        yield* service.awaitPersisted;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
        const originalPath = (yield* Effect.promise(() => NodeFSP.realpath(compressedPath))).slice(
          0,
          -4,
        );
        yield* Effect.promise(async () => {
          const document = decodeUnknownJsonString(await exportSqliteCacheAsJson(stateDir)) as {
            files: Record<
              string,
              { cs: Record<string, unknown>; r: unknown[]; t: unknown[]; mr: number; mt: number[] }
            >;
          };
          const archived = document.files[await NodeFSP.realpath(compressedPath)];
          assert.ok(archived);
          document.files[originalPath] = {
            ...archived,
            r: [],
            t: [],
            mr: 1,
            mt: [Date.parse("2026-08-01T10:00:00Z")],
            cs: { ...archived.cs, malformedRecords: 1 },
          };
          await NodeFSP.writeFile(cachePath, encodeUnknownJsonString(document));
        });
        const restarted = yield* UsageService.make;
        const restored = yield* restarted.readSummary(WINDOW);
        assert.deepStrictEqual(restored.buckets, rewritten.buckets);
        assert.strictEqual(
          restored.sources.find((source) => source.fingerprint.provider === "codex")
            ?.malformedRecords,
          0,
        );
        yield* restarted.awaitPersisted;
        yield* Effect.promise(async () => {
          const index = new UsageSqliteIndex(stateDir);
          try {
            assert.strictEqual(index.getFile(originalPath, testTranscriptFormats), undefined);
          } finally {
            index.close();
          }
          await NodeFSP.rm(compressedPath);
        });
        const removed = yield* UsageService.make;
        const retained = yield* removed.readSummary(WINDOW);
        assert.deepStrictEqual(retained.buckets, rewritten.buckets);
        assert.strictEqual(
          retained.sources.find((source) => source.fingerprint.provider === "codex")
            ?.malformedRecords,
          0,
        );
        yield* removed.awaitPersisted;
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-compressed-codex", home, settings })),
      );
    }),
  );

  it.effect("keeps the first host identity across recreation and explicit override removal", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      for (const [hostname, override, expected] of [
        ["container-a", undefined, "container-a"],
        ["container-b", undefined, "container-a"],
        ["container-c", "physical-host", "physical-host"],
        ["container-d", undefined, "container-a"],
      ] as const) {
        const summary = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          return yield* service.readSummary(WINDOW);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-host-id",
              home,
              settings,
              hostname,
              environment: override === undefined ? {} : { T3CODE_HOST_ID: override },
            }),
          ),
        );
        const source = summary.sources.find((source) => source.fingerprint.provider === "claude");
        assert.strictEqual(source?.fingerprint.hostId, expected);
      }
    }),
  );

  it.effect("concurrent initialization keeps one host identity across service recreation", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      const prefix = "usage-host-id-race";
      const hostIdPath = NodePath.join(home, prefix, "usage-host-id");
      const bothRead = yield* Deferred.make<void>();
      let reads = 0;
      const summaries = yield* Effect.forEach(
        ["container-a", "container-b"],
        (hostname) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            let firstRead = true;
            const service = yield* UsageService.make.pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fileSystem,
                readFileString: (path, encoding) =>
                  Effect.gen(function* () {
                    if (path !== hostIdPath || !firstRead) {
                      return yield* fileSystem.readFileString(path, encoding);
                    }
                    firstRead = false;
                    // Both instances observe the missing file before either can create it.
                    const result = yield* Effect.exit(fileSystem.readFileString(path, encoding));
                    reads += 1;
                    if (reads === 2) yield* Deferred.succeed(bothRead, undefined);
                    yield* Deferred.await(bothRead);
                    return yield* result;
                  }),
              }),
            );
            return yield* service.readSummary(WINDOW);
          }).pipe(
            Effect.scoped,
            Effect.provide(layerService({ prefix, home, settings, hostname })),
          ),
        { concurrency: "unbounded" },
      );
      const persisted = yield* Effect.promise(() => NodeFSP.readFile(hostIdPath, "utf8"));
      const hostId = persisted.trim();
      assert.include(["container-a", "container-b"], hostId);
      const restarted = yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        return yield* service.readSummary(WINDOW);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix, home, settings, hostname: "container-c" })),
      );
      for (const summary of [...summaries, restarted]) {
        const source = summary.sources.find((source) => source.fingerprint.provider === "claude");
        assert.strictEqual(source?.fingerprint.hostId, hostId);
      }
    }),
  );

  it.effect(
    "repairs initial Codex prices after unchanged-file retries, persists evidence and corrections, and honors later native tiers",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const sessions = NodePath.join(home, "codex", "sessions");
        const fastPath = NodePath.join(sessions, "fast.jsonl");
        const ultraPath = NodePath.join(sessions, "ultra.jsonl");
        const meta = (id: string) => ({
          type: "session_meta",
          payload: { id, model_provider: "openai" },
        });
        const context = (turn_id?: string) => ({
          type: "turn_context",
          payload: { model: "gpt-6-astra", turn_id },
        });
        const usage = (output_tokens: number) => ({
          type: "event_msg",
          timestamp: "2026-08-01T10:00:00Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 0, output_tokens } },
          },
        });
        const tier = (service_tier?: string) => ({
          type: "event_msg",
          payload: { type: "thread_settings_applied", thread_settings: { service_tier } },
        });
        const lines = (records: readonly unknown[]) =>
          records.map((record) => encodeUnknownJsonString(record)).join("\n") + "\n";
        const verify = (summary: UsageSummary, output: number, cost: number) => {
          assert.strictEqual(totalOutputTokens(summary), output);
          assert.strictEqual(
            summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
            cost,
          );
        };
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sessions, { recursive: true });
          await NodeFSP.writeFile(
            fastPath,
            lines([meta("fast-session"), context("fast-turn"), usage(1)]) +
              encodeUnknownJsonString(usage(2)),
          );
          await NodeFSP.writeFile(
            ultraPath,
            lines([meta("ultra-session"), context("ultra-turn"), usage(4)]),
          );
        });
        yield* Effect.gen(function* () {
          const first = yield* UsageService.make;
          verify(yield* first.readSummary(WINDOW), 7, 7);
          yield* first.awaitPersisted;
          const pending = yield* UsageService.make;
          verify(yield* pending.readSummary(WINDOW), 7, 7);
          yield* seedCodexHistory({ id: "fast-turn", sessionId: "fast-session" });
          yield* seedCodexHistory({
            id: "ultra-turn",
            sessionId: "ultra-session",
            options: [{ id: "serviceTier", value: "ultrafast" }],
          });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ALTER TABLE orchestration_events RENAME TO unavailable_events`;
          verify(yield* pending.readSummary(WINDOW), 7, 7);
          yield* pending.awaitPersisted;
          const retry = yield* UsageService.make;
          verify(yield* retry.readSummary(WINDOW), 7, 7);
          yield* sql`ALTER TABLE unavailable_events RENAME TO orchestration_events`;
          // History repair must touch both the committed record and tentative tail.
          verify(yield* retry.readSummary(WINDOW), 7, 30);
          yield* retry.awaitPersisted;
          yield* sql`ALTER TABLE orchestration_events RENAME TO resolved_events`;
          verify(yield* retry.readSummary(WINDOW), 7, 30);
          const resolved = yield* UsageService.make;
          verify(yield* resolved.readSummary(WINDOW), 7, 30);
          yield* sql`ALTER TABLE resolved_events RENAME TO orchestration_events`;

          // Completing the tail reparses it; neither an absent turn ID nor a new
          // turn with no retained attempt may inherit the inferred Fast speed.
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              fastPath,
              "\n" + lines([context(), usage(3), context("unretained-turn"), usage(4)]),
            ),
          );
          verify(yield* resolved.readSummary(WINDOW), 14, 37);
          yield* seedCodexHistory({
            id: "native-turn",
            sessionId: "fast-session",
            options: [{ id: "serviceTier", value: "ultrafast" }],
          });
          yield* seedCodexHistory({ id: "later-native-turn", sessionId: "fast-session" });
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              fastPath,
              lines([
                context("native-turn"),
                tier(),
                usage(5),
                context("later-native-turn"),
                usage(6),
                tier("priority"),
              ]) + encodeUnknownJsonString(usage(7)),
            ),
          );
          verify(yield* resolved.readSummary(WINDOW), 32, 62);
          yield* resolved.awaitPersisted;
          const native = yield* UsageService.make;
          verify(yield* native.readSummary(WINDOW), 32, 62);
          yield* seedCodexHistory({
            id: "after-restart-native",
            sessionId: "fast-session",
            options: [{ id: "serviceTier", value: "ultrafast" }],
          });
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              fastPath,
              "\n" +
                lines([context("after-restart-native"), usage(8), tier("ultrafast"), usage(9)]),
            ),
          );
          verify(yield* native.readSummary(WINDOW), 49, 132);
          yield* native.awaitPersisted;
          yield* Effect.promise(async () => {
            await NodeFSP.rm(fastPath);
            await NodeFSP.rm(ultraPath);
          });
          yield* sql`DELETE FROM orchestration_events`;
          const deleted = yield* UsageService.make;
          verify(yield* deleted.readSummary(WINDOW), 49, 132);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-initial-tier",
              home,
              settings,
              ratesDocument: {
                "gpt-6-astra": {
                  input_cost_per_token: 0,
                  output_cost_per_token: 1,
                  input_cost_per_token_priority: 0,
                  output_cost_per_token_priority: 2,
                  input_cost_per_token_ultrafast: 0,
                  output_cost_per_token_ultrafast: 6,
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "keeps resolved Codex tiers when a grown pre-v15 cache entry re-parses without history",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const sessions = NodePath.join(home, "codex", "sessions");
        const rolloutPath = NodePath.join(sessions, "tier.jsonl");
        const context = (turn_id: string) => ({
          type: "turn_context",
          payload: { model: "gpt-6-astra", turn_id },
        });
        const usage = (output_tokens: number, total_output_tokens: number) => ({
          type: "event_msg",
          timestamp: "2026-08-01T10:00:00Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 0, output_tokens },
              total_token_usage: { input_tokens: 0, output_tokens: total_output_tokens },
            },
          },
        });
        const lines = (records: readonly unknown[]) =>
          records.map((record) => encodeUnknownJsonString(record)).join("\n") + "\n";
        const verify = (summary: UsageSummary, output: number, cost: number) => {
          assert.strictEqual(totalOutputTokens(summary), output);
          assert.strictEqual(
            summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
            cost,
          );
        };
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sessions, { recursive: true });
          await NodeFSP.writeFile(
            rolloutPath,
            lines([
              { type: "session_meta", payload: { id: "tier-session", model_provider: "openai" } },
              context("ultra-turn"),
              usage(1, 1),
              // An equal request at the same time, from a turn priced at the standard tier.
              context("standard-turn"),
              usage(1, 2),
            ]),
          );
        });
        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          yield* seedCodexHistory({
            id: "ultra-turn",
            sessionId: "tier-session",
            options: [{ id: "serviceTier", value: "ultrafast" }],
          });
          yield* seedCodexHistory({ id: "standard-turn", sessionId: "tier-session", options: [] });
          const first = yield* UsageService.make;
          verify(yield* first.readSummary(WINDOW), 2, 7);
          yield* first.awaitPersisted;

          // Downgrade the saved cache to v14, whose clean Codex entries cannot resume.
          yield* Effect.promise(async () => {
            const document = JSON.parse(await exportSqliteCacheAsJson(stateDir));
            await NodeFSP.writeFile(
              NodePath.join(stateDir, "usage-scan-cache-v14.json"),
              encodeUnknownJsonString({ ...document, version: 14 }),
            );
            await NodeFSP.appendFile(rolloutPath, lines([context("later-turn"), usage(2, 4)]));
          });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ALTER TABLE orchestration_events RENAME TO unavailable_events`;
          const upgraded = yield* UsageService.make;
          verify(yield* upgraded.readSummary(WINDOW), 4, 9);
          yield* upgraded.awaitPersisted;
          const restarted = yield* UsageService.make;
          verify(yield* restarted.readSummary(WINDOW), 4, 9);
          yield* sql`ALTER TABLE unavailable_events RENAME TO orchestration_events`;
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-reparse-tier",
              home,
              settings,
              ratesDocument: {
                "gpt-6-astra": {
                  input_cost_per_token: 0,
                  output_cost_per_token: 1,
                  input_cost_per_token_ultrafast: 0,
                  output_cost_per_token_ultrafast: 6,
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "reads Pi per-model usage and auxiliary costs once across forks and repeated entries",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const dir = NodePath.join(home, "pi", "sessions", "project");
        const usage = {
          input: 10,
          output: 5,
          cacheRead: 20,
          cacheWrite: 3,
          reasoning: 2,
          totalTokens: 38,
          cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
        };
        const parent = {
          type: "message",
          id: "a123abcd",
          parentId: null,
          timestamp: "2026-08-01T10:00:00Z",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "requested-model",
            responseModel: "actual-model",
            usage,
          },
        };
        const auxiliary = [
          // Skipped, while the unattributed entries after them still count.
          { ...parent, id: "faux", message: { ...parent.message, provider: "faux" } },
          { type: "usage", id: "faux-usage", provider: "faux", model: "faux-1", usage },
          {
            type: "message",
            id: "tool",
            message: { role: "toolResult", toolName: "classify", usage },
          },
          {
            type: "message",
            id: "image",
            message: {
              role: "toolResult",
              toolName: "image",
              usage: { ...usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          },
          { type: "compaction", id: "compact", usage },
          { type: "branch_summary", id: "summary", usage },
        ].map((entry) => ({ ...entry, timestamp: "2026-08-01T11:00:00Z" }));
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(dir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "parent.jsonl"),
            [
              { type: "session", id: "parent" },
              parent,
              ...auxiliary,
              {
                type: "usage",
                id: "warm",
                timestamp: "2026-08-01T12:00:00Z",
                kind: "cache_warm",
                provider: "openai",
                model: "actual-model",
                usage: { ...usage, cost: { ...usage.cost, total: 0 } },
              },
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n",
          );
          await NodeFSP.writeFile(
            NodePath.join(dir, "fork.jsonl"),
            [
              { type: "session", id: "fork", parentSession: NodePath.join(dir, "parent.jsonl") },
              { ...parent, parentId: "relinked" },
              parent,
              ...auxiliary,
              {
                ...parent,
                timestamp: "2026-08-01T13:00:00Z",
                message: { ...parent.message, provider: "openai", responseModel: "another-model" },
              },
              { type: "get_session_stats", usage: { ...usage, cost: { total: 1000 } } },
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n",
          );
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          const pi = first.buckets.filter((bucket) => bucket.provider === "pi");
          assert.strictEqual(
            pi.reduce((total, bucket) => total + bucket.costUsd, 0),
            44,
          );
          assert.strictEqual(
            pi.reduce((total, bucket) => total + totalTokens(bucket.totals), 0),
            228,
          );
          assert.deepStrictEqual(pi.map((bucket) => bucket.model).sort(), [
            "Tools/summaries",
            "anthropic/actual-model",
            "openai/actual-model",
            "openai/another-model",
          ]);
          const assistant = pi.find((bucket) => bucket.model === "anthropic/actual-model");
          assert.deepStrictEqual(assistant?.totals, {
            uncachedInputTokens: 10,
            outputTokens: 5,
            cachedInputTokens: 20,
            cacheCreationTokens: 3,
            reasoningTokens: 2,
          });
          assert.strictEqual(assistant?.costSource, "providerReported");
          assert.approximately(assistant?.categoryCostUsd?.input ?? NaN, 10 / 38, 1e-6);
          assert.approximately(assistant?.categoryCostUsd?.cacheRead ?? NaN, 2 / 38, 1e-6);
          assert.approximately(assistant?.categoryCostUsd?.cacheWrite ?? NaN, 6 / 38, 1e-6);
          assert.approximately(assistant?.categoryCostUsd?.output ?? NaN, 20 / 38, 1e-6);
          assert.strictEqual(assistant?.cacheSavingsUsd, 18);
          const warm = pi.find((bucket) => bucket.model === "openai/actual-model");
          assert.strictEqual(warm?.costSource, "modelPriced");
          assert.strictEqual(warm?.costUsd, 38);
          assert.deepStrictEqual(warm?.categoryCostUsd, {
            input: 10,
            cacheRead: 2,
            cacheWrite: 6,
            output: 20,
          });
          assert.strictEqual(warm?.cacheSavingsUsd, 18);
          assert.strictEqual(
            first.sources.filter((source) => source.fingerprint.provider === "pi").length,
            1,
          );
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              NodePath.join(dir, "fork.jsonl"),
              encodeUnknownJsonString({
                ...parent,
                id: "new",
                timestamp: "2026-08-01T14:00:00Z",
                message: { ...parent.message, responseModel: "latest-model" },
              }) + "\n",
            ),
          );
          const grown = yield* service.readSummary(WINDOW);
          assert.strictEqual(
            grown.buckets
              .filter((bucket) => bucket.provider === "pi")
              .reduce((total, bucket) => total + bucket.costUsd, 0),
            45,
          );
          yield* service.awaitPersisted;
          const restarted = yield* UsageService.make;
          assert.deepStrictEqual((yield* restarted.readSummary(WINDOW)).buckets, grown.buckets);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-pi-fork",
              home,
              ratesDocument: {
                "actual-model": {
                  input_cost_per_token: 1,
                  output_cost_per_token: 4,
                  cache_read_input_token_cost: 0.1,
                  cache_creation_input_token_cost: 2,
                },
              },
              settings: {
                ...settings,
                providerInstances: {
                  ...settings.providerInstances,
                  [ProviderInstanceId.make("pi-extra")]: {
                    driver: ProviderDriverKind.make("pi"),
                    enabled: false,
                    environment: [
                      {
                        name: "PI_CODING_AGENT_DIR",
                        value: NodePath.join(home, "pi"),
                        sensitive: false,
                      },
                    ],
                  },
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect("prices Pi usage mapped onto a Pi model at that model's rate", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const dir = NodePath.join(home, "pi", "sessions", "project");
      const message = (id: string, model: string) => ({
        type: "message",
        id,
        timestamp: "2026-08-01T10:00:00Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model,
          usage: { input: 10, output: 5 },
        },
      });
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(dir, "session.jsonl"),
          [
            { type: "session", id: "session" },
            message("released", "actual-model"),
            message("preview", "actual-model-preview"),
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n",
        );
      });
      const summary = yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        return yield* service.readSummary(WINDOW);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-pi-model-alias",
            home,
            ratesDocument: {
              "actual-model": { input_cost_per_token: 1, output_cost_per_token: 4 },
            },
            settings: {
              ...settings,
              usageModelAliases: { "anthropic/actual-model-preview": "anthropic/actual-model" },
            },
          }),
        ),
      );
      assert.deepStrictEqual(
        summary.buckets
          .filter((bucket) => bucket.provider === "pi")
          .map(({ model, records, unpricedRecords, costUsd, costSource }) => ({
            model,
            records,
            unpricedRecords,
            costUsd,
            costSource,
          })),
        [
          {
            model: "anthropic/actual-model",
            records: 2,
            unpricedRecords: 0,
            costUsd: 60,
            costSource: "modelPriced",
          },
        ],
      );
    }),
  );

  it.effect(
    "counts Copilot calls once across forks and prices tokens independently of premium requests",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const root = NodePath.join(home, "work-copilot", "session-state");
        const call = (id: string, sourceSessionId: string, model: string) =>
          encodeUnknownJsonString({
            type: "session.usage_record",
            id,
            timestamp: "2026-08-01T10:15:00Z",
            data: {
              usage: {
                accounting: { sourceSessionId },
                model,
                cost: 1,
                inputTokens: 100,
                cacheReadTokens: 60,
                cacheWriteTokens: 10,
                outputTokens: 20,
                reasoningTokens: 8,
              },
            },
          }) + "\n";
        const start = (sessionId: string) =>
          encodeUnknownJsonString({ type: "session.start", data: { sessionId } }) + "\n";
        const compaction = (id: string) =>
          encodeUnknownJsonString({
            type: "session.compaction_complete",
            id,
            timestamp: "2026-08-01T10:16:00Z",
            data: {
              model: "summary-model",
              tokensRemoved: 50000,
              compactionTokensUsed: {
                ...(id === "summary" ? { model: "summary-model" } : {}),
                requestCount: 2,
                inputTokens: 300000,
                cacheReadTokens: 30,
                cacheWriteTokens: 5,
                outputTokens: 7,
              },
            },
          }) + "\n";
        const original = call("a", "parent", "claude-example-7.3") + compaction("summary");
        const child = call("b", "child", "unknown-model");
        const fork = NodePath.join(root, "fork", "events.jsonl");
        // Read before the parent, with no calls of its own.
        const copy = NodePath.join(root, "a-copy", "events.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(root, "parent"), { recursive: true });
          await NodeFSP.mkdir(NodePath.dirname(fork), { recursive: true });
          await NodeFSP.mkdir(NodePath.dirname(copy), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(root, "parent", "events.jsonl"),
            start("parent") + original + child,
          );
          await NodeFSP.writeFile(copy, start("copy") + original + child);
          await NodeFSP.writeFile(
            fork,
            start("fork") + original + child + call("c", "fork", "claude-example-7.3"),
          );
          await NodeFSP.writeFile(
            NodePath.join(root, "other.jsonl"),
            call("d", "other", "unexpected"),
          );
        });
        yield* Effect.gen(function* () {
          const id = ProviderInstanceId.make("copilot-work");
          const config = yield* ServerSettings.ServerSettingsService;
          const defaults = (yield* config.getSettings).providerInstances;
          const setAccess = (
            usageAccess?: "allowed" | "denied",
            directory = NodePath.dirname(root),
          ) =>
            config.updateSettings({
              providerInstances: {
                ...defaults,
                [id]: {
                  driver: ProviderDriverKind.make("githubCopilot"),
                  enabled: true,
                  environment: [{ name: "COPILOT_HOME", value: directory, sensitive: false }],
                  ...(usageAccess ? { usageAccess } : {}),
                },
              },
            });
          yield* setAccess("denied");
          const service = yield* UsageService.make;
          const read = (reader: typeof service) =>
            reader.readSummary({ ...WINDOW, awaitRefresh: true });
          const denied = yield* read(service);
          assert.isEmpty(denied.buckets);
          yield* setAccess();
          const first = yield* read(service);
          assert.lengthOf(first.buckets, 3);
          // The parent, its subagent and the fork that made a call.
          assert.strictEqual(
            first.sources.find((s) => s.fingerprint.provider === "githubCopilot")?.distinctSessions,
            3,
          );
          const summary = first.buckets.find((b) => b.model === "summary-model");
          assert.strictEqual(summary?.records, 1);
          // Two 150k prompts stay below the 200k premium threshold.
          assert.closeTo(summary?.costUsd ?? NaN, 0.3, 1e-12);
          assert.deepStrictEqual(summary?.totals, {
            uncachedInputTokens: 299965,
            cachedInputTokens: 30,
            cacheCreationTokens: 5,
            outputTokens: 7,
            reasoningTokens: 0,
          });
          const priced = first.buckets.find((b) => b.model === "claude-example-7.3");
          assert.strictEqual(priced?.provider, "githubCopilot");
          assert.strictEqual(priced?.records, 2);
          assert.deepStrictEqual(priced?.totals, {
            uncachedInputTokens: 60,
            cachedInputTokens: 120,
            cacheCreationTokens: 20,
            outputTokens: 40,
            reasoningTokens: 16,
          });
          assert.closeTo(priced?.costUsd ?? NaN, 0.000352, 1e-12);
          assert.strictEqual(
            first.buckets.find((b) => b.model === "unknown-model")?.unpricedRecords,
            1,
          );
          yield* service.awaitPersisted;
          yield* Effect.promise(() =>
            NodeFSP.appendFile(fork, call("e", "fork", "unknown-model") + compaction("next")),
          );
          const restarted = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* read(restarted)), 94);
          yield* restarted.awaitPersisted;
          yield* setAccess("allowed", NodePath.join(home, "other-copilot"));
          const moved = yield* UsageService.make;
          assert.isEmpty((yield* moved.readSummary({ ...WINDOW, provisional: true })).buckets);
          yield* setAccess("denied");
          assert.isEmpty((yield* read(restarted)).buckets);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-copilot",
              home,
              settings,
              ratesDocument: {
                "summary-model": {
                  input_cost_per_token: 1e-6,
                  cache_read_input_token_cost: 1e-6,
                  cache_creation_input_token_cost: 1e-6,
                  output_cost_per_token: 0,
                  input_cost_per_token_above_200k_tokens: 2e-6,
                },
                "claude-example-7-3": {
                  input_cost_per_token: 0.000002,
                  output_cost_per_token: 0.000004,
                  cache_read_input_token_cost: 0.0000001,
                  cache_creation_input_token_cost: 0.000003,
                },
              },
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "reads Muse inference history once, persists appended usage, and reprices unknown models",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const museHome = NodePath.join(home, "configured-data", "muse");
        const dir = NodePath.join(museHome, "sessions", "2026", "08", "01", "parent");
        const child = NodePath.join(dir, "subagent", "child");
        const entry = (
          id: string,
          sessionId = "parent",
          timestamp = "2026-08-01T00:00:00Z",
          model = "muse-unknown",
        ) => ({
          schema_version: 1,
          record_type: "event",
          payload_type: "runtime.session",
          payload_schema_version: 1,
          id,
          recorded_at: Date.parse(timestamp) * 1000 + 999,
          stream: { kind: "session", id: sessionId },
          payload: {
            source_run_record_id: id,
            event: {
              kind: "model_completed",
              model,
              usage: {
                input_tokens: 100,
                cached_tokens: 60,
                cache_read_tokens: 60,
                cache_write_tokens: 10,
                output_tokens: 20,
                reasoning_tokens: 8,
              },
            },
          },
        });
        const parent = entry("inference-1");
        const review = {
          ...entry("review", "child"),
          payload_schema_version: 3,
          payload: {
            event: {
              ...parent.payload.event,
              kind: "automated_review_completed",
              model: { model_id: "priced-model" },
              usage: {
                input_tokens: 100,
                cached_input_tokens: 60,
                output_tokens: 20,
                reasoning_tokens: 8,
              },
            },
          },
        };
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(child, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "session.jsonl"),
            [
              parent,
              parent,
              {
                ...parent,
                payload: { event: { ...parent.payload.event, kind: "workflow_completed" } },
              },
              { ...parent, payload_type: "goal_usage_attribution" },
              entry("before", "parent", "2026-07-31T23:59:59.999Z"),
              entry("after", "parent", "2026-08-02T00:00:00Z"),
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n{broken}\n",
          );
          await NodeFSP.writeFile(
            NodePath.join(child, "session.jsonl"),
            [
              { ...parent, id: "copied-envelope", stream: { kind: "session", id: "child" } },
              entry("child-inference", "child"),
              review,
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n",
          );
          await NodeFSP.writeFile(
            NodePath.join(child, "telemetry.jsonl"),
            encodeUnknownJsonString(entry("not-a-session")) + "\n",
          );
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const window = {
            timeZone: "UTC",
            sinceDay: UsageDay.make("2026-08-01"),
            untilDay: UsageDay.make("2026-08-01"),
          };
          const muse = (summary: UsageSummary) =>
            summary.buckets.filter((bucket) => bucket.provider === "muse");
          const first = yield* service.readSummary({ ...window, awaitRefresh: true });
          const buckets = muse(first);
          assert.strictEqual(
            buckets.reduce((sum, b) => sum + b.records, 0),
            3,
          );
          assert.strictEqual(
            buckets.reduce((sum, b) => sum + totalTokens(b.totals), 0),
            360,
          );
          const unknown = buckets.find((b) => b.model === "muse-unknown");
          assert.strictEqual(unknown?.costSource, "unpriced");
          assert.strictEqual(unknown?.unpricedRecords, 2);
          assert.deepStrictEqual(unknown?.totals, {
            uncachedInputTokens: 60,
            cachedInputTokens: 120,
            cacheCreationTokens: 20,
            outputTokens: 40,
            reasoningTokens: 16,
          });
          const priced = buckets.find((b) => b.model === "priced-model");
          assert.strictEqual(priced?.costSource, "modelPriced");
          assert.closeTo(priced?.costUsd ?? NaN, 0.000172, 1e-12);
          assert.closeTo(priced?.cacheSavingsUsd ?? NaN, 0.000108, 1e-12);
          const sources = first.sources.filter((source) => source.fingerprint.provider === "muse");
          assert.strictEqual(sources.length, 1);
          assert.strictEqual(sources[0]?.scannedFiles, 2);
          assert.strictEqual(sources[0]?.distinctSessions, 2);
          const local = muse(
            yield* service.readSummary({ ...window, timeZone: "America/Los_Angeles" }),
          );
          assert.strictEqual(
            local.reduce((sum, b) => sum + b.records, 0),
            1,
          );
          assert.strictEqual(local[0]?.day, "2026-08-01");
          const hourly = muse(
            yield* service.readSummary({
              ...window,
              resolution: "hour",
              sinceTime: "2026-08-01T00:00:00.000Z",
              untilTime: "2026-08-02T00:00:00.000Z",
            }),
          );
          assert.strictEqual(
            hourly.reduce((sum, b) => sum + b.records, 0),
            3,
          );
          const appended = encodeUnknownJsonString(entry("appended", "child"));
          const file = NodePath.join(child, "session.jsonl");
          yield* Effect.promise(() => NodeFSP.appendFile(file, appended.slice(0, -10)));
          assert.deepStrictEqual(muse(yield* service.readSummary(window)), buckets);
          yield* service.awaitPersisted;
          const restarted = yield* UsageService.make;
          yield* Effect.promise(() => NodeFSP.appendFile(file, appended.slice(-10) + "\n"));
          const grown = muse(yield* restarted.readSummary(window));
          assert.strictEqual(
            grown.reduce((sum, b) => sum + b.records, 0),
            4,
          );
          assert.strictEqual(
            grown.reduce((sum, b) => sum + totalTokens(b.totals), 0),
            480,
          );
          const settingsService = yield* ServerSettings.ServerSettingsService;
          yield* settingsService.updateSettings({
            usagePriceOverrides: {
              "muse-unknown": {
                inputCostPerMillionTokens: 2,
                outputCostPerMillionTokens: 4,
                cacheReadCostPerMillionTokens: 0.2,
                cacheWriteCostPerMillionTokens: 1,
              },
            },
          });
          const repriced = muse(yield* restarted.readSummary(window)).find(
            (b) => b.model === "muse-unknown",
          );
          assert.strictEqual(repriced?.unpricedRecords, 0);
          assert.closeTo(repriced?.costUsd ?? NaN, 0.000486, 1e-12);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-muse",
              home,
              environment: { XDG_DATA_HOME: NodePath.dirname(museHome) },
              museUsageHome: MuseUsageHome.MuseUsageHome.of({
                resolve: ({ environment }) =>
                  Effect.succeedSome(NodePath.join(environment.XDG_DATA_HOME ?? home, "muse")),
              }),
              settings: {
                ...settings,
                providerInstances: {
                  ...settings.providerInstances,
                  [ProviderInstanceId.make("muse")]: {
                    driver: ProviderDriverKind.make("muse"),
                    enabled: false,
                  },
                  [ProviderInstanceId.make("muse-alias")]: {
                    driver: ProviderDriverKind.make("muse"),
                    enabled: false,
                  },
                },
              },
              ratesDocument: {
                "priced-model": {
                  input_cost_per_token: 0.000002,
                  output_cost_per_token: 0.000004,
                  cache_read_input_token_cost: 0.0000002,
                  cache_creation_input_token_cost: 0.0000002,
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect("returns other providers' usage while Muse home discovery is still pending", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      const museStarted = yield* Deferred.make<void>();
      const museReady = yield* Deferred.make<string>();
      const museHome = NodePath.join(home, "muse");
      yield* Effect.promise(() =>
        NodeFSP.mkdir(NodePath.join(museHome, "sessions"), { recursive: true }),
      );
      const museSources = (summary: UsageSummary) =>
        summary.sources
          .filter((source) => source.fingerprint.provider === "muse")
          .map((source) => [source.fingerprint.resolvedHomePath, source.status, source.refreshing]);
      const [pending, refreshed] = yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const read = yield* Effect.forkChild(service.readSummary(WINDOW));
        yield* Deferred.await(museStarted);
        const pending = yield* Fiber.join(read);
        const refresh = yield* Effect.forkChild(
          service.readSummary({ ...WINDOW, awaitRefresh: true }),
        );
        yield* Deferred.succeed(museReady, museHome);
        return [pending, yield* Fiber.join(refresh)] as const;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-muse-pending",
            home,
            museUsageHome: MuseUsageHome.MuseUsageHome.of({
              resolve: ({ awaitRefresh }) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(museStarted, undefined);
                  if (awaitRefresh) {
                    return Option.some(yield* Deferred.await(museReady));
                  }
                  const ready = yield* Deferred.poll(museReady);
                  return Option.isSome(ready) ? Option.some(yield* ready.value) : Option.none();
                }),
            }),
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("muse")]: {
                  driver: ProviderDriverKind.make("muse"),
                  enabled: false,
                },
              },
            },
          }),
        ),
      );
      assert.strictEqual(totalOutputTokens(pending), 5);
      assert.deepStrictEqual(museSources(pending), [["muse", "ok", true]]);
      assert.deepStrictEqual(museSources(refreshed), [
        [NodePath.join(museHome, "sessions"), "ok", undefined],
      ]);
    }),
  );

  it.effect("identifies a transcript directory created after the server first read usage", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const scope = "0123456789abcdef0123456789abcdef";
      const dir = NodePath.join(home, "pi", "sessions");
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const piFingerprint = (summary: UsageSummary) =>
          summary.sources.find((source) => source.fingerprint.provider === "pi")?.fingerprint;
        const missing = piFingerprint(yield* service.readSummary(WINDOW));
        assert.strictEqual(missing?.resolvedHomePath, dir);
        assert.isUndefined(missing?.physicalSourceId);
        yield* Effect.promise(() => NodeFSP.mkdir(dir, { recursive: true }));
        assert.strictEqual(
          piFingerprint(yield* service.readSummary(WINDOW))?.physicalSourceId,
          physicalSourceIdOf(scope, yield* Effect.promise(() => NodeFSP.realpath(dir))),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-physical-source-created",
            home,
            settings,
            // The native Windows server reads identity from realpath alone.
            platform: "win32",
            environment: { [DESKTOP_HOST_SCOPE_ENV]: scope },
          }),
        ),
      );
    }),
  );

  it.effect(
    "reports missing Pi history and skips malformed records without losing valid usage",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const missing = yield* service.readSummary(WINDOW);
          assert.strictEqual(
            missing.sources.find((source) => source.fingerprint.provider === "pi")?.status,
            "missing",
          );
          const dir = NodePath.join(home, "pi", "sessions");
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(dir, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(dir, "session.jsonl"),
              [
                "{broken",
                "null",
                encodeUnknownJsonString({ type: "session", id: "valid" }),
                encodeUnknownJsonString({
                  type: "message",
                  id: "bad",
                  timestamp: "invalid",
                  message: {
                    role: "assistant",
                    provider: "openai",
                    model: "model",
                    usage: { input: 100 },
                  },
                }),
                encodeUnknownJsonString({
                  type: "message",
                  id: "valid",
                  timestamp: "2026-08-01T10:00:00Z",
                  message: {
                    role: "assistant",
                    provider: "openai",
                    model: "model",
                    usage: {
                      input: -1,
                      cacheRead: "100",
                      output: 7,
                      reasoning: 50,
                      cost: { total: -1 },
                    },
                  },
                }),
              ].join("\n") + "\n",
            );
          });
          const summary = yield* service.readSummary(WINDOW);
          const pi = summary.buckets.filter((bucket) => bucket.provider === "pi");
          assert.strictEqual(pi.length, 1);
          assert.strictEqual(pi[0] && totalTokens(pi[0].totals), 7);
          assert.strictEqual(pi[0]?.totals.reasoningTokens, 7);
          assert.strictEqual(pi[0]?.costSource, "unpriced");
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-pi-malformed", home, settings })),
        );
      }),
  );

  it.effect("discovers Pi history in its default home and directory overrides", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      for (const [agentDir, sessionDir, relativeDir, launchArgs, instanceHome, platform] of [
        [undefined, undefined, ".pi/agent/sessions", undefined],
        ["~/custom-pi", undefined, "custom-pi/sessions", undefined],
        ["~/spaced-pi ", "", "spaced-pi /sessions", undefined],
        ["~/ignored-pi", "~/custom-sessions", "custom-sessions", undefined],
        ["~/ignored-pi", NodePath.join(home, "absolute-sessions"), "absolute-sessions", undefined],
        ["~/ignored-pi", NodePath.join(home, "spaced-sessions "), "spaced-sessions ", undefined],
        ["~/ignored-pi", undefined, "launch-sessions", "--session-dir ~/launch-sessions"],
        [
          "~/ignored-pi",
          undefined,
          "instance-home /launch-sessions",
          "--session-dir ~/launch-sessions",
          "instance-home ",
        ],
        [
          "~/ignored-pi",
          undefined,
          "windows-profile/launch-sessions",
          "--session-dir ~/launch-sessions",
          "windows-profile",
          "win32",
        ],
        [undefined, undefined, "pi-home/.pi/agent/sessions", undefined, "pi-home"],
        ["~/custom-pi", undefined, "pi-agent-home/custom-pi/sessions", undefined, "pi-agent-home"],
        [
          "~/ignored-pi",
          "~/custom-sessions",
          "pi-session-home/custom-sessions",
          undefined,
          "pi-session-home",
        ],
      ] as const) {
        const dir = NodePath.join(home, relativeDir);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(dir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "session.jsonl"),
            [
              { type: "session", id: relativeDir },
              {
                type: "usage",
                id: "warm",
                timestamp: "2026-08-01T10:00:00Z",
                provider: "openai",
                model: "model",
                usage: { input: 7 },
              },
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n",
          );
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const summary = yield* service.readSummary(WINDOW);
          const pi = summary.buckets.filter((bucket) => bucket.provider === "pi");
          assert.strictEqual(pi.length, 1);
          assert.strictEqual(pi[0]?.totals.uncachedInputTokens, 7);
          assert.strictEqual(
            summary.sources.find((source) => source.fingerprint.provider === "pi")?.fingerprint
              .resolvedHomePath,
            dir,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-pi-" + relativeDir.replaceAll("/", "-"),
              home,
              settings:
                launchArgs === undefined && instanceHome === undefined
                  ? settings
                  : {
                      ...settings,
                      providerInstances: {
                        ...settings.providerInstances,
                        [ProviderInstanceId.make("pi")]: {
                          driver: ProviderDriverKind.make("pi"),
                          config: launchArgs === undefined ? {} : { launchArgs },
                          environment:
                            instanceHome === undefined
                              ? []
                              : [
                                  {
                                    name: platform === "win32" ? "USERPROFILE" : "HOME",
                                    value: NodePath.join(home, instanceHome),
                                    sensitive: false,
                                  },
                                ],
                        },
                      },
                    },
              environment: {
                PI_CODING_AGENT_DIR: agentDir,
                PI_CODING_AGENT_SESSION_DIR: sessionDir,
              },
              platform: platform ?? "linux",
            }),
          ),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
      }
    }),
  );

  it.effect("reads shared managed default and disabled extra account history once", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const summary = yield* Effect.gen(function* () {
        for (const [id, output] of [
          ["codex", 17],
          ["codex-personal", 23],
        ] as const) {
          const sessions = NodePath.join(home, "shared-codex", "sessions");
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(sessions, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(sessions, `${id}-rollout.jsonl`),
              [
                { type: "session_meta", payload: { id } },
                { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
                {
                  type: "event_msg",
                  timestamp: "2026-08-01T10:00:00Z",
                  payload: {
                    type: "token_count",
                    info: { last_token_usage: { input_tokens: 10, output_tokens: output } },
                  },
                },
              ]
                .map((line) => encodeUnknownJsonString(line))
                .join("\n") + "\n",
            );
          });
        }
        const service = yield* UsageService.make;
        return yield* service.readSummary(WINDOW);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-managed-accounts",
            home,
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: {
                    setupMode: "managed",
                    homePath: NodePath.join(home, "shared-codex"),
                  },
                },
                [ProviderInstanceId.make("codex-personal")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: false,
                  config: {
                    setupMode: "managed",
                    homePath: NodePath.join(home, "shared-codex"),
                    shadowHomePath: NodePath.join(home, "personal-shadow"),
                  },
                  environment: [
                    {
                      name: "CODEX_HOME",
                      value: NodePath.join(home, "ignored-environment"),
                      sensitive: false,
                    },
                  ],
                },
              },
            },
          }),
        ),
      );
      assert.strictEqual(totalOutputTokens(summary), 40);
      assert.strictEqual(
        summary.sources.filter(
          (source) => source.fingerprint.provider === "codex" && source.status === "ok",
        ).length,
        1,
      );
    }),
  );

  it.effect.each([
    { label: "default", retention: undefined, cutoff: CURSOR_NOW - 92 * 24 * HOUR_MS },
    { label: "unlimited", retention: "unlimited" as const, cutoff: 0 },
    { label: "36500 days", retention: 36500, cutoff: 0 },
  ])(
    "propagates the $label cutoff and restores the Cursor account cache after a restart",
    ({ retention, cutoff }) =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        yield* TestClock.setTime(CURSOR_NOW);
        const before = makeFakeCursor();
        before.state.events = [
          { timestampMs: CURSOR_NOW - 30 * HOUR_MS, outputTokens: 5 },
          { timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 },
        ];
        yield* Effect.gen(function* () {
          const first = yield* makeWithCursor(before.read);
          const original = yield* first.readSummary({ ...WINDOW, awaitRefresh: true });
          assert.deepStrictEqual(before.state.calls, [{ sinceMs: cutoff, untilMs: CURSOR_NOW }]);
          yield* first.awaitPersisted;

          const after = makeFakeCursor();
          after.state.events = before.state.events;
          const restarted = yield* makeWithCursor(after.read);
          const restored = yield* restarted.readSummary(WINDOW);
          assert.isUndefined(cursorSource(restored)?.refreshing);
          assert.deepStrictEqual(restored.buckets, original.buckets);
          assert.deepStrictEqual(cursorSource(restored), cursorSource(original));
          assert.strictEqual(after.state.calls.length, 0);

          yield* TestClock.adjust(Duration.minutes(2));
          const refreshed = yield* restarted.readSummary({ ...WINDOW, awaitRefresh: true });
          assert.deepStrictEqual(refreshed.buckets, original.buckets);
          assert.deepStrictEqual(after.state.calls, [
            { sinceMs: CURSOR_NOW - HOUR_MS, untilMs: CURSOR_NOW + 2 * 60 * 1000 },
          ]);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-cursor-restart",
              environment: { CURSOR_API_KEY: "test-key" },
              home,
              settings: {
                ...settings,
                ...(retention === undefined ? {} : { usageHistoryRetentionDays: retention }),
              },
            }),
          ),
        );
      }),
  );

  it.effect("widens Cursor history after awaiting a shared narrower refresh", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      const cursor = makeFakeCursor();
      cursor.state.gate = yield* Deferred.make<void>();
      cursor.state.started = yield* Deferred.make<void>();
      cursor.state.events = [
        { timestampMs: CURSOR_NOW - 120 * 24 * HOUR_MS, outputTokens: 5 },
        { timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 },
      ];
      const context = yield* Layer.build(
        layerCursorUsageAccounts(
          Layer.succeed(CursorAccountReader.CursorAccountReader, { read: cursor.read }),
        ).pipe(
          Layer.provide(
            layerService({
              prefix: "usage-service-cursor-shared-refresh",
              home,
              settings,
              platform: "darwin",
            }),
          ),
        ),
      );
      const accounts = Context.get(context, CursorUsageAccounts.CursorUsageAccounts);
      const input = {
        instances: [
          {
            instanceId: ProviderInstanceId.make("cursor"),
            environment: { CURSOR_API_KEY: "test-key" },
          },
        ],
        windowStartMs: 0,
        retentionCutoffMs: CURSOR_NOW - 92 * 24 * HOUR_MS,
        awaitRefresh: false,
      };
      const narrow = yield* accounts.scan(input);
      assert.isTrue(narrow[0]?.refreshing);
      yield* Deferred.await(cursor.state.started);
      const wider = yield* accounts
        .scan({ ...input, retentionCutoffMs: 0, awaitRefresh: true })
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.strictEqual(cursor.state.calls.length, 1);
      yield* Deferred.succeed(cursor.state.gate, undefined);
      const sources = yield* Fiber.join(wider);
      assert.deepStrictEqual(cursor.state.calls, [
        { sinceMs: input.retentionCutoffMs, untilMs: CURSOR_NOW },
        { sinceMs: 0, untilMs: input.retentionCutoffMs },
      ]);
      assert.strictEqual(sources[0]?.status, "ok");
      assert.deepStrictEqual(
        sources[0]?.files?.flatMap((file) =>
          file.records.map(({ timestampMs, totals }) => ({
            timestampMs,
            outputTokens: totals.outputTokens,
          })),
        ),
        cursor.state.events,
      );
      yield* accounts.awaitPersisted;
    }),
  );

  it.effect("fills gaps in Cursor account history with recorded turns, counting each once", () =>
    Effect.gen(function* () {
      const { home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      const cursor = makeFakeCursor();
      const layer = (prefix: string) =>
        layerService({
          prefix,
          home,
          environment: { CURSOR_API_KEY: "test-key" },
          settings: {
            providerInstances: {
              [ProviderInstanceId.make("cursor")]: { driver: ProviderDriverKind.make("cursor") },
              [ProviderInstanceId.make("cursor-hidden")]: {
                driver: ProviderDriverKind.make("cursor"),
                usageAccess: "denied",
              },
            },
          },
          ratesDocument: {
            "xai/grok-4.7": {
              input_cost_per_token: 1e-6,
              cache_read_input_token_cost: 1e-6,
              output_cost_per_token: 0,
              input_cost_per_token_above_200k_tokens: 2e-6,
            },
          },
        });
      const read = { ...WINDOW, awaitRefresh: true };
      const reported = { timestampMs: CURSOR_NOW - HOUR_MS / 2 + 2_000, outputTokens: 20 };

      const stale = yield* Effect.gen(function* () {
        const sessionId = "conversation-1";
        yield* seedCursorTurn({
          id: "old",
          sessionId,
          startedAtMs: CURSOR_NOW - 30 * HOUR_MS,
          outputTokens: 10,
          deleted: true,
        });
        yield* seedCursorTurn({
          id: "new",
          sessionId,
          startedAtMs: CURSOR_NOW - HOUR_MS / 2,
          outputTokens: 20,
        });
        yield* seedCursorTurn({
          id: "next",
          sessionId,
          startedAtMs: CURSOR_NOW - HOUR_MS / 2 + 3 * 60_000,
          outputTokens: 40,
        });
        yield* seedCursorTurn({
          id: "hidden",
          sessionId: "conversation-2",
          startedAtMs: CURSOR_NOW - 2 * HOUR_MS,
          outputTokens: 500,
          instanceId: "cursor-hidden",
        });
        const service = yield* makeWithCursor(cursor.read);
        const empty = yield* service.readSummary(read);
        assert.deepStrictEqual(
          empty.buckets.map(({ model, totals }) => [model, totals.outputTokens]),
          [
            ["grok-4.7", 10],
            ["grok-4.7", 60],
          ],
        );
        // A turn sums many requests, so its total does not reach the long-context rate.
        assert.closeTo(empty.buckets[0]!.costUsd, 1, 1e-9);
        assert.strictEqual(empty.buckets[0]!.t3CostUsd, 1);

        // The event replaces only its own turn, not the one that followed two minutes later.
        cursor.state.events = [reported];
        yield* TestClock.adjust(Duration.minutes(2));
        const filled = yield* service.readSummary(read);
        assert.strictEqual(totalOutputTokens(filled), 70);
        assert.strictEqual(
          filled.sources.reduce((sum, source) => sum + source.distinctSessions, 0),
          1,
        );
        return empty;
      }).pipe(Effect.provide(layer("cursor-turns-a")));

      // Another machine already read the events for both newer turns.
      cursor.state.events = [
        reported,
        { timestampMs: reported.timestampMs + 3 * 60_000, outputTokens: 40 },
      ];
      const fresh = yield* Effect.gen(function* () {
        const service = yield* makeWithCursor(cursor.read);
        return yield* service.readSummary(read);
      }).pipe(Effect.provide(layer("cursor-turns-b")));
      const merged = mergeUsage(
        [
          { environmentId: EnvironmentId.make("a"), label: "a", summary: stale },
          { environmentId: EnvironmentId.make("b"), label: "b", summary: fresh },
        ],
        fresh.contractVersion,
      );
      assert.strictEqual(merged.outputTokens, 70);
      assert.strictEqual(merged.sessions, 1);
    }),
  );

  it.effect("reads the Cursor account of an API key or T3 sign-in instead of a CLI login", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const signIn = new TextEncoder().encode(
        encodeUnknownJsonString({
          version: 1,
          backendUrl: "https://api2.cursor.sh",
          apiKey: "signed-in-key",
          createdAtMs: 0,
        }),
      );
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(home, ".cursor"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(home, ".cursor", "auth.json"),
          '{"accessToken":"stale-cli-token"}',
        );
      });
      for (const [index, testCase] of [
        { environment: { CURSOR_API_KEY: "environment-key" }, stored: Option.none() },
        { environment: {}, stored: Option.some(signIn) },
        { environment: {}, stored: Option.none() },
      ].entries()) {
        const cursor = makeFakeCursor();
        const summary = yield* Effect.gen(function* () {
          const service = yield* makeWithCursor(cursor.read);
          return yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        }).pipe(
          Effect.provide(
            layerService({
              prefix: `usage-service-cursor-api-key-${index}`,
              home,
              settings,
              platform: "darwin",
              environment: testCase.environment,
              secretStore: { get: () => Effect.succeed(testCase.stored) },
            }),
          ),
        );
        if (index === 2) {
          assert.deepStrictEqual(cursor.state.credentials, []);
          assert.isUndefined(cursorSource(summary));
          continue;
        }
        assert.deepStrictEqual(cursor.state.credentials, [
          { kind: "apiKey", apiKey: index === 0 ? "environment-key" : "signed-in-key" },
        ]);
        assert.strictEqual(cursorSource(summary)?.status, "ok");
      }
    }),
  );

  it.effect("does not show a previous Cursor account's history after the API key changes", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      let apiKey = "first-account-key";
      const signIn = () =>
        Option.some(
          new TextEncoder().encode(
            encodeUnknownJsonString({
              version: 1,
              backendUrl: "https://api2.cursor.sh",
              apiKey,
              createdAtMs: 0,
            }),
          ),
        );
      const cursor = makeFakeCursor();
      cursor.state.events = [{ timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 }];
      yield* Effect.gen(function* () {
        const service = yield* makeWithCursor(cursor.read);
        const first = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        assert.isTrue(first.buckets.some((bucket) => bucket.provider === "cursor"));

        apiKey = "second-account-key";
        cursor.state.error = "Cursor account usage could not be read.";
        const second = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        assert.isFalse(second.buckets.some((bucket) => bucket.provider === "cursor"));
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-cursor-key-change",
            home,
            settings,
            platform: "darwin",
            environment: {},
            secretStore: { get: () => Effect.sync(signIn) },
          }),
        ),
      );
    }),
  );

  it.effect("loads Cursor history that cannot be read in one request within the deadline", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      const cursor = makeFakeCursor();
      cursor.state.events = [
        { timestampMs: CURSOR_NOW - 40 * HOUR_MS, outputTokens: 7 },
        { timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 5 },
      ];
      // A large account: a window wider than half a day has too many pages for the read deadlines.
      const read: CursorAccountReader.CursorAccountReader["Service"]["read"] = (
        credential,
        sinceMs,
        untilMs,
      ) =>
        untilMs - sinceMs > 12 * HOUR_MS
          ? Effect.succeed({
              accountKey: cursor.state.accountKey,
              records: [],
              missing: false,
              error: "Cursor account usage could not be read.",
            })
          : cursor.read(credential, sinceMs, untilMs);
      yield* Effect.gen(function* () {
        const service = yield* makeWithCursor(read);
        let summary = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        for (let attempt = 1; attempt < 10 && totalOutputTokens(summary) < 12; attempt++) {
          yield* TestClock.adjust("2 minutes");
          summary = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        }
        assert.strictEqual(totalOutputTokens(summary), 12);

        // Failed reads during an outage narrow the span; it widens back once reads work again.
        cursor.state.error = "Cursor account usage could not be read.";
        for (let attempt = 0; attempt < 20; attempt++) {
          yield* TestClock.adjust("2 minutes");
          yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        }
        cursor.state.error = null;
        yield* TestClock.adjust("10 hours");
        cursor.state.events.push({ timestampMs: CURSOR_NOW + 10 * HOUR_MS, outputTokens: 3 });
        const callsBeforeRecovery = cursor.state.calls.length;
        summary = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        assert.strictEqual(totalOutputTokens(summary), 15);
        assert.isBelow(cursor.state.calls.length - callsBeforeRecovery, 20);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-cursor-large-account",
            home,
            settings,
            platform: "darwin",
            environment: {},
            secretStore: {
              get: () =>
                Effect.succeedSome(
                  new TextEncoder().encode(
                    encodeUnknownJsonString({
                      version: 1,
                      backendUrl: "https://api2.cursor.sh",
                      apiKey: "large-account-key",
                      createdAtMs: 0,
                    }),
                  ),
                ),
            },
          }),
        ),
      );
    }),
  );

  it.effect("keeps a new Cursor key's refresh visible beside a failing key", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const cursor = makeFakeCursor();
      let inFlight = 0;
      let mostInFlight = 0;
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const context = yield* Layer.build(
          layerCursorUsageAccounts(
            Layer.succeed(CursorAccountReader.CursorAccountReader, {
              read: (credential, sinceMs, untilMs) =>
                Effect.gen(function* () {
                  inFlight++;
                  mostInFlight = Math.max(mostInFlight, inFlight);
                  if (credential.apiKey === "failing-key") {
                    yield* Deferred.await(started);
                    return {
                      accountKey: null,
                      records: [],
                      missing: false,
                      error: "Cursor account usage could not be read.",
                    };
                  }
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(gate);
                  return yield* cursor.read(credential, sinceMs, untilMs);
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      inFlight--;
                    }),
                  ),
                ),
            }),
          ),
        );
        const accounts = Context.get(context, CursorUsageAccounts.CursorUsageAccounts);
        const scan = (awaitRefresh: boolean) =>
          accounts.scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("cursor"),
                environment: { CURSOR_API_KEY: "failing-key" },
              },
              {
                instanceId: ProviderInstanceId.make("cursor-work"),
                environment: { CURSOR_API_KEY: "new-key" },
              },
              {
                instanceId: ProviderInstanceId.make("cursor-third"),
                environment: { CURSOR_API_KEY: "third-key" },
              },
              {
                instanceId: ProviderInstanceId.make("cursor-fourth"),
                environment: { CURSOR_API_KEY: "fourth-key" },
              },
            ],
            windowStartMs: 0,
            retentionCutoffMs: 0,
            awaitRefresh,
          });
        const first = yield* Effect.forkChild(scan(true));
        yield* Deferred.await(started);
        const sources = yield* scan(false);
        assert.isTrue(sources.some((source) => source.refreshing === true));
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        assert.strictEqual(mostInFlight, 2);
        assert.strictEqual(inFlight, 0);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-cursor-new-key",
            home,
            settings,
            platform: "linux",
            environment: {},
          }),
        ),
      );
    }),
  );

  it.effect("reports one Cursor source when two API keys belong to the same account", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      const cursor = makeFakeCursor();
      cursor.state.events = [{ timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 }];
      let revoked = false;
      yield* Effect.gen(function* () {
        const service = yield* makeWithCursor((credential, sinceMs, untilMs) =>
          revoked && (credential as { apiKey?: string }).apiKey === "second-key"
            ? Effect.succeed({
                accountKey: null,
                records: [],
                missing: false,
                error: "Cursor account usage could not be read.",
              })
            : cursor.read(credential, sinceMs, untilMs),
        );
        const first = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        assert.strictEqual(cursor.state.credentials.length, 2);
        assert.deepStrictEqual(
          cursorSources(first).map((source) => source.distinctSessions),
          [1],
        );

        // The revoked key keeps its stale cache, which must not replace the working key's history.
        revoked = true;
        cursor.state.events.push({ timestampMs: CURSOR_NOW + 60 * 1000, outputTokens: 5 });
        yield* TestClock.adjust(Duration.minutes(2));
        const second = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        assert.deepStrictEqual(
          cursorSources(second).map((source) => source.status),
          ["ok"],
        );
        assert.strictEqual(totalOutputTokens(second), 12);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-cursor-shared-account",
            home,
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("cursor")]: {
                  driver: ProviderDriverKind.make("cursor"),
                  environment: [{ name: "CURSOR_API_KEY", value: "first-key", sensitive: true }],
                },
                [ProviderInstanceId.make("cursor-work")]: {
                  driver: ProviderDriverKind.make("cursor"),
                  environment: [{ name: "CURSOR_API_KEY", value: "second-key", sensitive: true }],
                },
              },
            },
            platform: "darwin",
            environment: {},
          }),
        ),
      );
    }),
  );

  it.effect(
    "includes OpenCode history but does not substitute desktop usage for an unavailable Cursor account",
    () =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        const root = NodePath.join(home, "opencode");
        const message = yield* encodeUnknownJson({
          id: "msg_1",
          sessionID: "session-1",
          role: "assistant",
          modelID: "example-model",
          time: { created: Date.parse("2026-08-01T10:00:00Z") },
          tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 20, write: 3 } },
        });
        const bubble = yield* encodeUnknownJson({
          type: 2,
          createdAt: "2026-08-01T10:00:00Z",
          modelInfo: { modelName: "example-model" },
          tokenCount: { inputTokens: 100, outputTokens: 20 },
        });
        yield* Effect.promise(async () => {
          const directory = NodePath.join(root, "storage", "message", "session-1");
          await NodeFSP.mkdir(directory, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(directory, "msg_1.json"), message);
          const desktop = NodePath.join(home, "config", "Cursor", "User", "globalStorage");
          await NodeFSP.mkdir(desktop, { recursive: true });
          const db = new NodeSqlite.DatabaseSync(NodePath.join(desktop, "state.vscdb"));
          try {
            db.exec("CREATE TABLE cursorDiskKV (key TEXT, value TEXT)");
            db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
              "bubbleId:session:assistant",
              bubble,
            );
          } finally {
            db.close();
          }
        });
        const service = yield* UsageService.make.pipe(
          Effect.provide(layerService({ prefix: "usage-service-opencode", home, settings })),
        );
        const summary = yield* service.readSummary(WINDOW);
        assert.strictEqual(summary.buckets[0]?.provider, "opencode");
        assert.isFalse(summary.buckets.some((bucket) => bucket.provider === "cursor"));
        assert.isFalse(summary.sources.some((source) => source.fingerprint.provider === "cursor"));
        assert.strictEqual(
          summary.buckets[0]?.sourcePath,
          yield* Effect.promise(() => NodeFSP.realpath(root)),
        );
        assert.strictEqual(summary.buckets[0]?.totals.outputTokens, 7);
        assert.strictEqual(
          summary.sources.find((source) => source.fingerprint.provider === "opencode")
            ?.distinctSessions,
          1,
        );
      }),
  );

  it.effect("counts unpriced tokens from the unpriced records of a mixed model", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const message = (id: string, cost: number, input: number, output: number, minute: number) =>
        encodeUnknownJson({
          id,
          sessionID: "session-1",
          role: "assistant",
          modelID: "acme-coder-1",
          providerID: "acme",
          time: { created: Date.parse(`2026-08-01T10:0${minute}:00Z`) },
          cost,
          tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 } },
        });
      const priced = yield* message("msg_priced", 1, 60, 40, 0);
      const unpriced = yield* message("msg_unpriced", 0, 9_000, 900, 1);
      yield* Effect.promise(async () => {
        const directory = NodePath.join(home, "opencode", "storage", "message", "session-1");
        await NodeFSP.mkdir(directory, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(directory, "msg_priced.json"), priced);
        await NodeFSP.writeFile(NodePath.join(directory, "msg_unpriced.json"), unpriced);
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(layerService({ prefix: "usage-service-unpriced-tokens", home, settings })),
      );
      const summary = yield* service.readSummary(WINDOW);
      const model = mergeUsage(
        [{ environmentId: EnvironmentId.make("local"), label: "local", summary }],
        summary.contractVersion,
      ).models.find((entry) => entry.model === "acme-coder-1");

      assert.strictEqual(model?.costUsd, 1);
      assert.strictEqual(model?.totalTokens, 10_000);
      assert.strictEqual(model?.unpricedTokens, 9_900);
    }),
  );

  it.effect("includes host and merged OpenCode instance histories once across list aliases", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const hostRoot = NodePath.join(home, "opencode");
      const instanceRoot = NodePath.join(home, "opencode-work");
      const alias = NodePath.join(home, "opencode-alias");
      const dataHome = NodePath.join(home, "data");
      const xdgRoot = NodePath.join(dataHome, "opencode");
      const histories = [
        { root: hostRoot, id: "host", output: 5 },
        { root: instanceRoot, id: "work", output: 7 },
        { root: xdgRoot, id: "xdg", output: 11 },
      ];
      yield* Effect.promise(async () => {
        for (const { root, id, output } of histories) {
          const directory = NodePath.join(root, "storage", "message", "session-1");
          await NodeFSP.mkdir(directory, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(directory, `${id}.json`),
            encodeUnknownJsonString({
              role: "assistant",
              modelID: "example-model",
              time: { created: Date.parse("2026-08-01T10:00:00Z") },
              tokens: { input: 10, output },
            }),
          );
        }
        await NodeFSP.symlink(instanceRoot, alias, "junction");
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-opencode-instances",
            home,
            environment: { XDG_DATA_HOME: dataHome },
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("opencode-work")]: {
                  driver: ProviderDriverKind.make("opencode"),
                  environment: [
                    {
                      name: "OPENCODE_DATA_DIR",
                      value: ` ${instanceRoot}, ${alias} `,
                      sensitive: false,
                    },
                  ],
                },
                [ProviderInstanceId.make("opencode-xdg")]: {
                  driver: ProviderDriverKind.make("opencode"),
                  environment: [{ name: "OPENCODE_DATA_DIR", value: "", sensitive: false }],
                },
              },
            },
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      const sources = summary.sources.filter(
        (source) => source.fingerprint.provider === "opencode",
      );
      const expectedRoots = yield* Effect.forEach(
        histories,
        ({ root }) => Effect.promise(() => NodeFSP.realpath(root)),
        { concurrency: 4 },
      );
      assert.deepStrictEqual(
        sources.map((source) => source.fingerprint.resolvedHomePath).sort(),
        expectedRoots.sort(),
      );
      assert.deepStrictEqual(
        summary.buckets
          .filter((bucket) => bucket.provider === "opencode")
          .map((bucket) => bucket.totals.outputTokens)
          .sort((a, b) => a - b),
        [5, 7, 11],
      );
    }),
  );

  it.effect("counts aliased OpenCode and Antigravity directories once", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const opencode = NodePath.join(home, "opencode-store");
      const opencodeAlias = NodePath.join(home, "opencode-alias");
      const conversations = NodePath.join(home, "antigravity-conversations");
      const antigravityA = NodePath.join(home, "antigravity-a");
      const antigravityB = NodePath.join(home, "antigravity-b");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(opencode);
        await NodeFSP.symlink(opencode, opencodeAlias, "junction");
        await NodeFSP.mkdir(conversations);
        await NodeFSP.mkdir(antigravityA);
        await NodeFSP.mkdir(antigravityB);
        await NodeFSP.symlink(
          conversations,
          NodePath.join(antigravityA, "conversations"),
          "junction",
        );
        await NodeFSP.symlink(
          conversations,
          NodePath.join(antigravityB, "conversations"),
          "junction",
        );
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-aliased-roots-test",
            home,
            settings,
            environment: {
              OPENCODE_DATA_DIR: `${opencode},${opencodeAlias}`,
              ANTIGRAVITY_DATA_DIR: `${antigravityA},${antigravityB}`,
            },
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      const sourcesFor = (provider: "opencode" | "antigravity") =>
        summary.sources.filter(
          (source) =>
            source.fingerprint.provider === provider &&
            !source.fingerprint.resolvedHomePath.endsWith("antigravity-acp"),
        );
      assert.strictEqual(sourcesFor("opencode").length, 1);
      assert.strictEqual(sourcesFor("antigravity").length, 1);
      assert.strictEqual(
        sourcesFor("opencode")[0]?.fingerprint.resolvedHomePath,
        yield* Effect.promise(() => NodeFSP.realpath(opencode)),
      );
      assert.strictEqual(
        sourcesFor("antigravity")[0]?.fingerprint.resolvedHomePath,
        yield* Effect.promise(() => NodeFSP.realpath(conversations)),
      );
    }),
  );

  it.effect("reads Antigravity history from each instance's data directory", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const first = NodePath.join(home, "antigravity-first");
      const second = NodePath.join(home, "antigravity-second");
      yield* Effect.promise(async () => {
        for (const [dir, outputTokens] of [
          [first, 7],
          [second, 11],
        ] as const) {
          await NodeFSP.mkdir(dir);
          const db = new NodeSqlite.DatabaseSync(
            NodePath.join(dir, `${NodePath.basename(dir)}.db`),
          );
          try {
            db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            // Step protobuf: 100 input tokens, distinct output tokens, and 2026-08-01T10:00Z.
            const metadata = new Uint8Array([
              0x4a,
              4,
              0x10,
              100,
              0x18,
              outputTokens,
              ...Buffer.from("420608a087b7d306", "hex"),
            ]);
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(0, metadata);
          } finally {
            db.close();
          }
        }
      });
      const instance = (dataDir: string) => ({
        driver: ProviderDriverKind.make("antigravity"),
        environment: [{ name: "ANTIGRAVITY_DATA_DIR", value: dataDir, sensitive: false }],
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-antigravity-instances-test",
            home,
            settings: {
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("antigravity-first")]: instance(first),
                [ProviderInstanceId.make("antigravity-second")]: instance(` ${second}, `),
              },
            },
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      const roots = summary.sources
        .filter((source) => source.fingerprint.provider === "antigravity")
        .map((source) => source.fingerprint.resolvedHomePath);
      for (const [dir, outputTokens] of [
        [first, 7],
        [second, 11],
      ] as const) {
        const root = yield* Effect.promise(() => NodeFSP.realpath(dir));
        assert.include(roots, root);
        assert.strictEqual(
          summary.buckets
            .filter((bucket) => bucket.provider === "antigravity" && bucket.sourcePath === root)
            .reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0),
          outputTokens,
        );
      }
    }),
  );

  it.effect("reads Antigravity history from the default instance's T3-managed profile", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const prefix = "usage-service-antigravity-default-profile-test";
      const stateDir = NodePath.join(home, prefix, "userdata");
      const conversations = NodePath.join(
        stateDir,
        "providers",
        "antigravity",
        // sha256("antigravity"), the default instance's profile key.
        "ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32",
        "antigravity-acp",
        "conversations",
      );
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(conversations, { recursive: true });
        const db = new NodeSqlite.DatabaseSync(NodePath.join(conversations, "profile.db"));
        try {
          db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
          // Step protobuf: 100 input tokens, 7 output tokens, and 2026-08-01T10:00Z.
          const metadata = new Uint8Array([
            0x4a,
            4,
            0x10,
            100,
            0x18,
            7,
            ...Buffer.from("420608a087b7d306", "hex"),
          ]);
          db.prepare("INSERT INTO steps VALUES (?, ?)").run(0, metadata);
        } finally {
          db.close();
        }
      });
      yield* Effect.gen(function* () {
        assert.strictEqual((yield* ServerConfig.ServerConfig).stateDir, stateDir);
        const service = yield* UsageService.make;
        const summary = yield* service.readSummary(WINDOW);
        const root = yield* Effect.promise(() => NodeFSP.realpath(conversations));
        assert.include(
          summary.sources
            .filter((source) => source.fingerprint.provider === "antigravity")
            .map((source) => source.fingerprint.resolvedHomePath),
          root,
        );
        assert.strictEqual(
          summary.buckets
            .filter((bucket) => bucket.provider === "antigravity" && bucket.sourcePath === root)
            .reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0),
          7,
        );
      }).pipe(Effect.provide(layerService({ prefix, home, settings })));
    }),
  );

  it.effect("keeps Antigravity history from a removed instance's T3-managed profile", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const prefix = "usage-service-antigravity-removed-profile-test";
      const stateDir = NodePath.join(home, prefix, "userdata");
      const conversations = NodePath.join(
        stateDir,
        "providers",
        "antigravity",
        // sha256("antigravity-2"), a profile whose instance is no longer in providerInstances.
        "97f81140feefaccf1e7435718682af520bf6d1a03bfba6ea2eed5c2cabf8be73",
        "antigravity-acp",
        "conversations",
      );
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(conversations, { recursive: true });
        const db = new NodeSqlite.DatabaseSync(NodePath.join(conversations, "profile.db"));
        try {
          db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
          // Step protobuf: 100 input tokens, 7 output tokens, and 2026-08-01T10:00Z.
          const metadata = new Uint8Array([
            0x4a,
            4,
            0x10,
            100,
            0x18,
            7,
            ...Buffer.from("420608a087b7d306", "hex"),
          ]);
          db.prepare("INSERT INTO steps VALUES (?, ?)").run(0, metadata);
        } finally {
          db.close();
        }
      });
      yield* Effect.gen(function* () {
        assert.notProperty(settings.providerInstances, "antigravity-2");
        const service = yield* UsageService.make;
        const summary = yield* service.readSummary(WINDOW);
        const root = yield* Effect.promise(() => NodeFSP.realpath(conversations));
        assert.strictEqual(
          summary.buckets
            .filter((bucket) => bucket.provider === "antigravity" && bucket.sourcePath === root)
            .reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0),
          7,
        );
      }).pipe(Effect.provide(layerService({ prefix, home, settings })));
    }),
  );

  it.effect("reads configured and disabled accounts once across shared and aliased homes", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const codexHome = NodePath.join(home, "codex-account");
      const alias = NodePath.join(home, "codex-alias");
      const claudeHome = NodePath.join(home, "claude-account");
      const grokHome = NodePath.join(home, "grok-account");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, claudeLine(1, 5));
        await NodeFSP.mkdir(NodePath.join(claudeHome, "projects"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(claudeHome, "projects", "session.jsonl"),
          claudeLine(2, 7),
        );
        await NodeFSP.mkdir(NodePath.join(codexHome, "sessions"), { recursive: true });
        await NodeFSP.symlink(codexHome, alias, "junction");
        await NodeFSP.writeFile(
          NodePath.join(codexHome, "sessions", "rollout.jsonl"),
          [
            { type: "session_meta", payload: { id: "codex-account-session" } },
            { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
            ...[11, 12, 11].map((outputTokens) => ({
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: { last_token_usage: { input_tokens: 10, output_tokens: outputTokens } },
              },
            })),
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n",
        );
        await NodeFSP.mkdir(NodePath.join(grokHome, "sessions", "session"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(grokHome, "sessions", "session", "updates.jsonl"),
          encodeUnknownJsonString({
            timestamp: Date.parse("2026-08-01T10:00:00Z") / 1000,
            method: "_x.ai/session/update",
            params: {
              sessionId: "grok-account-session",
              update: {
                sessionUpdate: "turn_completed",
                prompt_id: "prompt-1",
                usage: { inputTokens: 10, outputTokens: 13 },
              },
            },
          }) + "\n",
        );
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-accounts-test",
            home,
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("claude-work")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  enabled: false,
                  environment: [{ name: "CLAUDE_CONFIG_DIR", value: claudeHome, sensitive: false }],
                },
                [ProviderInstanceId.make("codex-work")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { shadowHomePath: NodePath.join(home, "work-shadow") },
                  environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
                },
                [ProviderInstanceId.make("codex-alias")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: alias },
                },
                [ProviderInstanceId.make("codex-shadow")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: codexHome, shadowHomePath: NodePath.join(home, "shadow") },
                  environment: [
                    { name: "CODEX_HOME", value: NodePath.join(home, "ignored"), sensitive: false },
                  ],
                },
                [ProviderInstanceId.make("grok-work")]: {
                  driver: ProviderDriverKind.make("grok"),
                  config: { customModels: "not-a-list" },
                  environment: [{ name: "GROK_HOME", value: grokHome, sensitive: false }],
                },
              },
            },
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      assert.strictEqual(totalOutputTokens(summary), 59);
      yield* Effect.promise(() =>
        NodeFSP.rename(
          NodePath.join(codexHome, "sessions", "rollout.jsonl"),
          NodePath.join(codexHome, "sessions", "moved.jsonl"),
        ),
      );
      const moved = yield* service.readSummary(WINDOW);
      assert.deepStrictEqual(moved.buckets, summary.buckets);
      yield* Effect.promise(() =>
        NodeFSP.rm(NodePath.join(codexHome, "sessions"), { recursive: true }),
      );
      const removed = yield* service.readSummary(WINDOW);
      assert.deepStrictEqual(removed.buckets, summary.buckets);

      const sources = summary.sources.filter((source) => source.status === "ok");
      assert.strictEqual(sources.length, 4);
      assert.strictEqual(
        sources.reduce((sum, source) => sum + source.scannedFiles, 0),
        4,
      );
      assert.strictEqual(
        sources.filter((source) => source.fingerprint.provider === "codex").length,
        1,
      );
    }),
  );

  it.effect("keeps default-home history after the default account moves to a custom home", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const defaultHome = NodePath.join(home, "default-claude");
      const defaultProjects = NodePath.join(defaultHome, "projects", "proj");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, claudeLine(1, 5));
        await NodeFSP.mkdir(defaultProjects, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(defaultProjects, "earlier.jsonl"),
          claudeLine(2, 7, "claude-fable-5", "earlier-session"),
        );
      });
      const summary = yield* UsageService.make.pipe(
        Effect.flatMap((service) => service.readSummary(WINDOW)),
        Effect.provide(
          layerService({
            prefix: "usage-service-default-home-test",
            home,
            environment: { CLAUDE_CONFIG_DIR: defaultHome },
            settings,
          }),
        ),
      );
      assert.strictEqual(totalOutputTokens(summary), 12);
    }),
  );

  it.effect(
    "uses explicit account settings before environment and default homes, then refreshes them",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const configured = NodePath.join(home, "configured");
        const environmentHome = NodePath.join(home, "environment");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(transcript, claudeLine(1, 100));
          for (const [index, root] of [configured, environmentHome].entries()) {
            await NodeFSP.mkdir(NodePath.join(root, "projects"), { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(root, "projects", "session.jsonl"),
              claudeLine(index + 2, index + 7),
            );
          }
          await NodeFSP.mkdir(NodePath.join(configured, ".claude", "projects"), {
            recursive: true,
          });
          await NodeFSP.writeFile(
            NodePath.join(configured, ".claude", "projects", "wrong.jsonl"),
            claudeLine(4, 1000),
          );
        });
        yield* Effect.gen(function* () {
          const settingsService = yield* ServerSettings.ServerSettingsService;
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(first), 7);
          const configuredProjects = yield* Effect.promise(() =>
            NodeFSP.realpath(NodePath.join(configured, "projects")),
          );
          assert.include(
            first.sources.map((source) => source.fingerprint.resolvedHomePath),
            configuredProjects,
          );
          yield* settingsService.updateSettings({
            providerInstances: {
              ...settings.providerInstances,
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { homePath: "" },
                environment: [
                  { name: "CLAUDE_CONFIG_DIR", value: environmentHome, sensitive: false },
                ],
              },
            },
          });
          const second = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(second), 8);
          const environmentProjects = yield* Effect.promise(() =>
            NodeFSP.realpath(NodePath.join(environmentHome, "projects")),
          );
          assert.include(
            second.sources.map((source) => source.fingerprint.resolvedHomePath),
            environmentProjects,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-service-home-refresh-test",
              home,
              environment: { CLAUDE_CONFIG_DIR: NodePath.join(home, "host-ignored") },
              settings: {
                ...settings,
                providerInstances: {
                  ...settings.providerInstances,
                  [ProviderInstanceId.make("claudeAgent")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: { homePath: configured },
                    environment: [
                      { name: "CLAUDE_CONFIG_DIR", value: environmentHome, sensitive: false },
                    ],
                  },
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "uses inherited home variables when explicit default accounts have no home settings",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const service = yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-inherited-homes-test",
              home,
              environment: {
                CODEX_HOME: NodePath.join(home, "inherited-codex"),
                CLAUDE_CONFIG_DIR: NodePath.join(home, "claude"),
              },
              settings: {
                ...settings,
                providerInstances: {
                  [ProviderInstanceId.make("codex")]: {
                    driver: ProviderDriverKind.make("codex"),
                    config: {},
                  },
                  [ProviderInstanceId.make("claudeAgent")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: {},
                  },
                },
              },
            }),
          ),
        );
        const summary = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(summary), 5);
        assert.strictEqual(
          summary.sources.find((source) => source.fingerprint.provider === "codex")?.fingerprint
            .resolvedHomePath,
          NodePath.join(home, "inherited-codex", "sessions"),
        );
        assert.strictEqual(
          summary.sources.find((source) => source.fingerprint.provider === "grok")?.fingerprint
            .resolvedHomePath,
          NodePath.join(home, "grok", "sessions"),
        );
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "reports unreadable transcripts as partial and recovers once they can be read",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const unreadable = NodePath.join(NodePath.dirname(transcript), "other.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(transcript, claudeLine(1, 5));
          await NodeFSP.writeFile(unreadable, claudeLine(2, 7));
          await NodeFSP.chmod(unreadable, 0);
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const partial = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(partial), 5);
          assert.strictEqual(partial.sources[0]?.status, "partial");

          yield* Effect.promise(() => NodeFSP.chmod(unreadable, 0o600));
          const healthy = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(healthy), 12);
          assert.strictEqual(healthy.sources[0]?.status, "ok");
          assert.isNull(healthy.sources[0]?.message);
        }).pipe(
          Effect.provide(layerService({ prefix: "usage-service-unreadable", home, settings })),
        );
      }),
  );

  it.effect(
    "answers a provisional read from the last scan, then the exact read adds what changed",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const provisional = { ...WINDOW, provisional: true };
        const claude = (summary: UsageSummary) =>
          summary.sources.find((source) => source.fingerprint.provider === "claude");
        yield* Effect.gen(function* () {
          // With nothing persisted, the first answer is a full scan.
          const service = yield* UsageService.make;
          const loop = NodePath.join(NodePath.dirname(transcript), "loop.jsonl");
          yield* Effect.promise(() => NodeFSP.symlink(loop, loop, "junction"));
          assert.strictEqual(claude(yield* service.readSummary(provisional))?.status, "partial");
          yield* Effect.promise(() => NodeFSP.rm(loop));
          // A scan that missed a path covers nothing, so this is a full scan too.
          assert.isUndefined(claude(yield* service.readSummary(provisional))?.refreshing);
          yield* service.awaitPersisted;

          yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 7)));
          const restarted = yield* UsageService.make;
          const saved = yield* restarted.readSummary(provisional);
          assert.strictEqual(totalOutputTokens(saved), 5);
          assert.isTrue(claude(saved)?.refreshing);
          // A window that starts before the saved scan could only show part of its usage.
          const wider = yield* restarted.readSummary({
            ...provisional,
            sinceDay: UsageDay.make("2026-07-01"),
          });
          assert.strictEqual(totalOutputTokens(wider), 12);
          assert.isUndefined(claude(wider)?.refreshing);
          const refreshed = yield* restarted.readSummary({ ...WINDOW, awaitRefresh: true });
          assert.strictEqual(totalOutputTokens(refreshed), 12);
          assert.isUndefined(claude(refreshed)?.refreshing);
          // Saved usage with nothing to show marks nothing refreshing, so it must not be the answer.
          yield* Effect.promise(() =>
            NodeFSP.appendFile(transcript, claudeLine(3, 11, "claude-other")),
          );
          const unseen = yield* restarted.readSummary({
            ...provisional,
            modelFilter: { include: [{ model: "claude-other" }] },
          });
          assert.strictEqual(totalOutputTokens(unseen), 11);
          yield* restarted.awaitPersisted;

          // A saved scan with an entry this server cannot read covers nothing.
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
          yield* Effect.promise(async () => {
            const document = decodeUnknownJsonString(await exportSqliteCacheAsJson(stateDir)) as {
              files: Record<string, Record<string, unknown>>;
            };
            const [entry] = Object.values(document.files);
            document.files[NodePath.join(NodePath.dirname(transcript), "broken.jsonl")] = {
              ...entry,
              r: "broken",
            };
            await NodeFSP.writeFile(cachePath, JSON.stringify(document));
          });
          const reloaded = yield* UsageService.make;
          assert.isUndefined(claude(yield* reloaded.readSummary(provisional))?.refreshing);
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-service-provisional", home, settings })),
        );
      }),
  );

  it.effect("filters original model IDs before aliases, pricing, buckets and session counts", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          transcript,
          claudeLine(1, 3, "orbit-1", "mixed") +
            claudeLine(2, 5, "orbit-2", "mixed") +
            claudeLine(3, 7, "drift-9", "mixed") +
            claudeLine(4, 11, "drift-9", "excluded-only"),
        ),
      );
      const rates = {
        "orbit-1": { input_cost_per_token: 0.000001, output_cost_per_token: 0.00001 },
        "orbit-2": { input_cost_per_token: 0.000002, output_cost_per_token: 0.00002 },
      };
      const include = {
        // The codex selector must not match the Claude drift-9 records.
        include: [
          { provider: "claude", model: "orbit-1" },
          { model: "orbit-2" },
          { provider: "codex", model: "drift-9" },
        ],
      };
      const exclude = { exclude: [{ model: "drift-9" }] };
      const cells = (summary: UsageSummary) =>
        summary.buckets.map(({ model, totals, costUsd, records, sessions }) => ({
          model,
          outputTokens: totals.outputTokens,
          costUsd: Math.round(costUsd * 1e6),
          records,
          sessions,
        }));

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        // Same service, concurrent reads: the in-flight key must keep these scans apart.
        const [unfiltered, noOp, keepNothing, included, reordered, excluded, hourly] =
          yield* Effect.all(
            [
              service.readSummary(WINDOW),
              service.readSummary({ ...WINDOW, modelFilter: { exclude: [] } }),
              service.readSummary({ ...WINDOW, modelFilter: { include: [] } }),
              service.readSummary({ ...WINDOW, modelFilter: include }),
              service.readSummary({
                ...WINDOW,
                modelFilter: { include: [...include.include].reverse() },
              }),
              service.readSummary({ ...WINDOW, modelFilter: exclude }),
              service.readSummary({ ...HOURLY, modelFilter: include }),
            ],
            { concurrency: "unbounded" },
          );

        // Unfiltered keeps today's behavior: the alias folds drift-9 into orbit-1.
        assert.deepStrictEqual(cells(unfiltered), [
          { model: "orbit-1", outputTokens: 21, costUsd: 240, records: 3, sessions: 2 },
          { model: "orbit-2", outputTokens: 5, costUsd: 120, records: 1, sessions: 1 },
        ]);
        assert.strictEqual(unfiltered.sources[0]?.distinctSessions, 2);
        assert.strictEqual(unfiltered.modelFilter, undefined);
        assert.strictEqual(noOp, unfiltered);
        assert.deepStrictEqual(keepNothing.buckets, []);
        assert.strictEqual(keepNothing.sources[0]?.distinctSessions, 0);

        const kept = [
          { model: "orbit-1", outputTokens: 3, costUsd: 40, records: 1, sessions: 1 },
          { model: "orbit-2", outputTokens: 5, costUsd: 120, records: 1, sessions: 1 },
        ];
        assert.deepStrictEqual(cells(included), kept);
        assert.deepStrictEqual(cells(excluded), kept);
        assert.deepStrictEqual(cells(hourly), kept);
        assert.strictEqual(hourly.buckets[0]?.hourStart, "2026-08-01T10:00:00.000Z");
        for (const summary of [included, excluded, hourly]) {
          assert.strictEqual(summary.sources[0]?.distinctSessions, 1);
        }
        // Equal filters share one scan and echo one canonical form.
        assert.strictEqual(reordered, included);
        assert.deepStrictEqual(included.modelFilter, {
          include: [
            { provider: "claude", model: "orbit-1" },
            { provider: "codex", model: "drift-9" },
            { model: "orbit-2" },
          ],
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-service-model-filter-test",
            home,
            settings: { ...settings, usageModelAliases: { "drift-9": "orbit-1" } },
            ratesDocument: rates,
          }),
        ),
      );
    }),
  );

  it.effect("reprices unchanged transcripts when custom prices are added, edited, or removed", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5, "example-model")));

      yield* Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const service = yield* UsageService.make;

        const original = yield* service.readSummary(WINDOW);
        assert.strictEqual(original.buckets[0]?.costUsd, 0);
        assert.strictEqual(original.buckets[0]?.unpricedRecords, 1);

        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
          },
        });
        const overridden = yield* service.readSummary(WINDOW);
        assert.closeTo(overridden.buckets[0]?.costUsd ?? -1, 0.00006, 1e-12);
        assert.strictEqual(overridden.buckets[0]?.costSource, "modelPriced");
        assert.strictEqual(overridden.buckets[0]?.unpricedRecords, 0);
        assert.deepStrictEqual(overridden.buckets[0]?.totals, original.buckets[0]?.totals);

        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 16 },
          },
        });
        const edited = yield* service.readSummary(WINDOW);
        assert.closeTo(edited.buckets[0]?.costUsd ?? -1, 0.00012, 1e-12);

        yield* settingsService.updateSettings({ usagePriceOverrides: { "example-model": null } });
        const restored = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(restored.buckets, original.buckets);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({ prefix: "usage-service-price-overrides-test", home, settings }),
        ),
      );
    }),
  );

  it.effect(
    "retains Codex reconciliation and partial coverage through persisted restart, append and repair",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const dir = NodePath.join(home, "codex", "sessions");
        const transcript = NodePath.join(dir, "rollout.jsonl");
        const usage = (input: number, output: number) => ({
          input_tokens: input,
          output_tokens: output,
          total_tokens: input + output,
        });
        const counted = (input: number, output: number, totalInput: number, totalOutput: number) =>
          encodeUnknownJsonString({
            type: "event_msg",
            timestamp: "2026-08-01T10:00:00Z",
            payload: {
              type: "token_count",
              info: {
                last_token_usage: usage(input, output),
                total_token_usage: usage(totalInput, totalOutput),
              },
            },
          });
        const tier = (service_tier: string) =>
          encodeUnknownJsonString({
            type: "event_msg",
            payload: { type: "thread_settings_applied", thread_settings: { service_tier } },
          });
        const firstUsage = counted(100, 20, 100, 20);
        const bad = counted(10, 2, 130, 28);
        // Cross the reader's projection threshold so cumulative fields must survive selection.
        const stale = counted(20, 5, 100, 20).replace(
          '"payload":',
          '"padding":' + encodeUnknownJsonString("x".repeat(9 * 1024 * 1024)) + ',"payload":',
        );
        let content = [
          encodeUnknownJsonString({ type: "turn_context", payload: { model: "gpt-6-astra" } }),
          firstUsage,
          stale,
          tier("priority"),
          bad,
        ].join("\n");
        const initialMtimeSeconds = yield* Effect.promise(async () => {
          await NodeFSP.mkdir(dir, { recursive: true });
          await NodeFSP.writeFile(transcript, content);
          const stat = await NodeFSP.stat(transcript);
          const wholeSecond = Math.floor(stat.mtimeMs / 1000);
          await NodeFSP.utimes(transcript, wholeSecond, wholeSecond);
          return wholeSecond;
        });
        yield* Effect.gen(function* () {
          const verify = (
            summary: UsageSummary,
            output: number,
            cost: number,
            malformed: number,
          ) => {
            assert.strictEqual(totalOutputTokens(summary), output);
            assert.strictEqual(
              summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
              cost,
            );
            const source = summary.sources.find(
              (source) => source.fingerprint.provider === "codex",
            );
            assert.strictEqual(source?.status, malformed === 0 ? "ok" : "partial");
            assert.strictEqual(source?.malformedRecords, malformed);
            if (malformed > 0) assert.match(source?.message ?? "", /1 malformed or inconsistent/);
            else assert.notMatch(source?.message ?? "", /malformed|inconsistent/);
          };
          const first = yield* UsageService.make;
          const cold = yield* first.readSummary(WINDOW);
          verify(cold, 20, 20, 1);
          yield* first.awaitPersisted;
          const restarted = yield* UsageService.make;
          // Blank the file at the exact same size and mtime: any re-read would drop all 20 tokens.
          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(transcript, Buffer.alloc(Buffer.byteLength(content), 0x20));
            await NodeFSP.utimes(transcript, initialMtimeSeconds, initialMtimeSeconds);
          });
          verify(yield* first.readSummary(WINDOW), 20, 20, 1);
          verify(yield* restarted.readSummary(WINDOW), 20, 20, 1);

          const append = "\n" + counted(10, 2, 140, 30) + "\n";
          content += append;
          yield* Effect.promise(() => NodeFSP.writeFile(transcript, content));
          verify(yield* restarted.readSummary(WINDOW), 22, 24, 1);
          yield* restarted.awaitPersisted;
          const resumed = yield* UsageService.make;
          verify(yield* resumed.readSummary(WINDOW), 22, 24, 1);
          const next = tier("ultrafast") + "\n" + counted(10, 2, 150, 32) + "\n";
          content += next;
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, next));
          verify(yield* resumed.readSummary(WINDOW), 24, 36, 1);

          const repaired = content.replace(bad, counted(30, 8, 130, 28));
          assert.strictEqual(Buffer.byteLength(repaired), Buffer.byteLength(content));
          yield* Effect.promise(async () => {
            const stat = await NodeFSP.stat(transcript);
            await NodeFSP.writeFile(transcript, repaired);
            await NodeFSP.utimes(transcript, stat.atime, stat.mtimeMs / 1000 + 1);
          });
          verify(yield* resumed.readSummary(WINDOW), 32, 52, 0);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-codex-reconciliation",
              home,
              settings,
              ratesDocument: {
                "gpt-6-astra": {
                  input_cost_per_token: 0,
                  output_cost_per_token: 1,
                  input_cost_per_token_priority: 0,
                  output_cost_per_token_priority: 2,
                  input_cost_per_token_ultrafast: 0,
                  output_cost_per_token_ultrafast: 6,
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect("limits cached transcript work and diagnostics to the requested dates", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const dir = NodePath.join(home, "codex", "sessions");
      const transcript = NodePath.join(dir, "rollout.jsonl");
      const line = (timestamp: string, input: number, total: number) =>
        JSON.stringify({
          type: "event_msg",
          timestamp,
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: input, output_tokens: 1 },
              total_token_usage: { input_tokens: total, output_tokens: total / 10 },
            },
          },
        });
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(
          transcript,
          [
            JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-astra" } }),
            line("2026-08-01T10:00:00Z", 10, 10),
            line("2026-08-01T11:00:00Z", 10, 40),
          ].join("\n") + "\n",
        );
      });
      yield* Effect.gen(function* () {
        const first = yield* UsageService.make;
        const source = (summary: UsageSummary) =>
          summary.sources.find((s) => s.fingerprint.provider === "codex")!;
        assert.strictEqual(source(yield* first.readSummary(WINDOW)).malformedRecords, 1);
        const hour = {
          ...WINDOW,
          resolution: "hour" as const,
          sinceTime: "2026-08-01T10:00:00Z",
          untilTime: "2026-08-01T11:00:00Z",
        };
        assert.strictEqual(source(yield* first.readSummary(hour)).malformedRecords, 0);

        yield* first.awaitPersisted;
        const restarted = yield* UsageService.make;
        const nextDay = {
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-02"),
          untilDay: UsageDay.make("2026-08-02"),
        };
        const outside = source(yield* restarted.readSummary(nextDay));
        assert.strictEqual(outside.malformedRecords, 0);
        assert.strictEqual(outside.scannedFiles, 0);
        assert.strictEqual(outside.message, null);
        yield* Effect.promise(() =>
          NodeFSP.appendFile(transcript, line("2026-08-02T10:00:00Z", 10, 10)),
        );
        const mixed = yield* restarted.readSummary(nextDay);
        assert.strictEqual(totalOutputTokens(mixed), 1);
        assert.strictEqual(source(mixed).malformedRecords, 0);
        yield* restarted.awaitPersisted;
        const saved = yield* UsageService.make;
        assert.strictEqual(source(yield* saved.readSummary(nextDay)).malformedRecords, 0);
        assert.strictEqual(source(yield* saved.readSummary(WINDOW)).malformedRecords, 1);
      }).pipe(Effect.provide(layerService({ prefix: "usage-window-diagnostics", home, settings })));
    }),
  );

  it.effect(
    "merges partial Claude copies through tail replacement, newline completion and restart",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const partial = claudeCopy(PARTIAL_USAGE);
        const complete = claudeCopy(COMPLETE_USAGE);
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, partial));
        yield* Effect.gen(function* () {
          const first = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* first.readSummary(WINDOW)), 3);
          yield* first.awaitPersisted;

          yield* Effect.promise(() => NodeFSP.appendFile(transcript, complete.trimEnd()));
          const resumed = yield* UsageService.make;
          const tail = yield* resumed.readSummary(WINDOW);
          assert.deepStrictEqual(tail.buckets[0]?.totals, COMPLETE_TOTALS);
          assert.strictEqual(tail.buckets[0]?.records, 1);
          assert.closeTo(tail.buckets[0]?.costUsd ?? 0, COMPLETE_COST_USD, 1e-12);
          yield* resumed.awaitPersisted;
          const restarted = yield* UsageService.make;
          assert.deepStrictEqual((yield* restarted.readSummary(WINDOW)).buckets, tail.buckets);

          // Grow the file without changing its settled prefix: the old tail must be discarded.
          yield* Effect.promise(() =>
            NodeFSP.writeFile(transcript, partial + claudeLine(2, 7) + claudeLine(3, 5)),
          );
          const replaced = yield* restarted.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(replaced), 3 + 7 + 5);
          assert.strictEqual(replaced.buckets[0]?.totals.reasoningTokens, 0);
          assert.strictEqual(replaced.buckets[0]?.records, 3);

          yield* Effect.promise(() => NodeFSP.appendFile(transcript, complete.trimEnd()));
          const grown = yield* restarted.readSummary(WINDOW);
          assert.deepStrictEqual(grown.buckets[0]?.totals, {
            ...COMPLETE_TOTALS,
            uncachedInputTokens: 22,
            outputTokens: 264 + 7 + 5,
          });
          assert.strictEqual(grown.buckets[0]?.records, 3);
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, "\n"));
          assert.deepStrictEqual((yield* restarted.readSummary(WINDOW)).buckets, grown.buckets);
          yield* restarted.awaitPersisted;
          assert.deepStrictEqual(
            (yield* (yield* UsageService.make).readSummary(WINDOW)).buckets,
            grown.buckets,
          );
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-copy-lifecycle-test",
              home,
              settings,
              ratesDocument: COPY_RATES,
            }),
          ),
        );
      }),
  );

  it.effect(
    "keeps large-record totals and costs exact through append, dedupe, restart and cleanup",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const large = claudeLine(1, 9900).replace(
          '"message":',
          '"padding":' + encodeUnknownJsonString("x".repeat(9 * 1024 * 1024)) + ',"message":',
        );
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, large));
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(first), 9900);
          assert.closeTo(
            first.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
            0.4951,
            1e-12,
          );
          const warm = yield* service.readSummary(WINDOW);
          assert.deepStrictEqual(warm.buckets, first.buckets);
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, large + claudeLine(2, 100)));
          const appended = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(appended), 10000);
          assert.strictEqual(
            appended.buckets.reduce((sum, bucket) => sum + bucket.totals.uncachedInputTokens, 0),
            20,
          );
          yield* service.awaitPersisted;
          const restarted = yield* UsageService.make;
          const restored = yield* restarted.readSummary(WINDOW);
          assert.deepStrictEqual(restored.buckets, appended.buckets);
          yield* restarted.awaitPersisted;
          yield* Effect.promise(() => NodeFSP.rm(transcript));
          const afterCleanup = yield* UsageService.make;
          assert.deepStrictEqual(
            (yield* afterCleanup.readSummary(WINDOW)).buckets,
            appended.buckets,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-service-large-record-test",
              home,
              settings,
              ratesDocument: {
                "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "keeps Claude fork sessions distinct when the original is replaced and the cache restarts",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const fork = NodePath.join(NodePath.dirname(transcript), "fork.jsonl");
        const line = (id: number, session: string) => claudeLine(id, id, "claude-fable-5", session);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(transcript, line(1, "original") + line(2, "original")),
        );
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          yield* service.readSummary(WINDOW);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(fork, line(1, "fork") + line(2, "fork") + line(3, "fork")),
          );
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 6);
          yield* service.awaitPersisted;
          yield* Effect.promise(() => NodeFSP.writeFile(transcript, line(4, "replacement")));
          const summary = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(summary), 10);
          assert.strictEqual(summary.buckets[0]?.sessions, 2);
          assert.strictEqual(
            summary.sources.find((s) => s.fingerprint.provider === "claude")?.distinctSessions,
            2,
          );
          assert.closeTo(summary.buckets[0]?.costUsd ?? 0, 40 * 1e-5 + 10 * 5e-5, 1e-12);
          assert.strictEqual((yield* service.readSummary(HOURLY)).buckets[0]?.sessions, 2);
          yield* service.awaitPersisted;
          const restored = yield* UsageService.make;
          assert.deepStrictEqual((yield* restored.readSummary(WINDOW)).buckets, summary.buckets);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({ prefix: "usage-fork", home, settings, ratesDocument: COPY_RATES }),
          ),
        );
      }),
  );

  it.effect.each([4, 5, 6, 7, 8, 10, 11, 12, 13, 14])(
    "upgrades a v%s cache: reparses live Codex usage, keeps deleted rollouts, removes the old file",
    (version) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { home, settings } = yield* setup;
        const sessions = NodePath.join(home, "codex", "sessions");
        const rollout = (sessionId: string, outputTokens: number) =>
          [
            { type: "session_meta", payload: { id: sessionId } },
            { type: "turn_context", payload: { model: "gpt-6-astra" } },
            {
              type: "event_msg",
              payload: {
                type: "thread_settings_applied",
                thread_settings: { service_tier: "ultrafast" },
              },
            },
            {
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: {
                  last_token_usage: { input_tokens: 0, output_tokens: outputTokens },
                  total_token_usage: { input_tokens: 100, output_tokens: outputTokens + 30 },
                },
              },
            },
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n";
        const live = NodePath.join(sessions, "live.jsonl");
        const deleted = NodePath.join(sessions, "deleted.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sessions, { recursive: true });
          await NodeFSP.writeFile(live, rollout("live", 10));
          await NodeFSP.writeFile(deleted, rollout("deleted", 20));
        });

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
          const legacyPath = NodePath.join(
            stateDir,
            version === 4 ? "usage-scan-cache.json" : `usage-scan-cache-v${version}.json`,
          );
          const first = yield* UsageService.make;
          yield* first.readSummary(WINDOW);
          yield* first.awaitPersisted;

          yield* Effect.promise(async () => {
            const livePath = await NodeFSP.realpath(live);
            const document = decodeUnknownJsonString(await exportSqliteCacheAsJson(stateDir)) as {
              files: Record<string, { r: unknown[][]; mr: number; cs: Record<string, unknown> }>;
            };
            for (const [path, file] of Object.entries(document.files)) {
              file.r = file.r.map((row) => [
                ...row.slice(0, 6),
                path === livePath ? 99 : row[6],
                ...row.slice(7, 10),
                version === 4 ? 0 : 1,
              ]);
              if (version === 4) delete file.cs.speed;
              if (version < 6) {
                delete file.cs.lastCumulativeUsage;
                delete file.cs.malformedRecords;
              }
              if (version >= 8 && path === livePath) {
                file.r = [];
                file.mr = 1;
                file.cs.malformedRecords = 1;
              }
            }
            const text = encodeUnknownJsonString({ ...document, version });
            await NodeFSP.writeFile(legacyPath, text);
            if (version === 6) {
              for (const [name, olderVersion] of [
                ["usage-scan-cache-v5.json", 5],
                ["usage-scan-cache.json", 4],
              ] as const) {
                await NodeFSP.writeFile(
                  NodePath.join(stateDir, name),
                  encodeUnknownJsonString({ ...document, version: olderVersion, files: {} }),
                );
              }
            }
            await NodeFSP.rm(deleted);
            await NodeFSP.mkdir(`${cachePath}.stale`);
            await NodeFSP.utimes(`${cachePath}.stale`, 0, 0);
            await NodeFSP.mkdir(`${cachePath}.active`);
            const abandonedWrite = NodePath.join(stateDir, "t3-write-abandoned");
            await NodeFSP.mkdir(abandonedWrite);
            await NodeFSP.writeFile(NodePath.join(abandonedWrite, "contents.tmp"), "partial");
            await NodeFSP.utimes(NodePath.join(abandonedWrite, "contents.tmp"), 0, 0);
            await NodeFSP.utimes(abandonedWrite, 0, 0);
          });

          const upgraded = yield* UsageService.make;
          const summary = yield* upgraded.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(summary), 30);
          assert.strictEqual(
            summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
            60 + 20 * (version === 4 ? 1 : 2),
          );
          yield* upgraded.awaitPersisted;
          const stateEntries = yield* Effect.promise(() => NodeFSP.readdir(stateDir));
          assert.isTrue(stateEntries.includes(USAGE_SQLITE_INDEX_FILE));
          assert.strictEqual(SCAN_CACHE_FILE_NAME, "usage-scan-cache-v23.json");
          assert.deepStrictEqual(
            stateEntries.filter((name) => name.startsWith("usage-scan-cache")).toSorted(),
            [`${SCAN_CACHE_FILE_NAME}.active`],
          );
          assert.deepStrictEqual(
            stateEntries.filter((name) => name.startsWith("t3-write-")),
            [],
          );
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-cache-upgrade-test",
              home,
              settings,
              ratesDocument: {
                "gpt-6-astra": {
                  input_cost_per_token: 0,
                  output_cost_per_token: 1,
                  input_cost_per_token_priority: 0,
                  output_cost_per_token_priority: 2,
                  input_cost_per_token_ultrafast: 0,
                  output_cost_per_token_ultrafast: 6,
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "skips corrupt legacy cache files and merges matching legacy .changes into SQLite",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { home, settings } = yield* setup;
        const sessions = NodePath.join(home, "codex", "sessions");
        const rollout = (sessionId: string, outputTokens: number) =>
          [
            { type: "session_meta", payload: { id: sessionId } },
            { type: "turn_context", payload: { model: "gpt-6-astra" } },
            {
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: {
                  last_token_usage: { input_tokens: 0, output_tokens: outputTokens },
                  total_token_usage: { input_tokens: 0, output_tokens: outputTokens },
                },
              },
            },
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n";
        const baseFile = NodePath.join(sessions, "base.jsonl");
        const patchFile = NodePath.join(sessions, "patch.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sessions, { recursive: true });
          await NodeFSP.writeFile(baseFile, rollout("base", 10));
          await NodeFSP.writeFile(patchFile, rollout("patch", 25));
        });

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const first = yield* UsageService.make;
          yield* first.readSummary(WINDOW);
          yield* first.awaitPersisted;

          yield* Effect.promise(async () => {
            const baseReal = await NodeFSP.realpath(baseFile);
            const patchReal = await NodeFSP.realpath(patchFile);
            const document = decodeUnknownJsonString(await exportSqliteCacheAsJson(stateDir)) as {
              files: Record<string, unknown>;
            };
            await NodeFSP.writeFile(
              NodePath.join(stateDir, "usage-scan-cache-v21.json"),
              "{corrupt-json",
            );
            await NodeFSP.writeFile(
              NodePath.join(stateDir, "usage-scan-cache-v20.json"),
              encodeUnknownJsonString({
                ...document,
                version: 20,
                baseId: "snap-20",
                files: { [baseReal]: document.files[baseReal] },
              }),
            );
            await NodeFSP.writeFile(
              NodePath.join(stateDir, "usage-scan-cache-v20.json.changes"),
              encodeUnknownJsonString({
                ...document,
                version: 20,
                baseId: "snap-20",
                files: { [patchReal]: document.files[patchReal] },
              }),
            );
            await NodeFSP.rm(baseFile);
            await NodeFSP.rm(patchFile);
          });

          const upgraded = yield* UsageService.make;
          const summary = yield* upgraded.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(summary), 35);
          yield* upgraded.awaitPersisted;
          const stateEntries = yield* Effect.promise(() => NodeFSP.readdir(stateDir));
          assert.isTrue(stateEntries.includes(USAGE_SQLITE_INDEX_FILE));
          assert.deepStrictEqual(
            stateEntries.filter((name) => name.startsWith("usage-scan-cache")),
            [],
          );
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-legacy-changes-test",
              home,
              settings,
            }),
          ),
        );
      }),
  );

  it.effect("re-parses a clean v10 Codex rollout that grew after an interrupted request", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const sessions = NodePath.join(home, "codex", "sessions");
      const live = NodePath.join(sessions, "live.jsonl");
      const usage = (input: number, output: number) => ({
        input_tokens: input,
        output_tokens: output,
        total_tokens: input + output,
      });
      const lines = (values: readonly unknown[]) =>
        values.map((value) => `${encodeUnknownJsonString(value)}\n`).join("");
      const request = (second: number, last: unknown) => ({
        type: "token_usage_record",
        timestamp: `2026-08-01T10:00:0${second}Z`,
        payload: { usage: last },
      });
      const tokenCount = (second: number, last: unknown, total: unknown) => ({
        type: "event_msg",
        timestamp: `2026-08-01T10:00:0${second}Z`,
        payload: {
          type: "token_count",
          info: { last_token_usage: last, total_token_usage: total },
        },
      });
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sessions, { recursive: true });
        await NodeFSP.writeFile(
          live,
          lines([
            { type: "session_meta", payload: { id: "live" } },
            { type: "turn_context", payload: { turn_id: "turn-1", model: "gpt-6-astra" } },
            request(1, usage(100, 20)),
            tokenCount(1, usage(100, 20), usage(100, 20)),
            // Interrupted after this request finished: no token_count reports it.
            request(2, usage(150, 10)),
          ]),
        );
      });

      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const tokens = (summary: UsageSummary) =>
          summary.buckets.reduce((sum, bucket) => sum + totalTokens(bucket.totals), 0);
        const first = yield* UsageService.make;
        assert.strictEqual(tokens(yield* first.readSummary(WINDOW)), 120);
        yield* first.awaitPersisted;

        yield* Effect.promise(async () => {
          const document = decodeUnknownJsonString(await exportSqliteCacheAsJson(stateDir)) as {
            files: Record<string, { cs: Record<string, unknown> }>;
          };
          // The v10 parser ignored `token_usage_record`, so its clean state held nothing pending.
          for (const file of Object.values(document.files)) {
            file.cs = Object.fromEntries(
              Object.entries(file.cs).filter(([key]) => !key.startsWith("unreported")),
            );
          }
          await NodeFSP.writeFile(
            NodePath.join(stateDir, "usage-scan-cache-v10.json"),
            encodeUnknownJsonString({ ...document, version: 10 }),
          );
          await NodeFSP.appendFile(
            live,
            lines([
              { type: "turn_context", payload: { turn_id: "turn-2", model: "gpt-6-astra" } },
              request(5, usage(200, 30)),
              tokenCount(5, usage(200, 30), usage(450, 60)),
            ]),
          );
        });

        const upgraded = yield* UsageService.make;
        const summary = yield* upgraded.readSummary(WINDOW);
        assert.deepStrictEqual(
          {
            tokens: tokens(summary),
            malformedRecords: summary.sources.find(
              (source) => source.fingerprint.provider === "codex",
            )?.malformedRecords,
          },
          { tokens: 510, malformedRecords: 0 },
        );
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-cache-v10-interrupted-test",
            home,
            settings,
            ratesDocument: {
              "gpt-6-astra": { input_cost_per_token: 0, output_cost_per_token: 1 },
            },
          }),
        ),
      );
    }),
  );

  it.effect("preserves saved tokens, costs and sessions after transcript cleanup and restart", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const alias = NodePath.join(home, "claude-alias");
      yield* Effect.promise(() =>
        NodeFSP.symlink(NodePath.join(home, "claude"), alias, "junction"),
      );
      const content = claudeLine(1, 5);
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, content));
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const first = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(first), 5);
        assert.isAbove(first.buckets[0]?.costUsd ?? 0, 0);

        yield* Effect.promise(() => NodeFSP.rm(transcript));
        const deleted = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(deleted.buckets, first.buckets);
        assert.deepStrictEqual(deleted.sources, first.sources);

        yield* service.awaitPersisted;
        const restarted = yield* UsageService.make;
        const restored = yield* restarted.readSummary(WINDOW);
        assert.deepStrictEqual(restored.buckets, first.buckets);
        assert.deepStrictEqual(restored.sources, first.sources);

        yield* Effect.promise(() => NodeFSP.writeFile(transcript + ".jsonl", content));
        const moved = yield* restarted.readSummary(WINDOW);
        assert.deepStrictEqual(moved.buckets, first.buckets);
        assert.strictEqual(moved.sources[0]?.distinctSessions, 1);
        yield* restarted.awaitPersisted;

        const replacementProjects = NodePath.join(home, "replacement-projects");
        yield* Effect.promise(() => NodeFSP.mkdir(replacementProjects));
        yield* Effect.promise(() =>
          NodeFSP.rm(NodePath.join(home, "claude", "projects"), { recursive: true }),
        );
        const afterRootCleanup = yield* UsageService.make;
        const missingRoot = yield* afterRootCleanup.readSummary(WINDOW);
        assert.deepStrictEqual(missingRoot.buckets, first.buckets);
        assert.strictEqual(missingRoot.sources[0]?.distinctSessions, 1);
        assert.strictEqual(missingRoot.sources[0]?.status, "ok");
        assert.deepStrictEqual(missingRoot.sources[0]?.fingerprint, first.sources[0]?.fingerprint);
        yield* Effect.promise(async () => {
          const projects = NodePath.join(home, "claude", "projects");
          await NodeFSP.rename(replacementProjects, projects);
          await NodeFSP.writeFile(NodePath.join(projects, "new.jsonl"), claudeLine(2, 7));
        });
        const recreated = yield* afterRootCleanup.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(recreated), 12);
        assert.deepStrictEqual(recreated.sources[0]?.fingerprint, first.sources[0]?.fingerprint);

        const merged = mergeUsage(
          [
            {
              environmentId: EnvironmentId.make("cleanup-test"),
              label: "test",
              summary: recreated,
            },
            {
              environmentId: EnvironmentId.make("other-environment"),
              label: "before cleanup",
              summary: first,
            },
          ],
          missingRoot.contractVersion,
        );
        assert.strictEqual(merged.outputTokens, 12);
        assert.strictEqual(merged.sessions, 1);
        assert.strictEqual(merged.costUsd, recreated.buckets[0]?.costUsd);

        const outsideWindow = yield* restarted.readSummary({
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-02"),
        });
        assert.deepStrictEqual(outsideWindow.buckets, []);
        assert.strictEqual(outsideWindow.sources[0]?.distinctSessions, 0);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-service-cleanup-test",
            home,
            settings: {
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("claudeAgent")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  config: { homePath: alias },
                },
              },
            },
            ratesDocument: {
              "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
            },
          }),
        ),
      );
    }),
  );

  it.effect.each([
    { label: "the default 92 days", retention: undefined, expected: 1 },
    { label: "unlimited", retention: "unlimited" as const, expected: 15 },
  ])(
    "retains deleted transcripts according to $label across restart and settings changes",
    ({ retention, expected }) =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const now = Date.parse("2026-08-02T12:00:00Z");
        yield* TestClock.setTime(now);
        const window = { ...WINDOW, sinceDay: UsageDay.make("2024-01-01") };
        const files = [92, 93, 180, 730].map((days, index) => ({
          path: `${transcript}-${index}.jsonl`,
          timestamp: now - days * 86400000,
          content: claudeLine(index, 2 ** index).replace(
            "2026-08-01T10:00:00Z",
            DateTime.formatIso(DateTime.makeUnsafe(now - days * 86400000)),
          ),
        }));
        yield* Effect.promise(async () => {
          for (const file of files) {
            await NodeFSP.writeFile(file.path, file.content);
            await NodeFSP.utimes(file.path, file.timestamp / 1000, file.timestamp / 1000);
          }
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(window);
          assert.strictEqual(totalOutputTokens(first), 15);
          yield* service.awaitPersisted;
          yield* Effect.forEach(files, (file) => Effect.promise(() => NodeFSP.rm(file.path)), {
            concurrency: 4,
            discard: true,
          });
          const restarted = yield* UsageService.make;
          const saved = yield* restarted.readSummary(window);
          assert.strictEqual(totalOutputTokens(saved), expected);
          assert.deepStrictEqual(saved.sources[0]?.fingerprint, first.sources[0]?.fingerprint);
          const narrow = yield* restarted.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(narrow), 0);
          assert.strictEqual(narrow.sources[0]?.distinctSessions, 0);

          const config = yield* ServerSettings.ServerSettingsService;
          yield* config.updateSettings({ usageHistoryRetentionDays: 1 });
          assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(window)), 0);
          yield* restarted.awaitPersisted;
          yield* config.updateSettings({ usageHistoryRetentionDays: "unlimited" });
          const afterPruning = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* afterPruning.readSummary(window)), 0);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-retention",
              home,
              settings: {
                ...settings,
                ...(retention === undefined ? {} : { usageHistoryRetentionDays: retention }),
              },
            }),
          ),
        );
      }),
  );

  it.effect("keeps retained history when an obsolete scan finishes after retention widens", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      const timestamp = CURSOR_NOW - 180 * 24 * HOUR_MS;
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          transcript,
          claudeLine(1, 11).replace(
            "2026-08-01T10:00:00Z",
            DateTime.formatIso(DateTime.makeUnsafe(timestamp)),
          ),
        );
        await NodeFSP.utimes(transcript, timestamp / 1000, timestamp / 1000);
      });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let scans = 0;
      yield* Effect.gen(function* () {
        const config = yield* ServerSettings.ServerSettingsService;
        const service = yield* UsageService.make.pipe(
          Effect.provideService(CursorUsageAccounts.CursorUsageAccounts, {
            scan: () =>
              Effect.gen(function* () {
                if (++scans === 1) {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                }
                return [];
              }),
            awaitPersisted: Effect.void,
          }),
        );
        const window = { ...WINDOW, sinceDay: UsageDay.make("2024-01-01") };
        const oldScan = yield* service.readSummary(window).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* config.updateSettings({ usageHistoryRetentionDays: "unlimited" });
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(window)), 11);
        yield* service.awaitPersisted;
        yield* Effect.promise(() => NodeFSP.rm(transcript));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(oldScan);
        yield* service.awaitPersisted;
        const restarted = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(window)), 11);
      }).pipe(Effect.provide(layerService({ prefix: "usage-retention-race", home, settings })));
    }),
  );

  it.effect("credits the same copy of a duplicate after its transcripts are deleted", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const dir = NodePath.dirname(transcript);
      const [first = "", second = ""] = yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(dir, "a.jsonl"), "");
        await NodeFSP.writeFile(NodePath.join(dir, "b.jsonl"), "");
        return (await NodeFSP.readdir(dir)).map((name) => NodePath.join(dir, name));
      });
      const forked = (line: string) => line.replace('"session-1"', '"session-2"');
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          first,
          claudeLine(1, 5).replace(
            '"message":',
            '"padding":' + encodeUnknownJsonString("x".repeat(9 * 1024 * 1024)) + ',"message":',
          ),
        );
        await NodeFSP.writeFile(second, forked(claudeLine(1, 5)) + forked(claudeLine(2, 7)));
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const live = yield* service.readSummary(WINDOW);
        assert.strictEqual(live.buckets[0]?.sessions, 2);

        yield* Effect.promise(() => Promise.all([NodeFSP.rm(first), NodeFSP.rm(second)]));
        const saved = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(saved.buckets, live.buckets);
        assert.deepStrictEqual(saved.sources, live.sources);
        yield* service.awaitPersisted;
        const restored = yield* (yield* UsageService.make).readSummary(WINDOW);
        assert.deepStrictEqual(restored.buckets, live.buckets);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-copy-order-test", home, settings })),
      );
    }),
  );

  it.effect("leaves a duplicate uncounted when its first copy is before the window", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const dir = NodePath.dirname(transcript);
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(dir, "a.jsonl"), "");
        await NodeFSP.writeFile(NodePath.join(dir, "b.jsonl"), "");
        const [first = "", second = ""] = (await NodeFSP.readdir(dir)).map((name) =>
          NodePath.join(dir, name),
        );
        const nextDay = (line: string) => line.replace("2026-08-01", "2026-08-02");
        await NodeFSP.writeFile(first, claudeLine(1, 5));
        await NodeFSP.writeFile(second, nextDay(claudeLine(1, 5)) + nextDay(claudeLine(2, 7)));
      });
      yield* Effect.gen(function* () {
        const summary = yield* (yield* UsageService.make).readSummary({
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-02"),
        });
        assert.strictEqual(totalOutputTokens(summary), 7);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-early-copy-test", home, settings })),
      );
    }),
  );

  it.effect("credits the same copy of a duplicate from the last scan as an exact read does", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-15T00:00:00Z"));
      const { transcript, settings, home } = yield* setup;
      const dir = NodePath.dirname(transcript);
      const [first = "", second = ""] = yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(dir, "a.jsonl"), "");
        await NodeFSP.writeFile(NodePath.join(dir, "b.jsonl"), "");
        return (await NodeFSP.readdir(dir)).map((name) => NodePath.join(dir, name));
      });
      const forked = (line: string) => line.replace('"session-1"', '"session-2"');
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(first, claudeLine(1, 5));
        await NodeFSP.utimes(first, BEFORE_NARROW_WINDOW, BEFORE_NARROW_WINDOW);
        await NodeFSP.writeFile(second, forked(claudeLine(1, 5)) + forked(claudeLine(2, 7)));
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        // The narrow window saves the second copy before the wide one reads the first.
        yield* service.readSummary(NARROW_WINDOW);
        const exact = yield* service.readSummary(WINDOW);
        yield* service.awaitPersisted;
        const restarted = yield* UsageService.make;
        const saved = yield* restarted.readSummary({ ...WINDOW, provisional: true });
        assert.isTrue(saved.sources.some((source) => source.refreshing === true));
        assert.deepStrictEqual(saved.buckets, exact.buckets);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-saved-order-test", home, settings })),
      );

      // A narrow scan that first saves the earlier copy still puts it before a later file it skipped.
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(first, forked(claudeLine(1, 5)) + forked(claudeLine(2, 7)));
        await NodeFSP.utimes(
          first,
          Date.parse("2026-07-01T00:00:00Z") / 1000,
          Date.parse("2026-07-01T00:00:00Z") / 1000,
        );
        await NodeFSP.writeFile(second, claudeLine(1, 5));
        await NodeFSP.utimes(second, BEFORE_NARROW_WINDOW, BEFORE_NARROW_WINDOW);
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        yield* service.readSummary(WINDOW);
        yield* Effect.promise(() =>
          NodeFSP.utimes(first, NARROW_WINDOW_MTIME, NARROW_WINDOW_MTIME),
        );
        yield* service.readSummary(NARROW_WINDOW);
        const saved = yield* service.readSummary({ ...WINDOW, provisional: true });
        assert.isTrue(saved.sources.some((source) => source.refreshing === true));
        const exact = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(saved.buckets, exact.buckets);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-narrow-order-test", home, settings })),
      );
    }),
  );

  it.effect(
    "keeps an absent directory missing when its cached files only contain diagnostics",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() =>
          NodeFSP.rm(NodePath.join(home, "claude", "projects"), { recursive: true }),
        );
        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const mtimeMs = yield* Clock.currentTimeMillis;
          const cache = makeScanCacheWriter()(
            new Map([
              [
                transcript,
                {
                  size: 0,
                  mtimeMs,
                  provider: "claude" as const,
                  records: [],
                  tailRecords: [],
                  malformedRecords: [mtimeMs, mtimeMs],
                  position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
                },
              ],
            ]),
            {},
          );
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(stateDir, { recursive: true });
            await NodeFSP.writeFile(NodePath.join(stateDir, SCAN_CACHE_FILE_NAME), cache);
          });
          const summary = yield* (yield* UsageService.make).readSummary(WINDOW);
          const source = summary.sources.find((source) => source.fingerprint.provider === "claude");
          assert.strictEqual(source?.status, "missing");
          assert.strictEqual(source?.scannedFiles, 0);
          assert.strictEqual(source?.malformedRecords, 2);
        }).pipe(
          Effect.provide(
            layerService({ prefix: "usage-service-missing-diagnostics", home, settings }),
          ),
        );
      }),
  );

  it.effect("reports saved usage of a removed directory only for windows it reaches", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-12T00:00:00Z"));
      const { transcript, settings, home } = yield* setup;
      // Saved usage is pruned after the retention window, so pin "now" near the write.
      yield* TestClock.setTime(Date.parse("2026-08-15T00:00:00Z"));
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, claudeLine(1, 5));
        const lastWrite = Date.parse("2026-08-01T10:00:00Z") / 1000;
        await NodeFSP.utimes(transcript, lastWrite, lastWrite);
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(layerService({ prefix: "usage-service-saved-window-test", home, settings })),
      );
      const first = yield* service.readSummary(WINDOW);
      yield* Effect.promise(() =>
        NodeFSP.rm(NodePath.join(home, "claude", "projects"), { recursive: true }),
      );

      const reached = yield* service.readSummary(WINDOW);
      assert.deepStrictEqual(reached.buckets, first.buckets);
      assert.strictEqual(reached.sources[0]?.status, "ok");

      const later = yield* service.readSummary({
        timeZone: "UTC",
        sinceDay: UsageDay.make("2026-08-10"),
        untilDay: UsageDay.make("2026-08-12"),
      });
      assert.deepStrictEqual(later.buckets, []);
      assert.strictEqual(later.sources[0]?.status, "missing");
      assert.strictEqual(later.sources[0]?.scannedFiles, 0);
    }),
  );

  it.effect("does not share an in-flight scan after custom prices change", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5, "example-model")));
      const transcriptDir = yield* Effect.promise(() =>
        NodeFSP.realpath(NodePath.join(home, "claude", "projects")),
      );

      yield* Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const fileSystem = yield* FileSystem.FileSystem;
        const firstScanStarted = yield* Deferred.make<void>();
        const secondScanStarted = yield* Deferred.make<void>();
        const releaseRates = yield* Deferred.make<void>();
        let homeProbes = 0;
        const service = yield* UsageService.make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            exists: (path) =>
              fileSystem.exists(path).pipe(
                Effect.tap(() => {
                  if (path !== transcriptDir) return Effect.void;
                  homeProbes += 1;
                  return Deferred.succeed(
                    homeProbes === 1 ? firstScanStarted : secondScanStarted,
                    undefined,
                  );
                }),
              ),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Deferred.await(releaseRates).pipe(
                Effect.as(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      "example-model": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-5 },
                    }),
                  ),
                ),
              ),
            ),
          ),
        );

        const first = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Deferred.await(firstScanStarted);
        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
          },
        });
        const second = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Deferred.await(secondScanStarted);
        yield* Deferred.succeed(releaseRates, undefined);

        const original = yield* Fiber.join(first);
        const updated = yield* Fiber.join(second);
        // Fetched rates price the first read, so scans must start while the fetch is pending.
        assert.isAbove(original.buckets[0]?.costUsd ?? 0, 0);
        assert.closeTo(updated.buckets[0]?.costUsd ?? -1, 0.00006, 1e-12);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-price-race-test", home, settings })),
      );
    }),
  );

  it.effect.each(["network", "http", "invalidJson", "empty"] as const)(
    "recovers pricing through the GitHub API after a %s failure",
    (failure) =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const requests: HttpClientRequest.HttpClientRequest[] = [];
        const ratesDocument = {
          "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
        };
        const serviceLayer = layerService({
          prefix: `usage-service-rates-fallback-${failure}-test`,
          home,
          settings,
          onRatesFetch: (request) => requests.push(request),
          ratesResponse: (request) => {
            if (request.url.startsWith("https://api.github.com/")) {
              return Effect.succeed(Response.json(ratesDocument));
            }
            if (failure === "network") {
              return Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request,
                    cause: new Error("getaddrinfo ENOTFOUND raw.githubusercontent.com"),
                  }),
                }),
              );
            }
            return Effect.succeed(
              failure === "invalidJson"
                ? new Response("not JSON")
                : Response.json({}, { status: failure === "http" ? 503 : 200 }),
            );
          },
        });
        const service = yield* UsageService.make.pipe(Effect.provide(serviceLayer));

        const summary = yield* service.readSummary(WINDOW);
        assert.strictEqual(summary.pricing.status, "fresh");
        assert.strictEqual(summary.pricing.knownModels, 1);
        assert.closeTo(summary.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);
        assert.deepStrictEqual(
          requests.map((request) => request.url),
          [
            "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
            "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main",
          ],
        );
        assert.strictEqual(requests[1]?.headers.accept, "application/vnd.github.raw+json");

        const restarted = yield* UsageService.make.pipe(Effect.provide(serviceLayer));
        const cached = yield* restarted.readSummary(WINDOW);
        assert.strictEqual(cached.pricing.status, "cached");
        assert.deepStrictEqual(cached.buckets, summary.buckets);
        assert.strictEqual(requests.length, 2);
      }),
  );

  it.effect("refetches cached rates early for a model they do not list", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-02T00:00:00Z"));
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          transcript,
          claudeLine(1, 5, "claude-new-model") + claudeLine(2, 5, "claude-unknown-model"),
        ),
      );
      const requests: string[] = [];
      let ratesDocument: Record<string, unknown> = {
        "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
      };
      const serviceLayer = layerService({
        prefix: "usage-service-unlisted-model-test",
        home,
        settings,
        onRatesFetch: (request) => requests.push(request.url),
        ratesResponse: () => Effect.succeed(Response.json(ratesDocument)),
      });
      const newModelCost = (summary: UsageSummary) =>
        summary.buckets.find((bucket) => bucket.model === "claude-new-model")?.costUsd;

      // Rates fetched for this scan are fresh: no second request for the models they lack.
      const first = yield* (yield* UsageService.make.pipe(
        Effect.provide(serviceLayer),
      )).readSummary(WINDOW);
      assert.strictEqual(newModelCost(first), 0);
      assert.strictEqual(requests.length, 1);

      // An hour later LiteLLM lists the new model; a restarted server starts from the cached table.
      ratesDocument = {
        ...ratesDocument,
        "claude-new-model": { input_cost_per_token: 2e-5, output_cost_per_token: 1e-4 },
      };
      yield* TestClock.adjust(Duration.hours(1));
      const service = yield* UsageService.make.pipe(Effect.provide(serviceLayer));
      const refreshed = yield* service.readSummary(WINDOW);
      assert.strictEqual(refreshed.pricing.status, "fresh");
      assert.closeTo(newModelCost(refreshed) ?? -1, 10 * 2e-5 + 5 * 1e-4, 1e-12);
      assert.strictEqual(requests.length, 2);

      // A model the fresh table still lacks does not refetch again before the TTL.
      yield* TestClock.adjust(Duration.hours(1));
      yield* service.readSummary(WINDOW);
      assert.strictEqual(requests.length, 2);
    }),
  );

  it.effect("does not orphan an in-flight scan when its first caller is interrupted", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const service = yield* UsageService.make.pipe(
        Effect.provide(layerService({ prefix: "usage-service-interruption-test", home, settings })),
      );

      let orphanedAt: number | undefined;
      // oxlint-disable-next-line t3code/no-polling-loop-in-tests -- Fixed-count scheduler interruption matrix; each iteration exercises a different interruption point.
      for (let interruptAt = 1; interruptAt <= 31; interruptAt += 1) {
        const tasks: Array<() => void> = [];
        const dispatcher: Scheduler.SchedulerDispatcher = {
          scheduleTask: (task) => tasks.push(task),
          flush: () => {
            let task: (() => void) | undefined;
            while ((task = tasks.shift()) !== undefined) task();
          },
        };

        let requestFiber: Fiber.Fiber<unknown, unknown> | undefined;
        let requestChecks = 0;
        const scheduler: Scheduler.Scheduler = {
          executionMode: "async",
          makeDispatcher: () => dispatcher,
          shouldYield: (fiber) => {
            if (fiber !== requestFiber) return false;
            requestChecks += 1;
            if (requestChecks !== interruptAt) return false;
            fiber.interruptUnsafe();
            return true;
          },
        };

        const input: UsageSummaryInput = {
          ...WINDOW,
          sinceDay: UsageDay.make("2026-09-01"),
          untilDay: UsageDay.make(`2026-08-${String(interruptAt).padStart(2, "0")}`),
        };
        const first = yield* service
          .readSummary(input)
          .pipe(
            Effect.exit,
            Effect.provideService(Scheduler.Scheduler, scheduler),
            Effect.forkChild,
          );
        requestFiber = first;
        yield* Effect.yieldNow;
        dispatcher.flush();

        const second = yield* service.readSummary(input).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => "success" as const,
          }),
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        dispatcher.flush();
        const secondExit = second.pollUnsafe();
        if (secondExit === undefined) {
          second.interruptUnsafe();
          orphanedAt = interruptAt;
          break;
        }
        if (Exit.isFailure(secondExit)) {
          assert.fail("the matching request fiber was interrupted");
        }
        assert.strictEqual(secondExit.value, "invalidWindow");
      }

      assert.isUndefined(
        orphanedAt,
        `interruption left the next matching request pending at scheduler check ${orphanedAt}`,
      );
    }),
  );

  it.effect(
    "stops reading when a scan fails, without delaying saved answers or the next scan",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const large = NodePath.join(NodePath.dirname(transcript), "large.jsonl");
        const reading = Promise.withResolvers<void>();
        const disk = Promise.withResolvers<void>();
        const transcripts = yield* watchTranscripts(async (name) => {
          if (name !== "large.jsonl") return;
          reading.resolve();
          await disk.promise;
        });
        let otherSource: Effect.Effect<[], UsageReadError> = Effect.succeed([]);
        let onOtherSourceEntered: Deferred.Deferred<void> | null = null;
        const service = yield* UsageService.make.pipe(
          Effect.provideService(AntigravityUsage.AntigravityUsage, {
            scan: () => {
              const current = otherSource;
              const entered = onOtherSourceEntered;
              otherSource = Effect.succeed([]);
              onOtherSourceEntered = null;
              return entered === null
                ? Effect.suspend(() => current)
                : Deferred.succeed(entered, undefined).pipe(Effect.andThen(current));
            },
          }),
          Effect.provide(layerService({ prefix: "usage-service-failed-scan", home, settings })),
        );
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(0, 5)));
        yield* service.readSummary(WINDOW);

        // Each line fills a read of its own, so a read that nothing stops makes at least 40.
        const lines = Array.from(
          { length: 40 },
          (_, i) => `${" ".repeat(256 * 1024)}\n${claudeLine(i + 1, 1)}`,
        );
        yield* Effect.promise(() => NodeFSP.writeFile(large, lines.join("")));
        const failure = yield* Deferred.make<[], UsageReadError>();
        const antigravityEntered = yield* Deferred.make<void>();
        otherSource = Deferred.await(failure);
        onOtherSourceEntered = antigravityEntered;
        const failed = yield* Effect.forkChild(Effect.flip(service.readSummary(WINDOW)));
        yield* Effect.promise(() => reading.promise);
        yield* Deferred.await(antigravityEntered);
        const saved = yield* service.readSummary({ ...WINDOW, provisional: true });
        assert.strictEqual(totalOutputTokens(saved), 5);

        yield* Deferred.fail(
          failure,
          new UsageReadError({ reason: "scanFailed", detail: "Another source could not be read." }),
        );
        disk.resolve();
        assert.strictEqual((yield* Fiber.join(failed)).reason, "scanFailed");
        assert.strictEqual(transcripts.openNow, 0);
        const stopped = transcripts.opened.find(({ name }) => name === "large.jsonl");
        assert.isBelow(stopped?.reads ?? Infinity, lines.length);

        otherSource = Effect.succeed([]);
        const next = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(next), 5 + lines.length);
      }).pipe(Effect.scoped),
  );
  it.effect("persists only changed transcripts and restores their usage after deletion", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const paths = Array.from({ length: 16 }, (_, i) =>
        NodePath.join(NodePath.dirname(transcript), `session-${i}.jsonl`),
      );
      yield* Effect.forEach(paths, (file, i) =>
        Effect.promise(() => NodeFSP.writeFile(file, claudeLine(i, 1))),
      );
      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const sqlitePath = NodePath.join(stateDir, USAGE_SQLITE_INDEX_FILE);
        const service = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 16);
        yield* service.awaitPersisted;
        const base = yield* Effect.promise(() => NodeFSP.stat(sqlitePath));
        for (const i of [0, 1]) {
          yield* Effect.promise(() => NodeFSP.appendFile(paths[i]!, claudeLine(20 + i, 2)));
          const current = i === 0 ? service : yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* current.readSummary(WINDOW)), 18 + i * 2);
          yield* current.awaitPersisted;
          const saved = yield* Effect.promise(() => NodeFSP.stat(sqlitePath));
          assert.strictEqual(saved.ino, base.ino);
        }
        yield* Effect.forEach(paths, (file) => Effect.promise(() => NodeFSP.rm(file)));
        const restored = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* restored.readSummary(WINDOW)), 20);
        yield* restored.awaitPersisted;
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-incremental", home, settings })),
      );
    }),
  );

  it.effect(
    "discovers archived sessions, deduplicates overlap, skips cold archive re-walks, and serves cached history when archive is offline",
    () =>
      Effect.gen(function* () {
        const { home, transcript, settings } = yield* setup;
        const codexSessions = NodePath.join(home, "codex", "sessions", "2026", "08", "01");
        const codexArchived = NodePath.join(home, "codex", "archived_sessions");
        const remoteRoot = NodePath.join(home, "nas-share", "host");
        const remoteClaude = NodePath.join(remoteRoot, "claude", "proj");
        const remoteCodex = NodePath.join(remoteRoot, "codex", "2026", "08", "01");
        const grokPreserved = NodePath.join(home, ".grok-preserved", "sessions", "proj", "sess-1");
        const archiveLinkDir = NodePath.join(home, ".local", "state", "session-archive");
        const archiveLink = NodePath.join(archiveLinkDir, "remote");

        const codexRollout = (sessionId: string, outputTokens: number) =>
          [
            JSON.stringify({
              timestamp: "2026-08-01T10:00:00Z",
              type: "session_meta",
              payload: { id: sessionId, model_provider: "openai" },
            }),
            JSON.stringify({
              timestamp: "2026-08-01T10:00:01Z",
              type: "turn_context",
              payload: { turn_id: "t1", model: "gpt-6-astra" },
            }),
            JSON.stringify({
              timestamp: "2026-08-01T10:00:02Z",
              type: "event_msg",
              payload: {
                type: "token_count",
                info: {
                  last_token_usage: {
                    input_tokens: 10,
                    cached_input_tokens: 0,
                    output_tokens: outputTokens,
                    reasoning_output_tokens: 0,
                    total_tokens: 10 + outputTokens,
                  },
                  total_token_usage: {
                    input_tokens: 10,
                    cached_input_tokens: 0,
                    output_tokens: outputTokens,
                    reasoning_output_tokens: 0,
                    total_tokens: 10 + outputTokens,
                  },
                },
              },
            }),
          ].join("\n") + "\n";

        const grokUpdate = JSON.stringify({
          timestamp: Date.parse("2026-08-01T11:00:00Z"),
          params: {
            sessionId: "grok-old",
            update: {
              sessionUpdate: "turn_completed",
              prompt_id: "p1",
              usage: {
                inputTokens: 10,
                outputTokens: 7,
                cachedReadTokens: 0,
                cacheCreationTokens: 0,
                reasoningTokens: 0,
              },
            },
          },
        });

        yield* Effect.promise(async () => {
          for (const dir of [
            codexSessions,
            codexArchived,
            remoteClaude,
            remoteCodex,
            grokPreserved,
            archiveLinkDir,
          ]) {
            await NodeFSP.mkdir(dir, { recursive: true });
          }
          await NodeFSP.symlink(remoteRoot, archiveLink);
          // Live Claude has msg 1 (out=10); archive Claude has msg 1 (duplicate) + msg 2 (out=20).
          await NodeFSP.writeFile(transcript, `${claudeLine(1, 10)}\n`);
          await NodeFSP.writeFile(
            NodePath.join(remoteClaude, "session.jsonl"),
            `${claudeLine(1, 10)}\n${claudeLine(2, 20)}\n`,
          );
          // Live Codex has sess-live (out=15); remoteCodex has sess-live (duplicate) + sess-remote (out=25);
          // archived_sessions has sess-arch (out=30).
          await NodeFSP.writeFile(
            NodePath.join(codexSessions, "live.jsonl"),
            codexRollout("sess-live", 15),
          );
          await NodeFSP.writeFile(
            NodePath.join(remoteCodex, "live.jsonl"),
            codexRollout("sess-live", 15),
          );
          await NodeFSP.writeFile(
            NodePath.join(remoteCodex, "remote.jsonl"),
            codexRollout("sess-remote", 25),
          );
          await NodeFSP.writeFile(
            NodePath.join(codexArchived, "arch.jsonl"),
            codexRollout("sess-arch", 30),
          );
          // Preserved Grok has out=7.
          await NodeFSP.writeFile(NodePath.join(grokPreserved, "updates.jsonl"), `${grokUpdate}\n`);
        });

        const expectTotals = (summary: UsageSummary) => {
          const outByProvider = new Map<string, number>();
          for (const bucket of summary.buckets) {
            outByProvider.set(
              bucket.provider,
              (outByProvider.get(bucket.provider) ?? 0) + bucket.totals.outputTokens,
            );
          }
          // Claude: 10 (live) + 20 (archive, msg 1 deduped) = 30
          assert.strictEqual(outByProvider.get("claude"), 30);
          // Codex: 15 (live) + 25 (remote, sess-live deduped) + 30 (archived_sessions) = 70
          assert.strictEqual(outByProvider.get("codex"), 70);
          // Grok: 7 (preserved)
          assert.strictEqual(outByProvider.get("grok"), 7);
        };

        yield* Effect.gen(function* () {
          const first = yield* UsageService.make;
          const summary1 = yield* first.readSummary(WINDOW);
          expectTotals(summary1);
          yield* first.awaitPersisted;

          // Simulate NAS/SMB archive going offline after initial indexing.
          yield* Effect.promise(() => NodeFSP.rm(remoteRoot, { recursive: true, force: true }));

          // Restarted server still serves all cached archive totals cleanly while offline.
          const restarted = yield* UsageService.make;
          const summary2 = yield* restarted.readSummary({ ...WINDOW, awaitRefresh: true });
          expectTotals(summary2);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-archive-e2e",
              home,
              settings: { ...settings, usageHistoryRetentionDays: "unlimited" },
            }),
          ),
        );
      }),
  );

  it.effect(
    "counts archived Codex rollouts once across active, archived, copied, and moved sessions",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { home, settings } = yield* setup;
        const codexHome = NodePath.join(home, "codex");
        const sessions = NodePath.join(codexHome, "sessions");
        const archived = NodePath.join(codexHome, "archived_sessions");
        const copied = NodePath.join(sessions, "copied.jsonl");
        const subagent = NodePath.join(sessions, "subagent.jsonl");
        const legacy = NodePath.join(sessions, "2026", "08", "01", "legacy.jsonl");
        const usageLine = (outputTokens: number, timestamp = "2026-08-01T10:00:00Z") =>
          encodeUnknownJsonString({
            type: "event_msg",
            timestamp,
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 0, output_tokens: outputTokens } },
            },
          }) + "\n";
        const header = (sessionId: string) =>
          [
            { type: "session_meta", payload: { id: sessionId } },
            { type: "turn_context", payload: { model: "gpt-6-astra" } },
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n";
        const rollout = (sessionId: string, outputTokens: number) =>
          header(sessionId) + usageLine(outputTokens);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.dirname(legacy), { recursive: true });
          await NodeFSP.mkdir(archived, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(sessions, "live.jsonl"), rollout("live", 10));
          await NodeFSP.writeFile(NodePath.join(archived, "old.jsonl"), rollout("old", 20));
          await NodeFSP.writeFile(copied, rollout("copy", 40));
          await NodeFSP.copyFile(copied, NodePath.join(archived, "copied.jsonl"));
          await NodeFSP.writeFile(subagent, rollout("subagent", 15));
          await NodeFSP.writeFile(legacy, rollout("legacy", 30));
        });
        const realSessions = yield* Effect.promise(() => NodeFSP.realpath(sessions));

        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(first), 115);
          const codexSources = first.sources.filter(
            (source) => source.fingerprint.provider === "codex" && source.status !== "missing",
          );
          assert.strictEqual(codexSources.length, 1);
          assert.strictEqual(codexSources[0]?.status, "ok");
          assert.strictEqual(codexSources[0]?.distinctSessions, 5);
          assert.strictEqual(codexSources[0]?.fingerprint.resolvedHomePath, realSessions);
          yield* service.awaitPersisted;

          // Delegated subagents often write a final turn and move to archived_sessions before the next scan.
          yield* Effect.promise(async () => {
            await NodeFSP.appendFile(subagent, usageLine(25, "2026-08-01T10:05:00Z"));
            await NodeFSP.rename(subagent, NodePath.join(archived, "subagent.jsonl"));
            await NodeFSP.unlink(copied);
            // The archived copy reports the same request by response ID, at its own earlier time.
            await NodeFSP.unlink(legacy);
            await NodeFSP.writeFile(
              NodePath.join(archived, "legacy.jsonl.zst"),
              NodeZlib.zstdCompressSync(
                header("legacy") +
                  encodeUnknownJsonString({
                    type: "token_usage_record",
                    timestamp: "2026-08-01T09:59:58Z",
                    payload: {
                      response_id: "resp_legacy",
                      usage: { input_tokens: 0, output_tokens: 30 },
                    },
                  }) +
                  "\n",
              ),
            );
          });

          const moved = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(moved), 140);
          assert.strictEqual(
            moved.sources.find((source) => source.fingerprint.provider === "codex")
              ?.distinctSessions,
            5,
          );
          yield* service.awaitPersisted;

          const restarted = yield* UsageService.make;
          const afterRestart = yield* restarted.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(afterRestart), 140);
          assert.strictEqual(
            afterRestart.sources.find((source) => source.fingerprint.provider === "codex")
              ?.distinctSessions,
            5,
          );
          yield* restarted.awaitPersisted;

          // Removing archived_sessions still retains cached archived rollouts within the retention window.
          yield* Effect.promise(() => NodeFSP.rm(archived, { recursive: true }));
          const retained = yield* restarted.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(retained), 140);
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-codex-archived", home, settings })),
        );
      }),
  );

  it.effect("reads each archive when two Codex homes share one sessions directory", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
      const { home } = yield* setup;
      const first = NodePath.join(home, "codex-first");
      const second = NodePath.join(home, "codex-second");
      const rollout = (sessionId: string, outputTokens: number) =>
        [
          { type: "session_meta", payload: { id: sessionId } },
          { type: "turn_context", payload: { model: "gpt-6-astra" } },
          {
            type: "event_msg",
            timestamp: "2026-08-01T10:00:00Z",
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 0, output_tokens: outputTokens } },
            },
          },
        ]
          .map((line) => encodeUnknownJsonString(line))
          .join("\n") + "\n";
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(first, "sessions"), { recursive: true });
        await NodeFSP.mkdir(NodePath.join(first, "archived_sessions"), { recursive: true });
        await NodeFSP.mkdir(NodePath.join(second, "archived_sessions"), { recursive: true });
        await NodeFSP.symlink(
          NodePath.join(first, "sessions"),
          NodePath.join(second, "sessions"),
          "junction",
        );
        await NodeFSP.writeFile(
          NodePath.join(first, "sessions", "live.jsonl"),
          rollout("live", 10),
        );
        await NodeFSP.writeFile(
          NodePath.join(first, "archived_sessions", "a.jsonl"),
          rollout("first-archived", 20),
        );
        await NodeFSP.writeFile(
          NodePath.join(second, "archived_sessions", "b.jsonl"),
          rollout("second-archived", 40),
        );
      });
      const settings = {
        providerInstances: {
          [ProviderInstanceId.make("codex-first")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: first },
          },
          [ProviderInstanceId.make("codex-second")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: second },
          },
        },
      };

      const summary = yield* Effect.gen(function* () {
        return yield* (yield* UsageService.make).readSummary(WINDOW);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-codex-shared-sessions", home, settings })),
      );
      assert.strictEqual(totalOutputTokens(summary), 70);
      const codexSources = summary.sources.filter(
        (source) => source.fingerprint.provider === "codex" && source.status !== "missing",
      );
      assert.strictEqual(codexSources.length, 1);
      assert.strictEqual(codexSources[0]?.distinctSessions, 3);
    }),
  );

  it.effect("marks Codex partial when archived_sessions is unreadable or sessions is missing", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
      const { home, settings } = yield* setup;
      const codexHome = NodePath.join(home, "codex");
      const sessions = NodePath.join(codexHome, "sessions");
      const archived = NodePath.join(codexHome, "archived_sessions");
      const rollout = (sessionId: string, outputTokens: number) =>
        [
          { type: "session_meta", payload: { id: sessionId } },
          { type: "turn_context", payload: { model: "gpt-6-astra" } },
          {
            type: "event_msg",
            timestamp: "2026-08-01T10:00:00Z",
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 0, output_tokens: outputTokens } },
            },
          },
        ]
          .map((line) => encodeUnknownJsonString(line))
          .join("\n") + "\n";
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sessions, { recursive: true });
        await NodeFSP.mkdir(archived, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(sessions, "live.jsonl"), rollout("live", 10));
        await NodeFSP.writeFile(NodePath.join(archived, "old.jsonl"), rollout("old", 20));
      });

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const complete = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(complete), 30);
        assert.strictEqual(
          complete.sources.find((source) => source.fingerprint.provider === "codex")?.status,
          "ok",
        );
        yield* service.awaitPersisted;

        yield* Effect.promise(async () => {
          await NodeFSP.rm(archived, { recursive: true });
          await NodeFSP.writeFile(archived, "not a directory");
        });
        const unreadable = yield* service.readSummary(WINDOW);
        assert.strictEqual(
          unreadable.sources.find((source) => source.fingerprint.provider === "codex")?.status,
          "partial",
        );
        assert.strictEqual(totalOutputTokens(unreadable), 30);

        // An archive-only scan without the active sessions directory reports partial, not ok.
        yield* Effect.promise(async () => {
          await NodeFSP.rm(archived, { force: true });
          await NodeFSP.mkdir(archived, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(archived, "old.jsonl"), rollout("old", 20));
          await NodeFSP.rm(sessions, { recursive: true });
        });
        const archiveOnly = yield* Effect.gen(function* () {
          return yield* (yield* UsageService.make).readSummary(WINDOW);
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-codex-archive-only", home, settings })),
        );
        assert.strictEqual(totalOutputTokens(archiveOnly), 20);
        assert.strictEqual(
          archiveOnly.sources.find((source) => source.fingerprint.provider === "codex")?.status,
          "partial",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-codex-partial", home, settings })),
      );
    }),
  );

  it.effect(
    "returns a deterministic revision, omits buckets on matching ifRevision, coalesces conditional and plain scans, and works with maxStaleMs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T15:00:00Z"));
        const { transcript, home, settings } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          assert.isString(first.revision);
          assert.isUndefined(first.notModified);
          assert.isAbove(first.buckets.length, 0);

          const unchanged = yield* service.readSummary({
            ...WINDOW,
            ifRevision: first.revision,
          });
          assert.strictEqual(unchanged.revision, first.revision);
          assert.strictEqual(unchanged.notModified, true);
          assert.deepStrictEqual(unchanged.buckets, []);
          assert.isAbove(unchanged.sources.length, 0);

          const [conditionalConcurrent, plainConcurrent] = yield* Effect.all(
            [
              service.readSummary({ ...WINDOW, ifRevision: first.revision }),
              service.readSummary(WINDOW),
            ],
            { concurrency: "unbounded" },
          );
          assert.strictEqual(conditionalConcurrent.notModified, true);
          assert.deepStrictEqual(conditionalConcurrent.buckets, []);
          assert.isUndefined(plainConcurrent.notModified);
          assert.deepStrictEqual(plainConcurrent.buckets, first.buckets);

          // A new disk record changes the revision and returns full buckets even with the old ifRevision.
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 15)));
          yield* TestClock.adjust("10 seconds");
          const changed = yield* service.readSummary({
            ...WINDOW,
            ifRevision: first.revision,
          });
          assert.isString(changed.revision);
          assert.notStrictEqual(changed.revision, first.revision);
          assert.isUndefined(changed.notModified);
          assert.isAbove(changed.buckets.length, 0);
          assert.strictEqual(totalOutputTokens(changed), 20);
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-service-revision-test", home, settings })),
        );
      }),
  );

  it.effect("re-reads a same-size replacement transcript that keeps its mtime", () =>
    Effect.gen(function* () {
      const fixedMtimeSec = Date.parse("2026-08-01T10:00:00Z") / 1000;
      const seedOldTranscript = async (file: string, id: number, tokens: number) => {
        await NodeFSP.writeFile(file, claudeLine(id, tokens));
        await NodeFSP.utimes(file, fixedMtimeSec, fixedMtimeSec);
      };
      yield* TestClock.setTime(Date.parse("2026-08-02T15:00:00Z"));
      const { transcript, home, settings } = yield* setup;
      yield* Effect.promise(() => seedOldTranscript(transcript, 1, 5));
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const first = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(first), 5);
        yield* service.awaitPersisted;

        const restarted = yield* UsageService.make;
        const conditional = { ...WINDOW, ifRevision: first.revision };
        assert.strictEqual((yield* restarted.readSummary(conditional)).notModified, true);

        yield* Effect.promise(async () => {
          const next = `${transcript}.next`;
          await seedOldTranscript(next, 1, 9);
          await NodeFSP.rename(next, transcript);
        });
        const replaced = yield* restarted.readSummary(conditional);
        assert.isUndefined(replaced.notModified);
        assert.strictEqual(totalOutputTokens(replaced), 9);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-same-size-replacement", home, settings })),
      );
    }),
  );

  it.effect("counts a Pi session as T3 Code's by its stored file, for Pi's records only", () =>
    Effect.gen(function* () {
      const { home, settings, transcript } = yield* setup;
      const dir = NodePath.join(home, "pi", "sessions", "project");
      const file = (id: string) => NodePath.join(dir, `2026-08-01T09-00-00-000Z_${id}.jsonl`);
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(transcript, claudeLine(1, 5, "claude-fable-5", "ran-by-t3"));
        for (const id of ["ran-by-t3", "left-by-t3", "ran-in-terminal"]) {
          await NodeFSP.writeFile(
            file(id),
            [
              { type: "session", id },
              {
                type: "message",
                id: `entry-${id}`,
                timestamp: "2026-08-01T10:00:00Z",
                message: {
                  role: "assistant",
                  provider: "openai",
                  model: "gpt-test",
                  usage: { input: 100, output: 20, cost: { total: 1.5 } },
                },
              },
            ]
              .map((entry) => `${encodeUnknownJsonString(entry)}\n`)
              .join(""),
          );
        }
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const thread = (id: string) =>
          encodeUnknownJsonString({ nativeThreadRef: { nativeId: file(id) } });
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id, thread_id, provider, driver, status, updated_at, payload_json)
          VALUES
            ('pi-thread', 'thread', 'my-pi', 'pi', 'idle', '2026-08-01T10:00:00Z', ${thread("ran-by-t3")}),
            ('claude-thread', 'thread', 'claudeAgent', 'claudeAgent', 'idle', '2026-08-01T10:00:00Z', ${thread("ran-in-terminal")})
        `;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({
          attempt_id: "attempt",
          thread_id: "thread",
          run_id: "run",
          attempt_ordinal: 1,
          root_node_id: "node",
          provider: "my-pi",
          provider_thread_id: "pi-thread",
          status: "completed",
          payload_json: encodeUnknownJsonString({ nativeThreadId: file("left-by-t3") }),
        })}`;
        const service = yield* UsageService.make;
        const { buckets } = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(
          buckets.map(({ provider, costUsd, t3CostUsd }) => ({ provider, costUsd, t3CostUsd })),
          [
            { provider: "claude", costUsd: 5, t3CostUsd: undefined },
            { provider: "pi", costUsd: 4.5, t3CostUsd: 3 },
          ],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-service-pi-t3-sessions-test",
            home,
            settings: withDefaultInstances(settings, "pi"),
            ratesDocument: {
              "claude-fable-5": { input_cost_per_token: 0, output_cost_per_token: 1 },
            },
          }),
        ),
      );
    }),
  );

  it.effect(
    "matches full scan exactly across saved days, live append, window switch, and fork collision",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const now = Date.parse("2026-08-06T12:00:00Z");
        yield* TestClock.setTime(now);
        const frozenTs = now - 4 * 86_400_000;
        const frozenIso = DateTime.formatIso(DateTime.makeUnsafe(frozenTs));
        const liveIso = DateTime.formatIso(DateTime.makeUnsafe(now - 3_600_000));
        const frozenPath = `${transcript}-frozen.jsonl`;
        const livePath = `${transcript}-live.jsonl`;
        const forkPath = `${transcript}-fork.jsonl`;
        const wideWindow = {
          sinceDay: UsageDay.make("2026-07-30"),
          untilDay: UsageDay.make("2026-08-06"),
          timeZone: "UTC",
        };
        const narrowWindow = {
          sinceDay: UsageDay.make("2026-08-03"),
          untilDay: UsageDay.make("2026-08-06"),
          timeZone: "UTC",
        };
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            frozenPath,
            claudeLine(1, 10, "claude-fable-5", "sess-frozen").replace(
              "2026-08-01T10:00:00Z",
              frozenIso,
            ),
          );
          await NodeFSP.utimes(frozenPath, frozenTs / 1000, frozenTs / 1000);
        });
        const runParity = Effect.gen(function* () {
          const service = yield* UsageService.make;
          yield* service.readSummary({ ...wideWindow, provisional: true });
          const first = yield* service.readSummary(wideWindow);
          assert.strictEqual(totalOutputTokens(first), 10);

          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(
              livePath,
              claudeLine(2, 25, "claude-fable-5", "sess-live").replace(
                "2026-08-01T10:00:00Z",
                liveIso,
              ),
            );
            await NodeFSP.utimes(livePath, (now - 1000) / 1000, (now - 1000) / 1000);
          });
          const withLive = yield* service.readSummary({ ...wideWindow, awaitRefresh: true });
          assert.strictEqual(totalOutputTokens(withLive), 35);
          assert.strictEqual(withLive.sources[0]?.distinctSessions, 2);
          assert.strictEqual(withLive.sources[0]?.scannedFiles, 2);

          const narrow = yield* service.readSummary(narrowWindow);
          assert.strictEqual(totalOutputTokens(narrow), 25);
          assert.strictEqual(narrow.sources[0]?.distinctSessions, 1);

          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(
              forkPath,
              claudeLine(1, 10, "claude-fable-5", "sess-fork").replace(
                "2026-08-01T10:00:00Z",
                frozenIso,
              ),
            );
            await NodeFSP.utimes(forkPath, now / 1000, now / 1000);
          });
          const withFork = yield* service.readSummary({ ...wideWindow, awaitRefresh: true });
          assert.strictEqual(totalOutputTokens(withFork), 35);

          yield* service.awaitPersisted;
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const db = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, USAGE_SQLITE_INDEX_FILE));
          try {
            const orderedDays = () =>
              db.prepare("SELECT day, signature FROM usage_daily ORDER BY day").all();
            const originalDays = orderedDays();
            assert.deepStrictEqual(
              originalDays.map((row) => row.day),
              ["2026-08-02", "2026-08-06"],
            );
            yield* TestClock.adjust(Duration.days(1));
            const tomorrow = { ...wideWindow, untilDay: UsageDay.make("2026-08-07") };
            const restarted = yield* UsageService.make;
            const saved = yield* restarted.readSummary({ ...tomorrow, provisional: true });
            assert.deepStrictEqual(saved.buckets, withFork.buckets);
            assert.strictEqual(saved.untilDay, tomorrow.untilDay);
            assert.isTrue(saved.sources.some((source) => source.refreshing));
            assert.isFalse(
              saved.sources.some((source) => source.status === "missing" && source.refreshing),
            );
            assert.isUndefined(saved.revision);
            const carried = yield* restarted.readSummary(tomorrow);
            assert.deepStrictEqual(carried.buckets, withFork.buckets);
            assert.deepStrictEqual(orderedDays(), originalDays);
            const late = claudeLine(3, 9, "claude-fable-5", "sess-live").replace(
              "2026-08-01T10:00:00Z",
              frozenIso,
            );
            yield* Effect.promise(() => NodeFSP.appendFile(livePath, late));
            const corrected = yield* restarted.readSummary({ ...tomorrow, awaitRefresh: true });
            assert.strictEqual(totalOutputTokens(corrected), 44);
            const correctedDays = orderedDays();
            assert.notStrictEqual(correctedDays[0]?.signature, originalDays[0]?.signature);
            assert.strictEqual(correctedDays[1]?.signature, originalDays[1]?.signature);
            db.exec(
              "UPDATE usage_daily SET payload='invalid'; UPDATE usage_daily_views SET payload='invalid', started_ms=started_ms+86400000",
            );
            const rebuilt = yield* restarted.readSummary({ ...tomorrow, awaitRefresh: true });
            assert.deepStrictEqual(rebuilt.buckets, corrected.buckets);
            const recovered = yield* restarted.readSummary({ ...tomorrow, provisional: true });
            assert.deepStrictEqual(recovered.buckets, corrected.buckets);
            assert.isUndefined(recovered.revision);
            assert.deepStrictEqual(orderedDays(), correctedDays);
            yield* restarted.awaitPersisted;
          } finally {
            db.close();
          }
          const cold = yield* UsageService.make;
          const exact = yield* cold.readSummary(wideWindow);
          assert.strictEqual(totalOutputTokens(exact), 44);
          const fresh = yield* service.readSummary({ ...wideWindow, awaitRefresh: true });
          assert.deepStrictEqual(fresh.buckets, exact.buckets);
          assert.strictEqual(fresh.revision, exact.revision);
          assert.strictEqual(
            withFork.sources[0]?.distinctSessions,
            exact.sources[0]?.distinctSessions,
          );
          assert.strictEqual(withFork.sources[0]?.scannedFiles, exact.sources[0]?.scannedFiles);
        });
        yield* runParity.pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-service-frozen-parity",
              home,
              settings: { ...settings, usageHistoryRetentionDays: "unlimited" },
              ratesDocument: {
                "claude-fable-5": { input_cost_per_token: 0, output_cost_per_token: 1 },
              },
            }),
          ),
        );
      }),
  );
});

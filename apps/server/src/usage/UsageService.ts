// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure usage summary builder.
import * as NodeCrypto from "node:crypto";
import * as NodeBuffer from "node:buffer";
import {
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import {
  type UsageProviderKind,
  type UsageSource,
  type UsagePricing,
  type UsageSummaryInput,
  USAGE_CONTRACT_VERSION,
  type UsageSummary,
  UsageReadError,
} from "@t3tools/contracts/usage";
import { readOnly } from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";

import {
  sweepStaleAtomicWriteDirectories,
  writeFileStringAtomically,
} from "@t3tools/shared/atomicWrite";
import { formatMalformedUsageWarning } from "@t3tools/shared/usageFormat";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BUILT_IN_USAGE_DRIVERS, type BuiltInUsageReadersEnv } from "../provider/builtInDrivers.ts";
import type { ProviderDriver } from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { grokUsageFormat } from "./grokTranscriptUsage.ts";
import { fillAccountGaps } from "./recordedTurnUsage.ts";
import {
  pathOrSymlinkExists,
  resolveExtraUsageDirs,
  type ProviderUsageInstance,
  type ProviderUsageScan,
  type TranscriptUsageFormat,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import { canonicalUsageModelAlias } from "@t3tools/playbook/modelIdentity";
import {
  canonicalModelFilter,
  resolveModelAliases,
  usageTimestampFilter,
  UsageAggregator,
} from "./usageAggregation.ts";
import {
  createOverrideRateTable,
  isUnlistedModel,
  parseRateTable,
  type RateTable,
} from "./usagePricing.ts";
import {
  DESKTOP_HOST_SCOPE_ENV,
  isSameInode,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readPhysicalSourceId,
  readTranscriptRecords,
  type TranscriptParseResult,
} from "./usageTranscriptReader.ts";
import {
  decodeScanCache,
  dedupeWithinFile,
  shareClaudeRecords,
  ownRecords,
  LEGACY_SCAN_CACHE_FILE_NAMES,
  LEGACY_SCAN_CACHE_FILE_NAMES_WITH_CHANGES,
  makeScanCacheReader,
  SCAN_CACHE_FILE_NAME,
  scanCacheBase,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import {
  buildLiveDuplicateIndex,
  scanArchiveTranscriptDir,
  type LiveDuplicateIndex,
} from "./usageArchiveScan.ts";
import { ArchiveSidecarSession } from "./usageArchiveSidecar.ts";
import {
  ARCHIVE_PROBE_TIMEOUT_MS,
  isArchivePathCachedOffline,
  markArchiveOffline,
  runArchiveFsOp,
} from "./usageArchiveFsGuard.ts";
import { boundedRealPath, probeArchiveRoot } from "./usageArchiveWalk.ts";
import type { ArchiveDirState, ArchiveRootState, UsageSqliteIndex } from "./usageSqliteIndex.ts";
import { acquireUsageSqliteIndex, type SharedUsageSqliteHandle } from "./usageSqlitePool.ts";
import { DailyUsage, usageViewKey } from "./usageDaily.ts";
import { readClaudeHistory } from "./claudeHistoricalUsage.ts";
import { RecentUsage, rollingBounds } from "./usageRecent.ts";
import { glmRateModel, makeGlmUsageCache, readGlmUsage } from "./glmUsageReader.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_RATES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const RATES_TTL_MS = 24 * 60 * 60 * 1000;

const RATES_REFRESH_FLOOR_MS = 60 * 1000;

// mtime slack includes writes just before local midnight on the window's first day.
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const MAX_HOURLY_WINDOW_MS = 24 * 60 * 60 * 1000;

const STALE_TEMP_DIRECTORY_MS = 60 * 60 * 1000;

// Other file operations of the server queue behind these reads for libuv's four threads.
const TRANSCRIPT_READ_CONCURRENCY = 2;

const transcriptReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "transcripts" ? [{ driver, reader: driver.usage }] : [],
);

const scanReaders = BUILT_IN_USAGE_DRIVERS.flatMap((driver) =>
  driver.usage?.kind === "scan" ? [{ driver, reader: driver.usage }] : [],
);

const readersByDriver = new Map<string, (typeof transcriptReaders)[number]["reader"]>(
  transcriptReaders.map(({ driver, reader }) => [driver.driverKind, reader]),
);

const providerRateModels = new Map<UsageProviderKind, (model: string) => string>([
  ...BUILT_IN_USAGE_DRIVERS.flatMap(({ usage }) =>
    usage?.rateModel === undefined ? [] : [[usage.provider, usage.rateModel] as const],
  ),
  ["glm", glmRateModel],
]);

const transcriptFormats = new Map(
  transcriptReaders.map(({ reader }) => [reader.provider, reader.format] as const),
);
transcriptFormats.set("grok", grokUsageFormat);

interface TranscriptSource {
  readonly provider: UsageProviderKind;
  readonly format: TranscriptUsageFormat<unknown>;
  readonly dir: string;
  readonly volumeId: string;
  readonly transcriptDirs: readonly string[];
  readonly physicalSourceId?: string;
  readonly fileName?: string;
  readonly archive?: true;
}

const RatesCacheFile = Schema.Struct({
  fetchedAtMs: Schema.Number,
  document: Schema.Unknown,
});
const decodeRatesCache = Schema.decodeUnknownEffect(Schema.fromJsonString(RatesCacheFile));
const encodeRatesCache = Schema.encodeEffect(Schema.fromJsonString(RatesCacheFile));

const SCAN_CACHE_CHUNK_BYTES = 4 * 1024 * 1024;
const ScanCacheJson = Schema.fromJsonString(Schema.Unknown);
const decodeScanCacheFile = Schema.decodeUnknownEffect(ScanCacheJson);

function decodeSnapshot(document: unknown, pool: Map<string, UsageRecord>) {
  const files = decodeScanCache(document, transcriptFormats, pool);
  const saved = document as {
    readonly baseId?: unknown;
    readonly files?: unknown;
    readonly order?: unknown;
  } | null;
  const paths =
    typeof saved?.files === "object" && saved.files !== null ? Object.keys(saved.files) : undefined;
  return {
    files,
    paths: paths ?? [],
    order: saved?.order,
    id: typeof saved?.baseId === "string" ? saved.baseId : undefined,
    complete: paths?.length === files.size,
  };
}

const encodeUsageRecordKey = Schema.encodeSync(ScanCacheJson);
const CachedSource = Schema.Struct({
  dir: Schema.String,
  volumeId: Schema.String,
  // Keep canonical roots when a symlink disappears, so its cached files still belong here.
  transcriptDirs: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

function isLaterRead(a: CachedFile, b: CachedFile): boolean {
  return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.size > b.size);
}

const sharedSessionProviders: ReadonlySet<UsageProviderKind> = new Set<UsageProviderKind>([
  "grok",
  ...transcriptReaders.flatMap(({ reader }) =>
    reader.format.sharedSessionsAcrossFiles ? [reader.provider] : [],
  ),
]);

// Only shared sessions need cross-file dedupe; per-file occurrence counts make other keys unique.
function sharedSessions(
  files: readonly { readonly records: readonly UsageRecord[] }[],
): ReadonlySet<string> {
  const firstFile = new Map<string, number>();
  const shared = new Set<string>();
  for (const [index, file] of files.entries()) {
    let previous = "";
    for (const { provider, sessionId } of file.records) {
      if (!sharedSessionProviders.has(provider) || sessionId === previous || sessionId.length === 0)
        continue;
      previous = sessionId;
      const first = firstFile.get(sessionId);
      if (first === undefined) firstFile.set(sessionId, index);
      else if (first !== index) shared.add(sessionId);
    }
  }
  return shared;
}
const decodeCachedSources = Schema.decodeUnknownOption(
  Schema.Struct({
    sources: Schema.Record(Schema.String, CachedSource),
    coveredSince: Schema.optional(Schema.Record(Schema.String, Schema.Number)),
  }),
);

export class UsageService extends Context.Service<
  UsageService,
  {
    readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
    readonly refreshRates: Effect.Effect<UsagePricing>;
    readonly readRates: Effect.Effect<RateTable | null>;
  }
>()("t3/usage/UsageService") {}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const httpClient = yield* HttpClient.HttpClient;
  const hostEnvironment = yield* HostProcess.Environment;
  const hostHomeDir = yield* HostProcess.HomeDirectory;
  const hostPlatform = yield* HostProcess.Platform;
  const glmCache = makeGlmUsageCache();

  // Without them usage still adds up, only not how much of it T3 Code ran. An imported session ran
  // elsewhere until T3 Code resumes it, and then a run attempt names it.
  const readT3Sessions = sql<{ readonly sessionId: string; readonly driver: string | null }>`
    SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS "sessionId", driver
    FROM orchestration_v2_projection_provider_threads
    WHERE json_extract(payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
      AND COALESCE(thread_id, '') NOT LIKE 'import:%'
      AND COALESCE(thread_id, '') NOT LIKE 'thread:import:%'
    UNION
    SELECT json_extract(payload_json, '$.nativeConversationHeadRef.nativeId'), driver
    FROM orchestration_v2_projection_provider_threads
    WHERE json_extract(payload_json, '$.nativeConversationHeadRef.nativeId') IS NOT NULL
      AND COALESCE(thread_id, '') NOT LIKE 'import:%'
      AND COALESCE(thread_id, '') NOT LIKE 'thread:import:%'
    UNION
    -- A thread that moved on to a new session only names the last one. Its attempts keep the rest.
    SELECT json_extract(attempt.payload_json, '$.nativeThreadId'), provider_thread.driver
    FROM orchestration_v2_projection_run_attempts AS attempt
    LEFT JOIN orchestration_v2_projection_provider_threads AS provider_thread
      ON provider_thread.provider_thread_id = attempt.provider_thread_id
    WHERE json_extract(attempt.payload_json, '$.nativeThreadId') IS NOT NULL
  `.pipe(
    readOnly,
    Effect.map((rows) => {
      const t3Sessions = new Set<string>();
      const t3ProviderSessions = new Map<UsageProviderKind, Set<string>>();
      for (const { sessionId, driver } of rows) {
        t3Sessions.add(sessionId);
        const reader = driver === null ? undefined : readersByDriver.get(driver);
        const recordedId = reader?.sessionIdOf?.(sessionId);
        if (reader === undefined || recordedId === undefined) continue;
        const ids = t3ProviderSessions.get(reader.provider);
        if (ids === undefined) t3ProviderSessions.set(reader.provider, new Set([recordedId]));
        else ids.add(recordedId);
      }
      return { t3Sessions, t3ProviderSessions };
    }),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not read which sessions T3 Code ran", cause).pipe(Effect.as({})),
    ),
    Effect.withSpan("UsageService.readT3Sessions"),
  );
  const hostScope = hostEnvironment[DESKTOP_HOST_SCOPE_ENV]?.trim();
  // A mount or a directory's on-disk name does not change under a running server.
  // A miss is not cached: the directory may not exist yet.
  const physicalSourceIds = new Map<string, Promise<string | undefined>>();
  const physicalSourceId = (dir: string) =>
    Effect.promise(() => {
      const cached = physicalSourceIds.get(dir);
      if (cached !== undefined) return cached;
      const id = readPhysicalSourceId(dir, hostScope, hostPlatform);
      physicalSourceIds.set(dir, id);
      void id.then((resolved) => {
        if (resolved === undefined && physicalSourceIds.get(dir) === id) {
          physicalSourceIds.delete(dir);
        }
      });
      return id;
    });
  const hostname = yield* HostProcess.Hostname;
  const readerContext = yield* Effect.context<BuiltInUsageReadersEnv>();

  const fileCache: ScanCache = new Map();
  const fileOrderIdx = new Map<string, number>();
  let fileCacheOrderDirty = false;
  let nextOrderIdx = 1;
  const dirtyUpserts = new Map<string, CachedFile>();
  const dirtyDeletes = new Set<string>();
  const dirtyOrderUpdates = new Map<string, number>();
  const pendingArchiveDirs = new Map<string, ArchiveDirState>();
  const pendingArchiveRoots = new Map<string, ArchiveRootState>();
  let loadedSinceMs = Infinity;
  let sqliteHandle: SharedUsageSqliteHandle | null = null;
  let sqliteOpenRetryAfterMs = 0;
  const SQLITE_OPEN_RETRY_COOLDOWN_MS = 60_000;
  const claudeRecords = new Map<string, UsageRecord>();
  const dedupeKeyCounts = new Map<string, number>();
  // Each window, time zone and filter has its own scan, and every one of them would reopen the
  // transcripts that agents are still writing. Scans take turns reading a directory instead.
  const scanLock = yield* Semaphore.make(1);
  const trackCachedDedupeKeys = (entry: CachedFile) => {
    if (entry.provider !== "claude") return;
    const seen = new Set<string>();
    for (const record of entry.records) {
      if (record.dedupeKey === null || seen.has(record.dedupeKey)) continue;
      seen.add(record.dedupeKey);
      dedupeKeyCounts.set(record.dedupeKey, (dedupeKeyCounts.get(record.dedupeKey) ?? 0) + 1);
      claudeRecords.set(record.dedupeKey, record);
    }
  };
  const untrackCachedDedupeKeys = (entry: CachedFile) => {
    if (entry.provider !== "claude") return;
    const seen = new Set<string>();
    for (const record of entry.records) {
      if (record.dedupeKey === null || seen.has(record.dedupeKey)) continue;
      seen.add(record.dedupeKey);
      const count = dedupeKeyCounts.get(record.dedupeKey);
      if (count === undefined) continue;
      if (count <= 1) {
        dedupeKeyCounts.delete(record.dedupeKey);
        claudeRecords.delete(record.dedupeKey);
      } else {
        dedupeKeyCounts.set(record.dedupeKey, count - 1);
      }
    }
  };
  const getSqliteIndex = (nowMs?: number): UsageSqliteIndex | null => {
    if (sqliteHandle !== null) return sqliteHandle.index;
    if (nowMs !== undefined && nowMs < sqliteOpenRetryAfterMs) return null;
    if (nowMs === undefined && sqliteOpenRetryAfterMs > 0) return null;
    try {
      const handle = acquireUsageSqliteIndex(config.stateDir);
      sqliteHandle = handle;
      sqliteOpenRetryAfterMs = 0;
      const maxIdx = handle.index.getMaxOrderIdx();
      if (maxIdx > 0 && fileOrderIdx.size > 0) {
        // Shift pre-open in-memory entries above existing SQLite order_idx values to avoid collisions.
        for (const [filePath, idx] of fileOrderIdx) {
          if (dirtyUpserts.has(filePath)) fileOrderIdx.set(filePath, idx + maxIdx);
        }
        nextOrderIdx += maxIdx;
      } else if (maxIdx >= nextOrderIdx) {
        nextOrderIdx = maxIdx + 1;
      }
      return handle.index;
    } catch {
      sqliteOpenRetryAfterMs = (nowMs ?? 0) + SQLITE_OPEN_RETRY_COOLDOWN_MS;
      return null;
    }
  };
  const flushFileCacheOrder = () => {
    if (!fileCacheOrderDirty) return;
    fileCacheOrderDirty = false;
    const sorted = [...fileCache.entries()].toSorted(
      ([a], [b]) => (fileOrderIdx.get(a) ?? 0) - (fileOrderIdx.get(b) ?? 0),
    );
    fileCache.clear();
    for (const [filePath, entry] of sorted) fileCache.set(filePath, entry);
  };
  const setCachedFile = (filePath: string, entry: CachedFile) => {
    const previous = fileCache.get(filePath);
    if (previous !== undefined) untrackCachedDedupeKeys(previous);
    trackCachedDedupeKeys(entry);
    fileCache.set(filePath, entry);
    if (!fileOrderIdx.has(filePath)) {
      fileOrderIdx.set(filePath, nextOrderIdx);
      nextOrderIdx += 1;
    }
    dirtyUpserts.set(filePath, entry);
    dirtyDeletes.delete(filePath);
    cacheDirty = true;
  };
  const deleteCachedFile = (filePath: string): boolean => {
    const previous = fileCache.get(filePath);
    if (previous !== undefined) untrackCachedDedupeKeys(previous);
    const existed = fileCache.delete(filePath);
    fileOrderIdx.delete(filePath);
    dirtyUpserts.delete(filePath);
    dirtyOrderUpdates.delete(filePath);
    // Always queue SQLite deletion so unloaded rows (e.g. superseded .jsonl originals) are removed too.
    dirtyDeletes.add(filePath);
    cacheDirty = true;
    return existed;
  };
  const previewPriority = yield* Semaphore.make(1);
  const yieldToIo = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
  const allowOtherRequests = yieldToIo.pipe(
    Effect.andThen(previewPriority.withPermit(Effect.void)),
  );
  const ensureFilesLoadedSince = Effect.fn("UsageService.loadIndex")(function* (
    minMtimeMs: number,
    nowMs: number,
  ) {
    if (loadedSinceMs <= minMtimeMs) return;
    const index = getSqliteIndex(nowMs);
    if (index === null) return;
    const loadPage = Option.liftThrowable(() => {
      const start = index.nextFileRangeStart(minMtimeMs, loadedSinceMs);
      const loaded = index.loadFilesRange(transcriptFormats, start, loadedSinceMs, () => {
        coveredSince.clear();
      });
      return { start, loaded };
    });
    while (loadedSinceMs > minMtimeMs) {
      const page = loadPage();
      if (Option.isNone(page)) break;
      const { start, loaded } = page.value;
      if (loaded.length > 0) {
        let needsResort = false;
        for (const { path: filePath, entry, orderIdx } of loaded) {
          if (orderIdx >= nextOrderIdx) nextOrderIdx = orderIdx + 1;
          if (dirtyDeletes.has(filePath)) continue;
          if (!fileCache.has(filePath)) {
            if (fileCache.size > 0) needsResort = true;
            trackCachedDedupeKeys(entry);
            fileCache.set(filePath, entry);
            fileOrderIdx.set(filePath, orderIdx);
          }
        }
        if (needsResort) {
          fileCacheOrderDirty = true;
        }
      }
      loadedSinceMs = start;
      if (start > minMtimeMs) yield* allowOtherRequests;
    }
    flushFileCacheOrder();
  });
  // Reads from concurrent windows can still hold the original record after it is corrected.
  const resolvedRecords = new WeakMap<UsageRecord, UsageRecord>();
  const correctedRecord = (record: UsageRecord) => resolvedRecords.get(record) ?? record;
  const correctedBatch = (records: readonly UsageRecord[]) =>
    records.some((record) => resolvedRecords.has(record)) ? records.map(correctedRecord) : records;
  const sourceCache = new Map<string, typeof CachedSource.Type>();
  // Earliest window start a complete scan read each transcript directory from.
  const coveredSince = new Map<string, number>();
  const coverageKey = (source: TranscriptSource) =>
    source.transcriptDirs.length === 1 && source.transcriptDirs[0] === source.dir
      ? `${source.provider}\0${source.dir}`
      : `${source.provider}\0${source.dir}\0${source.transcriptDirs.join("\0")}`;
  let cacheDirty = false;
  const cover = (source: TranscriptSource, windowStartMs: number) => {
    if ((coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs) return;
    coveredSince.set(coverageKey(source), windowStartMs);
    cacheDirty = true;
  };
  const isWithinDirectory = (filePath: string, dir: string) => {
    const relative = path.relative(dir, filePath);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, SCAN_CACHE_FILE_NAME);
  const changesPath = `${scanCachePath}.changes`;
  const writeCacheFile = (filePath: string, contents: string | Iterable<string>) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const hostIdPath = path.join(config.baseDir, "usage-host-id");
  const explicitHostId = hostEnvironment["T3CODE_HOST_ID"]?.trim();
  const hostId =
    explicitHostId ||
    (yield* fileSystem.readFileString(hostIdPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* fileSystem.makeDirectory(config.baseDir, { recursive: true });
              const tempDirectory = yield* fileSystem.makeTempDirectoryScoped({
                directory: config.baseDir,
                prefix: "usage-host-id.",
              });
              const tempFile = path.join(tempDirectory, "identity");
              yield* fileSystem.writeFileString(tempFile, `${hostname}\n`);
              // Publish complete contents without replacing another initializer's identity.
              yield* fileSystem.link(tempFile, hostIdPath).pipe(
                Effect.catchIf(
                  (error) => error.reason._tag === "AlreadyExists",
                  () => Effect.void,
                ),
              );
              return yield* fileSystem.readFileString(hostIdPath);
            }),
          ),
      ),
      Effect.map((value) => value.trim() || hostname),
      Effect.orElseSucceed(() => hostname),
    ));
  let rates: RateTable = new Map();
  let ratesDigest: string | undefined;
  let ratesFetchedAtMs: number | null = null;
  let ratesLastFailedAtMs: number | null = null;
  let ratesStatus: UsagePricing["status"] = "unavailable";
  const ratesLock = yield* Semaphore.make(1);

  const pricing = (): UsagePricing => ({
    status: ratesStatus,
    source: LITELLM_RATES_URL,
    fetchedAt:
      ratesFetchedAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
    knownModels: rates.size,
  });

  const fetchRates = (url: string, accept = "application/json") =>
    httpClient.get(url, { headers: { accept } }).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.map((document) => {
        const parsed = parseRateTable(document);
        return parsed.size > 0 ? { document, parsed } : null;
      }),
      Effect.timeout(10_000),
      Effect.catchCause(() => Effect.succeed(null)),
    );

  // Outside ratesLock, which a slow fetch holds: a provisional answer prices with these.
  const loadSavedRates = yield* Effect.cached(
    fileSystem.readFileString(ratesCachePath).pipe(
      Effect.flatMap((raw) => decodeRatesCache(raw)),
      Effect.map((saved) => {
        const parsed = parseRateTable(saved.document);
        if (parsed.size === 0) return;
        rates = parsed;
        ratesDigest = usageDigest(encodeRevisionPayload([...parsed]));
        ratesFetchedAtMs = saved.fetchedAtMs;
        ratesStatus = "cached";
      }),
      Effect.ignoreCause,
    ),
  );

  const loadRates = Effect.fn("UsageService.loadRates")(function* (force: boolean) {
    const now = yield* Clock.currentTimeMillis;
    const maxAgeMs = force ? RATES_REFRESH_FLOOR_MS : RATES_TTL_MS;
    yield* loadSavedRates;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < maxAgeMs) return;
    if (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) return;

    let fetched = yield* fetchRates(LITELLM_RATES_URL);
    if (fetched === null) {
      fetched = yield* fetchRates(LITELLM_RATES_API_URL, "application/vnd.github.raw+json");
    }
    if (fetched === null) {
      ratesLastFailedAtMs = yield* Clock.currentTimeMillis;
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    rates = fetched.parsed;
    ratesDigest = usageDigest(encodeRevisionPayload([...rates]));
    ratesFetchedAtMs = now;
    ratesLastFailedAtMs = null;
    ratesStatus = "fresh";

    yield* encodeRatesCache({ fetchedAtMs: now, document: fetched.document }).pipe(
      Effect.flatMap((contents) => writeCacheFile(ratesCachePath, contents)),
      Effect.ignoreCause,
    );
  });

  let backgroundRatesRefreshRunning = false;
  const ensureRates = Effect.fn("UsageService.ensureRates")(function* (force: boolean) {
    yield* loadSavedRates;
    const load = ratesLock.withPermit(loadRates(force));
    if (force || ratesFetchedAtMs === null) return yield* load;
    const now = yield* Clock.currentTimeMillis;
    if (
      now - ratesFetchedAtMs < RATES_TTL_MS ||
      (ratesLastFailedAtMs !== null && now - ratesLastFailedAtMs < RATES_REFRESH_FLOOR_MS) ||
      backgroundRatesRefreshRunning
    ) {
      return;
    }
    ratesStatus = "cached";
    backgroundRatesRefreshRunning = true;
    yield* load.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          backgroundRatesRefreshRunning = false;
        }),
      ),
      Effect.forkDetach,
      Effect.uninterruptible,
    );
  });

  // Rates are kept for RATES_TTL_MS, so a model released after the table was fetched would stay unpriced
  // that long. A scan that meets a model the table does not list refetches early: once per model against
  // a fresh table, with loadRates keeping RATES_REFRESH_FLOOR_MS between attempts.
  const checkedUnlistedModels = new Set<string>();
  const refreshForUnlistedModels = Effect.fn("UsageService.refreshForUnlistedModels")(function* (
    models: ReadonlySet<string>,
  ) {
    const unlisted = [...models].filter(
      (model) => !checkedUnlistedModels.has(model) && isUnlistedModel(rates, model),
    );
    if (unlisted.length === 0) return;
    yield* ensureRates(true);
    const now = yield* Clock.currentTimeMillis;
    // A failed fetch leaves the models unchecked, so a later scan tries again.
    if (ratesFetchedAtMs === null || now - ratesFetchedAtMs >= RATES_REFRESH_FLOOR_MS) return;
    for (const model of unlisted) checkedUnlistedModels.add(model);
  });

  const refreshRates = ensureRates(true).pipe(
    Effect.map(pricing),
    Effect.withSpan("UsageService.refreshRates"),
  );

  const readRates = ensureRates(false).pipe(
    Effect.map(() => (rates.size > 0 ? rates : null)),
    Effect.withSpan("UsageService.readRates"),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.catchCause(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Server settings could not be read.",
          cause: Cause.squash(cause),
        }),
    ),
  );

  const usageInstances = Effect.fn("UsageService.usageInstances")(function* <Config>(
    driver: ProviderDriver<Config, unknown, unknown>,
    settings: ServerSettingsValue,
  ) {
    const configuredInstances = Object.entries(settings.providerInstances).filter(
      ([, instance]) => instance.driver === driver.driverKind,
    );
    const entries: Array<
      readonly [ProviderInstanceId, Pick<ProviderInstanceConfig, "config" | "environment">, boolean]
    > = configuredInstances
      .filter(([, instance]) => instance.usageAccess !== "denied")
      .map(([id, instance]) => [ProviderInstanceId.make(id), instance, true] as const);
    // History in the driver's default home stays counted after every instance moves elsewhere; readers dedupe shared directories.
    const defaultId = ProviderInstanceId.make(driver.driverKind);
    if (
      entries.length === configuredInstances.length &&
      (driver.driverKind !== "cursor" || !Object.hasOwn(settings.providerInstances, defaultId))
    ) {
      entries.push([defaultId, {}, false]);
    }
    const decodeConfig = Schema.decodeUnknownOption(driver.configSchema);
    return yield* Effect.forEach(
      entries,
      Effect.fnUntraced(function* ([instanceId, instance, configured]) {
        const instanceConfig: ProviderUsageInstance<Config> = {
          instanceId,
          config: Option.getOrUndefined(decodeConfig(instance.config ?? {})),
          environment: yield* mergeProviderInstanceEnvironment(
            instance.environment,
            hostEnvironment,
          ),
          configured,
        };
        return instanceConfig;
      }),
    );
  });

  const grokDirectories = Effect.fn("UsageService.grokDirectories")(function* (
    settings: ServerSettingsValue,
  ) {
    const instances = Object.values(settings.providerInstances).filter(
      (instance) => instance.driver === "grok",
    );
    const environments = yield* Effect.forEach(
      instances.filter((instance) => instance.usageAccess !== "denied"),
      (instance) =>
        mergeProviderInstanceEnvironment(
          instance.environment?.filter(({ name }) => name.toUpperCase() === "GROK_HOME"),
          hostEnvironment,
        ),
    );
    if (environments.length === instances.length) environments.push(hostEnvironment);
    const directories: Array<{ dir: string; fileName: string; archive?: true }> = [];
    for (const environment of environments) {
      const home = expandHomePath(
        environment.GROK_HOME?.trim() || path.join(hostHomeDir, ".grok"),
        hostHomeDir,
      );
      directories.push({ dir: path.resolve(home, "sessions"), fileName: "updates.jsonl" });
      for (const dir of resolveExtraUsageDirs(
        environment,
        "T3CODE_USAGE_EXTRA_GROK_DIRS",
        hostHomeDir,
        path,
      )) {
        directories.push({ dir, fileName: "updates.jsonl", archive: true });
      }
    }
    const preserved = path.resolve(hostHomeDir, ".grok-preserved", "sessions");
    if (environments.length > 0 && (yield* pathOrSymlinkExists(fileSystem, preserved))) {
      directories.push({ dir: preserved, fileName: "updates.jsonl", archive: true });
    }
    return directories;
  });

  const resolveTranscriptDirs = Effect.fn("UsageService.resolveTranscriptDirs")(function* (
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const dirs: Array<TranscriptSource> = [];
    const pending: Array<ScannedDir> = [];
    const seen = new Set<string>();
    const seenRoots = new Set<string>();
    const sourceIndexByKey = new Map<string, number>();
    const resolvePathWithFallback = (targetPath: string, cachedPath: string | undefined) =>
      fileSystem.realPath(targetPath).pipe(
        Effect.catch(() => {
          if (cachedPath !== undefined) return Effect.succeed(cachedPath);
          const parent = path.dirname(targetPath);
          if (parent === targetPath) return Effect.succeed(targetPath);
          return fileSystem.realPath(parent).pipe(
            Effect.map((realParent) => path.join(realParent, path.basename(targetPath))),
            Effect.orElseSucceed(() => targetPath),
          );
        }),
      );
    const sources = yield* Effect.forEach(transcriptReaders, ({ driver, reader }) =>
      Effect.gen(function* () {
        const directories = yield* Effect.forEach(
          yield* usageInstances(driver, settings),
          (instance) => reader.directories(instance, { awaitRefresh }),
        );
        return {
          provider: reader.provider,
          format: reader.format,
          directories: directories.flat(),
        };
      }),
    );
    sources.push({
      provider: "grok",
      format: grokUsageFormat,
      directories: yield* grokDirectories(settings),
    });
    for (const { provider, format, directories } of sources) {
      for (const { dir: directory, transcriptDirs, fileName, refreshing, archive } of directories) {
        if (refreshing) {
          const key = `${provider}\0${directory}`;
          if (seen.has(key)) continue;
          seen.add(key);
          pending.push({ provider, dir: directory, volumeId: "", files: [], refreshing });
          continue;
        }
        const sourceKey = provider + "\0" + directory;
        const previous = sourceCache.get(sourceKey);
        const archiveCachedOffline =
          archive === true &&
          (isArchivePathCachedOffline(directory, nowMs) ||
            (previous?.dir !== undefined && isArchivePathCachedOffline(previous.dir, nowMs)));
        const dir = archive
          ? archiveCachedOffline
            ? (previous?.dir ?? directory)
            : ((yield* Effect.promise(() => boundedRealPath(directory, { nowMs }))) ??
              previous?.dir ??
              directory)
          : yield* resolvePathWithFallback(directory, previous?.dir);
        const requestedRoots =
          transcriptDirs !== undefined && transcriptDirs.length > 0 ? transcriptDirs : [directory];
        const resolvedRoots = Object.fromEntries(
          yield* Effect.forEach(
            requestedRoots,
            Effect.fnUntraced(function* (root) {
              const canonical =
                root === directory
                  ? dir
                  : archive
                    ? archiveCachedOffline
                      ? (previous?.transcriptDirs?.[root] ?? root)
                      : ((yield* Effect.promise(() => boundedRealPath(root, { nowMs }))) ??
                        previous?.transcriptDirs?.[root] ??
                        root)
                    : yield* resolvePathWithFallback(root, previous?.transcriptDirs?.[root]);
              return [root, canonical] as const;
            }),
          ),
        );
        const roots = [...new Set(Object.values(resolvedRoots))];
        const currentVolumeId = archive
          ? archiveCachedOffline || isArchivePathCachedOffline(dir, nowMs)
            ? previous?.dir === dir
              ? previous.volumeId
              : ""
            : previous?.dir === dir && previous.volumeId
              ? previous.volumeId
              : yield* Effect.promise(async () => {
                  const probe = await probeArchiveRoot(dir, { nowMs });
                  if (!probe.accessible) return "";
                  try {
                    return await runArchiveFsOp(
                      () => readDirectoryVolumeId(dir),
                      ARCHIVE_PROBE_TIMEOUT_MS,
                      "volume id",
                    );
                  } catch {
                    markArchiveOffline(dir, nowMs, "timeout", [directory]);
                    return "";
                  }
                })
          : yield* Effect.promise(() => readDirectoryVolumeId(dir));
        const needsHistoryCheck =
          previous?.dir === dir &&
          previous.volumeId !== "" &&
          currentVolumeId !== "" &&
          previous.volumeId !== currentVolumeId;
        const hasRetainedHistory =
          needsHistoryCheck &&
          fileCache
            .entries()
            .some(
              ([filePath, entry]) =>
                entry.provider === provider &&
                entry.mtimeMs >= retentionCutoffMs &&
                (entry.records.length + entry.tailRecords.length > 0 ||
                  entry.malformedRecords.length > 0) &&
                roots.some((root) => isWithinDirectory(filePath, root)),
            );
        const volumeId =
          previous?.dir === dir && (hasRetainedHistory || !currentVolumeId)
            ? previous.volumeId || currentVolumeId
            : currentVolumeId;
        const storedRoots = transcriptDirs === undefined ? undefined : resolvedRoots;
        const previousRoots = previous?.transcriptDirs;
        const rootsChanged =
          storedRoots === undefined
            ? previousRoots !== undefined
            : previousRoots === undefined ||
              Object.keys(previousRoots).length !== Object.keys(storedRoots).length ||
              Object.entries(storedRoots).some(
                ([root, canonical]) => previousRoots[root] !== canonical,
              );
        if (previous?.dir !== dir || previous.volumeId !== volumeId || rootsChanged) {
          sourceCache.set(sourceKey, {
            dir,
            volumeId,
            ...(storedRoots === undefined ? {} : { transcriptDirs: storedRoots }),
          });
          cacheDirty = true;
        }
        const key = `${provider}\0${dir}`;
        const uniqueRoots = roots.filter((root) => {
          const rootKey = `${provider}\0${root}`;
          if (seenRoots.has(rootKey)) return false;
          seenRoots.add(rootKey);
          return true;
        });
        // Homes can share an active directory yet keep separate archives; fold those into one source.
        const sharedIndex = sourceIndexByKey.get(key);
        if (sharedIndex !== undefined) {
          const shared = dirs[sharedIndex];
          if (shared !== undefined && uniqueRoots.length > 0) {
            dirs[sharedIndex] = {
              ...shared,
              transcriptDirs: [...shared.transcriptDirs, ...uniqueRoots],
            };
          }
          continue;
        }
        if (seen.has(key) || uniqueRoots.length === 0) continue;
        seen.add(key);
        const sourceId = archive
          ? archiveCachedOffline || isArchivePathCachedOffline(dir, nowMs)
            ? undefined
            : yield* Effect.promise(async () => {
                try {
                  return await runArchiveFsOp(
                    () => readPhysicalSourceId(dir, hostScope, hostPlatform),
                    ARCHIVE_PROBE_TIMEOUT_MS,
                    "physical source id",
                  );
                } catch {
                  markArchiveOffline(dir, nowMs, "timeout", [directory]);
                  return undefined;
                }
              })
          : yield* physicalSourceId(dir);
        sourceIndexByKey.set(key, dirs.length);
        dirs.push({
          provider,
          format,
          dir,
          volumeId,
          transcriptDirs: uniqueRoots,
          ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
          ...(fileName === undefined ? {} : { fileName }),
          ...(archive ? { archive } : {}),
        });
      }
    }
    return { dirs, pending };
  });

  // Share first loads so concurrent readers cannot scan against a still-empty cache.
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const index = getSqliteIndex(nowMs);
      let sqliteAlreadyPopulated = false;
      if (index !== null) {
        const meta = yield* Effect.try({
          try: () => index.loadMeta(),
          catch: () => ({ sources: {}, coveredSince: {} }),
        }).pipe(Effect.orElseSucceed(() => ({ sources: {}, coveredSince: {} })));
        for (const [key, source] of Object.entries(meta.sources)) sourceCache.set(key, source);
        for (const [key, since] of Object.entries(meta.coveredSince)) coveredSince.set(key, since);
        sqliteAlreadyPopulated = yield* Effect.try({
          try: () => index.getMaxOrderIdx() > 0,
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));
      }
      // If SQLite already holds migrated rows (e.g. crash before legacy JSON cleanup), do not overwrite with stale JSON.
      if (sqliteAlreadyPopulated) {
        yield* removeSupersededCacheFiles;
        return;
      }

      const readDocument = Effect.fn("UsageService.readScanCacheDocument")(
        function* (filePath: string) {
          const { size } = yield* fileSystem.stat(filePath);
          if (Number(size) <= NodeBuffer.constants.MAX_STRING_LENGTH) {
            return yield* decodeScanCacheFile(yield* fileSystem.readFileString(filePath));
          }
          const reader = makeScanCacheReader();
          yield* fileSystem
            .stream(filePath, { chunkSize: SCAN_CACHE_CHUNK_BYTES })
            .pipe(Stream.runForEach((chunk) => Effect.sync(() => reader.push(chunk))));
          return reader.end();
        },
        (effect, filePath) =>
          effect.pipe(
            Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not load the saved usage scan", cause).pipe(
                Effect.annotateLogs({ filePath }),
                Effect.as("unreadable" as const),
              ),
            ),
          ),
      );
      const saved = yield* readDocument(scanCachePath);
      let document = saved === "unreadable" ? null : saved;
      const current = document !== null;
      let loadedFileName: string = SCAN_CACHE_FILE_NAME;
      for (const fileName of LEGACY_SCAN_CACHE_FILE_NAMES) {
        if (document !== null) break;
        const legacy = yield* readDocument(path.join(config.stateDir, fileName));
        if (legacy !== null && legacy !== "unreadable") {
          document = legacy;
          loadedFileName = fileName;
        }
      }
      if (document === null) return;
      // A changes file is self-contained. Rejoin its Claude copies with the
      // snapshot so restarts never turn them back into separate full records.
      const pool = new Map<string, UsageRecord>();
      const snapshot = decodeSnapshot(document, pool);
      let decoded = snapshot.files;
      let complete = snapshot.complete;
      const hasMatchingChanges =
        current ||
        LEGACY_SCAN_CACHE_FILE_NAMES_WITH_CHANGES.some((name) => name === loadedFileName);
      if (hasMatchingChanges && snapshot.id !== undefined) {
        const loaded = scanCacheBase(snapshot.id, decoded, snapshot.paths);
        const changes = yield* readDocument(
          current ? changesPath : path.join(config.stateDir, `${loadedFileName}.changes`),
        );
        if (changes !== null && changes !== "unreadable") {
          const patch = decodeSnapshot(changes, pool);
          if (patch.id === snapshot.id) {
            for (const [filePath, entry] of patch.files) decoded.set(filePath, entry);
            const restored = loaded.restoreOrder(decoded, patch);
            complete = complete && patch.complete && restored !== undefined;
            decoded = restored ?? decoded;
            document = changes;
          }
        }
      }
      for (const [filePath, entry] of decoded) setCachedFile(filePath, entry);
      cacheDirty = true;
      const sources = decodeCachedSources(document);
      if (Option.isSome(sources)) {
        for (const [key, source] of Object.entries(sources.value.sources))
          sourceCache.set(key, source);
        // Coverage describes the saved files, so it needs every one, in this version's format.
        if (current && complete && fileCache.size > 0) {
          for (const [key, since] of Object.entries(sources.value.coveredSince ?? {}))
            coveredSince.set(key, since);
        } else {
          coveredSince.clear();
        }
      }
    }),
  );

  // Serialize writes so concurrently finished window scans cannot overwrite newer snapshots.
  const persistLock = yield* Semaphore.make(1);

  // SQLite supersedes legacy JSON caches. Temp folders an aborted write left behind are
  // removed once idle for an hour, so a write in progress from another server survives.
  let supersededFilesRemoved = false;
  const removeSupersededCacheFiles = Effect.gen(function* () {
    for (const fileName of [
      SCAN_CACHE_FILE_NAME,
      `${SCAN_CACHE_FILE_NAME}.changes`,
      "usage-scan-index-v2",
      "usage-scan-index-v1",
      ...LEGACY_SCAN_CACHE_FILE_NAMES,
      ...LEGACY_SCAN_CACHE_FILE_NAMES_WITH_CHANGES.map((name) => `${name}.changes`),
    ]) {
      yield* fileSystem.remove(path.join(config.stateDir, fileName)).pipe(Effect.ignore);
    }
    yield* sweepStaleAtomicWriteDirectories(config.stateDir).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const tempPrefixes = [SCAN_CACHE_FILE_NAME, ...LEGACY_SCAN_CACHE_FILE_NAMES].map(
      (fileName) => `${fileName}.`,
    );
    const staleBeforeMs = (yield* Clock.currentTimeMillis) - STALE_TEMP_DIRECTORY_MS;
    for (const name of yield* fileSystem.readDirectory(config.stateDir)) {
      if (!tempPrefixes.some((prefix) => name.startsWith(prefix))) continue;
      const tempPath = path.join(config.stateDir, name);
      yield* fileSystem.stat(tempPath).pipe(
        Effect.flatMap((info) => {
          const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
          return info.type === "Directory" && mtimeMs !== undefined && mtimeMs <= staleBeforeMs
            ? fileSystem.remove(tempPath, { recursive: true })
            : Effect.void;
        }),
        Effect.ignore,
      );
    }
  }).pipe(Effect.ignore);

  // Clear dirty before flushing to retain concurrent changes; restore it on failure for retry.
  const persistCaches = Effect.gen(function* () {
    if (!cacheDirty) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const index = getSqliteIndex(nowMs);
    if (index === null) return;
    cacheDirty = false;
    const upserts = new Map(dirtyUpserts);
    const deletes = new Set(dirtyDeletes);
    const orderIndices = new Map<string, number>();
    for (const filePath of upserts.keys()) {
      const idx = fileOrderIdx.get(filePath);
      if (idx !== undefined) orderIndices.set(filePath, idx);
    }
    const orderUpdates = new Map(dirtyOrderUpdates);
    const archiveDirs = [...pendingArchiveDirs.values()];
    const archiveRoots = [...pendingArchiveRoots.values()];
    dirtyUpserts.clear();
    dirtyDeletes.clear();
    dirtyOrderUpdates.clear();
    pendingArchiveDirs.clear();
    pendingArchiveRoots.clear();
    yield* Effect.try({
      try: () =>
        index.flushTranscriptChanges({
          upserts,
          deletes,
          ...(orderIndices.size > 0 ? { orderIndices } : {}),
          ...(orderUpdates.size > 0 ? { orderUpdates } : {}),
          ...(archiveDirs.length > 0 ? { archiveDirs } : {}),
          ...(archiveRoots.length > 0 ? { archiveRoots } : {}),
          sources: Object.fromEntries(sourceCache),
          coveredSince: Object.fromEntries(coveredSince),
        }),
      catch: (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Usage index write failed.",
          cause,
        }),
    }).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (supersededFilesRemoved) return Effect.void;
          supersededFilesRemoved = true;
          return removeSupersededCacheFiles;
        }),
      ),
      Effect.catchCause(() =>
        Effect.sync(() => {
          cacheDirty = true;
          for (const [filePath, entry] of upserts) {
            if (!dirtyUpserts.has(filePath)) dirtyUpserts.set(filePath, entry);
          }
          for (const filePath of deletes) {
            if (!dirtyUpserts.has(filePath)) dirtyDeletes.add(filePath);
          }
          for (const [filePath, orderIdx] of orderUpdates) {
            if (!dirtyOrderUpdates.has(filePath)) dirtyOrderUpdates.set(filePath, orderIdx);
          }
          for (const entry of archiveDirs) {
            const key = `${entry.provider}\0${entry.dirPath}`;
            if (!pendingArchiveDirs.has(key)) pendingArchiveDirs.set(key, entry);
          }
          for (const entry of archiveRoots) {
            const key = `${entry.provider}\0${entry.rootDir}`;
            if (!pendingArchiveRoots.has(key)) pendingArchiveRoots.set(key, entry);
          }
        }),
      ),
    );
  }).pipe(persistLock.withPermit, Effect.withSpan("UsageService.persistCaches"));

  const pendingPersists = new Set<Fiber.Fiber<void>>();
  const schedulePersist = Effect.forkDetach(persistCaches).pipe(
    Effect.map((fiber) => {
      pendingPersists.add(fiber);
      fiber.addObserver(() => pendingPersists.delete(fiber));
    }),
  );
  const awaitPersisted = Effect.suspend(() => Fiber.awaitAll([...pendingPersists])).pipe(
    Effect.andThen(
      Effect.forEach(
        scanReaders,
        ({ reader }) =>
          reader.awaitPersisted === undefined
            ? Effect.void
            : reader.awaitPersisted(config.stateDir).pipe(Effect.provideContext(readerContext)),
        { concurrency: "unbounded", discard: true },
      ),
    ),
    Effect.asVoid,
  );
  yield* Effect.addFinalizer(() =>
    awaitPersisted.pipe(
      Effect.ensuring(
        Effect.sync(() => {
          sqliteHandle?.release();
          sqliteHandle = null;
        }),
      ),
    ),
  );

  /**
   * Reads run concurrently, and the caller stores updates in walk order rather
   * than completion order: saved records of deleted transcripts aggregate in
   * cache order, where the first copy of a duplicate decides its bucket. Untraced: a scan
   * reads thousands of files, so scanTranscriptDir records the counts instead.
   */
  const readFileRecords = Effect.fnUntraced(function* (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format: TranscriptUsageFormat<unknown>,
    options?: {
      readonly inode?: number;
      readonly readTimeoutMs?: number;
      readonly onTimeout?: () => void;
      readonly useArchiveSlot?: boolean;
      readonly scan?: {
        readonly reads: Set<Promise<unknown>>;
        readonly signal: AbortSignal;
        readonly claude: Map<string, UsageRecord>;
      };
    },
  ): Effect.fn.Return<{
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: readonly number[];
    readonly cached?: CachedFile;
    readonly failed?: true;
    readonly update?: { readonly entry: CachedFile; readonly replaces: CachedFile | undefined };
  }> {
    let cached = fileCache.get(filePath);
    if (cached === undefined && !dirtyDeletes.has(filePath) && loadedSinceMs > -Infinity) {
      const nowMs = yield* Clock.currentTimeMillis;
      const fromIndex = yield* Effect.try({
        try: () =>
          getSqliteIndex(nowMs)?.getFile(filePath, transcriptFormats, () => {
            coveredSince.clear();
          }),
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
      if (fromIndex !== undefined) {
        if (fileCache.size > 0 && fromIndex.orderIdx < nextOrderIdx - 1) {
          fileCacheOrderDirty = true;
        }
        trackCachedDedupeKeys(fromIndex.entry);
        fileCache.set(filePath, fromIndex.entry);
        fileOrderIdx.set(filePath, fromIndex.orderIdx);
        if (fromIndex.orderIdx >= nextOrderIdx) nextOrderIdx = fromIndex.orderIdx + 1;
        cached = fromIndex.entry;
      }
    }
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    if (
      cached &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider &&
      (options?.inode === undefined ||
        cached.position.fileId === undefined ||
        isSameInode(cached.position.fileId, options.inode))
    ) {
      return {
        records:
          cached.tailRecords.length === 0
            ? cached.records
            : [...cached.records, ...cached.tailRecords],
        malformedRecords: cached.malformedRecords,
        cached,
      };
    }

    // Only a strictly grown file may resume. Same size with a new mtime, or
    // a shrunken file, means rewritten content; re-parse it whole.
    const resumeFrom =
      cached !== undefined && cached.provider === provider && size > cached.size
        ? cached.position
        : undefined;

    // Fold content blocks and share copies here, so the records of a finished read stay small
    // while the rest of the directory is read.
    const scan = options?.scan;
    const claudePool = scan?.claude ?? new Map<string, UsageRecord>();
    const read = async () => {
      const reading = readTranscriptRecords(filePath, format, resumeFrom, {
        ...(options?.readTimeoutMs === undefined ? {} : { readTimeoutMs: options.readTimeoutMs }),
        ...(options?.onTimeout === undefined ? {} : { onTimeout: options.onTimeout }),
        ...(options?.useArchiveSlot === undefined
          ? {}
          : { useArchiveSlot: options.useArchiveSlot }),
        ...(scan === undefined ? {} : { signal: scan.signal }),
      });
      scan?.reads.add(reading);
      const result = await reading;
      scan?.reads.delete(reading);
      if (result === null || provider !== "claude") return result;
      const records = dedupeWithinFile(
        result.resumed && cached ? [...ownRecords(cached), ...result.records] : result.records,
      );
      return {
        ...result,
        ...shareClaudeRecords(records, result.tailRecords, {
          get: (key) => claudePool.get(key) ?? claudeRecords.get(key),
          set: (key, record) => claudePool.set(key, record),
        }),
      };
    };
    const parsed: (TranscriptParseResult & { readonly sessionId?: string }) | null =
      yield* Effect.promise(read);
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (parsed === null)
      return {
        records:
          cached?.provider === provider ? [...ownRecords(cached), ...cached.tailRecords] : [],
        malformedRecords: cached?.provider === provider ? cached.malformedRecords : [],
        failed: true,
      };

    const identity = (record: UsageRecord) =>
      encodeUsageRecordKey([
        record.provider,
        record.sessionId,
        record.timestampMs,
        record.model,
        record.rateModel,
        record.totals,
        record.reportedCostUsd,
        record.dedupeKey,
      ]);
    if (!parsed.resumed && cached !== undefined && cached.provider === provider) {
      // A whole-file re-parse re-emits saved requests unresolved. Keep their saved tier
      // corrections, since the history that resolved them may no longer be available.
      // Equal requests keep their own corrections by matching occurrences in order.
      const saved = new Map<string, UsageRecord[]>();
      for (const previous of [...cached.records, ...cached.tailRecords]) {
        const corrected = correctedRecord(previous);
        const key = identity(corrected);
        const occurrences = saved.get(key);
        if (occurrences === undefined) saved.set(key, [corrected]);
        else occurrences.push(corrected);
      }
      for (const record of [...parsed.records, ...parsed.tailRecords]) {
        const corrected = saved.get(identity(record))?.shift();
        if (
          record.unresolvedServiceTierTurnId !== undefined &&
          corrected !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    if (parsed.resumed && cached !== undefined && cached.tailRecords.length > 0) {
      // Completing a tentative line reparses it. Reuse its saved correction only when the
      // same usage is emitted again, without putting inferred tiers in the parser state.
      const reparsed = [...parsed.records, ...parsed.tailRecords];
      for (const [index, previous] of cached.tailRecords.entries()) {
        const record = reparsed[index];
        const corrected = correctedRecord(previous);
        if (
          record?.unresolvedServiceTierTurnId !== undefined &&
          corrected.unresolvedServiceTierTurnId === undefined &&
          identity(record) === identity(corrected)
        ) {
          resolvedRecords.set(record, corrected);
        }
      }
    }
    const { tailRecords, sessionId } = parsed;
    const base = parsed.resumed && cached !== undefined ? cached.records : [];
    const records =
      provider === "claude" ? parsed.records : dedupeWithinFile([...base, ...parsed.records]);

    return {
      records: tailRecords.length === 0 ? records : [...records, ...tailRecords],
      malformedRecords: parsed.malformedRecords,
      update: {
        entry: {
          size,
          mtimeMs,
          provider,
          ...(sessionId === undefined ? {} : { sessionId }),
          records,
          tailRecords,
          malformedRecords: parsed.malformedRecords,
          position: parsed.position,
        },
        replaces: cached,
      },
    };
  });

  interface ScannedDir {
    readonly provider: UsageProviderKind;
    readonly dir: string;
    readonly volumeId: string;
    readonly transcriptDirs?: readonly string[];
    readonly physicalSourceId?: string;
    readonly hostId?: string;
    readonly status?: UsageSource["status"];
    readonly message?: string;
    readonly files:
      | readonly {
          readonly path: string;
          readonly records: readonly UsageRecord[];
          readonly malformedRecords: readonly number[];
          readonly cached?: CachedFile;
        }[]
      | null;
    /** Every transcript path the walk listed, in walk order, whatever its mtime. */
    readonly walked?: readonly string[];
    readonly refreshing?: true;
    readonly accountHistory?: ProviderUsageScan["accountHistory"];
    readonly accountEvents?: UsageSource["accountEvents"];
    readonly accountFill?: UsageSource["accountFill"];
    readonly distinctSessions?: number;
  }

  const scanTranscriptDir = Effect.fn("UsageService.scanTranscriptDir")(function* (
    source: TranscriptSource,
    windowStartMs: number,
    retentionCutoffMs: number,
    fromMemory: boolean,
    _awaitRefresh: boolean,
    liveDuplicateIndex?: LiveDuplicateIndex,
    liveRootsKey?: string,
    sidecarSession?: ArchiveSidecarSession,
  ) {
    const { provider, format, dir, volumeId, transcriptDirs, physicalSourceId, fileName, archive } =
      source;
    const identity = {
      provider,
      dir,
      volumeId,
      transcriptDirs,
      ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
    };
    // Cold archive roots skip re-walking while fresh and fall back cleanly to SQLite when offline.
    if (archive) {
      const ownedSession = sidecarSession === undefined ? new ArchiveSidecarSession() : undefined;
      return yield* scanArchiveTranscriptDir({
        provider,
        format,
        dir,
        volumeId,
        physicalSourceId,
        fileName,
        windowStartMs,
        retentionCutoffMs,
        fromMemory,
        liveDuplicateIndex,
        liveRootsKey: liveRootsKey ?? "",
        sidecarSession: sidecarSession ?? ownedSession!,
        fileCache,
        pendingArchiveDirs,
        pendingArchiveRoots,
        getSqliteIndex,
        isWithinDirectory,
        isLaterRead,
        correctedBatch,
        setCachedFile,
        deleteCachedFile,
        markDirty: () => {
          cacheDirty = true;
        },
        cover: (sinceMs) => cover(source, sinceMs),
        readFileRecords,
      }).pipe(
        Effect.ensuring(
          ownedSession === undefined ? Effect.void : Effect.promise(() => ownedSession.dispose()),
        ),
      );
    }

    const rootPresence = yield* Effect.forEach(
      transcriptDirs,
      Effect.fnUntraced(function* (root) {
        // Treat existence-check errors (e.g. permission failures) as present so the walk reports unread paths.
        const exists = yield* fileSystem.exists(root).pipe(Effect.orElseSucceed(() => true));
        return { root, exists };
      }),
    );
    const presentRoots = rootPresence.filter((entry) => entry.exists);
    if (presentRoots.length === 0) {
      if (!fromMemory) cover(source, windowStartMs);
      return { ...identity, files: null } satisfies ScannedDir;
    }
    // scanSummary aggregates the saved files, as it does for a deleted directory.
    if (fromMemory) return { ...identity, files: [] } satisfies ScannedDir;
    yield* scanLock.takeScoped(1);
    // Interrupting a fiber leaves its promise running, so an interrupted scan aborts its reads and
    // waits for their files to close before the next scan's turn.
    const reads = new Set<Promise<unknown>>();
    yield* Effect.addFinalizer(() =>
      Effect.forEach(reads, (read) => Effect.promise(() => read), { discard: true }),
    );
    const signal = yield* Effect.abortSignal;
    const { files, walked, failedPaths } = yield* Effect.promise(() =>
      listTranscriptFiles(
        presentRoots.map(({ root }) => root),
        windowStartMs,
        { signal, ...(fileName === undefined ? {} : { fileName }) },
      ),
    );
    const scan = { reads, signal, claude: new Map<string, UsageRecord>() };
    const read = yield* Effect.forEach(
      files,
      (file) =>
        readFileRecords(file.path, file.size, file.mtimeMs, provider, format, {
          inode: file.inode,
          scan,
        }).pipe(Effect.map((result) => ({ path: file.path, ...result }))),
      { concurrency: TRANSCRIPT_READ_CONCURRENCY },
    );
    const parsedFiles = read.map(({ path, records, malformedRecords, cached, update }) => {
      if (update === undefined) {
        return cached === undefined
          ? { path, records, malformedRecords }
          : { path, records, malformedRecords, cached };
      }
      // A scan of another window may have cached its own read of this file
      // meanwhile. Then keep whichever read saw the later file, so a slower
      // scan never replaces newer usage with older.
      const current = fileCache.get(path);
      if (
        current === update.replaces ||
        current === undefined ||
        isLaterRead(update.entry, current)
      ) {
        const stored: CachedFile = {
          ...update.entry,
          records: correctedBatch(update.entry.records),
          tailRecords: correctedBatch(update.entry.tailRecords),
        };
        setCachedFile(path, stored);
        return { path, records, malformedRecords, cached: stored };
      }
      return {
        path,
        records:
          update.entry.sessionId === undefined
            ? records
            : [...ownRecords(update.entry), ...update.entry.tailRecords],
        malformedRecords,
      };
    });
    const livePaths = new Set(files.map((file) => file.path));
    for (const file of read) {
      if (file.failed || !file.path.endsWith(".jsonl.zst")) continue;
      const originalPath = file.path.slice(0, -4);
      // A successfully read archive replaces the original's saved records and diagnostics.
      if (!livePaths.has(originalPath)) deleteCachedFile(originalPath);
    }
    if (sharedSessionProviders.has(provider)) {
      // Archiving moves a rollout to another folder under the same name. Its saved legacy records
      // have no key and other timestamps than the keyed ones read now, so they cannot deduplicate.
      const walkedPaths = new Set(walked);
      const rolloutName = (filePath: string) => path.basename(filePath, ".zst");
      let liveRecords: Map<string, readonly UsageRecord[]> | undefined;
      for (const [filePath, entry] of fileCache) {
        if (entry.provider !== provider || walkedPaths.has(filePath)) continue;
        const allHaveDedupeKey =
          entry.records.every((record) => record.dedupeKey !== null) &&
          entry.tailRecords.every((record) => record.dedupeKey !== null);
        if (allHaveDedupeKey) continue;
        liveRecords ??= new Map(
          read.flatMap((file) =>
            file.failed ? [] : [[rolloutName(file.path), file.records] as const],
          ),
        );
        const moved = liveRecords.get(rolloutName(filePath));
        const saved = entry.records[0] ?? entry.tailRecords[0];
        if (
          moved !== undefined &&
          moved[0]?.sessionId === saved?.sessionId &&
          // A cut-off copy must not discard usage only the cache still has.
          moved.length >= entry.records.length + entry.tailRecords.length &&
          transcriptDirs.some((root) => isWithinDirectory(filePath, root))
        ) {
          deleteCachedFile(filePath);
        }
      }
    }
    const unread = failedPaths + read.filter((file) => file.failed).length;
    // The first root holds active transcripts; without it, other roots alone are not complete.
    const primaryMissing = rootPresence[0]?.exists === false;
    if (unread === 0 && !primaryMissing) cover(source, windowStartMs);
    yield* Effect.annotateCurrentSpan({
      "usage.files": files.length,
      "usage.files_parsed": read.filter((file) => file.update !== undefined).length,
    });
    return {
      ...identity,
      files: parsedFiles,
      walked,
      ...(unread > 0
        ? {
            status: "partial",
            message: `${unread} transcript path(s) could not be read; usage may be incomplete.`,
          }
        : primaryMissing
          ? {
              status: "partial",
              message: "Active transcript directory is missing; usage may be incomplete.",
            }
          : {}),
    } satisfies ScannedDir;
  }, Effect.scoped);

  const collectDirs = Effect.fn("UsageService.collectDirs")(function* (
    { dirs, pending }: Effect.Success<ReturnType<typeof resolveTranscriptDirs>>,
    windowStartMs: number,
    settings: ServerSettingsValue,
    retentionCutoffMs: number,
    awaitRefresh: boolean,
    fromMemory: boolean,
    maxStaleMs: number | undefined,
  ) {
    const mapScannedSources = (
      provider: UsageProviderKind,
      sources: ReadonlyArray<{
        readonly dir: string;
        readonly volumeId?: string;
        readonly hostId?: string;
        readonly status?: UsageSource["status"];
        readonly message?: string;
        readonly files:
          | readonly { readonly path: string; readonly records: readonly UsageRecord[] }[]
          | null;
        readonly refreshing?: true;
      }>,
    ) =>
      Effect.forEach(sources, ({ volumeId, refreshing, ...source }) =>
        Effect.map(
          // A reader's own volumeId names a remote account, not a local directory.
          volumeId === undefined
            ? Effect.all([
                Effect.promise(() => readDirectoryVolumeId(source.dir)),
                physicalSourceId(source.dir),
              ])
            : Effect.succeed<[string, string | undefined]>([volumeId, undefined]),
          ([resolved, sourceId]): ScannedDir => ({
            ...source,
            files: source.files?.map((file) => ({ ...file, malformedRecords: [] })) ?? null,
            ...(refreshing && source.files?.some((file) => file.records.length > 0)
              ? { refreshing }
              : {}),
            provider,
            volumeId: resolved,
            ...(sourceId === undefined ? {} : { physicalSourceId: sourceId }),
          }),
        ),
      );

    const scans = Effect.forEach(
      scanReaders,
      ({ driver, reader }) =>
        usageInstances(driver, settings).pipe(
          Effect.flatMap((instances) =>
            reader.scan({
              instances,
              settings,
              windowStartMs,
              retentionCutoffMs,
              awaitRefresh,
              fromMemory,
              ...(!awaitRefresh && maxStaleMs !== undefined ? { maxStaleMs } : {}),
              stateDir: config.stateDir,
            }),
          ),
          Effect.flatMap((sources) => mapScannedSources(reader.provider, sources)),
          Effect.provideContext(readerContext),
        ),
      { concurrency: "unbounded" },
    );

    const glmScans = Clock.currentTimeMillis.pipe(
      Effect.map((nowMs) =>
        readGlmUsage({
          homeDir: hostHomeDir,
          stateDir: config.stateDir,
          environment: hostEnvironment,
          windowStartMs,
          retentionCutoffMs,
          nowMs,
          sqliteIndex: getSqliteIndex(nowMs),
          cache: glmCache,
        }),
      ),
      Effect.flatMap((sources) => mapScannedSources("glm", sources)),
    );

    // Scan live transcript directories first so archive walks can skip redundant live backup copies.
    const scanAllTranscripts = Effect.gen(function* () {
      const results = new Array<ScannedDir>(dirs.length);
      const liveRootsByProvider = new Map<UsageProviderKind, string[]>();
      for (const [index, dir] of dirs.entries()) {
        if (dir.archive) continue;
        results[index] = yield* scanTranscriptDir(
          dir,
          windowStartMs,
          retentionCutoffMs,
          fromMemory,
          awaitRefresh,
        );
        const list = liveRootsByProvider.get(dir.provider) ?? [];
        list.push(...dir.transcriptDirs);
        liveRootsByProvider.set(dir.provider, list);
      }
      const hasArchive = dirs.some((dir) => dir.archive === true);
      const liveDuplicateIndex = hasArchive
        ? buildLiveDuplicateIndex(fileCache, liveRootsByProvider)
        : undefined;
      const sidecarSession = new ArchiveSidecarSession();
      return yield* Effect.gen(function* () {
        for (const [index, dir] of dirs.entries()) {
          if (!dir.archive) continue;
          const liveRootsKey = [...(liveRootsByProvider.get(dir.provider) ?? [])]
            .toSorted()
            .join("\0");
          results[index] = yield* scanTranscriptDir(
            dir,
            windowStartMs,
            retentionCutoffMs,
            fromMemory,
            awaitRefresh,
            liveDuplicateIndex,
            liveRootsKey,
            sidecarSession,
          );
        }
        return results;
      }).pipe(Effect.ensuring(Effect.promise(() => sidecarSession.dispose())));
    });

    // Scan independent sources together, directories sequentially to bound open files; keep order, since the first copy decides a duplicate's bucket.
    const [transcripts, scanDirs, glmDirs] = yield* Effect.all(
      [scanAllTranscripts, scans, glmScans],
      { concurrency: "unbounded" },
    );
    const scanned: readonly ScannedDir[] = [
      ...transcripts,
      ...pending,
      ...scanDirs.flat(),
      ...glmDirs,
    ];
    return scanned;
  });

  const scanSummary = Effect.fn("UsageService.scanSummary")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    if (input.sinceDay > input.untilDay) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
      });
    }

    let hourlyWindow: { readonly sinceTimeMs: number; readonly untilTimeMs: number } | null = null;
    if (input.resolution === "hour") {
      const sinceTime =
        input.sinceTime === undefined ? Option.none() : DateTime.make(input.sinceTime);
      const untilTime =
        input.untilTime === undefined ? Option.none() : DateTime.make(input.untilTime);
      if (Option.isNone(sinceTime) || Option.isNone(untilTime)) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage requires valid sinceTime and untilTime instants",
        });
      }
      const sinceTimeMs = DateTime.toEpochMillis(sinceTime.value);
      const untilTimeMs = DateTime.toEpochMillis(untilTime.value);
      const durationMs = untilTimeMs - sinceTimeMs;
      if (durationMs <= 0 || durationMs > MAX_HOURLY_WINDOW_MS) {
        return yield* new UsageReadError({
          reason: "invalidWindow",
          detail: "Hourly usage window must be greater than zero and at most 24 hours",
        });
      }
      hourlyWindow = { sinceTimeMs, untilTimeMs };
    }

    const startedAtMs = yield* Clock.currentTimeMillis;
    yield* ensureScanCacheLoaded;

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    if (Option.isNone(windowStart)) {
      return yield* new UsageReadError({
        reason: "invalidWindow",
        detail: `sinceDay '${input.sinceDay}' is not a valid date`,
      });
    }
    const windowStartMs =
      (hourlyWindow?.sinceTimeMs ?? DateTime.toEpochMillis(windowStart.value)) - MTIME_SLACK_MS;

    const retentionCutoffMs =
      settings.usageHistoryRetentionDays === "unlimited"
        ? 0
        : Math.max(0, startedAtMs - settings.usageHistoryRetentionDays * 24 * 60 * 60 * 1000);

    yield* ensureFilesLoadedSince(Math.max(windowStartMs, retentionCutoffMs), startedAtMs);

    const inWindow = usageTimestampFilter({ ...input, ...hourlyWindow });
    const windowEndMs =
      hourlyWindow?.untilTimeMs ??
      Date.parse(`${input.untilDay}T00:00:00Z`) + 86400000 + MTIME_SLACK_MS;

    const awaitRefresh = input.awaitRefresh === true;
    const rolling = rollingBounds(input);
    const indexedPreview = provisional && rolling !== undefined && fileCache.size > 0;
    if (indexedPreview) yield* previewPriority.takeScoped(1);
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveTranscriptDirs(settings, retentionCutoffMs, awaitRefresh).pipe(
        Effect.provideContext(readerContext),
      );
      if (indexedPreview) {
        const scannedDirs: ScannedDir[] = resolved.dirs.map((dir) => ({ ...dir, files: [] }));
        return { scannedDirs, fromMemory: true };
      }
      // A window no complete scan has read would show partial totals, so every directory must cover it.
      // Saved files are keyed by path, so two providers reading one directory keep only one parse.
      const allTranscriptDirs = resolved.dirs.flatMap((source) => source.transcriptDirs);
      const fromMemory =
        provisional &&
        resolved.dirs.length > 0 &&
        new Set(allTranscriptDirs).size === allTranscriptDirs.length &&
        resolved.dirs.every(
          (source) => (coveredSince.get(coverageKey(source)) ?? Infinity) <= windowStartMs,
        );
      const [, scanned] = yield* Effect.all(
        [
          fromMemory ? loadSavedRates : provisional ? ensureRates(false) : Effect.void,
          collectDirs(
            resolved,
            windowStartMs,
            settings,
            retentionCutoffMs,
            awaitRefresh,
            fromMemory,
            input.maxStaleMs,
          ),
        ],
        { concurrency: 2 },
      );
      return { scannedDirs: scanned, fromMemory };
    });
    const [{ scannedDirs: collectedDirs, fromMemory }] = yield* Effect.all(
      [collect, indexedPreview ? loadSavedRates : provisional ? Effect.void : ensureRates(false)],
      { concurrency: 2 },
    );

    const scannedDirs: ScannedDir[] = [];
    for (const collected of collectedDirs) {
      const { accountHistory, provider, dir } = collected;
      const owner = scanReaders.find(({ reader }) => reader.provider === provider);
      if (accountHistory === undefined || owner === undefined) {
        scannedDirs.push(collected);
        continue;
      }
      const { accountEvents, accountFill, distinctSessions, records } = yield* fillAccountGaps({
        driver: owner.driver.driverKind,
        provider,
        rateModel: owner.reader.rateModel,
        account: dir,
        history: accountHistory,
        events: collected.files?.flatMap((file) => file.records) ?? [],
        otherEvents: collectedDirs.flatMap((other) =>
          other !== collected && other.provider === provider && other.accountHistory !== undefined
            ? (other.files?.flatMap((file) => file.records) ?? [])
            : [],
        ),
        sinceMs: Math.max(windowStartMs, retentionCutoffMs),
        window: { ...input, ...hourlyWindow },
        modelFilter: input.modelFilter,
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      scannedDirs.push({ ...collected, accountEvents });
      if (records?.length === 0) continue;
      const fillDir = path.join(config.stateDir, "recorded-turns", collected.volumeId || dir);
      scannedDirs.push({
        provider,
        dir: fillDir,
        volumeId: yield* Effect.promise(() => readDirectoryVolumeId(config.stateDir)),
        accountFill,
        distinctSessions,
        ...(records === null
          ? {
              files: [],
              status: "failed",
              message: "Turns recorded on this machine could not be read.",
            }
          : { files: [{ path: fillDir, records, malformedRecords: [] }] }),
      });
    }

    const priceOverrides = createOverrideRateTable(settings.usagePriceOverrides);
    const modelAliases = resolveModelAliases(settings.usageModelAliases);
    const sources: UsageSource[] = [];

    // Deleted transcripts' saved usage still aggregates and deduplicates normally.
    flushFileCacheOrder();
    const retainedSinceMs = Math.max(windowStartMs, retentionCutoffMs);
    // Saved paths are files below a scanned root, so their folder decides; folders repeat thousands of times.
    const withinDir = (dir: string) => {
      const foldersWithin = new Map<string, boolean>();
      return (filePath: string) => {
        const folder = path.dirname(filePath);
        let within = foldersWithin.get(folder);
        if (within === undefined) {
          within = isWithinDirectory(folder, dir);
          foldersWithin.set(folder, within);
        }
        return within;
      };
    };
    const withinDirs = (roots: readonly string[]) => {
      const checks = roots.map(withinDir);
      return (filePath: string) => checks.some((check) => check(filePath));
    };

    let earliestClaude = Infinity;
    const filesByDir = scannedDirs.map(({ provider, dir, transcriptDirs, files }) => {
      const retainedFiles = [...(files ?? [])];
      if (transcriptFormats.has(provider)) {
        const livePaths = new Set(retainedFiles.map((file) => file.path));
        const isRetained = withinDirs(transcriptDirs ?? [dir]);
        for (const [filePath, entry] of fileCache) {
          if (
            entry.provider !== provider ||
            entry.mtimeMs < retainedSinceMs ||
            livePaths.has(filePath) ||
            !isRetained(filePath)
          )
            continue;
          retainedFiles.push({
            path: filePath,
            records:
              entry.tailRecords.length === 0
                ? entry.records
                : [...entry.records, ...entry.tailRecords],
            malformedRecords: entry.malformedRecords,
            cached: entry,
          });
        }
      }
      return retainedFiles.flatMap((file) => {
        // A keyed copy outside the window still claims its key, so a later copy is not counted.
        const records = file.records.filter((record) => {
          if (provider === "claude") earliestClaude = Math.min(earliestClaude, record.timestampMs);
          return record.dedupeKey !== null || inWindow(record.timestampMs);
        });
        const malformedRecords = file.malformedRecords.filter(inWindow);
        return records.length === 0 && malformedRecords.length === 0
          ? []
          : [{ ...file, records, malformedRecords }];
      });
    });
    // Usage two transcripts share counts in the first one, so saved files take the order an exact
    // scan reads them in: walked files in walk order, then the directory's deleted files.
    for (const { provider, dir, transcriptDirs, walked } of fromMemory ? [] : scannedDirs) {
      if (walked === undefined) continue;
      const within = withinDirs(transcriptDirs ?? [dir]);
      const saved = [...fileCache.keys()];
      const members = new Set(
        saved.filter(
          (filePath) => fileCache.get(filePath)!.provider === provider && within(filePath),
        ),
      );
      if (members.size < 2) continue;
      const listed = new Set(walked);
      const target = [
        ...walked.filter((filePath) => members.has(filePath)),
        ...saved.filter((filePath) => members.has(filePath) && !listed.has(filePath)),
      ];
      let next = 0;
      const ordered = saved.map((filePath) => (members.has(filePath) ? target[next++]! : filePath));
      if (ordered.every((filePath, index) => filePath === saved[index])) continue;
      const memberOrderSlots = saved
        .filter((filePath) => members.has(filePath))
        .map((filePath) => fileOrderIdx.get(filePath) ?? 0);
      const entries = new Map(fileCache);
      fileCache.clear();
      for (const filePath of ordered) fileCache.set(filePath, entries.get(filePath)!);
      // Reassign only the swapped member slots so unloaded SQLite rows keep their original order_idx.
      for (const [slotIndex, filePath] of target.entries()) {
        const orderIdx = memberOrderSlots[slotIndex];
        if (orderIdx !== undefined && fileOrderIdx.get(filePath) !== orderIdx) {
          fileOrderIdx.set(filePath, orderIdx);
          dirtyOrderUpdates.set(filePath, orderIdx);
        }
      }
      cacheDirty = true;
    }

    // The models priced below, as UsageAggregator resolves them: an alias replaces rateModel.
    let work = 0;
    const rateModels = new Set<string>();
    for (const files of fromMemory ? [] : filesByDir) {
      for (const file of files) {
        work += file.records.length;
        if (work >= 2048) {
          yield* allowOtherRequests;
          work = 0;
        }
        for (const record of file.records) {
          const alias = modelAliases.get(record.model) ?? canonicalUsageModelAlias(record.model);
          const model = alias ?? record.model;
          if (priceOverrides.has(model.trim())) continue;
          rateModels.add(alias === undefined ? (record.rateModel ?? model) : model);
        }
      }
    }
    // A saved answer prices with saved rates and the full scan after it refetches.
    if (!fromMemory) yield* refreshForUnlistedModels(rateModels);

    const t3SessionOptions = indexedPreview ? {} : yield* readT3Sessions;
    const summaryPricing = pricing();
    const summaryRatesDigest = ratesDigest;
    const aggregateOptions = {
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      resolution: input.resolution ?? "day",
      ...hourlyWindow,
      rates,
      priceOverrides,
      modelAliases,
      canonicalModel: canonicalUsageModelAlias,
      rateModel: (provider, model) => providerRateModels.get(provider)?.(model),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      ...t3SessionOptions,
    } satisfies ConstructorParameters<typeof UsageAggregator>[0];
    const daily =
      hourlyWindow === null
        ? new DailyUsage(aggregateOptions, getSqliteIndex(startedAtMs)?.daily, usageDigest)
        : null;
    const aggregator = daily ?? new UsageAggregator(aggregateOptions);
    const recent =
      !fromMemory &&
      (rolling || (daily && input.sinceDay === "2024-01-01" && inWindow(startedAtMs)))
        ? new RecentUsage(
            aggregateOptions,
            rolling?.end ?? Math.floor(startedAtMs / 60_000) * 60_000,
          )
        : undefined;

    let resolvedAny = false;
    for (const { reader } of transcriptReaders) {
      if (reader.resolveServiceTiers === undefined || fromMemory) continue;
      const pending = new Set<UsageRecord>();
      for (const [index, files] of filesByDir.entries()) {
        if (scannedDirs[index]?.provider !== reader.provider) continue;
        for (const file of files) {
          for (const raw of file.records) {
            const record = correctedRecord(raw);
            if (
              record.provider === reader.provider &&
              record.unresolvedServiceTierTurnId !== undefined &&
              record.timestampMs >= windowStartMs &&
              record.timestampMs < windowEndMs
            ) {
              pending.add(record);
            }
          }
        }
      }
      if (pending.size === 0) continue;
      const resolved = yield* reader
        .resolveServiceTiers([...pending])
        .pipe(Effect.provideContext(readerContext));
      for (const [record, speed] of resolved) {
        const { unresolvedServiceTierTurnId: _turnId, ...rest } = record;
        resolvedRecords.set(record, { ...rest, speed });
        resolvedAny = true;
      }
    }
    if (resolvedAny) {
      for (const [filePath, entry] of fileCache) {
        const records = correctedBatch(entry.records);
        const tailRecords = correctedBatch(entry.tailRecords);
        if (records === entry.records && tailRecords === entry.tailRecords) continue;
        // Update the current entry by identity; a slow resolver cannot restore an older file.
        setCachedFile(filePath, { ...entry, records, tailRecords });
      }
    }
    const crossFileSessions = sharedSessions(filesByDir.flat());

    for (const [
      index,
      {
        provider,
        dir,
        volumeId,
        physicalSourceId,
        files,
        status,
        message,
        refreshing,
        hostId: sourceHostId,
        accountEvents,
        accountFill,
        distinctSessions,
      },
    ] of scannedDirs.entries()) {
      let scannedFiles = 0;
      let skippedFiles = 0;
      let malformedRecords = 0;
      // Distinct per source. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      let counted = false;
      let previousClaude: readonly UsageRecord[] = [];

      for (const file of filesByDir[index] ?? []) {
        malformedRecords += file.malformedRecords.length;
        if (file.malformedRecords.length) recent?.noteMalformed(index, file.malformedRecords);
        if (file.records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        const eventOccurrences = new Map<string, number>();
        for (let i = 0; i < file.records.length; i++) {
          if (++work >= 2048) {
            yield* indexedPreview ? yieldToIo : allowOtherRequests;
            work = 0;
          }
          const rawRecord = file.records[i]!;
          // A shared request at the same position in the previous fork has
          // already been merged. A partial or different copy has its own object.
          if (
            aggregator instanceof UsageAggregator &&
            !recent &&
            rawRecord === previousClaude[i] &&
            rawRecord.dedupeKey !== null
          ) {
            aggregator.addCopy(rawRecord.dedupeKey, file.cached?.sessionId ?? rawRecord.sessionId);
            continue;
          }
          const record = correctedRecord(rawRecord);
          let usageRecord = record;
          if (
            sharedSessionProviders.has(record.provider) &&
            crossFileSessions.has(record.sessionId)
          ) {
            // Dedupe moved copies but retain repeated equal events within a file, including second-precision timestamps.
            const key = encodeUsageRecordKey([
              record.provider,
              record.sessionId,
              record.timestampMs,
              record.model,
              record.totals,
            ]);
            const occurrence = (eventOccurrences.get(key) ?? 0) + 1;
            eventOccurrences.set(key, occurrence);
            usageRecord = { ...record, dedupeKey: key + ":" + occurrence };
          }
          const sessionId = file.cached?.sessionId ?? record.sessionId;
          const accepted = aggregator.add(usageRecord, dir, sessionId);
          recent?.add(usageRecord, dir, sessionId, index, accepted);
          if (accepted) {
            counted = true;
            if (sessionId.length > 0) sessionIds.add(sessionId);
          }
        }
        if (provider === "claude") previousClaude = file.records;
      }

      const sourceMessage =
        message ?? (files === null ? "No transcript directory on this environment." : null);
      sources.push({
        fingerprint: {
          hostId: sourceHostId ?? hostId,
          provider,
          resolvedHomePath: dir,
          volumeId,
          ...(physicalSourceId === undefined ? {} : { physicalSourceId }),
        },
        status:
          files === null && scannedFiles === 0
            ? "missing"
            : malformedRecords > 0
              ? status === undefined || status === "ok"
                ? "partial"
                : status
              : (status ?? "ok"),
        scannedFiles,
        skippedFiles,
        malformedRecords,
        distinctSessions: distinctSessions ?? sessionIds.size,
        message:
          malformedRecords > 0
            ? [sourceMessage, formatMalformedUsageWarning(malformedRecords)]
                .filter(Boolean)
                .join(" ")
            : sourceMessage,
        // A saved answer misses what changed since its scan, so the client must ask again. An
        // empty source stays unmarked: it would only flash a loading row.
        ...(refreshing || (fromMemory && counted && transcriptFormats.has(provider))
          ? { refreshing: true }
          : {}),
        ...(accountEvents === undefined ? {} : { accountEvents }),
        ...(accountFill === undefined ? {} : { accountFill }),
      });
    }

    yield* settingsService
      .withSettingsSnapshot((currentSettings) =>
        Effect.sync(() => {
          if (settings.usageHistoryRetentionDays === currentSettings.usageHistoryRetentionDays) {
            let pruned = 0;
            for (const [filePath, entry] of fileCache) {
              if (entry.mtimeMs < retentionCutoffMs) {
                untrackCachedDedupeKeys(entry);
                fileCache.delete(filePath);
                pruned += 1;
              }
            }
            if (retentionCutoffMs > 0) {
              for (const [filePath, entry] of dirtyUpserts) {
                if (entry.mtimeMs < retentionCutoffMs) dirtyUpserts.delete(filePath);
              }
              for (const filePath of fileOrderIdx.keys()) {
                if (!fileCache.has(filePath)) {
                  fileOrderIdx.delete(filePath);
                  dirtyOrderUpdates.delete(filePath);
                }
              }
            }
            let prunedSqlite = 0;
            try {
              prunedSqlite = getSqliteIndex(startedAtMs)?.pruneFilesBefore(retentionCutoffMs) ?? 0;
            } catch {
              prunedSqlite = 0;
            }
            if (retentionCutoffMs > 0) {
              for (const [key, root] of pendingArchiveRoots) {
                if (root.coveredSinceMs < retentionCutoffMs) {
                  pendingArchiveRoots.set(key, { ...root, coveredSinceMs: retentionCutoffMs });
                }
              }
              for (const [key, dir] of pendingArchiveDirs) {
                if (dir.coveredSinceMs < retentionCutoffMs) {
                  pendingArchiveDirs.set(key, { ...dir, coveredSinceMs: retentionCutoffMs });
                }
              }
            }
            if (pruned > 0 || prunedSqlite > 0) {
              cacheDirty = true;
              // Pruned files are no longer saved, so nothing before the cutoff stays covered.
              for (const [key, since] of coveredSince) {
                if (since < retentionCutoffMs) coveredSince.set(key, retentionCutoffMs);
              }
            }
          }
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("failed to read settings before pruning the usage cache", { cause }),
        ),
      );

    const aggregated =
      aggregator instanceof DailyUsage
        ? yield* Effect.promise(() => aggregator.finish())
        : aggregator.finish();
    if (indexedPreview) {
      const index = sources.findIndex((source) => source.refreshing);
      if (index >= 0) {
        const source = sources[index]!;
        sources[index] = {
          ...source,
          status: "partial",
          message: [source.message, "Showing saved transcript usage while other sources load."]
            .filter(Boolean)
            .join(" "),
        };
      }
    }
    let buckets = aggregated.buckets;
    if (
      daily &&
      input.includeHistoricalTotals &&
      settings.usageHistoryRetentionDays === "unlimited"
    ) {
      const history = yield* readClaudeHistory(
        fileSystem,
        path,
        hostHomeDir,
        input,
        sources,
        modelAliases,
        earliestClaude,
      );
      if (history) {
        buckets = [...history.buckets, ...buckets];
        sources.push(history.source);
      }
    }
    const readAt = yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;
    const revision = computeUsageSummaryRevision(input, buckets);

    const summary = {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay: input.sinceDay,
      untilDay: input.untilDay,
      buckets,
      sources,
      pricing: summaryPricing,
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
      ...(input.modelFilter === undefined ? {} : { modelFilter: input.modelFilter }),
      revision,
    } satisfies UsageSummary;
    if (!fromMemory && !sources.some((source) => source.refreshing || source.status === "failed")) {
      if (recent) {
        getSqliteIndex(startedAtMs)?.daily.saveRecent(
          usageViewKey(input, settings, hostId, hostEnvironment, usageDigest, true),
          startedAtMs,
          recent.finish({
            ...summary,
            sources: scannedDirs.map(({ status, message }, index) => {
              const source = sources[index]!;
              return source.malformedRecords
                ? {
                    ...source,
                    status: status ?? "ok",
                    message: message ?? null,
                    malformedRecords: 0,
                  }
                : source;
            }),
          }),
          usageDigest,
          finishedAtMs,
        );
      }
      daily?.commit(
        summary,
        usageViewKey(input, settings, hostId, hostEnvironment, usageDigest),
        startedAtMs,
        summaryRatesDigest,
      );
    }
    return { summary, fromMemory };
  }, Effect.scoped);

  const readWindow = Effect.fn("UsageService.readWindow")(function* (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ) {
    const { summary, fromMemory } = yield* scanSummary(input, settings, provisional);
    // With nothing marked refreshing the client would keep a saved answer as final.
    return fromMemory && !summary.sources.some((source) => source.refreshing === true)
      ? (yield* scanSummary(input, settings, false)).summary
      : summary;
  });

  const inflightScans = new Map<string, Deferred.Deferred<UsageSummary, UsageReadError>>();

  const scanKey = (
    input: UsageSummaryInput,
    settings: ServerSettingsValue,
    provisional: boolean,
  ): string =>
    JSON.stringify([
      input.timeZone,
      input.sinceDay,
      input.untilDay,
      input.resolution ?? "day",
      input.sinceTime ?? null,
      input.untilTime ?? null,
      settings,
      input.awaitRefresh === true,
      input.includeHistoricalTotals === true,
      provisional,
      input.modelFilter ?? null,
      input.maxStaleMs ?? 0,
    ]);

  const readSummary = Effect.fn("UsageService.readSummary")(function* (
    requested: UsageSummaryInput,
  ) {
    const { modelFilter: requestedFilter, ifRevision, ...unfiltered } = requested;
    const modelFilter = canonicalModelFilter(requestedFilter);
    const input = modelFilter === undefined ? unfiltered : { ...unfiltered, modelFilter };
    const settings = yield* readSettings;
    const provisional = input.provisional === true && input.awaitRefresh !== true;
    const rollingPreview = provisional && rollingBounds(input) !== undefined;
    if (rollingPreview) {
      const saved = getSqliteIndex(yield* Clock.currentTimeMillis)?.daily.readRecent(
        usageViewKey(input, settings, hostId, hostEnvironment, usageDigest, true),
        input,
        usageDigest,
      );
      if (saved) return saved;
    }
    if (
      (provisional || (input.maxStaleMs ?? 0) > 0) &&
      input.awaitRefresh !== true &&
      input.resolution !== "hour" &&
      input.sinceDay <= input.untilDay &&
      settings.usageHistoryRetentionDays === "unlimited"
    ) {
      if (!provisional) yield* loadSavedRates;
      const now = yield* Clock.currentTimeMillis;
      const loadView = (view: UsageSummaryInput) =>
        getSqliteIndex(now)?.daily.readView(
          usageViewKey(view, settings, hostId, hostEnvironment, usageDigest),
          view,
          usageDigest,
          now,
          ratesDigest,
          pricing().fetchedAt,
        );
      let saved = loadView(input);
      if (!saved && provisional && input.includeHistoricalTotals) {
        saved = loadView({ ...input, includeHistoricalTotals: false });
        if (saved && !modelFilter && !saved.modelFilter) {
          const history = yield* readClaudeHistory(
            fileSystem,
            path,
            hostHomeDir,
            input,
            saved.sources,
            resolveModelAliases(settings.usageModelAliases),
            saved.buckets,
          );
          if (history) {
            return {
              ...saved,
              buckets: [...history.buckets, ...saved.buckets],
              sources: [...saved.sources, history.source],
            };
          }
        }
      }
      if (saved !== undefined) {
        return ifRevision !== undefined && saved.revision === ifRevision
          ? { ...saved, buckets: [], notModified: true as const }
          : saved;
      }
    }
    const key = scanKey(input, settings, provisional);
    const deferred = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inflightScans.get(key);
        if (existing !== undefined) return existing;

        // Register and fork atomically so cancellation cannot leave a Deferred without a scan.
        const created = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
        inflightScans.set(key, created);
        // Detach so caller departure cannot cancel shared scans; finished scans warm the cache.
        // Register writes before releasing waiters, but start writing after delivering their summary.
        yield* readWindow(input, settings, provisional).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => inflightScans.delete(key)).pipe(
              Effect.andThen(Exit.isSuccess(exit) ? schedulePersist : Effect.void),
              Effect.andThen(Deferred.done(created, exit)),
            ),
          ),
          Effect.forkDetach,
        );
        return created;
      }),
    );
    const summary = yield* Deferred.await(deferred);
    if (
      ifRevision !== undefined &&
      summary.revision !== undefined &&
      ifRevision === summary.revision
    ) {
      return { ...summary, buckets: [], notModified: true } satisfies UsageSummary;
    }
    return summary;
  });

  return { readSummary, refreshRates, readRates, awaitPersisted } as const;
});

const encodeRevisionPayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

function usageDigest(value: string) {
  return NodeCrypto.createHash("sha256").update(value).digest("base64url");
}

function computeUsageSummaryRevision(input: UsageSummaryInput, buckets: unknown): string {
  return NodeCrypto.createHash("sha256")
    .update(
      encodeRevisionPayload([
        USAGE_CONTRACT_VERSION,
        input.timeZone,
        input.sinceDay,
        input.untilDay,
        input.resolution ?? "day",
        input.sinceTime ?? null,
        input.untilTime ?? null,
        input.modelFilter ?? null,
        buckets,
      ]),
    )
    .digest("base64url");
}

export const layer = Layer.effect(UsageService, make);

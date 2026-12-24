import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type {
  OrchestratorMcpThreadSearchHit,
  OrchestratorMcpThreadSearchResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

const MAX_QUERIES = 4;
const MAX_QUERY_CHARS = 4_096;
const MAX_SESSION_IDS = 32;
const MAX_ANCESTOR_DEPTH = 8;
const EXTERNAL_TIMEOUT_MS = 6_000;
const EXTERNAL_MAX_STDOUT_BYTES = 512 * 1024;
const LEXICAL_SCAN_LIMIT = 200;
const MAX_SNIPPET_CHARS = 900;
const MAX_SEARCH_JSON_BYTES = 12_000;
const DEFAULT_SEARCH_MAX_TOKENS = 1_200;
const DEFAULT_SEARCH_MAX_HITS = 6;

const textEncoder = new TextEncoder();
const recallBinConfig = Config.String("T3_THREAD_RECALL_BIN").pipe(Config.withDefault(""));

export interface ThreadQuerySearchParams {
  readonly queries: ReadonlyArray<string>;
  readonly maxTokens?: number;
  readonly maxHits?: number;
  readonly recallBin?: string;
  readonly timeoutMs?: number;
}

export function normalizeThreadSearchQueries(
  query?: string,
  queries?: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const out: Array<string> = [];
  const seen = new Set<string>();
  const rawList = [...(query === undefined ? [] : [query]), ...(queries ?? [])];
  for (const raw of rawList) {
    const trimmed = raw.trim().slice(0, MAX_QUERY_CHARS).trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= MAX_QUERIES) break;
  }
  return out;
}

function estimateTokens(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const charEst = Math.ceil(text.length / 4);
  return Math.max(Math.floor((words * 4) / 3), Math.floor(charEst / 2), text.trim() ? 1 : 0);
}

function boundHitsToBudget(
  hits: ReadonlyArray<OrchestratorMcpThreadSearchHit>,
  maxTokens: number,
  maxHits: number,
): { readonly hits: Array<OrchestratorMcpThreadSearchHit>; readonly returnedTokens: number } {
  const kept: Array<OrchestratorMcpThreadSearchHit> = [];
  let usedTokens = 0;
  let usedBytes = 0;
  for (const rawHit of hits) {
    if (kept.length >= maxHits) break;
    const snippet =
      rawHit.snippet.length > MAX_SNIPPET_CHARS
        ? `${rawHit.snippet.slice(0, MAX_SNIPPET_CHARS - 1)}…`
        : rawHit.snippet;
    const candidate: OrchestratorMcpThreadSearchHit = {
      ...rawHit,
      rank: kept.length + 1,
      snippet,
    };
    const tok = 24 + estimateTokens(snippet);
    const bytes = textEncoder.encode(JSON.stringify(candidate)).byteLength;
    if (
      kept.length > 0 &&
      (usedTokens + tok > maxTokens || usedBytes + bytes > MAX_SEARCH_JSON_BYTES)
    ) {
      break;
    }
    usedTokens += tok;
    usedBytes += bytes;
    kept.push(candidate);
  }
  return { hits: kept, returnedTokens: usedTokens };
}

type ThreadManagement = ThreadManagementService.ThreadManagementService["Service"];

export const collectThreadNativeSessionIds = Effect.fn(
  "threadQuerySearch.collectThreadNativeSessionIds",
)(function* (threadManagement: ThreadManagement, shell: OrchestrationV2ThreadShell) {
  const sessionIds: Array<string> = [];
  const seenSessions = new Set<string>();
  const visitedThreads = new Set<ThreadId>();
  let current: OrchestrationV2ThreadShell | null = shell;
  let depth = 0;
  while (current !== null && depth < MAX_ANCESTOR_DEPTH && !visitedThreads.has(current.id)) {
    visitedThreads.add(current.id);
    const records = yield* threadManagement
      .getThreadRecords(current.id, ["providerThreads"])
      .pipe(Effect.orElseSucceed(() => ({ providerThreads: [] })));
    for (const pt of records.providerThreads) {
      const nativeId = pt.nativeThreadRef?.nativeId?.trim();
      if (!nativeId || seenSessions.has(nativeId)) continue;
      seenSessions.add(nativeId);
      sessionIds.push(nativeId);
      if (sessionIds.length >= MAX_SESSION_IDS) return sessionIds;
    }
    if (
      current.lineage.relationshipToParent !== "fork" ||
      current.lineage.parentThreadId === null
    ) {
      break;
    }
    current = yield* threadManagement
      .getThreadShell(current.lineage.parentThreadId)
      .pipe(Effect.orElseSucceed(() => null));
    depth += 1;
  }
  return sessionIds;
});

type ExternalRecallAttempt =
  | { readonly ok: true; readonly result: OrchestratorMcpThreadSearchResult }
  | { readonly ok: false; readonly reason: string };

interface ExternalRecallJsonHit {
  readonly session_id?: unknown;
  readonly turn_idx?: unknown;
  readonly timestamp_s?: unknown;
  readonly speaker?: unknown;
  readonly score?: unknown;
  readonly snippet?: unknown;
}

interface ExternalRecallJson {
  readonly confidence?: unknown;
  readonly abstained?: unknown;
  readonly hits?: unknown;
}

function parseExternalRecallOutput(
  stdout: string,
  maxTokens: number,
  maxHits: number,
): ExternalRecallAttempt {
  let parsed: ExternalRecallJson;
  try {
    parsed = JSON.parse(stdout) as ExternalRecallJson;
  } catch {
    return { ok: false, reason: "invalid_external_json" };
  }
  const conf = parsed.confidence;
  const confidence: "high" | "low" | "abstain" =
    conf === "high" || conf === "low" || conf === "abstain" ? conf : "abstain";
  const rawHits = Array.isArray(parsed.hits)
    ? (parsed.hits as ReadonlyArray<ExternalRecallJsonHit>)
    : [];
  if (parsed.abstained === true || confidence === "abstain" || rawHits.length === 0) {
    return { ok: false, reason: "external_abstained" };
  }
  const mapped: Array<OrchestratorMcpThreadSearchHit> = [];
  for (const item of rawHits) {
    if (typeof item?.snippet !== "string" || !item.snippet.trim()) continue;
    const turnIndex =
      typeof item.turn_idx === "number" && Number.isInteger(item.turn_idx) && item.turn_idx >= 0
        ? item.turn_idx
        : undefined;
    const timestampMs =
      typeof item.timestamp_s === "number" &&
      Number.isFinite(item.timestamp_s) &&
      item.timestamp_s > 0
        ? Math.floor(item.timestamp_s * 1_000)
        : undefined;
    mapped.push({
      rank: mapped.length + 1,
      ...(typeof item.session_id === "string" && item.session_id.trim()
        ? { sessionId: item.session_id.trim() }
        : {}),
      ...(turnIndex === undefined ? {} : { turnIndex }),
      speaker:
        typeof item.speaker === "string" && item.speaker.trim() ? item.speaker.trim() : "unknown",
      score: typeof item.score === "number" && Number.isFinite(item.score) ? item.score : 0,
      ...(timestampMs === undefined ? {} : { timestampMs }),
      snippet: item.snippet.trim(),
    });
  }
  if (mapped.length === 0) {
    return { ok: false, reason: "external_empty_hits" };
  }
  const bounded = boundHitsToBudget(mapped, maxTokens, maxHits);
  return {
    ok: true,
    result: {
      provider: "external",
      confidence,
      returnedTokens: bounded.returnedTokens,
      hits: bounded.hits,
    },
  };
}

const readBoundedStdout = Effect.fn("threadQuerySearch.readBoundedStdout")(function* <E, R>(
  stream: Stream.Stream<Uint8Array, E, R>,
) {
  const chunks: Array<Uint8Array> = [];
  let totalBytes = 0;
  let exceeded = false;
  yield* Stream.runForEach(stream, (chunk) =>
    Effect.sync(() => {
      totalBytes += chunk.byteLength;
      if (totalBytes > EXTERNAL_MAX_STDOUT_BYTES) {
        exceeded = true;
        return;
      }
      chunks.push(chunk);
    }),
  );
  if (exceeded) return { ok: false as const, text: "" };
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true as const, text: new TextDecoder().decode(combined) };
});

const invokeExternalRecallBinary = Effect.fn("threadQuerySearch.invokeExternalRecallBinary")(
  function* (
    spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
    binPath: string,
    sessionIds: ReadonlyArray<string>,
    queries: ReadonlyArray<string>,
    maxTokens: number,
    maxHits: number,
    timeoutMs: number,
  ) {
    const args: Array<string> = ["recall"];
    for (const sid of sessionIds) {
      args.push(`--session-id=${sid}`);
    }
    args.push(`--query=${queries[0] ?? ""}`);
    for (const extra of queries.slice(1)) {
      args.push(`--extra-query=${extra}`);
    }
    args.push(`--max-tokens=${maxTokens}`, `--max-hits=${maxHits}`, "--sync", "--json");
    const runCommand = Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(binPath, args, {
            stdin: "ignore",
            stderr: "ignore",
            forceKillAfter: "1 second",
          }),
        );
        const [stdoutResult, exitCode] = yield* Effect.all(
          [readBoundedStdout(handle.stdout), handle.exitCode],
          { concurrency: 2 },
        );
        if (exitCode !== 0) {
          return { ok: false, reason: "external_failed" } satisfies ExternalRecallAttempt;
        }
        if (!stdoutResult.ok) {
          return { ok: false, reason: "external_output_too_large" } satisfies ExternalRecallAttempt;
        }
        return parseExternalRecallOutput(stdoutResult.text, maxTokens, maxHits);
      }),
    );
    return yield* runCommand.pipe(
      Effect.timeout(Duration.millis(Math.max(timeoutMs, 50))),
      Effect.catchTags({
        TimeoutError: () =>
          Effect.succeed<ExternalRecallAttempt>({ ok: false, reason: "external_timeout" }),
      }),
      Effect.orElseSucceed((): ExternalRecallAttempt => ({
        ok: false,
        reason: "external_failed",
      })),
    );
  },
);

function tokenizeTerms(text: string): ReadonlyArray<string> {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_./:-]+/)
    .filter((tok) => tok.length >= 2);
}

function extractFocusedWindow(text: string, terms: ReadonlyArray<string>): string {
  const clean = text.trim();
  if (clean.length <= MAX_SNIPPET_CHARS) return clean;
  const lower = clean.toLowerCase();
  let bestPos = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1) {
      bestPos = idx;
      break;
    }
  }
  const start = Math.max(0, bestPos - Math.floor(MAX_SNIPPET_CHARS / 3));
  const end = Math.min(clean.length, start + MAX_SNIPPET_CHARS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end).trim()}${suffix}`;
}

const runLexicalThreadSearch = Effect.fn("threadQuerySearch.runLexicalThreadSearch")(function* (
  threadManagement: ThreadManagement,
  shellId: ThreadId,
  queries: ReadonlyArray<string>,
  maxTokens: number,
  maxHits: number,
  fallbackReason?: string,
) {
  const queryTerms = Array.from(new Set(queries.flatMap((q) => tokenizeTerms(q))));
  if (queryTerms.length === 0) {
    return {
      provider: "none",
      confidence: "abstain",
      returnedTokens: 0,
      hits: [],
      ...(fallbackReason === undefined ? {} : { fallbackReason }),
    } satisfies OrchestratorMcpThreadSearchResult;
  }
  const timeline = yield* threadManagement
    .getTimelinePage(shellId, {
      beforePosition: Number.POSITIVE_INFINITY,
      limit: LEXICAL_SCAN_LIMIT,
      view: "messages",
    })
    .pipe(
      Effect.orElseSucceed(() => ({
        items: [],
        totalItems: 0,
        hasMore: false,
        hasEarlier: false,
      })),
    );
  const messageIdsByThread = new Map<ThreadId, Array<MessageId>>();
  for (const row of timeline.items) {
    const item = row.item;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const list = messageIdsByThread.get(row.sourceThreadId) ?? [];
    list.push(item.messageId);
    messageIdsByThread.set(row.sourceThreadId, list);
  }
  const messageEntries = yield* Effect.forEach(
    [...messageIdsByThread],
    ([tid, ids]) =>
      threadManagement.getThreadRecords(tid, ["messages"], { messageIds: ids }).pipe(
        Effect.map((r) => [tid, r.messages] as const),
        Effect.orElseSucceed(() => [tid, []] as const),
      ),
    { concurrency: 1 },
  );
  const messagesByThread = new Map(messageEntries);
  const scored: Array<OrchestratorMcpThreadSearchHit> = [];
  const docFreq = new Map<string, number>();
  const docs: Array<{
    readonly position: number;
    readonly speaker: string;
    readonly text: string;
    readonly lower: string;
    readonly timestampMs: number | undefined;
  }> = [];
  for (const row of timeline.items) {
    const item = row.item;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    const msg = messagesByThread.get(row.sourceThreadId)?.find((m) => m.id === item.messageId);
    const text = (msg?.text ?? item.text).trim();
    if (!text) continue;
    const lower = text.toLowerCase();
    for (const term of queryTerms) {
      if (lower.includes(term)) {
        docFreq.set(term, (docFreq.get(term) ?? 0) + 1);
      }
    }
    const parsedTs = DateTime.toEpochMillis(item.updatedAt);
    docs.push({
      position: row.position,
      speaker: item.type === "user_message" ? "user" : "assistant",
      text,
      lower,
      timestampMs: Number.isFinite(parsedTs) && parsedTs > 0 ? Math.floor(parsedTs) : undefined,
    });
  }
  const nDocs = Math.max(docs.length, 1);
  const lowerQueries = queries.map((q) => q.toLowerCase());
  for (const doc of docs) {
    let score = 0;
    let matchedTerms = 0;
    for (const term of queryTerms) {
      if (!doc.lower.includes(term)) continue;
      matchedTerms += 1;
      const df = docFreq.get(term) ?? 1;
      score += Math.log((nDocs + 1) / (df + 0.5)) + 0.5;
    }
    for (const lq of lowerQueries) {
      if (lq.length >= 4 && doc.lower.includes(lq)) {
        score += 2.5;
      }
    }
    if (matchedTerms === 0 || score <= 0) continue;
    scored.push({
      rank: 1,
      position: doc.position,
      speaker: doc.speaker,
      score: Number(score.toFixed(3)),
      ...(doc.timestampMs === undefined ? {} : { timestampMs: doc.timestampMs }),
      snippet: extractFocusedWindow(doc.text, queryTerms),
    });
  }
  scored.sort((a, b) => b.score - a.score || (b.position ?? 0) - (a.position ?? 0));
  if (scored.length === 0) {
    return {
      provider: "none",
      confidence: "abstain",
      returnedTokens: 0,
      hits: [],
      ...(fallbackReason === undefined ? {} : { fallbackReason }),
    } satisfies OrchestratorMcpThreadSearchResult;
  }
  const bounded = boundHitsToBudget(scored, maxTokens, maxHits);
  const topScore = bounded.hits[0]?.score ?? 0;
  return {
    provider: "lexical",
    confidence: topScore >= 3.0 ? "high" : "low",
    returnedTokens: bounded.returnedTokens,
    hits: bounded.hits,
    ...(fallbackReason === undefined ? {} : { fallbackReason }),
  } satisfies OrchestratorMcpThreadSearchResult;
});

export const searchThreadWithFallback = Effect.fn("threadQuerySearch.searchThreadWithFallback")(
  function* (
    threadManagement: ThreadManagement,
    shell: OrchestrationV2ThreadShell,
    params: ThreadQuerySearchParams,
    spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
  ) {
    const maxTokens = Math.min(Math.max(params.maxTokens ?? DEFAULT_SEARCH_MAX_TOKENS, 128), 8_192);
    const maxHits = Math.min(Math.max(params.maxHits ?? DEFAULT_SEARCH_MAX_HITS, 1), 20);
    const binPath = (
      params.recallBin !== undefined
        ? params.recallBin
        : yield* recallBinConfig.pipe(Effect.orElseSucceed(() => ""))
    ).trim();
    const activeSpawner =
      spawner ??
      Option.getOrUndefined(yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner));
    let fallbackReason: string | undefined;
    if (binPath && activeSpawner !== undefined) {
      const sessionIds = yield* collectThreadNativeSessionIds(threadManagement, shell);
      if (sessionIds.length > 0) {
        const attempt = yield* invokeExternalRecallBinary(
          activeSpawner,
          binPath,
          sessionIds,
          params.queries,
          maxTokens,
          maxHits,
          params.timeoutMs ?? EXTERNAL_TIMEOUT_MS,
        );
        if (attempt.ok) {
          return attempt.result;
        }
        fallbackReason = attempt.reason;
      } else {
        fallbackReason = "no_native_session_ids";
      }
    }
    return yield* runLexicalThreadSearch(
      threadManagement,
      shell.id,
      params.queries,
      maxTokens,
      maxHits,
      fallbackReason,
    );
  },
);

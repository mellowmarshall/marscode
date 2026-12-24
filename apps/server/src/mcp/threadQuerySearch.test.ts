import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadShell,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import {
  collectThreadNativeSessionIds,
  normalizeThreadSearchQueries,
  searchThreadWithFallback,
} from "./threadQuerySearch.ts";

const environmentId = EnvironmentId.make("environment-mcp-thread-query");
const environmentDescriptor = descriptorOf(environmentId, "MCP thread query test");
const projectId = ProjectId.make("project-mcp-thread-query");
const parentThreadId = ThreadId.make("thread-mcp-query-parent");
const forkParentThreadId = ThreadId.make("thread-mcp-query-fork-parent");
const targetThreadId = ThreadId.make("thread-mcp-query-target");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const codexInstanceId = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");

const makeScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-mcp-thread-query",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-mcp-thread-query",
    providerInstanceId: codexInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "t3-mcp-query-test-",
  name: "mcp-query-test",
  environmentDescriptor,
});

function makeShell(
  id: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    ...liveThreadShell(id, { activeRunId: null }),
    projectId,
    status: "idle",
    ...overrides,
  };
}

function makeRun(id: RunId, threadId: ThreadId): OrchestrationV2Run {
  return {
    id,
    threadId,
    ordinal: 1,
    status: "completed",
    modelSelection: {
      instanceId: claudeInstanceId,
      model: "claude-opus-5-5",
    },
    providerInstanceId: claudeInstanceId,
    providerThreadId: null,
    userMessageId: MessageId.make(`msg:${id}`),
    rootNodeId: NodeId.make("node-root"),
    activeAttemptId: RunAttemptId.make("att-1"),
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function makeProviderThread(
  id: string,
  appThreadId: ThreadId,
  nativeId: string,
): OrchestrationV2ProviderThread {
  return {
    id: id as OrchestrationV2ProviderThread["id"],
    driver: ProviderDriverKind.make("claude"),
    providerInstanceId: claudeInstanceId,
    providerSessionId: ProviderSessionId.make(`ps-${id}`),
    appThreadId,
    ownerNodeId: null,
    nativeThreadRef: {
      driver: ProviderDriverKind.make("claude"),
      nativeId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    createdAt: now,
    updatedAt: now,
  };
}

function makeMessageRow(position: number, id: string, role: "user" | "assistant", text: string) {
  const itemId = TurnItemId.make(`item-${id}`);
  const base = {
    id: itemId,
    threadId: targetThreadId,
    runId: RunId.make("run-1"),
    nodeId: NodeId.make("node-root"),
    providerThreadId: "pt-1" as OrchestrationV2ProviderThread["id"],
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: position,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
  const item: OrchestrationV2TurnItem =
    role === "user"
      ? {
          ...base,
          type: "user_message",
          messageId: MessageId.make(id),
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          text,
          attachments: [],
        }
      : {
          ...base,
          type: "assistant_message",
          messageId: MessageId.make(id),
          text,
          streaming: false,
        };
  return {
    position,
    visibility: "local" as const,
    sourceThreadId: targetThreadId,
    sourceItemId: itemId,
    item,
  };
}

it.effect("normalizes and deduplicates up to four search queries", () =>
  Effect.sync(() => {
    expect(
      normalizeThreadSearchQueries("  Cache invalidation  ", [
        "cache invalidation",
        "WAL checkpoint",
        "",
        "retry backoff",
        "TLS handshake",
        "ignored fifth",
      ]),
    ).toEqual(["Cache invalidation", "WAL checkpoint", "retry backoff", "TLS handshake"]);
  }),
);

it.effect(
  "collects native session IDs across a forked ancestor chain and invokes external recall binary safely",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-query-" });
      const argsLog = path.join(tmpDir, "args.json");
      const fakeBin = path.join(tmpDir, "fake-recall.mjs");
      yield* fs.writeFileString(
        fakeBin,
        `#!/usr/bin/env node
import * as fs from "node:fs";
fs.writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({
  confidence: "high",
  supported: true,
  abstained: false,
  hits: [
    {
      rank: 1,
      session_id: "native-child-session",
      turn_idx: 14,
      timestamp_s: 1765000000,
      speaker: "assistant",
      score: 4.25,
      snippet: "Assigned port 9417 to the relay listener with --strict-tls enabled."
    }
  ]
}));
`,
      );
      yield* fs.chmod(fakeBin, 0o755);

      const ancestorShell = makeShell(forkParentThreadId);
      const childShell = makeShell(targetThreadId, {
        lineage: {
          rootThreadId: forkParentThreadId,
          parentThreadId: forkParentThreadId,
          relationshipToParent: "fork",
        },
      });
      const threadManagement = {
        getThreadShell: (tid: ThreadId) =>
          Effect.succeed(tid === forkParentThreadId ? ancestorShell : childShell),
        getThreadRecords: (tid: ThreadId) =>
          Effect.succeed({
            providerThreads:
              tid === forkParentThreadId
                ? [makeProviderThread("pt-parent", forkParentThreadId, "native-parent-session")]
                : [makeProviderThread("pt-child", targetThreadId, "native-child-session")],
            messages: [],
          }),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];

      const sids = yield* collectThreadNativeSessionIds(threadManagement, childShell);
      expect(sids).toEqual(["native-child-session", "native-parent-session"]);

      const result = yield* searchThreadWithFallback(threadManagement, childShell, {
        queries: ["--strict-tls relay port", "relay listener port"],
        maxTokens: 1_000,
        recallBin: fakeBin,
      });
      expect(result.provider).toBe("external");
      expect(result.confidence).toBe("high");
      expect(result.hits).toHaveLength(1);
      expect(result.hits[0]?.sessionId).toBe("native-child-session");
      expect(result.hits[0]?.turnIndex).toBe(14);
      expect(result.hits[0]?.snippet).toContain("9417");

      const passedArgs = JSON.parse(yield* fs.readFileString(argsLog)) as Array<string>;
      expect(passedArgs).toContain("recall");
      expect(passedArgs).toContain("--session-id=native-child-session");
      expect(passedArgs).toContain("--session-id=native-parent-session");
      expect(passedArgs).toContain("--query=--strict-tls relay port");
      expect(passedArgs).toContain("--extra-query=relay listener port");
      expect(passedArgs).toContain("--sync");
      expect(passedArgs).toContain("--json");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "t3_thread_read with query falls back cleanly to lexical search on external abstain and preserves newest live tail",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-query-fb-" });
      const abstainBin = path.join(tmpDir, "abstain-recall.mjs");
      yield* fs.writeFileString(
        abstainBin,
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ confidence: "abstain", supported: false, abstained: true, hits: [] }));
`,
      );
      yield* fs.chmod(abstainBin, 0o755);

      const parentShell = makeShell(parentThreadId);
      const targetShell = makeShell(targetThreadId);
      const run = makeRun(RunId.make("run-1"), targetThreadId);
      const rows = [
        makeMessageRow(0, "m-0", "user", "Please configure the webhook retry queue."),
        makeMessageRow(
          1,
          "m-1",
          "assistant",
          "Configured cobalt_retry_backoff with cap 30s and jitter factor 0.25.",
        ),
        makeMessageRow(2, "m-2", "user", "Looks good, proceed to deploy checklist."),
        makeMessageRow(3, "m-3", "assistant", "Running smoke verification on staging."),
        makeMessageRow(
          4,
          "m-4",
          "assistant",
          "Final live tail message confirming staging is green.",
        ),
      ];
      const messages = [
        {
          id: MessageId.make("m-0"),
          threadId: targetThreadId,
          runId: run.id,
          role: "user" as const,
          text: "Please configure the webhook retry queue.",
          attachments: [],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: MessageId.make("m-1"),
          threadId: targetThreadId,
          runId: run.id,
          role: "assistant" as const,
          text: "Configured cobalt_retry_backoff with cap 30s and jitter factor 0.25.",
          attachments: [],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: MessageId.make("m-2"),
          threadId: targetThreadId,
          runId: run.id,
          role: "user" as const,
          text: "Looks good, proceed to deploy checklist.",
          attachments: [],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: MessageId.make("m-3"),
          threadId: targetThreadId,
          runId: run.id,
          role: "assistant" as const,
          text: "Running smoke verification on staging.",
          attachments: [],
          createdAt: now,
          updatedAt: now,
        },
        {
          id: MessageId.make("m-4"),
          threadId: targetThreadId,
          runId: run.id,
          role: "assistant" as const,
          text: "Final live tail message confirming staging is green.",
          attachments: [],
          createdAt: now,
          updatedAt: now,
        },
      ];

      const testLayer = OrchestratorMcpService.layer.pipe(
        Layer.provide(
          Layer.effect(
            ThreadManagementService.ThreadManagementService,
            Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
              ThreadManagementService.ThreadManagementService.of({
                ...real,
                getThreadShell: (tid) =>
                  Effect.succeed(tid === parentThreadId ? parentShell : targetShell),
                getRunCount: () => Effect.succeed(1),
                getProjectThreadRecords: (_input, tables) => {
                  const tableNames = tables as ReadonlyArray<string>;
                  return Effect.succeed({
                    thread: targetShell,
                    runs: tableNames.includes("runs") ? [run] : [],
                    providerTurns: [],
                    runtimeRequests: [],
                    contextTransfers: [],
                  } as never);
                },
                getThreadRecords: (tid, tables, opts) => {
                  const tableNames = tables as ReadonlyArray<string>;
                  return Effect.succeed({
                    thread: tid === parentThreadId ? parentShell : targetShell,
                    providerThreads: tableNames.includes("providerThreads")
                      ? [makeProviderThread("pt-live", targetThreadId, "native-live-1")]
                      : [],
                    messages: tableNames.includes("messages")
                      ? opts?.messageIds
                        ? messages.filter((m) => opts.messageIds?.includes(m.id))
                        : messages
                      : [],
                    subagents: [],
                  } as never);
                },
                getTimelinePage: (_tid, pageOpts) => {
                  const slice = rows.slice(-pageOpts.limit);
                  return Effect.succeed({
                    items: slice,
                    totalItems: rows.length,
                    hasMore: false,
                    hasEarlier: slice.length < rows.length,
                  });
                },
              }),
            ),
          ),
        ),
        Layer.provide(
          Layer.mergeAll(
            layerBase,
            ConfigProvider.layer(ConfigProvider.fromUnknown({ T3_THREAD_RECALL_BIN: abstainBin })),
          ),
        ),
      );

      const read = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.flatMap((service) =>
          service.readThread(makeScope(), {
            threadId: targetThreadId,
            query: "cobalt_retry_backoff jitter",
          }),
        ),
        Effect.provide(testLayer),
      );

      expect(read.items).toHaveLength(2);
      expect(read.items.map((item) => item.text)).toEqual([
        "Running smoke verification on staging.",
        "Final live tail message confirming staging is green.",
      ]);
      expect(read.search?.provider).toBe("lexical");
      expect(read.search?.fallbackReason).toBe("external_abstained");
      expect(read.search?.hits[0]?.position).toBe(1);
      expect(read.search?.hits[0]?.snippet).toContain("cobalt_retry_backoff");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("falls back to lexical search when external recall binary exits non-zero", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-query-err-" });
    const failingBin = path.join(tmpDir, "fail-recall.mjs");
    yield* fs.writeFileString(failingBin, `#!/usr/bin/env node\nprocess.exit(1);\n`);
    yield* fs.chmod(failingBin, 0o755);

    const shell = makeShell(targetThreadId);
    const row = makeMessageRow(
      0,
      "m-err",
      "assistant",
      "Rotated quartz_signing_key_v3 after validating certificate expiry.",
    );
    const threadManagement = {
      getThreadShell: () => Effect.succeed(shell),
      getThreadRecords: (_tid: ThreadId, tables: ReadonlyArray<string>) =>
        Effect.succeed({
          providerThreads: tables.includes("providerThreads")
            ? [makeProviderThread("pt-err", targetThreadId, "native-err-1")]
            : [],
          messages: tables.includes("messages")
            ? [
                {
                  id: MessageId.make("m-err"),
                  threadId: targetThreadId,
                  runId: RunId.make("run-1"),
                  role: "assistant" as const,
                  text: "Rotated quartz_signing_key_v3 after validating certificate expiry.",
                  attachments: [],
                  createdAt: now,
                  updatedAt: now,
                },
              ]
            : [],
        }),
      getTimelinePage: () =>
        Effect.succeed({
          items: [row],
          totalItems: 1,
          hasMore: false,
          hasEarlier: false,
        }),
    } as unknown as ThreadManagementService.ThreadManagementService["Service"];

    const res = yield* searchThreadWithFallback(threadManagement, shell, {
      queries: ["quartz_signing_key_v3 certificate"],
      recallBin: failingBin,
    });
    expect(res.provider).toBe("lexical");
    expect(res.fallbackReason).toBe("external_failed");
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]?.snippet).toContain("quartz_signing_key_v3");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "force-kills SIGTERM-ignoring recall binary on timeout and handles oversized or invalid stdout",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-query-resil-" });
      const hangBin = path.join(tmpDir, "hang-recall.mjs");
      const bigBin = path.join(tmpDir, "big-recall.mjs");
      const badJsonBin = path.join(tmpDir, "badjson-recall.mjs");
      yield* fs.writeFileString(
        hangBin,
        `#!/usr/bin/env node\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 60_000);\n`,
      );
      yield* fs.writeFileString(
        bigBin,
        `#!/usr/bin/env node\nprocess.stdout.write("x".repeat(600 * 1024));\n`,
      );
      yield* fs.writeFileString(
        badJsonBin,
        `#!/usr/bin/env node\nprocess.stdout.write("{broken");\n`,
      );
      yield* fs.chmod(hangBin, 0o755);
      yield* fs.chmod(bigBin, 0o755);
      yield* fs.chmod(badJsonBin, 0o755);

      const shell = makeShell(targetThreadId);
      const row = makeMessageRow(
        0,
        "m-resil",
        "assistant",
        "Verified beryllium_timeout_guard fallback recovery.",
      );
      const threadManagement = {
        getThreadShell: () => Effect.succeed(shell),
        getThreadRecords: (_tid: ThreadId, tables: ReadonlyArray<string>) =>
          Effect.succeed({
            providerThreads: tables.includes("providerThreads")
              ? [makeProviderThread("pt-resil", targetThreadId, "native-resil-1")]
              : [],
            messages: [],
          }),
        getTimelinePage: () =>
          Effect.succeed({
            items: [row],
            totalItems: 1,
            hasMore: false,
            hasEarlier: false,
          }),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];

      const timedOut = yield* searchThreadWithFallback(threadManagement, shell, {
        queries: ["beryllium_timeout_guard"],
        recallBin: hangBin,
        timeoutMs: 150,
      });
      expect(timedOut.provider).toBe("lexical");
      expect(timedOut.fallbackReason).toBe("external_timeout");
      expect(timedOut.hits[0]?.snippet).toContain("beryllium_timeout_guard");

      const oversized = yield* searchThreadWithFallback(threadManagement, shell, {
        queries: ["beryllium_timeout_guard"],
        recallBin: bigBin,
      });
      expect(oversized.provider).toBe("lexical");
      expect(oversized.fallbackReason).toBe("external_output_too_large");

      const badJson = yield* searchThreadWithFallback(threadManagement, shell, {
        queries: ["beryllium_timeout_guard"],
        recallBin: badJsonBin,
      });
      expect(badJson.provider).toBe("lexical");
      expect(badJson.fallbackReason).toBe("invalid_external_json");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("omits search when query is absent or pagination cursor is passed", () =>
  Effect.gen(function* () {
    const parentShell = makeShell(parentThreadId);
    const targetShell = makeShell(targetThreadId);
    const run = makeRun(RunId.make("run-1"), targetThreadId);
    const rows = [
      makeMessageRow(0, "m-p0", "user", "First historical message."),
      makeMessageRow(1, "m-p1", "assistant", "Second historical message."),
      makeMessageRow(2, "m-p2", "assistant", "Third live message."),
    ];
    const testLayer = OrchestratorMcpService.layer.pipe(
      Layer.provide(
        Layer.effect(
          ThreadManagementService.ThreadManagementService,
          Effect.map(ThreadManagementService.ThreadManagementService, (real) =>
            ThreadManagementService.ThreadManagementService.of({
              ...real,
              getThreadShell: (tid) =>
                Effect.succeed(tid === parentThreadId ? parentShell : targetShell),
              getRunCount: () => Effect.succeed(1),
              getProjectThreadRecords: (_input, tables) => {
                const tableNames = tables as ReadonlyArray<string>;
                return Effect.succeed({
                  thread: targetShell,
                  runs: tableNames.includes("runs") ? [run] : [],
                  providerTurns: [],
                  runtimeRequests: [],
                  contextTransfers: [],
                } as never);
              },
              getThreadRecords: (tid) =>
                Effect.succeed({
                  thread: tid === parentThreadId ? parentShell : targetShell,
                  providerThreads: [],
                  messages: [],
                  subagents: [],
                } as never),
              getTimelinePage: (_tid, pageOpts) => {
                const slice = rows.slice(-pageOpts.limit);
                return Effect.succeed({
                  items: slice,
                  totalItems: rows.length,
                  hasMore: false,
                  hasEarlier: slice.length < rows.length,
                });
              },
            }),
          ),
        ),
      ),
      Layer.provide(layerBase),
    );

    const noQuery = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
      Effect.flatMap((service) => service.readThread(makeScope(), { threadId: targetThreadId })),
      Effect.provide(testLayer),
    );
    expect(noQuery.search).toBeUndefined();
    expect(noQuery.items).toHaveLength(3);

    const pagedWithQuery = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
      Effect.flatMap((service) =>
        service.readThread(makeScope(), {
          threadId: targetThreadId,
          query: "First historical",
          beforePosition: 2,
        }),
      ),
      Effect.provide(testLayer),
    );
    expect(pagedWithQuery.search).toBeUndefined();
    expect(pagedWithQuery.items).toHaveLength(3);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

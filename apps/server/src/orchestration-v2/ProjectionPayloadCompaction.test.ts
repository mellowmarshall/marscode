import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunAttemptId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  OrchestrationV2ExecutionNodeJson,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { HANDOFF_COMMAND_OUTPUT_CHARS } from "@t3tools/provider-core/server/handoffBudget";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import { createAttachmentId } from "../attachmentStore.ts";
import * as DatabaseMaintenance from "../persistence/DatabaseMaintenance.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import {
  decodeStoredPayloadJson,
  decodeStoredPayloadJsonEffect,
  encodeNodeStoragePayload,
  encodeTurnItemStoragePayload,
  transcriptOutputTextBytes,
} from "./ProjectionPayloadCodec.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const makeTestLayer = () => {
  const database = SqlitePersistence.layerMemory;
  const eventStoreProvided = EventStore.layer.pipe(Layer.provideMerge(database));
  const projectionStoreProvided = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(database),
  );
  const stores = Layer.mergeAll(database, eventStoreProvided, projectionStoreProvided);
  return Layer.mergeAll(
    stores,
    OrchestrationEventStore.layer.pipe(Layer.provide(database)),
    EventSink.layer.pipe(Layer.provide(stores)),
    ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
  );
};

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

function makeThread(threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread {
  return {
    id: threadId,
    projectId: ProjectId.make(`project:${threadId}`),
    title: "Payload compaction test",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const encodeNodeJson = Schema.encodeEffect(Schema.fromJsonString(OrchestrationV2ExecutionNodeJson));

function makeRun(
  threadId: ThreadId,
  runId: RunId,
  rootNodeId: NodeId,
  userMessageId: MessageId,
  now: DateTime.Utc,
): OrchestrationV2Run {
  return {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId,
    rootNodeId,
    activeAttemptId: null,
    status: "completed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  };
}

function makeNode(
  threadId: ThreadId,
  runId: RunId,
  nodeId: NodeId,
  status: OrchestrationV2ExecutionNode["status"],
  fingerprint: string,
  now: DateTime.Utc,
): OrchestrationV2ExecutionNode {
  return {
    id: nodeId,
    threadId,
    runId,
    parentNodeId: null,
    rootNodeId: nodeId,
    kind: "root_turn",
    status,
    countsForRun: true,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: {
      driver: providerDriver,
      nativeId: TrimmedNonEmptyString.make(`native:${nodeId}`),
      strength: "strong",
      fingerprint: TrimmedNonEmptyString.make(fingerprint.trim()),
    },
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: status === "completed" ? now : null,
  };
}

describe("ProjectionPayloadCodec", () => {
  it("compresses settled eligible turn items and nodes losslessly while preserving SQL stubs", () => {
    const bigText = "stdout line output from build command\n".repeat(120);
    const commandJson = JSON.stringify({
      id: "item-cmd",
      type: "command_execution",
      status: "completed",
      input: "Preparing workspace",
      output: bigText,
    });
    const encodedCmd = encodeTurnItemStoragePayload({
      type: "command_execution",
      status: "completed",
      payloadJson: commandJson,
    });
    assert.isNotNull(encodedCmd.payloadZstd);
    assert.isAbove(encodedCmd.savedBytes, 0);
    assert.deepEqual(JSON.parse(encodedCmd.payloadJson), {
      rawBytes: Buffer.byteLength(commandJson, "utf8"),
      input: "Preparing workspace",
    });
    assert.equal(
      decodeStoredPayloadJson({
        payload_json: encodedCmd.payloadJson,
        payload_zstd: encodedCmd.payloadZstd,
      }),
      commandJson,
    );

    const toolJson = JSON.stringify({
      id: "item-tool",
      type: "dynamic_tool",
      status: "completed",
      toolName: "html_render",
      output: {
        htmlRender: { attachmentId: "att-1", html: "<p>chart</p>".repeat(80) },
        [MCP_APP_OUTPUT_KEY]: { uri: "ui://chart" },
        preview_recording_stop: true,
      },
    });
    const encodedTool = encodeTurnItemStoragePayload({
      type: "dynamic_tool",
      status: "completed",
      payloadJson: toolJson,
    });
    assert.isNotNull(encodedTool.payloadZstd);
    const toolStub = JSON.parse(encodedTool.payloadJson) as Record<string, unknown>;
    assert.equal(toolStub.toolName, "html_render");
    assert.equal(toolStub.rawBytes, Buffer.byteLength(toolJson, "utf8"));
    assert.include(encodedTool.payloadJson, "htmlRender");
    assert.include(encodedTool.payloadJson, MCP_APP_OUTPUT_KEY);
    assert.include(encodedTool.payloadJson, "preview_recording_stop");
    assert.equal(
      decodeStoredPayloadJson({
        payload_json: encodedTool.payloadJson,
        payload_zstd: encodedTool.payloadZstd,
      }),
      toolJson,
    );

    const todoJson = JSON.stringify({
      id: "item-todo",
      type: "todo_list",
      status: "completed",
      planId: "plan-123",
      items: Array.from({ length: 40 }, (_, index) => ({
        id: `step-${index}`,
        label: `Complete step ${index} with details`,
        done: true,
      })),
    });
    const encodedTodo = encodeTurnItemStoragePayload({
      type: "todo_list",
      status: "completed",
      payloadJson: todoJson,
    });
    assert.isNotNull(encodedTodo.payloadZstd);
    assert.deepEqual(JSON.parse(encodedTodo.payloadJson), {
      rawBytes: Buffer.byteLength(todoJson, "utf8"),
      planId: "plan-123",
    });
    assert.equal(
      decodeStoredPayloadJson({
        payload_json: encodedTodo.payloadJson,
        payload_zstd: encodedTodo.payloadZstd,
      }),
      todoJson,
    );

    // Non-settled items and excluded types stay uncompressed.
    assert.isNull(
      encodeTurnItemStoragePayload({
        type: "command_execution",
        status: "running",
        payloadJson: commandJson,
      }).payloadZstd,
    );
    assert.isNull(
      encodeTurnItemStoragePayload({
        type: "assistant_message",
        status: "completed",
        payloadJson: JSON.stringify({ text: bigText }),
      }).payloadZstd,
    );
    assert.isNull(
      encodeTurnItemStoragePayload({
        type: "command_execution",
        status: "completed",
        payloadJson: '{"tiny":true}',
      }).payloadZstd,
    );

    // Settled large nodes compress; running nodes stay uncompressed.
    const nodeJson = JSON.stringify({ id: "node-1", title: "step ".repeat(200) });
    const encodedNode = encodeNodeStoragePayload({ status: "completed", payloadJson: nodeJson });
    assert.isNotNull(encodedNode.payloadZstd);
    assert.equal(
      decodeStoredPayloadJson({
        payload_json: encodedNode.payloadJson,
        payload_zstd: encodedNode.payloadZstd,
      }),
      nodeJson,
    );
    assert.isNull(
      encodeNodeStoragePayload({ status: "running", payloadJson: nodeJson }).payloadZstd,
    );

    // Output text byte counter matches nested UTF-8 strings under $.output.
    assert.equal(
      transcriptOutputTextBytes(
        JSON.stringify({
          ignored: "not counted",
          output: { stdout: "héllo", chunks: ["world", 42, { nested: "!" }] },
        }),
      ),
      Buffer.byteLength("héllo", "utf8") + Buffer.byteLength("world", "utf8") + 1,
    );
  });

  it.effect("returns a typed decode error when payload_zstd is corrupted", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        decodeStoredPayloadJsonEffect({
          payload_json: "{}",
          payload_zstd: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
        }),
      );
      assert.equal(error._tag, "ProjectionPayloadDecodeError");
    }),
  );
});

describe("ProjectionPayloadCompaction integration", () => {
  it.effect(
    "writes compressed settled payloads and reads them transparently across ProjectionStore, EventSink, and ThreadFind",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-compressed-roundtrip");
        const runId = RunId.make("run-compressed-1");
        const nodeId = NodeId.make("node-compressed-1");
        const userMessageId = MessageId.make("msg-user-1");
        const assistantMessageId = MessageId.make("msg-assistant-1");
        const thread = makeThread(threadId, now);
        const run = makeRun(threadId, runId, nodeId, userMessageId, now);
        const largeNode = makeNode(
          threadId,
          runId,
          nodeId,
          "completed",
          `Large execution node summary ${"details ".repeat(140)}`,
          now,
        );

        const largeCommandOutput = "PASS test-case-output-line\n".repeat(160);
        const commandItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("item-cmd-1"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          type: "command_execution",
          status: "completed",
          title: "Run test suite",
          input: "Preparing workspace",
          output: largeCommandOutput,
          exitCode: 0,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };
        const chartAttachmentId = createAttachmentId(threadId, ".html")!;
        const htmlRenderOutput = {
          htmlRender: {
            attachmentId: chartAttachmentId,
            title: "Chart",
            height: 320,
          },
          details: `<div>${"row ".repeat(200)}</div>`,
        };
        const dynamicToolItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("item-tool-1"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          type: "dynamic_tool",
          status: "completed",
          title: "html_render",
          toolName: TrimmedNonEmptyString.make("html_render"),
          input: { title: "Chart" },
          output: htmlRenderOutput,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };
        const runningCommandItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("item-cmd-running"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 4,
          type: "command_execution",
          status: "running",
          title: "Live stream",
          input: "echo live",
          output: "live output line\n".repeat(100),
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        };
        const userItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("item-user-1"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "user_message",
          status: "completed",
          title: null,
          messageId: userMessageId,
          text: "Show the chart",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          inputIntent: "turn_start",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };
        const assistantItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("item-assistant-1"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 5,
          type: "assistant_message",
          status: "completed",
          title: null,
          messageId: assistantMessageId,
          text: "",
          streaming: false,
          attachments: [],
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };

        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at
          )
          VALUES (
            ${thread.projectId}, 'Test Project', '/tmp/test-project', '[]',
            ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}
          )
        `;

        const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("ev-thread"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: thread,
          },
          {
            id: EventId.make("ev-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: run,
          },
          {
            id: EventId.make("ev-node"),
            type: "node.updated",
            threadId,
            occurredAt: now,
            payload: largeNode,
          },
          {
            id: EventId.make("ev-user"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: userItem,
          },
          {
            id: EventId.make("ev-cmd"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: commandItem,
          },
          {
            id: EventId.make("ev-tool"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: dynamicToolItem,
          },
          {
            id: EventId.make("ev-running"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: runningCommandItem,
          },
          {
            id: EventId.make("ev-assistant"),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: assistantItem,
          },
        ];
        yield* sink.write({ events });

        // Verify storage state directly in SQLite.
        const storedItems = yield* sql<{
          readonly turn_item_id: string;
          readonly stub_len: number;
          readonly zstd_len: number | null;
        }>`
          SELECT turn_item_id, octet_length(payload_json) AS stub_len, octet_length(payload_zstd) AS zstd_len
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
          ORDER BY ordinal ASC
        `;
        const byId = new Map(storedItems.map((row) => [row.turn_item_id, row]));
        assert.isNull(byId.get(userItem.id)?.zstd_len);
        assert.isNull(byId.get(runningCommandItem.id)?.zstd_len);
        assert.isNull(byId.get(assistantItem.id)?.zstd_len);
        assert.isAbove(byId.get(commandItem.id)?.zstd_len ?? 0, 0);
        assert.isBelow(byId.get(commandItem.id)?.stub_len ?? Infinity, 120);
        assert.isAbove(byId.get(dynamicToolItem.id)?.zstd_len ?? 0, 0);
        assert.isBelow(byId.get(dynamicToolItem.id)?.stub_len ?? Infinity, 140);

        const [storedNode] = yield* sql<{
          readonly stub_len: number;
          readonly zstd_len: number | null;
        }>`
          SELECT octet_length(payload_json) AS stub_len, octet_length(payload_zstd) AS zstd_len
          FROM orchestration_v2_projection_nodes
          WHERE node_id = ${nodeId}
        `;
        assert.isAbove(storedNode?.zstd_len ?? 0, 0);
        assert.isBelow(storedNode?.stub_len ?? Infinity, 40);

        // Verify transparent reads across ProjectionStore APIs.
        assert.isTrue(yield* store.isNodeStored(largeNode));
        const loadedCommand = yield* store.getTurnItem({ threadId, itemId: commandItem.id });
        assert.isNotNull(loadedCommand);
        const expectedCommand: OrchestrationV2TurnItem = {
          ...commandItem,
          ordinal: loadedCommand.ordinal,
        };
        assert.deepEqual(loadedCommand, expectedCommand);
        const loadedTool = yield* store.getTurnItem({ threadId, itemId: dynamicToolItem.id });
        assert.isNotNull(loadedTool);
        const expectedTool: OrchestrationV2TurnItem = {
          ...dynamicToolItem,
          ordinal: loadedTool.ordinal,
        };
        assert.deepEqual(loadedTool, expectedTool);
        const projection = yield* store.getThreadProjection(threadId);
        assert.deepEqual(projection.nodes, [largeNode]);
        assert.deepEqual(
          projection.turnItems.find((item) => item.id === commandItem.id),
          expectedCommand,
        );
        assert.deepEqual(
          projection.turnItems.find((item) => item.id === dynamicToolItem.id),
          expectedTool,
        );

        const timeline = yield* store.getTimelinePage(threadId, { view: "activity", limit: 10 });
        assert.deepEqual(
          timeline.items.find((entry) => entry.item.id === dynamicToolItem.id)?.item,
          expectedTool,
        );

        const turnStartHistory = yield* store.getTurnStartHistory(threadId, [runId]);
        assert.deepEqual(
          turnStartHistory.find((item) => item.id === commandItem.id),
          {
            ...expectedCommand,
            output: expectedCommand.output!.slice(-(HANDOFF_COMMAND_OUTPUT_CHARS + 1)),
          },
        );
        const fullTurnStartOutputChars = yield* store.sumTurnStartHistory(threadId, (item) =>
          item.id === commandItem.id && item.type === "command_execution"
            ? (item.output?.length ?? 0)
            : 0,
        );
        assert.equal(fullTurnStartOutputChars, expectedCommand.output!.length);

        // Attachment discovery still matches compressed htmlRender dynamic_tool rows.
        const attachmentIds = yield* store.getThreadAttachmentIds(threadId);
        assert.include(attachmentIds, chartAttachmentId);

        // Transcript byte floor excludes running commands and respects compressed tool rows above and below the limit.
        const largeCommandBytes = Buffer.byteLength(largeCommandOutput, "utf8");
        assert.equal(yield* store.getTranscriptByteFloor(threadId, 1_000_000), 0);
        assert.isAbove(yield* store.getTranscriptByteFloor(threadId, 100), 100);
        assert.equal(yield* store.getTranscriptByteFloor(threadId, 2_000), largeCommandBytes);
        assert.isAbove(
          yield* store.getTranscriptByteFloor(threadId, largeCommandBytes),
          largeCommandBytes,
        );

        // ThreadFind reads compressed dynamic_tool items for empty-reply runs without failing.
        const searchResult = yield* store.searchThread({
          threadId,
          query: TrimmedNonEmptyString.make("chart"),
        });
        assert.equal(searchResult.totalMatches, 1);

        // EventSink.writeIfTurnItemUnchanged decodes compressed turn items before comparing.
        const updatedCommand: OrchestrationV2TurnItem = {
          ...expectedCommand,
          status: "running",
          completedAt: null,
        };
        const casWrite = yield* sink.writeIfTurnItemUnchanged({
          expected: expectedCommand,
          events: [
            {
              id: EventId.make("ev-cmd-reopen"),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: updatedCommand,
            },
          ],
        });
        assert.isTrue(casWrite.committed);

        // Transitioning back to non-settled resets payload_zstd to NULL.
        const [reopenedRow] = yield* sql<{ readonly zstd_len: number | null }>`
          SELECT octet_length(payload_zstd) AS zstd_len
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${commandItem.id}
        `;
        assert.isNull(reopenedRow?.zstd_len);
        assert.deepEqual(
          yield* store.getTurnItem({ threadId, itemId: commandItem.id }),
          updatedCommand,
        );

        // Compressed threads stay readable in integrity checks.
        assert.deepEqual(yield* store.getUnreadableThreadIds(), []);

        // Corrupt payload_zstd surfaces as ProjectionStoreReadError and unreadable thread.
        yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET payload_zstd = X'deadbeef'
          WHERE turn_item_id = ${dynamicToolItem.id}
        `;
        const readExit = yield* Effect.exit(
          store.getTurnItem({ threadId, itemId: dynamicToolItem.id }),
        );
        assert.isTrue(Exit.isFailure(readExit));
        assert.deepEqual(yield* store.getUnreadableThreadIds(), [threadId]);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "backfills historical uncompressed payloads resumably and skips rows modified concurrently",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-backfill");
        const runId = RunId.make("run-backfill");
        const nodeId = NodeId.make("node-backfill");
        const thread = makeThread(threadId, now);
        const nowIso = DateTime.formatIso(now);

        yield* sink.write({
          events: [
            {
              id: EventId.make("ev-thread-backfill"),
              type: "thread.created",
              threadId,
              providerInstanceId,
              occurredAt: now,
              payload: thread,
            },
          ],
        });

        const historicalNode = makeNode(
          threadId,
          runId,
          nodeId,
          "completed",
          `Historical node ${"payload ".repeat(150)}`,
          now,
        );
        const historicalNodeJson = yield* encodeNodeJson(historicalNode);
        const historicalItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("item-historical-1"),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "command_execution",
          status: "completed",
          title: "Old build",
          input: "pnpm build",
          output: "compiled module cleanly\n".repeat(200),
          exitCode: 0,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };
        const historicalItemJson = yield* ProjectionStore.encodeTurnItemPayload(historicalItem);

        // Insert uncompressed historical rows directly (payload_zstd = NULL).
        yield* sql`
          INSERT INTO orchestration_v2_projection_nodes (
            node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status,
            provider_thread_id, provider_turn_id, started_at, completed_at, payload_json, payload_zstd
          )
          VALUES (
            ${nodeId}, ${threadId}, ${runId}, NULL, ${nodeId}, 'root_turn', 'completed',
            NULL, NULL, ${nowIso}, ${nowIso}, ${historicalNodeJson}, NULL
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output, payload_zstd
          )
          VALUES (
            ${historicalItem.id}, ${threadId}, ${runId}, ${nodeId}, NULL, NULL,
            NULL, 1, 'command_execution', 'completed', ${nowIso}, ${historicalItemJson}, 0, NULL
          )
        `;

        const firstPass = yield* maintenance.compactPayloads();
        assert.equal(firstPass.compactedTurnItemCount, 1);
        assert.equal(firstPass.compactedNodeCount, 1);
        assert.isAbove(firstPass.savedBytes, 2_000);

        // Stored payloads remain byte-for-byte readable after backfill.
        assert.deepEqual(
          yield* store.getTurnItem({ threadId, itemId: historicalItem.id }),
          historicalItem,
        );
        assert.isTrue(yield* store.isNodeStored(historicalNode));

        // Second pass skips already-compacted range cleanly.
        const secondPass = yield* maintenance.compactPayloads();
        assert.equal(secondPass.compactedTurnItemCount, 0);
        assert.equal(secondPass.compactedNodeCount, 0);
        assert.equal(secondPass.savedBytes, 0);

        // Concurrent modification between read and CAS update must not be overwritten.
        const racedItem: OrchestrationV2TurnItem = {
          ...historicalItem,
          id: TurnItemId.make("item-historical-raced"),
          ordinal: 2,
          output: "stale pre-race output line\n".repeat(160),
        };
        const newerItem: OrchestrationV2TurnItem = {
          ...racedItem,
          output: "newer concurrent write output line\n".repeat(160),
        };
        const racedItemJson = yield* ProjectionStore.encodeTurnItemPayload(racedItem);
        const newerItemJson = yield* ProjectionStore.encodeTurnItemPayload(newerItem);
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output, payload_zstd
          )
          VALUES (
            ${racedItem.id}, ${threadId}, ${runId}, ${nodeId}, NULL, NULL,
            NULL, 2, 'command_execution', 'completed', ${nowIso}, ${racedItemJson}, 0, NULL
          )
        `;
        let mutatedBeforeUpdate = false;
        const mutateBeforeUpdate: Statement.Transformer = (statement) => {
          const text = statement.compile()[0];
          if (
            !mutatedBeforeUpdate &&
            text.includes("UPDATE orchestration_v2_projection_turn_items")
          ) {
            mutatedBeforeUpdate = true;
            return sql`
              UPDATE orchestration_v2_projection_turn_items
              SET payload_json = ${newerItemJson}
              WHERE turn_item_id = ${racedItem.id}
            `.pipe(Effect.orDie, Effect.as(statement));
          }
          return Effect.succeed(statement);
        };
        const casPass = yield* maintenance
          .compactPayloads()
          .pipe(Effect.provideService(Statement.CurrentTransformer, mutateBeforeUpdate));
        assert.isTrue(mutatedBeforeUpdate);
        assert.equal(casPass.compactedTurnItemCount, 0);
        assert.deepEqual(yield* store.getTurnItem({ threadId, itemId: racedItem.id }), newerItem);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "stops paging compressed tool rows in getTranscriptByteFloor as soon as limit is exceeded",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-byte-floor-early-exit");
        const runId = RunId.make("run-byte-floor-1");
        const nodeId = NodeId.make("node-byte-floor-1");
        const thread = makeThread(threadId, now);
        const run = makeRun(threadId, runId, nodeId, MessageId.make("msg-byte-floor-1"), now);

        const itemEvents: Array<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make("ev-bf-thread"),
            type: "thread.created",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: thread,
          },
          {
            id: EventId.make("ev-bf-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: run,
          },
        ];
        // Write 80 compressed settled command items (> 2 pages of 32).
        const chunkOutput = "oversized stdout output line\n".repeat(120);
        for (let index = 0; index < 80; index += 1) {
          const item: OrchestrationV2TurnItem = {
            id: TurnItemId.make(`item-bf-${index}`),
            threadId,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: index + 1,
            type: "command_execution",
            status: "completed",
            title: `Cmd ${index}`,
            input: `echo ${index}`,
            output: chunkOutput,
            exitCode: 0,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          };
          itemEvents.push({
            id: EventId.make(`ev-bf-item-${index}`),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: item,
          });
        }
        yield* sink.write({ events: itemEvents });

        let compressedPageQueries = 0;
        const countPageQueries: Statement.Transformer = (statement) => {
          const text = statement.compile()[0];
          if (text.includes("payload_zstd IS NOT NULL") && text.includes("ORDER BY rowid ASC")) {
            compressedPageQueries += 1;
          }
          return Effect.succeed(statement);
        };
        const limit = Buffer.byteLength(chunkOutput, "utf8") * 2;
        const floor = yield* store
          .getTranscriptByteFloor(threadId, limit)
          .pipe(Effect.provideService(Statement.CurrentTransformer, countPageQueries));
        assert.isAbove(floor, limit);
        assert.equal(compressedPageQueries, 1);

        // When the sum is below limit, all pages are scanned and total stays <= limit.
        compressedPageQueries = 0;
        const exactSum = Buffer.byteLength(chunkOutput, "utf8") * 80;
        const generousFloor = yield* store
          .getTranscriptByteFloor(threadId, exactSum + 10_000)
          .pipe(Effect.provideService(Statement.CurrentTransformer, countPageQueries));
        assert.equal(generousFloor, exactSum);
        assert.equal(compressedPageQueries, 3);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("skips compaction cleanly on a pre-117 database without payload_zstd columns", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_items (turn_item_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)`;
      yield* sql`CREATE TABLE orchestration_v2_projection_nodes (node_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL)`;
      const result = yield* maintenance.compactPayloads();
      assert.equal(result.compactedTurnItemCount, 0);
      assert.equal(result.compactedNodeCount, 0);
      assert.equal(result.savedBytes, 0);
    }).pipe(
      Effect.provide(
        ProjectionMaintenance.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
  );

  it.effect(
    "shrinks on-disk SQLite size during offline DatabaseMaintenance.compact without losing records",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-payload-compact-" });
        const dbPath = path.join(baseDir, "userdata", "statev2.sqlite");

        // Migrate database to head.
        yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerFromPath(dbPath)));
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const threadId = ThreadId.make("thread-disk-shrink");
        const sampleItem: OrchestrationV2TurnItem = {
          id: TurnItemId.make("item-disk-0"),
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          type: "command_execution",
          status: "completed",
          title: "Heavy test log",
          input: "vp test",
          output: "PASS packages/server/src/example.test.ts (12ms)\n".repeat(400),
          exitCode: 0,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };

        // Seed 120 uncompressed historical tool outputs (~2.3 MiB raw JSON) with auto_vacuum=NONE.
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`PRAGMA auto_vacuum = NONE`;
          yield* sql`VACUUM`;
          for (let index = 0; index < 120; index += 1) {
            const item: OrchestrationV2TurnItem = {
              ...sampleItem,
              id: TurnItemId.make(`item-disk-${index}`),
              ordinal: index,
            };
            const json = yield* ProjectionStore.encodeTurnItemPayload(item);
            yield* sql`
              INSERT INTO orchestration_v2_projection_turn_items (
                turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
                parent_item_id, ordinal, type, status, updated_at, payload_json, inline_work_output, payload_zstd
              )
              VALUES (
                ${item.id}, ${threadId}, NULL, NULL, NULL, NULL,
                NULL, ${index}, 'command_execution', 'completed', ${nowIso}, ${json}, 0, NULL
              )
            `;
          }
          yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

        const target = yield* maintenance.inspect(dbPath);
        const result = yield* maintenance.compact(dbPath, target);
        // Compressing 120 large tool outputs + VACUUM must shrink the file substantially.
        assert.isBelow(result.afterBytes, result.beforeBytes * 0.5);

        // Every compacted record reads back losslessly through ProjectionStore.
        yield* Effect.gen(function* () {
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const loaded = yield* store.getTurnItem({ threadId, itemId: sampleItem.id });
          assert.deepEqual(loaded, sampleItem);
        }).pipe(
          Effect.provide(
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
            ),
          ),
        );
      }).pipe(
        Effect.provide(DatabaseMaintenance.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );

  it.effect("expires compacted tool output on Zstd-compressed turn items in pruneSteps", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const now = yield* DateTime.now;
      const old = DateTime.subtract(now, { days: 5 });
      const threadId = ThreadId.make("thread-zstd-step-retention");
      const cmdId = TurnItemId.make("item-zstd-cmd");
      const toolId = TurnItemId.make("item-zstd-tool");
      const compactionId = TurnItemId.make("item-zstd-compaction");
      const thread = makeThread(threadId, old);

      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("ev-zstd-ret-thread"),
          type: "thread.created",
          threadId,
          providerInstanceId,
          occurredAt: old,
          payload: thread,
        },
        {
          id: EventId.make("ev-zstd-ret-cmd"),
          type: "turn-item.updated",
          threadId,
          occurredAt: old,
          payload: {
            id: cmdId,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "command_execution",
            status: "completed",
            title: "Large command",
            input: "vp test",
            output: "stdout line output from build command\n".repeat(400),
            exitCode: 0,
            startedAt: old,
            completedAt: old,
            updatedAt: old,
          },
        },
        {
          id: EventId.make("ev-zstd-ret-tool"),
          type: "turn-item.updated",
          threadId,
          occurredAt: old,
          payload: {
            id: toolId,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            type: "dynamic_tool",
            status: "completed",
            title: "Large read",
            toolName: "read_file",
            input: { path: "big.txt" },
            output: { content: "x".repeat(12_000) },
            startedAt: old,
            completedAt: old,
            updatedAt: old,
          },
        },
        {
          id: EventId.make("ev-zstd-ret-compaction"),
          type: "turn-item.updated",
          threadId,
          occurredAt: old,
          payload: {
            id: compactionId,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 3,
            type: "compaction",
            status: "completed",
            title: "Compacted",
            driver: providerDriver,
            startedAt: old,
            completedAt: old,
            updatedAt: old,
          },
        },
      ];
      yield* sink.write({ events });

      const beforeRows = yield* sql<{
        readonly turn_item_id: string;
        readonly has_zstd: number;
      }>`
        SELECT turn_item_id, CASE WHEN payload_zstd IS NOT NULL THEN 1 ELSE 0 END AS has_zstd
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id IN (${cmdId}, ${toolId})
        ORDER BY turn_item_id
      `;
      assert.deepEqual(beforeRows, [
        { turn_item_id: cmdId, has_zstd: 1 },
        { turn_item_id: toolId, has_zstd: 1 },
      ]);

      const pruned = yield* maintenance.pruneSteps();
      assert.equal(pruned.expiredOutputCount, 2);

      const expiredCmd = yield* store.getTurnItem({ threadId, itemId: cmdId });
      assert.isNotNull(expiredCmd);
      assert.equal(expiredCmd.type, "command_execution");
      if (expiredCmd.type === "command_execution") {
        assert.isDefined(expiredCmd.output);
        assert.isAtMost(expiredCmd.output.length, HANDOFF_COMMAND_OUTPUT_CHARS + 128);
      }

      const expiredTool = yield* store.getTurnItem({ threadId, itemId: toolId });
      assert.isNotNull(expiredTool);
      assert.equal(expiredTool.type, "dynamic_tool");
      if (expiredTool.type === "dynamic_tool") {
        assert.isTrue(expiredTool.outputExpired);
      }
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "compresses settled items across single-event write, writeIfRunCurrent, and provider batch, and deduplicates compressed nodes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread-zstd-write-paths");
        const runId = RunId.make("run-zstd-write-paths");
        const attemptId = RunAttemptId.make("attempt-zstd-write-paths");
        const nodeId = NodeId.make("node-zstd-write-paths");
        const userMessageId = MessageId.make("msg-zstd-write-paths");
        const thread = makeThread(threadId, now);
        const runningRun: OrchestrationV2Run = {
          ...makeRun(threadId, runId, nodeId, userMessageId, now),
          activeAttemptId: attemptId,
          status: "running",
          completedAt: null,
        };
        const largeNode = makeNode(
          threadId,
          runId,
          nodeId,
          "completed",
          `Settled node ${"summary-".repeat(120)}`,
          now,
        );

        yield* sink.write({
          events: [
            {
              id: EventId.make("ev-zp-thread"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: thread,
            },
            {
              id: EventId.make("ev-zp-run"),
              type: "run.created",
              threadId,
              occurredAt: now,
              payload: runningRun,
            },
          ],
        });

        const firstNodeWrite = yield* sink.write({
          events: [
            {
              id: EventId.make("ev-zp-node-1"),
              type: "node.updated",
              threadId,
              occurredAt: now,
              payload: largeNode,
            },
          ],
          skipUnchangedNode: true,
        });
        assert.equal(firstNodeWrite.length, 1);

        const duplicateNodeWrite = yield* sink.write({
          events: [
            {
              id: EventId.make("ev-zp-node-2"),
              type: "node.updated",
              threadId,
              occurredAt: now,
              payload: largeNode,
            },
          ],
          skipUnchangedNode: true,
        });
        assert.equal(duplicateNodeWrite.length, 0);

        const singleToolId = TurnItemId.make("item-zp-single-tool");
        const singleToolOutput = { text: "single-write-payload-".repeat(100) };
        const singleToolItem: OrchestrationV2TurnItem = {
          id: singleToolId,
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          type: "dynamic_tool",
          status: "completed",
          title: "Single write tool",
          toolName: "read_file",
          input: { path: "single.ts" },
          output: singleToolOutput,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        };
        const singleStored = yield* sink.write({
          events: [
            {
              id: EventId.make("ev-zp-single-tool"),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: singleToolItem,
            },
          ],
        });
        const singleAllocatedOrdinal =
          singleStored[0]?.event.type === "turn-item.updated"
            ? singleStored[0].event.payload.ordinal
            : -1;
        assert.isAbove(singleAllocatedOrdinal, 0);

        const runCurrentCmdId = TurnItemId.make("item-zp-run-current-cmd");
        const runCurrentOutput = "run-current-line\n".repeat(120);
        const runCurrentRes = yield* sink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "running",
          events: [
            {
              id: EventId.make("ev-zp-run-current-cmd"),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: runCurrentCmdId,
                threadId,
                runId,
                nodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                type: "command_execution",
                status: "completed",
                title: "Run current command",
                input: "echo current",
                output: runCurrentOutput,
                exitCode: 0,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        assert.isTrue(runCurrentRes.committed);
        const runCurrentAllocatedOrdinal =
          runCurrentRes.storedEvents[0]?.event.type === "turn-item.updated"
            ? runCurrentRes.storedEvents[0].event.payload.ordinal
            : -1;
        assert.isAbove(runCurrentAllocatedOrdinal, singleAllocatedOrdinal);

        const batchCmdId = TurnItemId.make("item-zp-batch-cmd");
        const batchOutput = "provider-batch-line\n".repeat(120);
        yield* sink.withProviderBatch(
          sink.write({
            events: [
              {
                id: EventId.make("ev-zp-batch-cmd"),
                type: "turn-item.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: batchCmdId,
                  threadId,
                  runId,
                  nodeId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 0,
                  type: "command_execution",
                  status: "completed",
                  title: "Provider batch command",
                  input: "echo batch",
                  output: batchOutput,
                  exitCode: 0,
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          }),
        );

        const storedRows = yield* sql<{
          readonly turn_item_id: string;
          readonly ordinal: number;
          readonly has_zstd: number;
        }>`
          SELECT turn_item_id, ordinal, CASE WHEN payload_zstd IS NOT NULL THEN 1 ELSE 0 END AS has_zstd
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id IN (${singleToolId}, ${runCurrentCmdId}, ${batchCmdId})
          ORDER BY ordinal ASC
        `;
        assert.deepEqual(
          storedRows.map((row) => ({ id: row.turn_item_id, has_zstd: row.has_zstd })),
          [
            { id: singleToolId, has_zstd: 1 },
            { id: runCurrentCmdId, has_zstd: 1 },
            { id: batchCmdId, has_zstd: 1 },
          ],
        );

        const decodedSingle = yield* store.getTurnItem({ threadId, itemId: singleToolId });
        assert.isNotNull(decodedSingle);
        assert.equal(decodedSingle.ordinal, singleAllocatedOrdinal);
        if (decodedSingle.type === "dynamic_tool") {
          assert.deepEqual(decodedSingle.output, singleToolOutput);
        }

        const decodedCurrent = yield* store.getTurnItem({ threadId, itemId: runCurrentCmdId });
        assert.isNotNull(decodedCurrent);
        assert.equal(decodedCurrent.ordinal, runCurrentAllocatedOrdinal);
        if (decodedCurrent.type === "command_execution") {
          assert.equal(decodedCurrent.output, runCurrentOutput);
        }

        const decodedBatch = yield* store.getTurnItem({ threadId, itemId: batchCmdId });
        assert.isNotNull(decodedBatch);
        if (decodedBatch.type === "command_execution") {
          assert.equal(decodedBatch.output, batchOutput);
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );
});

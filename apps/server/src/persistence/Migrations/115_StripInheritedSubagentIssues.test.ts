import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2AppThreadJson } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectionReplay from "../../../testkit/ProjectionReplay.ts";
import { runMigrations } from "../Migrations.ts";

const decodeThread = Schema.decodeSync(Schema.fromJsonString(OrchestrationV2AppThreadJson));
const parentCreatedAt = "2026-11-30T04:00:00.000Z";
const inheritedLinkedAt = "2026-12-01T10:00:00.000Z";
const childCreatedAt = "2026-12-05T12:00:00.000Z";
const ownLinkedAt = "2026-12-05T12:05:00.000Z";
const settledAt = "2026-12-05T12:10:00.000Z";

const makeIssue = (key: string, linkedAt: string) => ({
  tracker: "github" as const,
  host: "github.com",
  scope: "example/repo",
  key,
  projectId: "project-1",
  url: `https://github.com/example/repo/issues/${key}`,
  source: "agent" as const,
  linkedAt,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
});

const makeThread = (
  id: string,
  options: {
    readonly relationshipToParent: "subagent" | "fork" | null;
    readonly createdAt: string;
    readonly updatedAt?: string;
    readonly issues?: ReadonlyArray<ReturnType<typeof makeIssue>>;
  },
) => ({
  id,
  projectId: "project-1",
  title: id,
  providerInstanceId: "codex",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: options.relationshipToParent === "subagent" ? "agent" : "user",
  creationSource: options.relationshipToParent === "subagent" ? "mcp" : "web",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    parentThreadId: options.relationshipToParent === null ? null : "root-parent",
    relationshipToParent: options.relationshipToParent,
    rootThreadId: options.relationshipToParent === null ? id : "root-parent",
  },
  forkedFrom:
    options.relationshipToParent === "subagent"
      ? { type: "node", nodeId: `node:${id}` }
      : options.relationshipToParent === "fork"
        ? { type: "run", threadId: "root-parent", runId: "run:1" }
        : null,
  createdAt: options.createdAt,
  updatedAt: options.updatedAt ?? options.createdAt,
  archivedAt: null,
  deletedAt: null,
  ...(options.issues === undefined ? {} : { issues: options.issues }),
});

const layer = it.layer(
  ProjectionReplay.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ).pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
    ),
  ),
);

layer("115_StripInheritedSubagentIssues", (it) => {
  it.effect(
    "strips inherited subagent issue links in projections and events while preserving own links and non-subagent threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 114 });

        const inheritedIssue = makeIssue("101", inheritedLinkedAt);
        const ownIssue = makeIssue("202", ownLinkedAt);
        const rootThread = makeThread("root-parent", {
          relationshipToParent: null,
          createdAt: parentCreatedAt,
          issues: [inheritedIssue],
        });
        const forkThread = makeThread("manual-fork", {
          relationshipToParent: "fork",
          createdAt: childCreatedAt,
          issues: [inheritedIssue],
        });
        const subagentInheritedOnly = makeThread("subagent-inherited", {
          relationshipToParent: "subagent",
          createdAt: childCreatedAt,
          issues: [inheritedIssue],
        });
        const subagentWithOwnCreated = makeThread("subagent-own", {
          relationshipToParent: "subagent",
          createdAt: childCreatedAt,
          issues: [inheritedIssue],
        });
        const subagentWithOwnProjected = makeThread("subagent-own", {
          relationshipToParent: "subagent",
          createdAt: childCreatedAt,
          updatedAt: settledAt,
          issues: [inheritedIssue, ownIssue],
        });
        const subagentEventOnlyCreated = makeThread("subagent-unlinked-later", {
          relationshipToParent: "subagent",
          createdAt: childCreatedAt,
          issues: [inheritedIssue],
        });
        const subagentEventOnlyProjected = makeThread("subagent-unlinked-later", {
          relationshipToParent: "subagent",
          createdAt: childCreatedAt,
          updatedAt: settledAt,
        });
        const pagedSubagents = Array.from({ length: 501 }, (_, index) =>
          makeThread(`subagent-page-${String(index).padStart(3, "0")}`, {
            relationshipToParent: "subagent",
            createdAt: childCreatedAt,
            issues: [inheritedIssue],
          }),
        );

        const projectionFixtures = [
          rootThread,
          forkThread,
          subagentInheritedOnly,
          subagentWithOwnProjected,
          subagentEventOnlyProjected,
          ...pagedSubagents,
        ];
        for (const fixture of projectionFixtures) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json
            ) VALUES (
              ${fixture.id}, 'project-1', ${fixture.title}, 'codex', 'full-access', 'default',
              ${fixture.createdAt}, ${fixture.updatedAt}, ${JSON.stringify(fixture)}
            )
          `;
        }

        const createdEventFixtures = [
          rootThread,
          forkThread,
          subagentInheritedOnly,
          subagentWithOwnCreated,
          subagentEventOnlyCreated,
          ...pagedSubagents,
        ];
        for (const fixture of createdEventFixtures) {
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              ${`event:created:${fixture.id}`}, 'thread', ${fixture.id}, 0, 'thread.created',
              ${fixture.createdAt}, 'agent', ${JSON.stringify(fixture)}, '{}', 2
            )
          `;
        }
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            'event:meta:subagent-own', 'thread', 'subagent-own', 1, 'thread.metadata-updated',
            ${ownLinkedAt}, 'agent', ${JSON.stringify(subagentWithOwnProjected)}, '{}', 2
          )
        `;
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            'event:settled:subagent-inherited', 'thread', 'subagent-inherited', 1, 'thread.settled',
            ${settledAt}, 'agent', ${JSON.stringify({ ...subagentInheritedOnly, updatedAt: settledAt })}, '{}', 2
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            'damaged', 'project-1', 'damaged', 'codex', 'full-access', 'default',
            ${childCreatedAt}, ${childCreatedAt}, '{not json'
          )
        `;
        const v1Payload = JSON.stringify({
          lineage: { relationshipToParent: "subagent" },
          issues: [inheritedIssue],
        });
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            'event:v1-subagent', 'thread', 'v1-thread', 0, 'thread.created',
            ${childCreatedAt}, 'agent', ${v1Payload}, '{}', 1
          )
        `;

        yield* runMigrations();

        const readProjected = (threadId: string) =>
          sql<{ readonly payload_json: string }>`
            SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
          `.pipe(Effect.map((rows) => decodeThread(rows[0]!.payload_json)));

        assert.deepStrictEqual(
          (yield* readProjected("root-parent")).issues?.map((issue) => issue.key),
          ["101"],
        );
        assert.deepStrictEqual(
          (yield* readProjected("manual-fork")).issues?.map((issue) => issue.key),
          ["101"],
        );
        assert.isUndefined((yield* readProjected("subagent-inherited")).issues);
        assert.deepStrictEqual(
          (yield* readProjected("subagent-own")).issues?.map((issue) => issue.key),
          ["202"],
        );
        assert.isUndefined((yield* readProjected("subagent-page-000")).issues);
        assert.isUndefined((yield* readProjected("subagent-page-500")).issues);

        const damaged = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = 'damaged'
        `;
        assert.strictEqual(damaged[0]?.payload_json, "{not json");

        const v1Event = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_events WHERE event_id = 'event:v1-subagent'
        `;
        assert.strictEqual(v1Event[0]?.payload_json, v1Payload);

        const eventOnlyCreated = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_events WHERE event_id = 'event:created:subagent-unlinked-later'
        `;
        assert.isUndefined(decodeThread(eventOnlyCreated[0]!.payload_json).issues);

        const settledEvent = yield* sql<{ readonly payload_json: string }>`
          SELECT payload_json FROM orchestration_events WHERE event_id = 'event:settled:subagent-inherited'
        `;
        assert.isUndefined(decodeThread(settledEvent[0]!.payload_json).issues);

        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = 'damaged'`;
        yield* sql`DELETE FROM orchestration_events WHERE event_id = 'event:v1-subagent'`;
        assert.deepStrictEqual(yield* runMigrations(), []);

        const replay = yield* ProjectionReplay.ProjectionReplay;
        assert.isTrue((yield* replay.rebuild).valid);

        const store = yield* ProjectionStore.ProjectionStoreV2;
        assert.deepStrictEqual(
          (yield* store.getThread(ThreadId.make("root-parent"))).issues?.map((i) => i.key),
          ["101"],
        );
        assert.deepStrictEqual(
          (yield* store.getThread(ThreadId.make("manual-fork"))).issues?.map((i) => i.key),
          ["101"],
        );
        assert.isUndefined((yield* store.getThread(ThreadId.make("subagent-inherited"))).issues);
        assert.deepStrictEqual(
          (yield* store.getThread(ThreadId.make("subagent-own"))).issues?.map((i) => i.key),
          ["202"],
        );
        assert.isUndefined((yield* store.getThread(ThreadId.make("subagent-page-500"))).issues);
      }),
  );
});

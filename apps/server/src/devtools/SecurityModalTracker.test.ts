import {
  EventId,
  NodeId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SecurityModalEvents from "../persistence/SecurityModalEvents.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import {
  handleGuardBrokerModalEvent,
  handleOrchestrationModalEvent,
} from "./SecurityModalTracker.ts";

const testLayer = SecurityModalEvents.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const T0 = DateTime.makeUnsafe("2026-11-28T19:00:00.000Z");
const T1 = DateTime.makeUnsafe("2026-11-28T19:00:10.000Z");

describe("SecurityModalTracker (#57)", () => {
  it.effect("records guard broker and orchestration modal lifecycles without leaking secrets", () =>
    Effect.gen(function* () {
      const repo = yield* SecurityModalEvents.SecurityModalEventsRepository;
      const sql = yield* SqlClient.SqlClient;
      const nowIso = () => "2026-11-28T19:00:10.000Z";
      const threadProjects = new Map<string, string>();

      // Record thread.created so projectId propagates into modal events.
      yield* handleOrchestrationModalEvent(
        repo,
        {
          sequence: 0,
          eventId: EventId.make("ev-0"),
          threadId: ThreadId.make("thread-a"),
          occurredAt: T0,
          type: "thread.created",
          payload: { projectId: ProjectId.make("proj-alpha") },
        } as unknown as OrchestrationV2DomainEvent,
        nowIso,
        threadProjects,
      );

      // 1. GuardBroker pending_added -> pending_resolved
      yield* handleGuardBrokerModalEvent(
        repo,
        {
          type: "pending_added",
          request: {
            requestId: "g-1",
            guard: "git",
            command: ["curl", "--token", "secret_abc_123", "https://example.com"],
            cwd: "/workspace/demo",
            threadId: "thread-a",
            pid: 123,
            argvSha256: "a".repeat(64),
            refusal: "blocked",
            proposedReason: "deploy",
            session: "sess-a",
            createdAt: "2026-11-28T19:00:00.000Z",
            expiresAt: "2026-11-28T19:05:00.000Z",
          },
        },
        nowIso,
        threadProjects,
      );
      yield* handleGuardBrokerModalEvent(
        repo,
        { type: "pending_resolved", requestId: "g-1", decision: "approved" },
        nowIso,
        threadProjects,
      );

      // 2. Orchestration secret_request pending -> saved (fields only, never values)
      const secretPending = {
        sequence: 1,
        eventId: EventId.make("ev-1"),
        threadId: ThreadId.make("thread-a"),
        occurredAt: T0,
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("item-secret-1"),
          threadId: ThreadId.make("thread-a"),
          runId: null,
          nodeId: null,
          providerTurnId: null,
          ordinal: 1,
          startedAt: T0,
          updatedAt: T0,
          type: "secret_request",
          label: "https://auth.example.com/callback?code=label_code_111",
          reason: "Login with password=my_pw_999 and curl --cookie sid=reason_cookie_leak_33",
          delivery: "file",
          fields: [
            { name: "username", label: "Username" },
            { name: "password", label: "Password" },
            { name: "https://evil.example/?code=field_code_222", label: "Bad" },
          ],
          secretStatus: "pending",
        },
      } as unknown as OrchestrationV2DomainEvent;
      const secretAnswered = {
        ...secretPending,
        sequence: 2,
        eventId: EventId.make("ev-2"),
        occurredAt: T1,
        payload: {
          ...(secretPending as { readonly payload: Record<string, unknown> }).payload,
          updatedAt: T1,
          secretStatus: "saved",
        },
      } as unknown as OrchestrationV2DomainEvent;

      yield* handleOrchestrationModalEvent(repo, secretPending, nowIso, threadProjects);
      yield* handleOrchestrationModalEvent(repo, secretAnswered, nowIso, threadProjects);

      // 3. Provider command approval prompts carrying inline/quoted secrets must never persist raw prompt text.
      const leakyPrompts = [
        "bash -lc 'mysql -pHunter2 db'",
        "Run command: sshpass -p s3cr3t ssh host",
        'PGPASSWORD="two words" psql',
        "export PASSWORD='abc def'",
      ];
      for (let i = 0; i < leakyPrompts.length; i += 1) {
        const reqId = RuntimeRequestId.make(`rt-app-${i + 1}`);
        yield* handleOrchestrationModalEvent(
          repo,
          {
            sequence: 10 + i * 2,
            eventId: EventId.make(`ev-app-${i}`),
            threadId: ThreadId.make("thread-a"),
            occurredAt: T0,
            type: "turn-item.updated",
            payload: {
              id: TurnItemId.make(`item-app-${i + 1}`),
              threadId: ThreadId.make("thread-a"),
              runId: null,
              nodeId: NodeId.make("node-1"),
              providerTurnId: null,
              ordinal: 10 + i,
              startedAt: T0,
              updatedAt: T0,
              type: "approval_request",
              requestId: reqId,
              requestKind: "command",
              appName: "codex",
              prompt: leakyPrompts[i]!,
            },
          } as unknown as OrchestrationV2DomainEvent,
          nowIso,
          threadProjects,
        );
        yield* handleOrchestrationModalEvent(
          repo,
          {
            sequence: 11 + i * 2,
            eventId: EventId.make(`ev-res-${i}`),
            threadId: ThreadId.make("thread-a"),
            occurredAt: T1,
            type: "runtime-request.updated",
            payload: {
              id: reqId,
              nodeId: NodeId.make("node-1"),
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "command",
              status: "resolved",
              responseCapability: { type: "message" },
              createdAt: T0,
              resolvedAt: T1,
              decision: "decline",
            },
          } as unknown as OrchestrationV2DomainEvent,
          nowIso,
          threadProjects,
        );
      }

      // 4. Guard command with --cookie, -b, Cookie header, and --pass stores only executable name.
      const cookieVal = ["sid", "cookie_leak_42"].join("=");
      yield* handleGuardBrokerModalEvent(
        repo,
        {
          type: "pending_added",
          request: {
            requestId: "g-cookie",
            guard: "network",
            argvSha256: "sha-cookie",
            command: [
              "/usr/bin/curl",
              "--cookie",
              cookieVal,
              "-b",
              "csrf_leak_99",
              "--pass",
              "key_passphrase_88",
              "-H",
              "Cookie: session_leak_77",
              "https://api.example.com",
            ],
            cwd: "/data/Dev/marscode",
            refusal: "blocked",
            proposedReason: "fetch",
            threadId: "thread-a",
            session: "sess-1",
            pid: 1235,
            createdAt: "2026-11-28T19:03:00.000Z",
            expiresAt: "2026-11-28T19:04:00.000Z",
          },
        },
        nowIso,
        threadProjects,
      );

      // 5. MCP elicitation approval resolved with acceptAlways -> recorded as approved.
      const mcpReqId = RuntimeRequestId.make("rt-mcp-1");
      yield* handleOrchestrationModalEvent(
        repo,
        {
          sequence: 20,
          eventId: EventId.make("ev-mcp-req"),
          threadId: ThreadId.make("thread-a"),
          occurredAt: T0,
          type: "turn-item.updated",
          payload: {
            id: TurnItemId.make("item-mcp-1"),
            threadId: ThreadId.make("thread-a"),
            runId: null,
            nodeId: NodeId.make("node-1"),
            providerTurnId: null,
            ordinal: 20,
            startedAt: T0,
            updatedAt: T0,
            type: "approval_request",
            requestId: mcpReqId,
            requestKind: "mcp-elicitation",
            appName: "Sign in at https://auth.example.com/callback?code=appname_code_444",
            prompt: "Sign in at https://auth.example.com/callback?code=oauth_code_555",
            reason: "Approve MCP tool request",
          },
        } as unknown as OrchestrationV2DomainEvent,
        nowIso,
        threadProjects,
      );
      yield* handleOrchestrationModalEvent(
        repo,
        {
          sequence: 21,
          eventId: EventId.make("ev-mcp-res"),
          threadId: ThreadId.make("thread-a"),
          occurredAt: T1,
          type: "runtime-request.updated",
          payload: {
            id: mcpReqId,
            nodeId: NodeId.make("node-1"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "mcp-elicitation",
            status: "resolved",
            responseCapability: { type: "message" },
            createdAt: T0,
            resolvedAt: T1,
            decision: "acceptAlways",
          },
        } as unknown as OrchestrationV2DomainEvent,
        nowIso,
        threadProjects,
      );

      const rollup = yield* repo.getRollup({
        windowHours: 24,
        nowMs: Date.parse("2026-11-28T20:00:00.000Z"),
      });
      const rows = yield* sql<{
        readonly event_key: string;
        readonly source_key: string;
        readonly summary: string;
        readonly field_names_json: string;
        readonly project_id: string;
        readonly outcome: string;
      }>`SELECT event_key, source_key, summary, field_names_json, project_id, outcome FROM security_modal_events`;

      assert.strictEqual(rollup.total, 8);
      const serialized = JSON.stringify({ rollup, rows });
      for (const secret of [
        "secret_abc_123",
        "my_pw_999",
        "Hunter2",
        "s3cr3t",
        "two words",
        "abc def",
        "cookie_leak_42",
        "csrf_leak_99",
        "key_passphrase_88",
        "session_leak_77",
        "oauth_code_555",
        "reason_cookie_leak_33",
        "label_code_111",
        "field_code_222",
        "appname_code_444",
      ]) {
        assert.isFalse(serialized.includes(secret), `Secret leaked: ${secret}`);
      }

      const guardCookieRow = rows.find((r) => r.event_key === "guard:g-cookie");
      assert.strictEqual(guardCookieRow?.summary, "curl");

      const guardRow = rows.find((r) => r.event_key === "guard:g-1");
      assert.strictEqual(guardRow?.outcome, "approved");
      assert.strictEqual(guardRow?.project_id, "proj-alpha");

      const secretRow = rows.find((r) => r.event_key === "secret:item-secret-1");
      assert.strictEqual(secretRow?.source_key, "file");
      assert.strictEqual(secretRow?.outcome, "submitted");
      assert.strictEqual(secretRow?.summary, "username, password");
      assert.strictEqual(secretRow?.field_names_json, '["username","password"]');
      assert.strictEqual(secretRow?.project_id, "proj-alpha");

      const approvalRow = rows.find((r) => r.event_key === "approval:rt-app-1");
      assert.strictEqual(approvalRow?.source_key, "command");
      assert.strictEqual(approvalRow?.summary, "");
      assert.strictEqual(approvalRow?.outcome, "denied");
      assert.strictEqual(approvalRow?.project_id, "proj-alpha");

      const mcpRow = rows.find((r) => r.event_key === "approval:rt-mcp-1");
      assert.strictEqual(mcpRow?.source_key, "mcp-elicitation");
      assert.strictEqual(mcpRow?.summary, "");
      assert.strictEqual(mcpRow?.outcome, "approved");
      assert.strictEqual(mcpRow?.project_id, "proj-alpha");
    }).pipe(Effect.provide(testLayer)),
  );
});

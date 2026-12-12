import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SecurityModalEvents from "./SecurityModalEvents.ts";
import { sanitizeModalCommand } from "./SecurityModalRollup.ts";
import * as Sqlite from "./Sqlite.ts";

const testLayer = SecurityModalEvents.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));

describe("SecurityModalEventsRepository (#57)", () => {
  it.effect(
    "records guard, secret, and provider approval modals, strictly redacts secrets, and builds rollups",
    () =>
      Effect.gen(function* () {
        const repo = yield* SecurityModalEvents.SecurityModalEventsRepository;
        const sql = yield* SqlClient.SqlClient;
        const nowMs = Date.parse("2026-11-28T20:00:00.000Z");

        // 1. Guard modal with credential-bearing curl argv: secret values must never hit SQLite.
        yield* repo.recordRequested({
          eventKey: "guard:req-1",
          modalKind: "guard",
          sourceKey: "network",
          bundleKind: "command",
          summary: sanitizeModalCommand([
            "curl",
            "-H",
            "Authorization: Bearer super_secret_tok_999",
            "https://alice:hunter2@api.example.com/v1?api_key=leak_key_123",
          ]),
          repoOrCwd: "/workspace/sample",
          threadId: "thread-noisy",
          projectId: "proj-1",
          sessionId: "sess-1",
          requestedAt: "2026-11-28T18:00:00.000Z",
        });
        yield* repo.recordResolved({
          eventKey: "guard:req-1",
          modalKind: "guard",
          resolvedAt: "2026-11-28T18:00:05.000Z",
          outcome: "approved",
        });

        // Second identical guard trigger on the same thread creates a repeat streak.
        yield* repo.recordRequested({
          eventKey: "guard:req-2",
          modalKind: "guard",
          sourceKey: "network",
          bundleKind: "command",
          summary: "curl https://api.example.com/v2",
          threadId: "thread-noisy",
          sessionId: "sess-1",
          requestedAt: "2026-11-28T19:00:00.000Z",
        });
        yield* repo.recordResolved({
          eventKey: "guard:req-2",
          modalKind: "guard",
          resolvedAt: "2026-11-28T19:00:15.000Z",
          outcome: "denied",
        });

        // 2. Secret prompt: stores only field names and redacted reason, never values.
        const rawTokenValue = ["raw", "secret", "val", "456"].join("_");
        const tokenKey = "token";
        yield* repo.recordRequested({
          eventKey: "secret:item-1",
          modalKind: "secret",
          sourceKey: "NPM_TOKEN",
          bundleKind: "file",
          summary: `Publish package using ${tokenKey}=${rawTokenValue} and Bearer another_secret_789`,
          fieldNames: ["email", "password"],
          threadId: "thread-2",
          requestedAt: "2026-11-28T19:10:00.000Z",
        });
        yield* repo.recordResolved({
          eventKey: "secret:item-1",
          modalKind: "secret",
          resolvedAt: "2026-11-28T19:10:08.000Z",
          outcome: "submitted",
        });

        // 3. Provider approval: specific appName:kind preserved when runtime-request updates arrive.
        yield* repo.recordRequested({
          eventKey: "approval:rt-1",
          modalKind: "provider_approval",
          sourceKey: "github:mcp",
          bundleKind: "mcp",
          summary: "Create release tag",
          threadId: "thread-3",
          requestedAt: "2026-11-28T19:30:00.000Z",
        });
        yield* repo.recordRequested({
          eventKey: "approval:rt-1",
          modalKind: "provider_approval",
          sourceKey: "mcp",
          bundleKind: "mcp",
          threadId: "thread-3",
          requestedAt: "2026-11-28T19:30:00.000Z",
        });
        yield* repo.recordResolved({
          eventKey: "approval:rt-1",
          modalKind: "provider_approval",
          resolvedAt: "2026-11-28T19:35:00.000Z",
          outcome: "timeout",
        });

        // 4. Old event outside 24h window.
        yield* repo.recordResolved({
          eventKey: "guard:old-1",
          modalKind: "guard",
          sourceKey: "git",
          bundleKind: "command",
          summary: "git push --force",
          requestedAt: "2026-11-20T10:00:00.000Z",
          resolvedAt: "2026-11-20T10:00:02.000Z",
          outcome: "approved",
        });

        // Verify zero raw secrets exist anywhere in SQLite rows.
        const rawRows = yield* sql<{ readonly summary: string; readonly field_names_json: string }>`
          SELECT summary, field_names_json FROM security_modal_events
        `;
        const serialized = JSON.stringify(rawRows);
        for (const forbidden of [
          "super_secret_tok_999",
          "hunter2",
          "leak_key_123",
          "raw_secret_val_456",
          "another_secret_789",
        ]) {
          assert.isFalse(serialized.includes(forbidden), `Secret leaked into SQLite: ${forbidden}`);
        }

        // Verify 24h rollup excludes the 8-day-old event.
        const rollup24h = yield* repo.getRollup({ windowHours: 24, nowMs });
        assert.strictEqual(rollup24h.total, 4);
        assert.strictEqual(rollup24h.truncated, false);
        const guardKind = rollup24h.byKind.find((k) => k.modalKind === "guard")!;
        assert.strictEqual(guardKind.total, 2);
        assert.strictEqual(guardKind.approved, 1);
        assert.strictEqual(guardKind.denied, 1);
        assert.strictEqual(guardKind.avgResponseMs, 10_000);

        const secretKind = rollup24h.byKind.find((k) => k.modalKind === "secret")!;
        assert.strictEqual(secretKind.total, 1);
        assert.strictEqual(secretKind.submitted, 1);

        const providerKind = rollup24h.byKind.find((k) => k.modalKind === "provider_approval")!;
        assert.strictEqual(providerKind.total, 1);
        assert.strictEqual(providerKind.timeout, 1);

        // Top trigger is guard/network with count 2; specific sourceKey github:mcp is preserved.
        assert.strictEqual(rollup24h.topTriggers[0]!.sourceKey, "network");
        assert.strictEqual(rollup24h.topTriggers[0]!.total, 2);
        assert.isTrue(rollup24h.topTriggers.some((t) => t.sourceKey === "github:mcp"));

        // Repeat streak detected on thread-noisy for network guard.
        assert.strictEqual(rollup24h.repeatStreaks.length, 1);
        assert.strictEqual(rollup24h.repeatStreaks[0]!.sourceKey, "network");
        assert.strictEqual(rollup24h.repeatStreaks[0]!.count, 2);
        assert.strictEqual(rollup24h.repeatStreaks[0]!.threadId, "thread-noisy");

        // All-time window includes the 8-day-old event too.
        const rollupAll = yield* repo.getRollup({ windowHours: 0, nowMs });
        assert.strictEqual(rollupAll.total, 5);
        assert.strictEqual(rollupAll.dailyCounts.length, 2);
      }).pipe(Effect.provide(testLayer)),
  );
});

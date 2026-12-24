// oxlint-disable effecttsgo/node-builtin-import -- Real filesystem, SQLite, and HTTP tests for guard audit stats, refusals.jsonl, and privileged exceptions toggle API.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  AuthAccessWriteScope,
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createRemoteExceptionsSyncScheduler } from "@t3tools/ship-queue/ciExceptionsSync";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GuardGrants from "../persistence/GuardGrants.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as DevtoolsHttp from "./DevtoolsHttp.ts";
import { discoverPlaybookRepos } from "./PlaybookRepoDiscovery.ts";
import { isGuardPrivilegedRoute } from "./DevtoolsGuardRoutes.ts";
import { GuardGrantBroker } from "./GuardGrantBroker.ts";
import { GuardGrantStore } from "./GuardGrantStore.ts";
import { GuardGrantStoreCache } from "./GuardGrantStoreCache.ts";
import * as JobRegistry from "./jobs/JobRegistry.ts";

const cleanupDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  NodeFS.chmodSync(dir, 0o700);
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    NodeFS.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Guard audit stats, refusals.jsonl, and privileged /guards/exceptions API", () => {
  it("marks POST /guards/exceptions as privileged while keeping GET /guards/exceptions unprivileged", () => {
    expect(isGuardPrivilegedRoute("POST", "/guards/exceptions")).toBe(true);
    expect(isGuardPrivilegedRoute("GET", "/guards/exceptions")).toBe(false);
    expect(isGuardPrivilegedRoute("GET", "/guards/audit")).toBe(false);
  });

  it.effect(
    "merges SQLite broker events, overrides.log, and refusals.jsonl newest-first with redaction, symlink safety, and accurate stats",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const repo = yield* GuardGrants.GuardGrantsRepository;
        const persistence = yield* GuardGrants.makeGuardBundlePersistenceEffect(repo);

        const dir = mkTempDir("t3-guard-audit-");
        const overridesPath = NodePath.join(dir, "overrides.log");
        const refusalsPath = NodePath.join(dir, "refusals.jsonl");
        const now = Date.parse("2026-11-28T12:00:00.000Z");
        const tsNewest = "2026-11-28T11:59:00.000Z";
        const tsMid = "2026-11-28T11:55:00.000Z";
        const tsOlder = "2026-11-28T11:50:00.000Z";
        const tsOld = "2026-11-26T12:00:00.000Z";

        // SQLite broker events: approved + denied + revoked
        yield* Effect.promise(() =>
          persistence.appendEvent({
            ts: tsOlder,
            eventType: "approved",
            grantId: "g-1",
            threadId: "thread-alpha",
            guard: "git-guard",
            scope: "once",
            argvSha256: "abc",
            command: ["git", "push", "--force"],
            summary: "Approved force push",
            reason: "rebase complete",
          }),
        );
        yield* Effect.promise(() =>
          persistence.appendEvent({
            ts: tsOld,
            eventType: "denied",
            threadId: "thread-beta",
            guard: "rm-guard",
            scope: "once",
            argvSha256: "def",
            command: ["rm", "-rf", "/tmp/x"],
            summary: "Denied destructive rm",
            reason: "not needed",
          }),
        );
        yield* Effect.promise(() =>
          persistence.appendEvent({
            ts: tsOld,
            eventType: "revoked",
            grantId: "g-1",
            threadId: "thread-alpha",
            guard: "git-guard",
            scope: "bundle",
            argvSha256: "",
            command: [],
            summary: "Revoked bundled diff grant",
            reason: "owner",
          }),
        );

        // overrides.log with a manual override AND a broker-mirrored approval line (via: "t3-input-request")
        NodeFS.writeFileSync(
          overridesPath,
          [
            JSON.stringify({
              at: tsMid,
              guard: "git-guard",
              command: [
                "git",
                "-c",
                "http.extraheader=Authorization: Bearer supersecret123456",
                "push",
              ],
              reason: "manual push override",
              thread_id: "thread-alpha",
            }),
            JSON.stringify({
              at: tsOlder,
              guard: "git-guard",
              command: ["git", "push", "--force"],
              via: "t3-input-request",
              approved_via: "browser:owner",
              reason: "rebase complete",
              thread_id: "thread-alpha",
            }),
          ].join("\n") + "\n",
          "utf8",
        );

        // refusals.jsonl with secret env token in command
        NodeFS.writeFileSync(
          refusalsPath,
          `${JSON.stringify({
            at: tsNewest,
            guard: "argv",
            command: ["env", "API_KEY=verysecretvalue999", "curl", "https://example.com"],
            refusal: "blocked secret command",
            thread_id: "thread-gamma",
          })}\n`,
          "utf8",
        );

        const broker = new GuardGrantBroker({
          auditLogPath: overridesPath,
          bundlePersistence: persistence,
        });

        const { entries, stats } = yield* Effect.promise(() =>
          broker.readCombinedAuditWithStats(50, now),
        );
        expect(entries).toHaveLength(6);
        // Sorted newest-first: refusal -> override -> approved + broker_override -> denied/revoked
        expect(entries[0]).toMatchObject({
          ts: tsNewest,
          eventType: "refusal",
          source: "refusals",
          guard: "argv",
          summary: "blocked secret command",
          thread_id: "thread-gamma",
        });
        expect(JSON.stringify(entries[0]?.command)).not.toContain("verysecretvalue999");

        expect(entries[1]).toMatchObject({
          ts: tsMid,
          eventType: "override",
          source: "overrides",
          guard: "git-guard",
        });
        expect(JSON.stringify(entries[1]?.command)).not.toContain("supersecret123456");

        expect(entries.some((e) => e.eventType === "approved" && e.source === "t3-broker")).toBe(
          true,
        );
        // Broker-mirrored overrides.log line is tagged broker_override and does NOT double-count as a manual override.
        expect(
          entries.some((e) => e.eventType === "broker_override" && e.source === "overrides"),
        ).toBe(true);

        expect(stats).toMatchObject({
          total: 6,
          approvals: 1,
          denials: 1,
          overrides: 1,
          refusals: 1,
          revocations: 1,
          activeGrants: 0,
          last24h: 4,
        });
        expect(stats.byGuard[0]).toEqual({ guard: "git-guard", count: 4 });

        // Symlinked refusals.jsonl must be ignored by O_NOFOLLOW.
        const outsideTarget = NodePath.join(dir, "outside.jsonl");
        NodeFS.writeFileSync(
          outsideTarget,
          `${JSON.stringify({ at: tsNewest, guard: "secret-leak", refusal: "should not read" })}\n`,
        );
        NodeFS.unlinkSync(refusalsPath);
        NodeFS.symlinkSync(outsideTarget, refusalsPath);
        const afterSym = yield* Effect.promise(() => broker.readCombinedAuditWithStats(50, now));
        expect(afterSym.stats.refusals).toBe(0);
        expect(afterSym.entries.some((e) => e.guard === "secret-leak")).toBe(false);
      }).pipe(Effect.provide(GuardGrants.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)))),
  );

  it("enforces privileged auth, validates inputs, atomically writes/prunes exceptions.json, and rejects symlinks via HTTP", async () => {
    const dir = mkTempDir("t3-exc-http-");
    const excPath = NodePath.join(dir, "exceptions.json");
    NodeFS.writeFileSync(
      excPath,
      JSON.stringify(
        {
          _doc: "Verbose prose that should be dropped on write",
          repos: {
            "legacy-repo": {
              playbook: {
                "9/Repo evidence": "old verbose reason",
              },
            },
          },
        },
        null,
        2,
      ),
    );

    const broker = new GuardGrantBroker({ exceptionsPaths: [excPath] });
    const registry = JobRegistry.makeJobRegistry({ enableShipBridge: false });

    let currentSubject = "owner-local";
    let currentScopes: ReadonlyArray<AuthEnvironmentScope> = [
      AuthDiagnosticsReadScope,
      AuthOrchestrationReadScope,
      AuthTerminalOperateScope,
      AuthAccessWriteScope,
    ];
    const makeSession = () =>
      Effect.succeed({
        sessionId: "sess-exc",
        subject: currentSubject,
        method: "browser-session-cookie" as const,
        scopes: currentScopes,
        issuedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });

    const routeLayer = HttpRouter.use((router) =>
      Effect.gen(function* () {
        const handler = DevtoolsHttp.makeHandler(broker, registry);
        yield* router.add("GET", "/api/devtools/*", handler);
        yield* router.add("POST", "/api/devtools/*", handler);
      }),
    ).pipe(
      Layer.provideMerge(
        Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
          authenticateHttpRequest: makeSession,
          authenticateWebSocketUpgrade: makeSession,
        } as unknown as typeof EnvironmentAuth.EnvironmentAuth.Service),
      ),
      Layer.provideMerge(
        Layer.succeed(SessionStore.SessionStore, {
          cookieName: "t3_session",
          legacyCookieName: undefined,
          awaitInvalidation: () => Effect.never,
        } as unknown as typeof SessionStore.SessionStore.Service),
      ),
      Layer.provideMerge(
        Layer.succeed(ProjectStore.ProjectStoreV2, {
          listShells: () =>
            Effect.succeed([
              {
                id: ProjectId.make("p-1"),
                title: "MarsCode",
                workspaceRoot: "/srv/dev/marscode",
              },
            ]),
        } as unknown as typeof ProjectStore.ProjectStoreV2.Service),
      ),
      Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
      Layer.provideMerge(Path.layer),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    );

    const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
    try {
      // GET returns sections + knownRepos (union of exceptions.json + registered project)
      const getRes = await handler(new Request("http://127.0.0.1/api/devtools/guards/exceptions"));
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        sections: Array<{ section: number; key: string; label: string }>;
        knownRepos: string[];
      };
      expect(getJson.sections.some((s) => s.key === "size")).toBe(true);
      expect(getJson.sections).toHaveLength(17);
      expect(getJson.knownRepos).toEqual(["legacy-repo", "marscode"]);

      // MCP caller is blocked from POST /guards/exceptions
      currentSubject = "mcp-agent-1";
      const mcpRes = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "marscode", scope: "playbook", key: "size", enabled: true }),
        }),
      );
      expect(mcpRes.status).toBe(403);

      // Missing AuthAccessWriteScope is blocked
      currentSubject = "owner-local";
      currentScopes = [AuthDiagnosticsReadScope, AuthTerminalOperateScope];
      const noScopeRes = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "marscode", scope: "playbook", key: "size", enabled: true }),
        }),
      );
      expect(noScopeRes.status).toBe(403);

      // Restore owner scopes and verify invalid inputs get 400
      currentScopes = [
        AuthDiagnosticsReadScope,
        AuthOrchestrationReadScope,
        AuthTerminalOperateScope,
        AuthAccessWriteScope,
      ];
      for (const badBody of [
        { repo: "../etc/passwd", scope: "guards", enabled: true },
        { repo: "__proto__", scope: "guards", enabled: true },
        { repo: "marscode", scope: "invalid", key: "size", enabled: true },
        { repo: "marscode", scope: "playbook", key: "", enabled: true },
        { repo: "marscode", scope: "playbook", key: "size", enabled: "yes" },
      ]) {
        const badRes = await handler(
          new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(badBody),
          }),
        );
        expect(badRes.status).toBe(400);
      }

      // Toggle playbook section on -> drops _doc, writes "waived", 0o644 permissions
      const enableSize = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "marscode", scope: "playbook", key: "size", enabled: true }),
        }),
      );
      expect(enableSize.status).toBe(200);
      const written1 = JSON.parse(NodeFS.readFileSync(excPath, "utf8")) as Record<string, unknown>;
      expect("_doc" in written1).toBe(false);
      expect(written1).toEqual({
        repos: {
          "legacy-repo": { playbook: { "9/Repo evidence": "old verbose reason" } },
          marscode: { playbook: { size: "waived" } },
        },
      });
      expect(NodeFS.statSync(excPath).mode & 0o777).toBe(0o644);
      expect(NodeFS.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

      // Toggle guards exempt on for marscode -> writes "exempt"
      const enableGuards = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "marscode", scope: "guards", enabled: true }),
        }),
      );
      expect(enableGuards.status).toBe(200);
      expect(JSON.parse(NodeFS.readFileSync(excPath, "utf8"))).toEqual({
        repos: {
          "legacy-repo": { playbook: { "9/Repo evidence": "old verbose reason" } },
          marscode: { guards: "exempt", playbook: { size: "waived" } },
        },
      });

      // Toggle dependencies exempt on -> writes "exempt"; toggle off -> removes key
      const enableDeps = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "marscode", scope: "dependencies", enabled: true }),
        }),
      );
      expect(enableDeps.status).toBe(200);
      expect(JSON.parse(NodeFS.readFileSync(excPath, "utf8"))).toEqual({
        repos: {
          "legacy-repo": { playbook: { "9/Repo evidence": "old verbose reason" } },
          marscode: { dependencies: "exempt", guards: "exempt", playbook: { size: "waived" } },
        },
      });

      await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "marscode", scope: "dependencies", enabled: false }),
        }),
      );
      expect(JSON.parse(NodeFS.readFileSync(excPath, "utf8"))).toEqual({
        repos: {
          "legacy-repo": { playbook: { "9/Repo evidence": "old verbose reason" } },
          marscode: { guards: "exempt", playbook: { size: "waived" } },
        },
      });

      // Toggle size off -> prunes empty playbook; toggle guards off -> prunes empty repo
      await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            repo: "marscode",
            scope: "playbook",
            key: "size",
            enabled: false,
          }),
        }),
      );
      expect(JSON.parse(NodeFS.readFileSync(excPath, "utf8"))).toEqual({
        repos: {
          "legacy-repo": { playbook: { "9/Repo evidence": "old verbose reason" } },
          marscode: { guards: "exempt" },
        },
      });

      await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "marscode", scope: "guards", enabled: false }),
        }),
      );
      expect(JSON.parse(NodeFS.readFileSync(excPath, "utf8"))).toEqual({
        repos: {
          "legacy-repo": { playbook: { "9/Repo evidence": "old verbose reason" } },
        },
      });

      // Symlink rejection: replace exceptions.json with symlink and verify write is refused
      const realTarget = NodePath.join(dir, "victim.json");
      NodeFS.writeFileSync(realTarget, '{"untouched":true}\n');
      NodeFS.unlinkSync(excPath);
      NodeFS.symlinkSync(realTarget, excPath);

      const symRes = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "marscode", scope: "guards", enabled: true }),
        }),
      );
      expect(symRes.status).toBe(400);
      expect(NodeFS.readFileSync(realTarget, "utf8")).toBe('{"untouched":true}\n');
    } finally {
      await dispose();
      await registry.dispose();
    }
  });

  it("seeds primary exceptions.json from fallback, cleans numeric/alias/punctuation keys, and preserves existing file mode", () => {
    const dir = mkTempDir("t3-exc-fallback-");
    const primaryPath = NodePath.join(dir, "exceptions.json");
    const fallbackPath = NodePath.join(dir, "host-guards", "exceptions.json");
    NodeFS.mkdirSync(NodePath.dirname(fallbackPath), { recursive: true });
    NodeFS.writeFileSync(
      fallbackPath,
      JSON.stringify({
        repos: {
          "existing-repo": {
            playbook: {
              "3": "legacy numeric",
              "ci-standards": "legacy alias",
              "9/Repo (legacy): foo": "punctuation rule",
            },
          },
        },
      }),
    );

    const broker = new GuardGrantBroker({ exceptionsPaths: [primaryPath, fallbackPath] });
    expect(broker.readExceptions().path).toBe(fallbackPath);

    // Toggling a new repo seeds primary from fallback so existing-repo waivers are preserved.
    const added = broker.toggleException({
      repo: "new-repo",
      scope: "guards",
      key: "guards",
      enabled: true,
    });
    expect(added.ok).toBe(true);
    expect(NodeFS.existsSync(primaryPath)).toBe(true);
    expect(JSON.parse(NodeFS.readFileSync(primaryPath, "utf8"))).toEqual({
      repos: {
        "existing-repo": {
          playbook: {
            "3": "legacy numeric",
            "ci-standards": "legacy alias",
            "9/Repo (legacy): foo": "punctuation rule",
          },
        },
        "new-repo": { guards: "exempt" },
      },
    });

    // Restrict file mode to 0o600 and verify subsequent writes preserve 0o600.
    NodeFS.chmodSync(primaryPath, 0o600);

    // Turning off canonical "size" deletes numeric "3"; turning off "ci" deletes alias "ci-standards".
    expect(
      broker.toggleException({
        repo: "existing-repo",
        scope: "playbook",
        key: "size",
        enabled: false,
      }).ok,
    ).toBe(true);
    expect(
      broker.toggleException({
        repo: "existing-repo",
        scope: "playbook",
        key: "ci",
        enabled: false,
      }).ok,
    ).toBe(true);
    // Turning off pre-existing rule key containing punctuation succeeds.
    expect(
      broker.toggleException({
        repo: "existing-repo",
        scope: "playbook",
        key: "9/Repo (legacy): foo",
        enabled: false,
      }).ok,
    ).toBe(true);

    expect(JSON.parse(NodeFS.readFileSync(primaryPath, "utf8"))).toEqual({
      repos: {
        "new-repo": { guards: "exempt" },
      },
    });
    expect(NodeFS.statSync(primaryPath).mode & 0o777).toBe(0o600);
  });

  it("caches verified active bundle grants in GuardGrantStore, invalidates on create/revoke, and respects expiresAt", async () => {
    let dbListCalls = 0;
    const rows = new Map<string, GuardGrants.StoredGuardBundleGrant>();
    const store = new GuardGrantStore({
      maxPreapproved: 32,
      bundlePersistence: {
        createBundleGrant: async (input) => {
          rows.set(input.grantId, {
            kind: "guard_bundle",
            ...input,
            useCount: 0,
            lastUsedAt: null,
          });
          return 0;
        },
        findActiveByBundleKey: async () => null,
        recordBundleUse: async () => undefined,
        listActiveBundleGrants: async () => {
          dbListCalls += 1;
          return [...rows.values()];
        },
        revokeBundleGrant: async (grantId) => rows.delete(grantId),
        revokeByRepoBranch: async () => 0,
        appendEvent: async () => undefined,
        listRecentEvents: async () => [],
      },
    });

    let nowMs = Date.parse("2026-11-30T10:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    try {
      expect(await store.listActiveGrants()).toEqual([]);
      expect(await store.listActiveGrants()).toEqual([]);
      expect(dbListCalls).toBe(1);

      // Creating a signed bundle grant invalidates the cache immediately.
      const nowIso = "2026-11-30T10:00:00.000Z";
      const created = store.createSignedBundle({
        grantId: "t3gb_cache_test",
        guard: "git",
        threadId: "thread-1",
        cwd: "/tmp/sample",
        bundle: {
          repo: "sample",
          branch: "feat",
          prOrIssue: "PR #1",
          gates: [{ gateId: "protected_paths", reason: "test" }],
          protectedPaths: [],
          protectedDiffSha256: "",
          bodySha256: "",
          commitSha: "",
          summary: "Ship feat",
        },
        reason: "test",
        approvedVia: "test",
        nowIso,
        initialUseCount: 0,
        onPersisted: () => undefined,
      });
      expect(await created.persisted).toBe(true);

      const afterCreate = await store.listActiveGrants();
      expect(afterCreate).toHaveLength(1);
      expect(afterCreate[0]?.grantId).toBe("t3gb_cache_test");
      expect(dbListCalls).toBe(2);

      // Second read hits cache.
      expect(await store.listActiveGrants()).toHaveLength(1);
      expect(dbListCalls).toBe(2);

      // Revoking invalidates the cache immediately so the revoked grant is never served.
      expect(await store.revokeGrant("t3gb_cache_test", "test")).toBe(true);
      expect(await store.listActiveGrants()).toEqual([]);
      expect(dbListCalls).toBe(3);

      // Expiry bound: GuardGrantStoreCache never serves a cached grant past its earliest expiresAt.
      const cache = new GuardGrantStoreCache();
      let loads = 0;
      const expiringGrant = {
        kind: "guard_bundle" as const,
        grantId: "t3gb_short",
        threadId: "thread-1",
        repo: "sample",
        branch: "short",
        prOrIssue: "PR #2",
        guard: "git",
        gateIds: ["protected_paths"],
        protectedPaths: [],
        protectedDiffSha256: "",
        bodySha256: "",
        summary: "Short",
        reason: "test",
        approvedVia: "test",
        createdAt: nowIso,
        expiresAt: "2026-11-30T10:00:02.000Z",
        useCount: 0,
        lastUsedAt: null,
      };
      const first = await cache.getOrLoadBundles(async () => {
        loads += 1;
        return [expiringGrant];
      });
      expect(first).toHaveLength(1);
      expect(loads).toBe(1);

      nowMs += 1_000;
      await cache.getOrLoadBundles(async () => {
        loads += 1;
        return [expiringGrant];
      });
      expect(loads).toBe(1);

      // Advance past grant expiresAt (2s < 15s TTL): cache must miss and reload.
      nowMs += 1_500;
      const afterExpiry = await cache.getOrLoadBundles(async () => {
        loads += 1;
        return [];
      });
      expect(afterExpiry).toEqual([]);
      expect(loads).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("discovers playbook.json repos from sourceRoot and registered queue checkouts and exposes them via /guards/exceptions", async () => {
    const root = mkTempDir("t3-pb-discover-");
    const sourceRoot = NodePath.join(root, "Dev");
    const queueRoot = NodePath.join(root, "queue");
    const excPath = NodePath.join(root, "exceptions.json");

    NodeFS.mkdirSync(NodePath.join(sourceRoot, "app-a"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(sourceRoot, "app-a", "playbook.json"), "{}\n");
    NodeFS.mkdirSync(NodePath.join(sourceRoot, "plain-b"), { recursive: true });
    const nestedRepo = NodePath.join(sourceRoot, "lab", "projects", "nested-c");
    NodeFS.mkdirSync(nestedRepo, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(nestedRepo, "playbook.json"), "{}\n");
    NodeFS.mkdirSync(NodePath.join(queueRoot, "repos", "acme_nested-c"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(queueRoot, "repos", "acme_nested-c", "registration.json"),
      JSON.stringify({ primary: nestedRepo }),
    );
    NodeFS.writeFileSync(excPath, JSON.stringify({ repos: {} }));

    expect(discoverPlaybookRepos({ sourceRoot, queueRoot })).toEqual(["app-a", "nested-c"]);

    const broker = new GuardGrantBroker({
      exceptionsPaths: [excPath],
      playbookDiscoveryRoots: { sourceRoot, queueRoot },
    });
    const registry = JobRegistry.makeJobRegistry({ enableShipBridge: false });
    const makeSession = () =>
      Effect.succeed({
        sessionId: "sess-pb",
        subject: "owner-local",
        method: "browser-session-cookie" as const,
        scopes: [
          AuthDiagnosticsReadScope,
          AuthOrchestrationReadScope,
          AuthTerminalOperateScope,
          AuthAccessWriteScope,
        ],
        issuedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    const routeLayer = HttpRouter.use((router) =>
      Effect.gen(function* () {
        const handler = DevtoolsHttp.makeHandler(broker, registry);
        yield* router.add("GET", "/api/devtools/*", handler);
        yield* router.add("POST", "/api/devtools/*", handler);
      }),
    ).pipe(
      Layer.provideMerge(
        Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
          authenticateHttpRequest: makeSession,
          authenticateWebSocketUpgrade: makeSession,
        } as unknown as typeof EnvironmentAuth.EnvironmentAuth.Service),
      ),
      Layer.provideMerge(
        Layer.succeed(SessionStore.SessionStore, {
          cookieName: "t3_session",
          legacyCookieName: undefined,
          awaitInvalidation: () => Effect.never,
        } as unknown as typeof SessionStore.SessionStore.Service),
      ),
      Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
      Layer.provideMerge(Path.layer),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    );

    const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
    try {
      const getRes = await handler(new Request("http://127.0.0.1/api/devtools/guards/exceptions"));
      expect(getRes.status).toBe(200);
      const getJson = (await getRes.json()) as {
        knownRepos: string[];
        playbookRepos: string[];
      };
      expect(getJson.playbookRepos).toEqual(["app-a", "nested-c"]);
      expect(getJson.knownRepos).toEqual(["app-a", "nested-c"]);

      // Toggle overall "*" playbook waiver ON then OFF for a discovered playbook repo.
      const onRes = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "app-a", scope: "playbook", key: "*", enabled: true }),
        }),
      );
      expect(onRes.status).toBe(200);
      expect(JSON.parse(NodeFS.readFileSync(excPath, "utf8"))).toEqual({
        repos: { "app-a": { playbook: { "*": "waived" } } },
      });

      const offRes = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "app-a", scope: "playbook", key: "*", enabled: false }),
        }),
      );
      expect(offRes.status).toBe(200);
      expect(JSON.parse(NodeFS.readFileSync(excPath, "utf8"))).toEqual({ repos: {} });

      // Toggle private-repo public hygiene ON then OFF.
      const hygieneOnRes = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "app-a", scope: "hygiene", key: "hygiene", enabled: true }),
        }),
      );
      expect(hygieneOnRes.status).toBe(200);
      expect(JSON.parse(NodeFS.readFileSync(excPath, "utf8"))).toEqual({
        repos: { "app-a": { hygiene: "enforced" } },
      });

      const hygieneOffRes = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "app-a", scope: "hygiene", key: "hygiene", enabled: false }),
        }),
      );
      expect(hygieneOffRes.status).toBe(200);
      expect(JSON.parse(NodeFS.readFileSync(excPath, "utf8"))).toEqual({ repos: {} });
    } finally {
      await dispose();
    }
  });

  it("propagates Policy Exceptions UI toggles to remote CI hosts atomically via GuardGrantBroker", async () => {
    const dir = mkTempDir("t3-exc-remote-sync-");
    const excPath = NodePath.join(dir, "exceptions.json");
    const remoteHome = mkTempDir("t3-exc-remote-home-");
    const ciHostsPath = NodePath.join(dir, "ci-hosts.json");
    NodeFS.writeFileSync(
      ciHostsPath,
      JSON.stringify({
        schema: 1,
        hosts: [
          { name: "local-box", ssh: null, role: "ci", data_root: "/srv/local" },
          { name: "remote-ci", ssh: "remote-ci-ssh", role: "ci", data_root: "/srv/ci" },
        ],
      }),
    );

    const exceptionsSync = createRemoteExceptionsSyncScheduler({
      ciHostsPath,
      exceptionsPaths: [excPath],
      runRemote: async (_ssh, script, opts) => {
        const res = NodeChildProcess.spawnSync("bash", ["-c", script], {
          cwd: remoteHome,
          env: { ...process.env, HOME: remoteHome },
          input: opts?.stdin ?? "",
          encoding: "utf8",
        });
        return { exitCode: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
      },
    });

    const broker = new GuardGrantBroker({ exceptionsPaths: [excPath], exceptionsSync });
    const registry = JobRegistry.makeJobRegistry({ enableShipBridge: false });
    const makeSession = () =>
      Effect.succeed({
        sessionId: "sess-remote-sync",
        subject: "owner-local",
        method: "browser-session-cookie" as const,
        scopes: [
          AuthDiagnosticsReadScope,
          AuthOrchestrationReadScope,
          AuthTerminalOperateScope,
          AuthAccessWriteScope,
        ],
        issuedAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    const routeLayer = HttpRouter.use((router) =>
      Effect.gen(function* () {
        const handler = DevtoolsHttp.makeHandler(broker, registry);
        yield* router.add("POST", "/api/devtools/*", handler);
      }),
    ).pipe(
      Layer.provideMerge(
        Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
          authenticateHttpRequest: makeSession,
          authenticateWebSocketUpgrade: makeSession,
        } as unknown as typeof EnvironmentAuth.EnvironmentAuth.Service),
      ),
      Layer.provideMerge(
        Layer.succeed(SessionStore.SessionStore, {
          cookieName: "t3_session",
          legacyCookieName: undefined,
          awaitInvalidation: () => Effect.never,
        } as unknown as typeof SessionStore.SessionStore.Service),
      ),
      Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
      Layer.provideMerge(Path.layer),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    );

    const { handler, dispose } = HttpRouter.toWebHandler(routeLayer, { disableLogger: true });
    try {
      const onRes = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "demo-repo", scope: "playbook", key: "*", enabled: true }),
        }),
      );
      expect(onRes.status).toBe(200);
      await exceptionsSync.flush();

      const remoteExcPath = NodePath.join(remoteHome, ".local", "lib", "exceptions.json");
      expect(JSON.parse(NodeFS.readFileSync(remoteExcPath, "utf8"))).toEqual({
        repos: { "demo-repo": { playbook: { "*": "waived" } } },
      });
      expect(NodeFS.statSync(remoteExcPath).mode & 0o777).toBe(0o644);

      const offRes = await handler(
        new Request("http://127.0.0.1/api/devtools/guards/exceptions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: "demo-repo", scope: "playbook", key: "*", enabled: false }),
        }),
      );
      expect(offRes.status).toBe(200);
      await exceptionsSync.flush();

      expect(JSON.parse(NodeFS.readFileSync(remoteExcPath, "utf8"))).toEqual({ repos: {} });
    } finally {
      await broker.close();
      await dispose();
      await registry.dispose();
    }
  });
});

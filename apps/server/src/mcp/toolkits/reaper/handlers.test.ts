// oxlint-disable effecttsgo/node-builtin-import -- Real temp policy file and home for the propose, accept, policy path.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../../config.ts";
import * as ReaperPolicyStore from "../../../devtools/ReaperPolicyStore.ts";
import { reaperAuditLogPath } from "../../../devtools/reaper/ReaperAuditLog.ts";
import * as ReaperProposals from "../../../devtools/reaper/ReaperProposals.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as ReaperHandlers from "./handlers.ts";
import { ReaperToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:reaper-review");

it.effect("queues the agent's proposed rules and writes accepted ones into the policy", () =>
  Effect.gen(function* () {
    const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "reaper-")));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
    );
    const homeDir = NodePath.join(root, "home");
    const policyPath = NodePath.join(root, "policy.toml");
    const cacheDir = NodePath.join(homeDir, ".cache", "acme-build");
    const tmpDir = NodePath.join(root, "scratch");
    NodeFS.mkdirSync(cacheDir, { recursive: true });
    NodeFS.mkdirSync(tmpDir, { recursive: true });
    const checkout = NodePath.join(root, "acme-app");
    NodeFS.mkdirSync(NodePath.join(checkout, ".git"), { recursive: true });

    const layerDependencies = Layer.mergeAll(
      ReaperProposals.layerAt({ policyPath, homeDir }),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment:reaper"),
        requestNamespace: "provider:reaper",
        thread: {
          threadId,
          providerSessionId: "provider:reaper",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () =>
          Effect.succeed(liveThreadShell(threadId, { runtimeMode: "approval-required" })),
      }),
    ).pipe(
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "reaper-proposals-" })),
      Layer.provideMerge(ProcessRunner.layer),
      Layer.provideMerge(NodeServices.layer),
    );

    yield* Effect.gen(function* () {
      const toolkit = yield* ReaperToolkit;
      const proposals = yield* ReaperProposals.ReaperProposals;
      const config = yield* ServerConfig.ServerConfig;
      // A fixed epoch: the dry-run compares file times with the Clock.
      const nowMs = 1_767_225_600_000;
      yield* TestClock.setTime(nowMs);
      const daysAgo = (days: number) => (nowMs - days * 86_400_000) / 1000;
      for (const [name, days] of [
        ["a", 1],
        ["b", 20],
        ["c", 30],
        ["d", 40],
      ] as const) {
        const file = NodePath.join(cacheDir, name);
        NodeFS.writeFileSync(file, "x".repeat(5000));
        NodeFS.utimesSync(file, daysAgo(days), daysAgo(days));
      }

      const result = yield* toolkit
        .handle("t3_reaper_propose_rules", {
          rules: [
            {
              path: cacheDir,
              maxAgeDays: 14,
              keepLatest: 2,
              deletes: "Build cache entries the acme tool has not touched in two weeks.",
              safeBecause: "The acme tool rebuilds its cache on the next build.",
            },
            {
              path: checkout,
              maxAgeDays: 7,
              keepLatest: 0,
              deletes: "The whole acme-app checkout.",
              safeBecause: "It looked unused.",
            },
            {
              path: tmpDir,
              maxAgeDays: 3,
              keepLatest: 1,
              deletes: "Old scratch output.",
              safeBecause: "Scratch output is temporary.",
            },
          ],
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );

      expect(result).toMatchObject({
        queued: [{ path: cacheDir }, { path: tmpDir }],
        refused: [{ path: checkout, reason: expect.stringContaining("git checkout") }],
      });
      const pending = yield* proposals.list;
      expect(pending.map((p) => [p.path, p.threadId])).toEqual([
        [cacheDir, threadId],
        [tmpDir, threadId],
      ]);
      // The dry-run measures what the sweep would remove now: past keepLatest and maxAgeDays.
      expect(pending[0]?.preview).toMatchObject({
        entries: 2,
        oldestAgeDays: 40,
        newestAgeDays: 30,
        gitAncestor: false,
      });
      expect(pending[0]?.preview?.bytes).toBeGreaterThan(0);
      expect(pending[1]?.preview).toMatchObject({ entries: 0, oldestAgeDays: null });
      // Proposing alone never touches the policy, and a dry-run deletes nothing.
      expect(NodeFS.existsSync(policyPath)).toBe(false);
      expect(NodeFS.readdirSync(cacheDir)).toHaveLength(4);

      // A second proposal for a pending path is refused, not swapped in.
      const repeat = yield* proposals.propose({
        rules: [{ path: tmpDir, maxAgeDays: 9, keepLatest: 0, deletes: "x", safeBecause: "y" }],
      });
      expect(repeat.refused[0]?.reason).toContain("already waits");

      // Accepting writes the rule enabled by default.
      const afterAccept = yield* proposals.decide({ id: pending[0]!.id, decision: "accept" });
      expect(afterAccept.map((p) => p.path)).toEqual([tmpDir]);
      expect(ReaperPolicyStore.readReaperPolicySync([], policyPath).rules).toEqual([
        { path: cacheDir, maxAgeDays: 14, keepLatest: 2, enabled: true },
      ]);

      expect(yield* proposals.decide({ id: pending[1]!.id, decision: "reject" })).toEqual([]);
      expect(ReaperPolicyStore.readReaperPolicySync([], policyPath).rules).toHaveLength(1);

      const again = yield* proposals
        .decide({ id: pending[1]!.id, decision: "accept" })
        .pipe(Effect.flip);
      expect(again._tag).toBe("ReaperProposalNotFoundError");

      const duplicate = yield* proposals.propose({
        rules: [{ path: cacheDir, maxAgeDays: 7, keepLatest: 1, deletes: "x", safeBecause: "y" }],
      });
      expect(duplicate.queued).toEqual([]);
      expect(duplicate.refused[0]?.reason).toContain("already exists");
      expect(duplicate.refused[0]?.reason).toContain("maxAgeDays=14");
      expect(duplicate.refused[0]?.reason).toContain("keepLatest=2");

      // Accept fails closed on a policy it cannot read or parse: no rewrite, proposal kept.
      const [retry] = (yield* proposals.propose({
        rules: [{ path: tmpDir, maxAgeDays: 3, keepLatest: 1, deletes: "x", safeBecause: "y" }],
      })).queued;
      const corrupt = `[[approved]]\npath = ${cacheDir}\nmax_age_days = soon\n`;
      NodeFS.writeFileSync(policyPath, corrupt);
      const refusedCorrupt = yield* proposals
        .decide({ id: retry!.id, decision: "accept" })
        .pipe(Effect.flip);
      expect(refusedCorrupt._tag).toBe("ReaperProposalRefusedError");
      expect(refusedCorrupt.message).toContain("Could not parse the reaper policy");
      expect(NodeFS.readFileSync(policyPath, "utf8")).toBe(corrupt);
      // A malformed header must not end a rule early: its later keys would be lost on rewrite.
      const brokenHeader = [
        "[[approved]]",
        `path = "${cacheDir}"`,
        "enabled = true",
        "[broken",
        "max_age_days = 365",
        "",
      ].join("\n");
      NodeFS.writeFileSync(policyPath, brokenHeader);
      expect(ReaperPolicyStore.readReaperPolicySync([], policyPath).rules).toEqual([]);
      const refusedHeader = yield* proposals
        .decide({ id: retry!.id, decision: "accept" })
        .pipe(Effect.flip);
      expect(refusedHeader.message).toContain("malformed section header [broken");
      const refusedSave = yield* proposals
        .savePolicy([{ path: cacheDir, maxAgeDays: 365, keepLatest: 2, enabled: true }])
        .pipe(Effect.flip);
      expect(refusedSave.message).toContain("Could not parse the reaper policy");
      expect(NodeFS.readFileSync(policyPath, "utf8")).toBe(brokenHeader);
      NodeFS.rmSync(policyPath);
      NodeFS.mkdirSync(policyPath);
      const refusedUnreadable = yield* proposals
        .decide({ id: retry!.id, decision: "accept" })
        .pipe(Effect.flip);
      expect(refusedUnreadable.message).toContain("Could not read the reaper policy");
      expect(NodeFS.readdirSync(policyPath)).toEqual([]);
      expect((yield* proposals.list).map((p) => p.id)).toEqual([retry!.id]);

      // A corrupt store is kept as a copy and reads as empty.
      const storePath = NodePath.join(config.stateDir, "reaper", "proposals.json");
      NodeFS.writeFileSync(storePath, "{not json");
      expect(yield* proposals.list).toEqual([]);
      expect(NodeFS.readFileSync(`${storePath}.corrupt`, "utf8")).toBe("{not json");
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ReaperHandlers.layer).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "accepts a valid proposal despite unrelated disabled rules and settles already-present rules idempotently",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "reaper-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );
      const homeDir = NodePath.join(root, "home");
      const policyPath = NodePath.join(root, "policy.toml");
      const cacheA = NodePath.join(homeDir, ".cache", "tool-a");
      const cacheB = NodePath.join(homeDir, ".cache", "tool-b");
      const linkTarget = NodePath.join(root, "link-target");
      const staleSymlink = NodePath.join(homeDir, ".cache", "stale-link");
      NodeFS.mkdirSync(cacheA, { recursive: true });
      NodeFS.mkdirSync(cacheB, { recursive: true });
      NodeFS.mkdirSync(linkTarget, { recursive: true });
      NodeFS.symlinkSync(linkTarget, staleSymlink);

      // Existing policy holds an unrelated disabled rule pointing at a symlink (stale/disallowed).
      NodeFS.writeFileSync(
        policyPath,
        [
          "[[approved]]",
          `path = "${staleSymlink}"`,
          "max_age_days = 7",
          "keep_latest = 1",
          "enabled = false",
          "",
        ].join("\n"),
      );

      const layer = ReaperProposals.layerAt({ policyPath, homeDir }).pipe(
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "reaper-accept-hardened-" })),
        Layer.provideMerge(ProcessRunner.layer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const proposals = yield* ReaperProposals.ReaperProposals;
        const proposed = yield* proposals.propose({
          rules: [
            {
              path: cacheA,
              maxAgeDays: 14,
              keepLatest: 2,
              deletes: "Old tool-a cache entries.",
              safeBecause: "Rebuilt on demand.",
            },
            {
              path: cacheB,
              maxAgeDays: 7,
              keepLatest: 1,
              deletes: "Old tool-b cache entries.",
              safeBecause: "Rebuilt on demand.",
            },
          ],
        });
        expect(proposed.queued).toHaveLength(2);

        // Accepting cacheA succeeds even though policy.toml has an unrelated disabled symlink rule.
        const afterFirst = yield* proposals.decide({
          id: proposed.queued[0]!.id,
          decision: "accept",
        });
        expect(afterFirst.map((p) => p.path)).toEqual([cacheB]);
        const rulesAfterFirst = ReaperPolicyStore.readReaperPolicySync([], policyPath).rules;
        expect(rulesAfterFirst).toEqual([
          { path: staleSymlink, maxAgeDays: 7, keepLatest: 1, enabled: false },
          { path: cacheA, maxAgeDays: 14, keepLatest: 2, enabled: true },
        ]);

        // If cacheB is already added externally before accept, accept settles idempotently without duplicating.
        NodeFS.appendFileSync(
          policyPath,
          [
            "",
            "[[approved]]",
            `path = "${cacheB}"`,
            "max_age_days = 30",
            "keep_latest = 3",
            "enabled = false",
            "",
          ].join("\n"),
        );
        const afterDup = yield* proposals.decide({
          id: proposed.queued[1]!.id,
          decision: "accept",
        });
        expect(afterDup).toEqual([]);
        expect(
          ReaperPolicyStore.readReaperPolicySync([], policyPath).rules.filter(
            (r) => r.path === cacheB,
          ),
        ).toHaveLength(1);

        // An invalid ENABLED rule in policy.toml must still fail closed on accept.
        const cacheC = NodePath.join(homeDir, ".cache", "tool-c");
        NodeFS.mkdirSync(cacheC, { recursive: true });
        const queuedC = (yield* proposals.propose({
          rules: [
            { path: cacheC, maxAgeDays: 7, keepLatest: 1, deletes: "old", safeBecause: "cache" },
          ],
        })).queued[0]!;
        NodeFS.writeFileSync(
          policyPath,
          [
            "[[approved]]",
            `path = "${staleSymlink}"`,
            "max_age_days = 7",
            "keep_latest = 1",
            "enabled = true",
            "",
          ].join("\n"),
        );
        const refusedEnabled = yield* proposals
          .decide({ id: queuedC.id, decision: "accept" })
          .pipe(Effect.flip);
        expect(refusedEnabled._tag).toBe("ReaperProposalRefusedError");
        expect(refusedEnabled.message).toContain("Refusing symlink cleanup rule path");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "allows full-access agents to list, upsert, tighten, and delete Reaper rules directly with audit logging while blocking hard-protected paths",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "reaper-direct-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );
      const homeDir = NodePath.join(root, "home");
      const policyPath = NodePath.join(root, "policy.toml");
      const cacheDir = NodePath.join(homeDir, ".cache", "pip-build");
      const renovateCache = NodePath.join(
        homeDir,
        ".local",
        "share",
        "ship-queue",
        "dependencies",
        "renovate-cache",
      );
      const repoDir = NodePath.join(homeDir, "Dev", "acme");
      const cargoDebug = NodePath.join(repoDir, "cargo-target", "debug");
      NodeFS.mkdirSync(cacheDir, { recursive: true });
      NodeFS.mkdirSync(renovateCache, { recursive: true });
      NodeFS.mkdirSync(NodePath.join(repoDir, ".git"), { recursive: true });
      NodeFS.mkdirSync(cargoDebug, { recursive: true });
      const sshDir = NodePath.join(homeDir, ".ssh");
      NodeFS.mkdirSync(sshDir, { recursive: true });

      const layerDependencies = Layer.mergeAll(
        ReaperProposals.layerAt({ policyPath, homeDir }),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:reaper-direct"),
          requestNamespace: "provider:reaper-direct",
          thread: {
            threadId,
            providerSessionId: "provider:reaper-direct",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed(
              liveThreadShell(threadId, {
                runtimeMode: "full-access",
                interactionMode: "default",
              }),
            ),
        }),
      ).pipe(
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "reaper-direct-" })),
        Layer.provideMerge(ProcessRunner.layer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const toolkit = yield* ReaperToolkit;
        const config = yield* ServerConfig.ServerConfig;
        const proposals = yield* ReaperProposals.ReaperProposals;
        yield* TestClock.setTime(1_767_225_600_000);

        const runTool = <T extends Parameters<typeof toolkit.handle>[0]>(
          name: T,
          params: Parameters<typeof toolkit.handle>[1],
        ) =>
          toolkit.handle(name, params as never).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          );

        const queued = yield* proposals.propose({
          rules: [
            {
              path: cacheDir,
              maxAgeDays: 30,
              keepLatest: 5,
              deletes: "Old pip cache",
              safeBecause: "Rebuilt by pip",
            },
          ],
        });
        expect(queued.queued).toHaveLength(1);

        const upserted = yield* runTool("t3_reaper_rules_upsert", {
          rules: [
            {
              path: cacheDir,
              maxAgeDays: 30,
              keepLatest: 4,
              deletes: "Old pip build cache",
              safeBecause: "Rebuilt on install",
            },
            {
              path: renovateCache,
              maxAgeDays: 14,
              keepLatest: 2,
              enabled: true,
            },
            {
              path: repoDir,
              maxAgeDays: 7,
              keepLatest: 0,
            },
            {
              path: sshDir,
              maxAgeDays: 7,
              keepLatest: 0,
            },
            {
              path: config.dbPath,
              maxAgeDays: 7,
              keepLatest: 0,
            },
          ],
        });
        expect(upserted).toMatchObject({
          applied: [
            { path: cacheDir, action: "created", maxAgeDays: 30, keepLatest: 4, enabled: true },
            {
              path: renovateCache,
              action: "created",
              maxAgeDays: 14,
              keepLatest: 2,
              enabled: true,
            },
          ],
          refused: [
            { path: repoDir, reason: expect.stringContaining("git checkout") },
            { path: sshDir, reason: expect.stringContaining("outside allowed cache/Dev") },
            { path: config.dbPath, reason: expect.any(String) },
          ],
        });

        expect(yield* proposals.list).toEqual([]);

        const listed = yield* runTool("t3_reaper_rules_list", {});
        expect(listed).toMatchObject({
          policyPath,
          rules: [
            { path: cacheDir, maxAgeDays: 30, keepLatest: 4, enabled: true },
            { path: renovateCache, maxAgeDays: 14, keepLatest: 2, enabled: true },
          ],
          proposals: [],
        });

        const tightened = yield* runTool("t3_reaper_rules_upsert", {
          rules: [{ path: cacheDir, maxAgeDays: 7, keepLatest: 1 }],
        });
        expect(tightened).toEqual({
          applied: [
            {
              path: cacheDir,
              action: "updated",
              maxAgeDays: 7,
              keepLatest: 1,
              enabled: true,
              previous: { maxAgeDays: 30, keepLatest: 4, enabled: true },
            },
          ],
          refused: [],
        });

        const proposedAuto = yield* runTool("t3_reaper_propose_rules", {
          rules: [
            {
              path: cacheDir,
              maxAgeDays: 3,
              keepLatest: 0,
              deletes: "Old pip cache entries",
              safeBecause: "Rebuilt by pip",
            },
          ],
        });
        expect(proposedAuto).toEqual({
          queued: [],
          applied: [
            {
              path: cacheDir,
              action: "updated",
              maxAgeDays: 3,
              keepLatest: 0,
              enabled: true,
              previous: { maxAgeDays: 7, keepLatest: 1, enabled: true },
            },
          ],
          refused: [],
        });

        const deleted = yield* runTool("t3_reaper_rules_delete", {
          paths: [renovateCache, "/tmp/does-not-exist-reaper"],
        });
        expect(deleted).toEqual({
          deleted: [
            {
              path: renovateCache,
              previous: { maxAgeDays: 14, keepLatest: 2, enabled: true },
            },
          ],
          notFound: ["/tmp/does-not-exist-reaper"],
        });

        expect(ReaperPolicyStore.readReaperPolicySync([], policyPath).rules).toEqual([
          { path: cacheDir, maxAgeDays: 3, keepLatest: 0, enabled: true },
        ]);

        const auditLines = NodeFS.readFileSync(reaperAuditLogPath(config.stateDir), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { action: string; source: string; path: string });
        expect(auditLines.map((e) => [e.action, e.source, e.path])).toEqual([
          ["created", "agent-direct", cacheDir],
          ["created", "agent-direct", renovateCache],
          ["updated", "agent-direct", cacheDir],
          ["updated", "agent-propose-auto", cacheDir],
          ["deleted", "agent-direct", renovateCache],
        ]);

        const freshCacheDir = NodePath.join(homeDir, ".cache", "fresh-auto");
        NodeFS.mkdirSync(freshCacheDir, { recursive: true });
        const createdViaPropose = yield* runTool("t3_reaper_propose_rules", {
          rules: [
            {
              path: freshCacheDir,
              maxAgeDays: 5,
              keepLatest: 1,
              deletes: "Old fresh-auto cache",
              safeBecause: "Rebuilt automatically",
            },
          ],
        });
        expect(createdViaPropose).toEqual({
          queued: [],
          applied: [
            {
              path: freshCacheDir,
              action: "created",
              maxAgeDays: 5,
              keepLatest: 1,
              enabled: true,
            },
          ],
          refused: [],
        });

        NodeFS.writeFileSync(policyPath, "[[approved]]\npath = unquoted\n");
        const listCorrupt = yield* toolkit.handle("t3_reaper_rules_list", {}).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)),
        );
        expect(listCorrupt?.isFailure).toBe(true);
        expect(listCorrupt?.result).toMatchObject({ code: "invalid_request" });
      }).pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ReaperHandlers.layer).pipe(
            Layer.provideMerge(layerDependencies),
          ),
        ),
      );
    }).pipe(Effect.scoped),
);

it.effect(
  "refuses direct upsert/delete below full-access while still allowing list and forwards linked environmentId calls",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "reaper-acl-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );
      const homeDir = NodePath.join(root, "home");
      const policyPath = NodePath.join(root, "policy.toml");
      const cacheDir = NodePath.join(homeDir, ".cache", "acme");
      NodeFS.mkdirSync(cacheDir, { recursive: true });

      const forwardedCalls: Array<{ tool: string; envId: string }> = [];
      const remoteEnvId = EnvironmentId.make("environment:remote-peer");

      const makeLayer = (runtimeMode: "approval-required" | "full-access") =>
        McpToolAccess.HandlersLayer.layer(ReaperHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              ReaperProposals.layerAt({ policyPath, homeDir }),
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("environment:local"),
                requestNamespace: "provider:reaper-acl",
                thread: {
                  threadId,
                  providerSessionId: "provider:reaper-acl",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                },
                client: undefined,
                capabilities: new Set(["orchestration" as const]),
                issuedAt: 0,
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({
                getThreadShell: () => Effect.succeed(liveThreadShell(threadId, { runtimeMode })),
              }),
              Layer.mock(PeerForwarding.PeerForwarding)({
                call: (_scope, tool, targetEnvId) => {
                  forwardedCalls.push({ tool: tool.name, envId: targetEnvId });
                  if (tool.name === "t3_reaper_rules_upsert") {
                    return Effect.succeed({ applied: [], refused: [] } as never);
                  }
                  return Effect.succeed({
                    host: "remote-peer",
                    policyPath: "/remote/policy.toml",
                    rules: [],
                    proposals: [],
                    protectedHistoryRoots: [],
                  } as never);
                },
              }),
            ).pipe(
              Layer.provideMerge(ServerSettings.layerTest()),
              Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "reaper-acl-" })),
              Layer.provideMerge(ProcessRunner.layer),
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );

      yield* Effect.gen(function* () {
        const toolkit = yield* ReaperToolkit;
        const listRes = yield* toolkit.handle("t3_reaper_rules_list", {}).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)),
        );
        expect(listRes?.isFailure).toBe(false);

        const upsertDenied = yield* toolkit
          .handle("t3_reaper_rules_upsert", {
            rules: [{ path: cacheDir, maxAgeDays: 7, keepLatest: 1 }],
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)),
          );
        expect(upsertDenied?.isFailure).toBe(true);
        expect(upsertDenied?.result).toMatchObject({ code: "capability_denied" });

        const deleteDenied = yield* toolkit
          .handle("t3_reaper_rules_delete", { paths: [cacheDir] })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)),
          );
        expect(deleteDenied?.isFailure).toBe(true);
        expect(deleteDenied?.result).toMatchObject({ code: "capability_denied" });

        const remoteList = yield* toolkit
          .handle("t3_reaper_rules_list", { environmentId: remoteEnvId })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)?.result),
          );
        expect(remoteList).toMatchObject({ host: "remote-peer" });
      }).pipe(Effect.provide(makeLayer("approval-required")));

      yield* Effect.gen(function* () {
        const toolkit = yield* ReaperToolkit;
        yield* toolkit
          .handle("t3_reaper_rules_upsert", {
            environmentId: remoteEnvId,
            rules: [{ path: cacheDir, maxAgeDays: 7, keepLatest: 1 }],
          })
          .pipe(Stream.unwrap, Stream.runCollect);
      }).pipe(Effect.provide(makeLayer("full-access")));

      expect(forwardedCalls).toEqual([
        { tool: "t3_reaper_rules_list", envId: remoteEnvId },
        { tool: "t3_reaper_rules_upsert", envId: remoteEnvId },
      ]);
    }).pipe(Effect.scoped),
);

it.effect("aborts direct commit when caller mode drops before policy write", () =>
  Effect.gen(function* () {
    const root = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "reaper-race-")),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
    );
    const homeDir = NodePath.join(root, "home");
    const policyPath = NodePath.join(root, "policy.toml");
    const cacheDir = NodePath.join(homeDir, ".cache", "race-cache");
    NodeFS.mkdirSync(cacheDir, { recursive: true });

    let reads = 0;
    const layer = McpToolAccess.HandlersLayer.layer(ReaperHandlers.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ReaperProposals.layerAt({ policyPath, homeDir }),
          Layer.succeed(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("environment:race"),
            requestNamespace: "provider:race",
            thread: {
              threadId,
              providerSessionId: "provider:race",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
            client: undefined,
            capabilities: new Set(["orchestration" as const]),
            issuedAt: 0,
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: () => {
              reads += 1;
              return Effect.succeed(
                liveThreadShell(threadId, {
                  runtimeMode: reads === 1 ? "full-access" : "approval-required",
                }),
              );
            },
          }),
        ).pipe(
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "reaper-race-" })),
          Layer.provideMerge(ProcessRunner.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const toolkit = yield* ReaperToolkit;
      const outcome = yield* toolkit
        .handle("t3_reaper_rules_upsert", {
          rules: [{ path: cacheDir, maxAgeDays: 7, keepLatest: 1 }],
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)),
        );
      expect(outcome?.isFailure).toBe(true);
      expect(outcome?.result).toMatchObject({ code: "capability_denied" });
      expect(NodeFS.existsSync(policyPath)).toBe(false);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "allows fenced linked callers to queue Reaper rule proposals while blocking direct writes and read-only links",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "reaper-linked-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );
      const homeDir = NodePath.join(root, "home");
      const policyPath = NodePath.join(root, "policy.toml");
      const cacheDir = NodePath.join(homeDir, ".cache", "linked-cache");
      NodeFS.mkdirSync(cacheDir, { recursive: true });

      const makeLinkedLayer = (access: "approval-required" | "read-only") =>
        McpToolAccess.HandlersLayer.layer(ReaperHandlers.layer).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              ReaperProposals.layerAt({ policyPath, homeDir }),
              Layer.succeed(McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("environment:linked"),
                requestNamespace: "client:linked",
                thread: undefined,
                client: {
                  sessionId: "peer-session-1",
                  label: "Remote Mac",
                  access,
                  linked: true,
                },
                capabilities: new Set(["orchestration" as const]),
                issuedAt: 0,
              }),
              Layer.mock(ThreadManagement.ThreadManagementService)({}),
            ).pipe(
              Layer.provideMerge(ServerSettings.layerTest()),
              Layer.provideMerge(ServerConfig.layerTest(root, { prefix: "reaper-linked-" })),
              Layer.provideMerge(ProcessRunner.layer),
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );

      yield* Effect.gen(function* () {
        const toolkit = yield* ReaperToolkit;
        const proposed = yield* toolkit
          .handle("t3_reaper_propose_rules", {
            rules: [
              {
                path: cacheDir,
                maxAgeDays: 7,
                keepLatest: 1,
                deletes: "Old linked cache entries.",
                safeBecause: "Build regenerates them.",
              },
            ],
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)),
          );
        expect(proposed?.isFailure).toBe(false);
        expect(proposed?.result).toMatchObject({ applied: [], refused: [] });
        expect((proposed?.result as { queued?: unknown[] })?.queued).toHaveLength(1);
        expect(NodeFS.existsSync(policyPath)).toBe(false);

        const directUpsert = yield* toolkit
          .handle("t3_reaper_rules_upsert", {
            rules: [{ path: cacheDir, maxAgeDays: 7, keepLatest: 1 }],
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)),
          );
        expect(directUpsert?.isFailure).toBe(true);
        expect(directUpsert?.result).toMatchObject({ code: "capability_denied" });
      }).pipe(Effect.provide(makeLinkedLayer("approval-required")));

      yield* Effect.gen(function* () {
        const toolkit = yield* ReaperToolkit;
        const readOnlyProposal = yield* toolkit
          .handle("t3_reaper_propose_rules", {
            rules: [
              {
                path: cacheDir,
                maxAgeDays: 7,
                keepLatest: 1,
                deletes: "Old linked cache entries.",
                safeBecause: "Build regenerates them.",
              },
            ],
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((parts) => parts.at(-1)),
          );
        expect(readOnlyProposal?.isFailure).toBe(true);
        expect(readOnlyProposal?.result).toMatchObject({ code: "capability_denied" });
      }).pipe(Effect.provide(makeLinkedLayer("read-only")));
    }).pipe(Effect.scoped),
);

// oxlint-disable effecttsgo/node-builtin-import -- Pending agent-proposed reaper rules, stored beside the reaper stamps and accepted into policy.toml.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type {
  ReaperDeleteRulesResult,
  ReaperListRulesResult,
  ReaperProposalDecision,
  ReaperProposeRulesInput,
  ReaperProposeRulesResult,
  ReaperRuleProposalView,
  ReaperRuleUpsertInput,
  ReaperUpsertRulesResult,
} from "@t3tools/contracts/reaperProposals";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ReaperPolicy from "../ReaperPolicy.ts";
import * as ReaperPolicyStore from "../ReaperPolicyStore.ts";
import type { ReaperPolicyRule } from "../ReaperPolicyToml.ts";
import { makeGitTracksFiles } from "../ReaperRulePathChecks.ts";
import * as StorageManifest from "../StorageManifest.ts";
import {
  appendReaperAuditEntries,
  type ReaperRuleAuditEntry,
  type ReaperRuleAuditSource,
} from "./ReaperAuditLog.ts";
import {
  createReaperProposalFileStore,
  type ReaperProposalStoreError,
} from "./ReaperProposalFileStore.ts";
import { createProposalPreviewCache } from "./ReaperRulePreview.ts";

const MAX_PENDING = 50;
const MAX_PENDING_PER_THREAD = 20;
const RULE_CHECK_CONCURRENCY = 4;

export class ReaperProposalNotFoundError extends Schema.TaggedError<ReaperProposalNotFoundError>()(
  "ReaperProposalNotFoundError",
  { id: Schema.String },
) {
  override get message(): string {
    return `No pending cleanup rule proposal ${this.id}.`;
  }
}

export class ReaperProposalRefusedError extends Schema.TaggedError<ReaperProposalRefusedError>()(
  "ReaperProposalRefusedError",
  { id: Schema.String, reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export class ReaperProposals extends Context.Service<
  ReaperProposals,
  {
    readonly list: Effect.Effect<ReadonlyArray<ReaperRuleProposalView>, ReaperProposalStoreError>;
    readonly listRules: Effect.Effect<
      ReaperListRulesResult,
      ReaperProposalRefusedError | ReaperProposalStoreError
    >;
    readonly propose: (
      input: Omit<ReaperProposeRulesInput, "environmentId"> & { readonly threadId?: ThreadId },
    ) => Effect.Effect<ReaperProposeRulesResult, ReaperProposalStoreError>;
    readonly upsertRules: (input: {
      readonly rules: ReadonlyArray<ReaperRuleUpsertInput>;
      readonly source: ReaperRuleAuditSource;
      readonly threadId?: ThreadId;
      readonly beforeCommit?: Effect.Effect<void, OrchestratorMcpFailure>;
    }) => Effect.Effect<
      ReaperUpsertRulesResult,
      ReaperProposalRefusedError | ReaperProposalStoreError | OrchestratorMcpFailure
    >;
    readonly deleteRules: (input: {
      readonly paths: ReadonlyArray<string>;
      readonly source: ReaperRuleAuditSource;
      readonly threadId?: ThreadId;
      readonly beforeCommit?: Effect.Effect<void, OrchestratorMcpFailure>;
    }) => Effect.Effect<
      ReaperDeleteRulesResult,
      ReaperProposalRefusedError | ReaperProposalStoreError | OrchestratorMcpFailure
    >;
    readonly decide: (
      input: ReaperProposalDecision,
    ) => Effect.Effect<
      ReadonlyArray<ReaperRuleProposalView>,
      ReaperProposalNotFoundError | ReaperProposalRefusedError | ReaperProposalStoreError
    >;
    readonly savePolicy: (
      rules: ReadonlyArray<ReaperPolicyRule>,
    ) => Effect.Effect<ReaperPolicy.ReaperPolicyDocument, ReaperProposalRefusedError>;
  }
>()("t3/devtools/reaper/ReaperProposals") {}

const make = Effect.fn("ReaperProposals.make")(function* (options: {
  readonly policyPath: string;
  readonly homeDir: string;
}) {
  const config = yield* ServerConfig.ServerConfig;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const storePath = NodePath.join(config.stateDir, "reaper", "proposals.json");
  const { read: readStore, write: writeStore } = createReaperProposalFileStore(storePath);
  const permit = yield* Semaphore.make(1);
  const platform = yield* HostProcess.Platform;
  const uid = (yield* HostProcess.UserId) ?? -1;
  const tracksFiles = yield* makeGitTracksFiles();

  const manifest = settingsService.getSettings.pipe(
    Effect.orElseSucceed(() => ({ providerInstances: {} })),
    Effect.map((settings) => StorageManifest.buildStorageManifestFromSettings(config, settings)),
  );
  const protectedRoots = (m: StorageManifest.StorageManifest) =>
    m.entries.filter((e) => e.trust === "history").map((e) => e.path);

  const previewCache = createProposalPreviewCache({
    uid,
    platform,
    homeDir: options.homeDir,
    tracksFiles,
    readManifest: manifest,
  });

  const list = permit.withPermits(1)(readStore).pipe(Effect.flatMap(previewCache.attach));

  const listRules = Effect.gen(function* () {
    const m = yield* manifest;
    const roots = protectedRoots(m);
    return yield* permit.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Effect.promise(() =>
          ReaperPolicyStore.readReaperPolicyStrict(roots, options.policyPath),
        );
        if (!current.ok) {
          return yield* new ReaperProposalRefusedError({ id: "policy", reason: current.error });
        }
        const proposals = yield* readStore;
        return {
          host: m.host,
          policyPath: current.document.policyPath,
          rules: current.document.rules,
          proposals,
          protectedHistoryRoots: current.document.protectedHistoryRoots,
        };
      }),
    );
  });

  const propose = Effect.fn("ReaperProposals.propose")(function* (
    input: Omit<ReaperProposeRulesInput, "environmentId"> & { readonly threadId?: ThreadId },
  ) {
    const m = yield* manifest;
    const roots = protectedRoots(m);
    const proposedAt = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    const checks = yield* Effect.forEach(
      input.rules,
      (rule) =>
        Effect.promise(() =>
          ReaperPolicy.validateReaperPolicyRules(
            [{ ...rule, enabled: true }],
            roots,
            options.homeDir,
            tracksFiles,
            { agentProposal: true },
          ),
        ).pipe(Effect.map((checked) => ({ rule, checked }))),
      { concurrency: RULE_CHECK_CONCURRENCY },
    );
    return yield* permit.withPermits(1)(
      Effect.gen(function* () {
        const current = ReaperPolicyStore.readReaperPolicySync(roots, options.policyPath);
        let pending = [...(yield* readStore)];
        const queued: Array<{ id: string; path: string }> = [];
        const refused: Array<{ path: string; reason: string }> = [];
        for (const { rule, checked } of checks) {
          if (!checked.ok) {
            refused.push({ path: rule.path, reason: checked.error });
            continue;
          }
          const path = checked.rules[0]!.path;
          const existingRule = current.rules.find(
            (r) =>
              r.path.trim() === path ||
              ReaperPolicy.resolveCanonicalPath(r.path, options.homeDir) === path,
          );
          if (existingRule !== undefined) {
            refused.push({
              path,
              reason: `A cleanup rule for ${path} already exists (maxAgeDays=${existingRule.maxAgeDays}, keepLatest=${existingRule.keepLatest}, enabled=${existingRule.enabled}).`,
            });
            continue;
          }
          if (pending.some((p) => p.path === path)) {
            refused.push({ path, reason: `A proposal for ${path} already waits for the user.` });
            continue;
          }
          const fromThisThread = pending.filter((p) => p.threadId === input.threadId).length;
          if (pending.length >= MAX_PENDING || fromThisThread >= MAX_PENDING_PER_THREAD) {
            refused.push({ path, reason: "Too many proposals wait for the user already." });
            continue;
          }
          const id = `reaper-proposal:${NodeCrypto.randomUUID()}`;
          pending.push({
            ...rule,
            path,
            id,
            host: m.host,
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
            proposedAt,
          });
          queued.push({ id, path });
        }
        if (queued.length > 0) yield* writeStore(pending);
        return { queued, applied: [], refused };
      }),
    );
  });

  const upsertRules = Effect.fn("ReaperProposals.upsertRules")(function* (input: {
    readonly rules: ReadonlyArray<ReaperRuleUpsertInput>;
    readonly source: ReaperRuleAuditSource;
    readonly threadId?: ThreadId;
    readonly beforeCommit?: Effect.Effect<void, OrchestratorMcpFailure>;
  }) {
    const m = yield* manifest;
    const roots = protectedRoots(m);
    const timestamp = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    return yield* permit.withPermits(1)(
      Effect.gen(function* () {
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
        let authFailure: OrchestratorMcpFailure | undefined;
        const beforeCommit =
          input.beforeCommit === undefined
            ? undefined
            : async () => {
                const checked = await runPromise(Effect.result(input.beforeCommit!));
                if (Result.isFailure(checked)) {
                  authFailure = checked.failure;
                  return checked.failure.message;
                }
                return null;
              };
        const written = yield* Effect.promise(() =>
          ReaperPolicyStore.upsertReaperPolicyRules(
            input.rules,
            roots,
            options.policyPath,
            options.homeDir,
            tracksFiles,
            beforeCommit === undefined ? undefined : { beforeCommit },
          ).catch((cause: unknown) => ({ ok: false as const, error: String(cause) })),
        );
        if (authFailure !== undefined) return yield* authFailure;
        if (!written.ok) {
          return yield* new ReaperProposalRefusedError({ id: "policy", reason: written.error });
        }
        if (written.applied.length > 0) {
          const appliedPaths = new Set(written.applied.map((a) => a.path));
          const pending = yield* readStore;
          const remaining = pending.filter((p) => !appliedPaths.has(p.path));
          if (remaining.length !== pending.length) {
            for (const p of pending) {
              if (appliedPaths.has(p.path)) previewCache.invalidate(p.id);
            }
            yield* writeStore(remaining);
          }
          const metadataByPath = new Map<string, ReaperRuleUpsertInput>();
          for (const rule of input.rules) {
            metadataByPath.set(ReaperPolicy.resolveCanonicalPath(rule.path, options.homeDir), rule);
          }
          const auditEntries: ReaperRuleAuditEntry[] = written.applied.map((item) => {
            const meta = metadataByPath.get(item.path);
            return {
              timestamp,
              action: item.action,
              source: input.source,
              host: m.host,
              path: item.path,
              maxAgeDays: item.maxAgeDays,
              keepLatest: item.keepLatest,
              enabled: item.enabled,
              ...(item.previous === undefined ? {} : { previous: item.previous }),
              ...(meta?.deletes === undefined ? {} : { deletes: meta.deletes }),
              ...(meta?.safeBecause === undefined ? {} : { safeBecause: meta.safeBecause }),
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
            };
          });
          yield* appendReaperAuditEntries(config.stateDir, auditEntries);
        }
        return { applied: written.applied, refused: written.refused };
      }),
    );
  });

  const deleteRules = Effect.fn("ReaperProposals.deleteRules")(function* (input: {
    readonly paths: ReadonlyArray<string>;
    readonly source: ReaperRuleAuditSource;
    readonly threadId?: ThreadId;
    readonly beforeCommit?: Effect.Effect<void, OrchestratorMcpFailure>;
  }) {
    const m = yield* manifest;
    const roots = protectedRoots(m);
    const timestamp = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    return yield* permit.withPermits(1)(
      Effect.gen(function* () {
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
        let authFailure: OrchestratorMcpFailure | undefined;
        const beforeCommit =
          input.beforeCommit === undefined
            ? undefined
            : async () => {
                const checked = await runPromise(Effect.result(input.beforeCommit!));
                if (Result.isFailure(checked)) {
                  authFailure = checked.failure;
                  return checked.failure.message;
                }
                return null;
              };
        const written = yield* Effect.promise(() =>
          ReaperPolicyStore.deleteReaperPolicyRules(
            input.paths,
            roots,
            options.policyPath,
            options.homeDir,
            beforeCommit === undefined ? undefined : { beforeCommit },
          ).catch((cause: unknown) => ({ ok: false as const, error: String(cause) })),
        );
        if (authFailure !== undefined) return yield* authFailure;
        if (!written.ok) {
          return yield* new ReaperProposalRefusedError({ id: "policy", reason: written.error });
        }
        if (written.deleted.length > 0) {
          const auditEntries: ReaperRuleAuditEntry[] = written.deleted.map((item) => ({
            timestamp,
            action: "deleted",
            source: input.source,
            host: m.host,
            path: item.path,
            previous: item.previous,
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
          }));
          yield* appendReaperAuditEntries(config.stateDir, auditEntries);
        }
        return { deleted: written.deleted, notFound: written.notFound };
      }),
    );
  });

  const decide = Effect.fn("ReaperProposals.decide")(function* (input: ReaperProposalDecision) {
    const m = yield* manifest;
    const roots = protectedRoots(m);
    const timestamp = DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis));
    const remaining = yield* permit.withPermits(1)(
      Effect.gen(function* () {
        const pending = yield* readStore;
        const proposal = pending.find((p) => p.id === input.id);
        if (proposal === undefined) {
          return yield* new ReaperProposalNotFoundError({ id: input.id });
        }
        if (input.decision === "accept") {
          const written = yield* Effect.promise(() =>
            ReaperPolicyStore.appendAcceptedReaperPolicyRule(
              {
                path: proposal.path,
                maxAgeDays: proposal.maxAgeDays,
                keepLatest: proposal.keepLatest,
                enabled: true,
              },
              roots,
              options.policyPath,
              options.homeDir,
              tracksFiles,
            ).catch((cause: unknown) => ({ ok: false as const, error: String(cause) })),
          );
          if (!written.ok) {
            return yield* new ReaperProposalRefusedError({ id: input.id, reason: written.error });
          }
          yield* appendReaperAuditEntries(config.stateDir, [
            {
              timestamp,
              action: "created",
              source: "proposal-accepted",
              host: m.host,
              path: proposal.path,
              maxAgeDays: proposal.maxAgeDays,
              keepLatest: proposal.keepLatest,
              enabled: true,
              deletes: proposal.deletes,
              safeBecause: proposal.safeBecause,
              ...(proposal.threadId === undefined ? {} : { threadId: proposal.threadId }),
            },
          ]);
        }
        previewCache.invalidate(input.id);
        const remaining = pending.filter((p) => p.id !== input.id);
        yield* writeStore(remaining);
        return remaining;
      }),
    );
    return yield* previewCache.attach(remaining);
  });

  const savePolicy = Effect.fn("ReaperProposals.savePolicy")(function* (
    rules: ReadonlyArray<ReaperPolicyRule>,
  ) {
    const roots = protectedRoots(yield* manifest);
    return yield* permit.withPermits(1)(
      Effect.gen(function* () {
        const written = yield* Effect.promise(() =>
          ReaperPolicyStore.writeReaperPolicy(
            rules,
            roots,
            options.policyPath,
            options.homeDir,
            tracksFiles,
          ).catch((cause: unknown) => ({ ok: false as const, error: String(cause) })),
        );
        if (!written.ok) {
          return yield* new ReaperProposalRefusedError({ id: "policy", reason: written.error });
        }
        const savedPaths = new Set(
          written.document.rules.map((r) =>
            ReaperPolicy.resolveCanonicalPath(r.path, options.homeDir),
          ),
        );
        const pending = yield* readStore.pipe(Effect.orElseSucceed(() => []));
        const remaining = pending.filter(
          (p) => !savedPaths.has(ReaperPolicy.resolveCanonicalPath(p.path, options.homeDir)),
        );
        if (remaining.length !== pending.length) {
          for (const p of pending) {
            if (savedPaths.has(ReaperPolicy.resolveCanonicalPath(p.path, options.homeDir))) {
              previewCache.invalidate(p.id);
            }
          }
          yield* writeStore(remaining).pipe(Effect.ignore);
        }
        return written.document;
      }),
    );
  });

  return ReaperProposals.of({
    list,
    listRules,
    propose,
    upsertRules,
    deleteRules,
    decide,
    savePolicy,
  });
});

/** For tests: a policy file and home other than the user's. */
export const layerAt = (options: { readonly policyPath: string; readonly homeDir: string }) =>
  Layer.effect(ReaperProposals, make(options));

export const layer = Layer.effect(
  ReaperProposals,
  Effect.suspend(() =>
    make({ policyPath: ReaperPolicy.defaultReaperPolicyPath(), homeDir: NodeOS.homedir() }),
  ),
);

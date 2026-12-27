// oxlint-disable effecttsgo/node-builtin-import -- Expands per-instance homePath/binaryPath overrides for the shared @t3tools/playbook challenge runner.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { repoBypasses } from "@t3tools/playbook/bypass";
import {
  providerDriver,
  type ChallengeCandidateSpec,
  type ChallengeDriverKind,
} from "@t3tools/playbook/challengeProviders";
import { PlaybookChallengeReply } from "@t3tools/playbook/challengeReply";
import {
  computeChallengeTimeouts,
  createCliChallengeModel,
} from "@t3tools/playbook/challengeRunner";
import {
  runChallenge,
  type ChallengeModel,
  type ChallengeOutcome,
} from "@t3tools/playbook/challenger";
import { repoName, repoRoot } from "@t3tools/playbook/git";
import { defaultPlaybookStateDir } from "@t3tools/playbook/statsStore";
import { isAntigravityAccountPoolingEnabled } from "@t3tools/shared/antigravityPool";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import * as AntigravityPoolRouter from "../provider/AntigravityPoolRouter.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as UsageLimitSources from "../usage/UsageLimitSources.ts";
import * as DevtoolsConfig from "./DevtoolsConfig.ts";

export interface ServerChallengeRequest {
  readonly repoDir: string;
  readonly exceptions: unknown;
  readonly base?: string | undefined;
  readonly tip?: string | undefined;
  readonly advisory?: boolean | undefined;
  readonly threadId?: string | undefined;
}

export type AntigravityChallengeRunner = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly effort: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}) => Promise<PlaybookChallengeReply>;

function asCliDriver(raw: string | null | undefined): ChallengeDriverKind | null {
  if (raw === "codex" || raw === "claudeAgent" || raw === "antigravity" || raw === "grok") {
    return raw;
  }
  return null;
}

function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return NodeOS.homedir();
  if (trimmed.startsWith("~/")) return NodePath.join(NodeOS.homedir(), trimmed.slice(2));
  return trimmed;
}

function resolveCliCandidate(
  candidate: DevtoolsConfig.ResolvedModelCandidate,
  providerInstances: ServerSettings["providerInstances"] | undefined,
): ChallengeCandidateSpec | null {
  const entry = providerInstances?.[candidate.provider as ProviderInstanceId];
  const driver = entry ? asCliDriver(entry.driver) : providerDriver(candidate.provider);
  if (!driver || driver === "antigravity") return null;

  if (entry) {
    if (Array.isArray(entry.environment) && entry.environment.length > 0) return null;
    const cfg = entry.config as Record<string, unknown> | undefined;
    const binaryPath =
      typeof cfg?.binaryPath === "string" && cfg.binaryPath.trim()
        ? expandHome(cfg.binaryPath)
        : undefined;
    const homePath =
      typeof cfg?.homePath === "string" && cfg.homePath.trim()
        ? expandHome(cfg.homePath)
        : undefined;
    if (driver === "codex") {
      const hasShadowHome =
        typeof cfg?.shadowHomePath === "string" && cfg.shadowHomePath.trim().length > 0;
      if (cfg?.setupMode === "managed" || hasShadowHome) return null;
      if (candidate.provider !== "codex" && !homePath) return null;
    } else if (driver === "claudeAgent") {
      if (candidate.provider !== "claudeAgent" && !homePath) return null;
    }
    const envOverrides =
      homePath && driver === "codex"
        ? { CODEX_HOME: homePath }
        : homePath && driver === "claudeAgent"
          ? { CLAUDE_CONFIG_DIR: homePath }
          : undefined;
    return {
      provider: candidate.provider,
      driver,
      model: candidate.model,
      effort: candidate.effort,
      isDefault: candidate.isDefault,
      ...(binaryPath ? { binaryPath } : {}),
      ...(envOverrides ? { envOverrides } : {}),
    };
  }

  if (candidate.provider !== driver) return null;
  return {
    provider: candidate.provider,
    driver,
    model: candidate.model,
    effort: candidate.effort,
    isDefault: candidate.isDefault,
  };
}

function isQuotaOrLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b(?:429|quota|rate.?limit|usage.?limit|exhausted)\b/i.test(message);
}

type ExecutionStep =
  | { readonly kind: "cli"; readonly spec: ChallengeCandidateSpec }
  | {
      readonly kind: "antigravity";
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly effort: string;
      readonly isDefault: boolean;
    };

export function planChallengeCandidates(
  plan: DevtoolsConfig.ResolvedRolePlan,
  providerInstances?: ServerSettings["providerInstances"] | undefined,
): ReadonlyArray<ChallengeCandidateSpec> {
  const out: ChallengeCandidateSpec[] = [];
  for (const candidate of plan.candidates) {
    if (!candidate.available) continue;
    const resolved = resolveCliCandidate(candidate, providerInstances);
    if (resolved) out.push(resolved);
  }
  return out;
}

function buildExecutionSteps(
  plan: DevtoolsConfig.ResolvedRolePlan,
  options: {
    readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
    readonly hasAntigravityRunner: boolean;
    readonly antigravityPoolOrder?: ReadonlyArray<ProviderInstanceId> | undefined;
    readonly antigravityPoolOrderByModel?:
      | ReadonlyMap<string, ReadonlyArray<ProviderInstanceId>>
      | undefined;
  },
): ReadonlyArray<ExecutionStep> {
  const steps: ExecutionStep[] = [];
  const seenAntigravity = new Set<string>();
  for (const candidate of plan.candidates) {
    if (!candidate.available) continue;
    const entry = options.providerInstances?.[candidate.provider as ProviderInstanceId];
    const driver = entry ? asCliDriver(entry.driver) : providerDriver(candidate.provider);
    if (driver === "antigravity") {
      if (!options.hasAntigravityRunner) continue;
      const targets =
        options.antigravityPoolOrderByModel !== undefined
          ? (options.antigravityPoolOrderByModel.get(candidate.model) ?? [])
          : options.antigravityPoolOrder !== undefined
            ? options.antigravityPoolOrder
            : [ProviderInstanceId.make(candidate.provider)];
      for (const instanceId of targets) {
        const key = `${instanceId}:${candidate.model}:${candidate.effort}`;
        if (seenAntigravity.has(key)) continue;
        seenAntigravity.add(key);
        steps.push({
          kind: "antigravity",
          instanceId,
          model: candidate.model,
          effort: candidate.effort,
          isDefault: candidate.isDefault && steps.length === 0,
        });
      }
      continue;
    }
    const cli = resolveCliCandidate(candidate, options.providerInstances);
    if (cli) steps.push({ kind: "cli", spec: cli });
  }
  return steps;
}

export function makeChallengeModel(
  plan: DevtoolsConfig.ResolvedRolePlan,
  timeoutSec: number,
  options: {
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
    readonly runAntigravityCandidate?: AntigravityChallengeRunner | undefined;
    readonly antigravityPoolOrder?: ReadonlyArray<ProviderInstanceId> | undefined;
    readonly antigravityPoolOrderByModel?:
      | ReadonlyMap<string, ReadonlyArray<ProviderInstanceId>>
      | undefined;
    readonly onAntigravityQuotaError?: ((instanceId: ProviderInstanceId) => void) | undefined;
  } = {},
): ChallengeModel | null {
  const steps = buildExecutionSteps(plan, {
    providerInstances: options.providerInstances,
    hasAntigravityRunner: options.runAntigravityCandidate !== undefined,
    antigravityPoolOrder: options.antigravityPoolOrder,
    antigravityPoolOrderByModel: options.antigravityPoolOrderByModel,
  });
  if (steps.length === 0) return null;
  if (steps.every((step) => step.kind === "cli")) {
    const cliCandidates = steps.map((step) => step.spec);
    return createCliChallengeModel(options.env ?? process.env, {
      candidates: cliCandidates,
      timeoutSec,
    });
  }
  const env = options.env ?? process.env;
  const runAntigravity = options.runAntigravityCandidate!;
  return async ({ cwd, prompt, signal }) => {
    const { totalMs } = computeChallengeTimeouts(prompt.length, timeoutSec);
    let lastError: unknown;
    for (let index = 0; index < steps.length; index += 1) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Challenge aborted");
      }
      const step = steps[index]!;
      if (step.kind === "cli") {
        const cliModel = createCliChallengeModel(env, { candidates: [step.spec], timeoutSec });
        if (!cliModel) continue;
        try {
          const result = await cliModel({ cwd, prompt, signal });
          return {
            ...result,
            fallbackUsed: !step.spec.isDefault || index > 0 || result.fallbackUsed,
          };
        } catch (error) {
          lastError = error;
          continue;
        }
      }
      try {
        const reply = await runAntigravity({
          instanceId: step.instanceId,
          model: step.model,
          effort: step.effort,
          cwd,
          prompt,
          timeoutMs: totalMs,
          signal,
        });
        return {
          reply,
          reviewer: { model: step.model, provider: step.instanceId, effort: step.effort },
          fallbackUsed: !step.isDefault || index > 0,
        };
      } catch (error) {
        lastError = error;
        if (isQuotaOrLimitError(error)) {
          options.onAntigravityQuotaError?.(step.instanceId);
        }
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(lastError ? String(lastError) : "No playbook challenge candidate succeeded");
  };
}

export const prepareServerChallenge = Effect.fn("PlaybookChallengeService.prepare")(function* (
  request: ServerChallengeRequest,
) {
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const limitSourcesOpt = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService);
  const textGenerationOpt = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const poolRouterOpt = yield* Effect.serviceOption(AntigravityPoolRouter.AntigravityPoolRouter);
  const providers = Option.isSome(providerRegistry)
    ? yield* providerRegistry.value.getProviders.pipe(Effect.orElseSucceed(() => []))
    : [];
  const limitSources = Option.isSome(limitSourcesOpt)
    ? yield* limitSourcesOpt.value.current.pipe(Effect.orElseSucceed(() => []))
    : [];
  const serverSettings = Option.isSome(settingsOpt)
    ? yield* settingsOpt.value.getSettings.pipe(Effect.orElseSucceed(() => null))
    : null;
  const providerInstances = serverSettings?.providerInstances;
  const antigravityPoolingEnabled = isAntigravityAccountPoolingEnabled(serverSettings);
  const config = DevtoolsConfig.readDevtoolsHostConfig();
  const plan = DevtoolsConfig.resolveReviewRolePlan("playbook_challenge", config, {
    providers,
    limitSources,
    antigravityPoolingEnabled,
  });
  let antigravityPoolOrderByModel:
    | ReadonlyMap<string, ReadonlyArray<ProviderInstanceId>>
    | undefined;
  if (antigravityPoolingEnabled && Option.isSome(poolRouterOpt)) {
    const byModel = new Map<string, ReadonlyArray<ProviderInstanceId>>();
    for (const candidate of plan.candidates) {
      if (!candidate.available) continue;
      const entry = providerInstances?.[candidate.provider as ProviderInstanceId];
      const driver = entry ? asCliDriver(entry.driver) : providerDriver(candidate.provider);
      if (driver !== "antigravity" || byModel.has(candidate.model)) continue;
      const ranked = yield* poolRouterOpt.value.rankAccounts({
        model: candidate.model,
        requireAdvertisedModel: true,
      });
      byModel.set(
        candidate.model,
        ranked.map((rankedAccount) => rankedAccount.provider.instanceId),
      );
    }
    antigravityPoolOrderByModel = byModel;
  }
  const services = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(services);
  const runPromise = Effect.runPromiseWith(services);
  const runAntigravityCandidate: AntigravityChallengeRunner | undefined = Option.isSome(
    textGenerationOpt,
  )
    ? async ({ instanceId, model, effort, cwd, prompt, timeoutMs, signal }) => {
        const effect = textGenerationOpt.value.generatePlaybookChallenge({
          cwd,
          prompt,
          outputSchema: PlaybookChallengeReply,
          modelSelection: {
            instanceId,
            model,
            options: [
              { id: "thinking_level", value: effort },
              { id: "thought_level", value: effort },
            ],
          },
          timeoutMs,
          disableFallback: true,
        });
        const fiber = runFork(effect);
        const onAbort = () => {
          void runPromise(Fiber.interrupt(fiber));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          return await runPromise(Fiber.join(fiber));
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      }
    : undefined;
  const onAntigravityQuotaError = Option.isSome(poolRouterOpt)
    ? (instanceId: ProviderInstanceId) => {
        void runPromise(poolRouterOpt.value.recordQuotaFailure({ instanceId }));
      }
    : undefined;
  const root = repoRoot(request.repoDir);
  const now = DateTime.formatIso(yield* DateTime.now);
  const run = (signal: AbortSignal): Promise<ChallengeOutcome> =>
    runChallenge({
      root,
      repo: repoName(root),
      bypasses: repoBypasses(request.exceptions, repoName(root)),
      model: makeChallengeModel(plan, config.challenge_timeout_s, {
        providerInstances,
        runAntigravityCandidate,
        antigravityPoolOrderByModel,
        onAntigravityQuotaError,
      }),
      now,
      stateDir: defaultPlaybookStateDir(),
      base: request.base,
      tip: request.tip,
      advisory: request.advisory,
      threadId: request.threadId,
      signal,
    }).then((outcome) => ({ ...outcome, prompt: null }));
  return { run, plan };
});

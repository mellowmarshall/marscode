// oxlint-disable effecttsgo/node-builtin-import -- Expands per-instance homePath/binaryPath overrides for the shared @t3tools/playbook challenge runner.
/**
 * The server's declaration challenge: resolves the usage-aware `playbook_challenge` role plan
 * via DevtoolsConfig and delegates execution to the single `@t3tools/playbook/challengeRunner`.
 */
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { repoBypasses } from "@t3tools/playbook/bypass";
import {
  providerDriver,
  type ChallengeCandidateSpec,
  type ChallengeDriverKind,
} from "@t3tools/playbook/challengeProviders";
import { createCliChallengeModel } from "@t3tools/playbook/challengeRunner";
import {
  runChallenge,
  type ChallengeModel,
  type ChallengeOutcome,
} from "@t3tools/playbook/challenger";
import { repoName, repoRoot } from "@t3tools/playbook/git";
import { defaultPlaybookStateDir } from "@t3tools/playbook/statsStore";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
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

/**
 * Resolve CLI overrides for one role-plan candidate, or return `null` when the instance requires
 * server-only runtime isolation (managed Codex broker/shadow home, authOverlay shadowHomePath,
 * Antigravity managed profile dirs/env, per-instance environment vars, or an isolated multi-account
 * profile) that the raw CLI runner cannot faithfully enforce.
 */
function resolveCliCandidate(
  candidate: DevtoolsConfig.ResolvedModelCandidate,
  providerInstances: ServerSettings["providerInstances"] | undefined,
): ChallengeCandidateSpec | null {
  const entry = providerInstances?.[candidate.provider as ProviderInstanceId];
  const driver = entry ? asCliDriver(entry.driver) : providerDriver(candidate.provider);
  // Every Antigravity instance uses a server-managed profile dir and auth env vars.
  if (!driver || driver === "antigravity") return null;

  if (entry) {
    // Raw CLI spawning cannot safely resolve or inject per-instance secrets/environment overrides.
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
      // Managed and auth-overlay Codex accounts rely on CodexManagedRuntime / shadow home sync.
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

  // Without ServerSettings metadata, refuse secondary instance IDs that would silently hit defaults.
  if (candidate.provider !== driver) return null;
  return {
    provider: candidate.provider,
    driver,
    model: candidate.model,
    effort: candidate.effort,
    isDefault: candidate.isDefault,
  };
}

/** Map a server-resolved role plan to ordered CLI-isolatable candidate specs for the shared runner. */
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

/** Build the server's ChallengeModel by delegating the ranked plan to `@t3tools/playbook/challengeRunner`. */
export function makeChallengeModel(
  plan: DevtoolsConfig.ResolvedRolePlan,
  timeoutSec: number,
  options: {
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
  } = {},
): ChallengeModel | null {
  const candidates = planChallengeCandidates(plan, options.providerInstances);
  return createCliChallengeModel(options.env ?? process.env, { candidates, timeoutSec });
}

/** Resolve the role plan and clock now; the returned run is started (and aborted) by its caller. */
export const prepareServerChallenge = Effect.fn("PlaybookChallengeService.prepare")(function* (
  request: ServerChallengeRequest,
) {
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const limitSourcesOpt = yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources);
  const settingsOpt = yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService);
  const providers = Option.isSome(providerRegistry)
    ? yield* providerRegistry.value.getProviders.pipe(Effect.orElseSucceed(() => []))
    : [];
  const limitSources = Option.isSome(limitSourcesOpt)
    ? yield* limitSourcesOpt.value.current.pipe(Effect.orElseSucceed(() => []))
    : [];
  const providerInstances = Option.isSome(settingsOpt)
    ? (yield* settingsOpt.value.getSettings.pipe(Effect.orElseSucceed(() => null)))
        ?.providerInstances
    : undefined;
  const config = DevtoolsConfig.readDevtoolsHostConfig();
  const plan = DevtoolsConfig.resolveReviewRolePlan("playbook_challenge", config, {
    providers,
    limitSources,
  });
  const root = repoRoot(request.repoDir);
  const now = DateTime.formatIso(yield* DateTime.now);
  const run = (signal: AbortSignal): Promise<ChallengeOutcome> =>
    runChallenge({
      root,
      repo: repoName(root),
      bypasses: repoBypasses(request.exceptions, repoName(root)),
      model: makeChallengeModel(plan, config.challenge_timeout_s, { providerInstances }),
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

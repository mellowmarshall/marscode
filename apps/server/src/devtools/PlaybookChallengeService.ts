// oxlint-disable effecttsgo/node-builtin-import -- Expands per-instance homePath overrides for the shared @t3tools/playbook challenge runner.
/**
 * The server's declaration challenge: resolves the usage-aware `playbook_challenge` role plan
 * via DevtoolsConfig and delegates execution to the single `@t3tools/playbook/challengeRunner`.
 */
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ProviderInstanceId, ServerSettings } from "@t3tools/contracts";
import { repoBypasses } from "@t3tools/playbook/bypass";
import { providerDriver, type ChallengeCandidateSpec } from "@t3tools/playbook/challengeProviders";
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

function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return NodeOS.homedir();
  if (trimmed.startsWith("~/")) return NodePath.join(NodeOS.homedir(), trimmed.slice(2));
  return trimmed;
}

function candidateOverridesForInstance(
  provider: string,
  providerInstances: ServerSettings["providerInstances"] | undefined,
): {
  readonly binaryPath?: string | undefined;
  readonly envOverrides?: Readonly<Record<string, string>> | undefined;
} {
  const entry = providerInstances?.[provider as ProviderInstanceId];
  if (!entry) return {};
  const cfg = entry.config as Record<string, unknown> | undefined;
  const binaryPath =
    typeof cfg?.binaryPath === "string" && cfg.binaryPath.trim()
      ? cfg.binaryPath.trim()
      : undefined;
  const homePath =
    typeof cfg?.homePath === "string" && cfg.homePath.trim() ? expandHome(cfg.homePath) : undefined;
  const driver = providerDriver(provider);
  const envOverrides =
    homePath && driver === "codex"
      ? { CODEX_HOME: homePath }
      : homePath && driver === "claudeAgent"
        ? { CLAUDE_CONFIG_DIR: homePath }
        : undefined;
  return {
    ...(binaryPath ? { binaryPath } : {}),
    ...(envOverrides ? { envOverrides } : {}),
  };
}

/** Map a server-resolved role plan to ordered candidate specs for the shared CLI challenge runner. */
export function planChallengeCandidates(
  plan: DevtoolsConfig.ResolvedRolePlan,
  providerInstances?: ServerSettings["providerInstances"] | undefined,
): ReadonlyArray<ChallengeCandidateSpec> {
  return plan.candidates
    .filter((candidate) => candidate.available)
    .map((candidate) => ({
      provider: candidate.provider,
      model: candidate.model,
      effort: candidate.effort,
      isDefault: candidate.isDefault,
      ...candidateOverridesForInstance(candidate.provider, providerInstances),
    }));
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

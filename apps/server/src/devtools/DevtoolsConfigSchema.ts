// Host-owned DevTools config schema, defaults, validation, normalization, and patch merging.
import { normalizeProviderId } from "@t3tools/playbook/modelClassify";

const VALID_REVIEW_EFFORTS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultrathink",
] as const;

export type ReviewEffort = (typeof VALID_REVIEW_EFFORTS)[number];

export interface ReviewModelSpec {
  readonly provider: string;
  readonly model: string;
  readonly effort: ReviewEffort;
}

export interface ReviewRoleConfig {
  readonly default: ReviewModelSpec;
  readonly fallbacks: ReadonlyArray<ReviewModelSpec>;
  readonly min_remaining_pct: number;
}

export interface DevtoolsHostConfig {
  readonly challenge_timeout_s: number;
  readonly playbook_challenge: ReviewRoleConfig;
  readonly ship_queue_review: ReviewRoleConfig;
  readonly guards: {
    readonly request_timeout_s: number;
    readonly grant_ttl_s: number;
  };
  readonly jobs: {
    readonly default_stall_minutes: number;
  };
}

export const DEFAULT_DEVTOOLS_HOST_CONFIG: DevtoolsHostConfig = {
  challenge_timeout_s: 900,
  playbook_challenge: {
    default: { provider: "codex", model: "auto:astra", effort: "medium" },
    fallbacks: [],
    min_remaining_pct: 10,
  },
  ship_queue_review: {
    default: { provider: "claudeAgent", model: "claude-fable-5-2", effort: "high" },
    fallbacks: [
      { provider: "codex", model: "gpt-6.2-sol", effort: "high" },
      { provider: "antigravity", model: "gemini-4-neon", effort: "high" },
    ],
    min_remaining_pct: 10,
  },
  guards: {
    request_timeout_s: 300,
    grant_ttl_s: 120,
  },
  jobs: {
    default_stall_minutes: 15,
  },
};

const VALID_EFFORT_SET = new Set<string>(VALID_REVIEW_EFFORTS);
const SAFE_PROVIDER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9.:/_@[\]-]{1,128}$/;

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.round(raw)));
}

function parseReviewModelSpec(raw: unknown): ReviewModelSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const provider = normalizeProviderId(obj.provider);
  const model = typeof obj.model === "string" ? obj.model.trim() : "";
  const rawEffort = typeof obj.effort === "string" ? obj.effort.trim().toLowerCase() : "medium";
  if (!provider || !SAFE_PROVIDER_RE.test(provider)) return null;
  if (!model || !SAFE_MODEL_RE.test(model)) return null;
  const effort: ReviewEffort = VALID_EFFORT_SET.has(rawEffort)
    ? (rawEffort as ReviewEffort)
    : "medium";
  return { provider, model, effort };
}

function parseRoleConfig(raw: unknown, defaults: ReviewRoleConfig): ReviewRoleConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      default: { ...defaults.default },
      fallbacks: defaults.fallbacks.map((item) => ({ ...item })),
      min_remaining_pct: defaults.min_remaining_pct,
    };
  }
  const obj = raw as Record<string, unknown>;
  const def = parseReviewModelSpec(obj.default) ?? { ...defaults.default };
  const seen = new Set<string>([`${def.provider}:${def.model}:${def.effort}`]);
  const fallbacks: ReviewModelSpec[] = [];
  if (Array.isArray(obj.fallbacks)) {
    for (const item of obj.fallbacks) {
      const parsed = parseReviewModelSpec(item);
      if (!parsed) continue;
      const key = `${parsed.provider}:${parsed.model}:${parsed.effort}`;
      if (seen.has(key)) continue;
      seen.add(key);
      fallbacks.push(parsed);
      if (fallbacks.length >= 12) break;
    }
  }
  return {
    default: def,
    fallbacks,
    min_remaining_pct: clampInt(obj.min_remaining_pct, defaults.min_remaining_pct, 0, 100),
  };
}

export function normalizeHostConfig(raw: Record<string, unknown>): DevtoolsHostConfig {
  const guardsRaw =
    raw.guards && typeof raw.guards === "object" && !Array.isArray(raw.guards)
      ? (raw.guards as Record<string, unknown>)
      : {};
  const jobsRaw =
    raw.jobs && typeof raw.jobs === "object" && !Array.isArray(raw.jobs)
      ? (raw.jobs as Record<string, unknown>)
      : {};

  return {
    challenge_timeout_s: clampInt(
      raw.challenge_timeout_s ?? raw.challenge_time_limit_s,
      DEFAULT_DEVTOOLS_HOST_CONFIG.challenge_timeout_s,
      30,
      900,
    ),
    playbook_challenge: parseRoleConfig(
      raw.playbook_challenge,
      DEFAULT_DEVTOOLS_HOST_CONFIG.playbook_challenge,
    ),
    ship_queue_review: parseRoleConfig(
      raw.ship_queue_review,
      DEFAULT_DEVTOOLS_HOST_CONFIG.ship_queue_review,
    ),
    guards: {
      request_timeout_s: clampInt(
        guardsRaw.request_timeout_s,
        DEFAULT_DEVTOOLS_HOST_CONFIG.guards.request_timeout_s,
        30,
        600,
      ),
      grant_ttl_s: clampInt(
        guardsRaw.grant_ttl_s,
        DEFAULT_DEVTOOLS_HOST_CONFIG.guards.grant_ttl_s,
        10,
        600,
      ),
    },
    jobs: {
      default_stall_minutes: clampInt(
        jobsRaw.default_stall_minutes,
        DEFAULT_DEVTOOLS_HOST_CONFIG.jobs.default_stall_minutes,
        1,
        240,
      ),
    },
  };
}

function validateSubmittedRoleConfig(roleName: string, raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return `${roleName} must be an object`;
  }
  const obj = raw as Record<string, unknown>;
  if ("default" in obj && parseReviewModelSpec(obj.default) === null) {
    return `${roleName}.default has an invalid provider or model identifier`;
  }
  if ("fallbacks" in obj) {
    if (!Array.isArray(obj.fallbacks)) {
      return `${roleName}.fallbacks must be an array`;
    }
    for (let i = 0; i < obj.fallbacks.length; i += 1) {
      if (parseReviewModelSpec(obj.fallbacks[i]) === null) {
        return `${roleName}.fallbacks[${i}] has an invalid provider or model identifier`;
      }
    }
  }
  return null;
}

export function prepareMergedHostConfig(
  existing: Record<string, unknown>,
  patch: Record<string, unknown>,
):
  | {
      readonly ok: true;
      readonly config: DevtoolsHostConfig;
      readonly toPersist: Record<string, unknown>;
    }
  | { readonly ok: false; readonly error: string } {
  for (const roleKey of ["playbook_challenge", "ship_queue_review"] as const) {
    if (roleKey in patch) {
      const err = validateSubmittedRoleConfig(roleKey, patch[roleKey]);
      if (err) return { ok: false, error: err };
    }
  }

  const sanitizedPatch: Record<string, unknown> = { ...patch };
  delete sanitizedPatch.targetHost;
  delete sanitizedPatch.host;

  const mergedRaw: Record<string, unknown> = {
    ...existing,
    ...sanitizedPatch,
    guards: {
      ...(existing.guards && typeof existing.guards === "object" ? existing.guards : {}),
      ...(sanitizedPatch.guards && typeof sanitizedPatch.guards === "object"
        ? sanitizedPatch.guards
        : {}),
    },
    jobs: {
      ...(existing.jobs && typeof existing.jobs === "object" ? existing.jobs : {}),
      ...(sanitizedPatch.jobs && typeof sanitizedPatch.jobs === "object"
        ? sanitizedPatch.jobs
        : {}),
    },
  };
  const normalized = normalizeHostConfig(mergedRaw);
  const toPersist: Record<string, unknown> = {
    ...existing,
    challenge_timeout_s: normalized.challenge_timeout_s,
    playbook_challenge: normalized.playbook_challenge,
    ship_queue_review: normalized.ship_queue_review,
    guards: normalized.guards,
    jobs: normalized.jobs,
  };
  delete toPersist.challenge_time_limit_s;
  delete toPersist.targetHost;
  delete toPersist.host;
  delete toPersist.devdeck;
  return { ok: true, config: normalized, toPersist };
}

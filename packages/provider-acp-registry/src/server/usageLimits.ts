import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

const GLM_USAGE_EXTENSION_KEY = "glm-acp-agent/usage";
const GLM_USAGE_PROBE_TIMEOUT = Duration.seconds(10);
const MAX_EXTENSION_METHOD_LENGTH = 128;
const MAX_USAGE_WINDOWS = 32;
const MAX_WINDOW_ID_LENGTH = 128;
const MAX_WINDOW_LABEL_LENGTH = 160;
const MAX_UNAVAILABLE_MESSAGE_LENGTH = 512;

const VALID_WINDOW_KINDS = new Set<ServerProviderUsageWindow["kind"]>([
  "session",
  "weekly",
  "monthly",
  "other",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return DateTime.formatIso(DateTime.makeUnsafe(parsed));
}

function normalizeNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.trunc(value);
}

export function extractGlmUsageExtensionMethod(
  initializeResult: Pick<EffectAcpSchema.InitializeResponse, "agentCapabilities">,
): string | undefined {
  const meta = asRecord(initializeResult.agentCapabilities?._meta);
  const extension = asRecord(meta?.[GLM_USAGE_EXTENSION_KEY]);
  if (extension === null || extension.version !== 1 || typeof extension.method !== "string") {
    return undefined;
  }
  const method = extension.method.trim();
  if (
    method.length === 0 ||
    method.length > MAX_EXTENSION_METHOD_LENGTH ||
    !method.startsWith("_")
  ) {
    return undefined;
  }
  return method;
}

export function decodeGlmUsageLimits(
  raw: unknown,
  fallbackCheckedAt: string,
): ServerProviderUsageLimits | undefined {
  const payload = asRecord(raw);
  if (payload === null || payload.version !== 1) {
    return undefined;
  }
  const checkedAt = normalizeIsoTimestamp(payload.checkedAt) ?? fallbackCheckedAt;
  const rawWindows = Array.isArray(payload.windows) ? payload.windows : [];
  const seenIds = new Set<string>();
  const windows: Array<ServerProviderUsageWindow> = [];

  for (const candidate of rawWindows) {
    if (windows.length >= MAX_USAGE_WINDOWS) break;
    const record = asRecord(candidate);
    if (record === null) continue;
    if (typeof record.id !== "string" || typeof record.label !== "string") continue;
    const id = record.id.trim().slice(0, MAX_WINDOW_ID_LENGTH);
    const label = record.label.trim().slice(0, MAX_WINDOW_LABEL_LENGTH);
    if (id.length === 0 || label.length === 0 || seenIds.has(id)) continue;
    const kind =
      typeof record.kind === "string" &&
      VALID_WINDOW_KINDS.has(record.kind as ServerProviderUsageWindow["kind"])
        ? (record.kind as ServerProviderUsageWindow["kind"])
        : "other";
    if (typeof record.usedPercent !== "number" || !Number.isFinite(record.usedPercent)) continue;
    const resetsAt = normalizeIsoTimestamp(record.resetsAt);
    const windowDurationMins = normalizeNonNegativeInt(record.windowDurationMins);
    seenIds.add(id);
    windows.push({
      id,
      kind,
      label,
      usedPercent: clampPercent(record.usedPercent),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(windowDurationMins === undefined ? {} : { windowDurationMins }),
    });
  }

  if (windows.length > 0) {
    return makeUsageLimits({ checkedAt, windows });
  }

  const unavailable = asRecord(payload.unavailable);
  if (unavailable !== null) {
    const rawReason = typeof unavailable.reason === "string" ? unavailable.reason.trim() : "";
    const rawMessage =
      typeof unavailable.message === "string"
        ? unavailable.message.trim().slice(0, MAX_UNAVAILABLE_MESSAGE_LENGTH)
        : "";
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: rawReason === "unsupportedEndpoint" ? "unsupported" : "probeFailed",
      ...(rawMessage.length > 0 ? { message: rawMessage } : {}),
    });
  }

  return undefined;
}

export const probeGlmUsageLimits = Effect.fn("AcpRegistryUsageLimits.probeGlmUsageLimits")(
  function* (
    runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "request">,
    method: string,
  ): Effect.fn.Return<ServerProviderUsageLimits | undefined> {
    const fallbackCheckedAt = DateTime.formatIso(yield* DateTime.now);
    const response = yield* Effect.result(
      runtime.request(method, {}).pipe(Effect.timeoutOption(GLM_USAGE_PROBE_TIMEOUT)),
    );
    if (Result.isFailure(response)) {
      return makeUnavailableUsageLimits({
        checkedAt: fallbackCheckedAt,
        reason: "probeFailed",
        message: "Could not read GLM usage limits.",
      });
    }
    if (Option.isNone(response.success)) {
      return makeUnavailableUsageLimits({
        checkedAt: fallbackCheckedAt,
        reason: "probeFailed",
        message: "Timed out reading GLM usage limits.",
      });
    }
    return (
      decodeGlmUsageLimits(response.success.value, fallbackCheckedAt) ??
      makeUnavailableUsageLimits({
        checkedAt: fallbackCheckedAt,
        reason: "probeFailed",
        message: "GLM agent returned an unrecognized usage limits response.",
      })
    );
  },
);

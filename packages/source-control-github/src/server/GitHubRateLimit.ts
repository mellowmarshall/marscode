import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";

export function rateLimitAttributes(
  headers: Readonly<Record<string, string | undefined>>,
): Record<string, number | string> {
  const attributes: Record<string, number | string> = {};
  for (const [header, name] of [
    ["x-ratelimit-limit", "github.ratelimit.limit"],
    ["x-ratelimit-remaining", "github.ratelimit.remaining"],
    ["x-ratelimit-used", "github.ratelimit.used"],
    ["x-ratelimit-reset", "github.ratelimit.reset"],
  ] as const) {
    const value = Number(headers[header]);
    if (headers[header] !== undefined && Number.isFinite(value)) attributes[name] = value;
  }
  const resource = headers["x-ratelimit-resource"];
  if (resource !== undefined) attributes["github.ratelimit.resource"] = resource;
  return attributes;
}

export function retryAtFrom(
  answer: {
    readonly _tag: string;
    readonly headers: Readonly<Record<string, string | undefined>>;
  },
  now: number,
): number | undefined {
  const { headers } = answer;
  const fromRetryAfter = SourceControlRateLimit.retryAtFromHeader(headers["retry-after"], now);
  if (fromRetryAfter !== undefined) return fromRetryAfter;
  // The reset belongs to the primary quota; it says nothing about a secondary limit.
  if (answer._tag === "SecondaryRateLimited" && headers["x-ratelimit-remaining"] !== "0") {
    return undefined;
  }
  const reset = Number(headers["x-ratelimit-reset"]) * 1_000;
  return Number.isFinite(reset) && reset > now ? reset : undefined;
}

/**
 * HTTP 200 GraphQL rate limits use RATE_LIMITED or untyped errors with quota headers. A 403 is a
 * limit only when its quota, body or GraphQL errors name one (older hosts say "abuse detection
 * mechanism"): a proxy in front of GitHub Enterprise can refuse with `Retry-After` alone.
 */
export function rateLimitTag(input: {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly graphqlErrors?: ReadonlyArray<{ readonly type?: unknown; readonly message?: unknown }>;
  readonly body?: string;
}): "RateLimited" | "SecondaryRateLimited" | undefined {
  const { status, headers, graphqlErrors: errors } = input;
  const limited =
    status === 429 ||
    (errors !== undefined &&
      (headers["x-ratelimit-remaining"] === "0" ||
        errors.some(
          (error) =>
            error.type === "RATE_LIMITED" ||
            (typeof error.message === "string" &&
              /rate limit (already )?exceeded/i.test(error.message)),
        ))) ||
    (status === 403 &&
      (headers["x-ratelimit-remaining"] === "0" ||
        namesLimit(input.body) ||
        (errors ?? []).some((error) => namesLimit(error.message))));
  if (!limited) return undefined;
  const secondary = (text: unknown) =>
    typeof text === "string" && /secondary rate limit|abuse detection mechanism/i.test(text);
  return headers["retry-after"] !== undefined ||
    secondary(input.body) ||
    errors?.some((error) => secondary(error.message))
    ? "SecondaryRateLimited"
    : "RateLimited";
}

function namesLimit(text: unknown): boolean {
  return typeof text === "string" && /rate limit|abuse detection mechanism/i.test(text);
}

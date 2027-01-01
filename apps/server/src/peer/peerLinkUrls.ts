import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as NodeNet from "node:net";

/** Default head-start window given to preferred LAN/HTTPS probes before accepting a fallback route. */
const PEER_LAN_HEAD_START = Duration.millis(200);

/**
 * An RFC 1918 address, as a home or office LAN hands out. Not the shared
 * 100.64.0.0/10 space carrier-grade NAT uses, nor link-local or test ranges.
 */
export const isLanAddress = (host: string): boolean =>
  NodeNet.isIPv4(host) && /^(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./.test(host);

export const isLanPeerUrl = (url: string): boolean => {
  const parsed = URL.parse(url);
  return (
    parsed !== null &&
    (parsed.protocol === "https:" || parsed.protocol === "http:") &&
    isLanAddress(parsed.hostname)
  );
};

const isHttpsUrl = (url: string): boolean => URL.parse(url)?.protocol === "https:";

/**
 * Splits URLs into a preferred group and fallback group without ever preferring plain
 * HTTP over HTTPS: HTTPS LAN wins first, then HTTPS over plain HTTP, then HTTP LAN over
 * other HTTP fallbacks (such as plain HTTP tailnet).
 */
const partitionPreferredPeerUrls = (
  urls: ReadonlyArray<string>,
): { readonly preferred: ReadonlyArray<string>; readonly fallback: ReadonlyArray<string> } => {
  const httpsLan = urls.filter((url) => isHttpsUrl(url) && isLanPeerUrl(url));
  if (httpsLan.length > 0) {
    return {
      preferred: httpsLan,
      fallback: urls.filter((url) => !(isHttpsUrl(url) && isLanPeerUrl(url))),
    };
  }
  const httpsAny = urls.filter(isHttpsUrl);
  if (httpsAny.length > 0) {
    return {
      preferred: httpsAny,
      fallback: urls.filter((url) => !isHttpsUrl(url)),
    };
  }
  return {
    preferred: urls.filter(isLanPeerUrl),
    fallback: urls.filter((url) => !isLanPeerUrl(url)),
  };
};

/**
 * Probes candidate peer URLs concurrently, giving preferred LAN/HTTPS URLs a short head start
 * over fallback routes while falling back immediately if preferred probes fail and never
 * discarding an already-answered fallback when a bounded `timeout` expires during head-start.
 */
export const racePeerUrlsPreferringLan = Effect.fn("PeerLinks.racePeerUrlsPreferringLan")(
  function* <A, R>(input: {
    readonly urls: ReadonlyArray<string>;
    readonly probe: (url: string) => Effect.Effect<Option.Option<A>, never, R>;
    readonly lanHeadStart?: Duration.Input | undefined;
    readonly timeout?: Duration.Input | undefined;
  }) {
    const { urls, probe } = input;
    if (urls.length === 0) return Option.none<{ readonly url: string; readonly value: A }>();
    const timeoutMs =
      input.timeout !== undefined
        ? Duration.toMillis(Duration.fromInputUnsafe(input.timeout))
        : null;
    const startedAt = timeoutMs !== null ? yield* Clock.currentTimeMillis : 0;
    const remainingBudget = Effect.gen(function* () {
      if (timeoutMs === null) return null;
      const elapsed = (yield* Clock.currentTimeMillis) - startedAt;
      return Math.max(0, timeoutMs - elapsed);
    });
    const withRemainingTimeout = Effect.fnUntraced(function* <B, E, R2>(
      effect: Effect.Effect<Option.Option<B>, E, R2>,
    ) {
      const remaining = yield* remainingBudget;
      if (remaining === null) return yield* effect;
      if (remaining <= 0) return Option.none<B>();
      return yield* effect.pipe(
        Effect.timeoutOption(Duration.millis(remaining)),
        Effect.map(Option.flatten),
      );
    });

    const raceGroup = (group: ReadonlyArray<string>) =>
      Effect.raceAll(
        group.map((url) =>
          probe(url).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.map((value) => ({ url, value })),
          ),
        ),
      ).pipe(Effect.option);

    const { preferred, fallback } = partitionPreferredPeerUrls(urls);
    if (preferred.length === 0 || fallback.length === 0) {
      return yield* withRemainingTimeout(raceGroup(urls));
    }

    const headStartMs = Duration.toMillis(
      Duration.fromInputUnsafe(input.lanHeadStart ?? PEER_LAN_HEAD_START),
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const preferredDone = yield* Deferred.make<void>();
        const preferredResult = yield* Ref.make<
          Option.Option<{ readonly url: string; readonly value: A }>
        >(Option.none());
        const preferredFiber = yield* raceGroup(preferred).pipe(
          Effect.tap((found) => Ref.set(preferredResult, found)),
          Effect.ensuring(Deferred.succeed(preferredDone, undefined)),
          Effect.forkScoped,
        );
        const fallbackFiber = yield* raceGroup(fallback).pipe(Effect.forkScoped);

        const raceBoth = Effect.raceFirst(
          Fiber.join(preferredFiber).pipe(
            Effect.map((result) => ({ kind: "preferred" as const, result })),
          ),
          Fiber.join(fallbackFiber).pipe(
            Effect.map((result) => ({ kind: "fallback" as const, result })),
          ),
        );
        const firstOpt =
          timeoutMs !== null
            ? yield* raceBoth.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)))
            : Option.some(yield* raceBoth);
        if (Option.isNone(firstOpt)) {
          return Option.none<{ readonly url: string; readonly value: A }>();
        }
        const first = firstOpt.value;

        if (first.kind === "preferred") {
          if (Option.isSome(first.result)) return first.result;
          return yield* withRemainingTimeout(Fiber.join(fallbackFiber));
        }

        if (Option.isNone(first.result)) {
          return yield* withRemainingTimeout(Fiber.join(preferredFiber));
        }

        // Fallback already answered while preferred probes are still in flight: wait up to
        // min(headStartMs, remainingBudget) so the outer timeout never discards this answer.
        const remaining = yield* remainingBudget;
        const waitMs = remaining === null ? headStartMs : Math.min(headStartMs, remaining);
        if (waitMs > 0) {
          yield* Deferred.await(preferredDone).pipe(Effect.timeoutOption(Duration.millis(waitMs)));
        }
        const preferredFound = yield* Ref.get(preferredResult);
        return Option.isSome(preferredFound) ? preferredFound : first.result;
      }),
    );
  },
);

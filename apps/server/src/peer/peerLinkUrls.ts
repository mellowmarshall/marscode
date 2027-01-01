import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as NodeNet from "node:net";

/** Default head-start window given to direct RFC1918 LAN probes before accepting a fallback route. */
const PEER_LAN_HEAD_START = Duration.millis(200);

/**
 * An RFC 1918 address, as a home or office LAN hands out. Not the shared
 * 100.64.0.0/10 space carrier-grade NAT uses, nor link-local or test ranges.
 */
export const isLanAddress = (host: string): boolean =>
  NodeNet.isIPv4(host) && /^(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./.test(host);

export const isLanPeerUrl = (url: string): boolean => {
  const parsed = URL.parse(url);
  return parsed !== null && parsed.protocol === "http:" && isLanAddress(parsed.hostname);
};

/**
 * Probes candidate peer URLs concurrently, giving RFC1918 LAN URLs a short head start
 * over tailnet/relay fallbacks while falling back immediately if all LAN probes fail.
 */
export const racePeerUrlsPreferringLan = Effect.fn("PeerLinks.racePeerUrlsPreferringLan")(
  function* <A, R>(input: {
    readonly urls: ReadonlyArray<string>;
    readonly probe: (url: string) => Effect.Effect<Option.Option<A>, never, R>;
    readonly lanHeadStart?: Duration.Input | undefined;
  }) {
    const { urls, probe } = input;
    if (urls.length === 0) return Option.none<{ readonly url: string; readonly value: A }>();
    const lanUrls = urls.filter(isLanPeerUrl);
    const fallbackUrls = urls.filter((url) => !isLanPeerUrl(url));
    const raceGroup = (group: ReadonlyArray<string>) =>
      Effect.raceAll(
        group.map((url) =>
          probe(url).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.map((value) => ({ url, value })),
          ),
        ),
      ).pipe(Effect.option);

    if (lanUrls.length === 0 || fallbackUrls.length === 0) {
      return yield* raceGroup(urls);
    }

    const lanHeadStart = Duration.fromInputUnsafe(input.lanHeadStart ?? PEER_LAN_HEAD_START);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const lanDone = yield* Deferred.make<void>();
        const lanResult = yield* Ref.make<
          Option.Option<{ readonly url: string; readonly value: A }>
        >(Option.none());
        const lanFiber = yield* raceGroup(lanUrls).pipe(
          Effect.tap((found) => Ref.set(lanResult, found)),
          Effect.ensuring(Deferred.succeed(lanDone, undefined)),
          Effect.forkScoped,
        );
        const fallbackFiber = yield* raceGroup(fallbackUrls).pipe(Effect.forkScoped);

        const first = yield* Effect.raceFirst(
          Fiber.join(lanFiber).pipe(Effect.map((result) => ({ kind: "lan" as const, result }))),
          Fiber.join(fallbackFiber).pipe(
            Effect.map((result) => ({ kind: "fallback" as const, result })),
          ),
        );

        if (first.kind === "lan") {
          if (Option.isSome(first.result)) return first.result;
          return yield* Fiber.join(fallbackFiber);
        }

        if (Option.isNone(first.result)) {
          return yield* Fiber.join(lanFiber);
        }

        // Fallback answered while LAN probes are still in flight: give LAN a short head start.
        yield* Deferred.await(lanDone).pipe(Effect.timeoutOption(lanHeadStart));
        const lanFound = yield* Ref.get(lanResult);
        return Option.isSome(lanFound) ? lanFound : first.result;
      }),
    );
  },
);

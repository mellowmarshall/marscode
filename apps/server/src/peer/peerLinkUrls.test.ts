import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import { isLanPeerUrl, racePeerUrlsPreferringLan } from "./peerLinkUrls.ts";

describe("peerLinkUrls", () => {
  it("classifies RFC1918 http and https origins as LAN peer URLs", () => {
    expect(isLanPeerUrl("http://192.168.1.42:3773")).toBe(true);
    expect(isLanPeerUrl("https://192.168.1.42:3773")).toBe(true);
    expect(isLanPeerUrl("http://10.0.0.5:3773")).toBe(true);
    expect(isLanPeerUrl("http://172.16.4.2:3773")).toBe(true);
    expect(isLanPeerUrl("http://desk.tail1234.ts.net:3773")).toBe(false);
    expect(isLanPeerUrl("http://100.64.0.10:3773")).toBe(false);
    expect(isLanPeerUrl("http://127.0.0.1:3773")).toBe(false);
  });

  it.effect("prefers LAN when LAN answers within the head-start window after Tailscale", () =>
    Effect.gen(function* () {
      const lan = "http://192.168.1.42:3773";
      const ts = "http://desk.tail1234.ts.net:3773";
      const fiber = yield* racePeerUrlsPreferringLan({
        urls: [ts, lan],
        lanHeadStart: Duration.millis(200),
        probe: (url) =>
          url === lan
            ? Effect.sleep(Duration.millis(50)).pipe(Effect.as(Option.some("lan-peer")))
            : Effect.sleep(Duration.millis(10)).pipe(Effect.as(Option.some("ts-peer"))),
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(60));
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual(Option.some({ url: lan, value: "lan-peer" }));
    }),
  );

  it.effect("never prefers plain HTTP LAN over HTTPS fallback", () =>
    Effect.gen(function* () {
      const httpLan = "http://192.168.1.42:3773";
      const httpsTs = "https://desk.tail1234.ts.net:3773";
      const fiber = yield* racePeerUrlsPreferringLan({
        urls: [httpLan, httpsTs],
        lanHeadStart: Duration.millis(200),
        probe: (url) =>
          url === httpsTs
            ? Effect.sleep(Duration.millis(50)).pipe(Effect.as(Option.some("https-peer")))
            : Effect.sleep(Duration.millis(10)).pipe(Effect.as(Option.some("http-lan"))),
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(60));
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual(Option.some({ url: httpsTs, value: "https-peer" }));
    }),
  );

  it.effect("prefers HTTPS LAN over HTTPS Tailscale", () =>
    Effect.gen(function* () {
      const httpsLan = "https://192.168.1.42:3773";
      const httpsTs = "https://desk.tail1234.ts.net:3773";
      const fiber = yield* racePeerUrlsPreferringLan({
        urls: [httpsTs, httpsLan],
        lanHeadStart: Duration.millis(200),
        probe: (url) =>
          url === httpsLan
            ? Effect.sleep(Duration.millis(50)).pipe(Effect.as(Option.some("https-lan")))
            : Effect.sleep(Duration.millis(10)).pipe(Effect.as(Option.some("https-ts"))),
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(60));
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual(Option.some({ url: httpsLan, value: "https-lan" }));
    }),
  );

  it.effect("falls back to Tailscale immediately when LAN fails fast", () =>
    Effect.gen(function* () {
      const lan = "http://192.168.1.42:3773";
      const ts = "http://desk.tail1234.ts.net:3773";
      const fiber = yield* racePeerUrlsPreferringLan({
        urls: [lan, ts],
        lanHeadStart: Duration.millis(200),
        probe: (url) =>
          url === lan
            ? Effect.sleep(Duration.millis(15)).pipe(Effect.as(Option.none<string>()))
            : Effect.sleep(Duration.millis(5)).pipe(Effect.as(Option.some("ts-peer"))),
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(20));
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual(Option.some({ url: ts, value: "ts-peer" }));
    }),
  );

  it.effect("falls back to Tailscale after head-start when LAN silently stalls", () =>
    Effect.gen(function* () {
      const lan = "http://192.168.1.42:3773";
      const ts = "http://desk.tail1234.ts.net:3773";
      const fiber = yield* racePeerUrlsPreferringLan({
        urls: [lan, ts],
        lanHeadStart: Duration.millis(200),
        probe: (url) =>
          url === lan
            ? Effect.never
            : Effect.sleep(Duration.millis(10)).pipe(Effect.as(Option.some("ts-peer"))),
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(220));
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual(Option.some({ url: ts, value: "ts-peer" }));
    }),
  );

  it.effect("keeps an already-answered fallback when timeout expires during LAN head-start", () =>
    Effect.gen(function* () {
      const lan = "http://192.168.1.42:3773";
      const ts = "http://desk.tail1234.ts.net:3773";
      const fiber = yield* racePeerUrlsPreferringLan({
        urls: [lan, ts],
        lanHeadStart: Duration.millis(200),
        timeout: Duration.millis(100),
        probe: (url) =>
          url === lan
            ? Effect.never
            : Effect.sleep(Duration.millis(50)).pipe(Effect.as(Option.some("ts-peer"))),
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(120));
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual(Option.some({ url: ts, value: "ts-peer" }));
    }),
  );
});

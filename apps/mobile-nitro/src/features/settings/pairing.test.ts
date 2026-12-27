import { describe, expect, it } from "@effect/vitest";

import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing.ts";

describe("mobile-nitro pairing", () => {
  it("builds http for IP literals and https for hostnames", () => {
    expect(buildPairingUrl("192.168.1.100:3773", "ABC123")).toBe(
      "http://192.168.1.100:3773/#token=ABC123",
    );
    expect(buildPairingUrl("box.example:3773", "ABC123")).toBe(
      "https://box.example:3773/#token=ABC123",
    );
    expect(buildPairingUrl("http://100.64.0.1:3773", "ABC123")).toBe(
      "http://100.64.0.1:3773/#token=ABC123",
    );
    expect(buildPairingUrl("https://box.example/pair?host=https://evil.example", "ABC123")).toBe(
      "https://box.example/pair#token=ABC123",
    );
  });

  it("ignores fragment-injected pairingUrl in deep links", () => {
    const fragmentInjected = "t3code://pair#pairingUrl=https://evil.example/pair#token=bad";
    expect(extractPairingUrlFromQrPayload(fragmentInjected)).toBe(fragmentInjected);
    expect(parsePairingUrl(fragmentInjected)).toEqual({
      host: "t3code://pair",
      code: "",
    });
  });

  it("extracts pairingUrl from t3code, t3nitro, and marscode QR payloads", () => {
    const direct = "https://remote.example.com/pair#token=tok-1";
    expect(
      extractPairingUrlFromQrPayload(`t3code://pair?pairingUrl=${encodeURIComponent(direct)}`),
    ).toBe(direct);
    expect(
      extractPairingUrlFromQrPayload(`marscode://pair?pairingUrl=${encodeURIComponent(direct)}`),
    ).toBe(direct);
    expect(
      extractPairingUrlFromQrPayload(
        `t3nitro://connections/new?pairingUrl=${encodeURIComponent(direct)}`,
      ),
    ).toBe(direct);
    expect(
      extractPairingUrlFromQrPayload(`other-app://pair?pairingUrl=${encodeURIComponent(direct)}`),
    ).toBe(`other-app://pair?pairingUrl=${encodeURIComponent(direct)}`);
  });

  it("parses direct, hosted, and wrapped app-link pairing URLs", () => {
    expect(parsePairingUrl("http://100.64.0.1:3773/pair#token=tok-1")).toEqual({
      host: "http://100.64.0.1:3773",
      code: "tok-1",
    });
    expect(
      parsePairingUrl("https://app.t3.codes/pair?host=https%3A%2F%2Fbox.example#token=tok-2"),
    ).toEqual({
      host: "https://box.example",
      code: "tok-2",
    });
    expect(
      parsePairingUrl(
        `marscode://pair?pairingUrl=${encodeURIComponent("http://100.64.0.1:3773/pair#token=tok-3")}`,
      ),
    ).toEqual({
      host: "http://100.64.0.1:3773",
      code: "tok-3",
    });
    expect(
      parsePairingUrl(
        `t3code://pair?pairingUrl=${encodeURIComponent("https://app.t3.codes/pair?host=https%3A%2F%2Fbox.example#token=tok-4")}`,
      ),
    ).toEqual({
      host: "https://box.example",
      code: "tok-4",
    });
  });

  it("rejects empty QR payloads", () => {
    expect(() => extractPairingUrlFromQrPayload("   ")).toThrow();
  });
});

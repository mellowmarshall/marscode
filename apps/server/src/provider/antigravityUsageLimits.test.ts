import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  decodeGoKeyringSecret,
  decodeMacosSecurityOutput,
  readCliKeyringSecretOnce,
  readMacosCliCredential,
  readWindowsCliCredential,
} from "./antigravityKeyring.ts";
import { makeAntigravityUsageProbe } from "./antigravityUsageLimits.ts";

const summary = {
  groups: [
    {
      displayName: "Gemini Models",
      buckets: [
        {
          bucketId: "gemini-weekly",
          window: "weekly",
          remainingFraction: 0.96,
          resetTime: "2026-10-12T19:41:43Z",
        },
        {
          bucketId: "gemini-5h",
          window: "5h",
          remainingFraction: 0.91,
          resetTime: "2026-10-09T16:06:01Z",
        },
      ],
    },
    {
      displayName: "Claude and GPT models",
      buckets: [
        {
          bucketId: "3p-weekly",
          window: "weekly",
          remainingFraction: 0,
          resetTime: "2026-10-10T15:28:22Z",
        },
        {
          bucketId: "3p-5h",
          window: "5h",
          remainingFraction: 0.44,
          resetTime: "2026-10-09T16:06:30Z",
        },
      ],
    },
  ],
};

const fixture = Effect.fn("AntigravityUsageTest.fixture")(function* (
  options: {
    summary?: unknown;
    /** Per-host quota summaries; hosts not listed fall back to `summary`. */
    summaryByHost?: Record<string, unknown>;
    models?: unknown;
    summaryStatus?: number;
    /** Per-host summary statuses; hosts not listed fall back to `summaryStatus`. */
    summaryStatusByHost?: Record<string, number>;
    tokenStatus?: number;
    refreshToken?: string;
    userId?: string;
    userInfoAt?: number;
    missingToken?: boolean;
    authMethod?: "oauth-personal" | "oauth-business" | "gemini-api-key";
    platform?: NodeJS.Platform;
    keyringSecret?: string;
    /** Reads the OS keyring instead of `keyringSecret`. */
    nativeKeyring?: boolean;
    revokeFirstTokenAfterFirstProbe?: boolean;
    allowCustomBearer?: boolean;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profileDirectory = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(path.join(profileDirectory, "antigravity-acp"));
  const tokenPath = path.join(profileDirectory, "antigravity-acp", "acp_token.json");
  const writeToken = (refreshToken: string) =>
    fs.writeFileString(
      tokenPath,
      JSON.stringify({
        client_id: "client-id",
        client_secret: "client-secret",
        refresh_token: refreshToken,
        project_id: "project-id",
      }),
    );
  if (!options.missingToken) yield* writeToken(options.refreshToken ?? "refresh-a");
  const requests: Array<{ url: string; body: string; authorization?: string }> = [];
  let tokenCount = 0;
  let summaryCallsWithFirstToken = 0;
  const http = HttpClient.make((request, url, _signal, fiber) =>
    Effect.sync(() => {
      const init = Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit);
      expect(init?.redirect).toBe("manual");
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      requests.push({
        url: request.url,
        body,
        ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}),
      });
      if (request.url.endsWith("/token")) {
        expect(new URLSearchParams(body).get("grant_type")).toBe("refresh_token");
        tokenCount += 1;
        const accessToken = options.revokeFirstTokenAfterFirstProbe
          ? `access-token-${tokenCount}`
          : "access-token";
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            { access_token: accessToken, expires_in: 3600 },
            { status: options.tokenStatus ?? 200 },
          ),
        );
      }
      if (!options.revokeFirstTokenAfterFirstProbe && !options.allowCustomBearer) {
        expect(request.headers.authorization).toBe("Bearer access-token");
      }
      if (request.url.endsWith("/userinfo")) {
        return HttpClientResponse.fromWeb(
          request,
          options.userId
            ? Response.json({ id: options.userId, email: "someone@example.com" })
            : Response.json({}, { status: 403 }),
        );
      }
      if (!options.allowCustomBearer) {
        expect(JSON.parse(body)).toEqual(options.missingToken ? {} : { project: "project-id" });
      }
      expect(request.headers["user-agent"]).toMatch(/^antigravity\/hub\/2\.24\.0 /);
      if (
        options.revokeFirstTokenAfterFirstProbe &&
        request.headers.authorization === "Bearer access-token-1"
      ) {
        if (request.url.endsWith(":retrieveUserQuotaSummary")) summaryCallsWithFirstToken += 1;
        if (summaryCallsWithFirstToken > 2) {
          return HttpClientResponse.fromWeb(request, Response.json({}, { status: 401 }));
        }
      }
      return HttpClientResponse.fromWeb(
        request,
        request.url.endsWith(":retrieveUserQuotaSummary")
          ? Response.json(options.summaryByHost?.[url.host] ?? options.summary ?? summary, {
              status: options.summaryStatusByHost?.[url.host] ?? options.summaryStatus ?? 200,
            })
          : Response.json(options.models ?? { models: {} }),
      );
    }).pipe(
      Effect.tap(() =>
        request.url.endsWith("/userinfo") && options.userInfoAt !== undefined
          ? TestClock.setTime(options.userInfoAt)
          : Effect.void,
      ),
    ),
  );
  const makeProbe = makeAntigravityUsageProbe({
    profileDirectory,
    authMethod: options.authMethod ?? "oauth-personal",
    ...(options.nativeKeyring ? {} : { readKeyringSecret: Effect.succeed(options.keyringSecret) }),
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));
  const usage = yield* options.platform === undefined
    ? makeProbe
    : makeProbe.pipe(Effect.provideService(HostProcess.Platform, options.platform));
  return { ...usage, requests, writeToken, tokenPath };
});

describe("Antigravity subscription limits", () => {
  // Oracle: the 10:16 UTC payload and its narrow Workaround rule.
  it.effect("omits rolling resets for untouched summary buckets and keeps used Gemini resets", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summary: {
          groups: [
            {
              buckets: [
                {
                  bucketId: "3p-5h",
                  window: "5h",
                  remainingFraction: 1,
                  resetTime: "2026-10-21T15:16:05Z",
                },
                {
                  bucketId: "3p-weekly",
                  window: "weekly",
                  remainingFraction: 1,
                  resetTime: "2026-10-28T10:16:05Z",
                },
                {
                  bucketId: "gemini-5h",
                  window: "5h",
                  remainingFraction: 0.848104,
                  resetTime: "2026-10-21T13:29:53Z",
                  description:
                    "You have used some of your 5-hour limit, it will fully refresh in 3 hours, 13 minutes.",
                },
                {
                  bucketId: "gemini-weekly",
                  window: "weekly",
                  remainingFraction: 0.9620177,
                  resetTime: "2026-10-28T08:29:53Z",
                  description:
                    "You have used some of your weekly limit, it will fully refresh in 6 days, 22 hours.",
                },
              ],
            },
          ],
        },
      });
      const limits = yield* probe;
      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      expect(byId.get("3p-5h")).toEqual({
        id: "3p-5h",
        label: "Claude & GPT (shared) · 5-hour",
        kind: "session",
        usedPercent: 0,
        windowDurationMins: 300,
      });
      expect(byId.get("3p-weekly")).toEqual({
        id: "3p-weekly",
        label: "Claude & GPT (shared) · Weekly",
        kind: "weekly",
        usedPercent: 0,
        windowDurationMins: 10080,
      });
      expect(byId.get("gemini-5h")?.resetsAt).toBe("2026-10-21T13:29:53.000Z");
      expect(byId.get("gemini-weekly")?.resetsAt).toBe("2026-10-28T08:29:53.000Z");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: measure the tolerance from the summary request, after auth.
  it.effect("uses summary request time after authentication for the reset tolerance", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:02Z")));
      const { probe } = yield* fixture({
        userInfoAt: DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")),
        summary: {
          buckets: [
            {
              bucketId: "3p-5h",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:17:03Z",
            },
          ],
        },
      });
      expect((yield* probe).windows[0]?.resetsAt).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: keep descriptions, measured resets, and spent buckets.
  it.effect("keeps summary resets with a description, a distant reset, or no quota left", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summary: {
          buckets: [
            {
              bucketId: "described",
              window: "5h",
              remainingFraction: 1,
              description: "Reported reset",
              resetTime: "2026-10-21T15:16:04Z",
            },
            {
              bucketId: "distant",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T12:16:04Z",
            },
            {
              bucketId: "spent",
              window: "5h",
              remainingFraction: 0,
              resetTime: "2026-10-21T15:16:04Z",
            },
            {
              bucketId: "overfull",
              window: "5h",
              remainingFraction: 1.01,
              resetTime: "2026-10-21T15:16:04Z",
            },
            {
              bucketId: "empty-description",
              window: "5h",
              remainingFraction: 1,
              description: "",
              resetTime: "2026-10-21T15:16:04Z",
            },
          ],
        },
      });
      expect((yield* probe).windows.map(({ id, resetsAt }) => ({ id, resetsAt }))).toEqual([
        { id: "described", resetsAt: "2026-10-21T15:16:04.000Z" },
        { id: "distant", resetsAt: "2026-10-28T12:16:04.000Z" },
        { id: "empty-description", resetsAt: "2026-10-21T15:16:04.000Z" },
        { id: "overfull", resetsAt: "2026-10-21T15:16:04.000Z" },
        { id: "spent", resetsAt: "2026-10-21T15:16:04.000Z" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: the 60-second tolerance applies to both known window lengths.
  it.effect("omits summary resets 59 seconds away but keeps resets 61 seconds away", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summary: {
          buckets: [
            {
              bucketId: "5h-before",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:15:05Z",
            },
            {
              bucketId: "5h-after",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:17:05Z",
            },
            {
              bucketId: "5h-edge",
              window: "5h",
              remainingFraction: 1,
              resetTime: "2026-10-21T15:17:04Z",
            },
            {
              bucketId: "weekly-after",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T10:17:03Z",
            },
            {
              bucketId: "weekly-before",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T10:15:03Z",
            },
            {
              bucketId: "weekly-edge",
              window: "weekly",
              remainingFraction: 1,
              resetTime: "2026-10-28T10:15:04Z",
            },
          ],
        },
      });
      expect((yield* probe).windows.map(({ id, resetsAt }) => ({ id, resetsAt }))).toEqual([
        { id: "5h-after", resetsAt: "2026-10-21T15:17:05.000Z" },
        { id: "5h-before", resetsAt: undefined },
        { id: "5h-edge", resetsAt: undefined },
        { id: "weekly-after", resetsAt: undefined },
        { id: "weekly-before", resetsAt: "2026-10-28T10:15:03.000Z" },
        { id: "weekly-edge", resetsAt: undefined },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: workspace sign-ins are metered on cloudcode-pa, so its reading wins even when less used.
  it.effect("reports a business account's quota from the endpoint it is metered on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        authMethod: "oauth-business",
        summaryByHost: {
          "daily-cloudcode-pa.googleapis.com": {
            buckets: [
              {
                bucketId: "3p-5h",
                window: "5h",
                remainingFraction: 1,
                resetTime: "2026-10-21T15:16:04Z",
              },
              {
                bucketId: "3p-weekly",
                window: "weekly",
                remainingFraction: 0.5,
                resetTime: "2026-10-27T10:16:04Z",
              },
            ],
          },
          "cloudcode-pa.googleapis.com": {
            buckets: [
              {
                bucketId: "3p-5h",
                window: "5h",
                remainingFraction: 0.5,
                resetTime: "2026-10-21T13:16:04Z",
              },
              {
                bucketId: "3p-weekly",
                window: "weekly",
                remainingFraction: 1,
                resetTime: "2026-10-28T10:16:04Z",
              },
            ],
          },
        },
      });
      expect((yield* probe).windows).toEqual([
        {
          id: "3p-5h",
          label: "Claude & GPT (shared) · 5-hour",
          kind: "session",
          usedPercent: 50,
          windowDurationMins: 300,
          resetsAt: "2026-10-21T13:16:04.000Z",
        },
        {
          id: "3p-weekly",
          label: "Claude & GPT (shared) · Weekly",
          kind: "weekly",
          usedPercent: 0,
          windowDurationMins: 10080,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: model quotas have no evidence for the summary-only rule.
  it.effect("keeps full model fallback resets even at a full window from the request", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-21T10:16:04Z")));
      const { probe } = yield* fixture({
        summaryStatus: 404,
        models: {
          models: {
            "gemini-a": {
              quotaInfo: { remainingFraction: 1, resetTime: "2026-10-21T15:16:04Z" },
              weeklyQuotaInfo: { remainingFraction: 1, resetTime: "2026-10-28T10:16:04Z" },
            },
          },
        },
      });
      expect(
        (yield* probe).windows.map(({ id, resetsAt, windowDurationMins }) => ({
          id,
          resetsAt,
          windowDurationMins,
        })),
      ).toEqual([
        { id: "gemini-weekly", resetsAt: "2026-10-28T10:16:04.000Z", windowDurationMins: 10080 },
        { id: "gemini-quota", resetsAt: "2026-10-21T15:16:04.000Z", windowDurationMins: undefined },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reports separate Gemini and shared Claude/GPT five-hour and weekly limits", () =>
    Effect.gen(function* () {
      const { probe, requests } = yield* fixture();
      const limits = yield* probe;
      expect(limits.windows).toHaveLength(4);
      expect(limits.unavailable).toBeUndefined();
      expect(limits.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      expect(byId.get("gemini-weekly")?.usedPercent).toBeCloseTo(4);
      expect(byId.get("gemini-5h")?.usedPercent).toBeCloseTo(9);
      expect(byId.get("3p-weekly")).toMatchObject({
        label: "Claude & GPT (shared) · Weekly",
        kind: "weekly",
        usedPercent: 100,
        windowDurationMins: 10080,
        resetsAt: "2026-10-10T15:28:22.000Z",
      });
      expect(byId.get("3p-5h")).toMatchObject({ kind: "session", windowDurationMins: 300 });
      expect(byId.get("3p-5h")?.usedPercent).toBeCloseTo(56);
      yield* probe;
      expect(requests.filter((request) => request.url.endsWith("/token"))).toHaveLength(1);
      expect(
        requests.filter((request) => request.url.endsWith(":retrieveUserQuotaSummary")),
      ).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("merges quota groups that only one endpoint reports", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summaryByHost: {
          // The daily endpoint can omit Gemini while the other endpoint returns all groups.
          "daily-cloudcode-pa.googleapis.com": {
            groups: [
              {
                displayName: "Claude and GPT models",
                buckets: [
                  { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.5 },
                  { bucketId: "3p-5h", window: "5h", remainingFraction: 0.3 },
                ],
              },
            ],
          },
        },
      });
      const limits = yield* probe;
      expect(limits.windows.map((window) => window.id).toSorted()).toEqual([
        "3p-5h",
        "3p-weekly",
        "gemini-5h",
        "gemini-weekly",
      ]);
      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      expect(byId.get("gemini-weekly")?.label).toBe("Gemini · Weekly");
      expect(byId.get("3p-5h")?.usedPercent).toBeCloseTo(70);
      expect(byId.get("3p-weekly")?.usedPercent).toBe(50);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // Oracle: reported payloads for a personal sign-in, whose runtime meters on the daily endpoint.
  it.effect("reports a personal account's quota from the daily endpoint it is metered on", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-07T12:00:00Z")));
      const argon = (remainingFraction: number, resetTime: string) => ({
        groups: [
          {
            displayName: "Gemini 4 Argon",
            buckets: [
              {
                bucketId: "gemini-argon-wtu-weekly",
                window: "weekly",
                remainingFraction,
                resetTime,
              },
            ],
          },
        ],
      });
      const { probe } = yield* fixture({
        authMethod: "oauth-personal",
        summaryByHost: {
          "daily-cloudcode-pa.googleapis.com": argon(0.8623059, "2026-11-14T08:41:35Z"),
          "cloudcode-pa.googleapis.com": argon(0, "2026-11-08T18:27:14Z"),
        },
      });
      expect((yield* probe).windows).toEqual([
        expect.objectContaining({
          id: "gemini-argon-wtu-weekly",
          usedPercent: expect.closeTo(13.77, 2),
          resetsAt: "2026-11-14T08:41:35.000Z",
        }),
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("labels Argon and Carbon quotas apart from the default Gemini quota", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summary: {
          groups: [
            ...summary.groups,
            {
              displayName: "Gemini 4 Argon",
              buckets: [
                { bucketId: "gemini-argon-wtu-weekly", window: "weekly", remainingFraction: 0.6 },
              ],
            },
            {
              displayName: "Gemini 4 Carbon",
              buckets: [
                { bucketId: "gemini-carbon-wtu-weekly", window: "weekly", remainingFraction: 0.4 },
              ],
            },
            {
              displayName: " ",
              buckets: [{ bucketId: "gemini-carbon-5h", window: "5h", remainingFraction: 0.8 }],
            },
          ],
        },
      });
      const limits = yield* probe;
      const byId = new Map(limits.windows.map((window) => [window.id, window]));
      expect(byId.get("gemini-weekly")?.label).toBe("Gemini · Weekly");
      expect(byId.get("gemini-argon-wtu-weekly")?.label).toBe("Gemini 4 Argon · Weekly");
      expect(byId.get("gemini-carbon-wtu-weekly")?.label).toBe("Gemini 4 Carbon · Weekly");
      expect(byId.get("gemini-carbon-5h")?.label).toBe("Gemini Carbon · 5-hour");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("keeps one endpoint's quotas when the other fails", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summaryStatusByHost: { "daily-cloudcode-pa.googleapis.com": 503 },
      });
      const limits = yield* probe;
      expect(limits.unavailable).toBeUndefined();
      expect(limits.windows).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("re-reads changed credentials and clears cached access after sign-out", () =>
    Effect.gen(function* () {
      const { probe, clear, requests, writeToken, tokenPath } = yield* fixture();
      const first = yield* probe;
      yield* writeToken("refresh-b");
      const second = yield* probe;
      expect(second.credentialFingerprint).not.toBe(first.credentialFingerprint);
      expect(requests.filter((request) => request.url.endsWith("/token"))).toHaveLength(2);
      yield* (yield* FileSystem.FileSystem).remove(tokenPath);
      expect((yield* probe).unavailable?.reason).toBe("unsupported");
      yield* writeToken("refresh-b");
      yield* probe;
      expect(requests.filter((request) => request.url.endsWith("/token"))).toHaveLength(3);
      yield* clear;
      yield* probe;
      expect(requests.filter((request) => request.url.endsWith("/token"))).toHaveLength(4);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("names one Google account the same way from every sign-in", () =>
    Effect.gen(function* () {
      const read = (refreshToken: string, userId: string) =>
        fixture({ refreshToken, userId }).pipe(Effect.flatMap((usage) => usage.probe));
      const machineA = yield* read("refresh-a", "google-user-1");
      const machineB = yield* read("refresh-b", "google-user-1");
      const otherAccount = yield* read("refresh-c", "google-user-2");
      expect(machineA.credentialFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(machineB.credentialFingerprint).toBe(machineA.credentialFingerprint);
      expect(otherAccount.credentialFingerprint).not.toBe(machineA.credentialFingerprint);
      expect(JSON.stringify(machineA)).not.toMatch(/google-user-1|someone@example.com/);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("falls back to model quotas without inventing a window duration", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summaryStatus: 404,
        models: {
          models: {
            "gemini-a": {
              modelProvider: "MODEL_PROVIDER_GOOGLE",
              quotaInfo: { remainingFraction: 0.8, resetTime: "2026-10-10T12:00:00Z" },
            },
            "gemini-b": {
              modelProvider: "MODEL_PROVIDER_GOOGLE",
              quotaInfo: { remainingFraction: 0.6, resetTime: "2026-10-10T12:00:00Z" },
            },
            "claude-a": { quotaInfo: { remainingFraction: 0.2 } },
          },
        },
      });
      const limits = yield* probe;
      expect(limits.windows).toHaveLength(2);
      expect(limits.windows.find((window) => window.id === "gemini-quota")?.usedPercent).toBe(40);
      expect(
        limits.windows.every(
          (window) => window.kind === "other" && window.windowDurationMins === undefined,
        ),
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("skips disabled and missing fractions and clamps valid percentages", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summary: {
          buckets: [
            { bucketId: "disabled", remainingFraction: 0, disabled: true },
            { bucketId: "missing", resetTime: "2026-10-10T12:00:00Z" },
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 2, resetTime: "invalid" },
          ],
        },
      });
      expect((yield* probe).windows).toEqual([
        {
          id: "gemini-5h",
          kind: "session",
          label: "Gemini · 5-hour",
          usedPercent: 0,
          windowDurationMins: 300,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("returns a safe failure when OAuth refresh fails", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({ tokenStatus: 401 });
      const limits = yield* probe;
      expect(limits.windows).toEqual([]);
      expect(limits.unavailable?.reason).toBe("probeFailed");
      expect(JSON.stringify(limits)).not.toMatch(/client-secret|refresh-a|access-token/);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reads the native CLI's stored sign-in when acp_token.json is absent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { probe, tokenPath } = yield* fixture({ missingToken: true });
      // The 1.5.x CLI never writes acp_token.json; without a keyring it stores this file instead.
      yield* fs.writeFileString(
        path.join(path.dirname(tokenPath), "antigravity-oauth-token"),
        JSON.stringify({
          token: {
            access_token: "access-token",
            token_type: "Bearer",
            refresh_token: "refresh-a",
            expiry: "2099-01-01T00:00:00Z",
            expires_in: 3600,
          },
          auth_method: "consumer",
          id_token_email: "someone@example.com",
        }),
      );
      const limits = yield* probe;
      expect(limits.unavailable?.message).not.toBe(
        "Sign in with Google to see Antigravity limits.",
      );
      expect(limits.unavailable?.reason).not.toBe("unsupported");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "prefers a newer antigravity-oauth-token over a stale acp_token.json and does not fall back to the stale account when expired",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { probe, tokenPath, requests } = yield* fixture({
          userId: "google-user-2",
          allowCustomBearer: true,
        });
        const cliTokenPath = path.join(path.dirname(tokenPath), "antigravity-oauth-token");

        // Prime cache with the legacy acp_token.json first.
        const first = yield* probe;
        expect(first.unavailable).toBeUndefined();
        expect(requests.some((request) => request.url.endsWith("/token"))).toBe(true);
        requests.length = 0;

        // Switching accounts in agy 1.5.x writes antigravity-oauth-token without removing acp_token.json.
        const oldTime = DateTime.toDateUtc(DateTime.makeUnsafe("2026-10-01T00:00:00Z"));
        const newTime = DateTime.toDateUtc(DateTime.makeUnsafe("2026-10-09T11:30:00Z"));
        yield* fs.writeFileString(
          cliTokenPath,
          JSON.stringify({
            token: {
              access_token: "cli-account-2-token",
              refresh_token: "cli-refresh-2",
              expiry: "2026-10-09T14:00:00Z",
            },
          }),
        );
        yield* fs.utimes(tokenPath, oldTime, oldTime);
        yield* fs.utimes(cliTokenPath, newTime, newTime);

        const second = yield* probe;
        expect(second.unavailable).toBeUndefined();
        expect(second.windows).toHaveLength(4);
        expect(requests.some((request) => request.url.endsWith("/token"))).toBe(false);
        expect(
          requests.some((request) => request.authorization === "Bearer cli-account-2-token"),
        ).toBe(true);
        expect(
          requests
            .filter((request) => request.url.endsWith(":retrieveUserQuotaSummary"))
            .every((request) => request.body === "{}"),
        ).toBe(true);

        // If the newer CLI sign-in expires, do not silently fall back to the stale acp_token.json.
        requests.length = 0;
        yield* fs.writeFileString(
          cliTokenPath,
          JSON.stringify({
            token: {
              access_token: "cli-account-2-expired",
              refresh_token: "cli-refresh-2",
              expiry: "2026-10-09T12:00:30Z",
            },
          }),
        );
        yield* fs.utimes(cliTokenPath, newTime, newTime);

        const expired = yield* probe;
        expect(expired.unavailable?.reason).toBe("probeFailed");
        expect(requests).toEqual([]);

        // When acp_token.json is strictly newer than antigravity-oauth-token, acp_token.json wins.
        const newerAcpTime = DateTime.toDateUtc(DateTime.makeUnsafe("2026-10-09T11:45:00Z"));
        yield* fs.utimes(tokenPath, newerAcpTime, newerAcpTime);

        const third = yield* probe;
        expect(third.unavailable).toBeUndefined();
        expect(requests.some((request) => request.url.endsWith("/token"))).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("reads a Gemini Enterprise keyring sign-in and reports when it has expired", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")));
      const keyringSecret = (expiry: string) =>
        JSON.stringify({ token: { access_token: "access-token", refresh_token: "r", expiry } });
      // Non-macOS Google account instances keep their own sign-in; the shared entry belongs to another app.
      const personal = yield* fixture({
        platform: "linux",
        missingToken: true,
        keyringSecret: keyringSecret("2026-10-09T14:00:00Z"),
      });
      expect((yield* personal.probe).unavailable?.message).toBe(
        "Sign in with Google to see Antigravity limits.",
      );
      expect(personal.requests).toEqual([]);

      const signedIn = yield* fixture({
        authMethod: "oauth-business",
        missingToken: true,
        userId: "google-user-1",
        keyringSecret: keyringSecret("2026-10-09T14:00:00.123456789+01:00"),
      });
      const limits = yield* signedIn.probe;
      expect(limits.unavailable).toBeUndefined();
      expect(limits.windows).toHaveLength(4);
      expect(signedIn.requests.some((request) => request.url.endsWith("/token"))).toBe(false);

      const expired = yield* fixture({
        authMethod: "oauth-business",
        missingToken: true,
        keyringSecret: keyringSecret("2026-10-09T12:00:30Z"),
      });
      expect((yield* expired.probe).unavailable?.reason).toBe("probeFailed");
      expect(expired.requests).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "reads a macOS Keychain sign-in for personal Google accounts when no profile token exists",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const keyringSecret = JSON.stringify({
          token: {
            access_token: "keychain-token",
            refresh_token: "r",
            expiry: "2026-10-09T14:00:00Z",
          },
        });
        const signedIn = yield* fixture({
          platform: "darwin",
          authMethod: "oauth-personal",
          missingToken: true,
          userId: "google-user-mac",
          allowCustomBearer: true,
          keyringSecret,
        });
        const limits = yield* signedIn.probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(4);
        expect(signedIn.requests.some((request) => request.url.endsWith("/token"))).toBe(false);
        expect(
          signedIn.requests.some((request) => request.authorization === "Bearer keychain-token"),
        ).toBe(true);

        // A profile token file still takes precedence over the shared macOS Keychain.
        signedIn.requests.length = 0;
        yield* fs.writeFileString(
          path.join(path.dirname(signedIn.tokenPath), "antigravity-oauth-token"),
          JSON.stringify({
            token: {
              access_token: "profile-token",
              refresh_token: "r2",
              expiry: "2026-10-09T14:00:00Z",
            },
          }),
        );
        const fromProfile = yield* signedIn.probe;
        expect(fromProfile.unavailable).toBeUndefined();
        expect(
          signedIn.requests.some((request) => request.authorization === "Bearer profile-token"),
        ).toBe(true);
        expect(
          signedIn.requests.some((request) => request.authorization === "Bearer keychain-token"),
        ).toBe(false);

        const signedOut = yield* fixture({
          platform: "darwin",
          authMethod: "oauth-personal",
          missingToken: true,
        });
        expect((yield* signedOut.probe).unavailable?.message).toBe(
          "Sign in with Google to see Antigravity limits.",
        );
        expect(signedOut.requests).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "reads go-keyring's Windows credential target without changing it",
    (ctx) =>
      Effect.gen(function* () {
        // Never overwrite a real sign-in on a developer's machine.
        if (readWindowsCliCredential(HostProcess.Architecture.defaultValue())) return ctx.skip();
        yield* TestClock.setTime(
          DateTime.toEpochMillis(DateTime.makeUnsafe("2026-10-09T12:00:00Z")),
        );
        const { AsyncEntry } = yield* Effect.promise(() => import("@napi-rs/keyring"));
        // go-keyring writes the UTF-8 JSON at `<service>:<user>`.
        const target = AsyncEntry.withTarget("gemini:antigravity", "gemini", "antigravity");
        const stored = new TextEncoder().encode(
          JSON.stringify({
            token: { access_token: "access-token", expiry: "2026-10-09T14:00:00Z" },
          }),
        );
        yield* Effect.acquireRelease(
          Effect.promise(() => target.setSecret(stored)),
          () => Effect.promise(() => target.deleteCredential()),
        );
        const { probe } = yield* fixture({
          authMethod: "oauth-business",
          missingToken: true,
          nativeKeyring: true,
        });
        const limits = yield* probe;
        expect(limits.unavailable).toBeUndefined();
        expect(limits.windows).toHaveLength(4);
        expect(readWindowsCliCredential(HostProcess.Architecture.defaultValue())).toEqual(
          Buffer.from(stored),
        );
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it("decodes go-keyring's macOS encodings", () => {
    const value = '{"token":{}}';
    const bytes = (text: string) => new TextEncoder().encode(text);
    expect(decodeGoKeyringSecret(bytes(value))).toBe(value);
    expect(
      decodeGoKeyringSecret(bytes(`go-keyring-base64:${Buffer.from(value).toString("base64")}`)),
    ).toBe(value);
    expect(
      decodeGoKeyringSecret(bytes(`go-keyring-encoded:${Buffer.from(value).toString("hex")}`)),
    ).toBe(value);
  });

  it("reads and decodes macOS /usr/bin/security output and handles missing items", async () => {
    const value = '{"token":{"access_token":"tok"}}';
    const multiline = '{\n  "token": {"access_token": "tok"}\n}';
    expect(decodeMacosSecurityOutput("")).toBeUndefined();
    expect(decodeMacosSecurityOutput("\n")).toBeUndefined();
    expect(decodeMacosSecurityOutput(`${value}\n`)).toBe(value);
    expect(
      decodeMacosSecurityOutput(`go-keyring-base64:${Buffer.from(value).toString("base64")}\n`),
    ).toBe(value);
    expect(
      decodeMacosSecurityOutput(`go-keyring-encoded:${Buffer.from(value).toString("hex")}\n`),
    ).toBe(value);
    expect(decodeMacosSecurityOutput(`${Buffer.from(multiline).toString("hex")}\n`)).toBe(
      multiline,
    );

    let capturedArgs: ReadonlyArray<string> = [];
    let capturedFile = "";
    const found = await readMacosCliCredential(async (file, args, options) => {
      capturedFile = file;
      capturedArgs = args;
      expect(options.encoding).toBe("utf8");
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.maxBuffer).toBeGreaterThan(0);
      return `go-keyring-base64:${Buffer.from(value).toString("base64")}\n`;
    });
    expect(capturedFile).toBe("/usr/bin/security");
    expect(capturedArgs).toEqual([
      "find-generic-password",
      "-s",
      "gemini",
      "-a",
      "antigravity",
      "-w",
    ]);
    expect(found).toBe(value);

    const missing = await readMacosCliCredential(async () => {
      const err = Object.assign(new Error("item not found"), { code: 44 });
      throw err;
    });
    expect(missing).toBeUndefined();

    await expect(
      readMacosCliCredential(async () => {
        const err = Object.assign(new Error("interaction not allowed"), { code: 36 });
        throw err;
      }),
    ).rejects.toThrow("interaction not allowed");

    await expect(
      readMacosCliCredential(async () => {
        const err = Object.assign(new Error("timed out"), {
          code: null,
          killed: true,
          signal: "SIGTERM",
        });
        throw err;
      }),
    ).rejects.toThrow("timed out");

    await expect(
      readMacosCliCredential(async () => {
        const err = Object.assign(new Error("killed with code 44"), { code: 44, killed: true });
        throw err;
      }),
    ).rejects.toThrow("killed with code 44");
  });

  it("deduplicates concurrent in-flight keyring reads and allows fresh reads after settlement", async () => {
    let calls = 0;
    let release!: (value: string | undefined) => void;
    const loader = () => {
      calls += 1;
      return new Promise<string | undefined>((resolve) => {
        release = resolve;
      });
    };

    const first = readCliKeyringSecretOnce("test-dedup-key", loader);
    const second = readCliKeyringSecretOnce("test-dedup-key", loader);
    expect(calls).toBe(1);
    release("token-1");
    expect(await Promise.all([first, second])).toEqual(["token-1", "token-1"]);

    const third = readCliKeyringSecretOnce("test-dedup-key", async () => {
      calls += 1;
      return "token-2";
    });
    expect(await third).toBe("token-2");
    expect(calls).toBe(2);

    await expect(
      readCliKeyringSecretOnce("test-dedup-key", async () => {
        calls += 1;
        throw new Error("keyring locked");
      }),
    ).rejects.toThrow("keyring locked");
    expect(
      await readCliKeyringSecretOnce("test-dedup-key", async () => {
        calls += 1;
        return "token-3";
      }),
    ).toBe("token-3");
    expect(calls).toBe(4);
  });

  it.effect("does not make network requests for API keys or missing sign-ins", () =>
    Effect.gen(function* () {
      for (const options of [{ authMethod: "gemini-api-key" as const }, { missingToken: true }]) {
        const { probe, requests } = yield* fixture(options);
        expect((yield* probe).unavailable?.reason).toBe("unsupported");
        expect(requests).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("silently refreshes a revoked cached access token and retries once", () =>
    Effect.gen(function* () {
      const { probe, requests } = yield* fixture({ revokeFirstTokenAfterFirstProbe: true });
      expect((yield* probe).windows.length).toBeGreaterThan(0);
      expect(requests.filter((r) => r.url.endsWith("/token"))).toHaveLength(1);

      // Second probe uses cached token, receives 401, refreshes once, and recovers silently.
      const healed = yield* probe;
      expect(healed.unavailable).toBeUndefined();
      expect(healed.windows.length).toBeGreaterThan(0);
      expect(requests.filter((r) => r.url.endsWith("/token"))).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("groups Gemini 5-hour and weekly ahead of Claude and GPT windows", () =>
    Effect.gen(function* () {
      const { probe } = yield* fixture({
        summary: {
          groups: [
            {
              displayName: "Claude and GPT models",
              buckets: [
                {
                  bucketId: "3p-weekly",
                  window: "weekly",
                  remainingFraction: 0.6,
                  resetTime: "2026-10-12T19:41:43Z",
                },
                {
                  bucketId: "3p-5h",
                  window: "5h",
                  remainingFraction: 0.9,
                  resetTime: "2026-10-09T16:06:01Z",
                },
              ],
            },
            {
              displayName: "Gemini Models",
              buckets: [
                {
                  bucketId: "gemini-weekly",
                  window: "weekly",
                  remainingFraction: 0.43,
                  resetTime: "2026-10-12T19:41:43Z",
                },
                {
                  bucketId: "gemini-5h",
                  window: "5h",
                  remainingFraction: 0,
                  resetTime: "2026-10-09T16:06:01Z",
                },
              ],
            },
          ],
        },
      });
      expect((yield* probe).windows.map((window) => [window.id, window.label])).toEqual([
        ["gemini-5h", "Gemini · 5-hour"],
        ["gemini-weekly", "Gemini · Weekly"],
        ["3p-5h", "Claude & GPT (shared) · 5-hour"],
        ["3p-weekly", "Claude & GPT (shared) · Weekly"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "does not refresh a valid cached token when quota responses are legitimately empty",
    () =>
      Effect.gen(function* () {
        const { probe, requests } = yield* fixture({
          summary: { buckets: [] },
          models: { models: {} },
        });
        expect((yield* probe).unavailable?.reason).toBe("probeFailed");
        expect(requests.filter((r) => r.url.endsWith("/token"))).toHaveLength(1);

        expect((yield* probe).unavailable?.reason).toBe("probeFailed");
        expect(requests.filter((r) => r.url.endsWith("/token"))).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect.each([
    {
      name: "the token file's account",
      token: JSON.stringify({ token: { access_token: "a" }, id_token_email: " person@x.com " }),
      expected: "person@x.com",
    },
    {
      name: "nothing for an API key",
      authMethod: "gemini-api-key" as const,
      token: JSON.stringify({ id_token_email: "person@x.com" }),
      expected: undefined,
    },
    { name: "nothing without a token file", token: undefined, expected: undefined },
    { name: "nothing for malformed JSON", token: "{", expected: undefined },
    {
      name: "nothing for an empty email",
      token: JSON.stringify({ id_token_email: "" }),
      expected: undefined,
    },
  ])("reports $name as the account email", ({ token, authMethod, expected }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const usage = yield* fixture({
        missingToken: true,
        platform: "linux",
        ...(authMethod ? { authMethod } : {}),
      });
      if (token !== undefined) {
        yield* fs.writeFileString(
          path.join(path.dirname(usage.tokenPath), "antigravity-oauth-token"),
          token,
        );
      }
      expect(yield* usage.accountEmail).toBe(expected);
      expect(usage.requests).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "reads account email from macOS Keychain fallback, prefers profile token, and ignores stale CLI email when acp_token.json is newer",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mac = yield* fixture({
          platform: "darwin",
          authMethod: "oauth-personal",
          missingToken: true,
          keyringSecret: JSON.stringify({
            token: { access_token: "keychain-token" },
            id_token_email: "mac@example.com",
          }),
        });
        expect(yield* mac.accountEmail).toBe("mac@example.com");

        const cliTokenPath = path.join(path.dirname(mac.tokenPath), "antigravity-oauth-token");
        yield* fs.writeFileString(
          cliTokenPath,
          JSON.stringify({
            token: { access_token: "profile-token" },
            id_token_email: "profile@example.com",
          }),
        );
        expect(yield* mac.accountEmail).toBe("profile@example.com");

        const olderTime = DateTime.toDateUtc(DateTime.makeUnsafe("2026-10-01T00:00:00Z"));
        const newerTime = DateTime.toDateUtc(DateTime.makeUnsafe("2026-10-09T12:00:00Z"));
        yield* mac.writeToken("refresh-a");
        yield* fs.utimes(cliTokenPath, olderTime, olderTime);
        yield* fs.utimes(mac.tokenPath, newerTime, newerTime);
        expect(yield* mac.accountEmail).toBeUndefined();
        expect(mac.requests).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

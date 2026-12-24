import { expect, it } from "@effect/vitest";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as FeedRelease from "./feedRelease.ts";

const nightly = "0.1.17-nightly.20261213.42";

const makeService = (options: {
  readonly environment?: Record<string, string>;
  readonly policy?: ManagedPolicyDocument;
  readonly files?: Record<string, string>;
  readonly requested?: string[];
  readonly stall?: boolean;
}) =>
  FeedRelease.make().pipe(
    Effect.provide(ManagedPolicy.layerTest(options.policy)),
    Effect.provideService(HostProcess.Environment, options.environment ?? {}),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        options.requested?.push(request.url);
        if (options.stall === true) return Effect.never;
        const fileName = new URL(request.url).pathname.split("/").pop() ?? "";
        const body = options.files?.[fileName];
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            body === undefined ? new Response("Not Found", { status: 404 }) : new Response(body),
          ),
        );
      }),
    ),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Architecture, "x64"),
  );

it.effect("answers with the version the release base URL's feed publishes", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const service = yield* makeService({
      environment: { T3CODE_RELEASE_BASE_URL: "https://feed.example.com/t3code/" },
      files: { "nightly-linux.yml": `version: ${nightly}\nfiles: []\ndatabaseMigration: 81\n` },
      requested,
    });
    expect(yield* service.get({ spec: "nightly" })).toEqual({
      version: nightly,
      databaseMigration: 81,
    });
    expect(yield* service.get({ spec: "latest" })).toBeNull();
    expect(requested).toEqual([
      "https://feed.example.com/t3code/nightly-linux.yml",
      "https://feed.example.com/t3code/latest-linux.yml",
    ]);
  }),
);

it.effect("reads a managed mirror before the release base URL", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const service = yield* makeService({
      environment: { T3CODE_RELEASE_BASE_URL: "https://feed.example.com/t3code" },
      policy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { updates: { mode: "auto", feedUrl: "https://mirror.example.com/t3?token=abc" } },
      },
      files: { "latest-linux.yml": "'version': '1.4.0'\nfiles: []\n'databaseMigration': 81\n" },
      requested,
    });
    expect(yield* service.get({ spec: "latest" })).toEqual({
      version: "1.4.0",
      databaseMigration: 81,
    });
    expect(requested).toEqual(["https://mirror.example.com/t3/latest-linux.yml?token=abc"]);
  }),
);

it.effect("refuses a feed file for another track or an unreachable feed", () =>
  Effect.gen(function* () {
    const environment = { T3CODE_RELEASE_BASE_URL: "https://feed.example.com/t3code" };
    const wrongTrack = yield* makeService({
      environment,
      files: { "latest-linux.yml": `version: ${nightly}\n` },
    });
    expect((yield* wrongTrack.get({ spec: "latest" }).pipe(Effect.flip)).message).toBe(
      "latest-linux.yml from the update feed names no stable version.",
    );
    const stalled = yield* makeService({ environment, stall: true });
    const fiber = yield* stalled.get({ spec: "nightly" }).pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    expect((yield* Fiber.join(fiber)).message).toBe(
      "Could not read nightly-linux.yml from the update feed.",
    );
  }),
);

it.effect("never falls back to a public registry when no feed is configured", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const service = yield* makeService({ requested });
    expect((yield* service.get({ spec: "nightly" }).pipe(Effect.flip)).message).toBe(
      "This server has no update feed configured.",
    );
    expect((yield* service.get({ spec: "9.9.9" as "nightly" }).pipe(Effect.flip)).message).toBe(
      "Invalid release track.",
    );
    expect(requested).toEqual([]);
  }),
);

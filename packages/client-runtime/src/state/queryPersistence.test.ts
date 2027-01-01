import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { UsageDay, USAGE_CONTRACT_VERSION, type UsageSummary } from "@t3tools/contracts/usage";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { EnvironmentQueryStore, persistQuery } from "./queryPersistence.ts";
import { usageSummaryPersistence } from "./usageSummaryPersistence.ts";

const env = EnvironmentId.make("one");
const persisted = persistQuery(Schema.Struct({ title: Schema.String }));

function store(records = new Map<string, string>()) {
  return {
    load: (environmentId: EnvironmentId, key: string) =>
      Effect.sync(() => Option.fromUndefinedOr(records.get(`${environmentId}:${key}`))),
    save: (environmentId: EnvironmentId, key: string, payload: string) =>
      Effect.sync(() => {
        records.set(`${environmentId}:${key}`, payload);
      }),
  };
}

describe("query persistence", () => {
  it.effect("restores an hourly preview only for the same window and environment", () =>
    Effect.gen(function* () {
      const timeZone = "UTC";
      const sinceDay = UsageDay.make("2026-08-01");
      const untilDay = UsageDay.make("2026-08-02");
      const key = (minute: string) =>
        JSON.stringify([
          "usage",
          {
            timeZone,
            sinceDay,
            untilDay,
            resolution: "hour",
            sinceTime: sinceDay + "T10:" + minute + ":00Z",
            untilTime: untilDay + "T10:" + minute + ":00Z",
          },
        ]);
      const preview: UsageSummary = {
        contractVersion: USAGE_CONTRACT_VERSION,
        timeZone,
        sinceDay,
        untilDay,
        readAt: "2026-08-02T10:00:00Z",
        scanDurationMs: 12,
        pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 1 },
        buckets: [],
        sources: [
          {
            fingerprint: {
              provider: "claude",
              hostId: "one",
              volumeId: "",
              resolvedHomePath: "/projects",
            },
            status: "partial",
            refreshing: true,
            message: null,
            scannedFiles: 1,
            skippedFiles: 0,
            malformedRecords: 0,
            distinctSessions: 1,
          },
        ],
      };
      yield* usageSummaryPersistence.save(env, key("00"), preview);
      expect(yield* usageSummaryPersistence.load(env, key("00"))).toEqual(Option.some(preview));
      expect(yield* usageSummaryPersistence.load(env, key("01"))).toEqual(Option.none());
      expect(yield* usageSummaryPersistence.load(EnvironmentId.make("two"), key("00"))).toEqual(
        Option.none(),
      );
    }).pipe(Effect.provideService(EnvironmentQueryStore, store())),
  );

  it.effect("ignores corrupt or incompatible records", () =>
    Effect.gen(function* () {
      expect(yield* persisted.load(env, "broken")).toEqual(Option.none());
      expect(yield* persisted.load(env, "incompatible")).toEqual(Option.none());
    }).pipe(
      Effect.provideService(
        EnvironmentQueryStore,
        store(
          new Map([
            ["one:broken", "not json"],
            ["one:incompatible", '{"title":42}'],
          ]),
        ),
      ),
    ),
  );
});

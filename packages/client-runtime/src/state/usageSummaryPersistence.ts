import {
  USAGE_CONTRACT_VERSION,
  UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { makeWindow } from "@t3tools/shared/usageFormat";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { persistQuery, type QueryPersistence } from "./queryPersistence.ts";

const store = persistQuery(UsageSummary);
const hourly = persistQuery(
  Schema.Struct({ sinceTime: Schema.String, untilTime: Schema.String, summary: UsageSummary }),
);

function windowKey(key: string) {
  const [label, input] = JSON.parse(key) as [string, UsageSummaryInput];
  if (input.resolution === "hour") {
    const { sinceTime, untilTime, timeZone, modelFilter } = input;
    if (!sinceTime || !untilTime) return null;
    return {
      input,
      row: JSON.stringify([label, { resolution: "hour", timeZone, modelFilter }]),
      sinceTime,
      untilTime,
    };
  }
  return {
    input,
    row:
      input.sinceDay === "2024-01-01"
        ? JSON.stringify([label, { ...input, untilDay: "latest" }])
        : key,
  };
}

export const usageSummaryPersistence: QueryPersistence<UsageSummary> = {
  load: Effect.fn("usageSummaryPersistence.load")(function* (
    environmentId: EnvironmentId,
    key: string,
  ) {
    const window = windowKey(key);
    if (window === null) return Option.none();
    if ("sinceTime" in window) {
      const cached = yield* hourly.load(environmentId, window.row);
      if (Option.isNone(cached)) return Option.none();
      const { sinceTime, untilTime, summary } = cached.value;
      return sinceTime === window.sinceTime &&
        untilTime === window.untilTime &&
        summary.sinceDay === window.input.sinceDay &&
        summary.untilDay === window.input.untilDay &&
        summary.timeZone === window.input.timeZone &&
        summary.contractVersion === USAGE_CONTRACT_VERSION
        ? Option.some(summary)
        : Option.none();
    }
    let saved = yield* store.load(environmentId, window.row);
    if (Option.isNone(saved) && key !== window.row) saved = yield* store.load(environmentId, key);
    if (Option.isNone(saved)) return saved;
    const summary = saved.value;
    const { input } = window;
    if (
      summary.contractVersion !== USAGE_CONTRACT_VERSION ||
      summary.notModified === true ||
      summary.timeZone !== input.timeZone ||
      summary.sinceDay !== input.sinceDay ||
      summary.untilDay > input.untilDay
    )
      return Option.none();
    if (summary.untilDay === input.untilDay) return saved;
    const { revision: _revision, ...previous } = summary;
    return Option.some({
      ...previous,
      untilDay: input.untilDay,
    });
  }),
  save: (environmentId, key, value) => {
    const window = windowKey(key);
    if (
      window === null ||
      value.notModified === true ||
      value.sources.some(
        (source) => source.status === "failed" || (source.refreshing && !window.sinceTime),
      )
    )
      return Effect.void;
    if (window.sinceTime && window.untilTime) {
      return hourly.save(environmentId, window.row, {
        sinceTime: window.sinceTime,
        untilTime: window.untilTime,
        summary: value,
      });
    }
    if (window.row !== key) {
      const today = makeWindow(0);
      if (value.timeZone === today.timeZone && value.untilDay < today.untilDay) return Effect.void;
    }
    return store.save(environmentId, window.row, value);
  },
};

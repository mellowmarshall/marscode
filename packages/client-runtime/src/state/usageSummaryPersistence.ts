import {
  USAGE_CONTRACT_VERSION,
  UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { makeWindow } from "@t3tools/shared/usageFormat";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { persistQuery, type QueryPersistence } from "./queryPersistence.ts";

const store = persistQuery(UsageSummary);

function windowKey(key: string) {
  const [label, input] = JSON.parse(key) as [string, UsageSummaryInput];
  if (input.resolution === "hour") return null;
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
      value.sources.some((source) => source.refreshing || source.status === "failed")
    )
      return Effect.void;
    if (window.row !== key) {
      const today = makeWindow(0);
      if (value.timeZone === today.timeZone && value.untilDay < today.untilDay) return Effect.void;
    }
    return store.save(environmentId, window.row, value);
  },
};

import { UsageProviderKind } from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, writeLocalStorageValue } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
const UsagePagePreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["cost", "tokens", "limits", "reviews", "cerno"]),
  windowDays: Schema.Literals([1, 7, 30, 90, 365, 0]),
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
  combinedLimitDrivers: Schema.optional(Schema.Array(Schema.String)),
  stackedLimitDrivers: Schema.optional(Schema.Array(Schema.String)),
  limitAccountNames: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;

const DEFAULT_PREFERENCES: UsagePagePreferences = { metric: "limits", windowDays: 30 };

export function readUsagePagePreferences(): UsagePagePreferences {
  try {
    return getLocalStorageItem(STORAGE_KEY, UsagePagePreferencesSchema) ?? DEFAULT_PREFERENCES;
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

export function saveUsagePagePreferences(patch: Partial<UsagePagePreferences>): void {
  writeLocalStorageValue(
    STORAGE_KEY,
    (current) => ({ ...current, ...patch }),
    DEFAULT_PREFERENCES,
    UsagePagePreferencesSchema,
    { keepRejected: true },
  );
}

export function patchUsagePagePreferences(
  patch: Partial<UsagePagePreferences>,
): UsagePagePreferences {
  saveUsagePagePreferences(patch);
  return { ...readUsagePagePreferences(), ...patch };
}

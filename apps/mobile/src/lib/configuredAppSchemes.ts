import Constants from "expo-constants";

import { normalizeAppSchemes } from "./appSchemes";

export function resolveConfiguredAppSchemes(): ReadonlyArray<string> {
  return normalizeAppSchemes(Constants.expoConfig?.scheme);
}

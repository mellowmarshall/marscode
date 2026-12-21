import { requiredLayersForTier, type RsiTier } from "./rsiSchema.ts";

const LAYER_LABELS: Readonly<Record<string, string>> = {
  l0_execution: "L0",
  l1_data: "L1",
  l2_eval: "L2",
  l3_router: "L3",
  l4_adaptation: "L4",
  l5_memory: "L5",
  l6_search: "L6",
  l7_governance: "L7",
};

/** Validate `playbook-evidence/v1` receipt specifics for `section === "rsi"`. */
export function validateRsiEvidenceSpecifics(
  measurements: Readonly<Record<string, unknown>> | null,
  settings: Readonly<Record<string, unknown>>,
  errors: string[],
): void {
  if (!measurements) {
    errors.push(
      "rsi evidence must include measurements {tier, regime, layersVerified, antiPlaybookClean, moduleCount, testsPassed} (§17.3)",
    );
    return;
  }
  const tier = measurements.tier;
  if (tier !== 1 && tier !== 2 && tier !== 3) {
    errors.push("rsi evidence measurements.tier must be 1, 2, or 3 (§17.3)");
  } else if (typeof settings.tier === "number" && tier < settings.tier) {
    errors.push(
      `rsi evidence measurements.tier (${tier}) is below declared contracts.rsi.tier (${settings.tier}) (§17.3)`,
    );
  }
  const regime = measurements.regime;
  if (regime !== "small-model" && regime !== "llm-post-train" && regime !== "harness") {
    errors.push(
      "rsi evidence measurements.regime must be 'small-model', 'llm-post-train', or 'harness' (§17.3)",
    );
  } else if (typeof settings.regime === "string" && regime !== settings.regime) {
    errors.push(
      `rsi evidence measurements.regime '${regime}' does not match declared '${settings.regime}' (§17.3)`,
    );
  }
  const layers = measurements.layersVerified;
  if (!Array.isArray(layers) || !layers.every((item) => typeof item === "string")) {
    errors.push("rsi evidence measurements.layersVerified must be a string array (§17.3)");
  } else if (tier === 1 || tier === 2 || tier === 3) {
    const present = new Set(layers);
    const needed = requiredLayersForTier(tier as RsiTier).map((k) => LAYER_LABELS[k] ?? k);
    const missing = needed.filter((label) => !present.has(label));
    if (missing.length > 0) {
      errors.push(
        `rsi evidence measurements.layersVerified missing Tier ${tier} layer(s): ${missing.join(", ")} (§17.3)`,
      );
    }
  }
  if (measurements.antiPlaybookClean !== true) {
    errors.push("rsi evidence measurements.antiPlaybookClean must be true (§17.2)");
  }
  if (
    typeof measurements.moduleCount !== "number" ||
    !Number.isInteger(measurements.moduleCount) ||
    measurements.moduleCount < 1
  ) {
    errors.push("rsi evidence measurements.moduleCount must be a positive integer (§17.3)");
  }
  if (
    typeof measurements.testsPassed !== "number" ||
    !Number.isInteger(measurements.testsPassed) ||
    measurements.testsPassed < 1
  ) {
    errors.push("rsi evidence measurements.testsPassed must be an integer >= 1 (§17.3)");
  }
}

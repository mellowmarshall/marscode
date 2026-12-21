// oxlint-disable effecttsgo/node-builtin-import -- Loads and validates rsi.json against rsi.schema.json.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import rsiSchemaJson from "../schema/rsi.schema.json" with { type: "json" };
import { validateAgainstSchema } from "./declarationSchema.ts";
import { isRecord, parseStrictJson } from "./strictJson.ts";

export const RSI_MANIFEST = "rsi.json";
export const RSI_SCHEMA = "marscode-rsi/v1";
const MAX_MANIFEST_BYTES = 256 * 1024;
const PLACEHOLDER_RE = /(?:^|[^A-Za-z0-9])(?:TODO|TBD|FIXME|PLACEHOLDER)(?:[^A-Za-z0-9]|$)/;

export type RsiTier = 1 | 2 | 3;
export type RsiRegime = "small-model" | "llm-post-train" | "harness";

export interface RsiJudgeSpec {
  readonly module: string;
  readonly crossFamily: boolean;
  readonly pruneOnSkip: boolean;
  readonly maxBacklog: number;
  readonly maxAgeDays: number;
}

export interface RsiManifest {
  readonly schema: typeof RSI_SCHEMA;
  readonly tier: RsiTier;
  readonly regime: RsiRegime;
  readonly entrypoint: string;
  readonly rsiDir?: string | undefined;
  readonly maxModules?: number | undefined;
  readonly layers: {
    readonly l0_execution: {
      readonly runnerModule: string;
      readonly remoteModule?: string | undefined;
      readonly promoteModule?: string | undefined;
      readonly atomicPromote: boolean;
      readonly timeoutHandling: boolean;
      readonly contentHashing: boolean;
      readonly pinnedBackend?: string | undefined;
      readonly auditorModule?: string | undefined;
    };
    readonly l1_data: {
      readonly curationModule: string;
      readonly prunerModule?: string | undefined;
      readonly groupSplitKey: string;
      readonly dataAccumulation: boolean;
      readonly judge?: RsiJudgeSpec | undefined;
    };
    readonly l2_eval: {
      readonly gateModule: string;
      readonly statsModule: string;
      readonly holdoutLedger: string;
      readonly phase1aScreen?: string | undefined;
      readonly maxHoldoutCandidates: number;
      readonly fixedAnchorSuites: ReadonlyArray<string>;
      readonly statMethod: "bootstrap" | "mcnemar" | "e_value" | "confidence_sequence";
      readonly minPositives: number;
      readonly cumulativeAnchorFloor?: boolean | undefined;
      readonly untunedFallback: boolean;
    };
    readonly l3_router?: {
      readonly calibrationFastPath: string;
      readonly configModule?: string | undefined;
      readonly biasAnchorMode: "gen0-clamped" | "none";
      readonly calibrationReplayMin: number;
      readonly sufficiencyGated?: boolean | undefined;
    };
    readonly l4_adaptation?: {
      readonly trainModule: string;
      readonly mergeStrategy: string;
      readonly interferenceControl: string;
      readonly sharedBackboneMultiSeed?: boolean | undefined;
    };
    readonly l5_memory: {
      readonly memoryModule: string;
      readonly attemptLedger: string;
      readonly recordsRejects: boolean;
      readonly compactTopK?: number | undefined;
    };
    readonly l6_search?: {
      readonly replayModule?: string | undefined;
      readonly singleExplorerDefault: boolean;
      readonly continuousSweeps: boolean;
      readonly failureTaxonomy?: boolean | undefined;
    };
    readonly l7_governance?: {
      readonly readOnlyLockedPaths: ReadonlyArray<string>;
      readonly editableMetaPaths: ReadonlyArray<string>;
    };
  };
  readonly antiPlaybook: {
    readonly noDeadRegularizers: boolean;
    readonly noUnboundedBiasRatchet: boolean;
    readonly noMtimeOrSizeHash: boolean;
    readonly noSameFamilyJudge: boolean;
    readonly noSyntheticReplacement: boolean;
    readonly noCoarseBitmaskGrid: boolean;
  };
  readonly tests: ReadonlyArray<string>;
}

export interface LoadedRsiManifest {
  readonly path: string;
  readonly data: RsiManifest | null;
  readonly errors: ReadonlyArray<string>;
}

function collectPlaceholders(value: unknown, path: string, errors: string[]): void {
  if (typeof value === "string") {
    if (PLACEHOLDER_RE.test(value)) {
      errors.push(`${path}: contains unfinished placeholder value '${value}'`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => collectPlaceholders(item, `${path}[${idx}]`, errors));
    return;
  }
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      collectPlaceholders(v, path ? `${path}.${k}` : k, errors);
    }
  }
}

export function requiredLayersForTier(tier: RsiTier): ReadonlyArray<string> {
  if (tier === 1) return ["l0_execution", "l1_data", "l2_eval", "l5_memory"];
  return [
    "l0_execution",
    "l1_data",
    "l2_eval",
    "l3_router",
    "l4_adaptation",
    "l5_memory",
    "l6_search",
    "l7_governance",
  ];
}

function validateRsiManifest(data: unknown): ReadonlyArray<string> {
  const errors = [
    ...validateAgainstSchema(data, rsiSchemaJson as Readonly<Record<string, unknown>>),
  ];
  if (!isRecord(data)) return errors;
  collectPlaceholders(data, "", errors);

  const tier = data.tier;
  const layers = isRecord(data.layers) ? data.layers : null;
  if ((tier === 1 || tier === 2 || tier === 3) && layers) {
    for (const layerName of requiredLayersForTier(tier)) {
      if (!(layerName in layers)) {
        errors.push(`layers.${layerName}: required for Tier ${tier} RSI manifest`);
      }
    }
    if (tier >= 2) {
      const l2 = isRecord(layers.l2_eval) ? layers.l2_eval : null;
      if (l2 && l2.cumulativeAnchorFloor !== true) {
        errors.push("layers.l2_eval.cumulativeAnchorFloor: Tier 2+ requires true");
      }
      if (l2 && typeof l2.maxHoldoutCandidates === "number" && l2.maxHoldoutCandidates > 2) {
        errors.push("layers.l2_eval.maxHoldoutCandidates: Tier 2+ requires <= 2");
      }
      const l3 = isRecord(layers.l3_router) ? layers.l3_router : null;
      if (l3 && l3.biasAnchorMode !== "gen0-clamped") {
        errors.push("layers.l3_router.biasAnchorMode: Tier 2+ requires 'gen0-clamped'");
      }
      if (l3 && typeof l3.calibrationReplayMin === "number" && l3.calibrationReplayMin < 200) {
        errors.push("layers.l3_router.calibrationReplayMin: Tier 2+ requires >= 200");
      }
      const l6 = isRecord(layers.l6_search) ? layers.l6_search : null;
      if (l6 && l6.continuousSweeps !== true) {
        errors.push("layers.l6_search.continuousSweeps: Tier 2+ requires true");
      }
      if (tier === 3) {
        const l7 = isRecord(layers.l7_governance) ? layers.l7_governance : null;
        if (!l7 || !Array.isArray(l7.editableMetaPaths) || l7.editableMetaPaths.length === 0) {
          errors.push(
            "layers.l7_governance.editableMetaPaths: Tier 3 must declare editable meta paths",
          );
        }
      }
    }
  }
  const ap = isRecord(data.antiPlaybook) ? data.antiPlaybook : null;
  if (ap) {
    for (const [key, val] of Object.entries(ap)) {
      if (val !== true) errors.push(`antiPlaybook.${key}: must be true (RSI_PLAYBOOK.md §4)`);
    }
  }
  return errors;
}

export function loadRsiManifest(root: string, relPath = RSI_MANIFEST): LoadedRsiManifest {
  const full = NodePath.join(root, relPath);
  let text: string;
  try {
    const st = NodeFS.lstatSync(full);
    if (!st.isFile())
      return { path: relPath, data: null, errors: [`${relPath} is not a regular file`] };
    if (st.size > MAX_MANIFEST_BYTES) {
      return { path: relPath, data: null, errors: [`${relPath} is larger than 256 KiB`] };
    }
    text = NodeFS.readFileSync(full, "utf8");
  } catch {
    return { path: relPath, data: null, errors: [`${relPath} is missing`] };
  }
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text);
  } catch (cause) {
    return {
      path: relPath,
      data: null,
      errors: [
        `${relPath} is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
      ],
    };
  }
  const errors = validateRsiManifest(parsed);
  return {
    path: relPath,
    data: errors.length === 0 && isRecord(parsed) ? (parsed as unknown as RsiManifest) : null,
    errors,
  };
}

export function referencedManifestPaths(manifest: RsiManifest): ReadonlyArray<string> {
  const paths = new Set<string>([manifest.entrypoint, ...manifest.tests]);
  const { layers } = manifest;
  paths.add(layers.l0_execution.runnerModule);
  if (layers.l0_execution.remoteModule) paths.add(layers.l0_execution.remoteModule);
  if (layers.l0_execution.promoteModule) paths.add(layers.l0_execution.promoteModule);
  if (layers.l0_execution.auditorModule) paths.add(layers.l0_execution.auditorModule);
  paths.add(layers.l1_data.curationModule);
  if (layers.l1_data.prunerModule) paths.add(layers.l1_data.prunerModule);
  if (layers.l1_data.judge) paths.add(layers.l1_data.judge.module);
  paths.add(layers.l2_eval.gateModule);
  paths.add(layers.l2_eval.statsModule);
  if (layers.l2_eval.phase1aScreen) paths.add(layers.l2_eval.phase1aScreen);
  if (layers.l3_router) {
    paths.add(layers.l3_router.calibrationFastPath);
    if (layers.l3_router.configModule) paths.add(layers.l3_router.configModule);
  }
  if (layers.l4_adaptation) paths.add(layers.l4_adaptation.trainModule);
  paths.add(layers.l5_memory.memoryModule);
  if (layers.l6_search?.replayModule) paths.add(layers.l6_search.replayModule);
  return [...paths].toSorted();
}

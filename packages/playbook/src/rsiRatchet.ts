import type { ReadFile } from "./ratchet.ts";
import { isRecord, parseStrictJson } from "./strictJson.ts";

function parseJsonRecord(text: string | null): Readonly<Record<string, unknown>> | null {
  if (!text) return null;
  try {
    const parsed: unknown = parseStrictJson(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function checkDroppedEntries(
  path: string,
  baseArr: unknown,
  headArr: unknown,
  problems: string[],
): void {
  if (!Array.isArray(baseArr)) return;
  const hSet = new Set(Array.isArray(headArr) ? headArr.map(String) : []);
  const dropped = baseArr.map(String).filter((item) => !hSet.has(item));
  if (dropped.length > 0) {
    problems.push(`${path} dropped ${dropped.join(", ")}`);
  }
}

/**
 * Prevent loosening of the committed `rsi.json` manifest against the base branch:
 * tier cannot drop, structural bounds (`rsiDir`, `entrypoint`, `maxModules`) cannot weaken,
 * judge/locked-path/test/backend guarantees cannot shrink, and safety booleans cannot flip off.
 */
export function rsiManifestRatchetProblems(
  baseContract: Readonly<Record<string, unknown>>,
  headContract: Readonly<Record<string, unknown>>,
  readHead: ReadFile | undefined,
  readBase: ReadFile | undefined,
): string[] {
  const problems: string[] = [];
  if (
    typeof baseContract.tier === "number" &&
    typeof headContract.tier === "number" &&
    headContract.tier < baseContract.tier
  ) {
    problems.push(`rsi.tier lowered: ${baseContract.tier} -> ${headContract.tier} (§17)`);
  }
  const baseFile = typeof baseContract.file === "string" ? baseContract.file : "rsi.json";
  const headFile = typeof headContract.file === "string" ? headContract.file : baseFile;
  if (!readHead || !readBase) return problems;

  const baseDoc = parseJsonRecord(readBase(baseFile));
  if (!baseDoc) return problems;
  const headDoc = parseJsonRecord(readHead(headFile));
  if (!headDoc) {
    problems.push(`rsi manifest '${headFile}' removed or unreadable (§17)`);
    return problems;
  }

  if (
    typeof baseDoc.tier === "number" &&
    (typeof headDoc.tier !== "number" || headDoc.tier < baseDoc.tier)
  ) {
    problems.push(`${headFile}: tier lowered (${String(baseDoc.tier)} -> ${String(headDoc.tier)})`);
  }
  const dirOf = (doc: Readonly<Record<string, unknown>>): string => {
    if (typeof doc.rsiDir === "string" && doc.rsiDir.trim())
      return doc.rsiDir.trim().replace(/\/+$/, "");
    if (typeof doc.entrypoint === "string" && doc.entrypoint.includes("/")) {
      return doc.entrypoint.slice(0, doc.entrypoint.lastIndexOf("/"));
    }
    return "";
  };
  const baseDir = dirOf(baseDoc);
  const headDir = dirOf(headDoc);
  if (baseDir && headDir !== baseDir) {
    problems.push(`${headFile}: rsiDir changed (${baseDir} -> ${headDir || "(none)"})`);
  }
  if (baseDoc.entrypoint !== undefined && headDoc.entrypoint !== baseDoc.entrypoint) {
    problems.push(
      `${headFile}: entrypoint changed (${String(baseDoc.entrypoint)} -> ${String(headDoc.entrypoint)})`,
    );
  }
  const defaultCapFor = (doc: Readonly<Record<string, unknown>>) =>
    doc.tier === 1 ? 5 : doc.tier === 2 ? 25 : 30;
  const baseDef = defaultCapFor(baseDoc);
  const headDef = defaultCapFor(headDoc);
  const baseMax =
    typeof baseDoc.maxModules === "number" ? Math.min(baseDoc.maxModules, baseDef) : baseDef;
  const headMax = typeof headDoc.maxModules === "number" ? headDoc.maxModules : headDef;
  if (headMax > baseMax) {
    problems.push(`${headFile}: maxModules raised (${baseMax} -> ${headMax})`);
  }

  const baseLayers = isRecord(baseDoc.layers) ? baseDoc.layers : {};
  const headLayers = isRecord(headDoc.layers) ? headDoc.layers : {};
  const checkBool = (path: string, b: unknown, h: unknown) => {
    if (b === true && h !== true) {
      problems.push(`${headFile}: ${path} weakened (true -> ${String(h)})`);
    }
  };

  const bL0 = isRecord(baseLayers.l0_execution) ? baseLayers.l0_execution : {};
  const hL0 = isRecord(headLayers.l0_execution) ? headLayers.l0_execution : {};
  for (const key of ["atomicPromote", "timeoutHandling", "contentHashing"]) {
    checkBool(`layers.l0_execution.${key}`, bL0[key], hL0[key]);
  }
  if (typeof bL0.pinnedBackend === "string" && bL0.pinnedBackend && !hL0.pinnedBackend) {
    problems.push(`${headFile}: layers.l0_execution.pinnedBackend removed (${bL0.pinnedBackend})`);
  }

  const bL1 = isRecord(baseLayers.l1_data) ? baseLayers.l1_data : {};
  const hL1 = isRecord(headLayers.l1_data) ? headLayers.l1_data : {};
  checkBool("layers.l1_data.dataAccumulation", bL1.dataAccumulation, hL1.dataAccumulation);
  if (isRecord(bL1.judge)) {
    if (!isRecord(hL1.judge)) {
      problems.push(`${headFile}: layers.l1_data.judge removed`);
    } else {
      if (bL1.judge.pruneOnSkip === false && hL1.judge.pruneOnSkip === true) {
        problems.push(`${headFile}: layers.l1_data.judge.pruneOnSkip weakened (false -> true)`);
      }
      checkBool("layers.l1_data.judge.crossFamily", bL1.judge.crossFamily, hL1.judge.crossFamily);
      if (
        typeof bL1.judge.maxBacklog === "number" &&
        (typeof hL1.judge.maxBacklog !== "number" || hL1.judge.maxBacklog > bL1.judge.maxBacklog)
      ) {
        problems.push(
          `${headFile}: layers.l1_data.judge.maxBacklog raised (${bL1.judge.maxBacklog} -> ${String(hL1.judge.maxBacklog)})`,
        );
      }
      if (
        typeof bL1.judge.maxAgeDays === "number" &&
        (typeof hL1.judge.maxAgeDays !== "number" || hL1.judge.maxAgeDays > bL1.judge.maxAgeDays)
      ) {
        problems.push(
          `${headFile}: layers.l1_data.judge.maxAgeDays raised (${bL1.judge.maxAgeDays} -> ${String(hL1.judge.maxAgeDays)})`,
        );
      }
    }
  }

  const bL2 = isRecord(baseLayers.l2_eval) ? baseLayers.l2_eval : {};
  const hL2 = isRecord(headLayers.l2_eval) ? headLayers.l2_eval : {};
  if (
    typeof bL2.maxHoldoutCandidates === "number" &&
    typeof hL2.maxHoldoutCandidates === "number" &&
    hL2.maxHoldoutCandidates > bL2.maxHoldoutCandidates
  ) {
    problems.push(
      `${headFile}: layers.l2_eval.maxHoldoutCandidates raised (${bL2.maxHoldoutCandidates} -> ${hL2.maxHoldoutCandidates})`,
    );
  }
  if (
    typeof bL2.minPositives === "number" &&
    (typeof hL2.minPositives !== "number" || hL2.minPositives < bL2.minPositives)
  ) {
    problems.push(
      `${headFile}: layers.l2_eval.minPositives lowered (${bL2.minPositives} -> ${String(hL2.minPositives)})`,
    );
  }
  checkDroppedEntries(
    `${headFile}: layers.l2_eval.fixedAnchorSuites`,
    bL2.fixedAnchorSuites,
    hL2.fixedAnchorSuites,
    problems,
  );
  checkBool("layers.l2_eval.untunedFallback", bL2.untunedFallback, hL2.untunedFallback);
  checkBool(
    "layers.l2_eval.cumulativeAnchorFloor",
    bL2.cumulativeAnchorFloor,
    hL2.cumulativeAnchorFloor,
  );

  const bL5 = isRecord(baseLayers.l5_memory) ? baseLayers.l5_memory : {};
  const hL5 = isRecord(headLayers.l5_memory) ? headLayers.l5_memory : {};
  checkBool("layers.l5_memory.recordsRejects", bL5.recordsRejects, hL5.recordsRejects);

  const bL7 = isRecord(baseLayers.l7_governance) ? baseLayers.l7_governance : {};
  const hL7 = isRecord(headLayers.l7_governance) ? headLayers.l7_governance : {};
  checkDroppedEntries(
    `${headFile}: layers.l7_governance.readOnlyLockedPaths`,
    bL7.readOnlyLockedPaths,
    hL7.readOnlyLockedPaths,
    problems,
  );
  checkDroppedEntries(`${headFile}: tests`, baseDoc.tests, headDoc.tests, problems);

  const bAp = isRecord(baseDoc.antiPlaybook) ? baseDoc.antiPlaybook : {};
  const hAp = isRecord(headDoc.antiPlaybook) ? headDoc.antiPlaybook : {};
  for (const [k, v] of Object.entries(bAp)) {
    checkBool(`antiPlaybook.${k}`, v, hAp[k]);
  }
  return problems;
}

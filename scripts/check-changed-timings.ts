export const GRANULAR_TIMING_THRESHOLD_SECONDS = 30;

const MAX_SLOWEST_RULES = 8;
const MAX_KNIP_PHASES = 8;

const formatSeconds = (seconds: number) => `${seconds.toFixed(1)}s`;

const formatDurationPair = (rawSeconds: number, ipcFactor: number) =>
  ipcFactor === 1
    ? formatSeconds(rawSeconds)
    : `${formatSeconds(rawSeconds)} raw, ${formatSeconds(rawSeconds * ipcFactor)} normalized (IPC ${ipcFactor}x)`;

interface ParsedRuleTiming {
  readonly rule: string;
  readonly ms: number;
  readonly source: string;
}

interface ParsedCheckTimings {
  readonly cleanedOutput: string;
  readonly rules: ReadonlyArray<ParsedRuleTiming>;
  readonly jsPluginTotalMs?: number;
  readonly jsPluginCallbacksMs?: number;
  readonly jsPluginOverheadMs?: number;
}

const ANSI_ESCAPE = /\u001b\[[0-9;]*[a-zA-Z]/g;
const stripAnsi = (value: string) => value.replace(ANSI_ESCAPE, "");

const RULE_ROW = /^(\S+)\s+([0-9]+(?:\.[0-9]+)?)\s+[0-9]+(?:\.[0-9]+)?%\s+[0-9]+\s+(\S+)\s*$/;
const JS_RUNTIME_VALUE =
  /^\s+(Total|Rule callbacks|Shared overhead):\s+([0-9]+(?:\.[0-9]+)?)(ms|s)\s*$/;

function toMilliseconds(raw: string, unit: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return 0;
  return unit === "s" ? value * 1000 : value;
}

export function parseCheckDebugTimings(output: string): ParsedCheckTimings {
  const lines = output.split(/\r?\n/);
  const ruleTimingsIndex = lines.findIndex((line) => stripAnsi(line).trim() === "Rule timings:");
  if (ruleTimingsIndex === -1) {
    return { cleanedOutput: output, rules: [] };
  }

  const keptLines = lines.slice(0, ruleTimingsIndex);
  const tailLines = lines.slice(ruleTimingsIndex);
  const rules: Array<ParsedRuleTiming> = [];
  let jsPluginTotalMs: number | undefined;
  let jsPluginCallbacksMs: number | undefined;
  let jsPluginOverheadMs: number | undefined;
  let inJsRuntime = false;

  for (const line of tailLines) {
    const plain = stripAnsi(line);
    if (plain.trim() === "JS plugin runtime:") {
      inJsRuntime = true;
      continue;
    }
    if (inJsRuntime) {
      const runtimeMatch = JS_RUNTIME_VALUE.exec(plain);
      if (runtimeMatch) {
        const ms = toMilliseconds(runtimeMatch[2]!, runtimeMatch[3]!);
        if (runtimeMatch[1] === "Total") jsPluginTotalMs = ms;
        else if (runtimeMatch[1] === "Rule callbacks") jsPluginCallbacksMs = ms;
        else if (runtimeMatch[1] === "Shared overhead") jsPluginOverheadMs = ms;
      }
      continue;
    }
    const ruleMatch = RULE_ROW.exec(plain.trim());
    if (ruleMatch) {
      const ms = Number(ruleMatch[2]);
      if (Number.isFinite(ms)) {
        rules.push({ rule: ruleMatch[1]!, ms, source: ruleMatch[3]! });
      }
    }
  }

  return {
    cleanedOutput: keptLines.join("\n").trimEnd(),
    rules,
    ...(jsPluginTotalMs === undefined ? {} : { jsPluginTotalMs }),
    ...(jsPluginCallbacksMs === undefined ? {} : { jsPluginCallbacksMs }),
    ...(jsPluginOverheadMs === undefined ? {} : { jsPluginOverheadMs }),
  };
}

export function formatCheckStepOutput(
  output: string,
  elapsedSeconds: number,
  ipcFactor = 1,
): string {
  const parsed = parseCheckDebugTimings(output);
  if (elapsedSeconds * ipcFactor <= GRANULAR_TIMING_THRESHOLD_SECONDS) {
    return parsed.cleanedOutput;
  }

  const bySource = new Map<string, number>();
  for (const entry of parsed.rules) {
    bySource.set(entry.source, (bySource.get(entry.source) ?? 0) + entry.ms);
  }
  const sourceSummary = [...bySource.entries()]
    .toSorted((a, b) => b[1] - a[1])
    .map(([source, ms]) => `${source} ${(ms / 1000).toFixed(1)}s`)
    .join(", ");

  const slowest = parsed.rules.toSorted((a, b) => b.ms - a.ms).slice(0, MAX_SLOWEST_RULES);
  const breakdown = [
    `check sub-step timings (over ${GRANULAR_TIMING_THRESHOLD_SECONDS}s IPC-weighted; ${formatDurationPair(elapsedSeconds, ipcFactor)}):`,
    `  wall time: ${formatSeconds(elapsedSeconds)}`,
    ...(parsed.jsPluginTotalMs !== undefined
      ? [
          `  js-plugin runtime: ${(parsed.jsPluginTotalMs / 1000).toFixed(2)}s` +
            (parsed.jsPluginCallbacksMs !== undefined && parsed.jsPluginOverheadMs !== undefined
              ? ` (callbacks ${(parsed.jsPluginCallbacksMs / 1000).toFixed(2)}s, shared overhead ${(parsed.jsPluginOverheadMs / 1000).toFixed(2)}s)`
              : ""),
        ]
      : []),
    ...(sourceSummary ? [`  rule time by source: ${sourceSummary}`] : []),
    ...(slowest.length > 0
      ? [
          "  slowest rules:",
          ...slowest.map(
            (entry) =>
              `    ${(entry.ms / 1000).toFixed(2).padStart(6)}s  ${entry.rule} (${entry.source})`,
          ),
        ]
      : []),
  ].join("\n");

  return parsed.cleanedOutput ? `${parsed.cleanedOutput}\n${breakdown}` : breakdown;
}

interface ParsedKnipPhase {
  readonly name: string;
  readonly sumMs: number;
  readonly percent: string;
}

interface ParsedKnipPerf {
  readonly cleanedOutput: string;
  readonly phases: ReadonlyArray<ParsedKnipPhase>;
  readonly totalLine?: string;
}

const KNIP_TABLE_HEADER = /^Name\s+size\s+min\s+max\s+median\s+sum\s+%\s*$/;
const KNIP_PHASE_ROW =
  /^(.+?)\s+[0-9]+\s+[0-9.]+(?:µs|ms|s)\s+[0-9.]+(?:µs|ms|s)\s+[0-9.]+(?:µs|ms|s)\s+([0-9.]+)(µs|ms|s)\s+([0-9]+%)\s*$/;
const KNIP_TOTAL_LINE = /^Total running time:\s+.+$/;

function knipDurationToMs(raw: string, unit: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return 0;
  if (unit === "s") return value * 1000;
  if (unit === "µs") return value / 1000;
  return value;
}

export function parseKnipPerformanceOutput(output: string): ParsedKnipPerf {
  const lines = output.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => KNIP_TABLE_HEADER.test(stripAnsi(line).trim()));
  if (headerIndex === -1) {
    const totalIndex = lines.findIndex((line) => KNIP_TOTAL_LINE.test(stripAnsi(line).trim()));
    if (totalIndex === -1) return { cleanedOutput: output, phases: [] };
    const totalLine = stripAnsi(lines[totalIndex]!).trim();
    const kept = [...lines.slice(0, totalIndex), ...lines.slice(totalIndex + 1)];
    return { cleanedOutput: kept.join("\n").trimEnd(), phases: [], totalLine };
  }

  const keptLines = lines.slice(0, headerIndex);
  const phases: Array<ParsedKnipPhase> = [];
  let totalLine: string | undefined;

  for (const line of lines.slice(headerIndex + 1)) {
    const trimmed = stripAnsi(line).trim();
    if (trimmed.length === 0 || /^[- ]+$/.test(trimmed)) continue;
    if (KNIP_TOTAL_LINE.test(trimmed)) {
      totalLine = trimmed;
      continue;
    }
    const match = KNIP_PHASE_ROW.exec(trimmed);
    if (match) {
      phases.push({
        name: match[1]!.trim(),
        sumMs: knipDurationToMs(match[2]!, match[3]!),
        percent: match[4]!,
      });
    }
  }

  return {
    cleanedOutput: keptLines.join("\n").trimEnd(),
    phases,
    ...(totalLine === undefined ? {} : { totalLine }),
  };
}

export function formatKnipStepOutput(input: {
  readonly output: string;
  readonly fingerprintSeconds: number;
  readonly cacheSyncSeconds: number;
  readonly knipSeconds: number;
  readonly ipcFactor?: number;
}): string {
  const ipcFactor = input.ipcFactor ?? 1;
  const parsed = parseKnipPerformanceOutput(input.output);
  const totalSeconds = input.fingerprintSeconds + input.cacheSyncSeconds + input.knipSeconds;
  if (totalSeconds * ipcFactor <= GRANULAR_TIMING_THRESHOLD_SECONDS) {
    return parsed.cleanedOutput;
  }

  const topPhases = parsed.phases.slice(0, MAX_KNIP_PHASES);
  const breakdown = [
    `knip sub-step timings (over ${GRANULAR_TIMING_THRESHOLD_SECONDS}s IPC-weighted; ${formatDurationPair(totalSeconds, ipcFactor)}):`,
    `  fingerprint: ${formatSeconds(input.fingerprintSeconds)}`,
    `  cache-sync: ${formatSeconds(input.cacheSyncSeconds)}`,
    `  knip cli: ${formatSeconds(input.knipSeconds)}${parsed.totalLine ? ` (${parsed.totalLine})` : ""}`,
    ...(topPhases.length > 0
      ? [
          "  knip phases:",
          ...topPhases.map(
            (phase) =>
              `    ${(phase.sumMs / 1000).toFixed(2).padStart(6)}s  ${phase.name} (${phase.percent})`,
          ),
        ]
      : []),
  ].join("\n");

  return parsed.cleanedOutput ? `${parsed.cleanedOutput}\n${breakdown}` : breakdown;
}

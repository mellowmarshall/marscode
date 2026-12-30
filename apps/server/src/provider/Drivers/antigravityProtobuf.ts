import type { UsageTokenTotals } from "@t3tools/contracts/usage";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import {
  isConcreteAntigravityModel,
  normalizeAntigravityModelName,
} from "./antigravityModelCatalog.ts";

type FieldValue = number | bigint | Uint8Array;
type ProtoFields = Map<number, FieldValue[]>;

export function decodeProtoFields(bytes: Uint8Array): ProtoFields {
  let offset = 0;
  const result: ProtoFields = new Map();
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    let value: FieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
      if (wire !== 2) continue;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    const entries = result.get(number) ?? [];
    entries.push(value);
    result.set(number, entries);
  }
  return result;
}

const textDecoder = new TextDecoder("utf-8", { fatal: true });

const protoNumberAt = (value: ProtoFields, key: number) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};

const protoBytesAt = (value: ProtoFields, key: number) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};

export const protoNested = (value: ProtoFields, key: number) => {
  const bytes = protoBytesAt(value, key);
  return bytes === undefined ? new Map<number, FieldValue[]>() : decodeProtoFields(bytes);
};

const protoTextAt = (value: ProtoFields, key: number) => {
  const bytes = protoBytesAt(value, key);
  return bytes === undefined ? "" : textDecoder.decode(bytes).trim();
};

export const protoTimestamp = (value: ProtoFields) => {
  const seconds = protoNumberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(protoNumberAt(value, 2) / 1_000_000) : null;
};

export interface AntigravityMetadata {
  model: string;
  modelId: number;
  timestampMs: number | null;
  usages: ProtoFields[];
}

const ANTIGRAVITY_KEY_FIELDS = [11, 12, 7] as const;

function extractUsages(data: ProtoFields, step: boolean) {
  const usage = protoBytesAt(data, step ? 9 : 4);
  // Copy usage bytes so subarrays do not retain the full row blob.
  const primaryUsage = usage === undefined ? undefined : decodeProtoFields(usage.slice());
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = protoBytesAt(decodeProtoFields(retry), 2);
    if (retryUsage !== undefined) usages.push(decodeProtoFields(retryUsage.slice()));
  }
  return { primaryUsage, usages };
}

function maxUsageTotals(x: UsageTokenTotals, y: UsageTokenTotals): UsageTokenTotals {
  return {
    uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
    cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
    cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
    outputTokens: Math.max(x.outputTokens, y.outputTokens),
    reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
  };
}

export interface AntigravityStepUsageEntry {
  readonly totals: UsageTokenTotals;
  readonly keys: readonly string[];
}

function parseUsageEntry(usage: ProtoFields): AntigravityStepUsageEntry | undefined {
  const outputTokens = Math.max(
    protoNumberAt(usage, 3),
    protoNumberAt(usage, 9) + protoNumberAt(usage, 10),
  );
  const totals: UsageTokenTotals = {
    uncachedInputTokens: protoNumberAt(usage, 2),
    cachedInputTokens: protoNumberAt(usage, 5),
    cacheCreationTokens: protoNumberAt(usage, 4),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, protoNumberAt(usage, 9)),
  };
  if (
    totals.uncachedInputTokens +
      totals.cachedInputTokens +
      totals.cacheCreationTokens +
      outputTokens ===
    0
  ) {
    return undefined;
  }
  const keys = ANTIGRAVITY_KEY_FIELDS.flatMap((key) => {
    const id = protoTextAt(usage, key);
    return id ? [`antigravity:${key}:${id}`] : [];
  });
  return { totals, keys };
}

/** Decodes non-zero model usage entries (primary field 9 + field 28 retries) from a `steps.metadata` blob. */
export function decodeAntigravityStepMetadataUsage(
  bytes: Uint8Array,
): readonly AntigravityStepUsageEntry[] {
  const { usages } = extractUsages(decodeProtoFields(bytes), true);
  const entries: AntigravityStepUsageEntry[] = [];
  for (const usage of usages) {
    const parsed = parseUsageEntry(usage);
    if (parsed !== undefined) entries.push(parsed);
  }
  return entries;
}

/** Sums usage entries, counting entries that share a request key once with per-counter max. */
export function sumAntigravityUsageEntries(
  entries: readonly AntigravityStepUsageEntry[],
): UsageTokenTotals | undefined {
  const requests = new Set<AntigravityStepUsageEntry>();
  const requestByKey = new Map<string, AntigravityStepUsageEntry>();
  for (const entry of entries) {
    let request = entry;
    for (const key of entry.keys) {
      const known = requestByKey.get(key);
      if (known === undefined || !requests.delete(known)) continue;
      request = {
        totals: maxUsageTotals(known.totals, request.totals),
        keys: [...known.keys, ...request.keys],
      };
    }
    requests.add(request);
    for (const key of request.keys) requestByKey.set(key, request);
  }
  let sum: UsageTokenTotals | undefined;
  for (const { totals } of requests) {
    sum =
      sum === undefined
        ? totals
        : {
            uncachedInputTokens: sum.uncachedInputTokens + totals.uncachedInputTokens,
            cachedInputTokens: sum.cachedInputTokens + totals.cachedInputTokens,
            cacheCreationTokens: sum.cacheCreationTokens + totals.cacheCreationTokens,
            outputTokens: sum.outputTokens + totals.outputTokens,
            reasoningTokens: sum.reasoningTokens + totals.reasoningTokens,
          };
  }
  return sum;
}

export function decodeAntigravityMetadata(bytes: Uint8Array, step: boolean): AntigravityMetadata {
  const root = decodeProtoFields(bytes);
  if (!step && protoBytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : protoNested(root, 1);
  const model = step ? protoNested(data, 24) : data;
  const { primaryUsage, usages } = extractUsages(data, step);
  const names = [protoTextAt(model, step ? 12 : 19), protoTextAt(model, step ? 8 : 21)].map(
    normalizeAntigravityModelName,
  );
  return {
    model:
      names.find(isConcreteAntigravityModel) ??
      names.find((name) => name && !/^model[_-]/.test(name)) ??
      "",
    modelId:
      protoNumberAt(model, step ? 1 : 3) ||
      (primaryUsage === undefined ? 0 : protoNumberAt(primaryUsage, 1)),
    timestampMs: step
      ? (protoTimestamp(protoNested(data, 8)) ?? protoTimestamp(protoNested(data, 1)))
      : protoTimestamp(protoNested(protoNested(data, 9), 4)),
    usages,
  };
}

export interface AntigravityUsageCandidate {
  record: UsageRecord;
  modelId: number;
  modelQuality: number;
  keys: readonly string[];
  timestampQuality: number;
}

export function buildAntigravityCandidates(
  sessionId: string,
  generations: ReadonlyArray<{ idx: number; entry: AntigravityMetadata }>,
  steps: ReadonlyArray<{ idx: number; entry: AntigravityMetadata }>,
  trajectoryTimestamp: number | null,
  fallbackTimestamp: number,
): AntigravityUsageCandidate[] {
  const records: AntigravityUsageCandidate[] = [];
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));
  for (const [source, entries] of [
    ["step", steps],
    ["generation", generations],
  ] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = protoNumberAt(usage, 1) || entry.modelId;
        const generation = source === "step" ? generationModels.get(idx) : undefined;
        // A retry can use a different model than its enclosing generation or step.
        const matches = (meta: AntigravityMetadata) => modelId === 0 || meta.modelId === modelId;
        const model =
          matches(entry) && entry.model
            ? entry.model
            : generation && matches(generation)
              ? generation.model
              : "";
        const parsed = parseUsageEntry(usage);
        if (parsed === undefined) continue;
        const { totals, keys } = parsed;
        const record: UsageRecord = {
          provider: "antigravity",
          sessionId,
          timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
          model,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
        };
        records.push({
          record,
          modelId,
          modelQuality: isConcreteAntigravityModel(model) ? 4 : model ? 1 : 0,
          keys,
          timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
        });
      }
    }
  }
  return records;
}

// Collapse duplicate step+generation records inside a single DB before caching.
// Only pre-merges a connected key component if it has a concrete (q4) model or one shared modelId.
export function dedupeSingleDbCandidates(
  candidates: readonly AntigravityUsageCandidate[],
): AntigravityUsageCandidate[] {
  if (candidates.length <= 1) return [...candidates];
  const parent = candidates.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root]! !== root) root = parent[root]!;
    while (index !== root) {
      const next = parent[index]!;
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const identities = new Map<string, number>();
  for (const [index, candidate] of candidates.entries()) {
    for (const key of candidate.keys) {
      const existing = identities.get(key);
      if (existing !== undefined) {
        const a = find(index);
        const b = find(existing);
        if (a !== b) parent[a] = b;
      }
      identities.set(key, index);
    }
  }
  const components = new Map<number, number[]>();
  for (let index = 0; index < candidates.length; index++) {
    const root = find(index);
    const members = components.get(root);
    if (members !== undefined) members.push(index);
    else components.set(root, [index]);
  }
  const out: Array<{ owner: number; candidate: AntigravityUsageCandidate }> = [];
  for (const members of components.values()) {
    if (members.length === 1) {
      const owner = members[0]!;
      out.push({ owner, candidate: candidates[owner]! });
      continue;
    }
    const firstModelId = candidates[members[0]!]!.modelId;
    let maxQuality = 0;
    let sameModelId = true;
    for (const memberIndex of members) {
      const c = candidates[memberIndex]!;
      if (c.modelQuality > maxQuality) maxQuality = c.modelQuality;
      if (c.modelId !== firstModelId) sameModelId = false;
    }
    let uniqueTopModel = true;
    if (maxQuality > 0) {
      let topModel: string | undefined;
      for (const memberIndex of members) {
        const c = candidates[memberIndex]!;
        if (c.modelQuality !== maxQuality) continue;
        if (topModel === undefined) topModel = c.record.model;
        else if (topModel !== c.record.model) {
          uniqueTopModel = false;
          break;
        }
      }
    }
    if ((maxQuality < 4 && !sameModelId) || !uniqueTopModel) {
      for (const memberIndex of members) {
        out.push({ owner: memberIndex, candidate: candidates[memberIndex]! });
      }
      continue;
    }
    // All highest-quality members share one model, so merge order cannot alter model choice.
    let merged = candidates[members[0]!]!;
    const keySet = new Set<string>(merged.keys);
    for (let i = 1; i < members.length; i++) {
      const next = candidates[members[i]!]!;
      const bestModel = next.modelQuality > merged.modelQuality ? next : merged;
      const bestTime =
        next.timestampQuality > merged.timestampQuality ||
        (next.timestampQuality === merged.timestampQuality &&
          next.record.timestampMs < merged.record.timestampMs)
          ? next
          : merged;
      merged = {
        record: {
          ...merged.record,
          model: bestModel.record.model,
          timestampMs: bestTime.record.timestampMs,
          totals: maxUsageTotals(merged.record.totals, next.record.totals),
        },
        modelId: bestModel.modelId,
        modelQuality: bestModel.modelQuality,
        keys: merged.keys,
        timestampQuality: bestTime.timestampQuality,
      };
      for (const key of next.keys) keySet.add(key);
    }
    out.push({
      owner: members[0]!,
      candidate: { ...merged, keys: [...keySet] },
    });
  }
  out.sort((a, b) => a.owner - b.owner);
  return out.map((item) => item.candidate);
}

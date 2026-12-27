// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Host-owned DevTools config (~/.local/lib/marscode/host-config.json) read/write and usage-aware review model resolution.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { marscodeConfigPath } from "@t3tools/guard-protocol/config-home";
import { normalizeProviderId } from "@t3tools/playbook/modelClassify";
import {
  antigravityPoolHealthForModel,
  isAntigravityInstanceId,
} from "@t3tools/shared/antigravityPool";

import {
  normalizeHostConfig,
  prepareMergedHostConfig,
  type DevtoolsHostConfig,
  type ReviewModelSpec,
} from "./DevtoolsConfigSchema.ts";
import { buildUsageRemainingSummary, resolveSpecRemainingPct } from "./DevtoolsReviewUsage.ts";

export interface ResolvedModelCandidate extends ReviewModelSpec {
  readonly isDefault: boolean;
  readonly order: number;
  readonly available: boolean;
  readonly remainingPct: number | null;
  readonly healthy: boolean;
}

export interface ResolvedRolePlan {
  readonly role: "playbook_challenge" | "ship_queue_review";
  readonly minRemainingPct: number;
  readonly selected: ResolvedModelCandidate;
  readonly fallbackUsed: boolean;
  readonly reason: string;
  readonly candidates: ReadonlyArray<ResolvedModelCandidate>;
  readonly usageRemaining: Readonly<Record<string, number | null>>;
}

export function defaultHostConfigPath(): string {
  return marscodeConfigPath("host-config.json", { homeDir: NodeOS.homedir() });
}

const HOST_CONFIG_SETTLE_MS = 1_000;

const hostConfigReadCache = new Map<
  string,
  {
    readonly dev: number;
    readonly ino: number;
    readonly ctimeMs: number;
    readonly mtimeMs: number;
    readonly size: number;
    readonly raw: Record<string, unknown>;
  }
>();

function readRawHostConfigObject(configPath: string): Record<string, unknown> {
  try {
    const stat = NodeFS.statSync(configPath);
    const settled = Math.abs(Date.now() - stat.mtimeMs) >= HOST_CONFIG_SETTLE_MS;
    const cached = hostConfigReadCache.get(configPath);
    if (
      cached &&
      settled &&
      cached.dev === stat.dev &&
      cached.ino === stat.ino &&
      cached.ctimeMs === stat.ctimeMs &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.size === stat.size
    ) {
      return cached.raw;
    }
    const fd = NodeFS.openSync(configPath, "r");
    let raw: string;
    let openedStat: NodeFS.Stats;
    try {
      openedStat = NodeFS.fstatSync(fd);
      raw = NodeFS.readFileSync(fd, "utf8");
    } finally {
      NodeFS.closeSync(fd);
    }
    const parsed = JSON.parse(raw);
    const obj =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    hostConfigReadCache.set(configPath, {
      dev: openedStat.dev,
      ino: openedStat.ino,
      ctimeMs: openedStat.ctimeMs,
      mtimeMs: openedStat.mtimeMs,
      size: openedStat.size,
      raw: obj,
    });
    return obj;
  } catch {
    hostConfigReadCache.delete(configPath);
    return {};
  }
}

/** Watches the host-config directory so external/SSH writes update live runtime timeouts. */
export function watchHostConfigFile(
  onChanged: (config: DevtoolsHostConfig) => void,
  configPath: string = defaultHostConfigPath(),
): () => void {
  const dir = NodePath.dirname(configPath);
  const fileName = NodePath.basename(configPath);
  let lastSig = "";
  const readSig = () => {
    try {
      const st = NodeFS.statSync(configPath, { throwIfNoEntry: false });
      return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : "missing";
    } catch {
      return "unreadable";
    }
  };
  lastSig = readSig();
  let watcher: NodeFS.FSWatcher | null = null;
  try {
    if (NodeFS.existsSync(dir)) {
      watcher = NodeFS.watch(dir, { persistent: false }, (_event, changed) => {
        if (changed && String(changed) !== fileName) return;
        const nextSig = readSig();
        if (nextSig === lastSig) return;
        lastSig = nextSig;
        hostConfigReadCache.delete(configPath);
        try {
          onChanged(readDevtoolsHostConfig(configPath));
        } catch {
          // isolate watcher callback errors
        }
      });
      watcher.on("error", () => {
        try {
          watcher?.close();
        } catch {
          // ignore
        }
        watcher = null;
      });
    }
  } catch {
    // ignore unwatched config dir
  }
  return () => {
    try {
      watcher?.close();
    } catch {
      // ignore
    }
    watcher = null;
  };
}

export function readDevtoolsHostConfig(
  configPath: string = defaultHostConfigPath(),
): DevtoolsHostConfig {
  return normalizeHostConfig(readRawHostConfigObject(configPath));
}

export function writeDevtoolsHostConfig(
  patch: Record<string, unknown>,
  configPath: string = defaultHostConfigPath(),
  options?: { readonly mtimeMs?: number | undefined },
):
  | { readonly ok: true; readonly config: DevtoolsHostConfig }
  | { readonly ok: false; readonly error: string } {
  const existing = readRawHostConfigObject(configPath);
  const prepared = prepareMergedHostConfig(existing, patch);
  if (!prepared.ok) {
    return prepared;
  }

  try {
    const dir = NodePath.dirname(configPath);
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o755 });
    const tmpPath = NodePath.join(dir, `.host-config.json.tmp.${process.pid}.${Date.now()}`);
    NodeFS.writeFileSync(tmpPath, `${JSON.stringify(prepared.toPersist, null, 2)}\n`, {
      mode: 0o600,
    });
    if (options?.mtimeMs !== undefined && Number.isFinite(options.mtimeMs) && options.mtimeMs > 0) {
      const sec = Math.floor(options.mtimeMs / 1000);
      try {
        NodeFS.utimesSync(tmpPath, sec, sec);
      } catch {
        // Non-fatal if filesystem rejects utimes.
      }
    }
    NodeFS.renameSync(tmpPath, configPath);
    hostConfigReadCache.delete(configPath);
    return { ok: true, config: prepared.config };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to write host-config.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function resolveReviewRolePlan(
  role: "playbook_challenge" | "ship_queue_review",
  config: DevtoolsHostConfig,
  options: {
    readonly providers?: ReadonlyArray<ServerProvider> | undefined;
    readonly limitSources?: ReadonlyArray<UsageLimitSourceSnapshot> | undefined;
    readonly availability?: Readonly<Record<string, boolean>> | undefined;
    readonly antigravityPoolingEnabled?: boolean | undefined;
    readonly nowMs?: number | undefined;
  } = {},
): ResolvedRolePlan {
  const roleCfg = config[role];
  const threshold = roleCfg.min_remaining_pct;
  const nowMs = options.nowMs ?? Date.now();
  const providers = options.providers ?? [];
  const antigravityPooling = options.antigravityPoolingEnabled === true;
  const usageOptions = {
    providers: options.providers,
    limitSources: options.limitSources,
    nowMs,
  };

  const availFromProviders: Record<string, boolean> = {};
  for (const prov of providers) {
    availFromProviders[normalizeProviderId(prov.instanceId)] =
      prov.enabled &&
      prov.installed &&
      prov.status !== "disabled" &&
      prov.status !== "error" &&
      prov.auth.status !== "unauthenticated" &&
      isProviderAvailable(prov);
  }
  const anyAntigravityAvailable = providers.some(
    (prov) =>
      prov.driver === "antigravity" && availFromProviders[normalizeProviderId(prov.instanceId)],
  );
  const hasExplicitAvail =
    options.availability !== undefined ||
    (options.providers !== undefined && options.providers.length > 0);
  const isAvailable = (providerId: string): boolean => {
    if (options.availability && providerId in options.availability) {
      return Boolean(options.availability[providerId]);
    }
    if (
      antigravityPooling &&
      providers.length > 0 &&
      isAntigravityInstanceId(providers, providerId)
    ) {
      return anyAntigravityAvailable;
    }
    if (hasExplicitAvail && providerId in availFromProviders) {
      return Boolean(availFromProviders[providerId]);
    }
    return true;
  };

  const allSpecs: ReadonlyArray<ReviewModelSpec> = [roleCfg.default, ...roleCfg.fallbacks];
  const specRemaining = new Map<ReviewModelSpec, number | null>();
  for (const spec of allSpecs) {
    if (
      antigravityPooling &&
      providers.length > 0 &&
      isAntigravityInstanceId(providers, spec.provider)
    ) {
      const poolHealth = antigravityPoolHealthForModel({
        providers,
        now: nowMs,
        model: spec.model,
        usageLimitSources: options.limitSources,
      });
      specRemaining.set(spec, poolHealth.allExhausted ? 0 : poolHealth.bestRemainingPct);
      continue;
    }
    specRemaining.set(spec, resolveSpecRemainingPct(spec, usageOptions));
  }
  const usageMap = buildUsageRemainingSummary(allSpecs, specRemaining, usageOptions);
  if (antigravityPooling && providers.length > 0) {
    const poolHealth = antigravityPoolHealthForModel({
      providers,
      now: nowMs,
      usageLimitSources: options.limitSources,
    });
    if (poolHealth.allExhausted) {
      usageMap.antigravity = 0;
    } else if (poolHealth.bestRemainingPct !== null) {
      usageMap.antigravity = poolHealth.bestRemainingPct;
    }
  }

  const enrich = (
    spec: ReviewModelSpec,
    isDefault: boolean,
    order: number,
  ): ResolvedModelCandidate => {
    const available = isAvailable(spec.provider);
    const remainingPct = specRemaining.get(spec) ?? null;
    const healthy = available && (remainingPct === null || remainingPct >= threshold);
    return {
      ...spec,
      isDefault,
      order,
      available,
      remainingPct,
      healthy,
    };
  };

  const defaultCand = enrich(roleCfg.default, true, 0);
  const fallbackCands = roleCfg.fallbacks.map((fb, idx) => enrich(fb, false, idx + 1));

  const rankTier = (item: ResolvedModelCandidate): readonly [number, number, number] => {
    if (!item.available) return [3, 0, item.order];
    if (item.remainingPct !== null && item.remainingPct >= threshold) {
      return [0, -item.remainingPct, item.order];
    }
    if (item.remainingPct === null) return [1, 0, item.order];
    if (item.remainingPct > 0) return [2, -item.remainingPct, item.order];
    return [3, 0, item.order];
  };

  const rankedFallbacks = [...fallbackCands].toSorted((a, b) => {
    const [ta, ra, oa] = rankTier(a);
    const [tb, rb, ob] = rankTier(b);
    if (ta !== tb) return ta - tb;
    if (ra !== rb) return ra - rb;
    return oa - ob;
  });

  let candidates: ReadonlyArray<ResolvedModelCandidate>;
  let reason: string;
  if (defaultCand.healthy) {
    candidates = [defaultCand, ...rankedFallbacks];
    reason = "default_healthy";
  } else {
    const healthyFallbacks = rankedFallbacks.filter((fb) => fb.healthy);
    if (healthyFallbacks.length > 0) {
      candidates = [...rankedFallbacks, defaultCand];
      reason = !defaultCand.available
        ? "default_unavailable"
        : `default_below_threshold(${defaultCand.remainingPct}%<${threshold}%)`;
    } else {
      // Neither default nor any fallback clears threshold: rank default alongside fallbacks by remaining %.
      const rankedAll = [defaultCand, ...fallbackCands].toSorted((a, b) => {
        const [ta, ra, oa] = rankTier(a);
        const [tb, rb, ob] = rankTier(b);
        if (ta !== tb) return ta - tb;
        if (ra !== rb) return ra - rb;
        return oa - ob;
      });
      candidates = rankedAll;
      reason = rankedAll[0]?.isDefault
        ? "no_healthier_fallback"
        : !defaultCand.available
          ? "default_unavailable"
          : `default_below_threshold(${defaultCand.remainingPct}%<${threshold}%)`;
    }
  }

  const selected = candidates[0]!;
  return {
    role,
    minRemainingPct: threshold,
    selected,
    fallbackUsed: !selected.isDefault,
    reason,
    candidates,
    usageRemaining: usageMap,
  };
}

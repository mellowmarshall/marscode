/** Dedicated `Guard Audit` tab inside Fleet Console (stats badges + unified broker/override/refusal log). */
import { useDeferredValue, useEffect, useRef, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource as m, msg, T, useGT, Var } from "gt-react";
import { RefreshCwIcon, SearchIcon, ShieldIcon, XIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { useClientSettings } from "../hooks/useSettings";
import { formatDayAwareTimestamp } from "../timestampFormat";
import "./devtoolsSurface.css";
import { DevtoolsStateBanner } from "./DevtoolsStateBanner";
import { useDevtoolsSelector, type ConsoleActionFeedback } from "./devtoolsStore";
import {
  loadGuardAuditShared,
  readGuardAuditCache,
  subscribeGuardAuditCache,
} from "./guardAuditCache";
import { GuardAuditEventRow } from "./GuardAuditEventRow";
import { GuardAuditStatStrip } from "./GuardAuditStatStrip";
import {
  EMPTY_AUDIT_STATS,
  matchesAuditFilter,
  matchesAuditQuery,
  type AuditFilterKind,
  type GuardAuditEntry,
  type GuardAuditStats,
} from "./guardAuditTypes";

const AUDIT_PAGE_SIZE = 60;

const FILTER_LABELS: ReadonlyArray<{ readonly id: AuditFilterKind; readonly label: string }> = [
  { id: "all", label: msg("All") },
  { id: "approvals", label: msg("Approvals") },
  { id: "overrides", label: msg("Overrides") },
  { id: "refusals", label: msg("Refusals") },
  { id: "denials", label: msg("Denials") },
  { id: "revocations", label: msg("Revocations") },
];

export function FleetGuardAuditTab({
  environmentId,
  refreshNonce = 0,
  onFeedback,
  onStatsLoaded,
}: {
  readonly environmentId: EnvironmentId;
  readonly refreshNonce?: number;
  readonly onFeedback?: (fb: ConsoleActionFeedback) => void;
  readonly onStatsLoaded?: (stats: GuardAuditStats) => void;
}) {
  const gt = useGT();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const liveActiveGrantCount = useDevtoolsSelector((s) =>
    s.activeGrantsByEnv.has(environmentId)
      ? (s.activeGrantsByEnv.get(environmentId)?.length ?? 0)
      : null,
  );

  const cachedForEnv = readGuardAuditCache(environmentId);
  const [stateForEnv, setStateForEnv] = useState<{
    readonly envId: EnvironmentId;
    readonly entries: ReadonlyArray<GuardAuditEntry>;
    readonly stats: GuardAuditStats;
  } | null>(() =>
    cachedForEnv
      ? { envId: environmentId, entries: cachedForEnv.entries, stats: cachedForEnv.stats }
      : null,
  );
  const [loadedKey, setLoadedKey] = useState<string | null>(() =>
    cachedForEnv ? `${environmentId}:0:${refreshNonce}` : null,
  );
  const [errorForEnv, setErrorForEnv] = useState<{
    readonly envId: EnvironmentId;
    readonly message: string;
  } | null>(null);
  const error = errorForEnv && errorForEnv.envId === environmentId ? errorForEnv.message : null;
  const [filter, setFilter] = useState<AuditFilterKind>("all");
  const [query, setQuery] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  const pageKey = `${environmentId}:${filter}:${query}:${reloadTick}`;
  const [pageState, setPageState] = useState<{ readonly key: string; readonly limit: number }>(
    () => ({ key: pageKey, limit: AUDIT_PAGE_SIZE }),
  );
  const visibleLimit = pageState.key === pageKey ? pageState.limit : AUDIT_PAGE_SIZE;
  const lastReloadTickRef = useRef(0);
  const lastRefreshNonceRef = useRef(refreshNonce);
  const pendingManualFeedbackRef = useRef(false);
  const onStatsLoadedRef = useRef(onStatsLoaded);
  const onFeedbackRef = useRef(onFeedback);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest stats and feedback callback refs without retriggering audit fetch
  useEffect(() => {
    onStatsLoadedRef.current = onStatsLoaded;
    onFeedbackRef.current = onFeedback;
  }, [onStatsLoaded, onFeedback]);

  const requestKey = `${environmentId}:${reloadTick}:${refreshNonce}`;
  const entries =
    stateForEnv && stateForEnv.envId === environmentId
      ? stateForEnv.entries
      : (cachedForEnv?.entries ?? []);
  const stats =
    stateForEnv && stateForEnv.envId === environmentId
      ? stateForEnv.stats
      : (cachedForEnv?.stats ?? null);
  const loading = loadedKey !== requestKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- shares cached guard audit state with FleetConsoleBody and refreshes on demand
  useEffect(() => {
    let active = true;
    const unsubscribe = subscribeGuardAuditCache(environmentId, (snap) => {
      if (!active) return;
      setStateForEnv({ envId: environmentId, entries: snap.entries, stats: snap.stats });
      setErrorForEnv(null);
      onStatsLoadedRef.current?.(snap.stats);
    });
    const isManualTabRefresh = reloadTick !== lastReloadTickRef.current;
    const isGlobalRefresh = refreshNonce !== lastRefreshNonceRef.current;
    lastReloadTickRef.current = reloadTick;
    lastRefreshNonceRef.current = refreshNonce;
    const nonceKey = reloadTick === 0 ? String(refreshNonce) : `${refreshNonce}:${reloadTick}`;
    void loadGuardAuditShared(environmentId, {
      nonce: nonceKey,
      force: isManualTabRefresh || isGlobalRefresh,
    }).then((res) => {
      if (!active) return;
      const emitManualFeedback = pendingManualFeedbackRef.current;
      pendingManualFeedbackRef.current = false;
      if (res.ok && res.snapshot) {
        setStateForEnv({
          envId: environmentId,
          entries: res.snapshot.entries,
          stats: res.snapshot.stats,
        });
        setErrorForEnv(null);
        onStatsLoadedRef.current?.(res.snapshot.stats);
        if (emitManualFeedback) {
          onFeedbackRef.current?.({ tone: "ok", text: gt`Guard audit refreshed` });
        }
      } else if (!res.ok) {
        const message = res.error ?? m(msg("Failed to load guard audit log"));
        setErrorForEnv({ envId: environmentId, message });
        if (emitManualFeedback) {
          onFeedbackRef.current?.({ tone: "error", text: message });
        }
      }
      setLoadedKey(requestKey);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [environmentId, reloadTick, refreshNonce, requestKey, gt]);

  const effectiveStats = stats ?? EMPTY_AUDIT_STATS;
  const activeGrantsCount = liveActiveGrantCount ?? effectiveStats.activeGrants;
  const deferredFilter = useDeferredValue(filter);
  const deferredQuery = useDeferredValue(query);
  const needle = deferredQuery.trim().toLowerCase();
  const filteredEntries = entries.filter(
    (entry) => matchesAuditFilter(entry, deferredFilter) && matchesAuditQuery(entry, needle),
  );
  const visibleEntries = filteredEntries.slice(0, visibleLimit);
  const remainingEntries = Math.max(0, filteredEntries.length - visibleEntries.length);

  const rowOccurrences = new Map<string, number>();

  const handleRefresh = () => {
    pendingManualFeedbackRef.current = true;
    setReloadTick((n) => n + 1);
  };

  return (
    <div
      data-devtools-surface=""
      className="mx-auto flex w-full max-w-6xl flex-col gap-4 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <ShieldIcon className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold tracking-tight text-foreground">
              <T>Guard Audit</T>
            </h2>
            {effectiveStats.last24h > 0 ? (
              <Badge size="sm" variant="outline">
                <span className="font-mono">{gt`${{ count: effectiveStats.last24h }} in 24h`}</span>
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            <T>
              Unified stream of broker approvals, host-guard overrides, refusals, denials, and
              revocations.
            </T>
          </p>
        </div>

        <Button
          size="xs"
          variant="ghost"
          disabled={loading}
          aria-label={gt`Refresh guard audit`}
          onClick={handleRefresh}
        >
          <RefreshCwIcon className="size-3.5" />
          <T>Refresh</T>
        </Button>
      </div>

      <GuardAuditStatStrip
        stats={effectiveStats}
        activeGrantsCount={activeGrantsCount}
        filter={filter}
        activeGuardNeedle={needle}
        onToggleFilter={(target) => setFilter((cur) => (cur === target ? "all" : target))}
        onToggleGuard={(guard) =>
          setQuery((cur) => (cur.trim().toLowerCase() === guard.toLowerCase() ? "" : guard))
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div
          className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-border bg-muted/60 p-0.5 dark:bg-code"
          role="group"
          aria-label={gt`Filter audit events by type`}
        >
          {FILTER_LABELS.map((item) => {
            const active = filter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-pressed={active}
                className={
                  active
                    ? "cursor-pointer rounded-md bg-card px-2.5 py-1 text-xs font-medium text-foreground shadow-xs inset-shadow-2xs inset-shadow-foreground/8 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    : "cursor-pointer rounded-md px-2.5 py-1 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                }
                onClick={() => setFilter(item.id)}
              >
                {m(item.label)}
              </button>
            );
          })}
        </div>

        <div className="flex min-w-[220px] flex-1 items-center gap-1.5 sm:max-w-xs">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            size="sm"
            className="w-full"
            value={query}
            aria-label={gt`Search guard audit events`}
            placeholder={gt`Search guard, reason, command, thread…`}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Clear search`}
              onClick={() => setQuery("")}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
          <span className="shrink-0 rounded-full bg-muted/70 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground tabular-nums dark:bg-code">
            {filteredEntries.length}/{entries.length}
          </span>
        </div>
      </div>

      {error ? (
        <DevtoolsStateBanner
          compact
          status={entries.length > 0 ? "degraded" : "error"}
          title={error}
          onRetry={() => setReloadTick((n) => n + 1)}
        />
      ) : null}

      {error && entries.length === 0 ? null : loading && entries.length === 0 ? (
        <DevtoolsStateBanner
          compact
          status="connecting"
          title={<T>Loading guard audit events…</T>}
        />
      ) : filteredEntries.length === 0 ? (
        <div className="flex flex-col items-center gap-2.5 rounded-xl border border-dashed border-border bg-card/75 px-4 py-9 text-center text-xs text-muted-foreground">
          <span className="flex size-9 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground/80">
            <ShieldIcon className="size-4" />
          </span>
          {entries.length === 0 ? (
            <T>No guard audit events recorded on this environment.</T>
          ) : (
            <T>
              No events match the current filter (<Var>{entries.length}</Var> total).
            </T>
          )}
        </div>
      ) : (
        <div
          className="divide-y divide-border/75 overflow-hidden rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8"
          data-audit-list=""
        >
          {visibleEntries.map((entry) => {
            const ts = entry.ts ?? entry.at ?? "";
            const identity = `${ts}|${entry.eventType ?? ""}|${entry.source ?? ""}|${entry.guard ?? ""}|${entry.thread_id ?? ""}`;
            const occurrence = rowOccurrences.get(identity) ?? 0;
            rowOccurrences.set(identity, occurrence + 1);
            return (
              <GuardAuditEventRow
                key={`${identity}|${occurrence}`}
                entry={entry}
                timestampLabel={ts ? formatDayAwareTimestamp(ts, timestampFormat) || ts : ""}
              />
            );
          })}
          {remainingEntries > 0 ? (
            <div className="flex justify-center bg-muted/15 py-2">
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  setPageState((cur) => ({
                    key: pageKey,
                    limit: (cur.key === pageKey ? cur.limit : AUDIT_PAGE_SIZE) + AUDIT_PAGE_SIZE,
                  }))
                }
              >
                {gt`Show ${{ count: Math.min(AUDIT_PAGE_SIZE, remainingEntries) }} more (${{ remaining: remainingEntries }} remaining)`}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

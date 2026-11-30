/** Dedicated `Guard Audit` tab inside Fleet Console (stats badges + unified broker/override/refusal log). */
import { useEffect, useRef, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg, T, useGT, Var } from "gt-react";
import { RefreshCwIcon, SearchIcon, ShieldIcon, XIcon } from "lucide-react";

import { m } from "~/i18n/messages";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { useClientSettings } from "../hooks/useSettings";
import { formatDayAwareTimestamp } from "../timestampFormat";
import { DevtoolsStateBanner } from "./DevtoolsStateBanner";
import { useDevtoolsSelector, type ConsoleActionFeedback } from "./devtoolsStore";
import {
  loadGuardAuditShared,
  readGuardAuditCache,
  subscribeGuardAuditCache,
} from "./guardAuditCache";
import {
  auditEventBadgeVariant,
  auditEventDisplayLabel,
  auditSourceDisplayLabel,
  EMPTY_AUDIT_STATS,
  matchesAuditFilter,
  matchesAuditQuery,
  type AuditFilterKind,
  type GuardAuditEntry,
  type GuardAuditStats,
} from "./guardAuditTypes";

const FILTER_LABELS: ReadonlyArray<{ readonly id: AuditFilterKind; readonly label: string }> = [
  { id: "all", label: msg("All") },
  { id: "approvals", label: msg("Approvals") },
  { id: "overrides", label: msg("Overrides") },
  { id: "refusals", label: msg("Refusals") },
  { id: "denials", label: msg("Denials") },
  { id: "revocations", label: msg("Revocations") },
];

export function useGuardAuditSummary(
  environmentId: EnvironmentId | null,
  refreshNonce: number,
): readonly [GuardAuditStats | null, (stats: GuardAuditStats) => void] {
  const [state, setState] = useState<{
    readonly envId: EnvironmentId;
    readonly stats: GuardAuditStats;
  } | null>(() => {
    if (!environmentId) return null;
    const cached = readGuardAuditCache(environmentId);
    return cached ? { envId: environmentId, stats: cached.stats } : null;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads and shares lightweight guard audit summary for Fleet Console tab badge and Guard Audit tab
  useEffect(() => {
    if (!environmentId) return;
    let active = true;
    const unsubscribe = subscribeGuardAuditCache(environmentId, (snap) => {
      if (active) setState({ envId: environmentId, stats: snap.stats });
    });
    void loadGuardAuditShared(environmentId, {
      nonce: refreshNonce,
    }).then((res) => {
      if (active && res.ok && res.snapshot) {
        setState({ envId: environmentId, stats: res.snapshot.stats });
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [environmentId, refreshNonce]);
  const cachedStats = environmentId ? (readGuardAuditCache(environmentId)?.stats ?? null) : null;
  const stats = (state && state.envId === environmentId ? state.stats : null) ?? cachedStats;
  const setStats = (next: GuardAuditStats) => {
    if (environmentId) setState({ envId: environmentId, stats: next });
  };
  return [stats, setStats] as const;
}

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
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<AuditFilterKind>("all");
  const [query, setQuery] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  const lastReloadTickRef = useRef(0);
  const onStatsLoadedRef = useRef(onStatsLoaded);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest stats callback ref without retriggering audit fetch
  useEffect(() => {
    onStatsLoadedRef.current = onStatsLoaded;
  }, [onStatsLoaded]);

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
      setError(null);
      onStatsLoadedRef.current?.(snap.stats);
    });
    const isManualTabRefresh = reloadTick !== lastReloadTickRef.current;
    lastReloadTickRef.current = reloadTick;
    const bump = reloadTick + refreshNonce;
    void loadGuardAuditShared(environmentId, {
      nonce: bump,
      force: isManualTabRefresh,
    }).then((res) => {
      if (!active) return;
      if (res.ok && res.snapshot) {
        setStateForEnv({
          envId: environmentId,
          entries: res.snapshot.entries,
          stats: res.snapshot.stats,
        });
        setError(null);
        onStatsLoadedRef.current?.(res.snapshot.stats);
      } else if (!res.ok) {
        setError(res.error ?? m(msg("Failed to load guard audit log")));
      }
      setLoadedKey(requestKey);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [environmentId, reloadTick, refreshNonce, requestKey]);

  const effectiveStats = stats ?? EMPTY_AUDIT_STATS;
  const activeGrantsCount = liveActiveGrantCount ?? effectiveStats.activeGrants;
  const needle = query.trim().toLowerCase();
  const filteredEntries = entries.filter(
    (entry) => matchesAuditFilter(entry, filter) && matchesAuditQuery(entry, needle),
  );

  const statBadges: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly count: number;
    readonly variant: "success" | "warning" | "error" | "info" | "secondary";
    readonly targetFilter?: AuditFilterKind;
  }> = [
    {
      id: "approvals",
      label: gt("Approvals"),
      count: effectiveStats.approvals,
      variant: "success",
      targetFilter: "approvals",
    },
    {
      id: "overrides",
      label: gt("Overrides"),
      count: effectiveStats.overrides,
      variant: "warning",
      targetFilter: "overrides",
    },
    {
      id: "refusals",
      label: gt("Refusals"),
      count: effectiveStats.refusals,
      variant: "error",
      targetFilter: "refusals",
    },
    {
      id: "denials",
      label: gt("Denials"),
      count: effectiveStats.denials,
      variant: "error",
      targetFilter: "denials",
    },
    {
      id: "revocations",
      label: gt("Revocations"),
      count: effectiveStats.revocations,
      variant: "secondary",
      targetFilter: "revocations",
    },
    {
      id: "active-grants",
      label: gt("Active Grants"),
      count: activeGrantsCount,
      variant: "info",
    },
  ];

  const handleRefresh = () => {
    setReloadTick((n) => n + 1);
    onFeedback?.({ tone: "ok", text: gt("Guard audit refreshed") });
  };

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <ShieldIcon className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold text-foreground">
              <T>Guard Audit</T>
            </h2>
            {effectiveStats.last24h > 0 ? (
              <Badge size="sm" variant="outline">
                <span className="font-mono">
                  {gt("{count} in 24h", { count: effectiveStats.last24h })}
                </span>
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
          variant="outline"
          disabled={loading}
          aria-label={gt("Refresh guard audit")}
          onClick={handleRefresh}
        >
          <RefreshCwIcon className="size-3.5" />
          <T>Refresh</T>
        </Button>
      </div>

      <div
        className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-card/50 p-3"
        aria-label={gt("Guard audit statistics")}
      >
        {statBadges.map((item) => {
          const isSelected = item.targetFilter !== undefined && filter === item.targetFilter;
          const badgeNode = (
            <Badge variant={item.variant} size="lg">
              <span>{item.label}</span>
              <span className="ml-1 font-mono font-semibold">{item.count}</span>
            </Badge>
          );
          if (!item.targetFilter) {
            return (
              <span key={item.id} data-audit-stat={item.id}>
                {badgeNode}
              </span>
            );
          }
          const nextFilter = item.targetFilter;
          return (
            <button
              key={item.id}
              type="button"
              data-audit-stat={item.id}
              aria-pressed={isSelected}
              className={
                isSelected
                  ? "rounded-sm outline-none ring-1 ring-inset ring-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  : "rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              }
              onClick={() => setFilter((cur) => (cur === nextFilter ? "all" : nextFilter))}
            >
              {badgeNode}
            </button>
          );
        })}

        {effectiveStats.byGuard.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 border-l border-border/60 pl-2">
            <span className="text-2xs font-medium text-muted-foreground">
              <T>Top guards:</T>
            </span>
            {effectiveStats.byGuard.slice(0, 4).map((g) => {
              const active = needle === g.guard.toLowerCase();
              return (
                <button
                  key={g.guard}
                  type="button"
                  data-audit-top-guard={g.guard}
                  aria-pressed={active}
                  className="rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() =>
                    setQuery((cur) =>
                      cur.trim().toLowerCase() === g.guard.toLowerCase() ? "" : g.guard,
                    )
                  }
                >
                  <Badge variant={active ? "default" : "outline"} size="sm">
                    <span className="font-mono">{g.guard}</span>
                    <span className="ml-0.5 font-mono opacity-80">{g.count}</span>
                  </Badge>
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div
          className="flex flex-wrap items-center gap-1"
          role="group"
          aria-label={gt("Filter audit events by type")}
        >
          {FILTER_LABELS.map((item) => {
            const active = filter === item.id;
            return (
              <Button
                key={item.id}
                size="xs"
                variant={active ? "default" : "outline"}
                aria-pressed={active}
                onClick={() => setFilter(item.id)}
              >
                {m(item.label)}
              </Button>
            );
          })}
        </div>

        <div className="flex min-w-[220px] flex-1 items-center gap-1.5 sm:max-w-xs">
          <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <Input
            size="sm"
            className="w-full"
            value={query}
            aria-label={gt("Search guard audit events")}
            placeholder={gt("Search guard, reason, command, thread…")}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query ? (
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt("Clear search")}
              onClick={() => setQuery("")}
            >
              <XIcon className="size-3.5" />
            </Button>
          ) : null}
          <span className="shrink-0 font-mono text-2xs text-muted-foreground">
            {filteredEntries.length}/{entries.length}
          </span>
        </div>
      </div>

      {error && entries.length === 0 ? (
        <DevtoolsStateBanner
          compact
          status="error"
          title={error}
          onRetry={() => setReloadTick((n) => n + 1)}
        />
      ) : loading && entries.length === 0 ? (
        <DevtoolsStateBanner
          compact
          status="connecting"
          title={<T>Loading guard audit events…</T>}
        />
      ) : filteredEntries.length === 0 ? (
        <div className="rounded-lg border border-border/60 bg-muted/15 px-4 py-8 text-center text-xs text-muted-foreground">
          {entries.length === 0 ? (
            <T>No guard audit events recorded on this environment.</T>
          ) : (
            <T>
              No events match the current filter (<Var>{entries.length}</Var> total).
            </T>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-1.5" data-audit-list="">
          {filteredEntries.map((entry, idx) => {
            const ts = entry.ts ?? entry.at ?? "";
            const headline = entry.unparsed
              ? gt("Unparsed audit entry")
              : entry.summary || entry.reason || entry.refusal || "";
            const commandText =
              Array.isArray(entry.command) && entry.command.length > 0
                ? entry.command.join(" ")
                : "";
            const sourceLabel = auditSourceDisplayLabel(entry.source);
            const rowKey = `${ts}|${entry.eventType ?? ""}|${entry.source ?? ""}|${entry.guard ?? ""}|${entry.thread_id ?? ""}|${idx}`;
            return (
              <div
                key={rowKey}
                data-audit-row=""
                className="flex flex-col gap-1 rounded-md border border-border/60 bg-card/50 px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <Badge size="sm" variant={auditEventBadgeVariant(entry)}>
                      <span className="font-mono">{auditEventDisplayLabel(entry)}</span>
                    </Badge>
                    <span className="rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-2xs text-foreground">
                      {entry.guard ?? "guard"}
                    </span>
                    {sourceLabel ? (
                      <span className="font-mono text-2xs text-muted-foreground">
                        {sourceLabel}
                      </span>
                    ) : null}
                    {entry.thread_id ? (
                      <span className="rounded-sm bg-muted/60 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
                        thread:{entry.thread_id.slice(0, 12)}
                      </span>
                    ) : null}
                    {headline ? (
                      <span className="text-foreground/90 wrap-anywhere">{headline}</span>
                    ) : null}
                  </div>
                  {ts ? (
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                      {formatDayAwareTimestamp(ts, timestampFormat) || ts}
                    </span>
                  ) : null}
                </div>
                {commandText && commandText !== headline ? (
                  <div className="truncate font-mono text-2xs text-muted-foreground">
                    $ {commandText}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

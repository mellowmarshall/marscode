/** Local approval and secret-prompt frequency & outcome diagnostics in Settings -> Security (#57). */
import { useEffect, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";

import { Button } from "../components/ui/button";
import { fetchDevtoolsJson } from "./devtoolsClient";
import { readSecurityModalRollupCache, writeSecurityModalRollupCache } from "./guardAuditCache";

type SecurityModalKind = "guard" | "secret" | "provider_approval";

interface SecurityModalKindSummary {
  readonly modalKind: SecurityModalKind;
  readonly total: number;
  readonly approved: number;
  readonly denied: number;
  readonly submitted: number;
  readonly timeout: number;
  readonly cancelled: number;
  readonly pending: number;
  readonly avgResponseMs: number | null;
}

interface SecurityModalTriggerStat {
  readonly modalKind: SecurityModalKind;
  readonly sourceKey: string;
  readonly bundleKind: string;
  readonly total: number;
  readonly approved: number;
  readonly denied: number;
  readonly submitted: number;
  readonly timeout: number;
  readonly cancelled: number;
  readonly pending: number;
  readonly latestSummary: string;
  readonly lastRequestedAt: string;
}

interface SecurityModalRepeatStreak {
  readonly modalKind: SecurityModalKind;
  readonly sourceKey: string;
  readonly threadId: string;
  readonly sessionId: string;
  readonly count: number;
  readonly lastRequestedAt: string;
}

interface SecurityModalDailyCount {
  readonly day: string;
  readonly guard: number;
  readonly secret: number;
  readonly providerApproval: number;
  readonly total: number;
}

export interface SecurityModalRollupPayload {
  readonly windowHours: number;
  readonly generatedAt: string;
  readonly total: number;
  readonly truncated?: boolean;
  readonly byKind: ReadonlyArray<SecurityModalKindSummary>;
  readonly topTriggers: ReadonlyArray<SecurityModalTriggerStat>;
  readonly repeatStreaks: ReadonlyArray<SecurityModalRepeatStreak>;
  readonly dailyCounts: ReadonlyArray<SecurityModalDailyCount>;
}

const WINDOW_CHOICES: ReadonlyArray<number> = [24, 168, 720, 0];

function formatAvgResponse(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "-";
  if (ms < 1_000) return `${ms}ms`;
  const secs = Math.round(ms / 1_000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  return `${mins}m ${secs % 60}s`;
}

export function SecurityModalStatsSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId | null;
}) {
  const gt = useGT();
  const [windowHours, setWindowHours] = useState<number>(168);
  const requestKey = environmentId ? `${environmentId}:${windowHours}` : null;
  const cachedRollup = requestKey ? readSecurityModalRollupCache(requestKey) : null;
  const [loaded, setLoaded] = useState<{
    readonly key: string;
    readonly data: SecurityModalRollupPayload | null;
    readonly failed: boolean;
  } | null>(() =>
    requestKey && cachedRollup ? { key: requestKey, data: cachedRollup, failed: false } : null,
  );

  const isCurrent = Boolean(requestKey && loaded?.key === requestKey);
  const rollup = isCurrent ? (loaded?.data ?? null) : cachedRollup;
  const loadFailed = isCurrent && loaded?.failed === true;
  const loading = Boolean(requestKey && !isCurrent && cachedRollup === null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches modal frequency rollup when environment or time window changes, hydrating from SWR cache first
  useEffect(() => {
    if (!environmentId || !requestKey) return;
    let cancelled = false;
    void fetchDevtoolsJson<SecurityModalRollupPayload>(
      environmentId,
      `/guards/modal-stats?windowHours=${windowHours}`,
    )
      .then((res) => {
        if (!cancelled) {
          if (res.ok && res.data) {
            writeSecurityModalRollupCache(requestKey, res.data);
            setLoaded({ key: requestKey, data: res.data, failed: false });
          } else {
            setLoaded({ key: requestKey, data: null, failed: true });
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoaded({ key: requestKey, data: null, failed: true });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [environmentId, requestKey, windowHours]);

  const kindLabel = (kind: SecurityModalKind): string => {
    if (kind === "guard") return gt("Host guards");
    if (kind === "secret") return gt("Secret prompts");
    return gt("Provider approvals");
  };

  const windowLabel = (hours: number): string => {
    if (hours === 24) return gt("24h");
    if (hours === 168) return gt("7d");
    if (hours === 720) return gt("30d");
    return gt("All");
  };

  const maxDaily =
    rollup && rollup.dailyCounts.length > 0
      ? Math.max(1, ...rollup.dailyCounts.map((d) => d.total))
      : 1;

  return (
    <div className="space-y-4 p-3 sm:p-4" data-testid="security-modal-stats">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          <T>
            Local SQLite counts of approval and secret prompts, top triggers, and repeat streaks.
            Secret values are never stored.
          </T>
        </p>
        <div className="flex items-center gap-1" role="group" aria-label={gt("Time window")}>
          {WINDOW_CHOICES.map((hours) => (
            <Button
              key={hours}
              size="xs"
              variant={windowHours === hours ? "default" : "outline"}
              disabled={!environmentId || loading}
              onClick={() => setWindowHours(hours)}
            >
              {windowLabel(hours)}
            </Button>
          ))}
        </div>
      </div>

      {loading ? (
        <p className="rounded-lg border border-border/60 bg-muted/20 px-4 py-5 text-sm text-muted-foreground">
          <T>Loading prompt statistics...</T>
        </p>
      ) : loadFailed ? (
        <p
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-4 text-sm text-destructive"
        >
          <T>Could not load prompt statistics.</T>
        </p>
      ) : !rollup || rollup.total === 0 ? (
        <p className="rounded-lg border border-border/60 bg-muted/20 px-4 py-5 text-sm text-muted-foreground">
          <T>No approval or secret modals recorded in this time window.</T>
        </p>
      ) : (
        <div className="space-y-4">
          {rollup.truncated ? (
            <p className="text-2xs text-muted-foreground">
              <T>Showing aggregates from the most recent 5,000 events in this window.</T>
            </p>
          ) : null}
          <div className="grid gap-2 sm:grid-cols-3">
            {rollup.byKind.map((item) => {
              const accepted = item.modalKind === "secret" ? item.submitted : item.approved;
              const resolved = accepted + item.denied + item.timeout + item.cancelled;
              const acceptPct = resolved > 0 ? Math.round((accepted / resolved) * 100) : null;
              return (
                <div
                  key={item.modalKind}
                  className="rounded-lg border border-border bg-card px-3 py-2.5"
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {kindLabel(item.modalKind)}
                    </span>
                    <span className="font-mono text-base font-semibold text-foreground">
                      {item.total}
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-x-2.5 gap-y-0.5 font-mono text-2xs text-muted-foreground">
                    <span>
                      {item.modalKind === "secret" ? (
                        <T>
                          submitted <Var>{item.submitted}</Var>
                        </T>
                      ) : (
                        <T>
                          approved <Var>{item.approved}</Var>
                        </T>
                      )}
                      {acceptPct !== null ? ` (${acceptPct}%)` : ""}
                    </span>
                    <span>
                      <T>
                        denied <Var>{item.denied}</Var>
                      </T>
                    </span>
                    <span>
                      <T>
                        timeout <Var>{item.timeout}</Var>
                      </T>
                    </span>
                    <span>
                      <T>
                        avg <Var>{formatAvgResponse(item.avgResponseMs)}</Var>
                      </T>
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {rollup.dailyCounts.length > 0 ? (
            <div className="rounded-lg border border-border/70 bg-card/50 p-3">
              <div className="mb-2 text-xs font-medium text-muted-foreground">
                <T>Daily prompt volume</T>
              </div>
              <div className="flex h-16 items-end gap-1.5">
                {rollup.dailyCounts.map((day) => {
                  const pct = Math.max(8, Math.round((day.total / maxDaily) * 100));
                  return (
                    <div
                      key={day.day}
                      className="flex min-w-0 flex-1 flex-col items-center gap-1"
                      aria-label={`${day.day}: ${day.total}`}
                    >
                      <div className="flex h-11 w-full items-end">
                        <div
                          className="w-full rounded-t-xs bg-primary/70"
                          style={{ height: `${pct}%` }}
                        />
                      </div>
                      <span className="truncate font-mono text-3xs text-muted-foreground">
                        {day.day.slice(5)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {rollup.topTriggers.length > 0 ? (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                <T>Top prompt triggers</T>
              </div>
              <div className="divide-y divide-border/60 rounded-lg border border-border bg-card">
                {rollup.topTriggers.map((trig) => {
                  const accepted = trig.modalKind === "secret" ? trig.submitted : trig.approved;
                  return (
                    <div
                      key={`${trig.modalKind}:${trig.sourceKey}:${trig.bundleKind}`}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-medium text-foreground">
                            {trig.sourceKey}
                          </span>
                          <span className="rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-3xs text-muted-foreground">
                            {kindLabel(trig.modalKind)}
                          </span>
                          {trig.bundleKind ? (
                            <span className="font-mono text-3xs text-muted-foreground">
                              {trig.bundleKind}
                            </span>
                          ) : null}
                        </div>
                        {trig.latestSummary ? (
                          <div className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">
                            {trig.latestSummary}
                          </div>
                        ) : null}
                      </div>
                      <div className="flex items-center gap-2 font-mono text-2xs text-muted-foreground">
                        <span className="font-semibold text-foreground">{trig.total}×</span>
                        <span>✓{accepted}</span>
                        <span>✕{trig.denied}</span>
                        <span>⏱{trig.timeout}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {rollup.repeatStreaks.length > 0 ? (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                <T>Repeated prompts by thread</T>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {rollup.repeatStreaks.map((streak) => (
                  <span
                    key={`${streak.modalKind}:${streak.sourceKey}:${streak.threadId}:${streak.sessionId}`}
                    className="inline-flex items-center gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2 py-1 font-mono text-2xs text-foreground"
                  >
                    <span>{streak.sourceKey}</span>
                    <span className="font-semibold text-warning">{streak.count}×</span>
                    <span className="text-muted-foreground">
                      {(streak.threadId || streak.sessionId).slice(0, 12)}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

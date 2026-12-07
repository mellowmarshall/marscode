/** Dedicated `Exceptions` tab inside Fleet Console for per-repo playbook, guard, and dependency waivers. */
import { useEffect, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg, T, useGT } from "gt-react";
import { RefreshCwIcon, SlidersHorizontalIcon } from "lucide-react";

import { m } from "~/i18n/messages";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/skeleton";
import "./devtoolsSurface.css";
import { fetchDevtoolsJson } from "./devtoolsClient";
import { DevtoolsStateBanner } from "./DevtoolsStateBanner";
import type { ConsoleActionFeedback } from "./devtoolsStore";
import { readGuardExceptionsCache, writeGuardExceptionsCache } from "./guardAuditCache";
import type { GuardExceptionsPayload } from "./guardAuditTypes";
import { PolicyExceptionsSection } from "./PolicyExceptionsSection";

export function FleetExceptionsTab({
  environmentId,
  refreshNonce = 0,
  onFeedback,
}: {
  readonly environmentId: EnvironmentId;
  readonly refreshNonce?: number;
  readonly onFeedback?: (fb: ConsoleActionFeedback) => void;
}) {
  const gt = useGT();
  const cached = readGuardExceptionsCache(environmentId);
  const [stateForEnv, setStateForEnv] = useState<{
    readonly envId: EnvironmentId;
    readonly payload: GuardExceptionsPayload;
  } | null>(() => (cached ? { envId: environmentId, payload: cached } : null));
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const requestKey = `${environmentId}:${refreshNonce}:${reloadTick}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(() => (cached ? requestKey : null));
  const loading = loadedKey !== requestKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads host policy exceptions on mount or manual refresh
  useEffect(() => {
    let active = true;
    void fetchDevtoolsJson<GuardExceptionsPayload>(environmentId, "/guards/exceptions", {
      query:
        refreshNonce > 0 || reloadTick > 0 ? { _r: `${refreshNonce}-${reloadTick}` } : undefined,
    })
      .then((res) => {
        if (!active) return;
        if (res.ok && res.data) {
          writeGuardExceptionsCache(environmentId, res.data);
          setStateForEnv({ envId: environmentId, payload: res.data });
          setError(null);
        } else {
          setError(res.data?.error ?? res.error ?? m(msg("Could not load policy exceptions.")));
        }
      })
      .catch(() => {
        if (active) setError(m(msg("Could not load policy exceptions.")));
      })
      .finally(() => {
        if (active) setLoadedKey(requestKey);
      });
    return () => {
      active = false;
    };
  }, [environmentId, refreshNonce, reloadTick, requestKey]);

  const exceptions =
    stateForEnv && stateForEnv.envId === environmentId ? stateForEnv.payload : cached;
  const playbookRepoCount = exceptions?.playbookRepos?.length ?? 0;

  const handleExceptionsChange = (next: GuardExceptionsPayload) => {
    writeGuardExceptionsCache(environmentId, next);
    setStateForEnv({ envId: environmentId, payload: next });
    setError(null);
    onFeedback?.({ tone: "ok", text: gt("Policy exceptions updated") });
  };

  return (
    <div data-devtools-surface="" className="mx-auto max-w-6xl space-y-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <SlidersHorizontalIcon className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold tracking-tight text-foreground">
              <T>Policy Exceptions</T>
            </h2>
            {playbookRepoCount > 0 ? (
              <Badge size="sm" variant="secondary">
                {gt("{count} playbook repos", { count: playbookRepoCount })}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            <T>
              Toggle playbook sections, overall playbook enforcement, host guards, and dependency
              checks per repository (ON = enforced, OFF = waived).
            </T>
          </p>
        </div>

        <Button
          size="xs"
          variant="ghost"
          disabled={loading}
          onClick={() => setReloadTick((t) => t + 1)}
        >
          <RefreshCwIcon />
          <T>Refresh</T>
        </Button>
      </div>

      {error ? (
        <DevtoolsStateBanner
          status="error"
          title={gt("Unable to load policy exceptions")}
          detail={error}
          onRetry={() => setReloadTick((t) => t + 1)}
          retrying={loading}
        />
      ) : null}

      {loading && !exceptions ? (
        <div className="space-y-2 rounded-xl border border-border bg-card p-4 shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
          <Skeleton className="h-9 w-72" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : (
        <div className="rounded-xl border border-border bg-card shadow-xs inset-shadow-2xs inset-shadow-foreground/8">
          <PolicyExceptionsSection
            environmentId={environmentId}
            exceptions={exceptions}
            onExceptionsChange={handleExceptionsChange}
            defaultFilter="playbook"
            showFilterBar
          />
        </div>
      )}
    </div>
  );
}

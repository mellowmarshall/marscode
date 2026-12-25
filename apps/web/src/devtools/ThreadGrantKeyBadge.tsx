import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mSource as m, msg, useGT, plural, part } from "gt-react";
import { KeyRoundIcon, XIcon } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { InlineButton } from "../components/ui/button";
import { toastManager } from "../components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { useIsPluginDisabled } from "../plugins/usePlugin";
import { fetchDevtoolsJson } from "./devtoolsClient";
import type { UnifiedActiveGrant } from "@t3tools/guard-protocol/protocol";
import { removeActiveGrant, useDevtoolsSelector } from "./devtoolsStore";
import { invalidateGuardAuditCache } from "./guardAuditCache";

const EMPTY_GRANTS: ReadonlyArray<UnifiedActiveGrant> = [];

export function isGrantActiveAt(grant: UnifiedActiveGrant, nowMs: number): boolean {
  if (!grant.expiresAt) return true;
  const expMs = Date.parse(grant.expiresAt);
  if (!Number.isFinite(expMs)) return true;
  return expMs > nowMs;
}

export function formatGrantRemaining(grant: UnifiedActiveGrant, nowMs: number): string {
  if (grant.expiresAt) {
    const expMs = Date.parse(grant.expiresAt);
    if (Number.isFinite(expMs)) {
      const remainingMs = Math.max(0, expMs - nowMs);
      if (remainingMs === 0) return m(msg("Expiring"));
      const totalMinutes = Math.ceil(remainingMs / 60_000);
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;
      if (hours > 0) return m(msg`${{ hours }}h ${{ minutes }}m left`);
      return m(msg`${{ minutes }}m left`);
    }
  }
  if (grant.kind === "guard_bundle") {
    return m(msg("Until PR merge or protected diff changes"));
  }
  return m(msg("Active"));
}

export function formatGrantBriefSummary(grant: UnifiedActiveGrant): string {
  const raw = grant.summary.trim();
  if (raw.length > 0) {
    return raw.length > 72 ? `${raw.slice(0, 71)}…` : raw;
  }
  if (grant.kind === "secret_access") {
    return grant.delivery === "file" ? m(msg("Password / secret file")) : m(msg("Secret access"));
  }
  if (grant.kind === "task_grant") {
    return `${grant.repo}: ${grant.capabilities.join(", ")}`;
  }
  return `${grant.guard}: ${grant.gateIds.join(", ")}`;
}

export const ThreadGrantKeyBadge = memo(function ThreadGrantKeyBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}) {
  const gt = useGT();
  const hostGuardsDisabled = useIsPluginDisabled("hostGuards", props.environmentId);
  const envGrants = useDevtoolsSelector(
    (s) => s.activeGrantsByEnv.get(props.environmentId) ?? EMPTY_GRANTS,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const threadGrants = envGrants.filter(
    (g) =>
      g.threadId === props.threadId &&
      (!hostGuardsDisabled || g.kind === "secret_access") &&
      isGrantActiveAt(g, nowMs),
  );

  const nextExpiryMs = threadGrants.reduce<number | null>((min, g) => {
    if (!g.expiresAt) return min;
    const expMs = Date.parse(g.expiresAt);
    if (!Number.isFinite(expMs)) return min;
    return min === null ? expMs : Math.min(min, expMs);
  }, null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes remaining-time tooltips every 30s and fires promptly on expiry
  useEffect(() => {
    if (nextExpiryMs === null) return;
    const currentMs = Date.now();
    const delay =
      currentMs - nowMs >= 1_000 ? 0 : Math.min(30_000, Math.max(0, nextExpiryMs - currentMs) + 50);
    const timer = setTimeout(() => setNowMs(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [nextExpiryMs, nowMs]);

  if (threadGrants.length === 0) return null;

  const handleRevoke = (grantId: string) => {
    if (revokingId !== null) return;
    setRevokingId(grantId);
    void fetchDevtoolsJson<{ readonly ok?: boolean; readonly error?: string }>(
      props.environmentId,
      `/guards/grants/${encodeURIComponent(grantId)}/revoke`,
      { method: "POST" },
    )
      .then((res) => {
        if (res.ok) {
          removeActiveGrant(props.environmentId, grantId);
          invalidateGuardAuditCache(props.environmentId, { refetch: true });
        } else {
          toastManager.add({
            type: "error",
            title: res.data?.error ?? res.error ?? gt`Could not revoke grant`,
          });
        }
      })
      .finally(() => {
        setRevokingId(null);
      });
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            tabIndex={0}
            data-testid="thread-grant-key-badge"
            aria-label={gt`${plural({ count: threadGrants.length }, { one: "1 active approval grant", other: part`${{ count: threadGrants.length }} active approval grants` })}`}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className="inline-flex shrink-0 items-center gap-0.5 rounded-sm px-0.5 text-warning outline-none hover:text-warning/80 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      >
        <KeyRoundIcon aria-hidden className="size-3.5 shrink-0" />
        {threadGrants.length > 1 ? (
          <span className="font-mono text-3xs leading-none tabular-nums">
            {threadGrants.length}
          </span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup
        side="top"
        sideOffset={4}
        variant="glass"
        interactive
        className="pointer-events-auto w-76 max-w-[calc(100vw-2rem)] text-left whitespace-normal"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-col gap-2 py-0.5">
          {threadGrants.map((grant) => (
            <div key={grant.grantId} className="flex items-start justify-between gap-2 text-xs">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-foreground wrap-anywhere">
                  {formatGrantBriefSummary(grant)}
                </div>
                <div className="font-mono text-2xs text-muted-foreground">
                  {formatGrantRemaining(grant, nowMs)}
                </div>
              </div>
              <InlineButton
                tone="muted"
                disabled={revokingId === grant.grantId}
                aria-label={gt`Revoke grant`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleRevoke(grant.grantId);
                }}
              >
                <XIcon aria-hidden className="size-3" />
                {gt`Revoke`}
              </InlineButton>
            </div>
          ))}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
});

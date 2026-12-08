import { lazy, startTransition, Suspense, useEffect, useRef, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, T, useGT } from "gt-react";
import { KeyRoundIcon, RefreshCwIcon, ShieldIcon, Trash2Icon } from "lucide-react";

import { m } from "~/i18n/messages";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../components/settings/settingsLayout";
import { useSearchableSetting } from "../components/settings/settingsSearch";
import { Button } from "../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../components/ui/select";
import { Skeleton } from "../components/ui/skeleton";
import { toastManager } from "../components/ui/toast";
import { useIsPluginDisabled } from "../plugins/usePlugin";
import { usePrimaryEnvironmentId } from "../state/environments";
import { fetchDevtoolsJson } from "./devtoolsClient";
import type { UnifiedActiveGrant } from "@t3tools/guard-protocol/protocol";
import "./devtoolsSurface.css";
import { DeployAutoSettingsSection, type DeployAutoPayload } from "./DeployAutoSettingsSection";
import { DevtoolsErrorBoundary } from "./DevtoolsErrorBoundary";
import {
  DEFAULT_GUARD_NOTIFICATION_MODE,
  useGuardNotificationMode,
  type GuardNotificationMode,
} from "./devtoolsPreferences";
import {
  openFleetConsole,
  removeActiveGrant,
  setActiveGrantsForEnv,
  useDevtoolsSelector,
} from "./devtoolsStore";
import { readGuardExceptionsCache, writeGuardExceptionsCache } from "./guardAuditCache";
import type { GuardExceptionsPayload } from "./guardAuditTypes";
import {
  formatGrantBriefSummary,
  formatGrantRemaining,
  isGrantActiveAt,
} from "./ThreadGrantKeyBadge";

const LazyPolicyExceptionsSection = lazy(() =>
  import("./PolicyExceptionsSection").then((m) => ({ default: m.PolicyExceptionsSection })),
);
const LazySecurityModalStatsSection = lazy(() =>
  import("./SecurityModalStatsSection").then((m) => ({ default: m.SecurityModalStatsSection })),
);

function SecuritySectionSkeleton() {
  return (
    <div className="space-y-2 p-4">
      <Skeleton className="h-4 w-48" />
      <Skeleton className="h-16 w-full" />
    </div>
  );
}

const EMPTY_GRANTS: ReadonlyArray<UnifiedActiveGrant> = [];

const GUARD_ALERT_LABELS: Record<GuardNotificationMode, string> = {
  follow: msg("Follow T3 notifications (default)"),
  always: msg("Always alert (sound + desktop)"),
  silent: msg("Desktop only (silent)"),
  off: msg("Off (modal only)"),
};

async function fetchSecurityData(envId: EnvironmentId, includeExceptions: boolean) {
  const [grantsRes, excRes, deployAutoRes] = await Promise.all([
    fetchDevtoolsJson<{ readonly grants?: ReadonlyArray<UnifiedActiveGrant> }>(
      envId,
      "/guards/grants",
    ),
    includeExceptions
      ? fetchDevtoolsJson<GuardExceptionsPayload>(envId, "/guards/exceptions")
      : Promise.resolve(null),
    includeExceptions
      ? fetchDevtoolsJson<DeployAutoPayload>(envId, "/guards/deploy-auto")
      : Promise.resolve(null),
  ]);
  return { grantsRes, excRes, deployAutoRes };
}

function SecuritySettingsPanelInner() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const environmentId = usePrimaryEnvironmentId();
  const hostGuardsDisabled = useIsPluginDisabled("hostGuards", environmentId);
  const [guardAlerts, setGuardAlerts] = useGuardNotificationMode();
  const rawActiveGrants = useDevtoolsSelector((s) =>
    environmentId ? (s.activeGrantsByEnv.get(environmentId) ?? EMPTY_GRANTS) : EMPTY_GRANTS,
  );
  const [exceptions, setExceptions] = useState<GuardExceptionsPayload | null>(() =>
    environmentId ? readGuardExceptionsCache(environmentId) : null,
  );
  const [deployAuto, setDeployAuto] = useState<DeployAutoPayload | null>(null);
  const [deployAutoError, setDeployAutoError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const activeGrants = rawActiveGrants.filter((g) => isGrantActiveAt(g, nowMs));
  const exceptionsSeqRef = useRef(0);
  const deployAutoSeqRef = useRef(0);

  const handleExceptionsChange = (next: GuardExceptionsPayload) => {
    exceptionsSeqRef.current += 1;
    if (environmentId) writeGuardExceptionsCache(environmentId, next);
    setExceptions(next);
  };

  const handleDeployAutoChange = (next: DeployAutoPayload) => {
    deployAutoSeqRef.current += 1;
    setDeployAutoError(false);
    setDeployAuto(next);
  };

  const refreshAll = (envId: EnvironmentId) => {
    const excSeq = ++exceptionsSeqRef.current;
    const autoSeq = ++deployAutoSeqRef.current;
    setLoading(true);
    void fetchSecurityData(envId, !hostGuardsDisabled)
      .then(({ grantsRes, excRes, deployAutoRes }) => {
        if (grantsRes?.ok && Array.isArray(grantsRes.data?.grants)) {
          setActiveGrantsForEnv(envId, grantsRes.data.grants);
        }
        if (excRes && excRes.ok && excRes.data && exceptionsSeqRef.current === excSeq) {
          writeGuardExceptionsCache(envId, excRes.data);
          setExceptions(excRes.data);
        }
        if (!hostGuardsDisabled && deployAutoSeqRef.current === autoSeq) {
          if (deployAutoRes?.ok && deployAutoRes.data && Array.isArray(deployAutoRes.data.rules)) {
            setDeployAuto(deployAutoRes.data);
            setDeployAutoError(false);
          } else {
            setDeployAutoError(true);
          }
        }
      })
      .finally(() => {
        setLoading(false);
      });
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads active grants (always core) and policy exceptions/auto-deploy (when Host guards is enabled)
  useEffect(() => {
    if (!environmentId) return;
    const excSeq = ++exceptionsSeqRef.current;
    const autoSeq = ++deployAutoSeqRef.current;
    let cancelled = false;
    void fetchSecurityData(environmentId, !hostGuardsDisabled).then(
      ({ grantsRes, excRes, deployAutoRes }) => {
        if (cancelled) return;
        if (grantsRes?.ok && Array.isArray(grantsRes.data?.grants)) {
          setActiveGrantsForEnv(environmentId, grantsRes.data.grants);
        }
        if (excRes && excRes.ok && excRes.data && exceptionsSeqRef.current === excSeq) {
          writeGuardExceptionsCache(environmentId, excRes.data);
          setExceptions(excRes.data);
        }
        if (!hostGuardsDisabled && deployAutoSeqRef.current === autoSeq) {
          if (deployAutoRes?.ok && deployAutoRes.data && Array.isArray(deployAutoRes.data.rules)) {
            setDeployAuto(deployAutoRes.data);
            setDeployAutoError(false);
          } else {
            setDeployAutoError(true);
          }
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [environmentId, hostGuardsDisabled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes remaining-time labels every 30s
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const handleRevoke = (grantId: string) => {
    if (!environmentId || revokingId !== null) return;
    setRevokingId(grantId);
    void fetchDevtoolsJson<{ readonly ok?: boolean; readonly error?: string }>(
      environmentId,
      `/guards/grants/${encodeURIComponent(grantId)}/revoke`,
      { method: "POST" },
    )
      .then((res) => {
        if (res.ok) {
          removeActiveGrant(environmentId, grantId);
          toastManager.add({ type: "success", title: gt("Grant revoked") });
          refreshAll(environmentId);
        } else {
          toastManager.add({
            type: "error",
            title: res.data?.error ?? res.error ?? gt("Could not revoke grant"),
          });
        }
      })
      .finally(() => {
        setRevokingId(null);
      });
  };

  return (
    <div data-devtools-surface="" className="contents">
      <SettingsPageContainer>
        <SettingsSection
          id="security-active-grants"
          title={gt("Active approvals & password access")}
          headerAction={
            <div className="flex items-center gap-1.5">
              {!hostGuardsDisabled ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => startTransition(() => openFleetConsole({ section: "audit" }))}
                >
                  <ShieldIcon className="size-3.5" />
                  {gt("Guard Audit")}
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                disabled={!environmentId || loading}
                onClick={() => {
                  if (environmentId) refreshAll(environmentId);
                }}
              >
                <RefreshCwIcon className="size-3.5" />
                {gt("Refresh")}
              </Button>
            </div>
          }
        >
          <div className="overflow-hidden rounded-[inherit]">
            <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
              {gt(
                "All live T3 approvals on this environment: scoped 30-minute task grants, bundled protected-diff guard grants, and 24-hour password or secret access.",
              )}
            </p>
            {activeGrants.length === 0 ? (
              <div className="flex items-center gap-2.5 border-t border-border/75 px-3 py-4 text-xs text-muted-foreground sm:px-4">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground/80">
                  <KeyRoundIcon aria-hidden className="size-3.5" />
                </span>
                {gt("No active approval grants or 24-hour secret access on this environment.")}
              </div>
            ) : (
              <div className="divide-y divide-border/75 border-t border-border/75">
                {activeGrants.map((grant) => (
                  <div
                    key={grant.grantId}
                    className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 text-sm transition-colors duration-150 hover:bg-muted/25 sm:px-4"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border border-warning/30 bg-warning/16 text-warning-foreground dark:bg-warning/20">
                        <KeyRoundIcon aria-hidden className="size-3.5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-foreground wrap-anywhere">
                            {formatGrantBriefSummary(grant)}
                          </span>
                          <span className="rounded-full bg-muted/80 px-1.5 py-0.5 font-mono text-3xs text-muted-foreground dark:bg-code">
                            {grant.kind === "secret_access"
                              ? gt("24h Secret")
                              : grant.kind === "task_grant"
                                ? gt("30m Task")
                                : gt("Protected Diff")}
                          </span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-2xs text-muted-foreground tabular-nums">
                          <span>{formatGrantRemaining(grant, nowMs)}</span>
                          {grant.kind === "guard_bundle" ? (
                            <span>
                              {grant.repo} · {grant.branch}
                              {grant.useCount > 0
                                ? ` · ${gt("{count}× used", { count: grant.useCount })}`
                                : ""}
                            </span>
                          ) : grant.kind === "task_grant" ? (
                            <span>
                              {grant.repo} · {grant.capabilities.join(", ")}
                              {grant.targets.length > 0 ? ` (${grant.targets.join(", ")})` : ""}
                              {grant.useCount > 0
                                ? ` · ${gt("{count}× used", { count: grant.useCount })}`
                                : ""}
                            </span>
                          ) : null}
                          {grant.threadId ? (
                            <span>thread: {grant.threadId.slice(0, 12)}</span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <Button
                      size="xs"
                      variant="destructive-outline"
                      disabled={revokingId === grant.grantId}
                      onClick={() => handleRevoke(grant.grantId)}
                    >
                      <Trash2Icon className="size-3.5" />
                      {gt("Revoke")}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </SettingsSection>

        {hostGuardsDisabled ? (
          <SettingsSection id="security-host-guards" title={gt("Host guards")}>
            <div className="space-y-3 p-3 sm:p-4">
              <p className="text-xs text-muted-foreground">
                {gt(
                  "Host guards is disabled for this environment. Active 24-hour password and secret grants above remain revocable; enable the Host guards plugin to manage guard alerts, policy exceptions, and audit history.",
                )}
              </p>
              <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                <T>Open Plugins</T>
              </Button>
            </div>
          </SettingsSection>
        ) : (
          <>
            <SettingsSection id="security-host-guards" title={gt("Host-guard alerts")}>
              <SettingsRow
                {...searchableSetting("security-guard-alerts")}
                description={gt(
                  "Control desktop notifications and sounds when an agent requests a host-guard override.",
                )}
                resetAction={
                  guardAlerts !== DEFAULT_GUARD_NOTIFICATION_MODE ? (
                    <SettingResetButton
                      ariaLabel={gt("Reset guard alerts to default")}
                      onClick={() => setGuardAlerts(DEFAULT_GUARD_NOTIFICATION_MODE)}
                    />
                  ) : null
                }
                control={
                  <div className="w-full sm:w-56">
                    <Select
                      value={guardAlerts}
                      onValueChange={(v) => {
                        if (v === "follow" || v === "always" || v === "silent" || v === "off") {
                          setGuardAlerts(v);
                        }
                      }}
                    >
                      <SelectTrigger size="sm" className="w-full" aria-label={gt("Guard alerts")}>
                        <SelectValue>{m(GUARD_ALERT_LABELS[guardAlerts])}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup align="end">
                        {(Object.keys(GUARD_ALERT_LABELS) as GuardNotificationMode[]).map((k) => (
                          <SelectItem key={k} value={k}>
                            {m(GUARD_ALERT_LABELS[k])}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                }
              />
            </SettingsSection>

            <SettingsSection id="security-deploy-auto" title={gt("Auto-deploy")}>
              <DevtoolsErrorBoundary compact panelName="Auto-Deploy" resetKeys={[environmentId]}>
                <DeployAutoSettingsSection
                  environmentId={environmentId}
                  deployAuto={deployAuto}
                  loading={
                    Boolean(environmentId) &&
                    !hostGuardsDisabled &&
                    deployAuto === null &&
                    !deployAutoError
                  }
                  loadError={deployAutoError}
                  onDeployAutoChange={handleDeployAutoChange}
                />
              </DevtoolsErrorBoundary>
            </SettingsSection>

            <SettingsSection id="security-exceptions" title={gt("Policy exceptions")}>
              <DevtoolsErrorBoundary
                compact
                panelName="Policy Exceptions"
                resetKeys={[environmentId]}
              >
                <Suspense fallback={<SecuritySectionSkeleton />}>
                  <LazyPolicyExceptionsSection
                    environmentId={environmentId}
                    exceptions={exceptions}
                    onExceptionsChange={handleExceptionsChange}
                  />
                </Suspense>
              </DevtoolsErrorBoundary>
            </SettingsSection>

            <SettingsSection
              id="security-modal-stats"
              title={gt("Approval & secret prompt frequency")}
            >
              <DevtoolsErrorBoundary
                compact
                panelName="Prompt Frequency Stats"
                resetKeys={[environmentId]}
              >
                <Suspense fallback={<SecuritySectionSkeleton />}>
                  <LazySecurityModalStatsSection environmentId={environmentId} />
                </Suspense>
              </DevtoolsErrorBoundary>
            </SettingsSection>
          </>
        )}
      </SettingsPageContainer>
    </div>
  );
}

export function SecuritySettingsPanel() {
  const primaryEnvId = usePrimaryEnvironmentId();
  return (
    <DevtoolsErrorBoundary panelName="Security Settings">
      <SecuritySettingsPanelInner key={primaryEnvId ?? "__none__"} />
    </DevtoolsErrorBoundary>
  );
}

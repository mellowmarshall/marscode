import { lazy, startTransition, Suspense, useEffect, useRef, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { KeyRoundIcon, RefreshCwIcon, ShieldIcon, Trash2Icon } from "lucide-react";

import { SettingsPageContainer, SettingsSection } from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { Button } from "../components/ui/button";
import { Skeleton } from "../components/ui/skeleton";
import { toastManager } from "../components/ui/toast";
import { useIsPluginDisabled } from "../plugins/usePlugin";
import type { EnvironmentPresentation } from "../state/environments";
import { fetchDevtoolsJson } from "./devtoolsClient";
import type { UnifiedActiveGrant } from "@t3tools/guard-protocol/protocol";
import "./devtoolsSurface.css";
import { DeployAutoSettingsSection, type DeployAutoPayload } from "./DeployAutoSettingsSection";
import { DevtoolsErrorBoundary } from "./DevtoolsErrorBoundary";
import { DevtoolsStateBanner } from "./DevtoolsStateBanner";
import { useSharedCapabilities } from "./devtoolsStreams";
import {
  openFleetConsole,
  removeActiveGrant,
  setActiveGrantsForEnv,
  useDevtoolsSelector,
} from "./devtoolsStore";
import {
  invalidateGuardAuditCache,
  readGuardExceptionsCache,
  writeGuardExceptionsCache,
} from "./guardAuditCache";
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

async function fetchSecurityData(
  envId: EnvironmentId,
  includeExceptions: boolean,
  refreshToken?: number,
) {
  const query = refreshToken !== undefined ? { _r: String(refreshToken) } : undefined;
  const reqOpts = query ? { query } : undefined;
  const [grantsRes, excRes, deployAutoRes] = await Promise.all([
    fetchDevtoolsJson<{ readonly grants?: ReadonlyArray<UnifiedActiveGrant> }>(
      envId,
      "/guards/grants",
      reqOpts,
    ),
    includeExceptions
      ? fetchDevtoolsJson<GuardExceptionsPayload>(envId, "/guards/exceptions", reqOpts)
      : Promise.resolve(null),
    includeExceptions
      ? fetchDevtoolsJson<DeployAutoPayload>(envId, "/guards/deploy-auto", reqOpts)
      : Promise.resolve(null),
  ]);
  return { grantsRes, excRes, deployAutoRes };
}

function SecuritySettingsPanelInner({
  environment,
}: {
  readonly environment: EnvironmentPresentation | null;
}) {
  const gt = useGT();
  const environmentId = environment?.environmentId ?? null;
  const isConnected = environment?.connection.phase === "connected";
  const caps = useSharedCapabilities(isConnected ? environmentId : null);
  const canApproveGuards = caps.capabilities?.canApproveGuards !== false;
  const canQuerySecurity = isConnected && caps.checked && !caps.unsupported && canApproveGuards;
  const hostGuardsDisabled = useIsPluginDisabled("hostGuards", isConnected ? environmentId : null);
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
    invalidateGuardAuditCache(envId, { refetch: true });
    setLoading(true);
    void fetchSecurityData(envId, !hostGuardsDisabled, excSeq)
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
    if (!environmentId || !canQuerySecurity) return;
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
  }, [environmentId, canQuerySecurity, hostGuardsDisabled]);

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
          toastManager.add({ type: "success", title: gt`Grant revoked` });
          refreshAll(environmentId);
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

  if (!environment || !isConnected) {
    return (
      <div data-devtools-surface="" className="contents">
        <SettingsPageContainer>
          <SettingsSection
            id="security-active-grants"
            title={gt`Active approvals & password access`}
          >
            <div className="p-3 sm:p-4">
              <DevtoolsStateBanner
                status="offline"
                title={
                  environment
                    ? gt`${{ env: environment.label }} is not connected`
                    : gt`No environment selected`
                }
                detail={gt`Connect to this environment to inspect or revoke active approvals, password access, and guard exceptions.`}
              />
            </div>
          </SettingsSection>
        </SettingsPageContainer>
      </div>
    );
  }

  if (caps.unsupported) {
    return (
      <div data-devtools-surface="" className="contents">
        <SettingsPageContainer>
          <SettingsSection
            id="security-active-grants"
            title={gt`Active approvals & password access`}
          >
            <div className="p-3 sm:p-4">
              <DevtoolsStateBanner
                status="unconfigured"
                title={gt`Security endpoints are unavailable on ${{ env: environment.label }}`}
                detail={gt`This environment does not expose the DevTools security API.`}
              />
            </div>
          </SettingsSection>
        </SettingsPageContainer>
      </div>
    );
  }

  if (caps.checked && !canApproveGuards) {
    return (
      <div data-devtools-surface="" className="contents">
        <SettingsPageContainer>
          <SettingsSection
            id="security-active-grants"
            title={gt`Active approvals & password access`}
          >
            <div className="p-3 sm:p-4">
              <DevtoolsStateBanner
                status="error"
                title={gt`Permission required on ${{ env: environment.label }}`}
                detail={gt`This session cannot view or manage approvals, secret grants, or guard exceptions on this environment.`}
              />
            </div>
          </SettingsSection>
        </SettingsPageContainer>
      </div>
    );
  }

  return (
    <div data-devtools-surface="" className="contents">
      <SettingsPageContainer>
        <SettingsSection
          id="security-active-grants"
          title={gt`Active approvals & password access`}
          headerAction={
            <div className="flex items-center gap-1.5">
              {!hostGuardsDisabled ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    startTransition(() =>
                      openFleetConsole({
                        section: "audit",
                        ...(environmentId ? { envId: environmentId } : {}),
                      }),
                    )
                  }
                >
                  <ShieldIcon className="size-3.5" />
                  {gt`Guard Audit`}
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
                {gt`Refresh`}
              </Button>
            </div>
          }
        >
          <div className="overflow-hidden rounded-[inherit]">
            <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
              {gt`All live T3 approvals on this environment: scoped 30-minute task grants, bundled protected-diff guard grants, and 24-hour password or secret access.`}
            </p>
            {activeGrants.length === 0 ? (
              <div className="flex items-center gap-2.5 border-t border-border/75 px-3 py-4 text-xs text-muted-foreground sm:px-4">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border bg-muted/50 text-muted-foreground/80">
                  <KeyRoundIcon aria-hidden className="size-3.5" />
                </span>
                {gt`No active approval grants or 24-hour secret access on this environment.`}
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
                              ? gt`24h Secret`
                              : grant.kind === "task_grant"
                                ? gt`30m Task`
                                : gt`Protected Diff`}
                          </span>
                        </div>
                        <div className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-2xs text-muted-foreground tabular-nums">
                          <span>{formatGrantRemaining(grant, nowMs)}</span>
                          {grant.kind === "guard_bundle" ? (
                            <span>
                              {grant.repo} · {grant.branch}
                              {grant.useCount > 0
                                ? ` · ${gt`${{ count: grant.useCount }}× used`}`
                                : ""}
                            </span>
                          ) : grant.kind === "task_grant" ? (
                            <span>
                              {grant.repo} · {grant.capabilities.join(", ")}
                              {grant.targets.length > 0 ? ` (${grant.targets.join(", ")})` : ""}
                              {grant.useCount > 0
                                ? ` · ${gt`${{ count: grant.useCount }}× used`}`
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
                      {gt`Revoke`}
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </SettingsSection>

        {hostGuardsDisabled ? (
          <SettingsSection id="security-host-guards" title={gt`Host guards`}>
            <div className="space-y-3 p-3 sm:p-4">
              <p className="text-xs text-muted-foreground">
                {gt`Host guards is disabled for this environment. Active 24-hour password and secret grants above remain revocable; enable the Host guards plugin to manage guard alerts, policy exceptions, and audit history.`}
              </p>
              <Button size="sm" variant="outline" render={<Link to="/settings/plugins" />}>
                <T>Open Plugins</T>
              </Button>
            </div>
          </SettingsSection>
        ) : (
          <>
            <SettingsSection id="security-deploy-auto" title={gt`Auto-deploy`}>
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

            <SettingsSection id="security-exceptions" title={gt`Policy exceptions`}>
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
              title={gt`Approval & secret prompt frequency`}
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
  const { environment } = useSettingsScope();
  return (
    <DevtoolsErrorBoundary panelName="Security Settings">
      <SecuritySettingsPanelInner
        key={environment?.environmentId ?? "__none__"}
        environment={environment}
      />
    </DevtoolsErrorBoundary>
  );
}

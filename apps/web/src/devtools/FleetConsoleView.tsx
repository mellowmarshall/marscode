/** Fullscreen Fleet Console workspace (`Machines | Reaper & Sweep | Guard Audit | Exceptions`), code-split from root. */
import { lazy, startTransition, Suspense, useEffect, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import {
  HardDriveIcon,
  RefreshCwIcon,
  ServerIcon,
  SettingsIcon,
  ShieldIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";

import "./fleetDeck.css";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { Button } from "../components/ui/button";
import { SidebarInset } from "../components/ui/sidebar";
import { Skeleton } from "../components/ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { isElectron } from "../env";
import { useIsPluginEnabled } from "../plugins/usePlugin";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../state/environments";
import { mergeFleetHosts } from "./devdeckTypes";
import { DevtoolsErrorBoundary } from "./DevtoolsErrorBoundary";
import {
  closeFleetConsole,
  setConsoleHost,
  setConsoleSection,
  useDevtoolsSelector,
  type ConsoleActionFeedback,
  type FleetConsoleSection,
} from "./devtoolsStore";
import { refreshSharedDevdeck, useSharedCapabilities, useSharedDevdeck } from "./devtoolsStreams";
import { FleetIcon } from "./FleetIcon";
import { useGuardAuditSummary } from "./guardAuditCache";
import { useFleetHostJobs } from "./useFleetHostJobs";

const LazyFleetMachinesView = lazy(() =>
  import("./FleetMachinesView").then((m) => ({ default: m.FleetMachinesView })),
);
const LazyFleetReaperTab = lazy(() =>
  import("./FleetReaperTab").then((m) => ({ default: m.FleetReaperTab })),
);
const LazyFleetGuardAuditTab = lazy(() =>
  import("./FleetGuardAuditTab").then((m) => ({ default: m.FleetGuardAuditTab })),
);
const LazyFleetExceptionsTab = lazy(() =>
  import("./FleetExceptionsTab").then((m) => ({ default: m.FleetExceptionsTab })),
);

const OPEN_OVERLAY_SELECTOR =
  "[role='menu'], [data-slot='menu-popup'], [data-slot='popover-popup'], [data-slot='dialog-popup'], [role='dialog'], [role='alertdialog'], [data-slot='select-popup']";

function FleetTabSkeleton() {
  return (
    <div className="space-y-4 p-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Skeleton className="h-14" />
        <Skeleton className="h-14" />
        <Skeleton className="h-14" />
        <Skeleton className="h-14" />
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <Skeleton className="h-56" />
        <Skeleton className="h-56" />
      </div>
    </div>
  );
}

function FleetConsoleBody({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const navigate = useNavigate();
  const hostGuardsEnabled = useIsPluginEnabled("hostGuards", environmentId);
  const rawSection = useDevtoolsSelector((s) => s.consoleSection);
  const section: FleetConsoleSection =
    (rawSection === "audit" || rawSection === "exceptions") && !hostGuardsEnabled
      ? "machines"
      : rawSection;
  const selectedHostId = useDevtoolsSelector((s) => s.selectedHost);
  const selectedJobId = useDevtoolsSelector((s) => s.selectedJobId);
  const capsState = useSharedCapabilities(environmentId);
  const devdeckState = useSharedDevdeck(environmentId, "active");
  const [feedback, setFeedback] = useState<ConsoleActionFeedback | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [auditRefreshNonce, setAuditRefreshNonce] = useState(0);
  const [auditStats, setAuditStats] = useGuardAuditSummary(
    hostGuardsEnabled ? environmentId : null,
    auditRefreshNonce,
  );

  const panels = devdeckState.panels;
  const mergedHosts = mergeFleetHosts({
    localHost: panels?.host ?? null,
    localServers: panels?.servers ?? [],
    localSessions: panels?.sessions ?? [],
    localAlerts: [],
    localWorktrees: panels?.worktrees ?? null,
    nodes: panels?.nodes ?? {},
    hostsReport: panels?.hosts ?? null,
    shipPanel: panels?.ship ?? null,
  });

  const selectedHost =
    mergedHosts.find((h) => h.id === selectedHostId || h.probeHostName === selectedHostId) ??
    mergedHosts[0] ??
    null;

  const {
    jobs: hostJobs,
    targets: jobTargets,
    refresh: refreshHostJobs,
  } = useFleetHostJobs(environmentId, selectedHost);
  const onlineHostCount = mergedHosts.filter((h) => h.status !== "offline").length;
  const degradedHostCount = mergedHosts.filter((h) => h.status !== "online").length;

  const handleGlobalRefresh = async () => {
    setRefreshing(true);
    setFeedback({ tone: "busy", text: gt("Refreshing fleet telemetry…") });
    setAuditRefreshNonce((n) => n + 1);
    await Promise.all([refreshSharedDevdeck(environmentId), refreshHostJobs()]);
    setRefreshing(false);
    setFeedback({ tone: "ok", text: gt("Fleet telemetry refreshed") });
  };

  const hostIdsKey = mergedHosts.map((h) => h.id).join("\0");
  const selectedId = selectedHost?.id ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- [ / ] hotkeys to cycle machines on Machines tab
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement ||
        (active instanceof HTMLElement && active.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector(OPEN_OVERLAY_SELECTOR)) {
        return;
      }
      if ((event.key === "[" || event.key === "]") && section === "machines" && hostIdsKey) {
        const ids = hostIdsKey.split("\0");
        if (ids.length < 2) return;
        event.preventDefault();
        const curIdx = Math.max(0, selectedId ? ids.indexOf(selectedId) : 0);
        const nextIdx =
          event.key === "]" ? (curIdx + 1) % ids.length : (curIdx - 1 + ids.length) % ids.length;
        const target = ids[nextIdx];
        if (target) startTransition(() => setConsoleHost(target));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [section, hostIdsKey, selectedId]);

  const auditAttentionCount = auditStats ? auditStats.overrides + auditStats.refusals : 0;

  const navItems: ReadonlyArray<{
    readonly id: FleetConsoleSection;
    readonly label: string;
    readonly icon: typeof ServerIcon;
    readonly badge?: string | undefined;
    readonly badgeTone?: "warn" | undefined;
  }> = [
    {
      id: "machines",
      label: gt("Machines"),
      icon: ServerIcon,
      badge: mergedHosts.length > 0 ? `${onlineHostCount}/${mergedHosts.length}` : undefined,
      badgeTone: degradedHostCount > 0 ? "warn" : undefined,
    },
    { id: "reaper", label: gt("Reaper & Sweep"), icon: HardDriveIcon },
    ...(hostGuardsEnabled
      ? [
          {
            id: "audit" as const,
            label: gt("Guard Audit"),
            icon: ShieldIcon,
            badge: auditAttentionCount > 0 ? String(auditAttentionCount) : undefined,
            badgeTone: auditStats && auditStats.refusals > 0 ? ("warn" as const) : undefined,
          },
          {
            id: "exceptions" as const,
            label: gt("Exceptions"),
            icon: SlidersHorizontalIcon,
          },
        ]
      : []),
  ];

  return (
    <div data-fd="root" className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <WorkspacePageHeader
        electron={isElectron}
        reserveNativeControls
        className="relative justify-between border-b bg-background"
      >
        <div className="flex min-w-0 items-center gap-3.5 [-webkit-app-region:no-drag]">
          <div className="flex items-center gap-2">
            <FleetIcon className="size-4 shrink-0 text-muted-foreground" />
            <h1 className="truncate text-sm font-semibold leading-none tracking-tight">
              <T>Fleet Console</T>
            </h1>
          </div>
          <span aria-hidden className="h-4 w-px shrink-0 bg-border/70" />

          <div data-fd="views" role="tablist" aria-label={gt("Fleet Console views")}>
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-fd="view-btn"
                  data-active={active}
                  onClick={() => startTransition(() => setConsoleSection(item.id))}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span>{item.label}</span>
                  {item.badge ? (
                    <span data-fd="view-count" data-tone={item.badgeTone}>
                      {item.badge}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>

        <div
          className="relative flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]"
          data-workspace-titlebar-controls
        >
          {feedback ? (
            <span
              className={
                feedback.tone === "error"
                  ? "mr-2 max-w-64 truncate rounded-full bg-destructive/10 px-2 py-0.5 text-2xs text-destructive-foreground"
                  : "mr-2 max-w-64 truncate rounded-full bg-muted/50 px-2 py-0.5 text-2xs text-muted-foreground"
              }
            >
              {feedback.text}
            </span>
          ) : null}

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  disabled={refreshing}
                  aria-label={gt("Refresh fleet telemetry")}
                  onClick={() => void handleGlobalRefresh()}
                >
                  <RefreshCwIcon className="size-3.5" />
                </Button>
              }
            />
            <TooltipPopup side="bottom">
              <T>Refresh telemetry</T>
            </TooltipPopup>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt("DevTools settings")}
                  onClick={() => {
                    closeFleetConsole();
                    void navigate({ to: "/settings/devtools" });
                  }}
                >
                  <SettingsIcon className="size-3.5" />
                </Button>
              }
            />
            <TooltipPopup side="bottom">
              <T>DevTools Settings</T>
            </TooltipPopup>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt("Close Fleet Console")}
                  onClick={() => startTransition(() => closeFleetConsole())}
                >
                  <XIcon className="size-3.5" />
                </Button>
              }
            />
            <TooltipPopup side="bottom">
              <T>Close (Esc)</T>
            </TooltipPopup>
          </Tooltip>
        </div>
      </WorkspacePageHeader>

      {section === "reaper" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <DevtoolsErrorBoundary panelName="Reaper & Sweep" resetKeys={[environmentId, section]}>
            <Suspense fallback={<FleetTabSkeleton />}>
              <LazyFleetReaperTab
                environmentId={environmentId}
                localHostName={panels?.host?.name ?? capsState.capabilities?.host ?? "local"}
                selectedHostName={selectedHost?.shortName ?? null}
                isSelectedHostLocal={selectedHost ? selectedHost.isLocal : true}
                mergedWorktreesCount={panels?.worktrees?.merged ?? 0}
                onFeedback={setFeedback}
              />
            </Suspense>
          </DevtoolsErrorBoundary>
        </div>
      ) : section === "audit" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <DevtoolsErrorBoundary panelName="Guard Audit" resetKeys={[environmentId, section]}>
            <Suspense fallback={<FleetTabSkeleton />}>
              <LazyFleetGuardAuditTab
                environmentId={environmentId}
                refreshNonce={auditRefreshNonce}
                onFeedback={setFeedback}
                onStatsLoaded={setAuditStats}
              />
            </Suspense>
          </DevtoolsErrorBoundary>
        </div>
      ) : section === "exceptions" ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <DevtoolsErrorBoundary panelName="Exceptions" resetKeys={[environmentId, section]}>
            <Suspense fallback={<FleetTabSkeleton />}>
              <LazyFleetExceptionsTab
                environmentId={environmentId}
                refreshNonce={auditRefreshNonce}
                onFeedback={setFeedback}
              />
            </Suspense>
          </DevtoolsErrorBoundary>
        </div>
      ) : (
        <DevtoolsErrorBoundary
          panelName="Fleet Machines"
          resetKeys={[environmentId, selectedHost?.id ?? null]}
        >
          <Suspense fallback={<FleetTabSkeleton />}>
            <LazyFleetMachinesView
              environmentId={environmentId}
              hosts={mergedHosts}
              selectedHost={selectedHost}
              hostJobs={hostJobs}
              jobTargets={jobTargets}
              selectedJobId={selectedJobId}
              devdeckStatus={devdeckState.status}
              devdeckError={devdeckState.error}
              onFeedback={setFeedback}
            />
          </Suspense>
        </DevtoolsErrorBoundary>
      )}
    </div>
  );
}

export default function FleetConsoleView() {
  const gt = useGT();
  const currentHref = useLocation({ select: (loc) => loc.href });
  const [openedHref] = useState(currentHref);
  const selectedEnvId = useDevtoolsSelector((s) => s.selectedEnvId);
  const { environments } = useEnvironments();
  const connectedIds = useConnectedEnvironmentIds();
  const connectedSet = new Set(connectedIds);
  const primaryEnvId = usePrimaryEnvironmentId();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes Fleet Console on navigation
  useEffect(() => {
    if (currentHref !== openedHref) closeFleetConsole();
  }, [currentHref, openedHref]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes Fleet Console on sidebar thread/link clicks
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.defaultPrevented) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const sidebar = target.closest("[data-app-sidebar]");
      if (!sidebar || target.closest("[data-devtools-console-trigger]")) return;
      if (target.closest("[aria-haspopup], [role='menu'], [role='menuitem']")) return;
      if (target.closest("[data-thread-item], a[href]")) closeFleetConsole();
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes Fleet Console on Escape
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        (active instanceof HTMLElement && active.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector(OPEN_OVERLAY_SELECTOR)) {
        return;
      }
      event.preventDefault();
      closeFleetConsole();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const selectedCaps = useSharedCapabilities(selectedEnvId);
  const preferredPrimary =
    (primaryEnvId && connectedSet.has(primaryEnvId) ? primaryEnvId : null) ??
    environments.find((e) => connectedSet.has(e.environmentId))?.environmentId ??
    primaryEnvId ??
    environments[0]?.environmentId ??
    null;

  const effectiveEnvId =
    selectedEnvId &&
    connectedSet.has(selectedEnvId) &&
    !selectedCaps.unsupported &&
    environments.some((e) => e.environmentId === selectedEnvId)
      ? selectedEnvId
      : preferredPrimary;

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      {effectiveEnvId === null ? (
        <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
          <WorkspacePageHeader
            electron={isElectron}
            reserveNativeControls
            className="relative justify-between border-b bg-background"
          >
            <div className="flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
              <FleetIcon className="size-4 shrink-0 text-muted-foreground" />
              <h1 className="truncate text-sm font-semibold leading-none">
                <T>Fleet Console</T>
              </h1>
            </div>
            <div className="[-webkit-app-region:no-drag]" data-workspace-titlebar-controls>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={gt("Close Fleet Console")}
                onClick={() => closeFleetConsole()}
              >
                <XIcon />
              </Button>
            </div>
          </WorkspacePageHeader>
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-6 text-xs text-muted-foreground">
            <FleetIcon className="size-5 text-muted-foreground/60" />
            <T>No connected environment.</T>
          </div>
        </div>
      ) : (
        <DevtoolsErrorBoundary panelName="Fleet Console" resetKeys={[effectiveEnvId]}>
          <FleetConsoleBody key={effectiveEnvId} environmentId={effectiveEnvId} />
        </DevtoolsErrorBoundary>
      )}
    </SidebarInset>
  );
}

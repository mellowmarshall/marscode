/**
 * Minimal integration seam for T3 Code:
 *   - `<DevtoolsSidebarItems />` in `SidebarChrome.tsx` (Tall-Ship icon opening Fleet Console)
 *   - `<DevtoolsOverlayHost />` in `__root.tsx` (background watcher for thread-native DevTools approvals)
 *   - `<DevtoolsWorkspaceOutlet />` in `__root.tsx` (lazy-loaded fullscreen Fleet Console)
 */
import { lazy, startTransition, Suspense, useEffect, type ReactNode } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { GuardBrokerEvent } from "@t3tools/guard-protocol/protocol";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { Button } from "../components/ui/button";
import {
  SidebarInset,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "../components/ui/sidebar";
import { Skeleton } from "../components/ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { isElectron } from "../env";
import { useIsPluginEnabled } from "../plugins/usePlugin";
import { useConnectedEnvironmentIds } from "../state/environments";
import { DevtoolsErrorBoundary } from "./DevtoolsErrorBoundary";
import { subscribeMuxTopic } from "./devtoolsEventMux";
import { warmFleetConfigInBackground } from "./devtoolsFleetConfigStore";
import {
  clearActiveGrantsForEnv,
  closeFleetConsole,
  setActiveGrantsForEnv,
  toggleFleetConsole,
  useDevtoolsSelector,
} from "./devtoolsStore";
import { ensureCapabilities, useSharedCapabilities } from "./devtoolsStreams";
import { FleetIcon } from "./FleetIcon";
import { invalidateGuardAuditCache } from "./guardAuditCache";

const LazyFleetConsoleView = lazy(() => import("./FleetConsoleView"));

function FleetConsoleShellFallback() {
  const gt = useGT();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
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
              aria-label={gt`Close Fleet Console`}
              onClick={() => closeFleetConsole()}
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>
        </WorkspacePageHeader>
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
      </div>
    </SidebarInset>
  );
}

export function DevtoolsSidebarItems() {
  const gt = useGT();
  const consoleOpen = useDevtoolsSelector((s) => s.consoleOpen);
  const { isMobile, setOpenMobile } = useSidebar();

  const handleToggle = () => {
    if (isMobile) setOpenMobile(false);
    startTransition(() => toggleFleetConsole());
  };

  return (
    <SidebarMenuItem className="relative shrink-0">
      <Tooltip>
        <TooltipTrigger
          render={
            <SidebarMenuButton
              aria-label={gt({
                context: "sidebar button opening the unified fleet console",
              })`Fleet Console`}
              data-active={consoleOpen}
              data-devtools-console-trigger=""
              onClick={handleToggle}
              size="icon"
            >
              <FleetIcon />
            </SidebarMenuButton>
          }
        />
        <TooltipPopup side="top">
          <T>Fleet Console (Machines · Reaper · Guard Audit · Exceptions)</T>
        </TooltipPopup>
      </Tooltip>
    </SidebarMenuItem>
  );
}

export function DevtoolsWorkspaceOutlet({ children }: { readonly children: ReactNode }) {
  const consoleOpen = useDevtoolsSelector((s) => s.consoleOpen);
  if (consoleOpen) {
    return (
      <DevtoolsErrorBoundary panelName="Fleet Console" resetKeys={[consoleOpen]}>
        <Suspense fallback={<FleetConsoleShellFallback />}>
          <LazyFleetConsoleView />
        </Suspense>
      </DevtoolsErrorBoundary>
    );
  }
  return children;
}

function SingleEnvGrantsSync({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const caps = useSharedCapabilities(environmentId);
  const hasDevtools = !caps.unsupported && caps.capabilities !== null;
  const hostGuardsEnabled = useIsPluginEnabled("hostGuards", environmentId);
  const brokerNotListening = caps.capabilities?.guardBrokerListening === false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- warms fleet config and re-probes /capabilities when Host guards toggles on
  useEffect(() => {
    if (hasDevtools) warmFleetConfigInBackground(environmentId);
    if (!hostGuardsEnabled || !brokerNotListening) return;
    void ensureCapabilities(environmentId, true);
    const retry = setTimeout(() => void ensureCapabilities(environmentId, true), 400);
    return () => clearTimeout(retry);
  }, [environmentId, hasDevtools, hostGuardsEnabled, brokerNotListening]);

  const canStreamGrants =
    !caps.unsupported && caps.capabilities !== null && caps.capabilities.canApproveGuards !== false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to core grants SSE to keep activeGrantsByEnv fresh across all platforms and plugin states
  useEffect(() => {
    if (!canStreamGrants) {
      clearActiveGrantsForEnv(environmentId);
      return;
    }
    let disposed = false;
    let unsub: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const detach = () => {
      if (unsub) {
        const fn = unsub;
        unsub = null;
        fn();
      }
    };

    const scheduleRecovery = () => {
      if (disposed || retryTimer !== null) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (disposed) return;
        void ensureCapabilities(environmentId, true).then((fresh) => {
          if (disposed) return;
          if (
            !fresh.unsupported &&
            fresh.capabilities !== null &&
            fresh.capabilities.canApproveGuards !== false
          ) {
            attach();
          }
        });
      }, 15_000);
    };

    const attach = () => {
      if (disposed || unsub !== null) return;
      unsub = subscribeMuxTopic(environmentId, "grants", {
        onEvent: (eventName, raw) => {
          if (eventName === "unavailable") {
            clearActiveGrantsForEnv(environmentId);
            detach();
            void ensureCapabilities(environmentId, true);
            scheduleRecovery();
            return;
          }
          try {
            const ev = JSON.parse(raw) as GuardBrokerEvent;
            if (ev.type === "grants_changed") {
              setActiveGrantsForEnv(environmentId, ev.grants);
              invalidateGuardAuditCache(environmentId, { refetch: true });
            } else if (ev.type === "snapshot" && ev.grants !== undefined) {
              setActiveGrantsForEnv(environmentId, ev.grants);
            }
          } catch {
            // ignore malformed event frames
          }
        },
        onFallbackNeeded: () => {
          clearActiveGrantsForEnv(environmentId);
          detach();
          void ensureCapabilities(environmentId, true);
          scheduleRecovery();
        },
      });
    };

    attach();
    return () => {
      disposed = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      detach();
      clearActiveGrantsForEnv(environmentId);
    };
  }, [environmentId, canStreamGrants]);

  return null;
}

export function DevtoolsOverlayHost() {
  const connectedIds = useConnectedEnvironmentIds();
  return (
    <DevtoolsErrorBoundary panelName="DevTools Grants Sync" compact floating>
      {connectedIds.map((environmentId) => (
        <SingleEnvGrantsSync key={environmentId} environmentId={environmentId} />
      ))}
    </DevtoolsErrorBoundary>
  );
}

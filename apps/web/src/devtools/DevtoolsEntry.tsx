/**
 * Minimal integration seam for T3 Code:
 *   - `<DevtoolsSidebarItems />` in `SidebarChrome.tsx` (Tall-Ship icon opening Fleet Console)
 *   - `<DevtoolsOverlayHost />` in `__root.tsx` (background watcher for thread-native DevTools approvals)
 *   - `<DevtoolsWorkspaceOutlet />` in `__root.tsx` (lazy-loaded fullscreen Fleet Console)
 */
import { lazy, startTransition, Suspense, type ReactNode } from "react";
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
import { DevtoolsApprovalWatcher } from "./DevtoolsApprovalWatcher";
import { DevtoolsErrorBoundary } from "./DevtoolsErrorBoundary";
import { closeFleetConsole, toggleFleetConsole, useDevtoolsSelector } from "./devtoolsStore";
import { FleetIcon } from "./FleetIcon";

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
              aria-label={gt("Close Fleet Console")}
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
              aria-label={gt("Fleet Console", {
                $context: "sidebar button opening the unified fleet console",
              })}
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

export function DevtoolsOverlayHost() {
  return (
    <DevtoolsErrorBoundary panelName="DevTools Approval Watcher" compact floating>
      <DevtoolsApprovalWatcher />
    </DevtoolsErrorBoundary>
  );
}

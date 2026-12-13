/** Lazy-loaded body for the active Fleet Console section (Machines, Reaper, Audit, Exceptions, Training). */
import { lazy, Suspense, type ComponentProps } from "react";
import type { EnvironmentId } from "@t3tools/contracts";

import { Skeleton } from "../components/ui/skeleton";
import type { MergedFleetHost } from "./devdeckTypes";
import { DevtoolsErrorBoundary } from "./DevtoolsErrorBoundary";
import type { ConsoleActionFeedback, FleetConsoleSection } from "./devtoolsStore";
import type { FleetMachinesView } from "./FleetMachinesView";
import type { GuardAuditStats } from "./guardAuditTypes";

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
const LazyMrpTrainingPanel = lazy(() =>
  import("../plugins/mrp/MrpTrainingPanel").then((m) => ({ default: m.MrpTrainingPanel })),
);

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

type MachinesProps = ComponentProps<typeof FleetMachinesView>;

export function FleetConsoleSectionBody({
  section,
  environmentId,
  localHostName,
  mergedHosts,
  selectedHost,
  hostJobs,
  jobTargets,
  selectedJobId,
  devdeckStatus,
  devdeckError,
  mergedWorktreesCount,
  auditRefreshNonce,
  onFeedback,
  onAuditStatsLoaded,
}: {
  readonly section: FleetConsoleSection;
  readonly environmentId: EnvironmentId;
  readonly localHostName: string;
  readonly mergedHosts: ReadonlyArray<MergedFleetHost>;
  readonly selectedHost: MergedFleetHost | null;
  readonly hostJobs: MachinesProps["hostJobs"];
  readonly jobTargets: MachinesProps["jobTargets"];
  readonly selectedJobId: string | null;
  readonly devdeckStatus: MachinesProps["devdeckStatus"];
  readonly devdeckError: MachinesProps["devdeckError"];
  readonly mergedWorktreesCount: number;
  readonly auditRefreshNonce: number;
  readonly onFeedback: (feedback: ConsoleActionFeedback | null) => void;
  readonly onAuditStatsLoaded: (stats: GuardAuditStats) => void;
}) {
  if (section === "reaper") {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <DevtoolsErrorBoundary panelName="Reaper & Sweep" resetKeys={[environmentId, section]}>
          <Suspense fallback={<FleetTabSkeleton />}>
            <LazyFleetReaperTab
              environmentId={environmentId}
              localHostName={localHostName}
              selectedHostName={selectedHost?.shortName ?? null}
              isSelectedHostLocal={selectedHost ? selectedHost.isLocal : true}
              mergedWorktreesCount={mergedWorktreesCount}
              onFeedback={onFeedback}
            />
          </Suspense>
        </DevtoolsErrorBoundary>
      </div>
    );
  }
  if (section === "audit") {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <DevtoolsErrorBoundary panelName="Guard Audit" resetKeys={[environmentId, section]}>
          <Suspense fallback={<FleetTabSkeleton />}>
            <LazyFleetGuardAuditTab
              environmentId={environmentId}
              refreshNonce={auditRefreshNonce}
              onFeedback={onFeedback}
              onStatsLoaded={onAuditStatsLoaded}
            />
          </Suspense>
        </DevtoolsErrorBoundary>
      </div>
    );
  }
  if (section === "exceptions") {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <DevtoolsErrorBoundary panelName="Exceptions" resetKeys={[environmentId, section]}>
          <Suspense fallback={<FleetTabSkeleton />}>
            <LazyFleetExceptionsTab
              environmentId={environmentId}
              refreshNonce={auditRefreshNonce}
              onFeedback={onFeedback}
            />
          </Suspense>
        </DevtoolsErrorBoundary>
      </div>
    );
  }
  if (section === "training") {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <DevtoolsErrorBoundary panelName="Training" resetKeys={[environmentId, section]}>
          <Suspense fallback={<FleetTabSkeleton />}>
            <LazyMrpTrainingPanel environmentId={environmentId} />
          </Suspense>
        </DevtoolsErrorBoundary>
      </div>
    );
  }
  return (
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
          devdeckStatus={devdeckStatus}
          devdeckError={devdeckError ?? null}
          onFeedback={onFeedback}
        />
      </Suspense>
    </DevtoolsErrorBoundary>
  );
}

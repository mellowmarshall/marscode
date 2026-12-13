/** Timeline row that shows live MRP run cards under tool groups that ran `mrp` commands. */
import { lazy, Suspense, use } from "react";

import { DevtoolsErrorBoundary } from "../../devtools/DevtoolsErrorBoundary";
import { useIsPluginEnabled } from "../../plugins/usePlugin";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";
import { TimelineRowCtx } from "./timelineRowContext";

const MrpTimelineWidget = lazy(() =>
  import("../../plugins/mrp/MrpTimelineWidget").then((module) => ({
    default: module.MrpTimelineWidget,
  })),
);

export function MrpWidgetTimelineRow({
  row,
}: {
  readonly row: Extract<MessagesTimelineRow, { kind: "mrp-widget" }>;
}) {
  const { canOperateThread, threadRef, activeThreadEnvironmentId, workspaceRoot } =
    use(TimelineRowCtx);
  const enabled = useIsPluginEnabled("mrp", activeThreadEnvironmentId);
  if (!enabled || !canOperateThread || threadRef === null) return null;
  return (
    <DevtoolsErrorBoundary panelName="MRP Training" compact resetKeys={[row.id]}>
      <Suspense fallback={null}>
        <MrpTimelineWidget
          environmentId={activeThreadEnvironmentId}
          workspaceRoot={workspaceRoot ?? null}
          threadRef={threadRef}
          targets={row.targets}
          isLiveTurn={row.isLiveTurn}
        />
      </Suspense>
    </DevtoolsErrorBoundary>
  );
}

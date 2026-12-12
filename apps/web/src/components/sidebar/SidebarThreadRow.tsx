import { useSortable } from "@dnd-kit/sortable";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { asLaunchingThread } from "@t3tools/client-runtime/state/thread-inbox";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { memo } from "react";
import { useThreadShell } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { animateSidebarLayoutChanges } from "../Sidebar.logic";
import { SidebarThreadRowCard } from "./SidebarThreadRowCard";
import { SidebarThreadRowCompact } from "./SidebarThreadRowCompact";
import {
  SIDEBAR_SORTABLE_DRAG_DISABLED,
  SIDEBAR_SORTABLE_DRAG_ENABLED,
} from "./SidebarThreadRowControls";
import { buildSidebarThreadRowLines } from "./SidebarThreadRowLines";
import type { SidebarThreadRowProps } from "./SidebarThreadRowModel";
import { useSidebarThreadRowState } from "./useSidebarThreadRowState";

export {
  SIDEBAR_GROUP_DRAG_OFFSET,
  SIDEBAR_SORTABLE_DRAG_DISABLED,
  SIDEBAR_SORTABLE_DRAG_ENABLED,
} from "./SidebarThreadRowControls";

// Takes the row's props rather than a render function: a closure from the
// sidebar body is new on every sidebar render, which rebuilt the bag and
// re-rendered every memoized row with it.
export function SortableThreadRow(
  props: Omit<SidebarThreadRowProps, "sortable"> & {
    sortableId: string;
    sortableDisabled: boolean;
    contextDrag: boolean;
  },
) {
  const { sortableId, sortableDisabled, contextDrag, ...rowProps } = props;
  const canOperateThread = useEnvironmentScope(
    rowProps.thread.environmentId,
    AuthOrchestrationOperateScope,
  );
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: sortableId,
    disabled:
      sortableDisabled || !canOperateThread
        ? SIDEBAR_SORTABLE_DRAG_DISABLED
        : SIDEBAR_SORTABLE_DRAG_ENABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // dnd-kit memoizes each field but not the bag, so the memoized row would
  // rerender on every shell update without this.
  const bag = {
    listeners,
    setNodeRef,
    // A drag gives every row a zero offset when it finds its first target. Null keeps the rows
    // that stay in place from rendering again.
    transform: contextDrag || (transform?.y === 0 && transform.scaleY === 1) ? null : transform,
    transition: contextDrag && isDragging ? "transform 150ms ease-out" : transition,
    isDragging: isDragging && !contextDrag,
  };
  // The sidebar arranges rows from quiet shells, which hold still while a
  // thread streams; reading the live shell here re-renders only this row.
  const liveThread = useThreadShell(
    scopeThreadRef(rowProps.thread.environmentId, rowProps.thread.id),
  );
  // A runtime on the arranged copy but not the run-less live shell is the list's launch overlay.
  const thread =
    liveThread === null
      ? rowProps.thread
      : rowProps.thread.runtime !== null
        ? asLaunchingThread(liveThread)
        : liveThread;
  // Keyed by variant so a card/slim switch remounts the row.
  return <SidebarThreadRow key={rowProps.variant} {...rowProps} thread={thread} sortable={bag} />;
}

export const SidebarThreadRow = memo(function SidebarThreadRow(props: SidebarThreadRowProps) {
  const { rowRef, state } = useSidebarThreadRowState(props);
  const lines = buildSidebarThreadRowLines(props, state);
  if (props.variant === "card") {
    return <SidebarThreadRowCard props={props} state={state} lines={lines} rowRef={rowRef} />;
  }
  return <SidebarThreadRowCompact props={props} state={state} lines={lines} rowRef={rowRef} />;
});

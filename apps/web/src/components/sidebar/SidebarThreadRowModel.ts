import { CSS } from "@dnd-kit/utilities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  ContextMenuSource,
  EnvironmentMachineKind,
  ScopedThreadRef,
} from "@t3tools/contracts";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import type { MouseEvent as ReactMouseEvent } from "react";
import { msg } from "gt-react";
import { cn } from "~/lib/utils";
import type { MessageResolver } from "~/i18n/messages";
import type { useThreadJobStatus } from "../../devtools/jobs/jobsStore";
import type { SidebarThreadSummary } from "../../types";
import type { resolveSidebarRowStatus, SidebarDropVerb } from "../Sidebar.logic";
import type { SnoozePreset } from "../Sidebar.snooze";
import {
  draftSurfaceClassName,
  type SidebarSweepAction,
  type SidebarTopStatus,
  type SortableThreadRowBag,
} from "./SidebarThreadRowControls";
import type { SidebarProviderEntry } from "./SidebarThreadRowTooltip";

export type SidebarRowStatus = ReturnType<typeof resolveSidebarRowStatus>;

export type SidebarThreadRowProps = {
  thread: SidebarThreadSummary;
  // "folder" is a one-line row inside a boring sidebar project folder;
  // "folder-multiline" adds the card's environment and PR line under it.
  variant: "card" | "slim" | "folder" | "folder-multiline";
  navigationParent?: string | undefined;
  variantAction: SidebarSweepAction;
  settlementSupported: boolean;
  snoozeSupported: boolean;
  pinningSupported: boolean;
  isPinned: boolean;
  sortable?: SortableThreadRowBag | undefined;
  dropVerb: SidebarDropVerb | null;
  dragOverPinned: boolean;
  sweepAction: SidebarSweepAction | null;
  snoozeWakeLabelText: string | null;
  wokeAt: string | null;
  isActive: boolean;
  // Set on the active row only; scrolls it into view when a reveal is owed.
  revealRef?: ((row: HTMLElement, threadKey: string) => (() => void) | undefined) | undefined;
  // Unlike isActive, never true for the ancestor standing in for an open
  // subagent: drafts and PR clicks care about which composer is on screen.
  isRouteThread: boolean;
  // Read at click time; a prop would re-render every row on entering or leaving a thread route.
  readOpensPullRequestsInRightPanel: () => boolean;
  jumpLabel: string | null;
  environmentLabel: string | null;
  environmentMachine: EnvironmentMachineKind;
  project: EnvironmentProject | null;
  projectDisplayName: string | null;
  providerEntryByInstanceId: ReadonlyMap<string, SidebarProviderEntry>;
  timestampFormat: TimestampFormat;
  onThreadClick: (event: ReactMouseEvent, threadRef: ScopedThreadRef) => void;
  onThreadActivate: (threadRef: ScopedThreadRef) => void;
  onStartRename: (threadRef: ScopedThreadRef, title: string) => void;
  onRenameTitleChange: (title: string) => void;
  onCommitRename: (threadRef: ScopedThreadRef, title: string) => void;
  onCancelRename: () => void;
  isRenaming: boolean;
  renamingTitle: string;
  onContextMenu: (
    threadRef: ScopedThreadRef,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
  onSettle: (threadRef: ScopedThreadRef) => void;
  onActionSweepStart: (
    threadRef: ScopedThreadRef,
    action: SidebarSweepAction,
    event: PointerEvent,
  ) => void;
  onUnsettle: (threadRef: ScopedThreadRef) => void;
  onSnooze: (threadRef: ScopedThreadRef, preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  onUnsnooze: (threadRef: ScopedThreadRef) => void;
  onUnpin: (threadRef: ScopedThreadRef) => void;
  onAcknowledgeWoke: (threadRef: ScopedThreadRef, visitedAt: string) => void;
  onFileDropThreads?: ((threadRef: ScopedThreadRef, files: File[]) => void) | undefined;
};

export function resolveSidebarTopStatus(params: {
  resolve: MessageResolver;
  status: SidebarRowStatus;
  thread: SidebarThreadSummary;
  jobStatus: ReturnType<typeof useThreadJobStatus>;
  isWoke: boolean;
  isUnread: boolean;
}): SidebarTopStatus | null {
  const { resolve, status, thread, jobStatus, isWoke, isUnread } = params;
  if (status === "approval") {
    return {
      label: resolve(msg({ context: "thread status: needs approval" })`Approval`),
      icon: "approval",
      className: "text-destructive font-semibold",
    };
  }
  if (status === "input") {
    return {
      label: resolve(msg({ context: "thread status: needs user input" })`Input`),
      icon: "input",
      className: "text-indigo-600 dark:text-indigo-300",
    };
  }
  if (status === "request") {
    return {
      label: resolve(msg({ context: "thread status: guest request" })`Request`),
      icon: "request",
      className: "text-guest-foreground",
    };
  }
  if (status === "limited") {
    return {
      label: resolve(msg({ context: "thread status: usage limited" })`Limited`),
      icon: "failed",
      className: "text-warning-foreground",
    };
  }
  if (status === "failed") {
    return {
      label: resolve(msg({ context: "thread status" })`Failed`),
      icon: "failed",
      className: "text-error-foreground",
    };
  }
  if (jobStatus?.phase === "deploying") {
    return {
      label: resolve(msg({ context: "thread status: deploying after merge" })`Deploying`),
      icon: "deploying",
      className: "text-info-foreground",
    };
  }
  if (jobStatus?.phase === "hold") {
    return {
      label: resolve(msg({ context: "thread status: ship job on hold" })`On hold`),
      icon: "shipping",
      className: "text-warning-foreground",
    };
  }
  if (jobStatus?.phase === "shipping") {
    return {
      label: resolve(msg({ context: "thread status: shipping via ship-queue" })`Shipping`),
      icon: "shipping",
      className: "text-info-foreground",
    };
  }
  if (jobStatus?.phase === "job") {
    return {
      label: jobStatus.label,
      icon: "job",
      className: "text-info-foreground",
    };
  }
  if (status === "preparing" || status === "working") {
    return {
      label:
        status === "preparing"
          ? resolve(msg("Setting up"))
          : thread.goal?.status === "active"
            ? resolve(msg({ context: "thread status: working on a goal" })`Goal`)
            : resolve(msg({ context: "thread status" })`Working`),
      icon: "working",
      className: "text-info-foreground",
    };
  }
  if (status === "waiting") {
    return {
      label: resolve(msg({ context: "thread status" })`Waiting`),
      icon: "waiting",
      className: "text-muted-foreground",
    };
  }
  if (isWoke) {
    return {
      label: resolve(msg({ context: "thread status: woke from snooze" })`Woke`),
      icon: "woke",
      className: "text-warning-foreground",
    };
  }
  if (isUnread) {
    return {
      label: resolve(msg({ context: "thread status" })`Done`),
      icon: "done",
      className: "text-success-foreground",
    };
  }
  return null;
}

export function buildSidebarRowSurfaceClassName(params: {
  variantAction: SidebarSweepAction;
  isActive: boolean;
  isSelected: boolean;
  sweepAction: SidebarSweepAction | null;
  hasUnsentDraft: boolean;
  shouldRecede: boolean;
  status: SidebarRowStatus;
  isFileDragOver: boolean;
  isDragging: boolean;
}): string {
  return cn(
    "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    params.variantAction === "unsettle" &&
      !params.isActive &&
      "[&:not(:hover):not(:focus-within)_*:not(.live-activity-focus_*)]:text-secondary-label",
    params.isActive
      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
      : params.isSelected || params.sweepAction !== null
        ? "bg-sidebar-row-selected text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70"
        : params.hasUnsentDraft
          ? cn(draftSurfaceClassName, "text-sidebar-foreground")
          : params.shouldRecede
            ? "text-sidebar-muted-foreground/75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            : "bg-transparent text-sidebar-foreground hover:bg-sidebar-row-hover",
    params.shouldRecede &&
      (params.status === "preparing" || params.status === "working") &&
      "opacity-70 transition-opacity hover:opacity-100 focus-within:opacity-100 motion-reduce:transition-none",
    params.isFileDragOver && "ring-1 ring-inset ring-primary/70",
    params.isFileDragOver && !params.isActive && !params.isSelected && "bg-sidebar-row-hover",
    params.status === "approval" && "sidebar-approval-glow",
    params.isDragging &&
      "bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active text-sidebar-foreground opacity-100 shadow-lg",
  );
}

export function buildSortableRootProps(sortable: SortableThreadRowBag | undefined) {
  if (!sortable) return {};
  return {
    ref: sortable.setNodeRef,
    style: {
      transform: CSS.Translate.toString(sortable.transform),
      transition: sortable.transition,
      // A zero-height boundary also makes dnd-kit scale the source to
      // zero. Only projected peers use scaleY as a visibility sentinel.
      visibility:
        !sortable.isDragging && sortable.transform?.scaleY === 0 ? ("hidden" as const) : undefined,
    },
    ...sortable.listeners,
  };
}

import { CSS } from "@dnd-kit/utilities";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentMachineKind, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ContextMenuSource } from "@t3tools/contracts/ipc";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg } from "gt-react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { cn } from "~/lib/utils";
import type { useThreadJobStatus } from "../../devtools/jobs/jobsStore";
import type { MessageResolver } from "../../i18n/messages";
import type { SidebarThreadSummary } from "../../types";
import type { resolveSidebarRowStatus, SidebarDropVerb, SidebarSection } from "../Sidebar.logic";
import type { SnoozePreset } from "../Sidebar.snooze";
import {
  draftSurfaceClassName,
  SIDEBAR_GROUP_DRAG_OFFSET,
  type SidebarSweepAction,
  type SidebarTopStatus,
  type SortableThreadRowBag,
} from "./SidebarThreadRowControls";
import type { SidebarProviderEntry } from "./SidebarThreadRowTooltip";
import {
  resolveSidebarRowLines,
  type SidebarRowItemId,
  type SidebarRowLayout,
  type SidebarRowLine,
  type SidebarRowToken,
  type SidebarRowVisibleLine,
} from "./sidebarRowLayout";

const rowToken = (id: SidebarRowItemId): SidebarRowToken => ({ id, form: null, key: id });

/** A captain's card names it and says how its threads are doing, whatever rows show. */
export const CAPTAIN_CARD_LAYOUT: SidebarRowLayout = {
  top: [rowToken("title")],
  middle: [],
  bottom: [
    rowToken("projectIcon"),
    rowToken("projectName"),
    rowToken("spacer"),
    rowToken("subagents"),
    rowToken("pullRequest"),
    rowToken("time"),
  ],
  hidden: [],
  keepLines: ["bottom"],
};

type SidebarRowStatus = ReturnType<typeof resolveSidebarRowStatus>;
type SidebarThreadJobStatus = ReturnType<typeof useThreadJobStatus>;

export type SidebarThreadRowProps = {
  thread: SidebarThreadSummary;
  // "folder" is a one-line row inside a boring sidebar project folder;
  // "folder-multiline" adds the card's top and bottom line items under it.
  // "outline" is a row under a thread group.
  variant: "card" | "slim" | "folder" | "folder-multiline" | "outline";
  /** Outline rows: the last row ends the group's connector line. */
  lastInGroup?: boolean | undefined;
  /** The heading of this row's group is being dragged, and the row moves with it. */
  followsGroupDrag?: boolean | undefined;
  /** While this row is dragged: whether the drop puts it in a group. Null when it is not dragged. */
  dragInGroup?: boolean | null | undefined;
  /** Outline rows: the open thread is in this group. */
  activeGroup?: boolean | undefined;
  layout: SidebarRowLayout;
  navigationParent?: string | undefined;
  /** Read by the list motion, which fades a row that moves into or out of Working. */
  section?: SidebarSection | undefined;
  variantAction: SidebarSweepAction;
  settlementSupported: boolean;
  snoozeSupported: boolean;
  pinningSupported: boolean;
  multiplePullRequestsSupported: boolean;
  isPinned: boolean;
  sortable?: SortableThreadRowBag | undefined;
  dropVerb: SidebarDropVerb | null;
  dragOverPinned: boolean;
  sweepAction: SidebarSweepAction | null;
  snoozedUntil: string | null;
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
  /** Projects whose icons the row tries, in order, when its own checkout has none. */
  projectIconFallbacks?: ReadonlyArray<EnvironmentProject> | undefined;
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
  /** A sample row in the layout editor: no live git, pull request or issue lookups, no hover card. */
  preview?: boolean | undefined;
};

export function resolveSidebarTopStatus(params: {
  resolve: MessageResolver;
  status: SidebarRowStatus;
  thread: SidebarThreadSummary;
  jobStatus: SidebarThreadJobStatus;
  isWoke: boolean;
  isUnread: boolean;
}): SidebarTopStatus | null {
  const { resolve, status, thread, jobStatus, isWoke, isUnread } = params;
  if (status === "connecting" || status === "reconnecting" || status === "offline") {
    return {
      label:
        status === "connecting"
          ? resolve(msg`Connecting`)
          : status === "reconnecting"
            ? resolve(msg`Reconnecting`)
            : resolve(msg`Offline`),
      icon: "connection",
      className: "text-muted-foreground",
    };
  }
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
  if (status === "action") {
    return {
      label: resolve(
        msg({
          context:
            "thread status: the agent waits until the user does something outside the thread",
        })`Needs you`,
      ),
      icon: "action",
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
    return { label: jobStatus.label, icon: "job", className: "text-info-foreground" };
  }
  if (status === "preparing" || status === "working") {
    return {
      label:
        status === "preparing"
          ? resolve(msg`Setting up`)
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
      className: "text-info-foreground",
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
  isCaptain?: boolean;
  isCaptainCard?: boolean;
  isDragging: boolean;
}): string {
  return cn(
    "group/sidebar-row relative w-full cursor-pointer overflow-hidden rounded-md text-left outline-none select-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    params.variantAction === "unsettle" &&
      !params.isActive &&
      "[&:not(:hover):not(:focus-within)_*:not(.live-activity-focus_*)]:text-secondary-label",
    params.isActive
      ? "bg-sidebar-row-active text-sidebar-foreground light:ring-1 light:ring-inset light:ring-sidebar-border/70 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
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
    params.isCaptain &&
      "data-thread-move-over:ring-2 data-thread-move-over:ring-inset data-thread-move-over:ring-primary/70",
    params.isCaptainCard &&
      "rounded-lg bg-sidebar bg-linear-to-b ring-1 ring-inset ring-sidebar-foreground/10 hover:bg-sidebar",
    // Opaque, or the cards under it show through: row colors are translucent, so they tint this one.
    params.isCaptainCard &&
      (params.isActive || params.isSelected
        ? "from-sidebar-row-active to-sidebar-row-active"
        : "from-sidebar-row-hover/70 to-sidebar-row-hover/70 hover:from-sidebar-row-hover hover:to-sidebar-row-hover"),
    params.status === "approval" && "sidebar-approval-glow",
    params.isDragging &&
      "bg-sidebar bg-linear-to-b from-sidebar-row-active to-sidebar-row-active text-sidebar-foreground opacity-100 shadow-lg",
  );
}

export function buildSortableRootProps(
  sortable: SortableThreadRowBag | undefined,
  followsGroupDrag: boolean,
) {
  if (!sortable) return { style: undefined };
  return {
    ref: sortable.setNodeRef,
    style: {
      transform: followsGroupDrag
        ? `translate3d(0, var(${SIDEBAR_GROUP_DRAG_OFFSET}, 0px), 0)`
        : CSS.Translate.toString(sortable.transform),
      transition: followsGroupDrag ? "none" : sortable.transition,
      // A zero-height boundary also makes dnd-kit scale the source to
      // zero. Only projected peers use scaleY as a visibility sentinel.
      visibility:
        !sortable.isDragging && !followsGroupDrag && sortable.transform?.scaleY === 0
          ? ("hidden" as const)
          : undefined,
    },
    ...sortable.listeners,
  };
}

/** A card's height in rem, from the lines it shows; summed in px at the 16px default. */
export function sidebarCardHeightRem(input: {
  middleFolds: boolean;
  bottomFolds: boolean;
  titleLine: Exclude<SidebarRowLine, "hidden">;
  reservesWrappedTitle: boolean;
  /** What a captain says, on a line under its title. */
  captainLine?: boolean;
}): number {
  return (
    (16 +
      20 +
      (input.middleFolds ? 0 : 24) +
      (input.bottomFolds ? 0 : input.titleLine === "bottom" ? 22 : 18) +
      (input.captainLine ? 18 : 0) +
      (input.reservesWrappedTitle ? 20 : 0)) /
    16
  );
}

/** Lines joined into one keep a spacer only where it separates two items. */
function withoutStraySpacers(tokens: ReadonlyArray<SidebarRowToken>) {
  return tokens.filter(
    (token, index) =>
      token.id !== "spacer" ||
      (index > 0 &&
        index < tokens.length - 1 &&
        tokens[index - 1]?.id !== "spacer" &&
        tokens.slice(index + 1).some((next) => next.id !== "spacer")),
  );
}

const VISIBLE_LINES = ["top", "middle", "bottom"] as const;

export function resolveSidebarTitlePlacement(
  layout: SidebarRowLayout,
  variant: SidebarThreadRowProps["variant"],
) {
  // A spacer on the title's line takes the free space, so the title keeps its natural width.
  const titleStretches =
    variant !== "card" ||
    !VISIBLE_LINES.some(
      (line) =>
        layout[line].some((token) => token.id === "title") &&
        layout[line].some((token) => token.id === "spacer"),
    );
  // Cards can let a long title wrap onto a second line; slim and folder rows stay one line.
  const titleWraps =
    variant === "card" &&
    VISIBLE_LINES.some((line) =>
      layout[line].some((token) => token.id === "title" && token.form === "wrap"),
    );
  const titleLine: SidebarRowVisibleLine =
    VISIBLE_LINES.find((line) => layout[line].some((token) => token.id === "title")) ?? "middle";
  // Under Fit, a wrapped title takes a second line only when it needs one. Same height reserves it,
  // and so does the top line, where hover controls narrow the title and would make it rewrap.
  const titleGrows = titleWraps && titleLine !== "top" && layout.keepLines.length === 0;
  return { titleStretches, titleWraps, titleLine, titleGrows };
}

export function resolveSidebarThreadRowLines(input: {
  layout: SidebarRowLayout;
  variant: SidebarThreadRowProps["variant"];
  titleLine: SidebarRowVisibleLine;
  hasContent: (token: SidebarRowToken) => boolean;
}) {
  const { layout, variant, titleLine, hasContent } = input;
  if (variant === "card" || variant === "slim") {
    return resolveSidebarRowLines({
      lines: layout,
      titleLine,
      keepLines: layout.keepLines,
      hasContent,
    });
  }
  // Folder and outline rows sit under a heading and draw the title themselves: the title's line
  // keeps its other items, and every other line joins one line under it.
  // An outline row ends the line under its title with its pull request and provider icon.
  const endsOutline = (token: SidebarRowToken) =>
    variant === "outline" && (token.id === "pullRequest" || token.id === "agents");
  const withoutFolderItems = (tokens: ReadonlyArray<SidebarRowToken>) =>
    tokens.filter(
      // Folder rows show the time in their own slot.
      (token) =>
        token.id !== "projectIcon" &&
        token.id !== "projectName" &&
        token.id !== "title" &&
        token.id !== "time" &&
        !endsOutline(token),
    );
  const outlineEnd = (["pullRequest", "agents"] as const).flatMap((id) =>
    [...layout.top, ...layout.middle, ...layout.bottom].filter(
      (token) => endsOutline(token) && token.id === id,
    ),
  );
  const joinedLine = withoutStraySpacers(
    VISIBLE_LINES.filter((line) => line !== titleLine)
      .flatMap((line) => withoutFolderItems(layout[line]))
      .concat(outlineEnd),
  );
  // In the row layout an end sits right after a spacer, or after a title stretching on a line
  // without one. The joined line has no title, and may have lost its spacers, so it adds one back.
  const sitsRight = (token: SidebarRowToken) => {
    const line =
      VISIBLE_LINES.map((name) => layout[name]).find((tokens) => tokens.includes(token)) ?? [];
    const before = line.slice(0, line.indexOf(token));
    return (
      before.some((item) => item.id === "spacer") ||
      (before.some((item) => item.id === "title") && !line.some((item) => item.id === "spacer"))
    );
  };
  // The provider icon decides, or the pull request when it is the only end item that draws.
  const endLead = outlineEnd.filter((token) => hasContent(token)).at(-1);
  const endSitsRight = endLead !== undefined && sitsRight(endLead);
  const underTitleLine =
    endSitsRight && !joinedLine.some((token) => token.id === "spacer")
      ? [
          ...joinedLine.slice(0, -outlineEnd.length),
          { id: "spacer", form: null, key: "outline-end-spacer" } satisfies SidebarRowToken,
          ...outlineEnd,
        ]
      : joinedLine;
  return resolveSidebarRowLines({
    lines: {
      top: [],
      middle: withoutFolderItems(layout[titleLine]),
      bottom: underTitleLine,
    },
    titleLine: "middle",
    // The merged line keeps whenever any of the card's lines is kept. Outline rows keep it
    // when an end item draws, so the provider icon stays under the title.
    keepLines:
      layout.keepLines.length > 0 || (variant === "outline" && endLead !== undefined)
        ? ["bottom"]
        : [],
    hasContent,
  });
}

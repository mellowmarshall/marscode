import type { useSortable } from "@dnd-kit/sortable";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import {
  AlarmClockOffIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleDotDashedIcon,
  ClockIcon,
  GaugeIcon,
  PinIcon,
  PinOffIcon,
  RocketIcon,
  ShipIcon,
  Undo2Icon,
  UnplugIcon,
} from "lucide-react";
import {
  useRef,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { T, useGT, useMessages } from "gt-react";
import { cn } from "~/lib/utils";
import { useJobProgressPercent } from "../../devtools/jobs/jobsStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { parseTimestampDate } from "../../timestampFormat";
import type { SidebarThreadSummary } from "../../types";
import {
  AlarmClockFilledIcon,
  CircleAlertFilledIcon,
  CircleCheckFilledIcon,
  CircleHelpFilledIcon,
  ShieldAlertFilledIcon,
  UserAlertFilledIcon,
  UserFilledIcon,
} from "../Icons";
import { requestCustomSnooze } from "../customSnoozeDialogStore";
import type { SidebarDropVerb } from "../Sidebar.logic";
import {
  pickSnoozePreset,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozePreset,
} from "../Sidebar.snooze";
import { Kbd } from "../ui/kbd";
import { Menu, MenuItem, MenuItemDetail, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export type SidebarSweepAction = "settle" | "unsettle" | "unsnooze";

export type SortableThreadRowBag = Pick<
  ReturnType<typeof useSortable>,
  "listeners" | "setNodeRef" | "transform" | "transition" | "isDragging"
>;

export const draftSurfaceClassName = "bg-warning/4 hover:bg-warning/8";
export const draftPenClassName = "size-3 shrink-0 text-warning-foreground";

// The compact provider's account tab ring reaches past the icon's right edge, and the tab hangs
// below it. A clipped line ending in it keeps room past its right edge without moving its items.
export const LINE_BADGE_ROOM_CLASS_NAME = "-mr-0.75 pr-0.75";
export const DIMMED_PROJECT_ICON_CLASS_NAME =
  "opacity-40 grayscale group-focus-within/sidebar-row:opacity-100 group-focus-within/sidebar-row:grayscale-0 group-hover/sidebar-row:opacity-100 group-hover/sidebar-row:grayscale-0";

/**
 * The offset of the group heading being dragged, set on each of its member rows. The heading
 * writes it in the commit that moves it, so the group moves in one frame. On the list, each move
 * would restyle every row.
 */
export const SIDEBAR_GROUP_DRAG_OFFSET = "--sidebar-group-drag-y";
// useSortable memoizes on its `disabled` object, so a fresh one per render
// re-renders every row and marker on each sidebar update.
export const SIDEBAR_SORTABLE_DRAG_DISABLED = { draggable: true } as const;
export const SIDEBAR_SORTABLE_DRAG_ENABLED = { draggable: false } as const;

// The hint stacks over the slot's hidden contents, so the slot keeps their width and the row
// does not shift under the pointer when the hint is narrower (⌘N on macOS).
export const JUMP_HINT_SLOT_CLASS_NAME =
  "grid justify-items-end [&>*]:col-start-1 [&>*]:row-start-1 [&>:not([data-jump-hint])]:invisible";

export function SnoozeWakeLabel(props: { snoozedUntil: string }) {
  const nowMinute = useNowMinute();
  const m = useMessages();
  return snoozeWakeLabel(props.snoozedUntil, { now: `${nowMinute}:00.000Z` }, m);
}

export function JumpHintBadge(props: { label: string }) {
  return (
    <Kbd aria-hidden data-jump-hint>
      {props.label}
    </Kbd>
  );
}

const dropVerbBadge: Record<SidebarDropVerb, ReactNode> = {
  pin: (
    <>
      <PinIcon aria-hidden className="size-3" />
      <T>Pin</T>
    </>
  ),
  unpin: (
    <>
      <PinOffIcon aria-hidden className="size-3" />
      <T>Unpin</T>
    </>
  ),
  settle: (
    <>
      <CircleCheckIcon aria-hidden className="size-3" />
      <T>Settle</T>
    </>
  ),
  unsettle: (
    <>
      <Undo2Icon aria-hidden className="size-3" />
      <T>Un-settle</T>
    </>
  ),
  wake: (
    <>
      <AlarmClockOffIcon aria-hidden className="size-3" />
      <T>Wake</T>
    </>
  ),
};

export function SidebarDropDestinationBadge(props: { verb: SidebarDropVerb }) {
  return (
    <span
      role="status"
      className="pointer-events-none ml-auto inline-flex h-5 shrink-0 items-center gap-1 rounded-sm border border-primary/40 bg-primary/10 px-1.5 text-2xs font-medium text-primary"
    >
      {dropVerbBadge[props.verb]}
    </span>
  );
}

const TOP_STATUS_ICONS = {
  connection: UnplugIcon,
  working: CircleDashedIcon,
  shipping: ShipIcon,
  deploying: RocketIcon,
  job: GaugeIcon,
  waiting: CircleDotDashedIcon,
  input: CircleHelpFilledIcon,
  action: UserAlertFilledIcon,
  request: UserFilledIcon,
  approval: ShieldAlertFilledIcon,
  failed: CircleAlertFilledIcon,
  done: CircleCheckFilledIcon,
  woke: AlarmClockFilledIcon,
} as const;

type TopStatusIconKey = keyof typeof TOP_STATUS_ICONS;

export interface SidebarTopStatus {
  readonly label: string;
  readonly icon: TopStatusIconKey;
  readonly className: string;
}

export function TopStatusIcon(props: { icon: TopStatusIconKey; className?: string | undefined }) {
  const Icon = TOP_STATUS_ICONS[props.icon];
  // Icons center on the line box; Inter's caps sit half a pixel above its middle.
  return (
    <Icon aria-hidden className={cn("size-3.5 shrink-0 -translate-y-[0.5px]", props.className)} />
  );
}

/** A thread's status as rows show it: label, icon and color. Null when there is nothing to show. */
export function resolveThreadStatusPresentation(
  gt: ReturnType<typeof useGT>,
  input: {
    readonly status: ThreadListStatus;
    /** The thread works on an active goal. */
    readonly goal: boolean;
    readonly woke: boolean;
    readonly unread: boolean;
  },
): SidebarTopStatus | null {
  return input.status === "preparing" || input.status === "working"
    ? {
        label:
          input.status === "preparing"
            ? gt`Setting up`
            : input.goal
              ? gt({ context: "thread status: working on a goal" })`Goal`
              : gt({ context: "thread status" })`Working`,
        icon: "working",
        className: "text-info-foreground",
      }
    : input.status === "waiting"
      ? {
          label: gt({ context: "thread status" })`Waiting`,
          icon: "waiting",
          className: "text-muted-foreground",
        }
      : input.status === "approval"
        ? {
            label: gt({ context: "thread status: needs approval" })`Approval`,
            icon: "approval",
            className: "text-destructive font-semibold",
          }
        : input.status === "input"
          ? {
              label: gt({ context: "thread status: needs user input" })`Input`,
              icon: "input",
              className: "text-indigo-600 dark:text-indigo-300",
            }
          : input.status === "action"
            ? {
                label: gt({
                  context:
                    "thread status: the agent waits until the user does something outside the thread",
                })`Needs you`,
                icon: "action",
                className: "text-indigo-600 dark:text-indigo-300",
              }
            : input.status === "request"
              ? {
                  label: gt({ context: "thread status: guest request" })`Request`,
                  icon: "request",
                  className: "text-guest-foreground",
                }
              : input.status === "limited"
                ? {
                    label: gt({ context: "thread status: usage limited" })`Limited`,
                    icon: "failed",
                    className: "text-warning-foreground",
                  }
                : input.status === "failed"
                  ? {
                      label: gt({ context: "thread status" })`Failed`,
                      icon: "failed",
                      className: "text-error-foreground",
                    }
                  : input.woke
                    ? {
                        label: gt({ context: "thread status: woke from snooze" })`Woke`,
                        icon: "woke",
                        className: "text-info-foreground",
                      }
                    : input.unread
                      ? {
                          label: gt({ context: "thread status" })`Done`,
                          icon: "done",
                          className: "text-success-foreground",
                        }
                      : null;
}

/** Resolves a thread row's status and top-right badge; null `topStatus` leaves the slot to time. */
export function resolveSidebarThreadStatus(
  thread: SidebarThreadSummary,
  lastVisitedAt: string | undefined,
  wokeAt: string | null,
  gt: ReturnType<typeof useGT>,
) {
  const isUnread = hasUnseenCompletion({ ...thread, lastVisitedAt });
  const status = resolveThreadListRowStatus({ ...thread, lastVisitedAt });
  const wokeAtDate = wokeAt === null ? null : parseTimestampDate(wokeAt);
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
  const topStatus =
    status === "connecting" || status === "reconnecting" || status === "offline"
      ? {
          label:
            status === "connecting"
              ? gt`Connecting`
              : status === "reconnecting"
                ? gt`Reconnecting`
                : gt`Offline`,
          icon: "connection" as const,
          className: "text-muted-foreground",
        }
      : resolveThreadStatusPresentation(gt, {
          status,
          goal: thread.goal?.status === "active",
          woke: isWoke,
          unread: isUnread,
        });
  return { status, topStatus, isWoke, isUnread };
}

export function ThreadJobProgressLeaf(props: {
  readonly environmentId: EnvironmentId;
  readonly jobId: string;
}) {
  const pct = useJobProgressPercent(props.environmentId, props.jobId);
  if (pct === null) return null;
  return <span className="shrink-0 tabular-nums">{`${pct}%`}</span>;
}

export function SnoozeMenuButton(props: {
  prepare: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnooze: (preset: Pick<SnoozePreset, "snoozedUntil">) => void;
  timestampFormat: TimestampFormat;
  environmentId: EnvironmentId;
  /** Set while the thread shows Woke: the button turns into the Woke alarm and the menu leads with Dismiss. */
  onDismissWoke: (() => void) | null;
}) {
  const { open, onOpenChange, onSnooze, timestampFormat, environmentId, onDismissWoke } = props;
  const gt = useGT();
  const messages = useMessages();
  // Keep a native tab stop in every row. A reverse Tab or direct focus can
  // land on the button before the row has ever been hovered or focused.
  const transferFocus = useRef(false);
  const ready = props.prepare || open;
  // Attach only to the prepared trigger so cold rows need no layout effect.
  const restoreFocus = (button: HTMLButtonElement | null) => {
    if (!button || !transferFocus.current) return;
    transferFocus.current = false;
    const doc = button.ownerDocument;
    if (!doc.activeElement || doc.activeElement === doc.body) {
      button.focus({ preventScroll: true });
    }
  };
  const button = (
    <button
      type="button"
      ref={ready ? restoreFocus : undefined}
      {...(!ready && {
        "aria-haspopup": "menu" as const,
        "aria-expanded": false,
        onFocus: (event: ReactFocusEvent<HTMLButtonElement>) => {
          const node = event.currentTarget;
          transferFocus.current = node.ownerDocument.activeElement === node;
        },
        onBlur: () => {
          transferFocus.current = false;
        },
        // A press can arrive before pointerover commits. Keep touch taps on
        // the native button through click, without opening on a scroll gesture.
        onPointerDown: (event: ReactPointerEvent) => {
          if (event.pointerType === "touch" || event.button !== 0 || !event.isPrimary) return;
          // Replacing this button can retarget the compatibility mousedown to the
          // row, which dismisses the menu we just opened.
          event.preventDefault();
          event.stopPropagation();
          onOpenChange(true);
        },
        onMouseDown: (event: ReactMouseEvent) => event.preventDefault(),
      })}
      aria-label={onDismissWoke ? gt`Woke from snooze` : gt`Snooze thread`}
      onClick={(event) => {
        event.stopPropagation();
        if (!ready) onOpenChange(true);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        "inline-flex h-full cursor-pointer items-center gap-0.5 rounded-md bg-transparent px-1.5 text-xs",
        onDismissWoke ? "text-info-foreground" : "text-muted-foreground hover:text-foreground",
      )}
    />
  );
  const trigger = (
    <SharedTooltipTrigger
      render={ready ? <MenuTrigger render={button} /> : button}
      label={onDismissWoke ? gt`Woke from snooze` : <T>Snooze thread</T>}
    >
      {onDismissWoke ? (
        <AlarmClockFilledIcon className="size-3" />
      ) : (
        <ClockIcon className="size-3" />
      )}
    </SharedTooltipTrigger>
  );
  if (!ready) return trigger;
  const presets = open
    ? // oxlint-disable-next-line react/purity -- Presets are resolved only while the menu is open, so each opening reads a fresh time.
      resolveSnoozePresets(new Date(), timestampFormat, environmentId, messages)
    : [];
  return (
    <Menu open={open} onOpenChange={onOpenChange}>
      {trigger}
      <MenuPopup side="bottom" align="end">
        {onDismissWoke ? (
          <>
            <MenuItem
              onClick={(event) => {
                event.stopPropagation();
                onDismissWoke();
              }}
            >
              <T>Dismiss Woke notification</T>
            </MenuItem>
            <MenuSeparator />
          </>
        ) : null}
        {presets.map((preset) => (
          <MenuItem
            key={preset.id}
            onClick={(event) => {
              event.stopPropagation();
              const picked = pickSnoozePreset(
                presets,
                preset.id,
                timestampFormat,
                environmentId,
                messages,
              );
              if (picked) onSnooze(picked);
            }}
          >
            {preset.label}
            <MenuItemDetail>{preset.whenLabel}</MenuItemDetail>
          </MenuItem>
        ))}
        {presets.length > 0 ? <MenuSeparator /> : null}
        <MenuItem
          onClick={async (event) => {
            event.stopPropagation();
            const choice = await requestCustomSnooze();
            if (choice) onSnooze(choice);
          }}
        >
          <T>Custom…</T>
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

// Mounted only while renaming, so each rename starts uncommitted.
export function ThreadRenameInput(props: {
  title: string;
  onTitleChange: (title: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  className?: string | undefined;
}) {
  // Enter and Escape blur the input before or as it unmounts; that blur must not commit again.
  const settledRef = useRef(false);
  const gt = useGT();
  // The narrow sidebar's sheet takes focus when a focused input is removed, so move it to the row
  // first. The row's details card stays off until the rename closes; there it would cover the next
  // row. In the wide sidebar, sidebarTree restores focus.
  const settle = (input: HTMLInputElement) => {
    settledRef.current = true;
    input
      .closest<HTMLElement>('[data-mobile="true"] [data-sidebar-row]')
      ?.focus({ preventScroll: true });
  };
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settle(event.currentTarget);
      props.onCommit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      settle(event.currentTarget);
      props.onCancel();
    }
  };
  return (
    <input
      autoFocus
      value={props.title}
      dir="auto"
      aria-label={gt`Thread title`}
      onChange={(event) => props.onTitleChange(event.target.value)}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) props.onCommit();
      }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      className={cn(
        "min-w-0 flex-1 rounded-sm bg-card px-1 text-sm font-medium text-card-foreground outline-none ring-1 ring-inset ring-input focus:ring-foreground",
        props.className,
      )}
    />
  );
}

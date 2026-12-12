import { AlarmClockIcon, AlarmClockOffIcon, CheckIcon, Undo2Icon } from "lucide-react";
import { T, useGT } from "gt-react";
import { cn } from "~/lib/utils";
import { ProjectFavicon } from "../ProjectFavicon";
import { ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarWokeButton } from "./SidebarThreadRowBadges";
import {
  DIMMED_PROJECT_ICON_CLASS_NAME,
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
  SnoozeMenuButton,
  ThreadJobProgressLeaf,
  TopStatusIcon,
} from "./SidebarThreadRowControls";
import type { SidebarThreadRowLines } from "./SidebarThreadRowLines";
import type { SidebarThreadRowProps } from "./SidebarThreadRowModel";
import { PendingSyncLabel, RelativeTimeLabel } from "./SidebarThreadRowTooltip";
import type { SidebarThreadRowState } from "./useSidebarThreadRowState";

const HOVER_CONTROL_CLASS_NAME =
  "pointer-events-none absolute inset-y-0 right-0 -mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100";

export function SidebarThreadRowCompact({
  props,
  state,
  lines,
  rowRef,
}: {
  props: SidebarThreadRowProps;
  state: SidebarThreadRowState;
  lines: SidebarThreadRowLines;
  rowRef: (row: HTMLElement | null) => (() => void) | undefined;
}) {
  const gt = useGT();
  const { thread, variant, variantAction } = props;
  const { topStatus, isWoke, snoozeMenuOpen, showSnoozeButton, jumpHintLabel } = state;
  const sortable = props.sortable;
  const outline = variant === "outline";
  const multiline = variant === "folder-multiline" || outline;
  const inFolder = variant === "folder" || multiline;
  const isWokeStatus = topStatus?.icon === "woke";
  // content-visibility clips a box's contents to that box, and an outline row's connector crosses
  // the 1px gap above the row. So an outline row skips its surface, not the whole item. The hint
  // sizes the content box, so the surface's hint leaves out its own block padding.
  const skipOffscreenClassName = cn(
    "[content-visibility:auto]",
    lines.metaLine !== null && multiline
      ? outline
        ? "[contain-intrinsic-size:auto_--spacing(10.5)]"
        : "[contain-intrinsic-size:auto_--spacing(13.5)]"
      : outline
        ? "[contain-intrinsic-size:auto_--spacing(6)]"
        : "[contain-intrinsic-size:auto_--spacing(9)]",
  );
  // Outline rows show no time, so the hover controls take their own room instead of covering
  // the traits at the end of the line.
  const controlsTakeRoom = outline && "group-any-hover/sidebar-row:static";
  return (
    <li
      data-thread-item={state.threadKey}
      data-sidebar-section={props.section}
      {...state.sortableRootProps}
      {...(state.fileDropHandlers ?? {})}
      className={cn(
        "list-none",
        !outline && skipOffscreenClassName,
        sortable?.isDragging && "relative z-20",
        props.followsGroupDrag && "z-20 bg-sidebar",
        // A dragged row sits at the depth the drop gives it.
        (props.dragInGroup ?? outline) && "ps-5",
        outline && "relative",
      )}
    >
      {outline && props.dragInGroup !== false ? (
        // One opacity group: the rail and the branch share pixels where they meet, and two
        // translucent lines add up there. It ends at the row surface.
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute start-3 -top-px bottom-0 w-2",
            "text-sidebar-foreground",
            props.activeGroup ? "opacity-40" : "opacity-20",
          )}
        >
          {props.lastInGroup ? null : (
            <span className="absolute inset-y-0 start-0 w-px bg-current" />
          )}
          {/* Meets the middle of the title line at any interface font size. */}
          <span className="absolute start-0 top-0 h-[calc(--spacing(4.5)+1px)] w-full rounded-es border-s border-b border-current" />
        </span>
      ) : null}
      <ThreadHoverCardTrigger
        card={lines.detailsTooltip}
        disabled={props.isRenaming || snoozeMenuOpen || sortable?.isDragging || props.preview}
        render={
          <div
            ref={rowRef}
            role="button"
            tabIndex={0}
            data-sidebar-row={state.threadKey}
            data-sidebar-parent={props.navigationParent}
            aria-label={state.accessibility.label}
            aria-current={state.accessibility.current}
            data-testid={
              outline ? "sidebar-row-outline" : inFolder ? "sidebar-row-folder" : "sidebar-row-slim"
            }
            aria-busy={state.isRegeneratingTitle || undefined}
            className={cn(
              state.rowSurfaceClassName,
              outline && skipOffscreenClassName,
              multiline
                ? "flex flex-col justify-center px-2.5 py-1.5"
                : "flex h-9 items-center gap-2.5 px-2.5",
              // Lines titles up with the folder name, past its chevron and icon.
              outline ? "ps-3" : inFolder && "ps-9",
            )}
            onClick={state.handleClick}
            onPointerEnter={state.intentPrefetch.onPointerEnter}
            onPointerLeave={state.intentPrefetch.onPointerLeave}
            onPointerDown={state.intentPrefetch.onPointerDown}
            onDoubleClick={state.handleDoubleClick}
            onKeyDown={state.handleKeyDown}
            onContextMenu={state.handleContextMenu}
          />
        }
      >
        {/* `contents` keeps one-line rows a single flex row. */}
        <div className={multiline ? "flex h-6 min-w-0 items-center gap-2.5" : "contents"}>
          {inFolder ? null : (
            <span
              className={cn(
                "flex shrink-0 items-center transition-opacity",
                (!props.isActive || variantAction === "unsettle") && DIMMED_PROJECT_ICON_CLASS_NAME,
              )}
            >
              {props.project ? (
                <ProjectFavicon
                  project={props.project}
                  fallbackProjects={props.projectIconFallbacks ?? []}
                  className="size-4"
                />
              ) : null}
            </span>
          )}
          {outline ? lines.projectFavicon : null}
          {lines.draftIndicator}
          {lines.title}
          {outline ? (
            // The title keeps most of the line: a long machine name truncates first.
            <span className="flex max-w-[40%] min-w-0 items-center gap-1.5">
              {lines.titleLineItems}
            </span>
          ) : multiline ? (
            lines.titleLineItems
          ) : null}
          {lines.grantKeyBadge}
          {lines.pinIndicator}
          {lines.hostPressureIcon}
          {multiline || !lines.shows("terminals") ? null : lines.terminalStatusIcon}
          {multiline || !lines.shows("issues") ? null : lines.issueBadge}
          {lines.regeneratingStatus}
          {sortable?.isDragging ? (
            lines.dragDestination
          ) : (
            <span
              className={cn(
                "relative ml-auto flex h-6 shrink-0 items-center justify-end",
                !outline && "min-w-8",
                props.sweepAction !== null && "hidden",
                jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
              )}
            >
              <span
                className={cn(
                  "inline-flex justify-end tabular-nums text-secondary-label transition-opacity",
                  !isWoke && "group-any-hover/sidebar-row:opacity-0",
                  // Snooze and Settle are wider than the time, so they take its place instead of
                  // covering the title. Hidden, it must not take their clicks.
                  ((variantAction === "settle" && showSnoozeButton) || outline) &&
                    !isWoke &&
                    "group-any-hover/sidebar-row:pointer-events-none group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0",
                  // The open menu takes the row's hover, so it holds the label where hover put it.
                  // A Woke label stays in the layout, or the buttons slide from under the pointer.
                  snoozeMenuOpen && !isWoke && "pointer-events-none absolute right-0 opacity-0",
                )}
              >
                {state.pendingSync ? (
                  <span className="text-xs">
                    <PendingSyncLabel />
                  </span>
                ) : variantAction === "unsnooze" && props.snoozeWakeLabelText !== null ? (
                  <span className="inline-flex items-center gap-1 text-xs text-info-foreground tabular-nums">
                    {/* The clock tells a wake time from an age at a glance. */}
                    <AlarmClockIcon aria-hidden className="size-3" />
                    {props.snoozeWakeLabelText}
                  </span>
                ) : (inFolder ? isWokeStatus : isWoke) ? (
                  <SidebarWokeButton
                    className="text-xs text-warning-foreground"
                    iconClassName="size-3"
                    label={<T context="thread status: woke from snooze">Woke</T>}
                    onClick={state.handleAcknowledgeWokeClick}
                  />
                ) : inFolder && topStatus ? (
                  // Folder rows have no status line, so the status takes the time slot.
                  // Outline rows keep the room for the title and show the icon alone.
                  // Kept bounded so a status label can never crush the flex-1 thread title.
                  <span
                    className={cn(
                      "inline-flex max-w-28 min-w-0 items-center gap-1 text-xs font-medium",
                      topStatus.className,
                    )}
                  >
                    <TopStatusIcon icon={topStatus.icon} className="size-3" />
                    {outline ? null : <span className="truncate">{topStatus.label}</span>}
                    {!outline && topStatus.icon === "job" && state.jobStatus?.hasProgress ? (
                      <ThreadJobProgressLeaf
                        environmentId={thread.environmentId}
                        jobId={state.jobStatus.jobId}
                      />
                    ) : null}
                  </span>
                ) : outline ? null : (
                  <span className="text-xs">
                    <RelativeTimeLabel timestamp={lines.rowTimestamp} />
                  </span>
                )}
              </span>
              {variantAction === "unsnooze" ? (
                !props.snoozeSupported ? null : (
                  <button
                    type="button"
                    aria-label={gt`Wake thread now`}
                    onClick={state.handleUnsnoozeClick}
                    onPointerDown={state.handleActionPointerDown}
                    className={cn(
                      HOVER_CONTROL_CLASS_NAME,
                      isWoke && "group-any-hover/sidebar-row:static",
                      controlsTakeRoom,
                    )}
                  >
                    <AlarmClockOffIcon className="mb-px size-3" />
                  </button>
                )
              ) : !props.settlementSupported &&
                (variantAction === "unsettle" || !showSnoozeButton) ? null : variantAction ===
                "unsettle" ? (
                <SharedTooltipTrigger
                  side="right"
                  render={
                    <button
                      type="button"
                      aria-label={gt`Un-settle thread`}
                      onClick={state.handleUnsettleClick}
                      onPointerDown={state.handleActionPointerDown}
                      className={cn(
                        HOVER_CONTROL_CLASS_NAME,
                        isWoke && "group-any-hover/sidebar-row:static",
                        controlsTakeRoom,
                      )}
                    />
                  }
                  label={
                    <>
                      <T>Un-settle thread</T>
                    </>
                  }
                >
                  <Undo2Icon className="mb-px size-3.5" />
                </SharedTooltipTrigger>
              ) : (
                <span
                  className={cn(
                    "pointer-events-none absolute inset-y-0 right-0 -mr-2 flex items-stretch self-stretch opacity-0 transition-opacity has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:opacity-100",
                    (isWoke || showSnoozeButton) && "group-any-hover/sidebar-row:static",
                    controlsTakeRoom,
                    showSnoozeButton && "has-[:focus-visible]:static",
                    snoozeMenuOpen && "pointer-events-auto static opacity-100",
                  )}
                >
                  {showSnoozeButton ? (
                    <SnoozeMenuButton
                      open={snoozeMenuOpen}
                      onOpenChange={state.setSnoozeMenuOpen}
                      onSnooze={state.handleSnoozePreset}
                      timestampFormat={props.timestampFormat}
                      environmentId={thread.environmentId}
                    />
                  ) : null}
                  {props.settlementSupported ? (
                    <SharedTooltipTrigger
                      side="right"
                      render={
                        <button
                          type="button"
                          aria-label={gt`Settle thread`}
                          onClick={state.handleSettleClick}
                          onPointerDown={state.handleActionPointerDown}
                          className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-2 text-xs text-muted-foreground hover:text-foreground"
                        />
                      }
                      label={
                        <>
                          <T>Settle thread</T>
                        </>
                      }
                    >
                      <CheckIcon className="size-3" />
                    </SharedTooltipTrigger>
                  ) : null}
                </span>
              )}
              {jumpHintLabel ? <JumpHintBadge label={jumpHintLabel} /> : null}
            </span>
          )}
          {props.sweepAction !== null ? lines.dragDestination : null}
        </div>
        {multiline ? lines.metaLine : null}
      </ThreadHoverCardTrigger>
    </li>
  );
}

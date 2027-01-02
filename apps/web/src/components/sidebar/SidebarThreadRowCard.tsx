import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import { CheckIcon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import type { CSSProperties } from "react";
import { cn } from "~/lib/utils";
import { ThreadHoverCardTrigger } from "../ThreadHoverCard";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  JUMP_HINT_SLOT_CLASS_NAME,
  JumpHintBadge,
  LINE_BADGE_ROOM_CLASS_NAME,
  SnoozeMenuButton,
} from "./SidebarThreadRowControls";
import type { SidebarThreadRowLines } from "./SidebarThreadRowLines";
import type { SidebarThreadRowProps } from "./SidebarThreadRowModel";
import { RelativeTimeLabel } from "./SidebarThreadRowTooltip";
import type { SidebarThreadRowState } from "./useSidebarThreadRowState";

export function SidebarThreadRowCard({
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
  const { thread } = props;
  const { snoozeMenuOpen, jumpHintLabel, hasStatusSlotControls } = state;
  const sortable = props.sortable;
  const { titleWraps, titleLine, titleGrows } = lines;
  return (
    <li
      data-thread-item={state.threadKey}
      data-sidebar-section={props.section}
      {...state.sortableRootProps}
      {...(state.fileDropHandlers ?? {})}
      // The hints are the rendered heights inside py-0.5. Revealing the open thread measures rows
      // that have not rendered yet, so a hint off by a pixel lands it a pixel short per row above.
      className={cn(
        "list-none py-0.5 [content-visibility:auto]",
        state.isCaptainCard && "relative isolate pb-3",
        sortable?.isDragging && "relative z-20",
        props.dragInGroup && "ps-5",
      )}
      style={{ ...state.sortableRootProps.style, containIntrinsicSize: `auto ${lines.cardHeight}` }}
    >
      {state.isCaptainCard ? (
        // The threads it runs, tucked under its card: more is in here, and it opens from here.
        <>
          <span
            aria-hidden
            className="absolute inset-x-3.5 bottom-1 -z-1 h-4 rounded-b-lg border border-sidebar-foreground/10 bg-sidebar opacity-70"
          />
          <span
            aria-hidden
            className="absolute inset-x-1.5 bottom-2 -z-1 h-4 rounded-b-lg border border-sidebar-foreground/10 bg-sidebar"
          />
        </>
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
            data-testid="sidebar-row-card"
            aria-busy={state.isRegeneratingTitle || undefined}
            className={state.rowSurfaceClassName}
            onClick={state.handleClick}
            onFocusCapture={state.prepareSnooze}
            onPointerOverCapture={state.prepareSnooze}
            onPointerEnter={state.intentPrefetch.onPointerEnter}
            onPointerLeave={state.intentPrefetch.onPointerLeave}
            onPointerDown={state.intentPrefetch.onPointerDown}
            onDoubleClick={state.handleDoubleClick}
            onKeyDown={state.handleKeyDown}
            onContextMenu={state.handleContextMenu}
          />
        }
      >
        {/* Set through a class, not an inline height: without app CSS (browser tests), the
            unstyled contents would overflow a fixed height onto the next card. */}
        <div
          className={cn(
            "relative z-10 px-(--sidebar-row-content-inset) py-(--sidebar-content-inset)",
            titleGrows ? "min-h-(--sidebar-card-height)" : "h-(--sidebar-card-height)",
          )}
          style={{ "--sidebar-card-height": lines.cardHeight } as CSSProperties}
        >
          <div
            className={cn(
              "flex min-w-0 gap-1.5",
              titleWraps && titleLine === "top" ? "h-10 items-start" : "h-5 items-center",
            )}
          >
            {/* Clipped, so a crowded line cannot push the status slot and its hover controls out of
                the card. */}
            <div
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1.5 overflow-x-clip",
                LINE_BADGE_ROOM_CLASS_NAME,
              )}
            >
              {lines.draftIndicator}
              {lines.topLeading}
              {/* Left of the status slot, the pin would slide when hover swaps the
                  label for the wider row controls. */}
              {lines.grantKeyBadge}
              {lines.pinIndicator}
              {lines.hostPressureIcon}
              {lines.topRest}
            </div>
            {sortable?.isDragging ? (
              lines.dragDestination
            ) : (
              <span
                className={cn(
                  "group/sidebar-status-slot relative ml-auto flex h-5 shrink-0 items-stretch justify-end text-xs",
                  props.sweepAction !== null && "hidden",
                  jumpHintLabel && JUMP_HINT_SLOT_CLASS_NAME,
                )}
              >
                <span
                  className={cn(
                    // With no controls to swap in, the label stays put and hover cannot reflow the title.
                    !hasStatusSlotControls
                      ? undefined
                      : cn(
                          "pointer-events-none group-has-[:focus-visible]/sidebar-status-slot:absolute group-has-[:focus-visible]/sidebar-status-slot:right-0 group-has-[:focus-visible]/sidebar-status-slot:opacity-0 group-any-hover/sidebar-row:absolute group-any-hover/sidebar-row:right-0 group-any-hover/sidebar-row:opacity-0",
                          // The open menu takes the row's hover, so it holds the label where hover
                          // put it.
                          snoozeMenuOpen && "absolute right-0 opacity-0",
                        ),
                    "flex items-center self-center justify-self-end tabular-nums text-secondary-label",
                  )}
                >
                  {lines.statusInSlot && lines.statusNode !== null ? (
                    lines.statusNode
                  ) : lines.timeInStatusSlot ? (
                    <RelativeTimeLabel timestamp={resolveThreadActivityTimestamp(thread)} />
                  ) : null}
                </span>
                {hasStatusSlotControls ? (
                  <span
                    className={cn(
                      // Mouse clicks leave Settle focused; focus-within would pin controls over
                      // the status label after the pointer leaves. Use focus-visible instead.
                      "pointer-events-none absolute inset-y-0 right-0 flex items-stretch opacity-0 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:static has-[:focus-visible]:opacity-100 group-any-hover/sidebar-row:pointer-events-auto group-any-hover/sidebar-row:static group-any-hover/sidebar-row:opacity-100",
                      snoozeMenuOpen && "pointer-events-auto static opacity-100",
                    )}
                  >
                    {state.hasUnsentDraft ? (
                      <SharedTooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-label={gt`Discard draft`}
                            onClick={state.handleDiscardDraftClick}
                            className="inline-flex cursor-pointer items-center rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                          />
                        }
                        label={
                          <>
                            <T>Discard draft</T>
                          </>
                        }
                      >
                        <XIcon className="size-3.5" />
                      </SharedTooltipTrigger>
                    ) : null}
                    {state.showSnoozeButton ? (
                      <SnoozeMenuButton
                        prepare={state.snoozePrepared}
                        open={snoozeMenuOpen}
                        onOpenChange={state.handleSnoozeOpenChange}
                        onSnooze={state.handleSnoozePreset}
                        timestampFormat={props.timestampFormat}
                        environmentId={thread.environmentId}
                        onDismissWoke={state.handleDismissWoke}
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
                            className="-mr-1 inline-flex cursor-pointer items-center gap-1 rounded-md bg-transparent px-1.5 text-xs text-muted-foreground hover:text-foreground"
                          />
                        }
                        label={
                          <>
                            <T>Settle thread</T>
                          </>
                        }
                      >
                        <CheckIcon className="size-3.5" />
                        <T>Settle</T>
                      </SharedTooltipTrigger>
                    ) : null}
                  </span>
                ) : null}
                {jumpHintLabel ? <JumpHintBadge label={jumpHintLabel} /> : null}
              </span>
            )}
            {props.sweepAction !== null ? lines.dragDestination : null}
          </div>
          {lines.captainLineNode}
          {lines.middleFolds ? null : (
            <div
              className={cn(
                "mt-1 flex min-w-0 gap-1.5 overflow-x-clip",
                LINE_BADGE_ROOM_CLASS_NAME,
                titleWraps && titleLine === "middle"
                  ? titleGrows
                    ? "min-h-5 items-start"
                    : "h-10 items-start"
                  : "h-5 items-center",
              )}
            >
              {lines.titleLineItems}
            </div>
          )}
          {lines.metaLine}
        </div>
      </ThreadHoverCardTrigger>
    </li>
  );
}

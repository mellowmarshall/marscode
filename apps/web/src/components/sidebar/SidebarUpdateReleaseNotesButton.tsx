import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { useGT } from "gt-react";
import { type ReactNode, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { cn } from "../../lib/utils";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  handleSidebarUpdateReleaseNotesPopoverOpenChange,
  openSidebarUpdateReleaseNotesPopoverOnForwardTab,
} from "./SidebarUpdatePill.logic";
import { SidebarUpdateReleaseNotes } from "./SidebarUpdateReleaseNotes";

interface SidebarUpdateReleaseNotesButtonProps {
  readonly state: DesktopUpdateState | null;
  readonly statusIcon: ReactNode;
  readonly tooltip: string;
  readonly idleTooltip: { readonly title: string; readonly detail: string | null } | null;
  readonly disabled: boolean;
  readonly isInteractionDisabled: boolean;
  readonly showUpdateDetails: boolean;
  readonly showUpdateIconState: boolean;
  readonly showReleaseNotesPopover: boolean;
  readonly releaseNotesOpen: boolean;
  readonly onReleaseNotesOpenChange: (open: boolean) => void;
  readonly onClick: () => void;
}

export function SidebarUpdateReleaseNotesButton({
  state,
  statusIcon,
  tooltip,
  idleTooltip,
  disabled,
  isInteractionDisabled,
  showUpdateDetails,
  showUpdateIconState,
  showReleaseNotesPopover,
  releaseNotesOpen,
  onReleaseNotesOpenChange,
  onClick,
}: SidebarUpdateReleaseNotesButtonProps) {
  const gt = useGT();
  const [releaseNotesPopoverHandle] = useState(() => PopoverCreateHandle());
  const suppressReleaseNotesFocusOpen = useRef(false);
  const releaseNotesPopupRef = useRef<HTMLDivElement>(null);
  const releaseNotesTriggerId = useId();
  const [releaseNotesTriggerFocusVisible, setReleaseNotesTriggerFocusVisible] = useState(false);
  const [releaseNotesShownBefore, setReleaseNotesShownBefore] = useState(showReleaseNotesPopover);
  if (releaseNotesShownBefore !== showReleaseNotesPopover) {
    setReleaseNotesShownBefore(showReleaseNotesPopover);
    onReleaseNotesOpenChange(showReleaseNotesPopover && releaseNotesTriggerFocusVisible);
  }

  const updateButton = (
    <button
      type="button"
      aria-label={
        idleTooltip?.detail ? gt`${{ tooltip }}: ${{ detail: idleTooltip.detail }}` : tooltip
      }
      aria-disabled={isInteractionDisabled || undefined}
      className={cn(
        "inline-flex size-8 items-center justify-center rounded-full outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
        isInteractionDisabled ? "cursor-not-allowed" : "cursor-pointer",
        showUpdateIconState
          ? cn(
              "bg-sidebar-control-surface text-sidebar-foreground",
              !isInteractionDisabled && "hover:bg-sidebar-row-hover",
            )
          : cn(
              "text-(--sidebar-icon-color)",
              !isInteractionDisabled && "hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
            ),
        disabled && !showUpdateIconState && "opacity-60",
      )}
      onClick={onClick}
      onBlur={() => {
        suppressReleaseNotesFocusOpen.current = false;
        setReleaseNotesTriggerFocusVisible(false);
      }}
      onFocus={(event) => {
        const focusVisible = event.currentTarget.matches(":focus-visible");
        setReleaseNotesTriggerFocusVisible(focusVisible);
        if (!showReleaseNotesPopover || !focusVisible) return;
        if (suppressReleaseNotesFocusOpen.current) {
          suppressReleaseNotesFocusOpen.current = false;
          return;
        }
        flushSync(() => releaseNotesPopoverHandle.open(releaseNotesTriggerId));
      }}
      onKeyDown={(event) => {
        if (!showReleaseNotesPopover) return;
        openSidebarUpdateReleaseNotesPopoverOnForwardTab(
          event,
          releaseNotesPopoverHandle,
          releaseNotesTriggerId,
        );
      }}
    >
      {statusIcon}
    </button>
  );

  return (
    <Popover
      handle={releaseNotesPopoverHandle}
      open={releaseNotesOpen && showReleaseNotesPopover}
      triggerId={releaseNotesTriggerId}
      onOpenChange={(open, details) => {
        if (open && !showReleaseNotesPopover) {
          details.cancel();
          return;
        }
        handleSidebarUpdateReleaseNotesPopoverOpenChange(open, details);
        if (!details.isCanceled) onReleaseNotesOpenChange(open);
      }}
    >
      <Tooltip disabled={showReleaseNotesPopover}>
        <TooltipTrigger
          id={releaseNotesTriggerId}
          render={
            <PopoverTrigger
              {...(!showReleaseNotesPopover
                ? {
                    "aria-controls": undefined,
                    "aria-expanded": undefined,
                    "aria-haspopup": undefined,
                  }
                : {})}
              closeDelay={150}
              handle={releaseNotesPopoverHandle}
              id={releaseNotesTriggerId}
              openOnHover={showReleaseNotesPopover}
              render={updateButton}
            />
          }
        />
        {!showReleaseNotesPopover ? (
          <TooltipPopup align="center" side="top" variant={showUpdateDetails ? "glass" : "default"}>
            {idleTooltip?.detail ? (
              <div className="text-left">
                <div className="font-medium">{idleTooltip.title}</div>
                <div className="text-muted-foreground">{idleTooltip.detail}</div>
              </div>
            ) : (
              <span className="whitespace-pre-line">{tooltip}</span>
            )}
          </TooltipPopup>
        ) : null}
      </Tooltip>
      {showReleaseNotesPopover && state ? (
        <PopoverPopup
          align="center"
          aria-label={gt`Update release notes`}
          initialFocus={false}
          onKeyDownCapture={(event) => {
            if (
              event.key === "Escape" &&
              releaseNotesPopupRef.current?.contains(document.activeElement)
            ) {
              suppressReleaseNotesFocusOpen.current = true;
            }
          }}
          ref={releaseNotesPopupRef}
          side="top"
          tooltipStyle
        >
          <SidebarUpdateReleaseNotes shell={window.desktopBridge} state={state} />
        </PopoverPopup>
      ) : null}
    </Popover>
  );
}

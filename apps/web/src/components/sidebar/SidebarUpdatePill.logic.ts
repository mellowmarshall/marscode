import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import type { ComponentProps } from "react";
import { flushSync } from "react-dom";

import { canCheckForUpdate, resolveDesktopUpdateButtonAction } from "../desktopUpdate.logic";
import type { Popover, PopoverCreateHandle } from "../ui/popover";
import type { DesktopUpdateStatusIconState } from "./DesktopUpdateStatusIcon";
import type { UpdateEverythingRun } from "./updateEverything.logic";

type SidebarUpdatePopoverChangeDetails = Parameters<
  NonNullable<ComponentProps<typeof Popover>["onOpenChange"]>
>[1];
type SidebarUpdatePopoverHandle = ReturnType<typeof PopoverCreateHandle>;

export function shouldUseSidebarUpdateReleaseNotesPopover(
  showUpdateDetails: boolean,
  state: DesktopUpdateState | null,
): boolean {
  return showUpdateDetails && (state?.releaseNotes.length ?? 0) > 0;
}

export function handleSidebarUpdateReleaseNotesPopoverOpenChange(
  _open: boolean,
  details: Pick<SidebarUpdatePopoverChangeDetails, "reason" | "cancel">,
): void {
  if (details.reason === "trigger-press") details.cancel();
}

export function openSidebarUpdateReleaseNotesPopoverOnForwardTab(
  event: { readonly key: string; readonly shiftKey: boolean },
  handle: Pick<SidebarUpdatePopoverHandle, "open">,
  triggerId: string,
): void {
  if (event.key !== "Tab" || event.shiftKey) return;
  flushSync(() => handle.open(triggerId));
}

export function shouldCheckDesktopUpdateOnDialogOpen(
  bridge: Pick<DesktopBridge, "checkForUpdate"> | undefined,
  state: DesktopUpdateState | null,
): bridge is Pick<DesktopBridge, "checkForUpdate"> {
  return Boolean(
    bridge &&
    typeof bridge.checkForUpdate === "function" &&
    state !== null &&
    resolveDesktopUpdateButtonAction(state) === "none" &&
    canCheckForUpdate(state),
  );
}

export function resolveSidebarUpdatePresentation({
  action,
  showsEverything,
  run,
  isDownloading,
  showCheckIcon,
}: {
  readonly action: ReturnType<typeof resolveDesktopUpdateButtonAction>;
  readonly showsEverything: boolean;
  readonly run: UpdateEverythingRun | null;
  readonly isDownloading: boolean;
  readonly showCheckIcon: boolean;
}) {
  const showUpdateDetails = action !== "none" || showsEverything || run !== null || isDownloading;
  const iconStatus: DesktopUpdateStatusIconState = showCheckIcon
    ? "checking"
    : isDownloading
      ? "downloading"
      : run !== null
        ? run.localVersion !== null && action === "install"
          ? "downloaded"
          : "everything"
        : showsEverything
          ? "everything"
          : action === "install"
            ? "downloaded"
            : action === "download"
              ? "available"
              : "idle";

  return {
    iconStatus,
    showUpdateDetails,
    showUpdateIconState: showUpdateDetails && !showCheckIcon,
  } as const;
}

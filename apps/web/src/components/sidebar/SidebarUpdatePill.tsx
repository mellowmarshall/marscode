import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { getMessages, msg, useGT, useMessages } from "gt-react";
import { type ReactNode, useRef, useState } from "react";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  canCheckForUpdate,
  getDesktopUpdateActionError,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDisabledReason,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateIdleTooltip,
  getDesktopUpdateInstallConfirmationMessage,
  installDesktopUpdate,
  isDesktopUpdateButtonDisabled,
  resolveDesktopUpdateButtonAction,
} from "../desktopUpdate.logic";
import { showDesktopUpdateDownloadedToast } from "../desktopUpdate.toast";
import { providerUpdateCheckFailedAtom, useCheckProviderUpdates } from "../ProviderUpdatesAction";
import { SidebarMenuItem } from "../ui/sidebar";
import {
  DesktopUpdateStatusIcon,
  shouldContinueDesktopUpdateCheckAnimation,
  shouldShowDesktopUpdateCheckIcon,
} from "./DesktopUpdateStatusIcon";
import {
  resolveSidebarUpdatePresentation,
  shouldCheckDesktopUpdateOnDialogOpen,
  shouldUseSidebarUpdateReleaseNotesPopover,
} from "./SidebarUpdatePill.logic";
import { ManualUpdateNotice } from "./SidebarUpdateManualNotice";
import { SidebarUpdateReleaseNotes } from "./SidebarUpdateReleaseNotes";
import { SidebarUpdateReleaseNotesButton } from "./SidebarUpdateReleaseNotesButton";
import { SidebarUpdateCapsule } from "./SidebarUpdateCapsule";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";
import type { UpdateRunLocalState } from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  saveUpdateEverythingResult,
  useUpdateEverythingRun,
} from "./updateEverythingRun";
import { type ReportLocalUpdateError, useUpdateEverything } from "./useUpdateEverything";

const toastUpdateError: ReportLocalUpdateError = (title, description) => {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
};

export async function downloadLocalUpdate(
  bridge: DesktopBridge,
  {
    notifyDownloaded,
    reportError = toastUpdateError,
  }: { readonly notifyDownloaded: boolean; readonly reportError?: ReportLocalUpdateError },
): Promise<string | null> {
  try {
    const result = await bridge.downloadUpdate();
    if (result.completed && notifyDownloaded) {
      showDesktopUpdateDownloadedToast(bridge, result.state, await getMessages());
    }
    const actionError = getDesktopUpdateActionError(result);
    if (actionError)
      reportError((await getMessages())(msg("Could not download update")), actionError);
    return result.completed ? getDesktopUpdateDownloadedVersion(result.state) : null;
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not start update download")),
      thrownErrorMessage(error, m) ?? m(msg("An unexpected error occurred.")),
    );
    return null;
  }
}

export async function installLocalUpdate(
  bridge: DesktopBridge,
  expectedVersion: string,
  reportError: ReportLocalUpdateError = toastUpdateError,
): Promise<boolean> {
  try {
    const result = await installDesktopUpdate(bridge, expectedVersion);
    if (result.completed && result.accepted) return true;
    const m = await getMessages();
    const actionError = getDesktopUpdateActionError(result, expectedVersion, m);
    if (actionError) {
      reportError(m(msg("Could not install update")), actionError);
      return false;
    }
    return result.accepted;
  } catch (error) {
    const m = await getMessages();
    reportError(
      m(msg("Could not install update")),
      thrownErrorMessage(error, m) ?? m(msg("Install failed.")),
    );
    return false;
  }
}

export async function confirmAndInstallLocalUpdate(
  bridge: DesktopBridge,
  state: DesktopUpdateState,
) {
  const version = state.downloadedVersion;
  if (!version) return;
  const m = await getMessages();
  try {
    const confirmed = await requestConfirmDialog(
      getDesktopUpdateInstallConfirmationMessage(state, m),
      {
        initialFocus: "confirm",
        details:
          state.releaseNotes.length > 0 ? (
            <section aria-label={m(msg("Update release notes"))} className="border-t pt-3">
              <SidebarUpdateReleaseNotes embedded shell={bridge} state={state} />
            </section>
          ) : null,
      },
    );
    if (!confirmed) return;
  } catch (error) {
    toastUpdateError(
      m(msg("Could not confirm update")),
      thrownErrorMessage(error, m) ?? m(msg("Update confirmation failed.")),
    );
    return;
  }
  await installLocalUpdate(bridge, version);
}
export function SidebarUpdatePill() {
  return <SidebarUpdateControl />;
}

function SidebarUpdateControl() {
  const state = useDesktopUpdateState();
  const gt = useGT();
  const messages = useMessages();
  // The desktop updates this machine, whose policy the primary environment reports.
  const updatesDenial = managedUpdatesDenial(usePrimaryManagedPolicy(), messages);
  const [isActionPending, setIsActionPending] = useState(false);
  const [providerCheck, setProviderCheck] = useState<"button" | "dialog" | null>(null);
  const [isDesktopDialogChecking, setIsDesktopDialogChecking] = useState(false);
  const dialogCheckSeqRef = useRef(0);
  const desktopDialogCheckInFlightRef = useRef(false);
  const isCheckingProviders = providerCheck === "button";
  const [isConfirmingEverything, setIsConfirmingEverything] = useState(false);
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [checkAnimationKey, setCheckAnimationKey] = useState(0);
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const action = state ? resolveDesktopUpdateButtonAction(state) : "none";
  const isDownloading = state?.status === "downloading";
  const localUpdateVersion =
    state && action !== "none" ? getDesktopUpdateDownloadedVersion(state) : null;
  const everything = useUpdateEverything(localUpdateVersion);
  const checkProviderUpdates = useCheckProviderUpdates();
  const providerCheckFailed = useAtomValue(providerUpdateCheckFailedAtom);
  // With nothing else to update, the button still opens the dialog that says why a server is behind.
  const showsRefusalOnly =
    everything.hasRefusedServer && !everything.hasUpdates && action === "none";
  const runsEverything = (everything.hasUpdates || showsRefusalOnly) && !isDownloading;
  // A local update alone still confirms through the dialog when it would leave servers behind.
  const confirmsEverything =
    runsEverything ||
    (localUpdateVersion !== null &&
      !isDownloading &&
      everything.rows.some((row) => row.skipped !== null));
  const run = useUpdateEverythingRun();
  const isRunningEverything = run !== null;
  const suppressButtonCheckIcon = runsEverything || isRunningEverything;
  const updateStatus = state?.enabled ? state.status : undefined;
  const isButtonChecking =
    !suppressButtonCheckIcon && (updateStatus === "checking" || isCheckingProviders);
  const [isCheckAnimationLatched, setIsCheckAnimationLatched] = useState(
    () => !prefersReducedMotion && isButtonChecking,
  );
  const [latchInputs, setLatchInputs] = useState({
    prefersReducedMotion,
    suppressButtonCheckIcon,
    updateStatus,
  });
  if (
    latchInputs.prefersReducedMotion !== prefersReducedMotion ||
    latchInputs.suppressButtonCheckIcon !== suppressButtonCheckIcon ||
    latchInputs.updateStatus !== updateStatus
  ) {
    setLatchInputs({ prefersReducedMotion, suppressButtonCheckIcon, updateStatus });
    if (prefersReducedMotion || suppressButtonCheckIcon) {
      setIsCheckAnimationLatched(false);
    } else if (updateStatus === "checking") {
      setIsCheckAnimationLatched(true);
    }
  }
  const showCheckIcon = shouldShowDesktopUpdateCheckIcon({
    isAnimationLatched: isCheckAnimationLatched,
    isChecking: isButtonChecking,
    prefersReducedMotion,
  });
  const { iconStatus, showUpdateDetails, showUpdateIconState } = resolveSidebarUpdatePresentation({
    action,
    showsEverything: runsEverything,
    run,
    isDownloading,
    showCheckIcon,
  });
  const idleTooltip =
    !showUpdateDetails && !showCheckIcon
      ? getDesktopUpdateIdleTooltip(state, updatesDenial, messages)
      : null;
  const tooltip = runsEverything
    ? showsRefusalOnly
      ? gt`Update available`
      : everything.summary
    : showUpdateDetails
      ? state
        ? getDesktopUpdateButtonTooltip(state, messages)
        : gt`Update available`
      : showCheckIcon
        ? gt`Checking for updates…`
        : (idleTooltip?.title ?? gt`Check for updates`);
  const disabled = showCheckIcon
    ? true
    : runsEverything
      ? false
      : showUpdateDetails
        ? isDesktopUpdateButtonDisabled(state)
        : !canCheckForUpdate(state);
  const isInteractionDisabled = disabled || isActionPending || isRunningEverything;
  const showReleaseNotesPopover =
    !isRunningEverything && shouldUseSidebarUpdateReleaseNotesPopover(showUpdateDetails, state);

  const handleAction = async () => {
    const bridge = window.desktopBridge;
    if (isInteractionDisabled) return;

    if (confirmsEverything) {
      // A screen reader's press can move focus to the dialog without Base UI closing the popover.
      setReleaseNotesOpen(false);
      setIsConfirmingEverything(true);
      const seq = dialogCheckSeqRef.current + 1;
      dialogCheckSeqRef.current = seq;
      setProviderCheck("dialog");
      const checks: Array<Promise<unknown>> = [checkProviderUpdates({ quiet: true })];
      if (
        !desktopDialogCheckInFlightRef.current &&
        shouldCheckDesktopUpdateOnDialogOpen(bridge, state)
      ) {
        desktopDialogCheckInFlightRef.current = true;
        setIsDesktopDialogChecking(true);
        try {
          checks.push(
            Promise.resolve(bridge.checkForUpdate()).finally(() => {
              desktopDialogCheckInFlightRef.current = false;
              setIsDesktopDialogChecking(false);
            }),
          );
        } catch (error) {
          desktopDialogCheckInFlightRef.current = false;
          setIsDesktopDialogChecking(false);
          checks.push(Promise.reject(error));
        }
      }
      void Promise.allSettled(checks).finally(() => {
        if (dialogCheckSeqRef.current === seq) {
          setProviderCheck((current) => (current === "dialog" ? null : current));
        }
      });
      return;
    }

    if (!bridge || !state) return;
    setIsActionPending(true);

    if (action === "download") {
      void downloadLocalUpdate(bridge, { notifyDownloaded: true }).finally(() =>
        setIsActionPending(false),
      );
      return;
    }

    if (action === "install") {
      setReleaseNotesOpen(false);
      void confirmAndInstallLocalUpdate(bridge, state).finally(() => setIsActionPending(false));
      return;
    }

    if (!prefersReducedMotion) {
      setIsCheckAnimationLatched(true);
      setCheckAnimationKey((key) => key + 1);
    }
    const appCheck = bridge
      .checkForUpdate()
      .then((result) => {
        if (result.checked) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not check for updates`,
            description:
              updatesDenial ??
              result.state.message ??
              gt`Automatic updates are not available in this build.`,
          }),
        );
      })
      .catch((error) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not check for updates`,
            description: thrownErrorMessage(error, messages) ?? gt`Update check failed.`,
          }),
        );
      });
    setProviderCheck("button");
    const providersChecked = checkProviderUpdates().finally(() => setProviderCheck(null));
    void Promise.allSettled([appCheck, providersChecked]).then(() => setIsActionPending(false));
  };

  const runEverything = async () => {
    if (!everything.hasUpdates && localUpdateVersion === null) return;
    const bridge = window.desktopBridge;
    setIsConfirmingEverything(false);
    setIsActionPending(true);
    const result = await settlePromise(() =>
      everything.run({
        ...(bridge && action === "download"
          ? {
              downloadLocal: (reportError) =>
                downloadLocalUpdate(bridge, { notifyDownloaded: false, reportError }),
            }
          : {}),
        ...(bridge && action !== "none"
          ? {
              installLocal: (reportError, version) =>
                installLocalUpdate(bridge, version, reportError),
            }
          : {}),
      }),
    );
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update everything`,
          description: thrownErrorMessage(error, messages) ?? gt`An unexpected error occurred.`,
        }),
      );
    }
    setIsActionPending(false);
  };

  const handleCheckAnimationIteration = () => {
    setIsCheckAnimationLatched(
      shouldContinueDesktopUpdateCheckAnimation({
        isChecking: isButtonChecking,
        prefersReducedMotion,
      }),
    );
  };

  const manualVersion =
    state?.status === "manual" && !updatesDenial ? state.availableVersion : null;
  const confirmDialog = (
    <UpdateEverythingDialog
      open={isConfirmingEverything}
      onOpenChange={setIsConfirmingEverything}
      version={everything.version}
      serversOnly={localUpdateVersion === null}
      providerCount={everything.providerCount}
      rows={everything.rows}
      notes={[
        ...(manualVersion
          ? [gt`Update T3 Code to ${{ version: manualVersion }} manually on this machine.`]
          : []),
        ...(everything.uncheckedProvidersNote === null ? [] : [everything.uncheckedProvidersNote]),
      ]}
      releaseNotes={
        localUpdateVersion !== null && state && state.releaseNotes.length > 0 ? (
          <SidebarUpdateReleaseNotes embedded shell={window.desktopBridge} state={state} />
        ) : null
      }
      restarts={everything.restarts}
      confirmDisabled={isDesktopDialogChecking || state?.status === "checking"}
      checking={
        providerCheck === "dialog" || isDesktopDialogChecking || state?.status === "checking"
      }
      onConfirm={() => void runEverything()}
    />
  );

  const canRetryUpdateCheck =
    isElectron &&
    state?.enabled === true &&
    (state.status === "error" || providerCheckFailed) &&
    getDesktopUpdateDisabledReason(state, updatesDenial, messages) === null;

  let control: ReactNode = null;
  if (canRetryUpdateCheck || showUpdateDetails || showCheckIcon) {
    const statusIcon = (
      <DesktopUpdateStatusIcon
        key={showCheckIcon ? checkAnimationKey : iconStatus}
        downloadPercent={state?.downloadPercent ?? null}
        isCheckAnimating={showCheckIcon && !prefersReducedMotion}
        onCheckAnimationIteration={handleCheckAnimationIteration}
        status={iconStatus}
      />
    );

    if (run !== null) {
      const local: UpdateRunLocalState =
        run.localVersion === null
          ? null
          : state?.status === "downloading"
            ? { status: "downloading", percent: state.downloadPercent }
            : { status: "waiting" };
      control = (
        <SidebarMenuItem
          data-sidebar-update=""
          className="@container/sidebar-update ms-auto flex min-w-8 flex-1"
        >
          <SidebarUpdateCapsule
            run={run}
            current={everything.machines}
            local={local}
            icon={statusIcon}
            {...(run.localVersion === null &&
            action === "install" &&
            localUpdateVersion !== null &&
            window.desktopBridge
              ? {
                  onRestart: async () => {
                    saveUpdateEverythingResult({
                      localVersion: localUpdateVersion,
                      updatedServers: 0,
                      updatedProviders: 0,
                      failures: [],
                      restarting: [],
                    });
                    if (!(await installLocalUpdate(window.desktopBridge!, localUpdateVersion))) {
                      clearSavedUpdateEverythingResult();
                    }
                  },
                }
              : {})}
          />
        </SidebarMenuItem>
      );
    } else {
      control = (
        <SidebarMenuItem
          data-sidebar-update=""
          className="ms-auto shrink-0 [[data-sidebar-update]+&]:ms-0"
        >
          <SidebarUpdateReleaseNotesButton
            state={state}
            statusIcon={statusIcon}
            tooltip={tooltip}
            idleTooltip={idleTooltip}
            disabled={disabled}
            isInteractionDisabled={isInteractionDisabled}
            showUpdateDetails={showUpdateDetails}
            showUpdateIconState={showUpdateIconState}
            showReleaseNotesPopover={showReleaseNotesPopover}
            releaseNotesOpen={releaseNotesOpen}
            onReleaseNotesOpenChange={setReleaseNotesOpen}
            onClick={handleAction}
          />
        </SidebarMenuItem>
      );
    }
  }

  return (
    <>
      {manualVersion && state && !run ? (
        <ManualUpdateNotice version={manualVersion} channel={state.channel} />
      ) : null}
      {control}
      {confirmDialog}
    </>
  );
}

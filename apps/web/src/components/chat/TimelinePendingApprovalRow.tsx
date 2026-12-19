import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import type { WorkEntryIconName } from "@t3tools/client-runtime/work-log/entry-icon";
import { msg, T, useMessages, type Msg } from "gt-react";
import { ShieldIcon } from "lucide-react";
import { memo, use } from "react";
import { type PendingApproval } from "../../session-logic";
import { ApprovalCountdown } from "../ApprovalCountdown";
import { ApprovalText } from "./ApprovalText";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { ToolActivityIconView } from "./TimelineToolActivityIcon";
import { TimelineRowCtx } from "./timelineRowContext";
import { WorkLogRow } from "./WorkLog";

const APPROVAL_PRESENTATION = {
  command: {
    icon: "terminal",
    label: msg("Command approval"),
    detailLabel: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": {
    icon: "square-pen",
    label: msg("File change approval"),
    detailLabel: msg("File change"),
  },
  "file-read": { icon: "eye", label: msg("File read approval"), detailLabel: msg("File to read") },
  permission: {
    icon: "wrench",
    label: msg("App permission approval"),
    detailLabel: msg("Permission request"),
  },
  "mcp-elicitation": {
    icon: "hammer",
    label: msg("App access approval"),
    detailLabel: msg("App access request"),
  },
} satisfies Record<
  PendingApproval["requestKind"],
  { icon: WorkEntryIconName; label: string; detailLabel: string | Msg }
>;

/** A pending approval as one card: what is asked, the request itself, then the answers. */
export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
}: {
  approval: PendingApproval;
}) {
  const { respondingRequestIds, canOperateThread, onRespondToApproval, activeThreadEnvironmentId } =
    use(TimelineRowCtx);
  const m = useMessages();
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  const { pushHooks } = approval;
  const label = pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : presentation.label;
  const canRespond = approval.responseCapability === "live";
  const hasTonedActions = approval.options?.some((option) => option.tone !== undefined) === true;
  return (
    <WorkLogRow
      role="group"
      aria-label={m(label)}
      data-v2-item-type="approval_request"
      wrapLabel
      icon={
        <ToolActivityIconView
          icon={undefined}
          fallbackName={presentation.icon}
          className="block size-4 shrink-0 stroke-2 text-icon-muted"
          muted
        />
      }
      label={
        pushHooks ? (
          <span className="block min-w-0 text-sm leading-6 text-foreground select-text! wrap-anywhere">
            {m(PUSH_HOOKS_APPROVAL_QUESTION)}
          </span>
        ) : (
          <ApprovalText
            text={approval.detail || m(presentation.label)}
            label={m(presentation.detailLabel)}
            className={
              approval.requestKind === "command"
                ? "max-h-56 text-sm leading-6"
                : "max-h-56 font-sans text-sm leading-6 text-muted-foreground"
            }
          />
        )
      }
    >
      <div className="ms-7.5 flex min-w-0 flex-col gap-1.5 pb-1.5 text-sm leading-6">
        {pushHooks ? <PushHooksApprovalDetails pushHooks={pushHooks} /> : null}
        {approval.appName ? (
          <span className="font-medium text-muted-foreground wrap-anywhere">
            {approval.appName}
          </span>
        ) : null}
        {approval.reason ? (
          <span className="text-foreground/90 select-text wrap-anywhere">{approval.reason}</span>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 pt-0.5">
          {canRespond ? (
            <>
              <span className="inline-flex items-center gap-1.5 font-semibold text-destructive">
                <ShieldIcon aria-hidden className="size-3.5 shrink-0" />
                <span>
                  <T>Waiting for approval</T>
                </span>
                {approval.expiresAt ? (
                  <ApprovalCountdown
                    expiresAt={approval.expiresAt}
                    className="text-xs font-medium opacity-90"
                  />
                ) : null}
              </span>
              {onRespondToApproval && !hasTonedActions ? (
                <>
                  <span aria-hidden className="text-muted-foreground">
                    ·
                  </span>
                  <ComposerPendingApprovalActions
                    environmentId={activeThreadEnvironmentId}
                    presentation="inline"
                    requestId={approval.requestId}
                    disabled={!canOperateThread}
                    isResponding={respondingRequestIds.includes(approval.requestId)}
                    canRespond={canRespond}
                    options={approval.options}
                    onRespondToApproval={onRespondToApproval}
                  />
                </>
              ) : null}
            </>
          ) : (
            <span className="text-warning-foreground">
              <T>Provider process is gone. Interrupt or restart the run to respond.</T>
            </span>
          )}
          {approval.fullAccessOverride ? (
            <Popover>
              <PopoverTrigger openOnHover render={<InlineButton tone="muted" />}>
                {m(FULL_ACCESS_OVERRIDE_QUESTION)}
              </PopoverTrigger>
              <PopoverPopup
                aria-label={m(FULL_ACCESS_OVERRIDE_QUESTION)}
                tooltipStyle
                side="top"
                className="max-w-[min(22rem,calc(100vw-2rem))] whitespace-normal"
              >
                {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
              </PopoverPopup>
            </Popover>
          ) : null}
        </div>
        {canRespond && onRespondToApproval && hasTonedActions ? (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <ComposerPendingApprovalActions
              environmentId={activeThreadEnvironmentId}
              presentation="inline"
              requestId={approval.requestId}
              disabled={!canOperateThread}
              isResponding={respondingRequestIds.includes(approval.requestId)}
              canRespond={canRespond}
              options={approval.options}
              onRespondToApproval={onRespondToApproval}
            />
          </div>
        ) : null}
      </div>
    </WorkLogRow>
  );
});

import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import {
  PROJECT_APPROVAL_LABEL,
  type ThreadApprovalOptionTone,
  type ThreadPendingApprovalOption,
} from "@t3tools/client-runtime/state/thread-requests";
import { msg, useGT, useMessages } from "gt-react";
import { memo } from "react";
import { EllipsisIcon, TriangleAlertIcon } from "lucide-react";
import { Button, InlineButton } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { composerFloatingLayerProps } from "./composerEventScope";
import type { Unresolved } from "~/i18n/messages";
import { useEnvironmentScope } from "../../state/session";

interface ComposerPendingApprovalActionsProps {
  environmentId: EnvironmentId;
  presentation?: "composer" | "inline";
  requestId: RuntimeRequestId;
  isResponding: boolean;
  canRespond: boolean;
  disabled?: boolean;
  options?: ReadonlyArray<ThreadPendingApprovalOption> | undefined;
  onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

const DEFAULT_APPROVAL_OPTIONS = [
  {
    decision: "cancel",
    label: msg({ context: "verb, response to an approval request" })`Cancel`,
  },
  {
    decision: "decline",
    label: msg({ context: "verb, response to an approval request" })`Decline`,
  },
  { decision: "acceptForSession", label: msg("Always allow this session") },
  {
    decision: "accept",
    label: msg({ context: "verb, response to an approval request" })`Approve`,
  },
] satisfies ReadonlyArray<Unresolved<ThreadPendingApprovalOption>>;

function toneButtonVariant(
  tone: ThreadApprovalOptionTone,
): "info-outline" | "success-outline" | "warning-outline" | "outline" {
  if (tone === "info") return "info-outline";
  if (tone === "success") return "success-outline";
  if (tone === "warning") return "warning-outline";
  return "outline";
}

export const ComposerPendingApprovalActions = memo(function ComposerPendingApprovalActions({
  environmentId,
  presentation = "composer",
  requestId,
  isResponding,
  canRespond,
  disabled = false,
  options: providerOptions,
  onRespondToApproval,
}: ComposerPendingApprovalActionsProps) {
  const gt = useGT();
  const m = useMessages();
  const canRememberApproval = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  // Provider options carry server-authored labels; only the built-in defaults are translated.
  const options: ReadonlyArray<ThreadPendingApprovalOption> =
    providerOptions ??
    DEFAULT_APPROVAL_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const primaryOptions = options.filter(
    (option) =>
      option.inlinePrimary === true ||
      option.decision === "decline" ||
      option.decision === "accept",
  );
  const moreOptions = options.filter(
    (option) =>
      option.inlinePrimary !== true &&
      option.decision !== "decline" &&
      option.decision !== "accept" &&
      (option.scope !== "project" || canRememberApproval),
  );

  return (
    <>
      {primaryOptions.map((option) => {
        const optionDisabled = disabled || option.disabled === true || isResponding || !canRespond;
        const tooltipText = option.warning ?? option.tooltip;
        const buttonProps = {
          disabled: optionDisabled,
          "aria-description": tooltipText,
          onClick: () => {
            if (!optionDisabled) {
              void onRespondToApproval(requestId, option.decision);
            }
          },
        };
        const content = (
          <>
            {option.warning ? <TriangleAlertIcon className="me-1 size-3 shrink-0" /> : null}
            <span
              className={
                presentation === "inline"
                  ? "whitespace-normal"
                  : option.tone
                    ? "whitespace-nowrap"
                    : "max-w-40 truncate"
              }
            >
              {option.label}
            </span>
          </>
        );
        const button = option.tone ? (
          <Button
            key={option.decision}
            {...buttonProps}
            size={presentation === "inline" ? "xs" : "sm"}
            variant={toneButtonVariant(option.tone)}
          >
            {content}
          </Button>
        ) : presentation === "inline" ? (
          <InlineButton
            key={option.decision}
            {...buttonProps}
            tone={option.decision === "accept" ? "default" : "muted"}
          >
            {content}
          </InlineButton>
        ) : (
          <Button
            key={option.decision}
            {...buttonProps}
            size="sm"
            variant={option.decision === "accept" ? "default" : "outline"}
          >
            {content}
          </Button>
        );
        const tooltipSide = option.tone ? "bottom" : "top";
        if (!tooltipText) return button;
        if (optionDisabled) {
          return (
            <Tooltip key={option.decision}>
              <TooltipTrigger render={<span className="inline-flex" />}>{button}</TooltipTrigger>
              <TooltipPopup side={tooltipSide} className="max-w-96 whitespace-normal">
                {tooltipText}
              </TooltipPopup>
            </Tooltip>
          );
        }
        return (
          <Tooltip key={option.decision}>
            <TooltipTrigger render={button} />
            <TooltipPopup side={tooltipSide} className="max-w-96 whitespace-normal">
              {tooltipText}
            </TooltipPopup>
          </Tooltip>
        );
      })}
      {moreOptions.length > 0 ? (
        <Menu>
          <MenuTrigger
            disabled={disabled || isResponding || !canRespond}
            render={
              presentation === "inline" ? (
                <InlineButton tone="muted" aria-label={gt`More approval options`} />
              ) : (
                <Button size="icon-xs" variant="outline" aria-label={gt`More approval options`} />
              )
            }
          >
            {presentation === "inline" ? (
              gt({ context: "button that opens more approval options" })`More`
            ) : (
              <EllipsisIcon />
            )}
          </MenuTrigger>
          <MenuPopup {...composerFloatingLayerProps} side="top" align="end" width="content">
            {moreOptions.map((option) => {
              const item = (
                <MenuItem
                  key={option.decision}
                  disabled={disabled || isResponding || !canRespond}
                  aria-description={option.warning}
                  onClick={() => {
                    if (!disabled && !isResponding && canRespond)
                      void onRespondToApproval(requestId, option.decision);
                  }}
                >
                  {option.warning ? <TriangleAlertIcon className="size-3 text-warning" /> : null}
                  <span className="min-w-0 whitespace-normal wrap-break-word">
                    {option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label}
                  </span>
                </MenuItem>
              );
              return option.warning ? (
                <Tooltip key={option.decision}>
                  <TooltipTrigger render={item} />
                  <TooltipPopup side="top">{option.warning}</TooltipPopup>
                </Tooltip>
              ) : (
                item
              );
            })}
          </MenuPopup>
        </Menu>
      ) : null}
    </>
  );
});

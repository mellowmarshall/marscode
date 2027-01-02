import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { isServerApprovalRequestId } from "@t3tools/contracts/orchestrationV2";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { secondTick } from "@t3tools/client-runtime/clock";
import {
  type ApprovalTextPart,
  approvalTextParts,
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PROJECT_APPROVAL_LABEL,
  type ThreadPendingApprovalOption,
  PUSH_HOOKS_APPROVAL_QUESTION,
  pushHooksApprovalRows,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, useMessages, plural, part as gtPart } from "gt-react-native";
import { type ComponentRef, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button, type ButtonProps } from "../../components/ui/Button";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import { useEnvironmentScope } from "../../state/session";

export interface PendingApprovalCardProps {
  readonly environmentId: EnvironmentId;
  readonly canOperateThread: boolean;
  readonly approval: PendingApproval;
  /** What to do about an approval nobody can answer any more. */
  readonly staleNote?: string | undefined;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

const NOOP_SUBSCRIBE = () => () => {};

function formatMobileCountdown(
  expiresAt: string | undefined,
  nowMs: number,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (!expiresAt) return null;
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return null;
  const remainingMs = expMs - nowMs;
  if (remainingMs <= 0) return gt`Expired`;
  const totalSeconds = Math.ceil(remainingMs / 1_000);
  if (totalSeconds >= 3_600) {
    const hours = Math.floor(totalSeconds / 3_600);
    const minutes = Math.floor((totalSeconds % 3_600) / 60);
    return gt`${{ hours }}h ${{ minutes }}m`;
  }
  if (totalSeconds >= 60) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return gt`${{ minutes }}m ${{ seconds }}s`;
  }
  return gt`${{ count: totalSeconds }}s`;
}

export function resolveApprovalOptionButtonTone(
  option: Pick<ThreadPendingApprovalOption, "decision" | "tone">,
): NonNullable<ButtonProps["tone"]> {
  if (option.tone === "success") return "primary";
  if (option.tone === "warning") return "warning";
  if (option.tone === "info" || option.tone === "muted") return "secondary";
  if (option.decision === "accept") return "primary";
  if (option.decision === "decline") return "danger";
  return "secondary";
}

function shouldUseMonospaceDetailBox(approval: PendingApproval): boolean {
  const detail = approval.detail;
  if (!detail) return false;
  return (
    detail.includes("\n") || detail.length > 140 || isServerApprovalRequestId(approval.requestId)
  );
}

export function PendingApprovalCard(props: PendingApprovalCardProps) {
  const gt = useGT();
  const m = useMessages();
  const canRememberApproval = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const locale = useFormattingLocale();
  const expiresAt = props.approval.expiresAt;
  const nowMs = useSyncExternalStore(
    expiresAt ? secondTick.subscribe : NOOP_SUBSCRIBE,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const countdown = formatMobileCountdown(expiresAt, nowMs, gt);
  const options: ReadonlyArray<ThreadPendingApprovalOption> = props.approval.options ?? [
    { decision: "accept", label: gt`Allow once` },
    { decision: "acceptForSession", label: gt`Allow session` },
    {
      decision: "decline",
      label: gt({ context: "verb, rejects the approval request" })`Decline`,
    },
  ];
  const isServerApproval = isServerApprovalRequestId(props.approval.requestId);
  const canRespond = props.approval.responseCapability === "live";
  const disabled = !canRespond || props.respondingApprovalId === props.approval.requestId;
  const useDetailBox = shouldUseMonospaceDetailBox(props.approval);
  const [explanationOpen, setExplanationOpen] = useState(false);
  const { pushHooks, detail: detailText } = props.approval;
  const detail =
    !pushHooks && detailText
      ? isServerApproval
        ? { parts: [{ text: detailText }], hiddenLength: 0, tail: [] }
        : approvalTextParts(detailText)
      : null;
  return (
    <View className="gap-2.5 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="font-t3-bold text-2xs tracking-[1.1px] text-foreground-secondary">
          {isServerApproval
            ? gt`Server approval needed`.toUpperCase()
            : gt`Approval needed`.toUpperCase()}
        </Text>
        {countdown ? (
          <Text className="font-mono text-xs text-warning-foreground">{countdown}</Text>
        ) : null}
      </View>
      <Text className="font-t3-bold text-lg text-foreground">
        {pushHooks
          ? m(PUSH_HOOKS_APPROVAL_QUESTION)
          : (props.approval.appName ?? props.approval.requestKind)}
      </Text>
      {pushHooks ? (
        <View className="gap-1.5">
          {pushHooksApprovalRows(pushHooks, m).map((row, index) => (
            // oxlint-disable-next-line react/no-array-index-key -- rows never reorder and two hooks may read alike
            <View key={index} className="gap-0.5">
              <Text className="font-sans text-xs text-foreground-muted">{row.label}</Text>
              <Text selectable className="font-sans text-sm leading-normal text-foreground">
                {row.name ? `${row.name}  ` : null}
                <Text className="font-mono text-sm text-foreground">{row.code}</Text>
              </Text>
            </View>
          ))}
        </View>
      ) : detail ? (
        <>
          <ApprovalTextScroll parts={detail.parts} monospace={useDetailBox} />
          {detail.hiddenLength > 0 ? (
            <>
              <Text className="font-sans text-xs leading-normal text-warning-foreground">
                {gt`${plural(
                  { count: detail.hiddenLength },
                  {
                    one: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} character in the middle is not shown.`,
                    other: gtPart`… ${{ hidden: detail.hiddenLength.toLocaleString(locale) }} characters in the middle are not shown.`,
                  },
                )} The text ends with:`}
              </Text>
              <ApprovalTextScroll parts={detail.tail} monospace={useDetailBox} fromEnd />
            </>
          ) : null}
        </>
      ) : null}
      {props.approval.reason ? (
        <Text className="font-sans text-xs leading-normal text-warning-foreground">
          {props.approval.reason}
        </Text>
      ) : null}
      {props.approval.fullAccessOverride ? (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: explanationOpen }}
          onPress={() => setExplanationOpen((open) => !open)}
        >
          <Text className="font-t3-bold text-xs text-foreground-secondary underline">
            {m(FULL_ACCESS_OVERRIDE_QUESTION)}
          </Text>
          {explanationOpen ? (
            <Text className="mt-1 font-sans text-xs leading-normal text-foreground-muted">
              {fullAccessOverrideExplanation(props.approval.fullAccessOverride, m)}
            </Text>
          ) : null}
        </Pressable>
      ) : null}
      {!canRespond ? (
        <Text className="font-sans text-sm leading-5 text-foreground-muted">
          {props.staleNote ??
            gt`The provider process for this request is no longer available. Interrupt or restart the run to continue.`}
        </Text>
      ) : null}
      <View className="gap-2.5">
        {options
          .filter((option) => option.scope !== "project" || canRememberApproval)
          .map((option) => {
            const hint = [option.warning, option.tooltip].filter(Boolean).join(" ") || undefined;
            return (
              <View key={option.decision} className="gap-1">
                <Button
                  label={option.scope === "project" ? m(PROJECT_APPROVAL_LABEL) : option.label}
                  tone={resolveApprovalOptionButtonTone(option)}
                  accessibilityHint={hint}
                  disabled={disabled || !props.canOperateThread || option.disabled === true}
                  onPress={() => void props.onRespond(props.approval.requestId, option.decision)}
                  fullWidth
                />
                {option.tooltip ? (
                  <Text className="px-1 font-sans text-xs leading-4 text-foreground-muted">
                    {option.tooltip}
                  </Text>
                ) : null}
                {option.warning ? (
                  <Text className="px-1 font-sans text-xs leading-4 text-warning-foreground">
                    {option.warning}
                  </Text>
                ) : null}
              </View>
            );
          })}
      </View>
      {!props.canOperateThread ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {isServerApproval ? (
            <T>This connection lacks permission to respond to server approvals.</T>
          ) : (
            <T>This connection cannot respond to approvals.</T>
          )}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Approval text in a height-capped box that scrolls on its own, so long prompts never push
 * the approval buttons off-screen. When `fromEnd` is set, the box opens on its last line.
 */
function ApprovalTextScroll(props: {
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  readonly monospace: boolean;
  readonly fromEnd?: boolean;
}) {
  const box = useRef<ComponentRef<typeof ScrollView>>(null);
  return (
    <ScrollView
      ref={box}
      className={
        props.monospace
          ? "max-h-44 grow-0 rounded-xl border border-border bg-subtle"
          : "max-h-40 grow-0"
      }
      keyboardShouldPersistTaps="handled"
      contentContainerClassName={props.monospace ? "px-3 py-2.5" : undefined}
      nestedScrollEnabled
      alwaysBounceVertical={false}
      onContentSizeChange={
        props.fromEnd ? () => box.current?.scrollToEnd({ animated: false }) : undefined
      }
    >
      <ApprovalTextParts parts={props.parts} monospace={props.monospace} />
    </ScrollView>
  );
}

function ApprovalTextParts(props: {
  readonly parts: ReadonlyArray<ApprovalTextPart>;
  readonly monospace: boolean;
}) {
  return (
    <Text
      selectable={props.monospace}
      className={
        props.monospace
          ? "font-mono text-xs leading-5 text-foreground"
          : "font-sans text-sm leading-normal text-foreground-secondary"
      }
    >
      {props.parts.map((part, index) =>
        part.named ? (
          // Tinted only: a second font inside wrapped lines makes Android lay the text out shorter
          // than it draws, which cuts off its last lines.
          // oxlint-disable-next-line react/no-array-index-key -- parts never reorder and two may read alike
          <Text key={index} className="text-warning-foreground">
            {part.text}
          </Text>
        ) : (
          part.text
        ),
      )}
    </Text>
  );
}

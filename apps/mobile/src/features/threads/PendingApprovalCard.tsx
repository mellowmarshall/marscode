import { isServerApprovalRequestId } from "@t3tools/contracts";
import type { ProviderApprovalDecision, RuntimeRequestId } from "@t3tools/contracts";
import { secondTick } from "@t3tools/client-runtime/clock";
import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  type ThreadPendingApprovalOption,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT, useMessages } from "gt-react-native";
import { useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button, type ButtonProps } from "../../components/ui/Button";
import type { PendingApproval } from "../../lib/threadActivity";

export interface PendingApprovalCardProps {
  readonly canOperateThread: boolean;
  readonly approval: PendingApproval;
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

  return (
    <View className="gap-2.5 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="flex-row items-center justify-between gap-2">
        <Text className="font-t3-bold text-2xs uppercase tracking-[1.1px] text-foreground-secondary">
          {isServerApproval ? <T>Server approval needed</T> : <T>Approval needed</T>}
        </Text>
        {countdown ? (
          <Text className="font-mono text-xs text-warning-foreground">{countdown}</Text>
        ) : null}
      </View>
      <Text className="font-t3-bold text-lg text-foreground">
        {props.approval.appName ?? props.approval.requestKind}
      </Text>
      {props.approval.detail ? (
        useDetailBox ? (
          <View className="max-h-44 rounded-xl border border-border bg-subtle">
            <ScrollView
              nestedScrollEnabled
              keyboardShouldPersistTaps="handled"
              contentContainerClassName="px-3 py-2.5"
            >
              <Text selectable className="font-mono text-xs leading-5 text-foreground">
                {props.approval.detail}
              </Text>
            </ScrollView>
          </View>
        ) : (
          <Text className="font-sans text-sm leading-normal text-foreground-secondary">
            {props.approval.detail}
          </Text>
        )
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
          <T>
            The provider process for this request is no longer available. Interrupt or restart the
            run to continue.
          </T>
        </Text>
      ) : null}
      <View className="gap-2.5">
        {options.map((option) => {
          const hint = [option.warning, option.tooltip].filter(Boolean).join(" ") || undefined;
          return (
            <View key={option.decision} className="gap-1">
              <Button
                label={option.label}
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

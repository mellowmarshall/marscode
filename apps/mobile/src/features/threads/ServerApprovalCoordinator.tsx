import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ProviderApprovalDecision, RuntimeRequestId } from "@t3tools/contracts";
import { T, useGT, Var, plural, part } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Sheet } from "../../components/ui/Sheet";
import { useEnvironments } from "../../state/environments";
import { globalServerApprovalsAtom, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useCanRespondToApproval } from "./approvalPermissions";
import { PendingApprovalCard } from "./PendingApprovalCard";
import {
  activeApprovalRouteThreadAtom,
  buildServerApprovalThreadHref,
  hasUnseenServerApproval,
  selectOffscreenServerApprovals,
  type GlobalServerApprovalEntry,
} from "./serverApprovalQueue";

export interface ServerApprovalCoordinatorProps {
  readonly onOpenThread: (href: string) => void;
}

export function ServerApprovalCoordinator(props: ServerApprovalCoordinatorProps) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environments } = useEnvironments();
  const allEntries = useAtomValue(globalServerApprovalsAtom);
  const activeThread = useAtomValue(activeApprovalRouteThreadAtom);
  const respondToApproval = useAtomCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });

  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<RuntimeRequestId>>(() => new Set());
  const [selectedRequestId, setSelectedRequestId] = useState<RuntimeRequestId | null>(null);
  const [respondingId, setRespondingId] = useState<RuntimeRequestId | null>(null);
  const [errorByRequestId, setErrorByRequestId] = useState<
    Readonly<Record<string, string | undefined>>
  >({});

  const entries = useMemo(
    () => selectOffscreenServerApprovals(allEntries, activeThread),
    [allEntries, activeThread],
  );
  const environmentLabels = useMemo(
    () => new Map(environments.map((env) => [env.environmentId, env.label])),
    [environments],
  );

  const selectedIndex =
    entries.length === 0
      ? -1
      : selectedRequestId === null
        ? 0
        : Math.max(
            0,
            entries.findIndex((entry) => entry.approval.requestId === selectedRequestId),
          );
  const current: GlobalServerApprovalEntry | null =
    selectedIndex >= 0 ? (entries[selectedIndex] ?? null) : null;

  const canRespond = useCanRespondToApproval(
    current?.thread.environmentId ?? null,
    current?.approval.requestId ?? null,
  );

  if (entries.length === 0 || current === null) {
    return null;
  }

  const sheetOpen = hasUnseenServerApproval(entries, dismissedIds);
  const envLabel = environmentLabels.get(current.thread.environmentId) ?? null;
  const activeError = errorByRequestId[current.approval.requestId] ?? null;
  const total = entries.length;

  const handleMinimize = () => {
    setDismissedIds(new Set(entries.map((entry) => entry.approval.requestId)));
  };

  const handleReopen = () => {
    setDismissedIds(new Set());
  };

  const handleStep = (delta: number) => {
    const nextEntry = entries[(selectedIndex + delta + total) % total];
    if (nextEntry) {
      setSelectedRequestId(nextEntry.approval.requestId);
    }
  };

  const handleOpenThread = () => {
    handleMinimize();
    props.onOpenThread(buildServerApprovalThreadHref(current.thread));
  };

  const handleRespond = async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    if (!canRespond || respondingId !== null) return;
    setRespondingId(requestId);
    setErrorByRequestId((prev) => ({ ...prev, [requestId]: undefined }));
    const result = await respondToApproval({
      environmentId: current.thread.environmentId,
      input: {
        threadId: current.thread.threadId,
        requestId,
        decision,
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setErrorByRequestId((prev) => ({
        ...prev,
        [requestId]:
          failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
      }));
    }
    setRespondingId((prev) => (prev === requestId ? null : prev));
    return result;
  };

  if (!sheetOpen) {
    return (
      <View
        pointerEvents="box-none"
        className="absolute inset-x-0 items-start px-4"
        style={{ bottom: Math.max(insets.bottom, 12) + 92 }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Open pending server approvals`}
          onPress={handleReopen}
          style={{ minHeight: 48 }}
          className="max-w-[58%] flex-row items-center gap-2 rounded-full border border-warning-border bg-warning px-4 py-3 shadow-sm active:opacity-80"
        >
          <Text numberOfLines={1} className="font-t3-bold text-xs text-warning-foreground">
            {gt`${plural(
              { count: total },
              {
                one: part`${{ count: total }} pending server approval`,
                other: part`${{ count: total }} pending server approvals`,
              },
            )}`}
          </Text>
        </Pressable>
      </View>
    );
  }

  return (
    <Sheet title={gt`Server approval`} initialDetent={0.9} onClose={handleMinimize}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-2.5 px-4 pt-2"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 24 }}
      >
        <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5">
          <View className="min-w-0 flex-1 gap-0.5">
            {envLabel ? (
              <Text numberOfLines={1} className="font-t3-medium text-2xs text-foreground-muted">
                {envLabel}
              </Text>
            ) : null}
            <Text numberOfLines={1} className="font-t3-bold text-sm text-foreground">
              {current.threadTitle}
            </Text>
          </View>
          <Button
            label={gt`Open thread`}
            size="compact"
            tone="secondary"
            onPress={handleOpenThread}
          />
        </View>
        {total > 1 ? (
          <View className="flex-row items-center justify-between gap-2 rounded-2xl border border-border bg-card px-3 py-2">
            <Text className="font-t3-medium text-xs text-foreground-secondary">
              <T>
                Approval <Var>{selectedIndex + 1}</Var> of <Var>{total}</Var>
              </T>
            </Text>
            <View className="flex-row items-center gap-2">
              <Button
                label={gt`Previous`}
                size="compact"
                tone="secondary"
                onPress={() => handleStep(-1)}
              />
              <Button
                label={gt`Next`}
                size="compact"
                tone="secondary"
                onPress={() => handleStep(1)}
              />
            </View>
          </View>
        ) : null}
        <PendingApprovalCard
          canOperateThread={canRespond}
          approval={current.approval}
          respondingApprovalId={respondingId}
          onRespond={handleRespond}
        />
        {activeError !== null ? (
          <Text
            accessibilityRole="alert"
            accessibilityLiveRegion="polite"
            className="font-sans text-sm text-danger-foreground"
          >
            {activeError}
          </Text>
        ) : null}
      </ScrollView>
    </Sheet>
  );
}

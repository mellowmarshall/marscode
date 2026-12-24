import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { T, useGT, Var, plural, part } from "gt-react-native";
import { useMemo, useRef, useState } from "react";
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
  mergeDismissedServerApprovalIds,
  reopenDismissedServerApprovalIds,
  selectActiveServerApprovalIndex,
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
  const [sheetGeneration, setSheetGeneration] = useState(0);
  const [selectedRequestId, setSelectedRequestId] = useState<RuntimeRequestId | null>(null);
  const [respondingId, setRespondingId] = useState<RuntimeRequestId | null>(null);
  const inFlightRef = useRef<RuntimeRequestId | null>(null);
  const [errorByRequestId, setErrorByRequestId] = useState<Readonly<Record<string, string>>>({});

  const entries = useMemo(
    () => selectOffscreenServerApprovals(allEntries, activeThread),
    [allEntries, activeThread],
  );
  const environmentLabels = useMemo(
    () => new Map(environments.map((env) => [env.environmentId, env.label])),
    [environments],
  );

  const selectedIndex = selectActiveServerApprovalIndex(entries, selectedRequestId, dismissedIds);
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
  const isSubmitting = respondingId !== null;

  const handleMinimize = () => {
    setDismissedIds((prev) => mergeDismissedServerApprovalIds(prev, allEntries, entries));
    setSelectedRequestId(null);
    setSheetGeneration((gen) => gen + 1);
  };

  const handleReopen = () => {
    setDismissedIds((prev) => reopenDismissedServerApprovalIds(prev, allEntries, entries));
    setSelectedRequestId(null);
  };

  const handleStep = (delta: number) => {
    if (isSubmitting) return;
    const nextEntry = entries[(selectedIndex + delta + total) % total];
    if (nextEntry) {
      setSelectedRequestId(nextEntry.approval.requestId);
    }
  };

  const handleOpenThread = () => {
    if (isSubmitting) return;
    handleMinimize();
    props.onOpenThread(buildServerApprovalThreadHref(current.thread));
  };

  const clearRequestError = (requestId: RuntimeRequestId) => {
    setErrorByRequestId((prev) => {
      if (!(requestId in prev)) return prev;
      const next: Record<string, string> = {};
      for (const [key, value] of Object.entries(prev)) {
        if (key !== requestId) next[key] = value;
      }
      return next;
    });
  };

  const handleRespond = async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
    if (
      !canRespond ||
      current.approval.requestId !== requestId ||
      current.approval.responseCapability !== "live" ||
      inFlightRef.current !== null
    ) {
      return;
    }
    inFlightRef.current = requestId;
    setRespondingId(requestId);
    clearRequestError(requestId);
    const result = await respondToApproval({
      environmentId: current.thread.environmentId,
      input: {
        threadId: current.thread.threadId,
        requestId,
        decision,
      },
    }).finally(() => {
      if (inFlightRef.current === requestId) {
        inFlightRef.current = null;
      }
      setRespondingId((prev) => (prev === requestId ? null : prev));
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setErrorByRequestId((prev) => ({
        ...prev,
        [requestId]:
          failure instanceof Error ? failure.message : gt`Failed to submit approval decision.`,
      }));
    }
    return result;
  };

  if (!sheetOpen) {
    return (
      <View
        pointerEvents="box-none"
        className="absolute inset-x-0 items-start"
        style={{
          bottom: Math.max(insets.bottom, 12) + 92,
          paddingLeft: Math.max(insets.left, 16),
          paddingRight: Math.max(insets.right, 16),
        }}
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
    <Sheet
      key={sheetGeneration}
      title={gt`Server approval`}
      initialDetent={0.9}
      dismissDisabled={isSubmitting}
      onClose={handleMinimize}
    >
      <ScrollView
        nestedScrollEnabled
        contentInsetAdjustmentBehavior="automatic"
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
            disabled={isSubmitting}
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
                disabled={isSubmitting}
                onPress={() => handleStep(-1)}
              />
              <Button
                label={gt`Next`}
                size="compact"
                tone="secondary"
                disabled={isSubmitting}
                onPress={() => handleStep(1)}
              />
            </View>
          </View>
        ) : null}
        <PendingApprovalCard
          key={current.approval.requestId}
          environmentId={current.thread.environmentId}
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

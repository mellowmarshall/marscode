import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { T, useGT, Var } from "gt-react-native";
import { type ComponentProps, useState } from "react";
import { View } from "react-native";
import Animated from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import type { PendingApproval } from "@t3tools/client-runtime/work-log/thread-feed";
import { useCanRespondToApproval } from "./approvalPermissions";
import { PendingApprovalCard } from "./PendingApprovalCard";

export interface PendingApprovalQueueProps {
  readonly environmentId: EnvironmentId;
  readonly canOperateThread: boolean;
  readonly approvals: ReadonlyArray<PendingApproval>;
  readonly respondingApprovalId: RuntimeRequestId | null;
  readonly onRespond: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
  readonly scrollViewStyle?: ComponentProps<typeof Animated.ScrollView>["style"];
}

export function resolveSelectedApprovalIndex(
  approvals: ReadonlyArray<Pick<PendingApproval, "requestId">>,
  selectedRequestId: RuntimeRequestId | null,
): number {
  if (approvals.length === 0) return -1;
  if (selectedRequestId === null) return 0;
  const idx = approvals.findIndex((approval) => approval.requestId === selectedRequestId);
  return idx >= 0 ? idx : 0;
}

export function PendingApprovalQueue(props: PendingApprovalQueueProps) {
  const gt = useGT();
  const [selectedRequestId, setSelectedRequestId] = useState<RuntimeRequestId | null>(null);
  const selectedIndex = resolveSelectedApprovalIndex(props.approvals, selectedRequestId);
  const current = selectedIndex >= 0 ? props.approvals[selectedIndex]! : null;
  const hasScopes = useCanRespondToApproval(props.environmentId, current?.requestId ?? null);

  if (current === null) {
    return null;
  }

  const total = props.approvals.length;
  const canRespond = props.canOperateThread && hasScopes;
  const stepTo = (delta: number) => {
    const nextIndex = (selectedIndex + delta + total) % total;
    const nextApproval = props.approvals[nextIndex];
    if (nextApproval) {
      setSelectedRequestId(nextApproval.requestId);
    }
  };

  return (
    <Animated.ScrollView
      key={current.requestId}
      style={props.scrollViewStyle}
      keyboardShouldPersistTaps="handled"
      nestedScrollEnabled
    >
      <View className="gap-2">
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
                disabled={props.respondingApprovalId !== null}
                onPress={() => stepTo(-1)}
              />
              <Button
                label={gt`Next`}
                size="compact"
                tone="secondary"
                disabled={props.respondingApprovalId !== null}
                onPress={() => stepTo(1)}
              />
            </View>
          </View>
        ) : null}
        <PendingApprovalCard
          environmentId={props.environmentId}
          canOperateThread={canRespond}
          approval={current}
          respondingApprovalId={props.respondingApprovalId}
          onRespond={props.onRespond}
        />
      </View>
    </Animated.ScrollView>
  );
}

import { useAtomValue } from "@effect/atom-react";
import type { ThreadPendingApproval } from "@t3tools/client-runtime/state/thread-requests";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { respondingRequestsAtom } from "../../state/threadRequests.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { PendingApprovalCard } from "./RequestCards.tsx";

export function resolveSelectedApprovalIndex(
  approvals: ReadonlyArray<Pick<ThreadPendingApproval, "requestId">>,
  selectedRequestId: RuntimeRequestId | null,
): number {
  if (approvals.length === 0) return -1;
  if (selectedRequestId === null) return 0;
  const idx = approvals.findIndex((approval) => approval.requestId === selectedRequestId);
  return idx >= 0 ? idx : 0;
}

export function PendingApprovalQueue(props: {
  readonly threadRef: ScopedThreadRef;
  readonly approvals: ReadonlyArray<ThreadPendingApproval>;
  readonly canOperate: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const responding = useAtomValue(respondingRequestsAtom);
  const [selectedRequestId, setSelectedRequestId] = useState<RuntimeRequestId | null>(null);
  const selectedIndex = resolveSelectedApprovalIndex(props.approvals, selectedRequestId);
  const current = selectedIndex >= 0 ? (props.approvals[selectedIndex] ?? null) : null;
  if (current === null) return null;

  const total = props.approvals.length;
  const isResponding = responding[current.requestId] === true;
  const stepTo = (delta: number) => {
    const nextApproval = props.approvals[(selectedIndex + delta + total) % total];
    if (nextApproval) setSelectedRequestId(nextApproval.requestId);
  };

  return (
    <View layout={{ gap: 8 }}>
      {total > 1 ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 14,
            paddingVertical: 10,
            borderWidth: 1,
          }}
          style={{ background: theme.card, borderColor: theme.border, cornerRadius: 16 }}
        >
          <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
            {m(msg`Approval ${{ index: selectedIndex + 1 }} of ${{ total }}`)}
          </Text>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Button
              label={m(msg("Previous"))}
              compact
              tone="secondary"
              disabled={isResponding}
              onPress={() => stepTo(-1)}
            />
            <Button
              label={m(msg("Next"))}
              compact
              tone="secondary"
              disabled={isResponding}
              onPress={() => stepTo(1)}
            />
          </View>
        </View>
      ) : null}
      <PendingApprovalCard
        key={current.requestId}
        threadRef={props.threadRef}
        approval={current}
        canOperate={props.canOperate}
      />
    </View>
  );
}

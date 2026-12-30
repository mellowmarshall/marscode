import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { T3UIKit } from "app-t3uikit";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { parseAppLink } from "../../navigation/appLinks.ts";
import { activeNavigationRouteAtom, openAppLink } from "../../navigation/rootNavigation.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { respondingRequestsAtom } from "../../state/threadRequests.ts";
import { globalServerApprovalsAtom } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import {
  activeSheetOwnerAtom,
  dismissSharedSheet,
  isSharedSheetPresented,
  presentSharedSheet,
} from "../../ui/sharedSheet.ts";
import { useTheme } from "../../ui/theme.ts";
import { PendingApprovalCard } from "./RequestCards.tsx";
import {
  buildServerApprovalThreadHref,
  hasUnseenServerApproval,
  mergeDismissedServerApprovalIds,
  reopenDismissedServerApprovalIds,
  selectActiveServerApprovalIndex,
  selectOffscreenServerApprovals,
  type GlobalServerApprovalEntry,
} from "./serverApprovalQueue.ts";

interface SheetState {
  readonly session: number;
  readonly entries: ReadonlyArray<GlobalServerApprovalEntry>;
  readonly selectedIndex: number;
  readonly envLabel: string | null;
  readonly onStep: (delta: number) => void;
  readonly onOpenThread: (entry: GlobalServerApprovalEntry) => void;
}

const sheetStateAtom = Atom.make<SheetState | null>(null).pipe(Atom.keepAlive);
let approvalSheet: ViewController | undefined;
let nativeKit: T3UIKit | undefined;
let sheetSessions = 0;
const uikit = () => (nativeKit ??= new T3UIKit());

function ensureSheetHost(): ViewController {
  if (approvalSheet === undefined) {
    approvalSheet = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ServerApprovalSheetHost />
      </RegistryContext.Provider>,
      approvalSheet,
    );
  }
  return approvalSheet;
}

export function ServerApprovalCoordinator() {
  const theme = useTheme();
  const m = useMessages();
  const allEntries = useAtomValue(globalServerApprovalsAtom);
  const activeRoute = useAtomValue(activeNavigationRouteAtom);
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const [dismissedIds, setDismissedIds] = useState<ReadonlySet<RuntimeRequestId>>(() => new Set());
  const [selectedRequestId, setSelectedRequestId] = useState<RuntimeRequestId | null>(null);
  const activeSessionRef = useRef<number | null>(null);
  const sheetTokenRef = useRef<number | undefined>(undefined);
  const entriesRef = useRef<ReadonlyArray<GlobalServerApprovalEntry>>([]);
  const allEntriesRef = useRef<ReadonlyArray<GlobalServerApprovalEntry>>([]);
  const selectedIndexRef = useRef(-1);
  const otherSheetOpen = useAtomValue(
    activeSheetOwnerAtom,
    (owner) => owner !== null && owner.owner !== "server-approval",
  );

  const entries = useMemo(
    () => selectOffscreenServerApprovals(allEntries, activeRoute.name, activeRoute.threadRef),
    [allEntries, activeRoute.name, activeRoute.threadRef],
  );
  const selectedIndex = selectActiveServerApprovalIndex(entries, selectedRequestId, dismissedIds);
  const current = selectedIndex >= 0 ? (entries[selectedIndex] ?? null) : null;
  const envLabel =
    current === null
      ? null
      : (presentations.get(current.thread.environmentId)?.entry.target.label ?? null);
  const shouldOpen = current !== null && hasUnseenServerApproval(entries, dismissedIds);

  useEffect(() => {
    entriesRef.current = entries;
    allEntriesRef.current = allEntries;
    selectedIndexRef.current = selectedIndex;
  }, [entries, allEntries, selectedIndex]);

  useEffect(() => {
    const minimize = () => {
      setDismissedIds((prev) =>
        mergeDismissedServerApprovalIds(prev, allEntriesRef.current, entriesRef.current),
      );
      setSelectedRequestId(null);
    };
    const onStep = (delta: number) => {
      const list = entriesRef.current;
      if (list.length === 0) return;
      const next = list[(selectedIndexRef.current + delta + list.length) % list.length];
      if (next) setSelectedRequestId(next.approval.requestId);
    };
    const onOpenThread = (entry: GlobalServerApprovalEntry) => {
      const link = parseAppLink(buildServerApprovalThreadHref(entry.thread));
      const token = sheetTokenRef.current;
      activeSessionRef.current = null;
      sheetTokenRef.current = undefined;
      appAtomRegistry.set(sheetStateAtom, null);
      dismissSharedSheet("server-approval", uikit(), token);
      minimize();
      if (link !== null) openAppLink(link);
    };

    if (!shouldOpen || current === null || otherSheetOpen) {
      if (activeSessionRef.current !== null) {
        const token = sheetTokenRef.current;
        if (otherSheetOpen && isSharedSheetPresented("server-approval", token)) {
          if (!shouldOpen || current === null) {
            appAtomRegistry.set(sheetStateAtom, null);
          }
          return;
        }
        activeSessionRef.current = null;
        sheetTokenRef.current = undefined;
        appAtomRegistry.set(sheetStateAtom, null);
        dismissSharedSheet("server-approval", uikit(), token);
      }
      return;
    }

    if (activeSessionRef.current === null) {
      const session = ++sheetSessions;
      activeSessionRef.current = session;
      appAtomRegistry.set(sheetStateAtom, {
        session,
        entries,
        selectedIndex,
        envLabel,
        onStep,
        onOpenThread,
      });
      sheetTokenRef.current = presentSharedSheet(
        "server-approval",
        uikit(),
        ensureSheetHost(),
        mNow(msg("Server approval")),
        "",
        true,
        () => {},
        () => {
          if (activeSessionRef.current !== session) return;
          const currentOwner = appAtomRegistry.get(activeSheetOwnerAtom);
          activeSessionRef.current = null;
          sheetTokenRef.current = undefined;
          appAtomRegistry.set(sheetStateAtom, null);
          if (currentOwner === null || currentOwner.owner === "server-approval") {
            minimize();
          }
        },
      );
      return;
    }

    appAtomRegistry.set(sheetStateAtom, {
      session: activeSessionRef.current,
      entries,
      selectedIndex,
      envLabel,
      onStep,
      onOpenThread,
    });
  }, [shouldOpen, current, entries, selectedIndex, envLabel, otherSheetOpen]);

  useEffect(
    () => () => {
      if (activeSessionRef.current !== null) {
        const token = sheetTokenRef.current;
        activeSessionRef.current = null;
        sheetTokenRef.current = undefined;
        appAtomRegistry.set(sheetStateAtom, null);
        dismissSharedSheet("server-approval", uikit(), token);
      }
    },
    [],
  );

  if (entries.length === 0 || (shouldOpen && !otherSheetOpen)) {
    return null;
  }

  return (
    <View
      layout={{
        position: "absolute",
        left: 16,
        bottom: 96,
        alignItems: "flex-start",
      }}
    >
      <Pressable
        onPress={() => {
          setDismissedIds((prev) => reopenDismissedServerApprovalIds(prev, allEntries, entries));
          setSelectedRequestId(null);
        }}
        layout={{
          minHeight: 44,
          paddingHorizontal: 16,
          paddingVertical: 10,
          justifyContent: "center",
          borderWidth: 1,
        }}
        style={{
          background: theme.warningBackground,
          borderColor: theme.warningBorder,
          cornerRadius: 999,
        }}
      >
        <Text fontSize={12} fontWeight="bold" color={theme.warningForeground} numberOfLines={1}>
          {m(
            msg`${plural(
              { count: entries.length },
              {
                one: part`${{ count: entries.length }} pending server approval`,
                other: part`${{ count: entries.length }} pending server approvals`,
              },
            )}`,
          )}
        </Text>
      </Pressable>
    </View>
  );
}

function ServerApprovalSheetHost() {
  const state = useAtomValue(sheetStateAtom);
  const responding = useAtomValue(respondingRequestsAtom);
  const theme = useTheme();
  const m = useMessages();
  if (state === null) return null;
  const current = state.entries[state.selectedIndex] ?? null;
  if (current === null) return null;
  const total = state.entries.length;
  const isResponding = responding[current.approval.requestId] === true;

  return (
    <ScrollPage
      gap={12}
      paddingTop={12}
      paddingBottom={28}
      paddingHorizontal={16}
      background={theme.sheet}
    >
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderWidth: 1,
        }}
        style={{ background: theme.card, borderColor: theme.border, cornerRadius: 16 }}
      >
        <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
          {state.envLabel ? (
            <Text fontSize={11} fontWeight="medium" color={theme.muted} numberOfLines={1}>
              {state.envLabel}
            </Text>
          ) : null}
          <Text fontSize={14} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
            {current.threadTitle}
          </Text>
        </View>
        <Button
          label={m(msg("Open thread"))}
          compact
          tone="secondary"
          disabled={isResponding}
          onPress={() => state.onOpenThread(current)}
        />
      </View>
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
            {m(msg`Approval ${{ index: state.selectedIndex + 1 }} of ${{ total }}`)}
          </Text>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Button
              label={m(msg("Previous"))}
              compact
              tone="secondary"
              disabled={isResponding}
              onPress={() => state.onStep(-1)}
            />
            <Button
              label={m(msg("Next"))}
              compact
              tone="secondary"
              disabled={isResponding}
              onPress={() => state.onStep(1)}
            />
          </View>
        </View>
      ) : null}
      <PendingApprovalCard
        key={current.approval.requestId}
        threadRef={current.thread}
        approval={current.approval}
        canOperate
      />
    </ScrollPage>
  );
}

import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

function messageFromHistoryTurnItem(
  item: OrchestrationV2TurnItem,
): OrchestrationV2ConversationMessage | null {
  if (item.type === "user_message") {
    if (item.textOmitted === true) return null;
    return {
      id: item.messageId,
      threadId: item.threadId,
      runId: item.runId,
      nodeId: item.nodeId,
      role: "user",
      text: item.text,
      attachments: item.attachments,
      streaming: false,
      createdBy: item.createdBy,
      creationSource: item.creationSource,
      createdAt: item.startedAt ?? item.updatedAt,
      updatedAt: item.updatedAt,
      ...(item.context === undefined ? {} : { context: item.context }),
      ...(item.scheduledTaskId === undefined ? {} : { scheduledTaskId: item.scheduledTaskId }),
      ...(item.senderThreadId === undefined ? {} : { senderThreadId: item.senderThreadId }),
      ...(item.linkedSender === undefined ? {} : { linkedSender: item.linkedSender }),
      ...(item.idleCompaction === undefined ? {} : { idleCompaction: item.idleCompaction }),
      ...(item.workflowScript === undefined ? {} : { workflowScript: item.workflowScript }),
    };
  }
  if (item.type === "assistant_message") {
    if (item.textOmitted === true) return null;
    return {
      id: item.messageId,
      threadId: item.threadId,
      runId: item.runId,
      nodeId: item.nodeId,
      role: "assistant",
      text: item.text,
      attachments: item.attachments ?? [],
      ...(item.mediaSizes === undefined ? {} : { mediaSizes: item.mediaSizes }),
      streaming: item.streaming,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: item.startedAt ?? item.updatedAt,
      updatedAt: item.updatedAt,
    };
  }
  return null;
}

/** Restores pruned local messages from paged turn items; held records stay. */
export function mergeRestoredHistoryMessagesIntoProjection(
  projection: OrchestrationV2ThreadProjection,
  olderItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2ThreadProjection {
  if (olderItems.length === 0) return projection;
  const rolledBackRuns = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const existingIds = new Set<string>(projection.messages.map((message) => message.id));
  const restored: Array<{
    readonly message: OrchestrationV2ConversationMessage;
    readonly ordinal: number;
  }> = [];
  for (const row of olderItems) {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) continue;
    if (row.item.runId !== null && rolledBackRuns.has(row.item.runId)) continue;
    const message = messageFromHistoryTurnItem(row.item);
    if (message === null || existingIds.has(message.id)) continue;
    existingIds.add(message.id);
    restored.push({ message, ordinal: row.item.ordinal });
  }
  if (restored.length === 0) return projection;

  restored.sort((left, right) => {
    if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
    const createdDelta =
      DateTime.toEpochMillis(left.message.createdAt) -
      DateTime.toEpochMillis(right.message.createdAt);
    if (createdDelta !== 0) return createdDelta;
    return left.message.id < right.message.id ? -1 : left.message.id > right.message.id ? 1 : 0;
  });

  const ordinalByMessageId = new Map<string, number>();
  const recordOrdinal = (item: OrchestrationV2TurnItem) => {
    if (item.type !== "user_message" && item.type !== "assistant_message") return;
    if (item.runId !== null && rolledBackRuns.has(item.runId)) return;
    const previous = ordinalByMessageId.get(item.messageId);
    if (previous === undefined || item.ordinal < previous) {
      ordinalByMessageId.set(item.messageId, item.ordinal);
    }
  };
  for (const row of projection.visibleTurnItems) {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) continue;
    recordOrdinal(row.item);
  }
  for (const item of projection.turnItems) {
    recordOrdinal(item);
  }
  for (const row of olderItems) {
    if (row.visibility !== "local" && row.sourceThreadId !== projection.thread.id) continue;
    recordOrdinal(row.item);
  }

  const runOrdinalById = new Map<string, number>();
  const unstartedRunIds = new Set<string>();
  const unstartedUserMessageIds = new Set<string>();
  for (const run of projection.runs) {
    runOrdinalById.set(run.id, run.ordinal);
    if (run.status === "queued" || (run.startedAt === null && run.status !== "rolled_back")) {
      unstartedRunIds.add(run.id);
      unstartedUserMessageIds.add(run.userMessageId);
    }
  }
  const isUnstartedMessage = (message: OrchestrationV2ConversationMessage): boolean =>
    unstartedUserMessageIds.has(message.id) ||
    (message.runId !== null && unstartedRunIds.has(message.runId));

  const shouldFlushBefore = (
    candidate: { readonly message: OrchestrationV2ConversationMessage; readonly ordinal: number },
    existing: OrchestrationV2ConversationMessage,
    existingOrdinal: number | undefined,
  ): boolean => {
    if (existingOrdinal !== undefined) {
      if (candidate.ordinal !== existingOrdinal) return candidate.ordinal < existingOrdinal;
      const createdDelta =
        DateTime.toEpochMillis(candidate.message.createdAt) -
        DateTime.toEpochMillis(existing.createdAt);
      if (createdDelta !== 0) return createdDelta < 0;
      return candidate.message.id < existing.id;
    }
    if (isUnstartedMessage(existing) && !isUnstartedMessage(candidate.message)) return true;
    const existingRunOrdinal =
      existing.runId === null ? undefined : runOrdinalById.get(existing.runId);
    const candidateRunOrdinal =
      candidate.message.runId === null ? undefined : runOrdinalById.get(candidate.message.runId);
    if (
      existingRunOrdinal !== undefined &&
      candidateRunOrdinal !== undefined &&
      candidateRunOrdinal !== existingRunOrdinal
    ) {
      return candidateRunOrdinal < existingRunOrdinal;
    }
    const createdDelta =
      DateTime.toEpochMillis(candidate.message.createdAt) -
      DateTime.toEpochMillis(existing.createdAt);
    if (createdDelta !== 0) return createdDelta < 0;
    if (existing.workflowScript === true) return false;
    if (existing.runId !== null && existing.runId === candidate.message.runId) {
      if (existing.role === "user" && candidate.message.role === "assistant") return false;
      if (existing.role === "assistant" && candidate.message.role === "user") return true;
    }
    return true;
  };

  const merged: OrchestrationV2ConversationMessage[] = [];
  let next = 0;
  for (const existing of projection.messages) {
    const existingOrdinal = ordinalByMessageId.get(existing.id);
    while (
      next < restored.length &&
      shouldFlushBefore(restored[next]!, existing, existingOrdinal)
    ) {
      merged.push(restored[next++]!.message);
    }
    merged.push(existing);
  }
  while (next < restored.length) {
    merged.push(restored[next++]!.message);
  }
  return { ...projection, messages: merged };
}

/** Adds deferred/older messages in turn-item ordinal order; a record already held stays. */
export function mergeOlderMessagesIntoProjection(
  projection: OrchestrationV2ThreadProjection,
  olderMessages: ReadonlyArray<OrchestrationV2ConversationMessage> | undefined,
): OrchestrationV2ThreadProjection {
  if (olderMessages === undefined || olderMessages.length === 0) return projection;
  const rolledBackRuns = new Set(
    projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const held = new Set(projection.messages.map((message) => message.id));
  const added: OrchestrationV2ConversationMessage[] = [];
  for (const message of olderMessages) {
    if (held.has(message.id)) continue;
    if (message.runId !== null && rolledBackRuns.has(message.runId)) continue;
    held.add(message.id);
    added.push(message);
  }
  if (added.length === 0) return projection;
  const ordinalByMessageId = new Map<string, number>();
  for (const row of projection.visibleTurnItems) {
    if (row.item.type === "user_message" || row.item.type === "assistant_message") {
      const existing = ordinalByMessageId.get(row.item.messageId);
      if (existing === undefined || row.item.ordinal < existing) {
        ordinalByMessageId.set(row.item.messageId, row.item.ordinal);
      }
    }
  }
  for (const item of projection.turnItems) {
    if (
      (item.type === "user_message" || item.type === "assistant_message") &&
      (item.runId === null || !rolledBackRuns.has(item.runId))
    ) {
      const existing = ordinalByMessageId.get(item.messageId);
      if (existing === undefined || item.ordinal < existing) {
        ordinalByMessageId.set(item.messageId, item.ordinal);
      }
    }
  }
  const runOrdinalById = new Map<string, number>();
  const unstartedRunIds = new Set<string>();
  const unstartedUserMessageIds = new Set<string>();
  for (const run of projection.runs) {
    runOrdinalById.set(run.id, run.ordinal);
    if (run.status === "queued" || (run.startedAt === null && run.status !== "rolled_back")) {
      unstartedRunIds.add(run.id);
      unstartedUserMessageIds.add(run.userMessageId);
    }
  }
  const isUnstartedMessage = (message: OrchestrationV2ConversationMessage): boolean =>
    unstartedUserMessageIds.has(message.id) ||
    (message.runId !== null && unstartedRunIds.has(message.runId));
  const withoutOrdinal: OrchestrationV2ConversationMessage[] = [];
  const withOrdinal: Array<{
    readonly message: OrchestrationV2ConversationMessage;
    readonly ordinal: number;
  }> = [];
  for (const message of added) {
    const ordinal = ordinalByMessageId.get(message.id);
    if (ordinal === undefined) withoutOrdinal.push(message);
    else withOrdinal.push({ message, ordinal });
  }
  withOrdinal.sort((left, right) => {
    if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
    const createdDelta =
      DateTime.toEpochMillis(left.message.createdAt) -
      DateTime.toEpochMillis(right.message.createdAt);
    if (createdDelta !== 0) return createdDelta;
    return left.message.id < right.message.id ? -1 : left.message.id > right.message.id ? 1 : 0;
  });
  const shouldFlushBefore = (
    candidate: { readonly message: OrchestrationV2ConversationMessage; readonly ordinal: number },
    existing: OrchestrationV2ConversationMessage,
    existingOrdinal: number | undefined,
  ): boolean => {
    if (existingOrdinal !== undefined) {
      if (candidate.ordinal !== existingOrdinal) return candidate.ordinal < existingOrdinal;
      const createdDelta =
        DateTime.toEpochMillis(candidate.message.createdAt) -
        DateTime.toEpochMillis(existing.createdAt);
      if (createdDelta !== 0) return createdDelta < 0;
      return candidate.message.id < existing.id;
    }
    if (existing.workflowScript === true && candidate.message.workflowScript !== true) {
      return false;
    }
    if (candidate.message.workflowScript === true && existing.workflowScript !== true) {
      return true;
    }
    if (isUnstartedMessage(existing)) return true;
    const existingRunOrdinal =
      existing.runId === null ? undefined : runOrdinalById.get(existing.runId);
    const candidateRunOrdinal =
      candidate.message.runId === null ? undefined : runOrdinalById.get(candidate.message.runId);
    if (
      existingRunOrdinal !== undefined &&
      candidateRunOrdinal !== undefined &&
      candidateRunOrdinal !== existingRunOrdinal
    ) {
      return candidateRunOrdinal < existingRunOrdinal;
    }
    return (
      DateTime.toEpochMillis(candidate.message.createdAt) <=
      DateTime.toEpochMillis(existing.createdAt)
    );
  };
  const merged: OrchestrationV2ConversationMessage[] = [...withoutOrdinal];
  let next = 0;
  for (const existing of projection.messages) {
    const existingOrdinal = ordinalByMessageId.get(existing.id);
    while (
      next < withOrdinal.length &&
      shouldFlushBefore(withOrdinal[next]!, existing, existingOrdinal)
    ) {
      merged.push(withOrdinal[next++]!.message);
    }
    merged.push(existing);
  }
  while (next < withOrdinal.length) {
    merged.push(withOrdinal[next++]!.message);
  }
  return { ...projection, messages: merged };
}

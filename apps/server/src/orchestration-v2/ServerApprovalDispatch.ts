import { NodeId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  isServerApprovalRequestId,
  SERVER_APPROVAL_PROVIDER_SESSION_ID,
  SERVER_APPROVAL_REQUEST_ID_PREFIX,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderApprovalOption } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";

import { OrchestratorDispatchError } from "./Orchestrator.ts";
import type * as ProjectionStore from "./ProjectionStore.ts";

function sameApprovalOptions(
  left: ReadonlyArray<ProviderApprovalOption> | undefined,
  right: ReadonlyArray<ProviderApprovalOption>,
): boolean {
  const a = left ?? [];
  if (a.length !== right.length) return false;
  return a.every(
    (opt, i) =>
      opt.decision === right[i]?.decision &&
      opt.label === right[i]?.label &&
      opt.warning === right[i]?.warning &&
      opt.tone === right[i]?.tone &&
      opt.inlinePrimary === right[i]?.inlinePrimary,
  );
}

interface ServerApprovalDispatchDeps {
  readonly projectionStore: ProjectionStore.ProjectionStoreV2["Service"];
  readonly mapDispatchError: (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
  ) => <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, OrchestratorDispatchError, R>;
  readonly emit: (
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    command: OrchestrationV2ServerCommand,
  ) => <Event extends OrchestrationV2DomainEvent>(
    event: Omit<Event, "id">,
  ) => Effect.Effect<Event, OrchestratorDispatchError>;
}

export const dispatchServerApprovalOpen = Effect.fn("ServerApprovalDispatch.open")(function* (
  deps: ServerApprovalDispatchDeps,
  command: Extract<OrchestrationV2InternalCommand, { readonly type: "server_approval.open" }>,
  events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
) {
  if (!isServerApprovalRequestId(command.requestId)) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: `Server approval request id must start with "${SERVER_APPROVAL_REQUEST_ID_PREFIX}": ${command.requestId}`,
    });
  }
  const thread = yield* deps.projectionStore
    .getThread(command.threadId)
    .pipe(deps.mapDispatchError(command));
  if (thread.deletedAt !== null) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: `Thread ${command.threadId} was deleted.`,
    });
  }
  const existing = yield* deps.projectionStore
    .getRuntimeRequest(command.threadId, command.requestId)
    .pipe(deps.mapDispatchError(command));
  const now = yield* DateTime.now;
  const emitEvent = deps.emit(events, command);
  const turnItemId = TurnItemId.make(`turn-item:${command.requestId}`);
  if (existing !== undefined) {
    if (existing.status !== "pending") return;
    const existingItem = yield* deps.projectionStore
      .getTurnItem({ threadId: command.threadId, itemId: turnItemId })
      .pipe(deps.mapDispatchError(command));
    if (existingItem === null || existingItem.type !== "approval_request") return;
    const nextTitle = command.appName ?? "Approval required";
    const sameExpiresAt =
      (existingItem.expiresAt === undefined && command.expiresAt === undefined) ||
      (existingItem.expiresAt !== undefined &&
        command.expiresAt !== undefined &&
        DateTime.toEpochMillis(existingItem.expiresAt) ===
          DateTime.toEpochMillis(command.expiresAt));
    const samePresentation =
      sameExpiresAt &&
      existingItem.prompt === command.prompt &&
      existingItem.reason === command.reason &&
      existingItem.appName === command.appName &&
      existingItem.title === nextTitle &&
      sameApprovalOptions(existingItem.options, command.options);
    if (samePresentation) return;
    const {
      reason: _oldReason,
      appName: _oldAppName,
      expiresAt: _oldExpiresAt,
      ...baseItem
    } = existingItem;
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(existingItem.nodeId === null ? {} : { nodeId: existingItem.nodeId }),
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: {
        ...baseItem,
        title: nextTitle,
        updatedAt: now,
        prompt: command.prompt,
        ...(command.reason === undefined ? {} : { reason: command.reason }),
        ...(command.appName === undefined ? {} : { appName: command.appName }),
        options: command.options,
        ...(command.expiresAt === undefined ? {} : { expiresAt: command.expiresAt }),
      },
    });
    return;
  }

  let currentThread = thread;
  if (currentThread.snoozedUntil != null) {
    currentThread = { ...currentThread, snoozedUntil: null, snoozedAt: null, updatedAt: now };
    yield* emitEvent({
      type: "thread.unsnoozed",
      threadId: command.threadId,
      providerInstanceId: currentThread.providerInstanceId,
      occurredAt: now,
      payload: currentThread,
    });
  }
  if (currentThread.settledOverride === "settled" || currentThread.settledAt !== null) {
    currentThread = {
      ...currentThread,
      settledOverride: null,
      settledAt: null,
      unsettledAt: now,
      updatedAt: now,
    };
    yield* emitEvent({
      type: "thread.unsettled",
      threadId: command.threadId,
      providerInstanceId: currentThread.providerInstanceId,
      occurredAt: now,
      payload: currentThread,
    });
  }
  const nodeId = NodeId.make(`node:${command.requestId}`);
  const ordinal = yield* deps.projectionStore
    .getNextTurnItemOrdinal(command.threadId)
    .pipe(deps.mapDispatchError(command));
  const node: OrchestrationV2ExecutionNode = {
    id: nodeId,
    threadId: command.threadId,
    runId: null,
    parentNodeId: null,
    rootNodeId: nodeId,
    kind: "approval_request",
    status: "waiting",
    countsForRun: false,
    providerThreadId: thread.activeProviderThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: command.requestId,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: null,
  };
  yield* emitEvent({
    type: "node.updated",
    threadId: command.threadId,
    nodeId,
    providerInstanceId: thread.providerInstanceId,
    occurredAt: now,
    payload: node,
  });
  yield* emitEvent({
    type: "runtime-request.updated",
    threadId: command.threadId,
    nodeId,
    providerInstanceId: thread.providerInstanceId,
    occurredAt: now,
    payload: {
      id: command.requestId,
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind: command.requestKind,
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: SERVER_APPROVAL_PROVIDER_SESSION_ID,
      },
      createdAt: now,
      resolvedAt: null,
    },
  });
  yield* emitEvent({
    type: "turn-item.updated",
    threadId: command.threadId,
    nodeId,
    providerInstanceId: thread.providerInstanceId,
    occurredAt: now,
    payload: {
      id: turnItemId,
      threadId: command.threadId,
      runId: null,
      nodeId,
      providerThreadId: thread.activeProviderThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "waiting",
      title: command.appName ?? "Approval required",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "approval_request",
      requestId: command.requestId,
      requestKind: command.requestKind,
      prompt: command.prompt,
      ...(command.reason === undefined ? {} : { reason: command.reason }),
      ...(command.appName === undefined ? {} : { appName: command.appName }),
      options: command.options,
      ...(command.expiresAt === undefined ? {} : { expiresAt: command.expiresAt }),
    },
  });
});

export const dispatchServerApprovalClose = Effect.fn("ServerApprovalDispatch.close")(function* (
  deps: ServerApprovalDispatchDeps,
  command: Extract<OrchestrationV2InternalCommand, { readonly type: "server_approval.close" }>,
  events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
) {
  const context = yield* deps.projectionStore
    .getRuntimeResponseContext(command.threadId, command.requestId)
    .pipe(deps.mapDispatchError(command));
  const request = context.request;
  if (request === undefined) return;
  const expiringResolved = request.status === "resolved" && command.status === "expired";
  if (request.status !== "pending" && !expiringResolved) return;
  const { decision: _decision, feedback: _feedback, ...undecided } = request;

  const now = yield* DateTime.now;
  const emitEvent = deps.emit(events, command);
  const terminalStatus =
    command.status === "resolved" && command.decision !== "decline" && command.decision !== "cancel"
      ? ("completed" as const)
      : ("cancelled" as const);
  yield* emitEvent({
    type: "runtime-request.updated",
    threadId: command.threadId,
    nodeId: request.nodeId,
    occurredAt: now,
    payload: {
      ...(expiringResolved ? undecided : request),
      status: command.status,
      resolvedAt: now,
      ...(command.decision === undefined ? {} : { decision: command.decision }),
    },
  });
  if (context.node !== undefined) {
    yield* emitEvent({
      type: "node.updated",
      threadId: command.threadId,
      ...(context.node.runId === null ? {} : { runId: context.node.runId }),
      nodeId: context.node.id,
      occurredAt: now,
      payload: {
        ...context.node,
        status: terminalStatus,
        completedAt: now,
      },
    });
  }
  if (context.item !== undefined) {
    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(context.item.runId === null ? {} : { runId: context.item.runId }),
      ...(context.item.nodeId === null ? {} : { nodeId: context.item.nodeId }),
      occurredAt: now,
      payload: {
        ...context.item,
        status: terminalStatus,
        completedAt: now,
        updatedAt: now,
      },
    });
  }
});

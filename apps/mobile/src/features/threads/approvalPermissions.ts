import { useAtomValue } from "@effect/atom-react";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { isServerApprovalRequestId } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentSession, readEnvironmentScope, sessionHasScope } from "../../state/session";

export const SERVER_APPROVAL_REQUIRED_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthAccessWriteScope,
];

const EMPTY_SESSION_ATOM = Atom.make(AsyncResult.initial<AuthSessionState>());

export function requiredScopesForApproval(
  requestId: RuntimeRequestId,
): ReadonlyArray<AuthEnvironmentScope> {
  return isServerApprovalRequestId(requestId)
    ? SERVER_APPROVAL_REQUIRED_SCOPES
    : [AuthOrchestrationOperateScope];
}

export function canRespondToApprovalRequest(
  environmentId: EnvironmentId,
  requestId: RuntimeRequestId,
): boolean {
  return requiredScopesForApproval(requestId).every((scope) =>
    readEnvironmentScope(environmentId, scope),
  );
}

export function useCanRespondToApproval(
  environmentId: EnvironmentId | null,
  requestId: RuntimeRequestId | null,
): boolean {
  const atom =
    environmentId === null
      ? EMPTY_SESSION_ATOM
      : environmentSession.sessionStateAtom(environmentId);
  return useAtomValue(atom, (result) => {
    if (environmentId === null || requestId === null) return false;
    return requiredScopesForApproval(requestId).every((scope) => sessionHasScope(result, scope));
  });
}

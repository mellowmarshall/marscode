import { useAtomValue } from "@effect/atom-react";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  isServerApprovalRequestId,
  type AuthEnvironmentScope,
  type EnvironmentId,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentSession, readEnvironmentScope, sessionHasScope } from "../../state/session";

export const SERVER_APPROVAL_REQUIRED_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthAccessWriteScope,
];

const EMPTY_SESSION_ATOM = Atom.make(
  AsyncResult.initial<import("@t3tools/contracts").AuthSessionState>(),
);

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

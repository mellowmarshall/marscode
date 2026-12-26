import { useAtomValue } from "@effect/atom-react";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { environmentSession, sessionHasScope } from "../../state/server.ts";
import { requiredScopesForApproval } from "./approvalScopes.ts";

const EMPTY_SESSION_ATOM = Atom.make(AsyncResult.initial<AuthSessionState>());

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

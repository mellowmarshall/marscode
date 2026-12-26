import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import type { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { isServerApprovalRequestId } from "@t3tools/contracts/orchestrationV2";

export const SERVER_APPROVAL_REQUIRED_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
  AuthAccessWriteScope,
];

export function requiredScopesForApproval(
  requestId: RuntimeRequestId,
): ReadonlyArray<AuthEnvironmentScope> {
  return isServerApprovalRequestId(requestId)
    ? SERVER_APPROVAL_REQUIRED_SCOPES
    : [AuthOrchestrationOperateScope];
}

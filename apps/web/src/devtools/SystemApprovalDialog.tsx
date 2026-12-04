/**
 * Modal for server-initiated `ship-queue-system` host-guard approvals (such as CI host root apt
 * provisioning). Orphan external requests with empty `threadId` and any other session stay excluded.
 */
import { useState } from "react";
import type { PendingGuardRequest } from "@t3tools/guard-protocol/protocol";
import { msg, T, useGT } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../components/ui/dialog";
import { fetchDevtoolsJson } from "./devtoolsClient";
import { removePendingGuard, useDevtoolsSelector, type FleetGuardRequest } from "./devtoolsStore";
import { formatSafeCommandArgv, sanitizeApprovalDisplayText } from "./threadApprovals";

export const SYSTEM_APPROVAL_SESSION = "ship-queue-system";

/** True only for trusted server-initiated system approvals (never orphan external socket requests). */
function isSystemGuardRequest(req: PendingGuardRequest): boolean {
  return !req.threadId && req.session === SYSTEM_APPROVAL_SESSION;
}

function selectPendingSystemApprovals(
  pendingByEnv: ReadonlyMap<string, ReadonlyArray<FleetGuardRequest>>,
  nowMs = Date.now(),
): ReadonlyArray<FleetGuardRequest> {
  const out: FleetGuardRequest[] = [];
  for (const list of pendingByEnv.values()) {
    for (const item of list) {
      if (!isSystemGuardRequest(item.request)) continue;
      const expMs = Date.parse(item.request.expiresAt);
      if (Number.isFinite(expMs) && expMs <= nowMs) continue;
      out.push(item);
    }
  }
  return out;
}

export function SystemApprovalDialog() {
  const gt = useGT();
  const pendingByEnv = useDevtoolsSelector((s) => s.pendingByEnv);
  const queue = selectPendingSystemApprovals(pendingByEnv);
  const active = queue[0] ?? null;

  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{
    readonly requestId: string;
    readonly text: string;
  } | null>(null);

  if (!active) return null;

  const { environmentId, environmentLabel, request } = active;
  const busy = submittingId === request.requestId;
  const errorText = errorState?.requestId === request.requestId ? errorState.text : null;
  const refusalText = sanitizeApprovalDisplayText(request.refusal, 1000);
  const reasonText = sanitizeApprovalDisplayText(request.proposedReason, 400);
  const cmdText = formatSafeCommandArgv(request.command);
  const cwdText = sanitizeApprovalDisplayText(request.cwd, 160);

  const handleDecision = async (decision: "approve" | "deny") => {
    if (busy) return;
    setSubmittingId(request.requestId);
    setErrorState(null);
    try {
      const body =
        decision === "approve"
          ? {
              decision: "approve",
              scope: "once",
              reason: request.proposedReason || "Approved via T3 system approval",
            }
          : {
              decision: "deny",
              reason: "Denied by owner in T3 Code",
            };
      const res = await fetchDevtoolsJson<{ readonly ok?: boolean; readonly error?: string }>(
        environmentId,
        `/guards/requests/${encodeURIComponent(request.requestId)}/resolve`,
        {
          method: "POST",
          body,
        },
      );
      if (!res.ok || res.data?.ok === false) {
        if (res.status === 404) {
          removePendingGuard(environmentId, request.requestId);
        } else {
          setErrorState({
            requestId: request.requestId,
            text:
              sanitizeApprovalDisplayText(res.data?.error ?? res.error, 240) ||
              gt(msg("Failed to resolve system approval request.")),
          });
        }
      } else {
        removePendingGuard(environmentId, request.requestId);
      }
    } catch (err) {
      setErrorState({
        requestId: request.requestId,
        text:
          sanitizeApprovalDisplayText(err instanceof Error ? err.message : String(err), 240) ||
          gt(msg("Failed to resolve system approval request.")),
      });
    }
    setSubmittingId((curr) => (curr === request.requestId ? null : curr));
  };

  return (
    <Dialog open onOpenChange={() => {}}>
      <DialogPopup
        data-testid="system-approval-dialog"
        showCloseButton={false}
        className="w-[min(92vw,38rem)] max-w-2xl overflow-hidden"
      >
        <div className="flex items-start justify-between gap-3 border-b border-border/70 bg-muted/20 px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldAlertIcon className="size-4 shrink-0 text-warning" />
            <DialogTitle className="min-w-0">
              <span className="block truncate text-sm font-semibold">
                <T>System root approval needed</T>
              </span>
            </DialogTitle>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {environmentLabel ? (
              <Badge size="sm" variant="outline">
                {environmentLabel}
              </Badge>
            ) : null}
            {queue.length > 1 ? (
              <Badge size="sm" variant="secondary">
                {`1 / ${queue.length}`}
              </Badge>
            ) : null}
          </div>
        </div>

        <div className="space-y-3 px-5 py-4 text-sm">
          {reasonText ? <p className="text-foreground">{reasonText}</p> : null}
          {refusalText ? (
            <p className="rounded-md border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
              {refusalText}
            </p>
          ) : null}
          <div className="space-y-1">
            <div className="text-xs font-medium text-muted-foreground">
              <T>Grant command</T>
              {cwdText ? <span className="ml-1.5 font-mono font-normal">({cwdText})</span> : null}
            </div>
            <pre className="max-h-36 overflow-auto rounded-md border border-border/70 bg-muted/40 p-2.5 font-mono text-xs text-foreground">
              <code>{cmdText}</code>
            </pre>
          </div>
          {errorText ? (
            <p role="alert" className="text-xs text-destructive">
              {errorText}
            </p>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border/70 bg-muted/10 px-5 py-3">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void handleDecision("deny")}
          >
            <T>Deny</T>
          </Button>
          <Button
            variant="default"
            size="sm"
            disabled={busy}
            onClick={() => void handleDecision("approve")}
          >
            <T>Approve once</T>
          </Button>
        </div>
      </DialogPopup>
    </Dialog>
  );
}

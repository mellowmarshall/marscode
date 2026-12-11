import type { EnvironmentId } from "@t3tools/contracts";
import { T, Var, useGT } from "gt-react";
import { PackageIcon, RefreshCwIcon } from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { fetchDevtoolsJson } from "./devtoolsClient";
import {
  depScanKey,
  expandDepHolds,
  markRepoDepsDeciding,
  markRepoDepsScanning,
  refreshSharedShipQueueDeps,
  sanitizeDepDisplayText,
} from "./devtoolsDepsStore";
import type { ShipQueueDepRepoSummary } from "./devtoolsShipQueueTypes";

interface ShipQueueDepsStripProps {
  readonly environmentId: EnvironmentId;
  readonly repos: ReadonlyArray<ShipQueueDepRepoSummary>;
  readonly scanningRepos: Readonly<Record<string, string | null>>;
  readonly decidingRepos: Readonly<Record<string, string | null>>;
  readonly onError: (message: string | null) => void;
}

const ACTIVE_ATTEMPT_STATES: ReadonlySet<string> = new Set([
  "preparing",
  "ready",
  "failed",
  "merging",
  "cancelling",
]);

function isRepoRelevant(repo: ShipQueueDepRepoSummary): boolean {
  if (repo.exempt) return false;
  return (
    repo.holding ||
    (repo.vulnerabilityCount ?? 0) > 0 ||
    Boolean(repo.attemptStatus && ACTIVE_ATTEMPT_STATES.has(repo.attemptStatus))
  );
}

function formatVulnSummary(repo: ShipQueueDepRepoSummary): string | null {
  const vulns = repo.vulnerabilities;
  if (!vulns || vulns.length === 0) return null;
  const shown = vulns.slice(0, 2).map((v) => {
    const cve = v.aliases?.find((a) => a.startsWith("CVE-"));
    return `${v.packageName} (${cve ?? v.id})`;
  });
  return vulns.length > 2 ? `${shown.join(", ")} +${vulns.length - 2}` : shown.join(", ");
}

export function ShipQueueDepsStrip({
  environmentId,
  repos,
  scanningRepos,
  decidingRepos,
  onError,
}: ShipQueueDepsStripProps) {
  const gt = useGT();
  const visible = expandDepHolds(repos).filter(isRepoRelevant);
  if (visible.length === 0) return null;

  const triggerScan = async (item: ShipQueueDepRepoSummary) => {
    onError(null);
    const res = await fetchDevtoolsJson<{
      readonly ok?: boolean;
      readonly error?: string;
      readonly data?: { readonly started?: boolean; readonly reason?: string } | null;
    }>(environmentId, "/approvals/respond", {
      method: "POST",
      body: {
        kind: "dep",
        action: "scan",
        repo: item.repo,
        ...(item.reportScope === "checkout" && item.checkoutPath
          ? { checkout: item.checkoutPath }
          : {}),
      },
    });
    if (!res.ok || res.data?.ok === false) {
      onError(
        sanitizeDepDisplayText(res.data?.error ?? res.error, 240) ||
          gt`Failed to start dependency scan.`,
      );
      return;
    }
    if (res.data?.data?.started === false) {
      onError(
        sanitizeDepDisplayText(res.data.data.reason, 240) || gt`The dependency scan did not start.`,
      );
      return;
    }
    markRepoDepsScanning(environmentId, item.repo, depScanKey(item));
  };

  const triggerDecision = async (item: ShipQueueDepRepoSummary, decision: "approve" | "reject") => {
    if (!item.reportId) return;
    onError(null);
    const res = await fetchDevtoolsJson<{ readonly ok?: boolean; readonly error?: string }>(
      environmentId,
      "/approvals/respond",
      {
        method: "POST",
        body: { kind: "dep", action: decision, repo: item.repo, reportId: item.reportId },
      },
    );
    if (!res.ok || res.data?.ok === false) {
      onError(
        sanitizeDepDisplayText(res.data?.error ?? res.error, 240) ||
          gt`Failed to submit dependency decision.`,
      );
      return;
    }
    markRepoDepsDeciding(environmentId, item.repo, depScanKey(item));
    refreshSharedShipQueueDeps(environmentId);
  };

  const hasVulns = visible.some((item) => (item.vulnerabilityCount ?? 0) > 0);
  const holding = visible.some((item) => item.holding);
  const pending = visible.some((item) => item.pendingCount > 0);
  const accent = hasVulns
    ? "border-destructive/40 bg-linear-to-r from-destructive/12 via-card to-card"
    : holding
      ? "border-warning/40 bg-linear-to-r from-warning/12 via-card to-card"
      : pending
        ? "border-info/35 bg-linear-to-r from-info/12 via-card to-card"
        : "border-border bg-card";

  return (
    <div
      className={`overflow-hidden rounded-xl border shadow-xs inset-shadow-2xs inset-shadow-foreground/8 ${accent}`}
    >
      <div className="flex items-center gap-2 border-b border-border/75 px-3 py-1.5 text-3xs font-semibold uppercase tracking-wider text-muted-foreground">
        <PackageIcon
          className={`size-3 ${hasVulns ? "text-destructive-foreground" : holding ? "text-warning" : pending ? "text-info-foreground" : ""}`}
        />
        <span>
          <T>Dependencies</T>
        </span>
        <span className="rounded-full bg-muted/80 px-1.5 font-mono font-medium tabular-nums dark:bg-code">
          {visible.length}
        </span>
      </div>
      <div className="divide-y divide-border/75">
        {visible.map((item) => {
          const key = depScanKey(item);
          const scanning = scanningRepos[item.repo] === key;
          const deciding = decidingRepos[item.repo] === key;
          const busy = scanning || deciding;
          const failedSameReport =
            item.attemptStatus === "failed" &&
            (!item.attemptReportId || item.attemptReportId === item.reportId);
          const failedBlockingApprove =
            item.attemptStatus === "failed" && (!item.attemptAuto || failedSameReport);
          const failedAutoCanDecide =
            Boolean(item.attemptAuto) &&
            item.attemptStatus === "failed" &&
            item.attemptReportId !== item.reportId;
          const failedHoldingCanDefer = item.holding && item.attemptStatus === "failed";
          const hasActiveAttempt =
            item.attemptStatus !== null &&
            ACTIVE_ATTEMPT_STATES.has(item.attemptStatus) &&
            !failedAutoCanDecide &&
            !failedHoldingCanDefer;
          const isCheckout = item.reportScope === "checkout";
          const canDecide =
            Boolean(item.reportId) &&
            !hasActiveAttempt &&
            (!isCheckout || !item.error || item.status === "incomplete");
          const canApprove =
            !isCheckout &&
            !failedBlockingApprove &&
            canDecide &&
            item.status === "pending" &&
            item.pendingCount > 0;
          const vulnSummary = formatVulnSummary(item);
          return (
            <div
              key={`${item.repo}:${item.checkoutPath ?? "main"}`}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs transition-colors hover:bg-muted/20"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="rounded-md border border-border bg-muted/60 px-1.5 py-px font-mono text-2xs font-medium text-foreground dark:bg-code">
                  {item.repo}
                </span>
                {isCheckout ? (
                  <Badge size="sm" variant="outline">
                    <T>Branch</T>
                  </Badge>
                ) : null}
                {(item.vulnerabilityCount ?? 0) > 0 ? (
                  <Badge size="sm" variant="error">
                    {item.vulnerabilityCount} CVE
                  </Badge>
                ) : null}
                {item.holding ? (
                  <Badge size="sm" variant="warning">
                    <T>Holding</T>
                  </Badge>
                ) : null}
                {item.pendingCount > 0 ? (
                  <Badge size="sm" variant="info">
                    <T>
                      <Var>{item.pendingCount}</Var> pending
                    </T>
                  </Badge>
                ) : null}
                {item.waitingCount > 0 ? (
                  <Badge size="sm" variant="outline">
                    <T>
                      <Var>{item.waitingCount}</Var> waiting
                    </T>
                  </Badge>
                ) : null}
                {item.heldCount > 0 ? (
                  <Badge size="sm" variant="outline">
                    <T>
                      <Var>{item.heldCount}</Var> held
                    </T>
                  </Badge>
                ) : null}
                {item.attemptStatus ? (
                  <Badge size="sm" variant={item.attemptStatus === "failed" ? "error" : "info"}>
                    <Var>{item.attemptStatus}</Var>
                  </Badge>
                ) : null}
                {item.attemptBranch ? (
                  <span className="truncate font-mono text-2xs text-muted-foreground">
                    {item.attemptBranch}
                  </span>
                ) : null}
                {vulnSummary ? (
                  <span className="truncate font-mono text-2xs text-destructive-foreground">
                    {sanitizeDepDisplayText(vulnSummary, 120)}
                  </span>
                ) : null}
                {item.error || item.attemptError ? (
                  <span className="truncate text-2xs text-destructive-foreground">
                    {sanitizeDepDisplayText(item.attemptError ?? item.error, 120)}
                  </span>
                ) : null}
              </div>
              <div className="flex items-center gap-1">
                {canApprove ? (
                  <Button
                    size="xs"
                    variant="success-outline"
                    disabled={busy}
                    onClick={() => void triggerDecision(item, "approve")}
                  >
                    <T>Approve</T>
                  </Button>
                ) : null}
                {canDecide ? (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void triggerDecision(item, "reject")}
                  >
                    {isCheckout ? <T>Defer (24h) &amp; ship</T> : <T>Defer (24h)</T>}
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={busy}
                  onClick={() => void triggerScan(item)}
                >
                  <RefreshCwIcon className={`size-3 ${scanning ? "animate-spin" : ""}`} />
                  {scanning ? <T>Scanning…</T> : <T>Rescan</T>}
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Dedicated `Reaper & Sweep` tab inside Fleet Console (storage scan, reaper actions, cleanup rules). */
import { useEffect, useRef, useState } from "react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ReaperProposalList,
  ReaperRuleProposalView,
} from "@t3tools/contracts/reaperProposals";
import { useNavigate } from "@tanstack/react-router";
import { T, Var, useGT } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import "./devtoolsSurface.css";
import { fetchDevtoolsJson } from "./devtoolsClient";
import type {
  ReaperCargoResult,
  ReaperPolicyDocument,
  ReaperRunPayload,
  ReaperStatus,
  StorageReviewLaunchPayload,
  StorageScanPayload,
} from "./devtoolsReaperTypes";
import { DevtoolsStateBanner } from "./DevtoolsStateBanner";
import { closeFleetConsole, type ConsoleActionFeedback } from "./devtoolsStore";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { formatBinaryBytes } from "../lib/formatBytes";
import { ReaperActionBar } from "./ReaperActionBar";
import {
  parseRuleDrafts,
  ReaperRulesEditor,
  toRuleDrafts,
  type RuleDraftItem,
} from "./ReaperRulesEditor";
import { ReaperProposalsPanel } from "./ReaperProposalsPanel";
import { ReaperStatusCards } from "./ReaperStatusCards";
import { ReaperWorktreeSweepPanel } from "./ReaperWorktreeSweepPanel";
import {
  patchReaperTabCache,
  readReaperTabCache,
  sanitizeReviewHost,
  unwrapExecPayload,
  type ExecJsonEnvelope,
} from "./reaperTabCache";

interface FleetReaperTabProps {
  readonly environmentId: EnvironmentId;
  readonly localHostName: string;
  readonly selectedHostName?: string | null;
  readonly isSelectedHostLocal?: boolean;
  readonly mergedWorktreesCount: number;
  readonly onFeedback: (fb: ConsoleActionFeedback) => void;
}

export function FleetReaperTab(props: FleetReaperTabProps) {
  return <FleetReaperTabInner key={props.environmentId} {...props} />;
}

function FleetReaperTabInner({
  environmentId,
  localHostName,
  selectedHostName = null,
  isSelectedHostLocal = true,
  mergedWorktreesCount,
  onFeedback,
}: FleetReaperTabProps) {
  const gt = useGT();
  const navigate = useNavigate();

  const initialCache = readReaperTabCache(environmentId);
  const [scan, setScan] = useState<StorageScanPayload | null>(() => initialCache?.scan ?? null);
  const [reaper, setReaper] = useState<ReaperStatus | null>(() => initialCache?.reaper ?? null);
  const [cargoDry, setCargoDry] = useState<ReaperCargoResult | null>(null);
  const [policyDoc, setPolicyDoc] = useState<ReaperPolicyDocument | null>(
    () => initialCache?.policyDoc ?? null,
  );
  const [rulesDraft, setRulesDraft] = useState<RuleDraftItem[]>(() =>
    initialCache?.policyDoc?.rules ? toRuleDrafts(initialCache.policyDoc.rules) : [],
  );
  const [proposals, setProposals] = useState<ReadonlyArray<ReaperRuleProposalView>>(
    () => initialCache?.proposals ?? [],
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const rulesDirtyRef = useRef(false);
  const policyLoadedRef = useRef(initialCache?.policyDoc != null);

  const parsedDrafts = parseRuleDrafts(rulesDraft);
  const rulesDirty =
    policyDoc !== null && JSON.stringify(policyDoc.rules) !== JSON.stringify(parsedDrafts.rules);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest dirty flag readable inside async policy-load callbacks without resetting fetch lifecycle
  useEffect(() => {
    rulesDirtyRef.current = rulesDirty;
  }, [rulesDirty]);

  const handleChangeRules = (updater: (prev: RuleDraftItem[]) => RuleDraftItem[]) => {
    setRulesDraft(updater);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- progressively refreshes scan, status, policy, and proposals on tab open or manual refresh
  useEffect(() => {
    const controller = new AbortController();
    const query = reloadTick > 0 ? { _r: String(reloadTick) } : undefined;
    const reqOpts = { ...(query ? { query } : {}), signal: controller.signal };
    const sectionErrors = new Map<string, string>();
    const syncError = () => {
      setLoadError(sectionErrors.size > 0 ? [...sectionErrors.values()].join(" · ") : null);
    };

    void fetchDevtoolsJson<StorageScanPayload>(environmentId, "/storage/scan", reqOpts).then(
      (scanRes) => {
        if (controller.signal.aborted) return;
        if (scanRes.ok && scanRes.data) {
          setScan(scanRes.data);
          patchReaperTabCache(environmentId, { scan: scanRes.data });
          sectionErrors.delete("scan");
        } else if (!scanRes.ok && scanRes.error) {
          sectionErrors.set("scan", `scan: ${scanRes.error}`);
        }
        syncError();
      },
    );

    void fetchDevtoolsJson<ExecJsonEnvelope<ReaperStatus> | ReaperStatus>(
      environmentId,
      "/reaper/status",
      reqOpts,
    ).then((reaperRes) => {
      if (controller.signal.aborted) return;
      if (reaperRes.ok && reaperRes.data) {
        const unwrapped = unwrapExecPayload<ReaperStatus>(reaperRes.data);
        if (unwrapped.ok && unwrapped.data) {
          setReaper(unwrapped.data);
          patchReaperTabCache(environmentId, { reaper: unwrapped.data });
          sectionErrors.delete("reaper");
        } else if (unwrapped.error) {
          sectionErrors.set("reaper", `reaper: ${unwrapped.error}`);
        }
      } else if (!reaperRes.ok && reaperRes.error) {
        sectionErrors.set("reaper", `reaper: ${reaperRes.error}`);
      }
      syncError();
    });

    void fetchDevtoolsJson<ReaperPolicyDocument>(environmentId, "/reaper/policy", reqOpts).then(
      (policyRes) => {
        if (controller.signal.aborted) return;
        if (policyRes.ok && policyRes.data) {
          setPolicyDoc(policyRes.data);
          patchReaperTabCache(environmentId, { policyDoc: policyRes.data });
          // Never overwrite unsaved user edits on background/post-action refresh.
          if (!policyLoadedRef.current || !rulesDirtyRef.current) {
            policyLoadedRef.current = true;
            setRulesDraft(
              toRuleDrafts(Array.isArray(policyRes.data.rules) ? policyRes.data.rules : []),
            );
          }
          sectionErrors.delete("policy");
        } else if (!policyRes.ok && policyRes.error) {
          sectionErrors.set("policy", `policy: ${policyRes.error}`);
        }
        syncError();
      },
    );

    void fetchDevtoolsJson<ReaperProposalList>(environmentId, "/reaper/proposals", reqOpts).then(
      (proposalsRes) => {
        if (controller.signal.aborted) return;
        if (proposalsRes.ok && Array.isArray(proposalsRes.data?.proposals)) {
          setProposals(proposalsRes.data.proposals);
          patchReaperTabCache(environmentId, { proposals: proposalsRes.data.proposals });
          sectionErrors.delete("proposals");
        } else if (!proposalsRes.ok && proposalsRes.error) {
          sectionErrors.set("proposals", `proposals: ${proposalsRes.error}`);
        }
        syncError();
      },
    );

    return () => controller.abort();
  }, [environmentId, reloadTick]);

  const localActionsDisabled = !isSelectedHostLocal;
  const reviewTargetHost =
    !isSelectedHostLocal && selectedHostName ? selectedHostName : localHostName;

  const handleSaveRules = async () => {
    if (!parsedDrafts.valid) return;
    setBusy("save-policy");
    onFeedback({ tone: "busy", text: gt`Saving cleanup rules…` });
    const res = await fetchDevtoolsJson<ReaperPolicyDocument & { readonly error?: string }>(
      environmentId,
      "/reaper/policy",
      { method: "POST", body: { rules: parsedDrafts.rules } },
    );
    setBusy(null);
    if (res.ok && res.data && !res.data.error) {
      policyLoadedRef.current = true;
      rulesDirtyRef.current = false;
      setPolicyDoc(res.data);
      patchReaperTabCache(environmentId, { policyDoc: res.data });
      setRulesDraft(toRuleDrafts(Array.isArray(res.data.rules) ? res.data.rules : []));
      setReloadTick((t) => t + 1);
      onFeedback({ tone: "ok", text: gt`Cleanup policy saved` });
    } else {
      onFeedback({
        tone: "error",
        text: res.data?.error ?? res.error ?? gt`Failed to save cleanup rules`,
      });
    }
  };

  const handleDecideProposal = async (
    proposal: ReaperRuleProposalView,
    decision: "accept" | "reject",
  ) => {
    setBusy("decide-proposal");
    const res = await fetchDevtoolsJson<ReaperProposalList & { readonly error?: string }>(
      environmentId,
      "/reaper/proposals/decide",
      { method: "POST", body: { id: proposal.id, decision } },
    );
    if (!res.ok || !res.data || res.data.error) {
      setBusy(null);
      onFeedback({
        tone: "error",
        text: res.data?.error ?? res.error ?? gt`Failed to update the proposed rule`,
      });
      return;
    }
    setProposals(res.data.proposals);
    patchReaperTabCache(environmentId, { proposals: res.data.proposals });
    if (decision === "accept") {
      const policyRes = await fetchDevtoolsJson<ReaperPolicyDocument>(
        environmentId,
        "/reaper/policy",
      );
      if (policyRes.ok && policyRes.data) {
        const saved = policyRes.data;
        setPolicyDoc(saved);
        patchReaperTabCache(environmentId, { policyDoc: saved });
        // Keep unsaved edits and add only the accepted rule to them, so a later save keeps it.
        setRulesDraft((prev) =>
          rulesDirtyRef.current
            ? [
                ...prev,
                ...toRuleDrafts(
                  saved.rules.filter(
                    (r) => r.path === proposal.path && !prev.some((d) => d.path.trim() === r.path),
                  ),
                ),
              ]
            : toRuleDrafts(saved.rules),
        );
      }
    }
    setBusy(null);
    onFeedback({
      tone: "ok",
      text:
        decision === "accept"
          ? gt`Added cleanup rule for ${{ path: proposal.path }}`
          : gt`Rejected proposed rule for ${{ path: proposal.path }}`,
    });
  };

  const handleCargoDryRun = async () => {
    setBusy("cargo-dry");
    onFeedback({ tone: "busy", text: gt`Running Cargo reap dry-run…` });
    const res = await fetchDevtoolsJson<ExecJsonEnvelope<ReaperCargoResult> | ReaperCargoResult>(
      environmentId,
      "/reaper/cargo-dry-run",
    );
    setBusy(null);
    const unwrapped = res.ok && res.data ? unwrapExecPayload<ReaperCargoResult>(res.data) : null;
    if (unwrapped?.ok && unwrapped.data) {
      setCargoDry(unwrapped.data);
      if (unwrapped.data.aborted_reason) {
        onFeedback({
          tone: "error",
          text: gt`Cargo dry-run aborted: ${{ detail: unwrapped.data.aborted_reason }}`,
        });
      } else {
        const freed = (unwrapped.data.removed_bytes ?? 0) + (unwrapped.data.incremental_bytes ?? 0);
        onFeedback({
          tone: "ok",
          text: gt`Dry-run: ${{ bytes: formatBinaryBytes(freed) }} reclaimable across ${{ dirs: unwrapped.data.build_dirs ?? 0 }} build dirs`,
        });
      }
    } else {
      onFeedback({
        tone: "error",
        text: unwrapped?.error ?? res.error ?? gt`Cargo dry-run failed`,
      });
    }
  };

  const handleRunReaper = async (cargoOnly: boolean) => {
    setBusy(cargoOnly ? "reap-cargo" : "reap-all");
    onFeedback({
      tone: "busy",
      text: cargoOnly ? gt`Reaping stale Cargo targets…` : gt`Running full reaper pass…`,
    });
    const res = await fetchDevtoolsJson<ExecJsonEnvelope<ReaperRunPayload> | ReaperRunPayload>(
      environmentId,
      "/reaper/run",
      {
        method: "POST",
        body: { cargoOnly },
      },
    );
    setBusy(null);
    const unwrapped = res.ok && res.data ? unwrapExecPayload<ReaperRunPayload>(res.data) : null;
    if (res.ok && unwrapped?.ok && unwrapped.data) {
      setReloadTick((t) => t + 1);
      const reasons = [
        unwrapped.data.aborted_reason,
        unwrapped.data.sweeps_refused,
        unwrapped.data.cargo?.aborted_reason,
        unwrapped.data.worktree_sweep?.error,
      ].filter((r): r is string => typeof r === "string" && r.trim().length > 0);
      if (reasons.length > 0) {
        onFeedback({
          tone: "error",
          text: gt`Reaper pass finished with warnings: ${{ detail: reasons.join(" · ") }}`,
        });
      } else {
        onFeedback({
          tone: "ok",
          text: cargoOnly ? gt`Cargo targets reaped` : gt`Reaper pass completed`,
        });
      }
    } else {
      onFeedback({
        tone: "error",
        text: unwrapped?.error ?? res.error ?? gt`Reaper run failed`,
      });
    }
  };

  const handleRefreshScan = async () => {
    setBusy("scan-refresh");
    onFeedback({ tone: "busy", text: gt`Refreshing storage scan…` });
    const res = await fetchDevtoolsJson<StorageScanPayload>(
      environmentId,
      "/storage/scan/refresh",
      { method: "POST", body: {} },
    );
    if (res.ok && res.data) {
      setScan(res.data);
      patchReaperTabCache(environmentId, { scan: res.data });
      const statusRes = await fetchDevtoolsJson<ExecJsonEnvelope<ReaperStatus> | ReaperStatus>(
        environmentId,
        "/reaper/status",
      );
      if (statusRes.ok && statusRes.data) {
        const unwrapped = unwrapExecPayload<ReaperStatus>(statusRes.data);
        if (unwrapped.ok && unwrapped.data) {
          setReaper(unwrapped.data);
          patchReaperTabCache(environmentId, { reaper: unwrapped.data });
        }
      }
      onFeedback({ tone: "ok", text: gt`Storage scan refreshed` });
    } else {
      onFeedback({ tone: "error", text: res.error ?? gt`Failed to refresh storage scan` });
    }
    setBusy(null);
  };

  const handleStartAgentReview = async () => {
    setBusy("agent-review");
    onFeedback({
      tone: "busy",
      text: gt`Launching storage cleanup review agent for ${{ host: reviewTargetHost }}…`,
    });
    const res = await fetchDevtoolsJson<StorageReviewLaunchPayload>(
      environmentId,
      "/storage/review",
      {
        method: "POST",
        body: {
          host: sanitizeReviewHost(reviewTargetHost),
          isLocalHost: isSelectedHostLocal,
        },
      },
    );
    setBusy(null);
    if (res.ok && res.data?.launched && res.data.threadId) {
      onFeedback({ tone: "ok", text: gt`Opened agent cleanup review thread` });
      closeFleetConsole();
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: res.data.threadId },
      });
    } else if (res.ok && res.data?.prompt) {
      void writeTextToClipboard(res.data.prompt).catch(() => undefined);
      onFeedback({
        tone: "ok",
        text: gt`Copied cleanup review prompt to clipboard (no default provider ready)`,
      });
    } else {
      onFeedback({ tone: "error", text: res.error ?? gt`Failed to launch cleanup review` });
    }
  };

  const protectedRoots = Array.isArray(policyDoc?.protectedHistoryRoots)
    ? policyDoc.protectedHistoryRoots
    : [];

  return (
    <div data-devtools-surface="" className="space-y-4 p-4">
      {loadError ? (
        <DevtoolsStateBanner
          compact
          status={scan || reaper || policyDoc ? "degraded" : "error"}
          title={loadError}
          onRetry={() => setReloadTick((t) => t + 1)}
          retrying={busy !== null}
        />
      ) : null}

      {!isSelectedHostLocal ? (
        <div className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/12 px-3 py-2 text-xs text-warning-foreground dark:bg-warning/20">
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>
            <T>
              Reaper & policy edits run only on local host <Var>{localHostName}</Var>. Local actions
              are disabled while remote machine <Var>{selectedHostName ?? "remote"}</Var> is
              selected. Use Agent cleanup review to audit that remote machine.
            </T>
          </span>
        </div>
      ) : null}

      <ReaperActionBar
        localHostName={localHostName}
        highPressure={Boolean(scan?.hostScan?.high_pressure)}
        busy={busy !== null}
        localActionsDisabled={localActionsDisabled}
        onRefreshScan={() => void handleRefreshScan()}
        onCargoDryRun={() => void handleCargoDryRun()}
        onRunReaper={() => void handleRunReaper(false)}
        onAgentReview={() => void handleStartAgentReview()}
      />

      <ReaperStatusCards
        scan={scan}
        reaper={reaper}
        cargoDry={cargoDry}
        mergedWorktreesCount={mergedWorktreesCount}
        onFeedback={onFeedback}
      />

      <ReaperWorktreeSweepPanel
        environmentId={environmentId}
        summary={reaper?.worktree_sweep ?? null}
        readOnly={localActionsDisabled}
        busy={busy !== null}
        onBusyChange={setBusy}
        onSwept={() => setReloadTick((t) => t + 1)}
        onFeedback={onFeedback}
      />

      <ReaperProposalsPanel
        proposals={proposals}
        readOnly={localActionsDisabled}
        busy={busy !== null}
        onDecide={(proposal, decision) => void handleDecideProposal(proposal, decision)}
      />

      <ReaperRulesEditor
        policyPath={policyDoc?.policyPath ?? null}
        rulesDraft={rulesDraft}
        protectedRoots={protectedRoots}
        rulesDirty={rulesDirty}
        rulesValid={parsedDrafts.valid}
        readOnly={localActionsDisabled}
        busy={busy !== null}
        onChangeRules={handleChangeRules}
        onSave={() => void handleSaveRules()}
      />
    </div>
  );
}

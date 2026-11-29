/**
 * In-thread post-merge deploy overlay card rendered above the composer.
 * Uses distinct semantic button colors per target (Test=blue, Both=emerald, Prod=amber, Skip=muted)
 * and disables solo Prod deploys whenever the target commit has not yet been deployed to Test.
 */
import { useEffect, useRef, useState } from "react";
import {
  AuthAccessWriteScope,
  AuthTerminalOperateScope,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  CheckCircle2Icon,
  FlaskConicalIcon,
  LayersIcon,
  Loader2Icon,
  RocketIcon,
  ShieldAlertIcon,
  XCircleIcon,
  XIcon,
} from "lucide-react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { useIsPluginDisabled } from "../plugins/usePlugin";
import { useEnvironmentScope } from "../state/session";
import {
  dismissShipQueueDeployAction,
  refreshSharedShipQueueDeploys,
  selectDeployEntriesForThread,
  triggerShipQueueDeployAction,
  useSharedShipQueueDeploys,
} from "./devtoolsDeployStore";
import type {
  ShipQueueDeployEnvTarget,
  ShipQueueDeployRepoSummary,
} from "./devtoolsShipQueueTypes";
import { useSharedJobs } from "./jobs/jobsStore";

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : "none";
}

function DeployPromptCardRow({
  environmentId,
  threadId,
  entry,
  canTrigger,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly entry: ShipQueueDeployRepoSummary;
  readonly canTrigger: boolean;
}) {
  const gt = useGT();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const prompt = entry.prompt;
  const activeRun = entry.activeRun?.status === "running" ? entry.activeRun : null;
  const failedRun =
    !activeRun &&
    entry.lastRun?.status === "failed" &&
    (!prompt || entry.lastRun.sha === prompt.sha)
      ? entry.lastRun
      : null;

  const handleDeploy = async (env: ShipQueueDeployEnvTarget) => {
    if (!canTrigger || !prompt || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusyAction(env);
    setError(null);
    const res = await triggerShipQueueDeployAction(environmentId, {
      repo: entry.repo,
      env,
      sha: prompt.sha,
      threadId,
    }).finally(() => {
      inFlightRef.current = false;
      setBusyAction(null);
    });
    if (!res.ok) setError(res.error);
  };

  const handleSkip = async () => {
    if (!canTrigger || !prompt || inFlightRef.current) return;
    inFlightRef.current = true;
    setBusyAction("skip");
    setError(null);
    const res = await dismissShipQueueDeployAction(environmentId, {
      repo: entry.repo,
      promptId: prompt.id,
    }).finally(() => {
      inFlightRef.current = false;
      setBusyAction(null);
    });
    if (!res.ok) setError(res.error);
  };

  const displaySha = activeRun?.sha ?? prompt?.sha ?? null;
  const targets = prompt?.targets;
  const showTestEnvStatus = Boolean(
    targets && (targets.test || targets.postMergeTest || targets.prod),
  );
  const prodBlocked = Boolean(targets?.prod && prompt && !prompt.prodGuard.allowed);
  const canRetryPostMergeTest = Boolean(targets?.postMergeTest && prodBlocked);
  const showTestButton = Boolean(targets?.test || canRetryPostMergeTest);
  const showBothButton = Boolean((targets?.test || canRetryPostMergeTest) && targets?.prod);
  const prodBlockedReason = prompt?.prodGuard.reason ?? gt("Deploy to Test before Prod.");
  const disabledAll = !canTrigger || busyAction !== null;

  const prodButton = (
    <Button
      size="sm"
      variant="warning-outline"
      data-testid="deploy-action-prod"
      disabled={disabledAll || prodBlocked}
      onClick={() => void handleDeploy("prod")}
    >
      {prodBlocked ? <ShieldAlertIcon className="size-3.5" /> : <RocketIcon className="size-3.5" />}
      <span>{gt("Deploy Prod")}</span>
    </Button>
  );

  return (
    <section
      aria-label={gt("Deploy {repo}", { repo: entry.repo })}
      data-testid="thread-deploy-prompt-card"
      className="rounded-xl border border-border/80 bg-card/95 p-3.5 text-sm shadow-sm backdrop-blur-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <RocketIcon className="size-4 shrink-0 text-primary" aria-hidden />
          <span className="font-semibold text-foreground">
            {gt("Deploy {repo}", { repo: entry.repo })}
          </span>
          {displaySha ? (
            <Badge size="sm" variant="outline">
              <span className="font-mono">{shortSha(displaySha)}</span>
            </Badge>
          ) : null}
          {prompt?.prs.map((prNum) => (
            <Badge key={prNum} size="sm" variant="secondary">
              <span className="font-mono">#{prNum}</span>
            </Badge>
          ))}
        </div>

        {prompt?.postMergeSync?.ran ? (
          prompt.postMergeSync.exitCode === 0 ? (
            <Badge size="sm" variant="success">
              <CheckCircle2Icon className="size-3" aria-hidden />
              {gt("Test synced")}
            </Badge>
          ) : (
            <Badge size="sm" variant="error">
              <XCircleIcon className="size-3" aria-hidden />
              {gt("Test sync failed")}
            </Badge>
          )
        ) : null}
      </div>

      {showTestEnvStatus ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          {gt("Test: {testSha} · Prod: {prodSha}", {
            testSha: shortSha(entry.testSha),
            prodSha: shortSha(entry.prodSha),
          })}
        </p>
      ) : null}

      {activeRun ? (
        <div
          data-testid="deploy-running-banner"
          className="mt-2.5 flex items-center gap-2 rounded-md border border-border/60 bg-muted/40 px-2.5 py-1.5 text-xs text-foreground"
        >
          <Loader2Icon className="size-3.5 animate-spin text-primary" aria-hidden />
          <span>
            {gt("Deploying {env} ({sha})…", {
              env: activeRun.env,
              sha: shortSha(activeRun.sha),
            })}
          </span>
        </div>
      ) : prompt && targets ? (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {targets.default ? (
            <Button
              size="sm"
              variant="info-outline"
              data-testid="deploy-action-default"
              disabled={disabledAll}
              onClick={() => void handleDeploy("default")}
            >
              <RocketIcon className="size-3.5" />
              <span>{gt("Deploy")}</span>
            </Button>
          ) : null}

          {showTestButton ? (
            <Button
              size="sm"
              variant="info-outline"
              data-testid="deploy-action-test"
              disabled={disabledAll}
              onClick={() => void handleDeploy("test")}
            >
              <FlaskConicalIcon className="size-3.5" />
              <span>{canRetryPostMergeTest ? gt("Retry Test") : gt("Deploy Test")}</span>
            </Button>
          ) : null}

          {showBothButton ? (
            <Button
              size="sm"
              variant="success-outline"
              data-testid="deploy-action-both"
              disabled={disabledAll}
              onClick={() => void handleDeploy("both")}
            >
              <LayersIcon className="size-3.5" />
              <span>{gt("Deploy Both (Test -> Prod)")}</span>
            </Button>
          ) : null}

          {targets.prod ? (
            prodBlocked ? (
              <Tooltip>
                <TooltipTrigger render={<span className="inline-flex">{prodButton}</span>} />
                <TooltipPopup side="top">{prodBlockedReason}</TooltipPopup>
              </Tooltip>
            ) : (
              prodButton
            )
          ) : null}

          <Button
            size="sm"
            variant="ghost-muted"
            data-testid="deploy-action-skip"
            disabled={disabledAll}
            onClick={() => void handleSkip()}
          >
            <XIcon className="size-3.5" />
            <span>{gt("Skip")}</span>
          </Button>
        </div>
      ) : null}

      {prodBlocked && !activeRun ? (
        <p
          data-testid="deploy-prod-blocked-reason"
          className="mt-2 flex items-center gap-1.5 text-xs text-warning-foreground"
        >
          <ShieldAlertIcon className="size-3.5 shrink-0 text-warning" aria-hidden />
          <span>{prodBlockedReason}</span>
        </p>
      ) : null}

      {failedRun ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {gt("Last {env} deploy failed: {reason}", {
            env: failedRun.env,
            reason: failedRun.error ?? `exit ${failedRun.exitCode ?? 1}`,
          })}
        </p>
      ) : null}

      {error ? (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}

export function ThreadDeployPromptCard({
  environmentId,
  threadId,
  repoSlug,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly repoSlug?: string | null | undefined;
}) {
  const shipQueueEnabled = !useIsPluginDisabled("shipQueue", environmentId);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canAccessWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const canTrigger = canOperateTerminal && canAccessWrite;
  const active = Boolean(environmentId && threadId && shipQueueEnabled);

  const deploysState = useSharedShipQueueDeploys(environmentId, active);
  const jobsState = useSharedJobs(active ? environmentId : null);
  const shipJobsSig = jobsState.jobs
    .filter((j) => j.source === "ship-queue" && j.shipJob)
    .map((j) => `${j.shipJob?.id ?? ""}:${j.shipJob?.state ?? ""}:${j.shipJob?.sync_exit ?? ""}`)
    .join("|");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- revalidates /ship-queue/deploys when ship jobs finish merging or syncing
  useEffect(() => {
    if (!environmentId || !active || !shipJobsSig) return;
    refreshSharedShipQueueDeploys(environmentId);
  }, [environmentId, active, shipJobsSig]);

  if (!active || !environmentId || !threadId) return null;
  const matched = selectDeployEntriesForThread({
    repos: deploysState.payload?.repos ?? [],
    threadId,
    repoSlug,
  });
  if (matched.length === 0) return null;

  return (
    <div className="mb-2 flex flex-col gap-2">
      {matched.map((entry) => (
        <DeployPromptCardRow
          key={`${entry.repo}:${entry.prompt?.id ?? entry.activeRun?.runId ?? "idle"}`}
          environmentId={environmentId}
          threadId={threadId}
          entry={entry}
          canTrigger={canTrigger}
        />
      ))}
    </div>
  );
}

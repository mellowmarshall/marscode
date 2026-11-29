/** Wire types for Ship Queue status and dependency-update payloads from `/api/devtools/*`. */

export interface ShipQueueRouteInfo {
  readonly host?: string;
  readonly local?: boolean | number | string;
  readonly load?: string | number;
  readonly note?: string;
  readonly at?: string;
}

export interface ShipQueueJob {
  readonly id?: string;
  readonly key?: string;
  readonly repo?: string;
  readonly primary?: string;
  readonly worktree?: string;
  readonly branch?: string;
  readonly title?: string;
  readonly submitted_at?: string;
  readonly thread_id?: string;
  readonly state?: string;
  readonly display_state?: string;
  readonly stage?: string;
  readonly last_marker?: string;
  readonly waiting?: string;
  readonly reason?: string;
  readonly route?: ShipQueueRouteInfo | null;
  readonly ci_done?: boolean | number | string;
  readonly needs_root?: {
    readonly request?: string;
    readonly hosts?: ReadonlyArray<string>;
  } | null;
  readonly parked?: {
    readonly for?: string;
    readonly hosts?: string | ReadonlyArray<string>;
    readonly at?: number | string;
  } | null;
  readonly push_exit?: number | string;
  readonly pr?: string | number;
  readonly pr_repo?: string;
  readonly merge_exit?: number | string;
  readonly sync_exit?: number | string;
  /** Server-read from the job log when `sync_exit` is non-zero: why the post-merge sync failed. */
  readonly sync_reason?: string;
  readonly has_post_merge?: boolean;
  readonly post_merge?: boolean;
  readonly watchers?: number;
  readonly steps_tip?: string;
  readonly steps?: ReadonlyArray<ShipQueueStepTiming>;
  readonly rebased_onto?: string;
  readonly pushed_sha?: string;
  readonly ended_at?: string;
  readonly waiting_for?: string;
  readonly ci_lease?: { readonly host?: string } | null;
  readonly ci_wait?: { readonly reason?: string } | null;
  readonly challenged_tip?: string;
  readonly challenge_override?: {
    readonly reason?: string;
    readonly at?: string;
  } | null;
}

/** One declared step's run as the queue records it in `job.json` (`steps`). */
export interface ShipQueueStepTiming {
  readonly name: string;
  readonly host?: string;
  readonly exit?: number;
  readonly ms?: number;
}

export interface ShipQueueStatusPayload {
  readonly queue_root?: string;
  readonly open_count?: number;
  readonly total_count?: number;
  readonly upgrade_pending?: string;
  readonly jobs?: ReadonlyArray<ShipQueueJob>;
}

export interface ShipQueueDepUpdateSummary {
  readonly packageFile: string;
  readonly depName: string;
  readonly currentValue: string;
  readonly newValue: string;
  readonly releaseTimestamp: string | null;
}

export interface ShipQueueDepRepoSummary {
  readonly repo: string;
  readonly reportId: string | null;
  readonly status: string;
  readonly scannedAt: number | null;
  readonly active: boolean;
  readonly holding: boolean;
  readonly pendingCount: number;
  readonly waitingCount: number;
  readonly heldCount: number;
  readonly failedCount: number;
  readonly attemptId: string | null;
  readonly attemptStatus: string | null;
  readonly decisionKind: string | null;
  readonly decisionUntil: number | null;
  readonly error: string | null;
  readonly updates: ReadonlyArray<ShipQueueDepUpdateSummary>;
}

export interface ShipQueueDepsPayload {
  readonly queueRoot?: string;
  readonly repos: ReadonlyArray<ShipQueueDepRepoSummary>;
}

export type ShipQueueDeployEnvTarget = "default" | "test" | "prod" | "both";

export interface ShipQueueDeployTargets {
  readonly default: boolean;
  readonly test: boolean;
  readonly prod: boolean;
  readonly postMergeTest: boolean;
}

export interface ShipQueueDeployRunSummary {
  readonly runId: string;
  readonly env: ShipQueueDeployEnvTarget;
  readonly sha: string;
  readonly status: "running" | "done" | "failed";
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly exitCode?: number;
  readonly error?: string;
  readonly logPath: string;
  readonly threadId?: string;
}

export interface ShipQueueDeployPromptEntry {
  readonly id: string;
  readonly sha: string;
  readonly baseRef: string;
  readonly pr: number | null;
  readonly prs: ReadonlyArray<number>;
  readonly jobIds: ReadonlyArray<string>;
  readonly threadId: string | null;
  readonly threadIds: ReadonlyArray<string>;
  readonly title: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly targets: ShipQueueDeployTargets;
  readonly postMergeSync: {
    readonly ran: boolean;
    readonly exitCode?: number;
    readonly sha?: string;
  } | null;
  readonly prodGuard: {
    readonly allowed: boolean;
    readonly reason?: string;
  };
}

export interface ShipQueueDeployRepoSummary {
  readonly repo: string;
  readonly primary: string;
  readonly testSha: string | null;
  readonly testDeployedAt: string | null;
  readonly prodSha: string | null;
  readonly prodDeployedAt: string | null;
  readonly defaultSha: string | null;
  readonly defaultDeployedAt: string | null;
  readonly prompt: ShipQueueDeployPromptEntry | null;
  readonly activeRun: ShipQueueDeployRunSummary | null;
  readonly lastRun: ShipQueueDeployRunSummary | null;
}

export interface ShipQueueDeploysPayload {
  readonly queueRoot?: string;
  readonly repos: ReadonlyArray<ShipQueueDeployRepoSummary>;
}

import type { ProofRun } from "./proofObservations.ts";
import type { WireGuardBundle } from "@t3tools/guard-protocol/bundle-inspect";
import type { GuardRequestStatus } from "@t3tools/guard-protocol/client";
import type {
  DeployApprovalRequestReply,
  GuardDeployRequestSpec,
} from "@t3tools/guard-protocol/deploy-request";
import type { PrivateHygienePolicyOptions } from "@t3tools/hygiene";

import type { RemoteExceptionsSyncResult } from "./ciExceptionsSync.ts";
import type { CiHostEntry } from "./ciHosts.ts";
import type { CiPlacer } from "./ciPlacement.ts";
import type { ProcessIdentity } from "./processIdentity.ts";
import type { RootGrantRequest } from "./rootGrant.ts";
import type { RemoteCommandRunner } from "./sshExec.ts";
import type { WorkerRuntimeVersion } from "./workerVersion.ts";

/** The record states the server's `ShipQueueBridge` maps; a cancel ends as `failed reason=cancelled`. */
export type JobState = "queued" | "running" | "waiting" | "done" | "failed";

export type JobWait = "watcher" | "action" | "challenge" | "deploy";

/** One declared step's run (PLAYBOOK §14): where it ran, its exit, and its wall time. */
export interface StepTiming {
  readonly name: string;
  readonly host: string;
  readonly exit: number;
  readonly ms: number;
}

/** The agent's decision to ship past a CHALLENGED playbook review, kept for the job's record. */
export interface ChallengeOverride {
  readonly reason: string;
  readonly at: string;
  /** `git patch-id` of the challenged change: the override covers that change and no other. */
  readonly patch?: string | undefined;
  /** The PR was open before the override, so the PR phase posts the reason as a comment. */
  readonly comment?: boolean | undefined;
  /** The challenged commit: Review Stats match the override to the challenge of this tip. */
  readonly tip?: string | undefined;
}

/** `jobs/<id>/job.json`. Field names follow the legacy queue so `ship-queue status --json` stays wire-compatible. */
export interface JobRecord {
  readonly id: string;
  readonly repo: string;
  readonly primary: string;
  readonly worktree: string;
  readonly branch: string;
  readonly base_branch: string;
  readonly remote: string;
  readonly title: string;
  readonly head_sha: string;
  readonly submitted_at: string;
  readonly key: string;
  readonly state: JobState;
  readonly thread_id?: string | undefined;
  /** Set when submitted from a linked peer environment so controller-local thread notices/holds never collide. */
  readonly origin_environment_id?: string | undefined;
  /** Authenticated controller PeerLink session ID of the submitting spoke (authorizes spoke state/approval routing). */
  readonly origin_session_id?: string | undefined;
  readonly waiting_for?: JobWait | undefined;
  readonly waiting_since?: string | undefined;
  readonly deploy_active?: boolean | undefined;
  readonly action_digest?: string | undefined;
  readonly action_kind?: "bundle" | "osv" | undefined;
  readonly action_osv_advisories?: ReadonlyArray<string> | undefined;
  readonly action_request_id?: string | undefined;
  readonly action_expires_at?: string | undefined;
  readonly rebased_onto?: string | undefined;
  readonly rebased_head_sha?: string | undefined;
  readonly pushed_sha?: string | undefined;
  readonly push_exit?: number | undefined;
  readonly pr?: number | undefined;
  readonly merge_exit?: number | undefined;
  readonly sync_exit?: number | undefined;
  readonly deploy_exit?: number | undefined;
  /** Whether the repository's base declaration defines `ship_post_merge` or `ship_deploy*` (deploy step). */
  readonly has_post_merge?: boolean | undefined;
  /** The rebased head the house stages passed on; a resume skips them on the same head. */
  readonly house_tip?: string | undefined;
  /** The protected-diff digest whose owner grant this job already used, so a rebase never asks twice. */
  readonly granted_digest?: string | undefined;
  /** Gate IDs approved by the owner bundle grant (kept distinct from OSV advisory waivers). */
  readonly granted_gates?: ReadonlyArray<string> | undefined;
  /** Protected paths explicitly covered by the owner bundle grant (e.g. `osv-scanner.toml`, `.gitleaks.toml`). */
  readonly granted_paths?: ReadonlyArray<string> | undefined;
  /** The rebased head the declared steps passed on, and the latest run's per-step timings. */
  readonly steps_tip?: string | undefined;
  readonly proof_run?: ProofRun | undefined;
  /** The head a pre-push hook last passed on; a resumed pre-push job skips the hook only at it. */
  readonly steps_hook_tip?: string | undefined;
  readonly steps?: ReadonlyArray<StepTiming> | undefined;
  /** The PR head the declared `ship_merge_gate` passed on; a transient merge retry skips it. */
  readonly gate_tip?: string | undefined;
  /** The CI host a running CI step holds, read by routing as an active lease. */
  readonly ci_lease?: { readonly host: string; readonly routed_at: string } | undefined;
  /** Why no CI host can take the job yet, and when routing last tried. */
  readonly ci_wait?:
    | {
        readonly reason: string;
        readonly at: string;
        readonly since?: string | undefined;
        readonly tip?: string | undefined;
      }
    | undefined;
  /** The head (and its patch-id) whose playbook review stopped the job, while it waits on the agent. */
  readonly challenged_tip?: string | undefined;
  readonly challenged_patch?: string | undefined;
  readonly challenge_override?: ChallengeOverride | undefined;
  /** Declared merge-step exits 75 (base moved) and 76 (transient) retried so far. */
  readonly merge_retries?: number | undefined;
  /** A transient failure's back-off: the worker leaves the job alone until then. */
  readonly retry_after?: string | undefined;
  readonly reason?: string | undefined;
  readonly ended_at?: string | undefined;
  /** The detached worker that last advanced the job, so a restarted client can tell it is still running. */
  readonly worker?: ProcessIdentity | undefined;
  /** Pinned worker runtime version recorded at spawn/start time so upgrades never drain in-flight jobs. */
  readonly worker_version?: string | undefined;
  /** Canonical CLI entrypoint path for `worker_version`. */
  readonly worker_entry?: string | undefined;
  /** When a declared `ship_precondition` first failed to hold for this landing. */
  readonly precondition_since?: string | undefined;
  /** The head that wait is for: a new rebase starts the wait again. */
  readonly precondition_tip?: string | undefined;
  /** The declared `ship_pre_cleanup` ran after the merge (crash recovery never runs it twice). */
  readonly pre_cleanup_done?: boolean | undefined;
  /** Where the job's adversarial review came from (`submit --review`, `--review-thread`, the body). */
  readonly adversarial_review?: "file" | "thread" | "body" | "overridden" | undefined;
  readonly review_thread_id?: string | undefined;
  /** A root grant the job waits for on a CI host; `refuse-grant` refuses it. */
  readonly needs_root?: RootGrantRequest | null | undefined;
  readonly auto_deps?: boolean | undefined;
  /** Set once the initial no-watcher grace period elapses so retries never wait again. */
  readonly watcher_waived_at?: string | undefined;
}

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface StepSuperviseOptions {
  /** Live raw output file written incrementally (mode 0o600) while the step runs. */
  readonly liveLogPath: string;
  /** Job id associated with this supervised step. */
  readonly jobId: string;
  /** Step/host label used in output-driven progress and stall diagnostics. */
  readonly label: string;
  /** Writes output-driven progress and stall diagnostics into the job log. */
  readonly log: (text: string) => void;
  /** Seconds of silence before cerno emits a stall alert or kills confirmed local deadlocks. */
  readonly stallTimeoutSec?: number | undefined;
  /** Polled while running so cancelling a job promptly terminates an active step. */
  readonly isCancelled?: (() => boolean) | undefined;
  /** Progress heartbeat interval in ms (defaults to 60s; only logs when output bytes grew). */
  readonly progressIntervalMs?: number | undefined;
  /** Explicit cerno binary path (`null` forces streaming fallback without cerno). */
  readonly cernoBin?: string | null | undefined;
}

export interface ProcessInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** When true, runs with `env` verbatim instead of merging `process.env`. */
  readonly replaceEnv?: boolean | undefined;
  /** Optional wall-clock limit in milliseconds; kills the child and returns exitCode 124 on expiry. */
  readonly timeoutMs?: number | undefined;
  readonly stdin?: string | undefined;
  /** Optional live cerno / output-driven step supervision (used for CI and post-merge steps). */
  readonly supervise?: StepSuperviseOptions | undefined;
}

/** Runs one host process to completion. Non-zero exits resolve; only a spawn failure rejects. */
export type ProcessRunner = (input: ProcessInput) => Promise<ProcessResult>;

export interface Clock {
  /** ISO-8601 instant. */
  readonly now: () => string;
}

export interface PullRequestRef {
  readonly number: number;
}

export interface MergeOutcome {
  readonly exitCode: number;
  readonly message: string;
}

/** The forge the queue opens and merges pull requests on (GitHub via `gh` in the headless CLI). */
export type RepoVisibility = "public" | "private" | "internal" | "unknown";

export interface ShipForge {
  /** The repo's visibility; absent or `unknown` is treated as public (fail closed). */
  readonly repoVisibility?: (input: {
    readonly cwd: string;
    readonly repo: string;
  }) => Promise<RepoVisibility>;
  readonly findOpenPullRequest: (input: {
    readonly cwd: string;
    readonly repo: string;
    readonly head: string;
  }) => Promise<PullRequestRef | null>;
  readonly createPullRequest: (input: {
    readonly cwd: string;
    readonly repo: string;
    readonly head: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
  }) => Promise<PullRequestRef>;
  /** Whether the forge already merged the pull request, whatever this queue recorded. */
  readonly isPullRequestMerged: (input: {
    readonly cwd: string;
    readonly repo: string;
    readonly number: number;
  }) => Promise<boolean>;
  readonly mergePullRequest: (input: {
    readonly cwd: string;
    readonly repo: string;
    readonly number: number;
    readonly headSha: string;
    readonly title: string;
  }) => Promise<MergeOutcome>;
  readonly commentOnPullRequest?: (input: {
    readonly cwd: string;
    readonly repo: string;
    readonly number: number;
    readonly body: string;
  }) => Promise<void>;
}

export interface GuardCheck {
  readonly ok: boolean;
  readonly reason?: string | undefined;
  readonly requestId?: string | undefined;
  readonly expiresAt?: string | undefined;
  readonly requestStatus?: GuardRequestStatus | undefined;
}

/** The `#6` owner-grant broker: a protected-diff bundle ships only on an approved grant. */
export interface ShipGuard {
  readonly inspect: (input: {
    readonly worktree: string;
    readonly branch: string;
    readonly baseRef: string;
    readonly headSha?: string | undefined;
    readonly repo?: string | undefined;
  }) => WireGuardBundle | undefined | Promise<WireGuardBundle | undefined>;
  /** Checks the grant for `jobId`'s recorded thread; `consume` is set only for the house pass itself. */
  readonly check: (input: {
    readonly worktree: string;
    readonly branch: string;
    readonly bundle: WireGuardBundle;
    readonly jobId: string;
    readonly consume: boolean;
    readonly requestId?: string | undefined;
  }) => Promise<GuardCheck>;
  /** Opens the owner's approval window for the job's bundle, in the job's thread; never waits. */
  readonly request?: (input: {
    readonly worktree: string;
    readonly branch: string;
    readonly bundle: WireGuardBundle;
    readonly jobId: string;
  }) => Promise<GuardCheck>;
  /** Checks an owner OSV advisory waiver grant for `jobId`. */
  readonly checkOsvWaiver?: (input: {
    readonly worktree: string;
    readonly branch: string;
    readonly advisories: ReadonlyArray<string>;
    readonly jobId: string;
    readonly consume: boolean;
    readonly requestId?: string | undefined;
  }) => Promise<GuardCheck>;
  /** Opens a non-blocking owner approval window to waive introduced OSV advisories. */
  readonly requestOsvWaiver?: (input: {
    readonly worktree: string;
    readonly branch: string;
    readonly advisories: ReadonlyArray<string>;
    readonly summary: string;
    readonly jobId: string;
  }) => Promise<GuardCheck>;
}

export interface SecretFinding {
  readonly summary: string;
}

/** House secret scan over `baseSha..HEAD`; `null` means the scanner is unavailable on this host. */
export type SecretScanner = (input: {
  readonly worktree: string;
  readonly baseSha: string;
  readonly approvedGitleaksConfigFromHead?: boolean | undefined;
}) => Promise<ReadonlyArray<SecretFinding> | null>;

export type HygieneVerdict =
  | { readonly kind: "skip"; readonly log: string }
  | { readonly kind: "pass"; readonly log: string }
  | {
      readonly kind: "fail";
      readonly reason: string;
      readonly log: string;
      readonly advisories?: ReadonlyArray<string> | undefined;
    };

/** Centralized house OSV vulnerability diff gate over `baseSha..HEAD` dependency changes. */
export type VulnerabilityGate = (input: {
  readonly worktree: string;
  readonly baseSha: string;
  readonly approvedOsvConfigFromHead?: boolean | undefined;
  readonly waivedAdvisories?: ReadonlyArray<string> | undefined;
}) => Promise<HygieneVerdict>;

/** PLAYBOOK §16 house hygiene stage over the job's tree, commits, and PR text. */
export type HygieneGate = (input: {
  readonly jobId: string;
  readonly queueRoot: string;
  readonly worktree: string;
  readonly repo: string;
  readonly baseSha: string;
  readonly title: string;
  readonly bodyFile: string;
}) => Promise<HygieneVerdict>;

export type CommentHygieneVerdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly findings: ReadonlyArray<string>;
    };

/** PLAYBOOK §16 hygiene check for PR comments posted by ship-queue. */
export type CommentHygieneGate = (input: {
  readonly jobId: string;
  readonly queueRoot: string;
  readonly worktree: string;
  readonly repo: string;
  readonly baseSha?: string | undefined;
  readonly source: string;
  readonly text: string;
}) => Promise<CommentHygieneVerdict>;

/** Advisory post-check playbook declaration challenge writing its report to `outFile`. */
export type DeclarationChallenger = (input: {
  readonly jobId: string;
  readonly worktree: string;
  readonly baseSha: string;
  readonly tipSha: string;
  readonly bodyFile: string;
  readonly outFile: string;
  readonly threadId?: string | undefined;
}) => Promise<{ readonly output: string; readonly report: string | null }>;

export interface MergedJob {
  readonly job: JobRecord;
  readonly pr: number;
}

/** Ports the engine runs on. The headless CLI wires Node and `gh`; the server can wire its own. */
export interface ShipQueueDeps {
  readonly root: string;
  readonly run: ProcessRunner;
  readonly forge: ShipForge;
  readonly guard: ShipGuard;
  readonly secretScan: SecretScanner;
  readonly vulnerabilityScan?: VulnerabilityGate | undefined;
  readonly hygieneScan: HygieneGate;
  readonly commentHygieneScan: CommentHygieneGate;
  readonly hygienePolicy?: PrivateHygienePolicyOptions | undefined;
  readonly declarationChallenge?: DeclarationChallenger | undefined;
  readonly clock: Clock;
  readonly isProcessAlive: (identity: ProcessIdentity) => boolean;
  readonly self: ProcessIdentity;
  readonly watcherWaitMs: number;
  /** Where a job's install and CI steps run; absent means this host. */
  readonly ciPlacer?: CiPlacer | undefined;
  /** Pre-route check ensuring a remote CI host's MarsCode payload matches `origin/main`. */
  readonly ensureRemoteHostCurrent?:
    | ((input: {
        readonly host: CiHostEntry & { readonly ssh: string };
        readonly jobId?: string | undefined;
        readonly log: (text: string) => void;
      }) => Promise<void>)
    | undefined;
  /** Pre-route sync ensuring a remote CI host has the owner's current `~/.local/lib/exceptions.json`. */
  readonly syncRemoteExceptions?:
    | ((input: {
        readonly host: CiHostEntry & { readonly ssh: string };
        readonly log: (text: string) => void;
        readonly runRemote?: RemoteCommandRunner | undefined;
      }) => Promise<RemoteExceptionsSyncResult>)
    | undefined;
  /** SSH runner for remote CI hosts (tests inject one). */
  readonly runRemote?: RemoteCommandRunner | undefined;
  /** Optional bounded timeout for `ship_post_merge` steps (defaults to 10 minutes). */
  readonly postMergeTimeoutMs?: number | undefined;
  /** Runtime version identity of this worker, enabling version-pinned execution without global drain locks. */
  readonly workerVersion?: WorkerRuntimeVersion | undefined;
  /** Post-merge subscribers (`subscribeMerges`); a throwing subscriber is logged, never fatal. */
  readonly onMerged?: ReadonlyArray<(merged: MergedJob) => Promise<void> | void> | undefined;
  /** Interactive post-merge deploy approval hook (MarsCode GuardGrantBroker modal). */
  readonly requestDeployApproval?:
    | ((input: {
        readonly deploy: GuardDeployRequestSpec;
        readonly cwd: string;
        readonly jobId: string;
        readonly timeoutMs?: number | undefined;
      }) => Promise<DeployApprovalRequestReply>)
    | undefined;
  /** Activates the worker's pending deploy task grant for the spawned deploy script child PID. */
  readonly onDeployChildSpawned?:
    | ((input: { readonly repo: string; readonly childPid: number }) => Promise<void> | void)
    | undefined;
  /** Revokes the worker-owned deploy task grant as soon as `executeRepoDeploy` exits. */
  readonly onDeployFinished?:
    | ((input: { readonly repo: string; readonly jobId: string }) => Promise<void> | void)
    | undefined;
  /** Optional override for the broker Ed25519 public key path when verifying deploy approvals (tests). */
  readonly deployApprovalPubkeyPath?: string | undefined;
}

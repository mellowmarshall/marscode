/** Wire types for host and fleet DevTools configuration payloads from `/api/devtools/config*`. */

export type ReviewEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultrathink";

export interface ReviewModelSpec {
  readonly provider: string;
  readonly model: string;
  readonly effort: ReviewEffort;
}

export interface ReviewRoleConfig {
  readonly default: ReviewModelSpec;
  readonly fallbacks: ReadonlyArray<ReviewModelSpec>;
  readonly min_remaining_pct: number;
}

export interface DevtoolsHostConfig {
  readonly challenge_timeout_s: number;
  readonly playbook_challenge: ReviewRoleConfig;
  readonly ship_queue_review: ReviewRoleConfig;
  readonly guards: {
    readonly request_timeout_s: number;
    readonly grant_ttl_s: number;
  };
  readonly jobs: {
    readonly default_stall_minutes: number;
  };
}

export interface ResolvedModelCandidate extends ReviewModelSpec {
  readonly isDefault: boolean;
  readonly order: number;
  readonly available: boolean;
  readonly remainingPct: number | null;
  readonly healthy: boolean;
}

export interface ResolvedRolePlan {
  readonly role: "playbook_challenge" | "ship_queue_review";
  readonly minRemainingPct: number;
  readonly selected: ResolvedModelCandidate;
  readonly fallbackUsed: boolean;
  readonly reason: string;
  readonly candidates: ReadonlyArray<ResolvedModelCandidate>;
  readonly usageRemaining: Readonly<Record<string, number | null>>;
}

export interface FleetHostDescriptor {
  readonly name: string;
  readonly label: string;
  readonly ssh: string | null;
  readonly local: boolean;
  readonly role: string;
  readonly onHost?: string;
}

export interface FleetHostConfigState {
  readonly host: FleetHostDescriptor;
  readonly reachable: boolean;
  readonly exists: boolean;
  readonly inSyncWithLocal: boolean;
  readonly configPath: string;
  readonly config: DevtoolsHostConfig | null;
  readonly error?: string;
}

export interface FleetConfigSnapshot {
  readonly localHost: string;
  readonly localConfig: DevtoolsHostConfig;
  readonly configPath: string;
  readonly hosts: ReadonlyArray<FleetHostConfigState>;
  readonly resolved: {
    readonly playbookChallenge: ResolvedRolePlan;
    readonly shipQueueReview: ResolvedRolePlan;
  };
}

export interface FleetWriteResultEntry {
  readonly host: string;
  readonly ssh: string | null;
  readonly local: boolean;
  readonly ok: boolean;
  readonly config?: DevtoolsHostConfig;
  readonly error?: string;
}

export interface DevtoolsConfigPayload {
  readonly ok?: boolean;
  readonly configPath: string;
  readonly config: DevtoolsHostConfig;
  readonly host?: string;
  readonly targetHost?: string;
  readonly results?: ReadonlyArray<FleetWriteResultEntry>;
  readonly resolved: {
    readonly playbookChallenge: ResolvedRolePlan;
    readonly shipQueueReview: ResolvedRolePlan;
  };
  readonly error?: string;
}

/** Wire types for Reaper and host storage-scan payloads from `/api/devtools/*`. */

export interface ReaperWorktreeSweepEntry {
  readonly action: "would_sweep" | "would_archive" | "swept" | "archived" | "kept";
  readonly repo: string;
  readonly branch: string;
  readonly pr: string;
  readonly state?: string;
  readonly worktree?: string;
  readonly reason?: string;
  readonly why?: string;
  readonly ref?: string;
  readonly remote?: string;
  readonly files?: number;
  readonly detail?: string;
}

export interface ReaperWorktreeSweepResult {
  readonly dry_run: boolean;
  readonly ok: boolean;
  readonly error: string | null;
  readonly swept: number;
  readonly archived: number;
  readonly kept: number;
  readonly truncated: boolean;
  readonly items: ReadonlyArray<ReaperWorktreeSweepEntry>;
  readonly ran_at: string;
}

export interface ReaperWorktreeSweepSummary {
  readonly last_run: string | null;
  readonly age_s: number | null;
  readonly ok: boolean | null;
  readonly error: string | null;
  readonly swept: number;
  readonly archived: number;
  readonly kept: number;
}

export interface ReaperStatus {
  readonly protected: {
    readonly sessions: number;
    readonly worktrees: number;
    readonly paths: number;
  };
  readonly orphan_candidates: ReadonlyArray<{
    readonly pid: number;
    readonly cmd: string;
    readonly age_s: number;
  }>;
  readonly stale_tmp: {
    readonly max_age_hours: number;
    readonly roots: ReadonlyArray<string>;
    readonly dirs: number;
    readonly files: number;
    readonly skipped_active: number;
  };
  readonly cargo_last_run: {
    readonly stamp_path: string;
    readonly last_run: string | null;
    readonly age_s: number | null;
  };
  readonly worktree_sweep?: ReaperWorktreeSweepSummary;
}

export interface ReaperRunPayload {
  readonly sweeps_refused?: string | null;
  readonly aborted_reason?: string | null;
  readonly cargo?: { readonly aborted_reason?: string | null } | null;
  readonly worktree_sweep?: ReaperWorktreeSweepResult | null;
}

export interface ReaperCargoResult {
  readonly dry_run: boolean;
  readonly build_dirs: number;
  readonly removed: number;
  readonly removed_bytes: number;
  readonly incremental: number;
  readonly incremental_bytes: number;
  readonly skipped_in_use: number;
  readonly aborted_reason: string | null;
  readonly items: ReadonlyArray<{
    readonly kind: string;
    readonly action: string;
    readonly path: string;
    readonly bytes?: number;
    readonly reason?: string;
  }>;
}

export interface ReaperPolicyRule {
  readonly path: string;
  readonly maxAgeDays: number;
  readonly keepLatest: number;
  readonly enabled: boolean;
}

export interface ReaperPolicyDocument {
  readonly policyPath: string;
  readonly rules: ReadonlyArray<ReaperPolicyRule>;
  readonly protectedHistoryRoots: ReadonlyArray<string>;
}

export interface StorageMountScan {
  readonly mount: string;
  readonly total_bytes: number;
  readonly used_bytes: number;
  readonly avail_bytes: number;
  readonly used_pct: number;
}

export interface StorageScanPayload {
  readonly manifest?: {
    readonly host: string;
    readonly generatedAt: string;
    readonly entries: ReadonlyArray<{
      readonly id: string;
      readonly provider: string;
      readonly trust: "history" | "ephemeral";
      readonly kind: string;
      readonly path: string;
    }>;
  } | null;
  readonly hostScan?: {
    readonly scanned_at?: string;
    readonly host?: string;
    readonly high_pressure?: boolean;
    readonly pressure_mounts?: ReadonlyArray<string>;
    readonly mounts?: ReadonlyArray<StorageMountScan>;
    readonly top_consumers?: ReadonlyArray<{
      readonly path: string;
      readonly bytes: number;
      readonly mount?: string;
    }>;
  } | null;
}

export interface StorageReviewLaunchPayload {
  readonly ok: boolean;
  readonly launched: boolean;
  readonly threadId?: string;
  readonly projectId?: string;
  readonly prompt: string;
}

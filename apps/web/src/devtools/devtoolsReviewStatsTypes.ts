/** Wire types for review statistics and Cerno capture analytics from `/api/devtools/*`. */

export type ReviewStatsSide = "reviewer" | "submitter" | "pair";
export type ReviewStatsGroupBy =
  | "model"
  | "family"
  | "lab"
  | "provider"
  | "repo"
  | "source"
  | "effort"
  | "day";

export interface ReviewActorModel {
  readonly model: string;
  readonly effort: string;
  readonly family: string;
  readonly lab: string;
  readonly provider: string;
}

export interface ReviewSeverityCounts {
  readonly breaking: number;
  readonly critical: number;
  readonly high: number;
  readonly medium: number;
  readonly low: number;
  readonly info: number;
  readonly total: number;
}

export interface ReviewStatRecord {
  readonly id: string;
  readonly source: "playbook_challenge" | "ship_queue_review";
  readonly timestamp: string;
  readonly repo: string;
  readonly branch: string;
  readonly commit: string;
  readonly worktree: string;
  readonly threadId: string;
  readonly reviewThreadId?: string;
  readonly verdict: string;
  readonly reviewer: ReviewActorModel;
  readonly submitter: ReviewActorModel;
  readonly counts: ReviewSeverityCounts;
  readonly bypassDetected: boolean;
  readonly playbookFriction: boolean;
  readonly rejectedRisesCount: number;
  readonly fallbackUsed: boolean;
  readonly durationS: number | null;
}

export interface ReviewStatsGroupRow {
  readonly key: string;
  readonly model?: string;
  readonly effort?: string;
  readonly family?: string;
  readonly reviews: number;
  readonly passed: number;
  readonly flagged: number;
  readonly passRatePct: number;
  readonly avgIssues: number;
  readonly bypasses: number;
  readonly friction: number;
  readonly fallbacks: number;
  readonly challenges?: number;
  readonly overrides?: number;
  readonly breaking: number;
  readonly critical: number;
  readonly high: number;
  readonly medium: number;
  readonly low: number;
  readonly info: number;
  readonly total: number;
}

export interface ReviewStatsHighlight {
  readonly label: string;
  readonly reviews: number;
  readonly totalIssues: number;
  readonly avgIssues: number;
  readonly breaking: number;
  readonly critical: number;
  readonly high: number;
}

export interface ReviewStatsPayload {
  readonly side: ReviewStatsSide;
  readonly by: ReviewStatsGroupBy;
  readonly totals: ReviewStatsGroupRow;
  readonly groups: ReadonlyArray<ReviewStatsGroupRow>;
  readonly recent: ReadonlyArray<ReviewStatRecord>;
  readonly highlights: {
    readonly topBugSubmitter: ReviewStatsHighlight | null;
    readonly topBugCatcher: ReviewStatsHighlight | null;
  };
  readonly facets: {
    readonly repos: ReadonlyArray<string>;
    readonly labs: ReadonlyArray<string>;
    readonly families: ReadonlyArray<string>;
    readonly hosts?: ReadonlyArray<string>;
  };
}

export interface CernoFindingRecord {
  readonly sourceId: string;
  readonly timestampUtc: string;
  readonly host: string;
  readonly mode: string;
  readonly harness: string;
  readonly complete: boolean;
  readonly osExit: number | null;
  readonly streamBytes: number;
  readonly rawOutcome: string;
  readonly finalOutcome: string;
  readonly alerts: number;
  readonly disagreement: boolean;
}

export interface CernoGroupRow {
  readonly key: string;
  readonly captures: number;
  readonly complete: number;
  readonly pass: number;
  readonly fail: number;
  readonly alerts: number;
  readonly disagreements: number;
  readonly streamBytes: number;
}

export interface CernoStatsPayload {
  readonly enabled: boolean;
  readonly host: string;
  readonly configPath: string;
  readonly captureDir: string | null;
  readonly localCapture: boolean;
  readonly shareOptIn: boolean;
  readonly totals: CernoGroupRow;
  readonly byHarness: ReadonlyArray<CernoGroupRow>;
  readonly byMode: ReadonlyArray<CernoGroupRow>;
  readonly recentFindings: ReadonlyArray<CernoFindingRecord>;
  readonly facets: {
    readonly hosts: ReadonlyArray<string>;
    readonly harnesses: ReadonlyArray<string>;
  };
}

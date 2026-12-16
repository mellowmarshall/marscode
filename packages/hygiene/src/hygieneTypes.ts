import type { HygieneClass } from "./hygieneCatalog.ts";

/** One hit. Never carries the matched text: only where it is and which rule fired. */
export interface Finding {
  readonly classId: HygieneClass;
  readonly source: string;
  readonly line: number;
  /** `public:<ruleId>` or `private:<classId>`. */
  readonly rule: string;
}

/** One host-local denylist pattern; `line` is its line in the denylist file. */
export interface DenyRule {
  readonly classId: HygieneClass;
  readonly pattern: RegExp;
  readonly line: number;
}

export type DenylistLoad =
  | { readonly kind: "loaded"; readonly rules: ReadonlyArray<DenyRule> }
  | { readonly kind: "missing"; readonly path: string }
  | { readonly kind: "invalid"; readonly path: string; readonly line: number };

export interface ScopedException {
  readonly classId: HygieneClass;
  readonly file: string;
  readonly reason: string;
  readonly issue: string;
}

export interface PathExclusion {
  readonly path: string;
  readonly reason: string;
  readonly issue: string;
}

export interface UpstreamName {
  readonly name: string;
  readonly reason: string;
  readonly issue: string;
}

export interface UpstreamRepository {
  readonly repository: string;
  readonly reason: string;
  readonly issue: string;
}

/** The repo's tracked `hygiene.exceptions.json`, validated. */
export interface HygienePolicy {
  readonly exclusions: ReadonlyArray<PathExclusion>;
  readonly upstreamNames: ReadonlyArray<UpstreamName>;
  readonly upstreamRepositories?: ReadonlyArray<UpstreamRepository> | undefined;
  readonly exceptions: ReadonlyArray<ScopedException>;
}

export const EMPTY_POLICY: HygienePolicy = {
  exclusions: [],
  upstreamNames: [],
  upstreamRepositories: [],
  exceptions: [],
};

export interface ScanOptions {
  /** Loaded denylist rules, or `null` to run the public rules only. */
  readonly denylist: ReadonlyArray<DenyRule> | null;
  readonly policy?: HygienePolicy | undefined;
  /**
   * Optional private target repo (`owner/name` or `name`) opting into public hygiene: allows
   * `private-repos` denylist hits matching only the repo's own slug/name while keeping every
   * other class and every other private repo enforced.
   */
  readonly targetRepo?: string | undefined;
  /**
   * Optional set of full 40-hex commit SHAs verified by the caller against a declared public
   * upstream repository's default branch. Those commits still run private denylist scans, while
   * skipping public commit-identity and intermediate-history rules already checked on the merge
   * commit's first-parent diff.
   */
  readonly verifiedUpstreamCommits?: ReadonlySet<string> | undefined;
}

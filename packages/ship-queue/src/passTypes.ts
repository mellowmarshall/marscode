// The ports and context every `ship-queue pass` form runs on.
import type { SubcommandIo } from "./cliSubcommands.ts";
import type { RemoteCommandRunner } from "./sshExec.ts";
import type { ProcessRunner, ShipQueueDeps } from "./types.ts";

export type PassStageName = "ci" | "merge" | "deploy";

export const PASS_STAGE_NAMES: ReadonlyArray<PassStageName> = ["ci", "merge", "deploy"];

export function isPassStage(value: string): value is PassStageName {
  return (PASS_STAGE_NAMES as ReadonlyArray<string>).includes(value);
}

/** What the CI run judge (PLAYBOOK §14) reads of one hand run that stands in for the queue's CI. */
export interface PassJudgeInput {
  readonly jobId: string;
  readonly worktree: string;
  readonly baseSha: string;
  /** The ref the run's `SHIP_QUEUE_BASE_REF` names: the base, pinned for this run. */
  readonly pinRef: string;
  /** The run's whole output, stderr with stdout. */
  readonly output: string;
  /** Load-aware worker budget given to the step (`SHIP_QUEUE_CI_WORKERS`). */
  readonly effectiveWorkers?: number | undefined;
}

/**
 * `unjudged`: the judge does not apply to this run (the base has not adopted it). A `fail` is
 * never a pass: the run records nothing.
 */
export type PassJudgeVerdict =
  | { readonly verdict: "unjudged" }
  | { readonly verdict: "pass" }
  | { readonly verdict: "fail"; readonly reason: string };

export type PassCiRunJudge = (input: PassJudgeInput) => Promise<PassJudgeVerdict>;

export interface PassDeps {
  /** This host's name, as `hostname` prints it. */
  readonly hostname: () => string;
  /** `ci-hosts.json`; absent resolves it as `ship-queue hosts` does. */
  readonly manifestPath?: string | undefined;
  /** SSH to a CI host: the pull of its outbox, and the queue host's pull of this host's claim. */
  readonly runRemote: RemoteCommandRunner;
  /** A step whose output the caller sees as it comes, stderr with stdout, and the run reads after. */
  readonly teeRun: ProcessRunner;
  /** A step whose output goes to the caller as it is (stdout and stderr apart). */
  readonly execRun: ProcessRunner;
  /**
   * The CI run judge (sq_ci_runs.py, ci_run_judge). Absent: every run is unjudged, as a queue
   * that has not adopted the judge.
   */
  readonly judgeCiRun?: PassCiRunJudge | undefined;
  readonly tickMs: number;
  /** How long a pass run waits for the repo's CI turn (CI_WAIT_S). */
  readonly turnWaitMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly nowEpochSec: () => number;
}

export interface PassContext {
  readonly root: string;
  readonly io: SubcommandIo;
  readonly deps: ShipQueueDeps;
  readonly pass: PassDeps;
}

/** A `refuse`: one line `ship-queue: <message>` on stderr, and exit 1. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- a plain CLI refusal; no Effect failure channel.
export class PassRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PassRefusal";
  }
}

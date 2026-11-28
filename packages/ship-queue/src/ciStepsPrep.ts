// @effect-diagnostics nodeBuiltinImport:off - What a job's CI steps need before and after they run on the routed host: the declared data paths, and the CI run judge (PLAYBOOK §14) for the step it judges.
import { shellSingleQuote } from "@t3tools/ssh/command";

import type { CiHostEntry } from "./ciHosts.ts";
import { dataPathsScript, readDataPathsResult } from "./ciDataPaths.ts";
import { ciRunIsJudged, judgeCiRun } from "./ciRunJudge.ts";
import type { ShipDeclaration } from "./declaration.ts";
import type { RemoteCommandRunner } from "./sshExec.ts";
import { sshRemoteCommandRunner } from "./sshExec.ts";
import { buildToolchainShellSetup, formatDataRootShell } from "./toolchainEnv.ts";
import type { ProcessResult, ProcessRunner } from "./types.ts";

/**
 * Makes the declared `ship_ci_path` directories on the host. Null when they are there; `admin`
 * when only an admin can make one (the job fails); `infra` when the host gave no verdict.
 */
export async function ensureCiDataPaths(input: {
  readonly decl: ShipDeclaration;
  readonly host: { readonly name: string; readonly entry?: CiHostEntry | undefined };
  readonly localDataRoot: string;
  readonly run: ProcessRunner;
  readonly runRemote?: RemoteCommandRunner | undefined;
  readonly log: (text: string) => void;
}): Promise<{ readonly kind: "admin" | "infra"; readonly reason: string } | null> {
  const paths = input.decl.ciPaths;
  if (paths.length === 0) return null;
  let res: ProcessResult;
  const entry = input.host.entry;
  if (entry?.ssh) {
    let rootShell: string;
    try {
      rootShell = formatDataRootShell(entry.data_root);
    } catch (err) {
      return {
        kind: "infra",
        reason: `ci_host_missing_path host=${entry.name} path=unprobed (${String(err)})`,
      };
    }
    const setup = buildToolchainShellSetup({ dataRootShell: rootShell });
    res = await (input.runRemote ?? sshRemoteCommandRunner)(
      entry.ssh,
      `${setup}\n${dataPathsScript(`"${rootShell}"`, paths)}`,
      { timeoutMs: 120_000 },
    ).catch((err: unknown) => ({ exitCode: 255, stdout: "", stderr: String(err) }));
  } else {
    if (!input.localDataRoot) {
      return {
        kind: "admin",
        reason: `ci_host_missing_path host=${input.host.name} path=${paths[0]} (this host has no data root: SHIP_QUEUE_DATA_ROOT)`,
      };
    }
    res = await input.run({
      command: "bash",
      args: ["-c", dataPathsScript(shellSingleQuote(input.localDataRoot), paths)],
      cwd: "/",
    });
  }
  const verdict = readDataPathsResult(input.host.name, paths, res);
  for (const line of verdict.lines) input.log(`  ${line}`);
  return verdict.ok ? null : { kind: verdict.kind, reason: verdict.reason };
}

/**
 * The steps the CI rules judge, as the legacy queue chose them: the CI step, the pre-push hook of
 * a `ship_ci=pre-push` repo, or the merge gate of a repo with no CI. A PR that changes its step
 * scripts runs CI twice, and both runs are judged: neither may pass on forged suite lines.
 */
export function judgedStepNames(
  decl: ShipDeclaration,
  steps: ReadonlyArray<{ readonly name: string; readonly hook?: unknown }>,
): ReadonlyArray<string> {
  const ci = decl.ci.trim();
  return steps
    .filter(
      (step) =>
        step.name === "ship_ci" ||
        step.name === "ship_ci_head" ||
        (step.hook && ci === "pre-push") ||
        (step.name === "ship_merge_gate" && !ci),
    )
    .map((step) => step.name);
}

/** Whether this run is judged (the base adopted ci.parallel); the reason goes to the log. */
export async function judgeThisRun(input: {
  readonly run: ProcessRunner;
  readonly worktree: string;
  readonly base: string;
  readonly log: (text: string) => void;
}): Promise<boolean> {
  const verdict = await ciRunIsJudged(input);
  if (verdict.line) input.log(verdict.line);
  return verdict.judged;
}

/** Judges the stamped output of the judged step; null when it passes, else the failure reason. */
export async function judgeStepOutput(input: {
  readonly run: ProcessRunner;
  readonly jobId: string;
  readonly worktree: string;
  readonly base: string;
  readonly output: string;
  readonly log: (text: string) => void;
}): Promise<string | null> {
  const verdict = await judgeCiRun({
    run: input.run,
    runId: input.jobId,
    worktree: input.worktree,
    base: input.base,
    output: input.output,
    overrideOk: false,
  });
  for (const line of verdict.lines) input.log(line);
  return verdict.ok ? null : verdict.reason;
}

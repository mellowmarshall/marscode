/**
 * What origin answers for its default branch, asked of the remote itself: local refs are shared by
 * every worktree and any lane can move them. Network git is bounded so a stalled transport ends.
 */
import type { ProcessResult, ProcessRunner } from "./types.ts";

export const ORIGIN_GIT_TIMEOUT_MS = 30_000;

/** A network git command (ls-remote, fetch, push) with no hooks or prompts, bounded in time. */
export function gitNet(
  run: ProcessRunner,
  cwd: string,
  args: ReadonlyArray<string>,
): Promise<ProcessResult> {
  return run({
    command: "git",
    args: ["-c", "core.hooksPath=/dev/null", ...args],
    cwd,
    env: { GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" },
    timeoutMs: ORIGIN_GIT_TIMEOUT_MS,
  });
}

export interface OriginDefault {
  readonly branch: string;
  readonly sha: string;
}

/** origin's HEAD as `{ branch, sha }`, or null when origin cannot be asked or names no branch. */
export async function originDefault(
  run: ProcessRunner,
  cwd: string,
): Promise<OriginDefault | null> {
  const res = await gitNet(run, cwd, ["ls-remote", "--symref", "origin", "HEAD"]);
  if (res.exitCode !== 0) return null;
  let branch = "";
  let sha = "";
  for (const line of res.stdout.split("\n")) {
    const symref = /^ref: refs\/heads\/(.+)\tHEAD$/.exec(line);
    if (symref?.[1]) {
      branch = symref[1];
      continue;
    }
    const [first, second] = line.split("\t");
    if (first && second === "HEAD" && !first.startsWith("ref:")) sha = first;
  }
  return branch && sha ? { branch, sha } : null;
}

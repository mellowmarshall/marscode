// House tracked-junk stage: no file a job adds matches the repo's tracked .gitignore files, and no working plan is added.
import type { ShipDeclaration } from "./declaration.ts";
import type { ProcessRunner } from "./types.ts";

const SHOWN_LIMIT = 10;
/** Paths per `git ls-files` call, so a large range never overflows the argument list. */
const LS_FILES_CHUNK = 500;
const PLAN_RE = /(^|\/)plan-[^/]*\.md$/;

export interface JunkVerdict {
  readonly ok: boolean;
  readonly output: string;
}

async function gitZ(
  run: ProcessRunner,
  cwd: string,
  args: ReadonlyArray<string>,
): Promise<ReadonlyArray<string> | null> {
  const res = await run({ command: "git", args, cwd });
  if (res.exitCode !== 0) return null;
  return res.stdout.split("\0").filter((p) => p.length > 0);
}

/** An ERE the shell's `[[ path =~ allow ]]` reads; one JavaScript cannot compile matches nothing, as bash's does. */
function allowMatches(path: string, allow: ReadonlyArray<string>): boolean {
  for (const pattern of allow) {
    try {
      if (new RegExp(pattern).test(path)) return true;
    } catch {
      // An invalid regex is no match.
    }
  }
  return false;
}

/**
 * `house tracked-junk BASE TIP [ALLOW...]`, run in the checkout at TIP. Only the tracked
 * .gitignore files decide, never the host's own excludes; a path any ALLOW regex
 * (`ship_junk_allow`) matches passes. Files already tracked on BASE are not this job's.
 */
export async function houseTrackedJunk(
  run: ProcessRunner,
  cwd: string,
  base: string,
  tip: string,
  allow: ReadonlyArray<string>,
): Promise<JunkVerdict> {
  const added = await gitZ(run, cwd, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    "--diff-filter=A",
    base,
    tip,
  ]);
  if (added === null) {
    return { ok: false, output: `house tracked-junk: cannot list the files ${base}..${tip} adds` };
  }
  const ignored = new Set<string>();
  for (let i = 0; i < added.length; i += LS_FILES_CHUNK) {
    const listed = await gitZ(run, cwd, [
      "ls-files",
      "-z",
      "--cached",
      "--ignored",
      "--exclude-per-directory=.gitignore",
      "--",
      ...added.slice(i, i + LS_FILES_CHUNK),
    ]);
    for (const path of listed ?? []) ignored.add(path);
  }
  const lines: string[] = [];
  let bad = 0;
  for (const path of added) {
    let why = "";
    if (PLAN_RE.test(path.toLowerCase())) why = "is a working plan; plans stay untracked";
    else if (ignored.has(path)) why = "matches .gitignore";
    if (!why || allowMatches(path, allow)) continue;
    bad += 1;
    if (lines.length < SHOWN_LIMIT) {
      lines.push(`house tracked-junk: ${path} ${why}; drop it from the commits (git rm --cached)`);
    }
  }
  if (bad > lines.length) lines.push(`house tracked-junk: and ${bad - lines.length} more`);
  if (bad === 0) lines.push(`house tracked-junk: no ignored file or plan added in ${base}..${tip}`);
  return { ok: bad === 0, output: lines.join("\n") };
}

/** A declaration whose `ship_junk_allow` entry carries no reason is refused, at submit and at run. */
export function junkAllowProblem(decl: ShipDeclaration, declAt: string): string | null {
  if (decl.junkBad.length === 0) return null;
  return `.tree-guard.conf on ${declAt} names ship_junk_allow with no reason: ${decl.junkBad.join(" ")}; write each as ship_junk_allow=REGEX -- WHY (10 or more characters: an exception carries its why)`;
}

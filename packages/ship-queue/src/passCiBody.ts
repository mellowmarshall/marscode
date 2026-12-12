// oxlint-disable effecttsgo/node-builtin-import -- The body a job's CI reads: the PR body with the intent blocks of the job's commits merged in (compose_ci_body).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { passGitOf, type PassRepo } from "./passRepo.ts";
import { passGit, type PassGit } from "./passTree.ts";
import { PassRefusal, type PassContext, type PassStageName } from "./passTypes.ts";

type IntentKind = "Contract" | "Surface";

const HEADS: Readonly<Record<IntentKind, RegExp>> = {
  Contract: /^#{2,3}\s+Contract\s+Intent\s*$/i,
  Surface: /^#{2,3}\s+Surface\s+Intent\s*$/i,
};
const DECLS: Readonly<Record<IntentKind, RegExp>> = {
  Contract: /^[-*]\s+(ADD|REMOVE|MODIFY)\s+\S+\s+.+\(.+\)$/i,
  Surface: /^[+~-]\s*\S/i,
};
const CONTRACT_KEY_RE = /^[-*]\s+(ADD|REMOVE|MODIFY)\s+(\S+)\s+(.+?)\s+\(/;

function intentLines(text: string, kind: IntentKind): string[] {
  const out: string[] = [];
  let inside = false;
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (HEADS[kind].test(line)) {
      inside = true;
      continue;
    }
    if (inside && /^#{1,6}\s/.test(line)) inside = false;
    if (inside && DECLS[kind].test(line)) out.push(line);
  }
  return out;
}

function intentKey(line: string, kind: IntentKind): string {
  const m = kind === "Contract" ? CONTRACT_KEY_RE.exec(line) : null;
  return m ? JSON.stringify(m.slice(1)) : line;
}

/** BODY with each commit's intent lines it lacks merged in, under the heading or in a new block. */
export function mergeIntentBlocks(body: string, commitMessages: ReadonlyArray<string>): string {
  let out = body;
  for (const kind of ["Contract", "Surface"] as const) {
    const have = new Set(intentLines(out, kind).map((l) => intentKey(l, kind)));
    const extra: string[] = [];
    for (const msg of commitMessages) {
      for (const line of intentLines(msg, kind)) {
        const key = intentKey(line, kind);
        if (have.has(key)) continue;
        have.add(key);
        extra.push(line);
      }
    }
    if (extra.length === 0) continue;
    const rows = out.split("\n");
    const at = rows.findIndex((r) => HEADS[kind].test(r.trim()));
    out =
      at < 0
        ? `${out.replace(/\n+$/, "")}\n\n## ${kind} Intent\n${extra.join("\n")}\n`
        : [...rows.slice(0, at + 1), ...extra, ...rows.slice(at + 1)].join("\n");
  }
  return out;
}

/** The body of BASE..TIP in WT; `null` when git cannot read the commits. */
export async function composeCiBody(
  g: PassGit,
  input: {
    readonly body: string;
    readonly worktree: string;
    readonly base: string;
    readonly tip: string;
  },
): Promise<string | null> {
  const log = await passGit(g, input.worktree, [
    "log",
    "--format=%B%x00",
    `${input.base}..${input.tip}`,
  ]);
  if (log.exitCode !== 0) return null;
  return mergeIntentBlocks(input.body, log.stdout.split("\0"));
}

/**
 * For ci, the body a job's CI would read, written beside the run (SHIP_QUEUE_BODYFILE); the merge
 * and deploy gates get none, and take none: the body is no part of their match.
 */
export async function passCiBodyFile(
  ctx: PassContext,
  repo: PassRepo,
  stage: PassStageName,
  bodyArg: string,
  tmp: string,
): Promise<string | undefined> {
  if (stage !== "ci") {
    if (bodyArg) {
      throw new PassRefusal(
        `pass ${stage} takes no BODYFILE: the ${stage} gate is given no PR body, and the body is not part of its match`,
      );
    }
    return undefined;
  }
  let body: string | null = null;
  try {
    body = bodyArg ? NodeFS.readFileSync(NodePath.resolve(ctx.io.cwd, bodyArg), "utf8") : null;
  } catch {
    body = null;
  }
  if (body === null) {
    throw new PassRefusal(
      `pass ${stage} needs BODYFILE, the PR body the job will be submitted with: the step reads it (contract intent), so the record is of this tree with this body`,
    );
  }
  const composed = await composeCiBody(passGitOf(ctx), {
    body,
    worktree: repo.wt,
    base: repo.baseSha,
    tip: "HEAD",
  });
  if (composed === null) {
    throw new PassRefusal(
      `cannot read ${bodyArg} with the intent blocks of the commits since ${repo.baseRef}`,
    );
  }
  const file = NodePath.join(tmp, "ci-body.md");
  NodeFS.writeFileSync(file, composed);
  return file;
}

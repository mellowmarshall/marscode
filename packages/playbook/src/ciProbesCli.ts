// @effect-diagnostics nodeBuiltinImport:off - CLI handler for `playbook ci-probes`.
/**
 * `playbook ci-probes [--json]`: runs the repository's declared planner (`ci.planner`) once
 * for each declared probe diff and judges its selection. `playbook check` never runs it: it
 * reads the same selections from the `ci` receipt, where CI writes this command's --json.
 */
import * as NodeUtil from "node:util";

import { runStep } from "./actionsSteps.ts";
import { ADAPTIVE_FIX } from "./ciAdaptive.ts";
import { declaredProbes, plannedChecks, probeProblems, type PlannedCheck } from "./ciProbes.ts";
import type { CliIo } from "./cli.ts";
import { loadDeclaration } from "./declaration.ts";
import {
  EXIT_USAGE,
  exitCodeFor,
  failed,
  passed,
  renderResult,
  type CheckResult,
} from "./result.ts";
import { isRecord } from "./strictJson.ts";

const PLANNER_SECONDS = 60;

/** The planner's selection for FILES (given on stdin, one path per line), or why there is none. */
async function plan(
  root: string,
  planner: string,
  files: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyArray<PlannedCheck> | string> {
  const ran = await runStep(
    env,
    root,
    planner,
    {},
    {
      input: files.map((file) => `${file}\n`).join(""),
      limitSeconds: PLANNER_SECONDS,
    },
  );
  if (ran.code === null) return `the planner did not run: ${ran.why}`;
  if (ran.code !== 0) return `the planner exited ${ran.code}`;
  try {
    return plannedChecks(JSON.parse(ran.stdout) as unknown);
  } catch {
    return "the planner printed no JSON";
  }
}

export async function cmdCiProbes(
  root: string,
  args: ReadonlyArray<string>,
  io: CliIo,
): Promise<number> {
  const { values } = NodeUtil.parseArgs({
    args: [...args],
    options: { json: { type: "boolean" } },
  });
  const decl = loadDeclaration(root);
  const ci = isRecord(decl.data?.ci) ? decl.data.ci : {};
  const probes = declaredProbes(ci);
  if (decl.errors.length > 0 || typeof ci.planner !== "string" || probes.length === 0) {
    io.err(
      `playbook ci-probes: ${decl.errors[0] ?? "playbook.json must declare ci.planner and ci.probes"}`,
    );
    return EXIT_USAGE;
  }
  const results: CheckResult[] = [];
  const recorded: Array<Record<string, unknown>> = [];
  for (const probe of probes) {
    const check = `ci probe ${probe.name}`;
    const checks = await plan(root, ci.planner, probe.files, io.env);
    if (typeof checks === "string") {
      results.push(failed(check, checks, { fix: `repair the planner (${ci.planner})` }));
      continue;
    }
    recorded.push({ name: probe.name, files: probe.files, checks });
    const problems = probeProblems(probe, checks);
    results.push(
      problems.length === 0
        ? passed(check, `${checks.length} check(s) selected`)
        : failed(check, problems[0]!, { errors: problems, fix: ADAPTIVE_FIX }),
    );
  }
  if (values.json) io.out(JSON.stringify({ probes: recorded }, null, 2));
  for (const result of results) {
    if (!values.json) io.out(renderResult(result));
    else if (result.status !== "PASS") io.err(renderResult(result));
  }
  return exitCodeFor(results);
}

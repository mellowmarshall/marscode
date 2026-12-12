// oxlint-disable effecttsgo/node-builtin-import -- The failing stage of a CI run: the repo's own `ship_push_summary` step reads the job log, else the last stage header the CI printed.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ShipDeclaration } from "./declaration.ts";
import { jobLogPath } from "./jobStore.ts";
import { runLocalStep, type StepJobContext } from "./stepRunner.ts";
import type { ProcessRunner } from "./types.ts";

const SUMMARY_TIMEOUT_MS = 2 * 60_000;
/** A CI runner's stage header at the line start (`=== name: what ===`), as ci-local prints one. */
const STAGE_HEADER_RE = /^(?: {2})?=== ([A-Za-z0-9_.-]+): .* ===[ \t]*$/;
const ANSI_RE = /\x1b\[[0-9;]*m/g;

/** The name of the last stage header in OUTPUT, or null. */
export function lastStageHeader(output: string): string | null {
  let name: string | null = null;
  for (const line of output.replace(ANSI_RE, "").split("\n")) {
    const m = STAGE_HEADER_RE.exec(line);
    if (m?.[1]) name = m[1];
  }
  return name;
}

/**
 * The failing stages, as the legacy `failure_summary ci` named them: the repo's summary step,
 * given a copy of the job log, prints them; with no step or no answer, the CI output's last
 * stage header does. Null when neither names one.
 */
export async function failureStageSummary(input: {
  readonly run: ProcessRunner;
  readonly decl: ShipDeclaration;
  readonly ctx: StepJobContext;
  readonly ciOutput: string;
}): Promise<string | null> {
  const cmdline = input.decl.pushSummary.trim();
  if (cmdline) {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ship-queue-push-summary-"));
    try {
      const copy = NodePath.join(dir, "job.log");
      NodeFS.copyFileSync(jobLogPath(input.ctx.queueRoot, input.ctx.jobId), copy);
      const res = await runLocalStep({
        mode: "plain",
        ctx: input.ctx,
        cmdline,
        cwd: input.ctx.primary,
        extraArgs: [copy],
        timeoutMs: SUMMARY_TIMEOUT_MS,
        run: input.run,
      });
      const summary = res.stdout.trim().split("\n").join(" ").trim();
      if (summary) return summary.slice(0, 200);
    } catch {
      // No copy of the log, or no step: the CI output still names the stage.
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
  return lastStageHeader(input.ciOutput);
}

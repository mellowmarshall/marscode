// oxlint-disable effecttsgo/node-builtin-import -- The subcommands other repos, the host guard and the owner call, ported from the legacy queue: pass, init, sweep, live, house, preflight, refuse-grant, deploy, the CI turn, review, plan, and the daemon.
import * as NodeChildProcess from "node:child_process";

import { runCiBusy, runCiStatus, runCiTurn } from "./ciTurn.ts";
import type { SubcommandIo } from "./cliSubcommands.ts";
import { runPlanSubcommand } from "./declarationPlanCli.ts";
import { runDeploySubcommand } from "./deployCli.ts";
import { runLiveSubcommand } from "./fleetLive.ts";
import { runHouseSubcommand } from "./houseCli.ts";
import { runPassSubcommand } from "./passCli.ts";
import { runPreflightSubcommand } from "./preflightCli.ts";
import { runDaemon, runDaemonUnit } from "./queueDaemon.ts";
import { runInitSubcommand } from "./repoInit.ts";
import { runRefuseGrantSubcommand } from "./rootGrantRefusal.ts";
import type { ShipQueueDeps } from "./types.ts";
import { runSweepSubcommand } from "./worktreeSweep.ts";

export const EXTENDED_USAGE =
  "pass ... | init ... | sweep [--dry-run] [DIR] | live | house STAGE BASE TIP [ALLOW...] | preflight [--review FILE] [--review-thread ID] [WORKTREE] [BODYFILE] | refuse-grant JOB | deploy REPO|DIR [--env default|test|prod|both] [--sha SHA] | ci-busy | ci-turn [--repo SLUG] LABEL -- CMD... | ci-status [REPO] | review-model ... | review-stats ... | plan [DIR] [--ref REF] | daemon | daemon-unit";

/** `playbook` with the caller's terminal, as the legacy queue `exec`ed it. */
function execPlaybook(args: ReadonlyArray<string>, io: SubcommandIo): number {
  const child = NodeChildProcess.spawnSync("playbook", args, {
    cwd: io.cwd,
    stdio: "inherit",
    env: { ...process.env, ...io.env },
  });
  if (child.error) {
    io.stderr(`ship-queue: cannot run playbook: ${child.error.message}\n`);
    return 127;
  }
  return child.status ?? 1;
}

/** Runs SUB when it is one of these commands; null when it is not. */
export async function runExtendedCommand(
  sub: string,
  rest: ReadonlyArray<string>,
  ctx: {
    readonly root: string;
    readonly io: SubcommandIo;
    readonly deps: ShipQueueDeps;
    readonly cliPath: string;
  },
): Promise<number | null> {
  const { root, io, deps } = ctx;
  switch (sub) {
    case "pass":
      return runPassSubcommand(root, rest, io, deps);
    case "init":
      return runInitSubcommand(root, rest, io, deps);
    case "sweep":
      return runSweepSubcommand(root, rest, io, deps);
    case "live":
      return runLiveSubcommand(root, rest, io, deps);
    case "house":
      return runHouseSubcommand(root, rest, io, deps);
    case "preflight":
      return runPreflightSubcommand(root, rest, io, deps);
    case "refuse-grant":
      return runRefuseGrantSubcommand(root, rest, io, deps);
    case "deploy":
      return runDeploySubcommand(root, rest, io, deps);
    case "ci-busy":
      return runCiBusy(root, io, deps);
    case "ci-turn":
      return runCiTurn(root, rest, io, deps);
    case "ci-status":
      return runCiStatus(root, rest, io);
    case "review-model":
      return execPlaybook(["review-model", "--role", "ship_queue_review", ...rest], io);
    case "review-stats":
      return execPlaybook(["stats", ...rest], io);
    case "plan":
      return runPlanSubcommand(rest, io, deps);
    case "daemon":
      return runDaemon(root, io, deps);
    case "daemon-unit":
      return runDaemonUnit(root, io, ctx.cliPath);
    default:
      return null;
  }
}

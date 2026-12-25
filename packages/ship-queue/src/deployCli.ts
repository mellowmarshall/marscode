import type { SubcommandIo } from "./cliSubcommands.ts";
import { executeRepoDeploy, loadDeployRepo, type DeployRepo } from "./deployRunner.ts";
import { DEPLOY_SHA_RE, type DeployEnvTarget } from "./deployState.ts";
import type { ShipQueueDeps } from "./types.ts";

export { loadDeployRepo, type DeployRepo };

export const VALID_DEPLOY_ENVS: ReadonlySet<string> = new Set([
  "default",
  "test",
  "prod",
  "both",
  "socials",
  "default_and_socials",
]);
export const DEPLOY_USAGE =
  "ship-queue: usage: deploy REPO|DIR [--env default|test|prod|both|socials|default_and_socials] [--sha SHA] [--run-id ID] [--log-file PATH] [--approval-file PATH] [--thread-id ID] [--actor ACTOR] [--json]\n";

export interface ParsedDeployArgs {
  readonly where: string;
  readonly env?: DeployEnvTarget | undefined;
  readonly expectedSha?: string | undefined;
  readonly runId?: string | undefined;
  readonly logFile?: string | undefined;
  readonly approvalFile?: string | undefined;
  readonly threadId?: string | undefined;
  readonly actor?: string | undefined;
  readonly json: boolean;
}

export function parseDeployArgs(args: ReadonlyArray<string>): ParsedDeployArgs | string {
  let where = "";
  let env: DeployEnvTarget | undefined;
  let expectedSha: string | undefined;
  let runId: string | undefined;
  let logFile: string | undefined;
  let approvalFile: string | undefined;
  let threadId: string | undefined;
  let actor: string | undefined;
  let json = false;

  const takeValue = (
    flag: string,
    i: number,
  ): { readonly val: string; readonly next: number } | string => {
    const eqIdx = flag.indexOf("=");
    if (eqIdx >= 0) return { val: flag.slice(eqIdx + 1), next: i };
    const nextVal = args[i + 1];
    if (nextVal === undefined) return `missing value for ${flag}`;
    return { val: nextVal, next: i + 1 };
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--env" || arg.startsWith("--env=")) {
      const taken = takeValue(arg, i);
      if (typeof taken === "string") return taken;
      if (!VALID_DEPLOY_ENVS.has(taken.val)) {
        return `invalid --env '${taken.val}' (expected default, test, prod, both, socials, or default_and_socials)`;
      }
      env = taken.val as DeployEnvTarget;
      i = taken.next;
      continue;
    }
    if (arg === "--sha" || arg.startsWith("--sha=")) {
      const taken = takeValue(arg, i);
      if (typeof taken === "string") return taken;
      if (!DEPLOY_SHA_RE.test(taken.val))
        return `invalid --sha '${taken.val}' (expected 40-char git SHA)`;
      expectedSha = taken.val.toLowerCase();
      i = taken.next;
      continue;
    }
    if (arg === "--run-id" || arg.startsWith("--run-id=")) {
      const taken = takeValue(arg, i);
      if (typeof taken === "string") return taken;
      runId = taken.val;
      i = taken.next;
      continue;
    }
    if (arg === "--log-file" || arg.startsWith("--log-file=")) {
      const taken = takeValue(arg, i);
      if (typeof taken === "string") return taken;
      logFile = taken.val;
      i = taken.next;
      continue;
    }
    if (arg === "--approval-file" || arg.startsWith("--approval-file=")) {
      const taken = takeValue(arg, i);
      if (typeof taken === "string") return taken;
      approvalFile = taken.val;
      i = taken.next;
      continue;
    }
    if (arg === "--thread-id" || arg.startsWith("--thread-id=")) {
      const taken = takeValue(arg, i);
      if (typeof taken === "string") return taken;
      threadId = taken.val;
      i = taken.next;
      continue;
    }
    if (arg === "--actor" || arg.startsWith("--actor=")) {
      const taken = takeValue(arg, i);
      if (typeof taken === "string") return taken;
      actor = taken.val;
      i = taken.next;
      continue;
    }
    if (arg.startsWith("-")) return `unknown flag '${arg}'`;
    if (where) return `unexpected extra argument '${arg}'`;
    where = arg;
  }

  if (!where) return "missing REPO|DIR";
  return { where, env, expectedSha, runId, logFile, approvalFile, threadId, actor, json };
}

export async function runDeploySubcommand(
  root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout(DEPLOY_USAGE);
    return 0;
  }
  const parsed = parseDeployArgs(args);
  if (typeof parsed === "string") {
    io.stderr(`ship-queue: ${parsed}\n${DEPLOY_USAGE}`);
    return 1;
  }
  const result = await executeRepoDeploy({
    root,
    where: parsed.where,
    env: parsed.env,
    expectedSha: parsed.expectedSha,
    runId: parsed.runId,
    logFile: parsed.logFile,
    approvalFile: parsed.approvalFile,
    threadId: parsed.threadId,
    actor: parsed.actor,
    io,
    deps,
  });
  if (parsed.json) {
    io.stdout(`${JSON.stringify(result)}\n`);
  }
  return result.exitCode;
}

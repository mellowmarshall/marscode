// @effect-diagnostics nodeBuiltinImport:off - The declared `ship_resolver=PATH CMD` steps that settle a rebase conflict in one path (a generated baseline), run from the base's copy.
import { gitOut } from "./gitQueries.ts";
import { parseShipDeclaration } from "./declaration.ts";
import type { RebaseResolver } from "./rebaseEngine.ts";
import { prepareStepTree, removeStepTree } from "./shipSteps.ts";
import { runLocalStep } from "./stepRunner.ts";
import type { JobRecord, ShipQueueDeps } from "./types.ts";

const RESOLVER_TIMEOUT_MS = 10 * 60_000;

/** The declared resolver command for PATH: `ship_resolver=PATH CMD`, matched on the whole path. */
export function resolverFor(resolvers: ReadonlyArray<string>, path: string): string | null {
  for (const entry of resolvers) {
    const space = entry.indexOf(" ");
    if (space > 0 && entry.slice(0, space) === path) return entry.slice(space + 1).trim();
  }
  return null;
}

/**
 * The job's resolver: the declaration and the step scripts are the base's at ONTO (a branch never
 * changes how it is resolved). Each conflicted path needs a resolver, or none runs; each runs in
 * the worktree with `WORKTREE BRANCH MERGE_BASE PATH` and SHIP_QUEUE_BASE_REF at ONTO.
 */
export function declaredRebaseResolver(deps: ShipQueueDeps, job: JobRecord): RebaseResolver {
  return async ({ conflicts, onto, mergeBase }) => {
    const conf = await gitOut(deps.run, job.primary, ["show", `${onto}:.tree-guard.conf`]);
    if (conf === null) return { ok: false, detail: "no declaration at the base" };
    const playbook = (await gitOut(deps.run, job.primary, ["show", `${onto}:playbook.json`])) ?? "";
    const decl = parseShipDeclaration(conf, playbook, ".tree-guard.conf");
    const plan = conflicts.map((path) => ({ path, cmd: resolverFor(decl.resolvers, path) }));
    const outside = plan.filter((p) => !p.cmd).map((p) => p.path);
    if (outside.length > 0) {
      return {
        ok: false,
        detail: `conflict outside the declared resolvers: ${outside.join(", ")}`,
      };
    }
    const prepared = await prepareStepTree(
      deps,
      job,
      decl,
      { onto, head: onto },
      { dataRoot: process.env.SHIP_QUEUE_DATA_ROOT?.trim() ?? "" },
    );
    if (!prepared.ok) return { ok: false, detail: `steps_extract: ${prepared.error}` };
    try {
      for (const { path, cmd } of plan) {
        const res = await runLocalStep({
          mode: "plain",
          ctx: { ...prepared.ctx, baseRef: onto },
          cmdline: cmd!,
          extraArgs: [job.worktree, job.branch, mergeBase, path],
          timeoutMs: RESOLVER_TIMEOUT_MS,
          run: deps.run,
        });
        if (res.exitCode !== 0) {
          return {
            ok: false,
            detail: `resolver for ${path} failed (exit ${res.exitCode}): ${`${res.stdout}${res.stderr}`.trim().split("\n").slice(-3).join(" | ")}`,
          };
        }
      }
      return { ok: true };
    } finally {
      removeStepTree(deps.root, job.id);
    }
  };
}

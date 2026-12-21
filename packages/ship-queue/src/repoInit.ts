// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue init`: scaffolds a repository's ship declaration and steps.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { detectAiWork } from "@t3tools/playbook/rsiDetect";
import { scaffoldRsi } from "@t3tools/playbook/rsiInit";
import type { RsiRegime, RsiTier } from "@t3tools/playbook/rsiSchema";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { gitOut } from "./gitQueries.ts";
import { originDefault } from "./originHead.ts";
import { defaultWorktreeRoot, detectCiEntry, initSlug } from "./repoInitDetect.ts";
import { runInitDoctor } from "./repoInitDoctor.ts";
import {
  SHIP_STEPS,
  TREE_GUARD,
  shipStepsTemplate,
  treeGuardTemplate,
} from "./repoInitTemplates.ts";
import type { ShipQueueDeps } from "./types.ts";

export const INIT_USAGE = `usage: ship-queue init [OPTIONS] [DIR]

Scaffold .tree-guard.conf and scripts/ship/ship-steps.sh for a repository.

Options:
  --dry-run             report what would be written without writing
  --force               overwrite existing declaration and step scripts
  --doctor              check repo and host prerequisites for the ship queue
  --base-ref REF        base ref (default: origin/HEAD or origin/main)
  --ci-entry CMD        repo CI command (default: auto-detected)
  --worktree-root DIR   worktree root for lanes (default: <data_root|source_root>/<repo>)
  --name NAME           override repository name (default: repo name from slug)
  --slug OWNER/REPO     override GitHub slug (default: from remote.origin.url)
  --rsi                 scaffold rsi.json and contracts.rsi (auto-enabled when AI/ML/RSI work is detected)
  --rsi-tier 1|2|3      RSI playbook tier (default: 2)
  --rsi-regime REGIME   small-model, llm-post-train, or harness (default: small-model)
  -h, --help            show this help message
`;

const VALUE_FLAGS = new Set([
  "--base-ref",
  "--ci-entry",
  "--worktree-root",
  "--name",
  "--slug",
  "--rsi-tier",
  "--rsi-regime",
]);

interface InitArgs {
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly doctor: boolean;
  readonly rsi: boolean;
  readonly help: boolean;
  readonly values: ReadonlyMap<string, string>;
  readonly target: string;
}

function parseInitArgs(args: ReadonlyArray<string>): InitArgs | { readonly error: string } {
  let dryRun = false;
  let force = false;
  let doctor = false;
  let rsi = false;
  let target: string | null = null;
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--force") force = true;
    else if (arg === "--doctor") doctor = true;
    else if (arg === "--rsi") rsi = true;
    else if (arg === "-h" || arg === "--help") {
      return { dryRun, force, doctor, rsi, help: true, values, target: "." };
    } else if (VALUE_FLAGS.has(arg)) {
      if (i + 1 >= args.length) return { error: `${arg} requires an argument` };
      values.set(arg, args[++i] ?? "");
    } else if (arg.startsWith("-")) {
      return { error: `unknown option ${arg} (see ship-queue init --help)` };
    } else if (target !== null) {
      return { error: `unexpected argument '${arg}' (usage: ship-queue init [OPTIONS] [DIR])` };
    } else {
      target = arg;
    }
  }
  return { dryRun, force, doctor, rsi, help: false, values, target: target ?? "." };
}

function writeScaffold(
  root: string,
  files: { readonly conf: string; readonly steps: string },
  force: boolean,
  io: SubcommandIo,
): void {
  const confPath = NodePath.join(root, TREE_GUARD);
  const stepsPath = NodePath.join(root, SHIP_STEPS);
  if (NodeFS.existsSync(confPath) && !force) {
    io.stdout(`skip  ${TREE_GUARD}: exists (use --force to overwrite)\n`);
  } else {
    NodeFS.writeFileSync(confPath, files.conf, "utf8");
    io.stdout(`wrote ${TREE_GUARD}\n`);
  }
  if (NodeFS.existsSync(stepsPath) && !force) {
    io.stdout(`skip  ${SHIP_STEPS}: exists (use --force to overwrite)\n`);
  } else {
    NodeFS.mkdirSync(NodePath.dirname(stepsPath), { recursive: true });
    NodeFS.writeFileSync(stepsPath, files.steps, "utf8");
    NodeFS.chmodSync(stepsPath, 0o755);
    io.stdout(`wrote ${SHIP_STEPS}\n`);
  }
}

/** `ship-queue init [OPTIONS] [DIR]`: 0 written or reported, 1 refused (one `ship-queue:` line). */
export async function runInitSubcommand(
  _root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: Pick<ShipQueueDeps, "run">,
): Promise<number> {
  const refuse = (why: string) => {
    io.stderr(`ship-queue: ${why}\n`);
    return 1;
  };
  const parsed = parseInitArgs(args);
  if ("error" in parsed) return refuse(parsed.error);
  if (parsed.help) {
    io.stdout(INIT_USAGE);
    return 0;
  }
  const target = NodePath.resolve(io.cwd, parsed.target);
  if (parsed.doctor) {
    return runInitDoctor(deps.run, io, {
      target,
      baseRef: parsed.values.get("--base-ref") ?? "",
      worktreeRoot: parsed.values.get("--worktree-root") ?? "",
      ciEntry: parsed.values.get("--ci-entry") ?? "",
    });
  }

  const root = NodeFS.existsSync(target)
    ? await gitOut(deps.run, target, ["rev-parse", "--show-toplevel"])
    : null;
  if (!root) return refuse(`target '${parsed.target}' is not inside a git repository`);

  let slug = parsed.values.get("--slug") ?? "";
  if (!slug) {
    const found = await initSlug(deps.run, root);
    if ("error" in found) return refuse(found.error);
    slug = found.slug;
  }
  const name = parsed.values.get("--name") || slug.slice(slug.lastIndexOf("/") + 1);
  let base = parsed.values.get("--base-ref") ?? "";
  if (!base) {
    const def = await originDefault(deps.run, root);
    base = def ? `origin/${def.branch}` : "origin/main";
  }
  const worktreeRoot = parsed.values.get("--worktree-root") || defaultWorktreeRoot(name, io.env);
  const ciEntry = parsed.values.get("--ci-entry") || detectCiEntry(root);

  const tierRaw = parsed.values.get("--rsi-tier") ?? "2";
  if (tierRaw !== "1" && tierRaw !== "2" && tierRaw !== "3") {
    return refuse(`--rsi-tier must be 1, 2, or 3 (got '${tierRaw}')`);
  }
  const regimeRaw = parsed.values.get("--rsi-regime") ?? "small-model";
  if (regimeRaw !== "small-model" && regimeRaw !== "llm-post-train" && regimeRaw !== "harness") {
    return refuse(
      `--rsi-regime must be small-model, llm-post-train, or harness (got '${regimeRaw}')`,
    );
  }
  const aiWork = detectAiWork(root);
  const enableRsi = parsed.rsi || aiWork.hasAiWork;

  const files = {
    conf: treeGuardTemplate({ name, slug, base, worktreeRoot }),
    steps: shipStepsTemplate(name, ciEntry),
  };
  if (parsed.dryRun) {
    io.stdout(`=== would write ${NodePath.join(root, TREE_GUARD)} ===\n${files.conf}\n`);
    io.stdout(`\n=== would write ${NodePath.join(root, SHIP_STEPS)} ===\n${files.steps}\n`);
    if (enableRsi) {
      const rsiPreview = scaffoldRsi(root, {
        tier: Number(tierRaw) as RsiTier,
        regime: regimeRaw as RsiRegime,
        dryRun: true,
        force: parsed.rsi && parsed.force,
      });
      for (const line of rsiPreview.messages) io.stdout(`\n${line}\n`);
    }
    return 0;
  }
  try {
    writeScaffold(root, files, parsed.force, io);
    if (enableRsi) {
      const rsiRes = scaffoldRsi(root, {
        tier: Number(tierRaw) as RsiTier,
        regime: regimeRaw as RsiRegime,
        force: parsed.rsi && parsed.force,
      });
      for (const line of rsiRes.messages) io.stdout(`${line}\n`);
      io.stdout("next: replace TODO entries in rsi.json and pass 'playbook rsi-check' (§17)\n");
    }
  } catch (err) {
    return refuse(`cannot write the scaffold: ${err instanceof Error ? err.message : String(err)}`);
  }
  io.stdout(`initialized ship-queue in ${root} (repo: ${name}, base: ${base})\n`);
  return 0;
}

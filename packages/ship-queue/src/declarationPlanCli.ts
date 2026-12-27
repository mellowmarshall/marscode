// oxlint-disable effecttsgo/node-builtin-import -- A read-only plan of a declaration: git reads and the CI hosts catalog only.
// `ship-queue plan [DIR] [--ref REF]`: a dry run of a repo's declaration. Reads it at REF (origin's
// default branch) with git alone, touches nothing, and prints each declared key and step with the
// phase of the queue that runs it. Exit 1 when one would fail the job (an unknown key, a step
// script the base lacks).
import * as NodePath from "node:path";

import { hostsCommandManifestOverride, loadCiHostsManifest } from "./ciHosts.ts";
import { serviceToolSpecs } from "./ciServicesPlan.ts";
import { unmatchedExactPins } from "./ciToolPins.ts";
import { parseToolSpec } from "./ciToolVersion.ts";
import type { SubcommandIo } from "./cliSubcommands.ts";
import { parseShipDeclaration, scriptOfCommand, type ShipDeclaration } from "./declaration.ts";
import { readShipConfAtCommit } from "./declarationFile.ts";
import { declaredKeys, declarationKeyProblems } from "./declarationKeys.ts";
import { git, gitOut } from "./gitQueries.ts";
import { readProbeFile } from "./hostProbe.ts";
import type { ShipQueueDeps } from "./types.ts";

/** What the queue does with each key of playbook.json's `ci` block. */
const PLAYBOOK_CI_PLAN: Readonly<Record<string, string>> = {
  tools: "routing: tools the CI host must have (ship_ci_tool)",
  services: "CI: compose services (ship_ci_service)",
  secrets: "CI: vendor tokens (ship_ci_secret)",
  paths: "CI: data-root directories (ship_ci_path)",
  evidence: "CI: evidence of a failed remote CI (ship_ci_evidence)",
  settings: "routing: CI settings (ship_ci_setting)",
  doppler: "CI: Doppler read tokens (ship_ci_doppler)",
  arch: "routing: CPU architectures (ship_ci_arch)",
  parallel: "CI run judge: measured parallelism (PLAYBOOK §14)",
  select: "CI run judge: the selector the queue runs itself",
  full: "CI run judge: the full selection",
  always: "CI run judge: suites that always run",
};

const EXACT_PIN_RE = /@=?\d+\.\d+\.\d+$/;

/** The declared steps, each with its phase: [phase, command]. */
function declaredSteps(decl: ShipDeclaration): ReadonlyArray<readonly [string, string]> {
  const steps: Array<readonly [string, string]> = [
    ["ship_body_check", decl.bodyCheck],
    ["ship_install", decl.install],
    ["ship_preflight", decl.preflight],
    ["ship_ci", decl.ci === "pre-push" ? "" : decl.ci],
    ["ship_ci_needs", decl.ciNeeds],
    ["ship_secret_scan", decl.secretScan],
    ["ship_push_summary", decl.pushSummary],
    ["ship_merge_gate", decl.mergeGate],
    ["ship_merge", decl.merge],
    ["ship_pre_cleanup", decl.preCleanup],
    ["ship_post_merge", decl.postMerge],
    ["ship_idle", decl.idle],
    ["ship_deploy", decl.deploy],
    ["ship_deploy_socials", decl.deploySocials],
    ["ship_deploy_gate", decl.deployGate],
    ...decl.preconditions.map((p) => ["ship_precondition", p] as const),
    ...decl.resolvers.map((r) => ["ship_resolver", r.slice(r.indexOf(" ") + 1)] as const),
  ];
  return steps.filter(([, cmd]) => cmd.trim());
}

/**
 * What routing would refuse: a tool the CI hosts' catalog does not declare, and an exact pin no
 * host's last probe meets (the probes this queue root holds; none read, none judged).
 */
function routingProblems(
  root: string,
  decl: ShipDeclaration,
  io: SubcommandIo,
): ReadonlyArray<string> {
  const loaded = loadCiHostsManifest({
    env: io.env,
    overridePath: hostsCommandManifestOverride(io.env),
  });
  if (!loaded.ok || !loaded.manifest) {
    io.stdout(
      `  routing: no usable ci-hosts.json (${loaded.errors[0] ?? "not found"}); tools not checked\n`,
    );
    return [];
  }
  const specs = serviceToolSpecs(decl.ciTools, decl.ciServices);
  const out: string[] = [];
  for (const spec of specs) {
    const parsed = parseToolSpec(spec, loaded.manifest.toolchain);
    if (!parsed.ok) out.push(`ship_ci_tool ${spec}: ${parsed.error}`);
  }
  const probes: Record<string, Readonly<Record<string, string>> | null> = {};
  const dir = NodePath.join(root, "hosts");
  for (const host of loaded.manifest.hosts) {
    probes[host.name] = readProbeFile(NodePath.join(dir, `${host.name}.probe`));
  }
  const read = Object.values(probes).filter(Boolean).length;
  io.stdout(
    `  routing: ${specs.length} tool spec(s) checked against ${loaded.path} (${read} cached host probe(s))\n`,
  );
  for (const spec of specs.filter((t) => EXACT_PIN_RE.test(t))) {
    io.stdout(
      `  exact pin ${spec}: routing takes only a host with that version, else fails naming the pin\n`,
    );
  }
  out.push(...unmatchedExactPins(specs, loaded.manifest, probes));
  return out;
}

export async function runPlanSubcommand(
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  const refAt = args.indexOf("--ref");
  const ref = refAt >= 0 ? args[refAt + 1] : undefined;
  const dir = args.find((a, i) => !a.startsWith("--") && (refAt < 0 || i !== refAt + 1)) ?? io.cwd;
  const at =
    ref ??
    (await gitOut(deps.run, dir, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"])) ??
    "refs/remotes/origin/main";
  const sha = await gitOut(deps.run, dir, ["rev-parse", "-q", "--verify", `${at}^{commit}`]);
  const confRead = sha ? await readShipConfAtCommit(deps.run, dir, sha) : null;
  if (!sha || confRead === null) {
    io.stderr(`ship-queue: plan: ${dir} has no .ship-queue.conf (or .tree-guard.conf) at ${at}\n`);
    return 1;
  }
  const conf = confRead.text;
  const playbookText = (await gitOut(deps.run, dir, ["show", `${sha}:playbook.json`])) ?? "";
  const decl = parseShipDeclaration(conf, playbookText, confRead.file);
  const problems = [...declarationKeyProblems(conf)];
  io.stdout(`plan ${decl.repo || dir} at ${at} (${sha.slice(0, 12)})\n`);
  io.stdout(`keys (${confRead.file}):\n`);
  for (const k of declaredKeys(conf)) {
    io.stdout(
      `  ${k.status === "unknown" ? "UNHANDLED" : k.status === "retired" ? "RETIRED  " : "handled  "} ${k.key}  -> ${k.what}\n`,
    );
  }
  let ci: Record<string, unknown> = {};
  try {
    const doc = playbookText.trim() ? (JSON.parse(playbookText) as Record<string, unknown>) : {};
    ci =
      doc.ci && typeof doc.ci === "object" && !Array.isArray(doc.ci)
        ? (doc.ci as Record<string, unknown>)
        : {};
  } catch {
    ci = {};
  }
  if (Object.keys(ci).length > 0) {
    io.stdout("keys (playbook.json ci):\n");
    for (const key of Object.keys(ci)) {
      const what = PLAYBOOK_CI_PLAN[key] ?? "playbook check: a CI standard (PLAYBOOK §14)";
      io.stdout(`  handled   ci.${key}  -> ${what}\n`);
    }
  }
  io.stdout("steps:\n");
  for (const [phase, cmd] of declaredSteps(decl)) {
    const script = scriptOfCommand(cmd);
    const present =
      !script || (await git(deps.run, dir, ["cat-file", "-e", `${sha}:${script}`])).exitCode === 0;
    if (!present) problems.push(`${phase}: ${script} is not in the base tree`);
    io.stdout(`  ${present ? "runs     " : "MISSING  "} ${phase}: ${cmd}\n`);
  }
  problems.push(...routingProblems(deps.root, decl, io));
  for (const w of decl.warnings) io.stdout(`  warning: ${w}\n`);
  if (problems.length > 0) {
    for (const p of problems) io.stdout(`  problem: ${p}\n`);
    io.stdout(`result: ${problems.length} problem(s); a job of this declaration fails\n`);
    return 1;
  }
  io.stdout("result: every declared key and step is handled\n");
  return 0;
}

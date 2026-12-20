// Every `ship_*` key a declaration may hold, and where the queue runs it. A key that is not here
// is refused loudly (the job fails), never skipped; a retired key is accepted with a warning, as
// the legacy queue did, so a base that still carries one can ship the change that removes it.

/** What the queue does with a key, for `ship-queue plan` and for the job log. */
export const HANDLED_KEYS: Readonly<Record<string, string>> = {
  base_ref: "rebase: the base the job is rebased onto",
  ship_repo: "identity: the repo's name in the queue",
  ship_gh_repo: "identity: the GitHub slug (forge, remote CI clone)",
  ship_worktree_root: "submit: where the lanes' worktrees live",
  ship_body_check: "steps: ship_body_check before install",
  ship_install: "steps: before CI and the merge gate, on the CI host",
  ship_preflight: "preflight: fast static contract checks before submit",
  ship_ci: "steps: the CI, on the routed host",
  ship_ci_needs: "routing: this job's CI settings",
  ship_ci_setting: "routing: the tools of a CI setting",
  ship_ci_tool: "routing: a tool the CI host must have",
  ship_ci_arch: "routing: the CPU architectures the CI runs on",
  ship_ci_service: "CI: compose services started for install and CI",
  ship_ci_env: "CI: an env file for the services and the steps",
  ship_ci_secret: "CI: a vendor token sent to the CI step",
  ship_ci_doppler: "CI: a Doppler read token minted per config",
  ship_ci_path: "CI: a data-root directory made on the CI host",
  ship_ci_evidence: "CI: paths packed back from a failed remote CI",
  ship_secret_scan: "house: the repo's own secret scan",
  ship_junk_allow: "house: tracked files the junk check allows",
  ship_push_summary: "failure: the repo names the failing stage",
  ship_step_tree: "steps: more base paths the steps read",
  ship_hooks_path: "push: the hook directory of a pre-push CI",
  ship_resolver: "rebase: resolves a conflict in one path",
  ship_precondition: "land: must hold before the gate and the merge",
  ship_precondition_wait_s: "land: how long a precondition may wait",
  ship_merge_gate: "land: the heavy check before the merge, routed",
  ship_merge: "land: the merge drill",
  ship_pre_cleanup: "after merge: before the worktree goes",
  ship_cleanup: "after merge: extra cleanup words (remote-verified)",
  ship_post_merge: "after merge: the sync step",
  ship_idle: "daemon: runs while the repo has no job",
  ship_deploy: "ship-queue deploy REPO",
  ship_deploy_test: "ship-queue deploy REPO --env test",
  ship_deploy_prod: "ship-queue deploy REPO --env prod",
  ship_deploy_socials: "ship-queue deploy REPO --env socials",
  ship_deploy_gate: "ship-queue deploy: the tests before a deploy",
  ship_pass_record: "pass: a stage whose pass on a tree is reused",
  ship_pass_exclude: "pass: paths outside a pass record's tree",
};

/** Accepted and never read; each one warns. */
export const RETIRED_KEYS: Readonly<Record<string, string>> = {
  ship_gate_check: "retired: ship_merge_gate replaces it",
  ship_disposable: "retired: no ignored file is work",
  ship_step_weight: "retired: ship_merge_gate replaces merge:heavy",
};

/** The cleanup words a declaration may add; the first three always run. */
export const CLEANUP_WORDS: ReadonlySet<string> = new Set([
  "worktree",
  "branch",
  "remote",
  "remote-verified",
]);

export interface DeclaredKey {
  readonly key: string;
  readonly value: string;
  readonly status: "handled" | "retired" | "unknown";
  readonly what: string;
}

/** The keys `.tree-guard.conf` declares for the queue, in order. Keys of other tools are left out. */
export function declaredKeys(confText: string): ReadonlyArray<DeclaredKey> {
  const out: DeclaredKey[] = [];
  for (const raw of confText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key !== "base_ref" && !key.startsWith("ship_")) continue;
    const handled = HANDLED_KEYS[key];
    const retired = RETIRED_KEYS[key];
    if (handled) out.push({ key, value, status: "handled", what: handled });
    else if (retired) out.push({ key, value, status: "retired", what: retired });
    else out.push({ key, value, status: "unknown", what: "no queue phase runs this key" });
  }
  return out;
}

/** Why the declaration cannot run as declared: unknown keys, unknown cleanup words. Empty when it can. */
export function declarationKeyProblems(confText: string): ReadonlyArray<string> {
  const problems: string[] = [];
  for (const k of declaredKeys(confText)) {
    if (k.status === "unknown") problems.push(`unknown declaration key ${k.key}`);
    if (k.key === "ship_cleanup") {
      for (const word of k.value.split(/\s+/).filter(Boolean)) {
        if (!CLEANUP_WORDS.has(word)) problems.push(`unknown ship_cleanup word '${word}'`);
      }
    }
  }
  return problems;
}

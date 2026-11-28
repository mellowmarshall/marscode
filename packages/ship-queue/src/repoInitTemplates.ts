/**
 * What `ship-queue init` writes where missing: `.tree-guard.conf` and `scripts/ship/ship-steps.sh`.
 * The steps read every fact from the queue's environment; merge exits 75 when the base moved and
 * 76 when GitHub failed transiently (it asks whether the PR merged first).
 */
export const SHIP_STEPS = "scripts/ship/ship-steps.sh";
export const TREE_GUARD = ".tree-guard.conf";

export interface TreeGuardInput {
  readonly name: string;
  readonly slug: string;
  readonly base: string;
  readonly worktreeRoot: string;
}

/** The scaffolded `.tree-guard.conf`; it ends with a newline. */
export function treeGuardTemplate(input: TreeGuardInput): string {
  return [
    '# Ship declaration for the host ship queue. Keys: the MarsCode README, "Ship queue".',
    `base_ref=${input.base}`,
    `ship_repo=${input.name}`,
    `ship_gh_repo=${input.slug}`,
    `ship_worktree_root=${input.worktreeRoot}`,
    `ship_body_check=${SHIP_STEPS} body`,
    `ship_ci=${SHIP_STEPS} ci`,
    `ship_merge=${SHIP_STEPS} merge`,
    "# The size ratchet's limit and scope are playbook.json's contracts.size (one source).",
    "",
  ].join("\n");
}

/** The ci function's body and its one-line summary for the script's header. */
function ciBody(ciEntry: string): { readonly body: string; readonly summary: string } {
  const entry = ciEntry.trim();
  if (!entry) {
    return {
      body: [
        "  local t0=$SECONDS rc=0",
        "  playbook check --ship || rc=$?",
        `  printf '[ci-timing] playbook: %ds (exit %d)\\n' "$((SECONDS - t0))" "$rc"`,
        '  return "$rc"',
        "",
      ].join("\n"),
      summary: "playbook check --ship (the repo has no CI entry of its own yet)",
    };
  }
  const split = /^(\S+)(?:\s+([\s\S]*))?$/.exec(entry);
  const cmd = split?.[1] ?? entry;
  const rest = split?.[2] ? ` ${split[2]}` : "";
  const run = cmd.endsWith(".sh") ? `  bash "${cmd}"${rest} || rc=$?` : `  ${entry} || rc=$?`;
  return {
    body: [
      "  local t0=$SECONDS rc=0",
      run,
      `  printf '[ci-timing] ci-entry: %ds (exit %d)\\n' "$((SECONDS - t0))" "$rc"`,
      '  [ "$rc" -eq 0 ] || return "$rc"',
      "  t0=$SECONDS",
      "  playbook check --ship || rc=$?",
      `  printf '[ci-timing] playbook: %ds (exit %d)\\n' "$((SECONDS - t0))" "$rc"`,
      '  return "$rc"',
      "",
    ].join("\n"),
    summary: `${entry}, then playbook check --ship`,
  };
}

/** The scaffolded `scripts/ship/ship-steps.sh`. */
export function shipStepsTemplate(name: string, ciEntry: string): string {
  const ci = ciBody(ciEntry);
  return `#!/usr/bin/env bash
# ${name}'s steps for the host ship queue. Written by \`ship-queue init\`; the repo
# owns this file now. .tree-guard.conf names each step, and the queue runs the
# base branch's committed copy, so a branch cannot change how it ships.
#
#   ship-steps.sh body BODYFILE   refuse a body with no Closes #N, and a
#                                 branch whose PR already merged
#   ship-steps.sh ci              ${ci.summary}
#   ship-steps.sh merge PR        squash-merge the gated head: 0 merged,
#                                 75 the base moved, 76 transient
set -u

body() { # BODYFILE
  local merged
  [ "\${SHIP_QUEUE_OVERRIDE_OK:-}" = 1 ] || grep -qiE '(^|[^[:alnum:]_])(close[sd]?|fix(e[sd])?|resolve[sd]?):?[[:space:]]+(([[:alnum:]_.-]+/[[:alnum:]_.-]+)?#[0-9]+|https://github\\.com/[^/[:space:]]+/[^/[:space:]]+/issues/[0-9]+)' "\${1:?usage: ship-steps.sh body BODYFILE}" ||
    { echo 'the PR body names no issue: write "Closes #N"'; return 1; }
  merged=$(gh pr list -R "\${SHIP_QUEUE_GH_REPO:?the host queue gives the GitHub repo}" \\
    --head "\${SHIP_QUEUE_BRANCH:?the host queue gives the branch}" --state merged \\
    --json number -q '.[0].number // empty') ||
    { echo "cannot ask GitHub whether $SHIP_QUEUE_BRANCH already merged"; return 1; }
  [ -z "$merged" ] || { echo "PR #$merged already merged $SHIP_QUEUE_BRANCH: start a new branch for new work"; return 1; }
}

ci() {
${ci.body}}

merge() { # PR
  local pr="\${1:?usage: ship-steps.sh merge PR}" branch head out state rc=0
  local reason="\${SHIP_QUEUE_REASON_FILE:-/dev/null}"
  branch=\${SHIP_QUEUE_BASE_REF:?the host queue gives the base ref}
  branch=\${branch#*/}
  head=$(git ls-remote origin "refs/heads/$branch" 2>/dev/null | cut -f1)
  [ -n "$head" ] || { echo "cannot read origin $branch" | tee "$reason"; return 76; }
  if [ "$head" != "\${SHIP_QUEUE_ONTO:?the host queue gives the rebase base}" ]; then
    echo "$branch moved during the gate" | tee "$reason"
    return 75
  fi
  out=$(cd / && gh pr merge "$pr" -R "\${SHIP_QUEUE_GH_REPO:?}" --squash \\
    --match-head-commit "\${SHIP_QUEUE_TIP:?the host queue gives the pushed head}" 2>&1) || rc=$?
  printf '%s\\n' "$out"
  [ "$rc" -eq 0 ] && return 0
  case "$out" in
    *"timed out"*|*timeout*|*"HTTP 50"[0-9]*|*"connection reset"*)
      # The merge may have landed before the error came back.
      state=$(cd / && gh pr view "$pr" -R "$SHIP_QUEUE_GH_REPO" --json state -q .state 2>/dev/null)
      [ "$state" = MERGED ] && return 0
      echo "gh pr merge failed transiently (exit $rc)" > "$reason"
      return 76 ;;
  esac
  echo "gh pr merge exited $rc: $(printf '%s\\n' "$out" | tail -n 1)" > "$reason"
  return "$rc"
}

# Sourced by tests for the functions; dispatched only when executed.
if [ "\${BASH_SOURCE[0]}" = "$0" ]; then
  case "\${1:-}" in
    body) body "\${2:-}" ;;
    ci) ci ;;
    merge) merge "\${2:-}" ;;
    *) sed -n '2,/^[^#]/{/^#/p;}' "$0" | sed 's/^# \\{0,1\\}//'; exit 2 ;;
  esac
fi
`;
}

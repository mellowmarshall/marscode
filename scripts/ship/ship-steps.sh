#!/usr/bin/env bash
# marscode's steps for the host ship queue.
# .tree-guard.conf names each step, and the queue runs the base branch's
# committed copy, so a branch cannot change how it ships.
#
#   ship-steps.sh body BODYFILE   refuse a body with no Closes #N, and a
#                                 branch whose PR already merged
#   ship-steps.sh install         refresh workspace deps with Vite+ hooks off
#   ship-steps.sh ci              scan the tree for §16 hygiene, check README
#                                 media is current, shellcheck this file and
#                                 the changed infra/**/*.sh, then run
#                                 marscode's fast adaptive changed-file CI
#   ship-steps.sh merge PR        squash-merge the gated head: 0 merged,
#                                 75 the base moved, 76 transient
#   ship-steps.sh post-merge      sync touched MarsCode CLIs, guards, and
#                                 MarsCode-main.AppImage via marscode-sync.ts
#   ship-steps.sh socials         run optional release-socials hook if installed
set -u

ensure_vp_path() {
  local d
  if ! command -v vp >/dev/null 2>&1; then
    for d in "$HOME/.local/share/vite-plus/bin" "$HOME/.vite-plus/bin"; do
      if [ -x "$d/vp" ]; then
        export PATH="$d:$PATH"
        break
      fi
    done
  fi
  command -v vp >/dev/null 2>&1 || {
    echo "marscode ship-steps: vp (Vite+) not found on PATH ($PATH)" >&2
    return 1
  }
}

body() { # BODYFILE
  local merged
  grep -qiE '(^|[^[:alnum:]_])(close[sd]?|fix(e[sd])?|resolve[sd]?):?[[:space:]]+(([[:alnum:]_.-]+/[[:alnum:]_.-]+)?#[0-9]+|https://github\.com/[^/[:space:]]+/[^/[:space:]]+/issues/[0-9]+)' "${1:?usage: ship-steps.sh body BODYFILE}" ||
    { echo 'the PR body names no issue: write "Closes #N"'; return 1; }
  merged=$(gh pr list -R "${SHIP_QUEUE_GH_REPO:?the host queue gives the GitHub repo}" \
    --head "${SHIP_QUEUE_BRANCH:?the host queue gives the branch}" --state merged \
    --json number -q '.[0].number // empty') ||
    { echo "cannot ask GitHub whether $SHIP_QUEUE_BRANCH already merged"; return 1; }
  [ -z "$merged" ] || { echo "PR #$merged already merged $SHIP_QUEUE_BRANCH: start a new branch for new work"; return 1; }
}

install_deps() {
  ensure_vp_path || return $?
  VP_GIT_HOOKS=0 vp install --frozen-lockfile
}

timed() { # NAME CMD...: run CMD and print its wall time (PLAYBOOK §14.2 per-step timing)
  local name="$1" start end rc=0
  shift
  start=$(date +%s%N)
  "$@" || rc=$?
  end=$(date +%s%N)
  printf 'ship-steps: step %s exit=%s ms=%s\n' "$name" "$rc" "$(((end - start) / 1000000))"
  return "$rc"
}

ci() {
  local base_ref="${SHIP_QUEUE_BASE_REF:-origin/main}"
  # PLAYBOOK §16 over the whole tree; CI hosts hold no private denylist, so generic rules only.
  timed hygiene node packages/hygiene/src/bin.ts tree --public-only || return $?
  # README images must match the components they show; hashes only, no browser.
  timed readme-media node scripts/readme-media.ts --check || return $?
  # PLAYBOOK §13.1: lint this file and every shell script the change touches (vendored .repos is
  # not ours), following sourced files, at full severity: a touched script is fixed, never baselined.
  local changed_shell shell_files=()
  changed_shell=$(git diff --name-only --diff-filter=d "$base_ref...HEAD" -- '*.sh' ':!.repos' ':!scripts/ship/ship-steps.sh') || {
    echo "marscode ship-steps: cannot diff $base_ref...HEAD" >&2
    return 1
  }
  [ -z "$changed_shell" ] || mapfile -t shell_files <<<"$changed_shell"
  echo "marscode ship-steps: shellcheck scripts/ship/ship-steps.sh ${shell_files[*]}"
  timed shellcheck shellcheck -x scripts/ship/ship-steps.sh "${shell_files[@]}" || return $?
  # Skip workspace install and check:changed when only ship-queue declaration/step files changed.
  local non_ship
  non_ship=$(git diff --name-only "$base_ref...HEAD" -- . ':!.tree-guard.conf' ':!scripts/ship/ship-steps.sh') || {
    echo "marscode ship-steps: cannot diff $base_ref...HEAD" >&2
    return 1
  }
  # Only ship-queue files changed: ship-steps.sh was checked by the pass above.
  [ -n "$non_ship" ] || return 0
  ensure_vp_path || return $?
  if [ ! -d node_modules ]; then
    VP_GIT_HOOKS=0 timed install vp install --frozen-lockfile || return $?
  fi
  # PLAYBOOK §4.3: primitives.json exports exist and changed files do not re-implement them.
  timed primitives node packages/playbook/src/bin.ts primitives --check --base "$base_ref" || return $?
  timed check-changed vp run check:changed "$base_ref"
}

merge() { # PR
  local pr="${1:?usage: ship-steps.sh merge PR}" branch head out state rc=0
  local reason="${SHIP_QUEUE_REASON_FILE:-/dev/null}"
  branch=${SHIP_QUEUE_BASE_REF:?the host queue gives the base ref}
  branch=${branch#*/}
  head=$(git ls-remote origin "refs/heads/$branch" 2>/dev/null | cut -f1)
  [ -n "$head" ] || { echo "cannot read origin $branch" | tee "$reason"; return 76; }
  if [ "$head" != "${SHIP_QUEUE_ONTO:?the host queue gives the rebase base}" ]; then
    echo "$branch moved during the gate" | tee "$reason"
    return 75
  fi
  out=$(cd / && gh pr merge "$pr" -R "${SHIP_QUEUE_GH_REPO:?}" --squash \
    --match-head-commit "${SHIP_QUEUE_TIP:?the host queue gives the pushed head}" 2>&1) || rc=$?
  printf '%s\n' "$out"
  [ "$rc" -eq 0 ] && return 0
  case "$out" in
    *"timed out"*|*timeout*|*"HTTP 50"[0-9]*|*"connection reset"*)
      state=$(cd / && gh pr view "$pr" -R "$SHIP_QUEUE_GH_REPO" --json state -q .state 2>/dev/null)
      [ "$state" = MERGED ] && return 0
      echo "gh pr merge failed transiently (exit $rc)" > "$reason"
      return 76 ;;
  esac
  echo "gh pr merge exited $rc: $(printf '%s\n' "$out" | tail -n 1)" > "$reason"
  return "$rc"
}

post_merge() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
  exec node "$script_dir/marscode-sync.ts" "$@"
}

socials() {
  [ "${SHIP_QUEUE_JOB:-}" = deploy ] ||
    { echo "Publication is managed by the queue: ship-queue deploy marscode --env socials"; return 1; }
  local branch="${SHIP_QUEUE_BASE_REF:-origin/main}" tip
  branch="${branch#*/}"
  tip=$(git ls-remote origin "refs/heads/$branch" 2>/dev/null | cut -f1)
  [ -n "$tip" ] && [ "$(git rev-parse HEAD)" = "$tip" ] ||
    { echo "Not published: this checkout is not at the tip of origin/$branch (${tip:-unknown})"; return 1; }
  if command -v mars-social-deploy >/dev/null 2>&1; then
    mars-social-deploy run
  else
    echo "mars-social-deploy not installed on PATH; skipping optional release-socials hook"
  fi
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    body) body "${2:-}" ;;
    install) install_deps ;;
    ci) ci ;;
    merge) merge "${2:-}" ;;
    post-merge) shift; post_merge "$@" ;;
    socials) socials ;;
    *) sed -n '2,/^[^#]/{/^#/p;}' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
  esac
fi

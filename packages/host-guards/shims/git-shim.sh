#!/bin/bash -p
# MarsCode host `git` shim.
# Fast-path read-only git subcommands exec real `git` directly (zero Node startup).
# Mutating or suspicious invocations delegate to `marscode-host-guard`.
REAL_GIT='@REAL_GIT@'
HOST_GUARD='@HOST_GUARD@'
SHIM_DEPTH='@SHIM_DEPTH@'

if [ "$REAL_GIT" -ef "${BASH_SOURCE[0]}" ] || [ ! -x "$REAL_GIT" ]; then
  printf 'git shim: the real git (%s) is missing or is this shim; re-run install.sh\n' "$REAL_GIT" >&2
  exit 127
fi

if [ -r "$SHIM_DEPTH" ]; then
  # shellcheck source=/dev/null
  . "$SHIM_DEPTH"
  hg_shim_depth "${BASH_SOURCE[0]}" "$REAL_GIT"
fi

git_shim_ask=0
git_shim_cfg=0
git_shim_cfg_unsafe=0
git_shim_eoo=0
git_shim_sub=""
git_shim_sub2=""
git_shim_cwd="$PWD"

if [ -n "${GIT_CONFIG_PARAMETERS:-}${GIT_CONFIG_COUNT:-}" ]; then
  git_shim_cfg=1
  git_shim_cfg_unsafe=1
fi
if [ -n "${GIT_CONFIG_GLOBAL:-}" ] && [ "${GIT_CONFIG_GLOBAL}" != "/dev/null" ]; then
  git_shim_cfg=1
  git_shim_cfg_unsafe=1
elif [ -n "${GIT_CONFIG_GLOBAL:-}" ]; then
  git_shim_cfg=1
fi
if [ -n "${GIT_CONFIG_SYSTEM:-}" ] && [ "${GIT_CONFIG_SYSTEM}" != "/dev/null" ]; then
  git_shim_cfg=1
  git_shim_cfg_unsafe=1
elif [ -n "${GIT_CONFIG_SYSTEM:-}" ]; then
  git_shim_cfg=1
fi

git_shim_args=("$@")
git_shim_i=0
while [ "$git_shim_i" -lt "$#" ]; do
  git_shim_a="${git_shim_args[git_shim_i]}"
  if [ -z "$git_shim_sub" ]; then
    case "$git_shim_a" in
      -c)
        git_shim_cfg=1
        git_shim_i=$((git_shim_i + 1))
        git_shim_pair="${git_shim_args[git_shim_i]:-}"
        case "$(printf '%s' "$git_shim_pair" | tr '[:upper:]' '[:lower:]')" in
          core.fsmonitor=|core.hookspath=/dev/null) ;;
          *) git_shim_cfg_unsafe=1 ;;
        esac
        ;;
      --config-env)
        git_shim_cfg=1
        git_shim_cfg_unsafe=1
        git_shim_i=$((git_shim_i + 1))
        ;;
      -C)
        git_shim_i=$((git_shim_i + 1))
        case "${git_shim_args[git_shim_i]:-}" in
          /*) git_shim_cwd="${git_shim_args[git_shim_i]}" ;;
          ?*) git_shim_cwd="$git_shim_cwd/${git_shim_args[git_shim_i]}" ;;
        esac
        ;;
      --git-dir|--work-tree|--namespace|--super-prefix|--attr-source|--list-cmds|--exec-path)
        git_shim_i=$((git_shim_i + 1))
        ;;
      -c*)
        git_shim_cfg=1
        git_shim_pair="${git_shim_a#-c}"
        case "$(printf '%s' "$git_shim_pair" | tr '[:upper:]' '[:lower:]')" in
          core.fsmonitor=|core.hookspath=/dev/null) ;;
          *) git_shim_cfg_unsafe=1 ;;
        esac
        ;;
      --config-env=*)
        git_shim_cfg=1
        git_shim_cfg_unsafe=1
        ;;
      -*) ;;
      *)
        git_shim_sub="$git_shim_a"
        [ "$git_shim_cfg_unsafe" = 0 ] || git_shim_ask=1
        case "$git_shim_sub" in
          status|log|diff|show|rev-parse|rev-list|ls-files|ls-tree|ls-remote|cat-file|for-each-ref|show-ref|\
          symbolic-ref|describe|blame|annotate|grep|shortlog|merge-base|name-rev|hash-object|\
          reflog|fsck|count-objects|var|help|version|format-patch|diff-tree|diff-index|diff-files|\
          cherry|show-branch|whatchanged|check-ignore|check-attr|check-ref-format|verify-commit|\
          verify-tag|range-diff|merge-tree|patch-id) ;;
          remote) ;;
          tag|restore|reset|add|rm|mv|fetch|init|update-index|write-tree|read-tree|commit-tree|\
          update-ref|prune|bisect|clean|archive|apply|notes|submodule|sparse-checkout|mktree|\
          mktag|interpret-trailers|column|credential|rerere|bundle|stripspace|unpack-objects|\
          pack-objects|index-pack|get-tar-commit-id|merge-file|replace|repack|fast-export|\
          worktree|branch|clone|gc|maintenance|config)
            [ "$git_shim_cfg" = 0 ] || git_shim_ask=1
            ;;
          commit|checkout|switch|merge|pull|rebase|cherry-pick|revert|am|push|stash|send-pack|http-push|subtree)
            git_shim_ask=1
            ;;
          *)
            git_shim_ask=1
            ;;
        esac
        ;;
    esac
  else
    if [ "$git_shim_eoo" = 0 ] && [ "$git_shim_a" = "--" ]; then
      git_shim_eoo=1
      git_shim_i=$((git_shim_i + 1))
      continue
    fi
    if [ -z "$git_shim_sub2" ] && { [ "$git_shim_eoo" = 1 ] || [[ "$git_shim_a" != -* ]]; }; then
      git_shim_sub2="$git_shim_a"
    fi
    if [ "$git_shim_sub" = "remote" ] && [ "$git_shim_cfg" = 1 ]; then
      case "$git_shim_sub2" in
        ""|get-url|show) ;;
        *) git_shim_ask=1 ;;
      esac
    fi
    if [ "$git_shim_sub" = "worktree" ] && [ "$git_shim_sub2" = "add" ]; then
      git_shim_ask=1
    fi
    if [ "$git_shim_sub" = "branch" ]; then
      if [ "$git_shim_eoo" = 1 ]; then
        git_shim_ask=1
      else
        case "$git_shim_a" in
          -a|--all|-r|--remotes|-l|--list|--show-current|-v|-vv|--merged|--no-merged|--contains|--no-contains|\
          --contains=*|--no-contains=*|--merged=*|--no-merged=*|--sort=*|--format=*) ;;
          *) git_shim_ask=1 ;;
        esac
      fi
    fi
    if [ "$git_shim_sub" = "config" ]; then
      git_shim_lc="$(printf '%s' "$git_shim_a" | tr '[:upper:]' '[:lower:]')"
      case "$git_shim_lc" in
        core.hookspath|include.path|includeif.*|rename-section|remove-section|edit)
          git_shim_ask=1
          ;;
      esac
      if [ "$git_shim_eoo" = 0 ]; then
        case "$git_shim_lc" in
          --rename-section*|--remove-section*|--edit|--ed|--edi|--ren*|--rem*|-e)
            git_shim_ask=1
            ;;
          -[a-z]*)
            case "$git_shim_a" in
              -*e*) git_shim_ask=1 ;;
            esac
            ;;
        esac
      fi
    fi
    if [ "$git_shim_eoo" = 0 ]; then
      case "$git_shim_a" in
        --no-v*) [ "${#git_shim_a}" -lt 6 ] || git_shim_ask=1 ;;
        -[A-Za-z]*)
          if [ "$git_shim_sub" = "commit" ]; then
            case "$git_shim_a" in *n*) git_shim_ask=1 ;; esac
          fi
          ;;
      esac
    fi
  fi
  git_shim_i=$((git_shim_i + 1))
done

if [ -n "${SKIP_CI:-}" ]; then
  case "$git_shim_sub" in
    commit|push|merge) git_shim_ask=1 ;;
  esac
fi

if [ "$git_shim_ask" = 1 ]; then
  if [ ! -x "$HOST_GUARD" ]; then
    printf 'git shim: %s is missing; refusing unguarded git %s\n' "$HOST_GUARD" "$git_shim_sub" >&2
    exit 2
  fi
  "$HOST_GUARD" git-check -- "$@" || exit $?
  if [ "$git_shim_sub" = "worktree" ] && [ "$git_shim_sub2" = "add" ]; then
    "$HOST_GUARD" install-check -- git "$@" || exit $?
  fi
  if [ "$git_shim_sub" = "push" ]; then
    "$HOST_GUARD" tree-check --kind push --cwd "$git_shim_cwd" -- "$@" || exit $?
  fi
fi

exec "$REAL_GIT" "$@"

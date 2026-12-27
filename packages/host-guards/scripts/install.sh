#!/usr/bin/env bash
# Atomically install MarsCode native TypeScript host-guards (zero Python dependency).
#
# Usage:
#   install.sh [--dry-run] [--no-hooks] [--prefix DIR] [--org ORG]
#              [--source-root DIR] [--data-root DIR]
#              [--real-git PATH] [--real-node PATH] [--real-gh PATH] [--refresh-real]
#
# A reinstall keeps the real binary each existing shim records (REAL=, REAL_GIT=, REAL_NODE=,
# REAL_GH=) while that binary is still a real executable, whatever PATH this run has. Only
# --real-git, --real-node or --real-gh replaces a kept record for its own shim; --refresh-real
# resolves every shim's binary from this run's PATH again.
set -euo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PKG_DIR="$(cd "$SCRIPT_DIR/.." && pwd -P)"
SHIMS_SRC="$PKG_DIR/shims"
# HOST_GUARDS_BUNDLE: a bundle built elsewhere (tests build one in a temp dir, not in the checkout).
BUNDLE_SRC="${HOST_GUARDS_BUNDLE:-$PKG_DIR/dist/bin.mjs}"
EXAMPLE_CFG="$PKG_DIR/host-guards.example.json"

PREFIX="$HOME/.local"
DRY_RUN=0
INSTALL_HOOKS=1
REAL_GIT=""
REAL_NODE=""
REAL_GH=""
REFRESH_REAL=0
ORG_ARG=""
SOURCE_ROOT_ARG=""
DATA_ROOT_ARG=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --no-hooks|--no-hook) INSTALL_HOOKS=0; shift ;;
    --prefix)
      if [ $# -lt 2 ] || [ -z "${2:-}" ]; then
        printf 'install.sh: --prefix requires a directory argument\n' >&2
        exit 64
      fi
      PREFIX="$2"
      shift 2
      ;;
    --real-git) REAL_GIT="$2"; shift 2 ;;
    --real-node) REAL_NODE="$2"; shift 2 ;;
    --real-gh) REAL_GH="$2"; shift 2 ;;
    --refresh-real) REFRESH_REAL=1; shift ;;
    --org|--owner) ORG_ARG="$2"; shift 2 ;;
    --source-root) SOURCE_ROOT_ARG="$2"; shift 2 ;;
    --data-root) DATA_ROOT_ARG="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      printf 'install.sh: unknown argument: %s\n' "$1" >&2
      exit 64
      ;;
  esac
done

BIN_DIR="$PREFIX/bin"
GUARDS_DIR="$PREFIX/guards"
LIB_DIR="$PREFIX/lib/marscode"
INSTALL_DIR="$LIB_DIR/host-guards"
CONFIG_FILE="$LIB_DIR/host-guards.json"
CLI_WRAPPER="$BIN_DIR/marscode-host-guard"
SHIM_DEPTH_DST="$INSTALL_DIR/shim-depth.sh"
PORTS_ENV_DST="$INSTALL_DIR/ports-env.sh"

# Every name this installer writes a shim for, by directory (one list for writing and checking).
BIN_SHIMS="node git gh pnpm npm yarn bun pip pip3 vp docker python3 uv"
GUARD_SHIMS="fly flyctl doppler"

# shellcheck source-path=SCRIPTDIR source=install-real-bins.sh
. "$SCRIPT_DIR/install-real-bins.sh"

# Without --real-node (or --real-git, --real-gh), keep the binary the existing shim records, so a
# reinstall never switches a shim to whatever binary happens to be first on this run's PATH (a
# provision passes --real-node only when the provisioned node should replace the recorded one).
[ -n "$REAL_NODE" ] || REAL_NODE="$(recorded_real "$BIN_DIR/node" REAL_NODE)"
[ -n "$REAL_GIT" ] || REAL_GIT="$(recorded_real "$BIN_DIR/git" REAL_GIT)"
[ -n "$REAL_GH" ] || REAL_GH="$(recorded_real "$BIN_DIR/gh" REAL_GH)"
[ -n "$REAL_NODE" ] || REAL_NODE="$(find_real_bin node /usr/bin/node || true)"
[ -n "$REAL_GIT" ] || REAL_GIT="$(find_real_bin git /usr/bin/git || true)"
[ -n "$REAL_GH" ] || REAL_GH="$(find_real_bin gh /usr/bin/gh || true)"

if [ -z "$REAL_NODE" ] || [ ! -x "$REAL_NODE" ]; then
  printf 'install.sh: fatal: cannot find real node binary\n' >&2
  exit 1
fi
if [ -z "$REAL_GIT" ] || [ ! -x "$REAL_GIT" ]; then
  printf 'install.sh: fatal: cannot find real git binary\n' >&2
  exit 1
fi
if [ ! -f "$BUNDLE_SRC" ]; then
  printf 'install.sh: fatal: %s is missing; run "vp run @t3tools/host-guards#build" first\n' "$BUNDLE_SRC" >&2
  exit 1
fi

# An existing guard config must name the roots this install is given (a provision passes the
# host's own): the installer never rewrites that config, so a different root there would leave the
# guards protecting the wrong tree while the provision reports success.
if [ -f "$CONFIG_FILE" ] && { [ -n "$SOURCE_ROOT_ARG" ] || [ -n "$DATA_ROOT_ARG" ]; }; then
  cfg_roots="$("$REAL_NODE" -e '
    const c = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    process.stdout.write((c.sourceRoot || "") + "\n" + (c.dataRoot || "") + "\n");
  ' "$CONFIG_FILE")" || {
    printf 'install.sh: fatal: cannot read the roots in %s\n' "$CONFIG_FILE" >&2
    exit 1
  }
  cfg_source="$(printf '%s\n' "$cfg_roots" | sed -n 1p)"
  cfg_data="$(printf '%s\n' "$cfg_roots" | sed -n 2p)"
  for pair in "sourceRoot|$cfg_source|$SOURCE_ROOT_ARG" "dataRoot|$cfg_data|$DATA_ROOT_ARG"; do
    IFS='|' read -r key have want <<<"$pair"
    if [ -n "$want" ] && ! same_root "$have" "$want"; then
      printf 'install.sh: fatal: %s in %s is %s, but this host'"'"'s root is %s; set %s to %s there (the installer never rewrites that file)\n' \
        "$key" "$CONFIG_FILE" "${have:-unset}" "$want" "$key" "$want" >&2
      exit 1
    fi
  done
fi

# Only after every check passes. An earlier run could move an older shim here as if it were a real binary; drop any such shim.
if [ "$DRY_RUN" != 1 ] && [ -d "$INSTALL_DIR/real" ]; then
  for kept_file in "$INSTALL_DIR"/real/*; do
    if [ -f "$kept_file" ] && is_guard_shim "$kept_file"; then rm -f "$kept_file"; fi
  done
fi

# Keep any real binary that sits where its shim goes.
keep_real "$REAL_NODE"; REAL_NODE="$KEPT_REAL"
keep_real "$REAL_GIT"; REAL_GIT="$KEPT_REAL"
keep_real "$REAL_GH"; REAL_GH="$KEPT_REAL"

atomic_install_file() {
  local src="$1" dst="$2" mode="$3"
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] install -m %s %s -> %s\n' "$mode" "$src" "$dst"
    return 0
  fi
  mkdir -p "$(dirname "$dst")"
  local tmp="${dst}.next.$$"
  cp "$src" "$tmp"
  chmod "$mode" "$tmp"
  mv -f "$tmp" "$dst"
}

atomic_render_shim() {
  local template="$1" dst="$2" real_placeholder="$3" real_val="$4"
  # Whatever sits at the destination is kept before the shim replaces it, even when PATH chose a
  # different binary for this shim (for example /usr/bin/git ahead of $BIN_DIR/git). A binary
  # this run chose was already kept as real/NAME. Any other one gets its own name, because
  # real/NAME may still be recorded (host-guards.json realGit, realGh) and must not change.
  local displace=1
  case "$KEPT_SOURCES" in *" $dst "*) displace=0 ;; esac
  if [ "$displace" = 1 ] && { [ -f "$dst" ] || [ -L "$dst" ]; } && ! is_guard_shim "$dst"; then
    keep_displaced "$dst"
  fi
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] render shim %s -> %s (real=%s)\n' "$(basename "$template")" "$dst" "$real_val"
    return 0
  fi
  mkdir -p "$(dirname "$dst")"
  local tmp="${dst}.next.$$"
  HG_PH="$real_placeholder" HG_VAL="$real_val" \
  HG_GUARD="$CLI_WRAPPER" HG_DEPTH="$SHIM_DEPTH_DST" HG_PORTS="$PORTS_ENV_DST" \
  awk '
    function rep(s, pat, val,    i, n, out) {
      n = length(pat)
      if (n == 0) return s
      out = ""
      while ((i = index(s, pat)) > 0) {
        out = out substr(s, 1, i - 1) val
        s = substr(s, i + n)
      }
      return out s
    }
    {
      s = $0
      s = rep(s, ENVIRON["HG_PH"], ENVIRON["HG_VAL"])
      s = rep(s, "@HOST_GUARD@", ENVIRON["HG_GUARD"])
      s = rep(s, "@SHIM_DEPTH@", ENVIRON["HG_DEPTH"])
      s = rep(s, "@PORTS_ENV@", ENVIRON["HG_PORTS"])
      print s
    }
  ' "$template" >"$tmp"
  chmod 0755 "$tmp"
  replace_kept "$tmp" "$dst"
}

# 1. Install bundled CLI and runtime support scripts atomically
atomic_install_file "$BUNDLE_SRC" "$INSTALL_DIR/bin.mjs" 0755
atomic_install_file "$SHIMS_SRC/shim-depth.sh" "$SHIM_DEPTH_DST" 0644
atomic_install_file "$SHIMS_SRC/ports-env.sh" "$PORTS_ENV_DST" 0644

if [ "$DRY_RUN" = 1 ]; then
  printf '[dry-run] write CLI wrapper %s -> %s %s\n' "$CLI_WRAPPER" "$REAL_NODE" "$INSTALL_DIR/bin.mjs"
else
  mkdir -p "$BIN_DIR"
  tmp_wrap="${CLI_WRAPPER}.next.$$"
  cat >"$tmp_wrap" <<EOF
#!/bin/bash -p
unset NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS
exec '$REAL_NODE' '$INSTALL_DIR/bin.mjs' "\$@"
EOF
  chmod 0755 "$tmp_wrap"
  mv -f "$tmp_wrap" "$CLI_WRAPPER"
fi

# 2. Write default ~/.local/lib/marscode/host-guards.json ONLY if missing
if [ ! -f "$CONFIG_FILE" ]; then
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] create default config %s (never overwrites existing)\n' "$CONFIG_FILE"
  else
    mkdir -p "$LIB_DIR"
    tmp_cfg="${CONFIG_FILE}.next.$$"
    "$REAL_NODE" -e '
      const fs = require("node:fs");
      const cfg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (process.argv[2]) cfg.orgs = [process.argv[2].toLowerCase()];
      if (process.argv[3]) cfg.sourceRoot = process.argv[3];
      if (process.argv[4]) cfg.dataRoot = process.argv[4];
      cfg.realGit = process.argv[5];
      if (process.argv[6]) cfg.realGh = process.argv[6];
      fs.writeFileSync(process.argv[7], JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
    ' "$EXAMPLE_CFG" "$ORG_ARG" "$SOURCE_ROOT_ARG" "$DATA_ROOT_ARG" "$REAL_GIT" "${REAL_GH:-/usr/bin/gh}" "$tmp_cfg"
    mv -f "$tmp_cfg" "$CONFIG_FILE"
  fi
else
  printf 'install.sh: keeping existing config at %s\n' "$CONFIG_FILE"
fi

# 3. Install shims in ~/.local/bin and ~/.local/guards
atomic_render_shim "$SHIMS_SRC/git-shim.sh" "$BIN_DIR/git" "@REAL_GIT@" "$REAL_GIT"
atomic_render_shim "$SHIMS_SRC/node-shim.sh" "$BIN_DIR/node" "@REAL_NODE@" "$REAL_NODE"

if [ -n "$REAL_GH" ] && [ -x "$REAL_GH" ]; then
  atomic_render_shim "$SHIMS_SRC/gh-shim.sh" "$BIN_DIR/gh" "@REAL_GH@" "$REAL_GH"
fi

for pkg_bin in pnpm npm yarn bun pip pip3 vp; do
  real_bin="$(recorded_real "$BIN_DIR/$pkg_bin" REAL)"
  [ -n "$real_bin" ] || real_bin="$(find_real_bin "$pkg_bin" "" || true)"
  keep_real "$real_bin"; real_bin="$KEPT_REAL"
  if [ -n "$real_bin" ]; then
    atomic_render_shim "$SHIMS_SRC/pkg-shim.sh" "$BIN_DIR/$pkg_bin" "@REAL@" "$real_bin"
  fi
done

for port_bin in docker python3 uv; do
  real_bin="$(recorded_real "$BIN_DIR/$port_bin" REAL)"
  [ -n "$real_bin" ] || real_bin="$(find_real_bin "$port_bin" "" || true)"
  keep_real "$real_bin"; real_bin="$KEPT_REAL"
  if [ -n "$real_bin" ]; then
    atomic_render_shim "$SHIMS_SRC/ports-shim.sh" "$BIN_DIR/$port_bin" "@REAL@" "$real_bin"
  fi
done

for cloud_bin in fly flyctl doppler; do
  real_bin="$(recorded_real "$GUARDS_DIR/$cloud_bin" REAL)"
  [ -n "$real_bin" ] || real_bin="$(find_real_bin "$cloud_bin" "" || true)"
  keep_real "$real_bin"; real_bin="$KEPT_REAL"
  if [ -n "$real_bin" ]; then
    atomic_render_shim "$SHIMS_SRC/cloud-shim.sh" "$GUARDS_DIR/$cloud_bin" "@REAL@" "$real_bin"
  fi
done

# 4. Update Claude/Grok/Codex hook entries to marscode-host-guard (zero Python)
update_hook_json() {
  local target_file="$1" agent_name="$2" matcher="$3"
  local pre_cmd="$CLI_WRAPPER hook"
  local sess_cmd="$CLI_WRAPPER ports-session $agent_name"
  if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run] update hooks in %s (PreToolUse=%s, SessionStart=%s)\n' "$target_file" "$pre_cmd" "$sess_cmd"
    return 0
  fi
  mkdir -p "$(dirname "$target_file")"
  "$REAL_NODE" -e '
    const fs = require("node:fs");
    const [filePath, matcher, preCmd, sessCmd] = process.argv.slice(1);
    let targetPath = filePath;
    let fileMode = 0o600;
    let data = {};
    if (fs.existsSync(filePath)) {
      targetPath = fs.realpathSync(filePath);
      fileMode = fs.statSync(targetPath).mode & 0o777;
      const raw = fs.readFileSync(targetPath, "utf8");
      if (raw.trim().length > 0) {
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (err) {
          process.stderr.write(
            "install.sh: fatal: " + targetPath + " contains invalid JSON (" + err.message + "); refusing to overwrite\n",
          );
          process.exit(1);
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          process.stderr.write(
            "install.sh: fatal: " + targetPath + " must contain a JSON object; refusing to overwrite\n",
          );
          process.exit(1);
        }
        data = parsed;
      }
    }
    if (!data.hooks || typeof data.hooks !== "object" || Array.isArray(data.hooks)) data.hooks = {};

    const isOldHostGuard = (cmd) =>
      typeof cmd === "string" &&
      (cmd.includes("host_guard.py") || cmd.includes("hg_ports.py") || cmd.includes("marscode-host-guard"));

    for (const ev of Object.keys(data.hooks)) {
      const entries = Array.isArray(data.hooks[ev]) ? data.hooks[ev] : [];
      for (const entry of entries) {
        if (entry && Array.isArray(entry.hooks)) {
          entry.hooks = entry.hooks.filter((h) => !isOldHostGuard(h && h.command));
        }
      }
      data.hooks[ev] = entries.filter((e) => e && Array.isArray(e.hooks) && e.hooks.length > 0);
      if (data.hooks[ev].length === 0) delete data.hooks[ev];
    }

    const addHook = (event, match, command, timeout) => {
      if (!Array.isArray(data.hooks[event])) data.hooks[event] = [];
      let entry = data.hooks[event].find((e) => (e.matcher ?? null) === (match || null));
      if (!entry) {
        entry = match ? { matcher: match, hooks: [] } : { hooks: [] };
        data.hooks[event].push(entry);
      }
      entry.hooks.push({ type: "command", command, timeout });
    };

    addHook("PreToolUse", matcher, preCmd, 60);
    addHook("SessionStart", "", sessCmd, 5);

    const tmp = targetPath + ".next." + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: fileMode });
    fs.chmodSync(tmp, fileMode);
    fs.renameSync(tmp, targetPath);
  ' "$target_file" "$matcher" "$pre_cmd" "$sess_cmd"
}

if [ "$INSTALL_HOOKS" = 1 ]; then
  update_hook_json "$HOME/.claude/settings.json" "claude" "Bash"
  update_hook_json "$HOME/.grok/hooks/host-guards.json" "grok" "Bash"
  update_hook_json "$HOME/.codex/hooks.json" "codex" "Bash"
fi

# 5. Post-install self-probes
if [ "$DRY_RUN" = 0 ]; then
  "$CLI_WRAPPER" self-check >/dev/null
  "$BIN_DIR/git" --version >/dev/null
  printf 'install.sh: MarsCode host-guards installed and self-check passed.\n'
else
  printf 'install.sh: dry-run complete.\n'
fi

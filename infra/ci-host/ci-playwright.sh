#!/usr/bin/env bash
# The CI hosts' Playwright and its browsers, for the toolchain in ci-hosts.json:
# always the newest stable release published at least 7 days ago (matching
# ship-queue's 7-day minimumReleaseAge soak across all repos), never an unsoaked
# day-0 release or a stale pinned build.
#
#   ci-playwright.sh install BROWSER   install the newest stable playwright-core
#                                      published >= 7 days ago in
#                                      ~/.local/share/ship-queue-ci/npm when the
#                                      one there is older, then BROWSER's build for it
#   ci-playwright.sh probe BROWSER     verify BROWSER's builds and print installed
#                                      playwright-core version (no install, no GC)
#   ci-playwright.sh latest            print the newest stable playwright-core
#                                      published >= 7 days ago
#
# BROWSER is chromium or webkit:
# - chromium (with its headless shell and ffmpeg) goes to Playwright's default
#   cache (~/.cache/ms-playwright on Linux, ~/Library/Caches/ms-playwright on
#   macOS), where a repo's own Playwright and a repo that drives the newest build
#   there (lifetasks' tests/browser) find it.
# - webkit goes to ship-queue-ci/ms-playwright, where devdeck's design check
#   finds it (devdeck/design/checkEngine.mjs).
#
# A build counts only when Playwright marked it complete and passed host library
# checks: WebKit/Firefox require Playwright's DEPENDENCIES_VALIDATED marker,
# while Chromium and ffmpeg (for which Playwright 1.66+ dropped its host check)
# require DEPENDENCIES_VALIDATED when present or a clean Linux `ldd` check. Each
# install runs with Playwright's browser GC on: Playwright deletes each
# build in that cache that no live install references, so the build an older
# playwright-core wanted goes once nothing uses it. ci-hosts.json marks both
# tools `refresh`, so every provision runs this, and a host moves to a new
# stable release at its next provision. npm checks the package's registry
# integrity; Playwright downloads its own builds.
set -euo pipefail
umask 022

t="$HOME/.local/share/ship-queue-ci"
p="$t/npm/lib/node_modules/playwright-core"
MIN_RELEASE_AGE_DAYS=7

die() { echo "ci-playwright: $*" >&2; exit 1; }

# A.B.C X.Y.Z: true when the first is older
older() {
  local a b i IFS=.
  read -r -a a <<<"${1%%[!0-9.]*}"; read -r -a b <<<"${2%%[!0-9.]*}"
  for i in 0 1 2; do
    [ "$((10#${a[i]:-0}))" -lt "$((10#${b[i]:-0}))" ] && return 0
    [ "$((10#${a[i]:-0}))" -gt "$((10#${b[i]:-0}))" ] && return 1
  done
  return 1
}

latest() {
  local meta v
  meta=$(npm view playwright-core versions time dist-tags --json --fetch-retries=1 --fetch-timeout=15000 2>/dev/null) || die "npm cannot read playwright-core release metadata"
  v=$(node -e '
const fs = require("node:fs");
const os = require("node:os");
const minAgeMs = Number(process.argv[1]) * 86400 * 1000;
const sandboxHomeOk = (() => {
  if (process.env.DEVTOOLS_INSTALL_SANDBOX !== "1" || !process.env.CI_PLAYWRIGHT_NOW_MS) return false;
  try {
    const envHome = fs.realpathSync(process.env.HOME || "");
    const realHome = fs.realpathSync(os.userInfo().homedir);
    return envHome.length > 0 && envHome !== realHome;
  } catch {
    return false;
  }
})();
const nowMs = sandboxHomeOk ? Number(process.env.CI_PLAYWRIGHT_NOW_MS) : Date.now();
if (!Number.isFinite(nowMs) || !Number.isFinite(minAgeMs)) process.exit(2);
const meta = JSON.parse(fs.readFileSync(0, "utf8"));
const times = meta && typeof meta === "object" ? meta.time : null;
const versions = meta && typeof meta === "object" ? meta.versions : null;
const latestTag = meta && typeof meta === "object" && meta["dist-tags"] ? meta["dist-tags"].latest : null;
if (!times || typeof times !== "object" || Array.isArray(times) || !Array.isArray(versions)) process.exit(2);
const publishedSet = new Set(versions.filter((item) => typeof item === "string"));
const parseSemver = (ver) => {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(ver);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]) || (a[2] - b[2]);
const capParts = typeof latestTag === "string" ? parseSemver(latestTag) : null;
if (!capParts) process.exit(2);
let best = null;
let bestParts = null;
for (const [ver, rawTs] of Object.entries(times)) {
  if (!publishedSet.has(ver)) continue;
  const parts = parseSemver(ver);
  if (!parts || typeof rawTs !== "string") continue;
  if (cmp(parts, capParts) > 0) continue;
  const publishedMs = Date.parse(rawTs);
  if (!Number.isFinite(publishedMs)) continue;
  if (nowMs - publishedMs < minAgeMs) continue;
  if (!bestParts || cmp(parts, bestParts) > 0) {
    best = ver;
    bestParts = parts;
  }
}
if (!best) process.exit(1);
process.stdout.write(best);
' "$MIN_RELEASE_AGE_DAYS" <<<"$meta") || die "npm has no stable playwright-core release at least ${MIN_RELEASE_AGE_DAYS} days old"
  [[ "$v" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || die "resolved playwright-core '$v' is not a stable release"
  echo "$v"
}

installed() { [ -f "$p/package.json" ] && node -p "require('$p/package.json').version" 2>/dev/null; }

# The install locations of BROWSER's builds, one per line, from Playwright's dry run.
locations() { # BROWSER
  if [ "$1" = chromium ]; then env -u PLAYWRIGHT_BROWSERS_PATH node "$p/cli.js" install --dry-run chromium
  else PLAYWRIGHT_BROWSERS_PATH="$t/ms-playwright" node "$p/cli.js" install --dry-run webkit; fi 2>/dev/null | sed -n 's/^ *Install location: *//p'
}

# A cache folder that is missing behind a link (7c56 keeps its caches on /data,
# linked from ~/.cache) is made where the links lead: Playwright cannot make it
# through a link to a folder that is gone.
cache_ready() {
  local dir
  dir=$(locations chromium)
  dir=${dir%%$'\n'*}
  [ -n "$dir" ] || die "playwright-core $(installed) names no chromium install location"
  dir=$(dirname "$dir")
  [ -d "$dir" ] || mkdir -p -- "$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$dir")"
}

# Verify a Linux browser/ffmpeg binary exists and resolves all shared libraries.
# Pass "static" as $2 only for binaries that may be statically linked (ffmpeg).
linux_bin_ready() { # BIN [static]
  local bin="$1" allow_static="${2:-}" out
  [ -x "$bin" ] || return 1
  command -v ldd >/dev/null 2>&1 || return 1
  if ! out=$(LC_ALL=C ldd "$bin" 2>&1); then
    if [ "$allow_static" = static ]; then
      case "$out" in
        *'not a dynamic executable'* | *'statically linked'*) return 0 ;;
      esac
    fi
    return 1
  fi
  case "$out" in
    *'not found'*) return 1 ;;
  esac
  return 0
}

# Verify a single Playwright build directory is complete and runnable.
# Playwright 1.66+ removed _validateHostRequirements (and DEPENDENCIES_VALIDATED)
# for chromium, chromium-headless-shell, and ffmpeg while keeping it for webkit
# and firefox. When DEPENDENCIES_VALIDATED is absent for those builds on Linux,
# check ldd on the installed binary so missing system libraries still fail.
build_ready() { # DIR
  local dir="$1" base bin
  [ -f "$dir/INSTALLATION_COMPLETE" ] || return 1
  base=${dir##*/}
  case "$base" in
    webkit-* | firefox-*)
      [ -f "$dir/DEPENDENCIES_VALIDATED" ]
      return $?
      ;;
  esac
  [ -f "$dir/DEPENDENCIES_VALIDATED" ] && return 0
  [ "$(uname -s)" = Linux ] || return 0
  case "$base" in
    chromium-*)
      for bin in "$dir"/chrome-linux*/chrome; do
        [ -x "$bin" ] && { linux_bin_ready "$bin"; return $?; }
      done
      return 1
      ;;
    chromium_headless_shell-*)
      for bin in "$dir"/chrome-headless-shell-linux*/chrome-headless-shell "$dir"/chrome-linux*/headless_shell; do
        [ -x "$bin" ] && { linux_bin_ready "$bin"; return $?; }
      done
      return 1
      ;;
    ffmpeg-*)
      linux_bin_ready "$dir/ffmpeg-linux" static
      return $?
      ;;
    *)
      return 1
      ;;
  esac
}

# Every build BROWSER needs is in place and runnable on this host.
complete() { # BROWSER
  local l dir
  l=$(locations "$1") || return 1
  [ -n "$l" ] || return 1
  while IFS= read -r dir; do
    [ -n "$dir" ] || continue
    build_ready "$dir" || return 1
  done <<<"$l"
}

probe() {
  local v
  case "${1:-}" in chromium | webkit) ;; *) die "usage: ci-playwright.sh probe chromium|webkit" ;; esac
  v=$(installed) || return 1
  [ -n "$v" ] || return 1
  complete "$1" || return 1
  if [ "$1" = webkit ] && [ "$(uname -s)" = Linux ]; then
    command -v dbus-run-session >/dev/null 2>&1 || return 1
  fi
  echo "$v"
}

install() {
  local want have
  case "${1:-}" in chromium | webkit) ;; *) die "usage: ci-playwright.sh install chromium|webkit" ;; esac
  want=$(latest)
  have=$(installed) || have=""
  if [ -z "$have" ] || older "$have" "$want"; then
    npm install -g --prefix "$t/npm" "playwright-core@$want"
  fi
  if [ "$1" = chromium ]; then
    cache_ready
    env -u PLAYWRIGHT_BROWSERS_PATH -u PLAYWRIGHT_SKIP_BROWSER_GC node "$p/cli.js" install chromium
  else
    env -u PLAYWRIGHT_SKIP_BROWSER_GC PLAYWRIGHT_BROWSERS_PATH="$t/ms-playwright" node "$p/cli.js" install webkit
  fi
  complete "$1" || die "playwright-core $(installed) has no complete $1 build: Playwright's host check found a system library missing, which an admin installs (as root: npx playwright-core@$(installed) install-deps $1)"
}

case "${1:-}" in
  install) shift; install "$@" ;;
  probe) shift; probe "$@" ;;
  latest) latest ;;
  *) die "usage: ci-playwright.sh install chromium|webkit | probe chromium|webkit | latest" ;;
esac

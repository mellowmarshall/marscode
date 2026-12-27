#!/usr/bin/env bash
# The CI hosts' Go toolchain, for the toolchain in ci-hosts.json:
# every CI host installs the same pinned Go release from dl.google.com/go,
# kept current by `ship-queue deps` through sq_pins.json. User-level, no sudo,
# and independent of distro apt packages or manual /usr/local/go tarballs.
#
#   ci-go.sh GO_VERSION linux-x64=SHA256 linux-arm64=SHA256 darwin-arm64=SHA256
#       GO_VERSION: MAJOR.MINOR[.PATCH]
#
# The release and its sha256 come from the manifest's install line, never from
# here; the download is checked against it before anything is installed
# (ci-download.sh). The unpacked toolchain stays on the host's data root
# (<data root>/ship-queue-ci/go-<version>), switched with switch_to (keeping
# the current and previous build), and go and gofmt link into
# ~/.local/share/ship-queue-ci/bin (and ~/.local/bin where no MarsCode host
# guard shim stands there).
set -euo pipefail
umask 022
# Prevent Go 1.21+ auto-toolchain downloads and ignore any stale GOROOT from
# prior manual /usr/local/go installs while validating and running go.
export GOTOOLCHAIN=local
unset GOROOT

ci_tool_name="ci-go"
# shellcheck source=infra/ci-host/ci-download.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/ci-download.sh"
die() { ci_say "$*"; exit 1; }
usage="usage: ci-go.sh GO_VERSION PLATFORM=SHA256..."

[ $# -ge 2 ] || { echo "$usage" >&2; exit 2; }
go_rel=$1
shift
[[ "$go_rel" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || die "'$go_rel' is not a Go release (MAJOR.MINOR[.PATCH]); nothing installed"
for a in "$@"; do case "$a" in *=*) ;; *) echo "$usage" >&2; exit 2 ;; esac; done
ci_store_init
plat=$(ci_platform) || exit 1
go_sum=$(ci_sum_for "$plat" "$@") || exit 1
case "$plat" in
  linux-x64) target=linux-amd64 ;;
  linux-arm64) target=linux-arm64 ;;
  darwin-arm64) target=darwin-arm64 ;;
esac

d=""
trap '[ -z "$d" ] || rm -rf "$d"' EXIT
go_name="go-$go_rel"
go_url="https://dl.google.com/go/go$go_rel.$target.tar.gz"

go_bin_is() {
  local out
  [ -x "$1/go" ] && [ -x "$1/gofmt" ] || return 1
  out=$("$1/go" version 2>/dev/null) || return 1
  case "$out" in "go version go$go_rel "*) return 0 ;; *) return 1 ;; esac
}

mkdir -p "$store" "$ci" "$bin" "$HOME/.local/bin"
if ! { marked "$store/$go_name" "$go_sum" && go_bin_is "$store/$go_name/bin"; }; then
  d=$(new_dir "$go_name")
  ci_fetch "$go_url" "$go_sum" "$d/go.tar.gz" || exit 1
  tar -xzf "$d/go.tar.gz" -C "$d"
  rm -f "$d/go.tar.gz"
  go_bin_is "$d/go/bin" || die "the unpacked $go_name does not run as go$go_rel; nothing installed"
  echo "$go_sum" > "$d/go/$ci_mark"
  if [ -e "$store/$go_name" ] || [ -L "$store/$go_name" ]; then
    mv "$store/$go_name" "$d/old"
  fi
  if ! mv "$d/go" "$store/$go_name"; then
    [ ! -e "$d/old" ] && [ ! -L "$d/old" ] || mv "$d/old" "$store/$go_name"
    die "cannot move $go_name into $store/$go_name; the entry there before is back"
  fi
  rm -rf "$d"
  d=""
fi

if [ -d "$ci/go" ] && [ ! -L "$ci/go" ]; then
  rm -rf "$ci/go"
fi
switch_to go "$store/$go_name" "$ci/go"
for b in go gofmt; do
  [ "$(readlink "$bin/$b" 2>/dev/null)" = "$ci/go/bin/$b" ] || swap_link "$ci/go/bin/$b" "$bin/$b"
  local_bin="$HOME/.local/bin/$b"
  if [ -f "$local_bin" ] && [ ! -L "$local_bin" ] && LC_ALL=C sed -n '2p;2q' "$local_bin" 2>/dev/null | grep -qE '^# (MarsCode host|Host) .*shim'; then
    continue
  fi
  [ "$(readlink "$local_bin" 2>/dev/null)" = "$ci/go/bin/$b" ] || swap_link "$ci/go/bin/$b" "$local_bin"
done

go_bin_is "$bin" || die "the installed $go_name at $bin/go does not run as go$go_rel"
echo "installed go: $("$bin/go" version) in $store/$go_name"

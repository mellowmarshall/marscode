#!/usr/bin/env bash
# User-level Android SDK installer for Linux x86_64 CI hosts (ci-hosts.json):
# installs SHA256-verified Android command-line tools plus the declared API
# platform, build-tools, and platform-tools under $SHIP_QUEUE_DATA_ROOT so CI
# Gradle builds stay off / and need no sudo.
#
#   ci-android-sdk.sh BUILD_TOOLS PLATFORM_API CMDLINE_BUILD linux-x64=SHA256
set -euo pipefail
umask 022

ci_tool_name="ci-android-sdk"
# shellcheck source=infra/ci-host/ci-download.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/ci-download.sh"
die() { ci_say "$*"; exit 1; }

usage="usage: ci-android-sdk.sh BUILD_TOOLS PLATFORM_API CMDLINE_BUILD linux-x64=SHA256"
[ $# -ge 4 ] || { echo "$usage" >&2; exit 2; }
build_tools=$1
platform_api=$2
cmdline_build=$3
shift 3
for a in "$@"; do case "$a" in *=*) ;; *) echo "$usage" >&2; exit 2 ;; esac; done

[[ "$build_tools" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "'$build_tools' is not a build-tools version (MAJOR.MINOR.PATCH); nothing installed"
[[ "$platform_api" =~ ^[0-9]+$ ]] || die "'$platform_api' is not an Android API level; nothing installed"
[[ "$cmdline_build" =~ ^[0-9]+$ ]] || die "'$cmdline_build' is not a commandlinetools build number; nothing installed"

plat=$(ci_platform) || exit 1
[ "$plat" = "linux-x64" ] || die "android-sdk is supported on linux-x64 only (host is $plat); nothing installed"
sum=$(ci_sum_for "$plat" "$@") || exit 1

ci_store_init
d=""
trap '[ -z "$d" ] || rm -rf "$d"' EXIT

resolve_java_home() {
  if [ -x "$ci/jdk/bin/java" ]; then
    echo "$ci/jdk"
    return 0
  fi
  local java_bin resolved
  java_bin=$(command -v java 2>/dev/null || true)
  [ -n "$java_bin" ] || die "android-sdk needs java (install the jdk tool first); nothing installed"
  resolved=$(ci_py3 -c 'import os, sys; print(os.path.dirname(os.path.dirname(os.path.realpath(sys.argv[1]))))' "$java_bin")
  echo "$resolved"
}

unpack_zip() { # ARCHIVE DEST
  ci_py3 - "$1" "$2" <<'PY'
import os, stat, sys, zipfile

archive, dest = sys.argv[1], os.path.realpath(sys.argv[2])
with zipfile.ZipFile(archive) as zf:
    for info in zf.infolist():
        mode = info.external_attr >> 16
        target = os.path.realpath(os.path.join(dest, info.filename))
        if target != dest and not target.startswith(dest + os.sep):
            sys.exit(f"path escapes destination: {info.filename}")
        if stat.S_ISLNK(mode):
            link_target = zf.read(info).decode("utf-8")
            resolved = os.path.realpath(os.path.join(os.path.dirname(target), link_target))
            if resolved != dest and not resolved.startswith(dest + os.sep):
                sys.exit(f"symlink escapes destination: {info.filename} -> {link_target}")
            os.makedirs(os.path.dirname(target), exist_ok=True)
            os.symlink(link_target, target)
            continue
        out = zf.extract(info, dest)
        if not info.is_dir() and (mode & 0o777):
            os.chmod(out, mode & 0o755)
PY
}

sdk_has_packages() { # SDK_ROOT
  [ -f "$1/platforms/android-$platform_api/android.jar" ] &&
    [ -x "$1/build-tools/$build_tools/aapt2" ] &&
    [ -x "$1/platform-tools/adb" ]
}

JAVA_HOME=$(resolve_java_home)
export JAVA_HOME
sdk_root="$store/android-sdk"
cmdline_latest="$sdk_root/cmdline-tools/latest"
sdkmanager="$cmdline_latest/bin/sdkmanager"
url="https://dl.google.com/android/repository/commandlinetools-linux-${cmdline_build}_latest.zip"

mkdir -p "$store" "$sdk_root/cmdline-tools"

if ! { marked "$cmdline_latest" "$sum" && [ -x "$sdkmanager" ]; }; then
  d=$(new_dir "android-cmdline-$cmdline_build")
  ci_fetch "$url" "$sum" "$d/cmdline-tools.zip" || exit 1
  unpack_zip "$d/cmdline-tools.zip" "$d/unpacked" || die "failed to unpack $url; nothing installed"
  [ -x "$d/unpacked/cmdline-tools/bin/sdkmanager" ] || die "unpacked archive lacks cmdline-tools/bin/sdkmanager; nothing installed"
  echo "$sum" > "$d/unpacked/cmdline-tools/$ci_mark"
  rm -rf "$cmdline_latest.prev"
  if [ -e "$cmdline_latest" ] || [ -L "$cmdline_latest" ]; then
    mv "$cmdline_latest" "$cmdline_latest.prev"
  fi
  mv "$d/unpacked/cmdline-tools" "$cmdline_latest"
  rm -rf "$cmdline_latest.prev" "$d"
  d=""
fi

if ! sdk_has_packages "$sdk_root"; then
  # Accept SDK licenses non-interactively without masking a real sdkmanager failure.
  { yes || true; } | "$sdkmanager" --sdk_root="$sdk_root" --licenses >/dev/null
  "$sdkmanager" --sdk_root="$sdk_root" --install \
    "platform-tools" \
    "platforms;android-$platform_api" \
    "build-tools;$build_tools"
  sdk_has_packages "$sdk_root" || die "sdkmanager finished without android-$platform_api, build-tools $build_tools, and platform-tools"
fi

mkdir -p "$ci"
if [ -e "$ci/android-sdk" ] && [ ! -L "$ci/android-sdk" ]; then
  ci_say "warning: kept non-symlink $ci/android-sdk; remove it to let ci-android-sdk manage it"
elif [ "$(readlink "$ci/android-sdk" 2>/dev/null)" != "$sdk_root" ]; then
  swap_link "$sdk_root" "$ci/android-sdk"
fi

if [ ! -e "$HOME/Android/Sdk" ] || [ -L "$HOME/Android/Sdk" ]; then
  mkdir -p "$HOME/Android"
  if [ "$(readlink "$HOME/Android/Sdk" 2>/dev/null)" != "$ci/android-sdk" ]; then
    swap_link "$ci/android-sdk" "$HOME/Android/Sdk"
  fi
fi

echo "installed android-sdk: build-tools $build_tools, android-$platform_api in $sdk_root"

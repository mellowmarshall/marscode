// Pure POSIX shell script builder for remote macOS ARM64 app build, feed staging, and idle-gated swap.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- standalone post-merge script runs from the extracted step tree without Effect or node_modules (#81).
import * as NodePath from "node:path";

import {
  assertValidHttpsFeedUrl,
  assertValidSha,
  assertValidVersion,
  READ_ONLY_ACTIVE_RUNS_SH,
  remotePathExpr,
  shellSingleQuote,
} from "./marscode-sync-fleet-scripts.ts";

/** Builds the remote POSIX shell script for macOS ARM64 build, feed staging, and SSH swap. */
export function buildMacDeployScript(input: {
  readonly headSha: string;
  readonly version: string;
  readonly repo: string;
  readonly dataRoot: string;
  readonly appPath: string;
  readonly t3Home: string;
  readonly updateFeedUrl?: string | undefined;
  readonly delivery?: "ssh" | "feed" | undefined;
  readonly signIdentity?: string | undefined;
  readonly signKeychain?: string | undefined;
  readonly signKeychainPasswordFile?: string | undefined;
}): string {
  const sha = assertValidSha(input.headSha);
  const version = assertValidVersion(input.version);
  const feedUrl =
    input.updateFeedUrl !== undefined ? assertValidHttpsFeedUrl(input.updateFeedUrl) : undefined;
  const isFeedOnly = input.delivery === "feed";
  if (isFeedOnly && !feedUrl) {
    throw new Error('marscode-sync: macOS delivery "feed" requires updateFeedUrl');
  }
  const signIdentity = input.signIdentity?.trim() || undefined;
  const signKeychain = input.signKeychain?.trim() || undefined;
  const signKeychainPasswordFile = input.signKeychainPasswordFile?.trim() || undefined;
  if (signIdentity === "-") {
    throw new Error('marscode-sync: signIdentity cannot be ad-hoc "-"');
  }
  if ((signKeychain || signKeychainPasswordFile) && !signIdentity) {
    throw new Error("marscode-sync: signKeychain/signKeychainPasswordFile requires signIdentity");
  }
  if (signKeychainPasswordFile && !signKeychain) {
    throw new Error("marscode-sync: signKeychainPasswordFile requires signKeychain");
  }
  const qSha = shellSingleQuote(sha);
  const qVer = shellSingleQuote(version);
  const qFeedUrl = feedUrl !== undefined ? shellSingleQuote(feedUrl) : "''";
  const qSignIdentity = signIdentity !== undefined ? shellSingleQuote(signIdentity) : "''";
  const signKeychainExpr = signKeychain !== undefined ? remotePathExpr(signKeychain) : "''";
  const signKeychainPasswordExpr =
    signKeychainPasswordFile !== undefined ? remotePathExpr(signKeychainPasswordFile) : "''";
  const repoExpr = remotePathExpr(input.repo);
  const dataRootExpr = remotePathExpr(input.dataRoot);
  const appPathExpr = remotePathExpr(input.appPath);
  const t3HomeExpr = remotePathExpr(input.t3Home);
  const appBaseName = NodePath.basename(input.appPath, ".app");
  const qAppName = shellSingleQuote(appBaseName);

  const stageCheck = feedUrl
    ? isFeedOnly
      ? [
          "is_staged() {",
          '  [ -f "$FEED_STAGE_DIR/nightly-mac.yml" ] && [ "$(cat "$FEED_STAGE_DIR/.marscode-sha" 2>/dev/null || true)" = "$HEAD_SHA" ] && [ "$(cat "$FEED_STAGE_DIR/.marscode-sign-id" 2>/dev/null || true)" = "$SIGN_IDENTITY" ] && [ -n "$(find "$FEED_STAGE_DIR" -maxdepth 1 -name \'*.zip\' -type f | head -n 1)" ]',
          "}",
        ]
      : [
          "is_staged() {",
          '  [ -d "$STAGED_DIR/app.bundle" ] && [ "$(cat "$STAGED_DIR/.marscode-version" 2>/dev/null || true)" = "$VERSION" ] && [ -f "$FEED_STAGE_DIR/nightly-mac.yml" ] && [ "$(cat "$FEED_STAGE_DIR/.marscode-sha" 2>/dev/null || true)" = "$HEAD_SHA" ] && [ "$(cat "$FEED_STAGE_DIR/.marscode-sign-id" 2>/dev/null || true)" = "$SIGN_IDENTITY" ] && [ -n "$(find "$FEED_STAGE_DIR" -maxdepth 1 -name \'*.zip\' -type f | head -n 1)" ]',
          "}",
        ]
    : [
        'is_staged() { [ -d "$STAGED_DIR/app.bundle" ] && [ "$(cat "$STAGED_DIR/.marscode-sign-id" 2>/dev/null || true)" = "$SIGN_IDENTITY" ]; }',
      ];

  const buildCommandLine = feedUrl
    ? '    T3CODE_DESKTOP_VERSION="$VERSION" T3CODE_DESKTOP_UPDATE_FEED_URL="$UPDATE_FEED_URL" node scripts/build-desktop-artifact.ts --platform mac --target zip --arch arm64'
    : '    T3CODE_DESKTOP_VERSION="$VERSION" node scripts/build-desktop-artifact.ts --platform mac --target dir --arch arm64';

  const stageArtifactsBlock = feedUrl
    ? [
        '  BUILT_MANIFEST="$WORKTREE/release/nightly-mac.yml"',
        '  [ -f "$BUILT_MANIFEST" ] || { printf "NO_MAC_FEED_MANIFEST\\n" >&2; exit 1; }',
        '  BUILT_ZIP="$(find "$WORKTREE/release" -maxdepth 1 -name \'*.zip\' -type f | head -n 1)"',
        '  [ -n "$BUILT_ZIP" ] || { printf "NO_MAC_ZIP_BUILT\\n" >&2; exit 1; }',
        '  ZIP_NAME="$(basename "$BUILT_ZIP")"',
        '  rm -rf "$FEED_STAGE_DIR.tmp" "$FEED_STAGE_DIR"',
        '  mkdir -p "$FEED_STAGE_DIR.tmp"',
        '  cp "$BUILT_MANIFEST" "$FEED_STAGE_DIR.tmp/nightly-mac.yml"',
        '  cp "$BUILT_ZIP" "$FEED_STAGE_DIR.tmp/$ZIP_NAME"',
        '  if [ -f "${BUILT_ZIP}.blockmap" ]; then cp "${BUILT_ZIP}.blockmap" "$FEED_STAGE_DIR.tmp/${ZIP_NAME}.blockmap"; fi',
        '  printf "%s\\n" "$HEAD_SHA" > "$FEED_STAGE_DIR.tmp/.marscode-sha"',
        '  printf "%s\\n" "$SIGN_IDENTITY" > "$FEED_STAGE_DIR.tmp/.marscode-sign-id"',
        '  mv "$FEED_STAGE_DIR.tmp" "$FEED_STAGE_DIR"',
        '  find "$FEED_STAGE_ROOT" -mindepth 1 -maxdepth 1 ! -name "$VERSION" -exec rm -rf {} +',
        ...(isFeedOnly
          ? []
          : [
              '  rm -rf "$STAGED_DIR.tmp" "$STAGED_DIR"',
              '  mkdir -p "$STAGED_DIR.tmp/unpacked"',
              '  ditto -x -k "$FEED_STAGE_DIR/$ZIP_NAME" "$STAGED_DIR.tmp/unpacked"',
              '  BUILT_APP="$(find "$STAGED_DIR.tmp/unpacked" -maxdepth 1 -name "*.app" -type d | head -n 1)"',
              '  [ -n "$BUILT_APP" ] || { printf "NO_MAC_APP_BUILT\\n" >&2; exit 1; }',
              '  mv "$BUILT_APP" "$STAGED_DIR.tmp/app.bundle"',
              '  rm -rf "$STAGED_DIR.tmp/unpacked"',
              '  printf "%s\\n" "$VERSION" > "$STAGED_DIR.tmp/.marscode-version"',
              '  mv "$STAGED_DIR.tmp" "$STAGED_DIR"',
              '  find "$STAGED_ROOT" -mindepth 1 -maxdepth 1 ! -name "$HEAD_SHA" -exec rm -rf {} +',
            ]),
      ]
    : [
        '  BUILT_APP="$(find "$WORKTREE/release/mac-arm64" -maxdepth 1 -name "*.app" -type d | head -n 1)"',
        '  [ -n "$BUILT_APP" ] || { printf "NO_MAC_APP_BUILT\\n" >&2; exit 1; }',
        '  rm -rf "$STAGED_DIR.tmp" "$STAGED_DIR"',
        '  mkdir -p "$STAGED_DIR.tmp"',
        '  ditto "$BUILT_APP" "$STAGED_DIR.tmp/app.bundle"',
        '  printf "%s\\n" "$SIGN_IDENTITY" > "$STAGED_DIR.tmp/.marscode-sign-id"',
        '  mv "$STAGED_DIR.tmp" "$STAGED_DIR"',
        '  find "$STAGED_ROOT" -mindepth 1 -maxdepth 1 ! -name "$HEAD_SHA" -exec rm -rf {} +',
      ];

  const announceFeedBlock = feedUrl
    ? [
        'STAGED_ZIP="$(find "$FEED_STAGE_DIR" -maxdepth 1 -name \'*.zip\' -type f | head -n 1)"',
        'STAGED_ZIP_NAME="$(basename "$STAGED_ZIP")"',
        'STAGED_BLOCKMAP_NAME=""',
        'if [ -f "$FEED_STAGE_DIR/${STAGED_ZIP_NAME}.blockmap" ]; then STAGED_BLOCKMAP_NAME="${STAGED_ZIP_NAME}.blockmap"; fi',
        'printf "MAC_FEED\\t%s\\t%s\\t%s\\t%s\\n" "$VERSION" "$FEED_STAGE_DIR" "$STAGED_ZIP_NAME" "$STAGED_BLOCKMAP_NAME"',
        ...(isFeedOnly ? ["exit 0"] : []),
      ]
    : [];

  const sshSwapBlock = isFeedOnly
    ? []
    : [
        READ_ONLY_ACTIVE_RUNS_SH,
        // Pass APP_PREFIX via environment to awk so it never appears in any pipeline command's argv.
        "app_running() {",
        '  ps -axo command= | APP_PREFIX="$APP_PATH/Contents/MacOS/" awk \'',
        '    index($0, ENVIRON["APP_PREFIX"]) > 0 { found = 1 }',
        "    END { exit(found ? 0 : 1) }",
        "  '",
        "}",
        "app_main_pids() {",
        '  ps -axo pid=,command= | APP_PREFIX="$APP_PATH/Contents/MacOS/" awk \'',
        "    {",
        "      pid = $1",
        "      cmd = $0",
        '      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "", cmd)',
        '      if (pid ~ /^[0-9]+$/ && index(cmd, ENVIRON["APP_PREFIX"]) == 1 && index(cmd, "bin.mjs") == 0 && index(cmd, "--type=") == 0) {',
        "        print pid",
        "      }",
        "    }",
        "  '",
        "}",
        "WAS_RUNNING=0",
        'if [ -f "$REOPEN_MARKER" ]; then WAS_RUNNING=1; fi',
        "if app_running; then",
        "  WAS_RUNNING=1",
        '  : > "$REOPEN_MARKER"',
        `  if ! osascript -e 'on run argv' -e 'tell application (item 1 of argv) to quit' -e 'end run' -- ${qAppName} >/dev/null 2>&1; then`,
        "    if app_running; then",
        '      MAIN_PIDS="$(app_main_pids)"',
        '      if [ -n "$MAIN_PIDS" ]; then',
        "        kill -TERM $MAIN_PIDS 2>/dev/null || true",
        "      else",
        '        rm -f "$REOPEN_MARKER"',
        '        printf "DEFERRED quit_failed\\n"',
        "        exit 0",
        "      fi",
        "    fi",
        "  fi",
        "  WAITED=0",
        '  while app_running && [ "$WAITED" -lt 30 ]; do',
        "    sleep 0.5",
        "    WAITED=$((WAITED + 1))",
        "  done",
        "  if app_running; then",
        '    printf "DEFERRED app_still_running\\n"',
        "    exit 0",
        "  fi",
        "fi",
        'APP_PARENT="$(dirname "$APP_PATH")"',
        'APP_STAGE="$APP_PARENT/.marscode-next-$$.app"',
        'APP_OLD="$APP_PARENT/.marscode-prev-$$.app"',
        'rm -rf "$APP_STAGE" "$APP_OLD"',
        'ditto "$STAGED_DIR/app.bundle" "$APP_STAGE"',
        // Shield the atomic rename window from signals; cleanup restores APP_OLD if anything exits mid-swap.
        "trap '' HUP INT TERM",
        'if [ -e "$APP_PATH" ]; then mv "$APP_PATH" "$APP_OLD"; fi',
        'if ! mv "$APP_STAGE" "$APP_PATH"; then',
        '  if [ -e "$APP_OLD" ]; then mv "$APP_OLD" "$APP_PATH"; fi',
        "  trap cleanup EXIT HUP INT TERM",
        "  exit 1",
        "fi",
        'APP_STAGE=""',
        "trap cleanup EXIT HUP INT TERM",
        'rm -rf "$APP_OLD" "$STAGED_DIR"',
        'APP_OLD=""',
        // The app writes its own launcher at `$T3_HOME/bin/t3`; the `t3` command on PATH must be a
        // link to it. A link to anything else is stale. A regular file is another install's: it stays.
        'APP_LAUNCHER="$T3_HOME/bin/t3"',
        'T3_COMMAND="$HOME/.local/bin/t3"',
        'if grep -q "^# Written by T3 Code" "$APP_LAUNCHER" 2>/dev/null; then',
        '  if [ -L "$T3_COMMAND" ] || [ ! -e "$T3_COMMAND" ]; then',
        '    mkdir -p "$HOME/.local/bin"',
        '    ln -sfn "$APP_LAUNCHER" "$T3_COMMAND"',
        "  fi",
        "fi",
        'if [ "$WAS_RUNNING" -eq 1 ]; then',
        '  open -a "$APP_PATH"',
        '  rm -f "$REOPEN_MARKER"',
        "fi",
        'printf "ACTIVATED %s\\n" "$VERSION"',
      ];

  return [
    "set -eu",
    "umask 022",
    'export PATH="$HOME/.local/share/ship-queue-ci/bin:$HOME/.local/bin:$HOME/.local/share/vite-plus/bin:$HOME/.vite-plus/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    'if [ -d "$HOME/.local/share/ship-queue-ci/vite-plus" ]; then export VP_HOME="$HOME/.local/share/ship-queue-ci/vite-plus"; fi',
    `REPO=${repoExpr}`,
    `DATA_ROOT=${dataRootExpr}`,
    `APP_PATH=${appPathExpr}`,
    `T3_HOME=${t3HomeExpr}`,
    `HEAD_SHA=${qSha}`,
    `VERSION=${qVer}`,
    `UPDATE_FEED_URL=${qFeedUrl}`,
    `SIGN_IDENTITY=${qSignIdentity}`,
    `SIGN_KEYCHAIN=${signKeychainExpr}`,
    `SIGN_KEYCHAIN_PASSWORD_FILE=${signKeychainPasswordExpr}`,
    'WORKTREE="$DATA_ROOT/sync-worktree"',
    'STAGED_ROOT="$DATA_ROOT/staged-app"',
    'STAGED_DIR="$STAGED_ROOT/$HEAD_SHA"',
    'FEED_STAGE_ROOT="$DATA_ROOT/staged-feed"',
    'FEED_STAGE_DIR="$FEED_STAGE_ROOT/$VERSION"',
    'BUILD_LOG="$DATA_ROOT/last-build.log"',
    'REOPEN_MARKER="$DATA_ROOT/.reopen-app"',
    'LOCK_DIR="$DATA_ROOT/.sync.lock"',
    'APP_STAGE=""',
    'APP_OLD=""',
    'mkdir -p "$DATA_ROOT" "$STAGED_ROOT" "$FEED_STAGE_ROOT"',
    "acquire_lock() {",
    '  if mkdir "$LOCK_DIR" 2>/dev/null; then',
    '    printf "%s\\n" "$$" > "$LOCK_DIR/pid"',
    "    return 0",
    "  fi",
    '  OLD_PID="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"',
    "  STALE=0",
    '  if [ -n "$OLD_PID" ] && ! kill -0 "$OLD_PID" 2>/dev/null; then',
    "    STALE=1",
    '  elif [ -z "$OLD_PID" ] && [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then',
    "    STALE=1",
    '  elif [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +30 2>/dev/null)" ]; then',
    "    STALE=1",
    "  fi",
    '  if [ "$STALE" -eq 1 ]; then',
    '    rm -rf "$LOCK_DIR"',
    '    if mkdir "$LOCK_DIR" 2>/dev/null; then',
    '      printf "%s\\n" "$$" > "$LOCK_DIR/pid"',
    "      return 0",
    "    fi",
    "  fi",
    "  return 1",
    "}",
    "cleanup() {",
    '  if [ -n "${APP_OLD:-}" ] && [ -e "$APP_OLD" ] && [ ! -e "$APP_PATH" ]; then',
    '    mv "$APP_OLD" "$APP_PATH" 2>/dev/null || true',
    "  fi",
    '  if [ -n "${APP_STAGE:-}" ] && [ -e "$APP_STAGE" ]; then',
    '    rm -rf "$APP_STAGE" 2>/dev/null || true',
    "  fi",
    '  rm -rf "$STAGED_DIR.tmp" "$FEED_STAGE_DIR.tmp" "$LOCK_DIR" 2>/dev/null || true',
    "}",
    "if ! acquire_lock; then",
    '  printf "DEFERRED sync_locked\\n"',
    "  exit 0",
    "fi",
    "trap cleanup EXIT HUP INT TERM",
    'if [ ! -d "$REPO/.git" ]; then',
    '  printf "MISSING_REPO %s\\n" "$REPO" >&2',
    "  exit 2",
    "fi",
    ...stageCheck,
    "if ! is_staged; then",
    // Run the build in a child `sh -eu` so `if !` never suppresses `set -e` inside the build steps.
    "  if ! sh -eu -c '",
    '    REPO="$1"; WORKTREE="$2"; HEAD_SHA="$3"; VERSION="$4"; UPDATE_FEED_URL="$5"; SIGN_IDENTITY="$6"; SIGN_KEYCHAIN="$7"; SIGN_KEYCHAIN_PASSWORD_FILE="$8"',
    '    git -C "$REPO" fetch --quiet origin main',
    '    if [ ! -e "$WORKTREE/.git" ]; then',
    '      git -C "$REPO" worktree add --detach "$WORKTREE" "$HEAD_SHA"',
    "    else",
    '      git -C "$WORKTREE" reset --hard --quiet',
    '      git -C "$WORKTREE" clean -fd --quiet',
    '      git -C "$WORKTREE" checkout --detach --quiet "$HEAD_SHA"',
    "    fi",
    '    ACTUAL_SHA="$(git -C "$WORKTREE" rev-parse HEAD)"',
    '    [ "$ACTUAL_SHA" = "$HEAD_SHA" ] || { printf "SHA_MISMATCH expected=%s actual=%s\\n" "$HEAD_SHA" "$ACTUAL_SHA" >&2; exit 1; }',
    '    cd "$WORKTREE"',
    '    rm -rf "$WORKTREE/release"',
    "    export VP_GIT_HOOKS=0",
    "    unset CARGO_TARGET_DIR T3CODE_DESKTOP_OUTPUT_DIR T3CODE_DESKTOP_MOCK_UPDATES T3CODE_DESKTOP_MAC_LOCAL_SIGN_IDENTITY T3CODE_DESKTOP_MAC_LOCAL_SIGN_KEYCHAIN || true",
    '    if [ -n "$SIGN_IDENTITY" ]; then',
    '      if [ -n "$SIGN_KEYCHAIN" ] && [ -n "$SIGN_KEYCHAIN_PASSWORD_FILE" ]; then',
    '        [ -f "$SIGN_KEYCHAIN_PASSWORD_FILE" ] || { printf "MISSING_SIGN_KEYCHAIN_PASSWORD_FILE\\n" >&2; exit 1; }',
    '        security unlock-keychain -p "$(cat "$SIGN_KEYCHAIN_PASSWORD_FILE")" "$SIGN_KEYCHAIN"',
    '        security set-keychain-settings "$SIGN_KEYCHAIN"',
    "      fi",
    '      export T3CODE_DESKTOP_MAC_LOCAL_SIGN_IDENTITY="$SIGN_IDENTITY"',
    '      if [ -n "$SIGN_KEYCHAIN" ]; then export T3CODE_DESKTOP_MAC_LOCAL_SIGN_KEYCHAIN="$SIGN_KEYCHAIN"; fi',
    "    fi",
    '    command -v vp >/dev/null 2>&1 || { printf "VP_NOT_FOUND\\n" >&2; exit 1; }',
    "    vp install --frozen-lockfile --ignore-scripts",
    buildCommandLine,
    '  \' _ "$REPO" "$WORKTREE" "$HEAD_SHA" "$VERSION" "$UPDATE_FEED_URL" "$SIGN_IDENTITY" "$SIGN_KEYCHAIN" "$SIGN_KEYCHAIN_PASSWORD_FILE" >"$BUILD_LOG" 2>&1; then',
    '    tail -n 40 "$BUILD_LOG" >&2',
    "    exit 1",
    "  fi",
    ...stageArtifactsBlock,
    "fi",
    ...announceFeedBlock,
    ...sshSwapBlock,
  ].join("\n");
}

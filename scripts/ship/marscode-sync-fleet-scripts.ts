// Pure POSIX shell command builders for remote Linux fleet hosts and shared SSH script validators.

const SAFE_SHA = /^[0-9a-f]{7,40}$/i;
const SAFE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function assertValidVersion(version: string): string {
  if (!SAFE_VERSION.test(version)) {
    throw new Error(`marscode-sync: invalid fleet version: ${version}`);
  }
  return version;
}

export function assertValidSha(sha: string): string {
  if (!SAFE_SHA.test(sha)) {
    throw new Error(`marscode-sync: invalid commit sha: ${sha}`);
  }
  return sha;
}

export function assertValidHttpsFeedUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\0]/.test(trimmed)) {
    throw new Error(`marscode-sync: invalid macOS update feed url: ${rawUrl}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`marscode-sync: invalid macOS update feed url: ${rawUrl}`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.length === 0 ||
    parsed.username.length > 0 ||
    parsed.password.length > 0
  ) {
    throw new Error(`marscode-sync: macOS update feed url must be https:// without credentials`);
  }
  return trimmed.replace(/\/+$/, "");
}

/** Remote shell snippet expanding a leading `~/` to `$HOME/` safely, then quoting the remainder. */
export function remotePathExpr(rawPath: string): string {
  if (rawPath === "~") return '"$HOME"';
  if (rawPath.startsWith("~/")) return `"$HOME"/${shellSingleQuote(rawPath.slice(2))}`;
  return shellSingleQuote(rawPath);
}

/**
 * Queries active runs read-only from `statev2.sqlite`. Only missing DB or "no such table"
 * counts as 0; any lock, WAL, or open error prints `UNKNOWN` so the caller defers safely.
 */
export const READ_ONLY_ACTIVE_RUNS_SH = [
  'ACTIVE_RUNS="$(python3 - "$T3_HOME/userdata/statev2.sqlite" <<\'PY\'',
  "import os, sqlite3, sys",
  "db = sys.argv[1]",
  "if not os.path.exists(db):",
  "    print(0)",
  "    raise SystemExit(0)",
  "conn = None",
  "try:",
  '    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=0.5)',
  "    row = conn.execute(",
  '        "SELECT count(*) FROM orchestration_v2_projection_runs "',
  "        \"WHERE status IN ('queued','preparing','starting','running','waiting')\"",
  "    ).fetchone()",
  "    print(int(row[0]) if row else 0)",
  "except sqlite3.OperationalError as exc:",
  '    if "no such table" in str(exc).lower():',
  "        print(0)",
  "    else:",
  '        print("UNKNOWN")',
  "except sqlite3.Error:",
  '    print("UNKNOWN")',
  "finally:",
  "    if conn is not None:",
  "        conn.close()",
  "PY",
  ')"',
  'case "${ACTIVE_RUNS:-UNKNOWN}" in',
  "  *[!0-9]*|'')",
  '    printf "DEFERRED active_runs_unknown\\n"',
  "    exit 0",
  "    ;;",
  "esac",
  'if [ "$ACTIVE_RUNS" -gt 0 ]; then',
  '  printf "DEFERRED active_runs=%s\\n" "$ACTIVE_RUNS"',
  "  exit 0",
  "fi",
].join("\n");

/**
 * Probes whether a linux-x64 host already has `<version>` staged for exact commit `<headSha>`,
 * either in the live version directory or in the immutable per-SHA ready directory.
 */
export function buildLinuxStageProbeScript(input: {
  readonly version: string;
  readonly headSha: string;
  readonly t3Home: string;
}): string {
  const version = assertValidVersion(input.version);
  const sha = assertValidSha(input.headSha);
  const qVer = shellSingleQuote(version);
  const qSha = shellSingleQuote(sha);
  return [
    "set -eu",
    "umask 022",
    `T3_HOME=${remotePathExpr(input.t3Home)}`,
    'VERSIONS_DIR="$T3_HOME/runtime/versions"',
    `TARGET="$VERSIONS_DIR"/${qVer}`,
    `READY="$VERSIONS_DIR/.marscode-ready-"${qSha}`,
    "is_staged() {",
    `  [ -x "$1/t3" ] && [ "$(cat "$1/.install-complete" 2>/dev/null || true)" = ${qVer} ] && [ "$(cat "$1/.marscode-sha" 2>/dev/null || true)" = ${qSha} ]`,
    "}",
    'if is_staged "$TARGET" || is_staged "$READY"; then',
    '  printf "STAGED\\n"',
    "else",
    '  printf "NEED_STAGE\\n"',
    "fi",
  ].join("\n");
}

/**
 * Builds the remote POSIX shell script that unpacks an uploaded tarball into an immutable per-SHA
 * ready directory, checks read-only SQLite active runs BEFORE touching `$TARGET_DIR`, and only
 * swaps into `$TARGET_DIR` + activates via `t3 update <version> --yes --allow-downgrade` when idle.
 */
export function buildLinuxActivateScript(input: {
  readonly version: string;
  readonly headSha: string;
  readonly t3Home: string;
  readonly remoteArchivePath?: string | undefined;
}): string {
  const version = assertValidVersion(input.version);
  const sha = assertValidSha(input.headSha);
  const t3HomeExpr = remotePathExpr(input.t3Home);
  const qVer = shellSingleQuote(version);
  const qSha = shellSingleQuote(sha);
  const unpackBlock = input.remoteArchivePath
    ? [
        `ARCHIVE=${shellSingleQuote(input.remoteArchivePath)}`,
        'trap \'rm -rf "${STAGING:-}" "$ARCHIVE"\' EXIT HUP INT TERM',
        'mkdir -p "$VERSIONS_DIR"',
        'STAGING="$(mktemp -d "$VERSIONS_DIR/.marscode-stage-XXXXXX")"',
        'tar -xzf "$ARCHIVE" -C "$STAGING" --strip-components=1',
        '"$STAGING/t3" --version >/dev/null',
        `printf '%s\\n' ${qVer} > "$STAGING/.install-complete"`,
        `printf '%s\\n' ${qSha} > "$STAGING/.marscode-sha"`,
        'rm -rf "$READY_DIR"',
        'mv "$STAGING" "$READY_DIR"',
        'rm -rf "$READY_DIR/${STAGING##*/}" "$ARCHIVE"',
        // Keep at most one deferred ready runtime on disk so repeated deferrals cannot fill disk.
        'find "$VERSIONS_DIR" -maxdepth 1 -type d -name \'.marscode-ready-*\' ! -name ".marscode-ready-$HEAD_SHA" -exec rm -rf {} +',
        "trap - EXIT HUP INT TERM",
      ].join("\n")
    : "";

  return [
    "set -eu",
    "umask 022",
    `T3_HOME=${t3HomeExpr}`,
    `HEAD_SHA=${qSha}`,
    'VERSIONS_DIR="$T3_HOME/runtime/versions"',
    `TARGET_DIR="$VERSIONS_DIR"/${qVer}`,
    `READY_DIR="$VERSIONS_DIR/.marscode-ready-"${qSha}`,
    "is_staged() {",
    `  [ -x "$1/t3" ] && [ "$(cat "$1/.install-complete" 2>/dev/null || true)" = ${qVer} ] && [ "$(cat "$1/.marscode-sha" 2>/dev/null || true)" = ${qSha} ]`,
    "}",
    unpackBlock,
    'if ! is_staged "$READY_DIR" && ! is_staged "$TARGET_DIR"; then',
    '  printf "MISSING_STAGE\\n"',
    "  exit 2",
    "fi",
    READ_ONLY_ACTIVE_RUNS_SH,
    // Only move the new build into the live version path after confirming zero active runs.
    "REPLACED_SAME_VERSION=0",
    "MOVED_IN_NEW=0",
    'if ! is_staged "$TARGET_DIR"; then',
    '  if [ -e "$TARGET_DIR" ]; then REPLACED_SAME_VERSION=1; else MOVED_IN_NEW=1; fi',
    '  rm -rf "$TARGET_DIR"',
    '  mv "$READY_DIR" "$TARGET_DIR"',
    "else",
    '  rm -rf "$READY_DIR"',
    "fi",
    'export T3CODE_HOME="$T3_HOME"',
    'export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"',
    "UPDATE_EXIT=0",
    `"$TARGET_DIR/t3" update ${qVer} --yes --allow-downgrade || UPDATE_EXIT=$?`,
    // A failed update of a build this run moved in must not stay: every merge has a new version,
    // so a host that fails each time would keep one more build. A version the service names stays,
    // and so does one whose service state cannot be read.
    'if [ "$UPDATE_EXIT" -ne 0 ]; then',
    '  STATE_FILE="$T3_HOME/runtime/service-state.json"',
    "  NAMED_EXIT=1",
    '  if [ -e "$STATE_FILE" ]; then',
    "    NAMED_EXIT=0",
    `    grep -qF '"'${qVer}'"' "$STATE_FILE" 2>/dev/null || NAMED_EXIT=$?`,
    "  fi",
    '  if [ "$MOVED_IN_NEW" -eq 1 ] && [ "$NAMED_EXIT" -eq 1 ]; then',
    '    rm -rf "$TARGET_DIR"',
    "  fi",
    '  exit "$UPDATE_EXIT"',
    "fi",
    "if command -v systemctl >/dev/null 2>&1 && systemctl --user cat t3code.service >/dev/null 2>&1; then",
    // When a same-version SHA collision replaced TARGET_DIR, `t3 update` returns early because the
    // version string matches; restart explicitly so the running process loads the new binary.
    '  if [ "$REPLACED_SAME_VERSION" -eq 1 ]; then',
    "    systemctl --user restart t3code.service",
    "  fi",
    "  WAIT_SVC=0",
    '  while [ "$WAIT_SVC" -lt 20 ]; do',
    '    SVC_STATE="$(systemctl --user is-active t3code.service 2>/dev/null || true)"',
    '    if [ "$SVC_STATE" = active ]; then break; fi',
    '    if [ "$SVC_STATE" = failed ]; then printf "SERVICE_FAILED\\n" >&2; exit 1; fi',
    "    sleep 0.5",
    "    WAIT_SVC=$((WAIT_SVC + 1))",
    "  done",
    '  systemctl --user is-active --quiet t3code.service || { printf "SERVICE_INACTIVE\\n" >&2; exit 1; }',
    "fi",
    `printf "ACTIVATED %s\\n" ${qVer}`,
  ]
    .filter(Boolean)
    .join("\n");
}

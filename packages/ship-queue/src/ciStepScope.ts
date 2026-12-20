// oxlint-disable effecttsgo/node-builtin-import -- Builds bash systemd user-scope wrappers for remote CI step cleanup.
import * as NodeCrypto from "node:crypto";

import { shellSingleQuote } from "@t3tools/ssh/command";

const PLAIN_JOB_ID_RE = /^[A-Za-z0-9_]{1,48}$/;

export function remoteStepScopePrefix(jobId: string): string {
  if (PLAIN_JOB_ID_RE.test(jobId)) {
    return `sq-ci-${jobId}-`;
  }
  const safe = jobId.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 39) || "job";
  const digest = NodeCrypto.createHash("sha256").update(jobId).digest("hex").slice(0, 8);
  return `sq-ci-${safe}_${digest}-`;
}

export function buildRemoteStepScopeExecScript(jobId: string): string {
  const prefix = remoteStepScopePrefix(jobId);
  return [
    `sq_scope=""`,
    `sq_systemctl=""`,
    `sq_systemd_run=""`,
    `sq_xdg=""`,
    `sq_stop_scope() {`,
    `  if [ -n "\${sq_scope:-}" ] && [ -n "\${sq_systemctl:-}" ]; then`,
    `    XDG_RUNTIME_DIR="$sq_xdg" "$sq_systemctl" --user stop "$sq_scope.scope" >/dev/null 2>&1 || true`,
    `    sq_scope=""`,
    `  fi`,
    `}`,
    `for sq_cand in /usr/bin/systemd-run /bin/systemd-run; do`,
    `  [ -x "$sq_cand" ] && { sq_systemd_run="$sq_cand"; break; }`,
    `done`,
    `for sq_cand in /usr/bin/systemctl /bin/systemctl; do`,
    `  [ -x "$sq_cand" ] && { sq_systemctl="$sq_cand"; break; }`,
    `done`,
    `if [ -n "$sq_systemd_run" ] && [ -n "$sq_systemctl" ]; then`,
    `  sq_xdg="/run/user/$(id -u)"`,
    `  [ -n "\${XDG_RUNTIME_DIR:-}" ] && sq_xdg="$XDG_RUNTIME_DIR"`,
    `  if XDG_RUNTIME_DIR="$sq_xdg" "$sq_systemctl" --user show-environment >/dev/null 2>&1; then`,
    `    sq_scope=${shellSingleQuote(prefix)}"\${EPOCHSECONDS:-0}-$$"`,
    `    trap 'sq_stop_scope' EXIT`,
    `    trap 'sq_stop_scope; exit 143' TERM`,
    `    trap 'sq_stop_scope; exit 130' INT`,
    `    trap 'sq_stop_scope; exit 129' HUP`,
    `  fi`,
    `fi`,
    `sq_rc=0`,
    `if [ -n "$sq_scope" ]; then`,
    `  XDG_RUNTIME_DIR="$sq_xdg" "$sq_systemd_run" --user --scope --quiet --collect --unit="$sq_scope" --property=TimeoutStopSec=5s -- "\${sq_cmd[@]}" <&0 || sq_rc=$?`,
    `  sq_stop_scope`,
    `else`,
    `  "\${sq_cmd[@]}" <&0 || sq_rc=$?`,
    `fi`,
    `exit "$sq_rc"`,
  ].join("\n");
}

export function buildRemoteDropJobScopesScript(jobId: string): string {
  const prefix = remoteStepScopePrefix(jobId);
  const unitRe = `^${prefix}[0-9]+-[0-9]+\\.scope$`;
  return [
    `sq_drop_job_scopes() {`,
    `  local sc_ctl="" sc_xdg="" sc_u="" sc_cand=""`,
    `  for sc_cand in /usr/bin/systemctl /bin/systemctl; do`,
    `    [ -x "$sc_cand" ] && { sc_ctl="$sc_cand"; break; }`,
    `  done`,
    `  [ -n "$sc_ctl" ] || return 0`,
    `  sc_xdg="/run/user/$(id -u)"`,
    `  [ -n "\${XDG_RUNTIME_DIR:-}" ] && sc_xdg="$XDG_RUNTIME_DIR"`,
    `  while IFS= read -r sc_u; do`,
    `    [ -n "$sc_u" ] || continue`,
    `    case "$sc_u" in`,
    `      ${prefix}*.scope)`,
    `        if printf '%s\\n' "$sc_u" | grep -Eq ${shellSingleQuote(unitRe)}; then`,
    `          XDG_RUNTIME_DIR="$sc_xdg" "$sc_ctl" --user stop "$sc_u" >/dev/null 2>&1 || true`,
    `        fi`,
    `        ;;`,
    `    esac`,
    `  done < <(XDG_RUNTIME_DIR="$sc_xdg" "$sc_ctl" --user list-units --type=scope --state=active,deactivating,activating --plain --no-legend ${shellSingleQuote(`${prefix}*.scope`)} 2>/dev/null | awk '{print $1}')`,
    `}`,
    `sq_drop_job_scopes`,
  ].join("\n");
}

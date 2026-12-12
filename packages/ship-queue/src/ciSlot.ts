// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Reusable per-repo `slot-0` CI checkouts and bounded warm Cargo targets for local and remote CI.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { shellSingleQuote } from "@t3tools/ssh/command";

import { removeDirForceSync } from "./fsPerm.ts";

export const DEFAULT_CI_SLOT_MAX_GB = 30;
export const DEFAULT_CI_SLOTS_BUDGET_GB = 80;
export const DEFAULT_CI_SLOT_LEASE_TTL_SEC = 7200;

export type CiSlotMode = "slot-0" | "ephemeral";

export interface CiSlotPaths {
  readonly slotsRoot: string;
  readonly slotRoot: string;
  readonly worktreeDir: string;
  readonly targetDir: string;
  readonly lockFile: string;
  readonly leaseFile: string;
  readonly lastUsedFile: string;
}

export interface LocalCiTargetLease {
  readonly mode: CiSlotMode;
  readonly cargoTargetDir: string;
  readonly release: () => void;
}

const SAFE_KEY_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeSegment(value: string, label: string): void {
  if (!SAFE_KEY_RE.test(value) || value === "." || value === "..") {
    throw new Error(`unsafe ${label}: ${JSON.stringify(value)}`);
  }
}

export function parsePositiveGb(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function ciSlotPaths(dataRoot: string, repoKey: string): CiSlotPaths {
  assertSafeSegment(repoKey, "repoKey");
  const slotsRoot = NodePath.join(dataRoot, "ci-slots");
  const slotRoot = NodePath.join(slotsRoot, repoKey);
  return {
    slotsRoot,
    slotRoot,
    worktreeDir: NodePath.join(slotRoot, "slot-0"),
    targetDir: NodePath.join(slotRoot, "target"),
    lockFile: NodePath.join(slotRoot, "slot-0.lock"),
    leaseFile: NodePath.join(slotRoot, "slot-0.lease"),
    lastUsedFile: NodePath.join(slotRoot, ".last-used"),
  };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "EPERM";
  }
}

function directoryBytesSync(dir: string): number {
  let total = 0;
  const stack: string[] = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: NodeFS.Dirent[];
    try {
      entries = NodeFS.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = NodePath.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += NodeFS.lstatSync(full).size;
        } catch {
          // Concurrent removal is benign.
        }
      }
    }
  }
  return total;
}

interface ParsedLease {
  readonly jobId: string;
  readonly pid: number;
  readonly startedSec: number;
}

function readLocalLease(leaseFile: string): ParsedLease | null {
  try {
    const raw = NodeFS.readFileSync(leaseFile, "utf8").trim();
    const [jobId, pidRaw, startedRaw] = raw.split(/\s+/);
    if (!jobId || !pidRaw || !startedRaw) return null;
    const pid = Number.parseInt(pidRaw, 10);
    const startedSec = Number.parseInt(startedRaw, 10);
    if (!Number.isFinite(pid) || !Number.isFinite(startedSec)) return null;
    return { jobId, pid, startedSec };
  } catch {
    return null;
  }
}

function isLeaseActive(lease: ParsedLease | null, nowSec: number, ttlSec: number): boolean {
  if (!lease) return false;
  if (nowSec - lease.startedSec > ttlSec) return false;
  return isPidAlive(lease.pid);
}

function tryClaimLocalLease(
  leaseFile: string,
  jobId: string,
  pid: number,
  nowSec: number,
  ttlSec: number,
): boolean {
  const payload = `${jobId} ${pid} ${nowSec}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = NodeFS.openSync(leaseFile, "wx", 0o644);
      try {
        NodeFS.writeSync(fd, payload);
      } finally {
        NodeFS.closeSync(fd);
      }
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") return false;
      const existing = readLocalLease(leaseFile);
      if (existing && existing.jobId === jobId && existing.pid === pid) return true;
      if (isLeaseActive(existing, nowSec, ttlSec)) return false;
      try {
        NodeFS.unlinkSync(leaseFile);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function enforceLocalSlotBudget(input: {
  readonly slotsRoot: string;
  readonly activeRepoKey: string;
  readonly maxSlotBytes: number;
  readonly hostBudgetBytes: number;
  readonly nowSec: number;
  readonly ttlSec: number;
}): void {
  const activeTarget = NodePath.join(input.slotsRoot, input.activeRepoKey, "target");
  if (NodeFS.existsSync(activeTarget) && directoryBytesSync(activeTarget) > input.maxSlotBytes) {
    removeDirForceSync(activeTarget);
  }
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(input.slotsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const slots: Array<{
    readonly key: string;
    readonly targetDir: string;
    readonly bytes: number;
    readonly lastUsedMs: number;
    readonly locked: boolean;
  }> = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const slotRoot = NodePath.join(input.slotsRoot, entry.name);
    const targetDir = NodePath.join(slotRoot, "target");
    if (!NodeFS.existsSync(targetDir)) continue;
    const bytes = directoryBytesSync(targetDir);
    totalBytes += bytes;
    const lease = readLocalLease(NodePath.join(slotRoot, "slot-0.lease"));
    const locked =
      entry.name === input.activeRepoKey || isLeaseActive(lease, input.nowSec, input.ttlSec);
    let lastUsedMs = 0;
    try {
      lastUsedMs = NodeFS.statSync(NodePath.join(slotRoot, ".last-used")).mtimeMs;
    } catch {
      try {
        lastUsedMs = NodeFS.statSync(targetDir).mtimeMs;
      } catch {
        lastUsedMs = 0;
      }
    }
    slots.push({ key: entry.name, targetDir, bytes, lastUsedMs, locked });
  }
  if (totalBytes <= input.hostBudgetBytes) return;
  const evictable = slots
    .filter((slot) => !slot.locked)
    .toSorted((a, b) => a.lastUsedMs - b.lastUsedMs);
  for (const slot of evictable) {
    if (totalBytes <= input.hostBudgetBytes) break;
    removeDirForceSync(slot.targetDir);
    totalBytes -= slot.bytes;
  }
}

/**
 * Claims the repo's local warm `slot-0` Cargo target directory under `<dataRoot>/ci-slots/<key>/target`.
 * Falls back to a job-private ephemeral target directory when another live job already holds `slot-0`.
 */
export function acquireLocalCiTargetSlot(input: {
  readonly dataRoot: string;
  readonly repoKey: string;
  readonly jobId: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly pid?: number | undefined;
  readonly nowSec?: number | undefined;
  readonly ttlSec?: number | undefined;
  readonly maxSlotBytes?: number | undefined;
  readonly hostBudgetBytes?: number | undefined;
}): LocalCiTargetLease {
  assertSafeSegment(input.repoKey, "repoKey");
  assertSafeSegment(input.jobId, "jobId");
  const env = input.env ?? process.env;
  const maxSlotBytes =
    input.maxSlotBytes ??
    parsePositiveGb(env.SHIP_QUEUE_CI_SLOT_MAX_GB, DEFAULT_CI_SLOT_MAX_GB) * 1024 ** 3;
  const hostBudgetBytes =
    input.hostBudgetBytes ??
    parsePositiveGb(env.SHIP_QUEUE_CI_SLOTS_BUDGET_GB, DEFAULT_CI_SLOTS_BUDGET_GB) * 1024 ** 3;
  const paths = ciSlotPaths(input.dataRoot, input.repoKey);
  const pid = input.pid ?? process.pid;
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = input.ttlSec ?? DEFAULT_CI_SLOT_LEASE_TTL_SEC;

  NodeFS.mkdirSync(paths.slotRoot, { recursive: true });
  const claimed = tryClaimLocalLease(paths.leaseFile, input.jobId, pid, nowSec, ttlSec);
  if (claimed) {
    try {
      NodeFS.writeFileSync(paths.lastUsedFile, `${nowSec}\n`);
      enforceLocalSlotBudget({
        slotsRoot: paths.slotsRoot,
        activeRepoKey: input.repoKey,
        maxSlotBytes,
        hostBudgetBytes,
        nowSec,
        ttlSec,
      });
      NodeFS.mkdirSync(paths.targetDir, { recursive: true });
    } catch {
      // Best-effort budget maintenance; keep the claimed target dir usable.
    }
    return {
      mode: "slot-0",
      cargoTargetDir: paths.targetDir,
      release: () => {
        const current = readLocalLease(paths.leaseFile);
        if (current && current.jobId === input.jobId && current.pid === pid) {
          try {
            NodeFS.unlinkSync(paths.leaseFile);
          } catch {
            // Already removed.
          }
        }
      },
    };
  }

  const ephemeralTarget = NodePath.join(
    input.dataRoot,
    "ci",
    input.repoKey,
    `${input.jobId}-target`,
  );
  NodeFS.mkdirSync(ephemeralTarget, { recursive: true });
  return {
    mode: "ephemeral",
    cargoTargetDir: ephemeralTarget,
    release: () => {
      removeDirForceSync(ephemeralTarget);
    },
  };
}

/** Non-throwing wrapper around `acquireLocalCiTargetSlot` so filesystem errors fall back cleanly. */
export function tryAcquireLocalCiTargetSlot(
  input: Parameters<typeof acquireLocalCiTargetSlot>[0],
): LocalCiTargetLease | null {
  try {
    return acquireLocalCiTargetSlot(input);
  } catch {
    return null;
  }
}

/**
 * Remote bash script that claims `<dataRoot>/ci-slots/<key>/slot-0` under an exclusive `flock`
 * lease, resets and cleans it (`git reset --hard && git clean -ffdx`), enforces per-slot cap and
 * per-host LRU budget on `target/`, and falls back to an ephemeral job checkout when `slot-0` is
 * held by another active job.
 */
export function buildRemoteSlotSetupScript(input: {
  readonly setup: string;
  readonly clone: string;
  readonly dataRootShell: string;
  readonly key: string;
  readonly jobId: string;
  readonly activeRef: string;
  readonly stepsRef: string;
  readonly ephemeralBranch: string;
  readonly paths: ReadonlyArray<string>;
  readonly hasBody: boolean;
  readonly maxSlotGb?: number | undefined;
  readonly hostBudgetGb?: number | undefined;
  readonly leaseTtlSec?: number | undefined;
}): string {
  assertSafeSegment(input.key, "key");
  assertSafeSegment(input.jobId, "jobId");
  const q = shellSingleQuote;
  const stepPaths = input.paths.map(q).join(" ");
  const defaultMaxGb = input.maxSlotGb ?? DEFAULT_CI_SLOT_MAX_GB;
  const defaultBudgetGb = input.hostBudgetGb ?? DEFAULT_CI_SLOTS_BUDGET_GB;
  const ttlSec = input.leaseTtlSec ?? DEFAULT_CI_SLOT_LEASE_TTL_SEC;
  const ephBranch = q(input.ephemeralBranch);

  return `${input.setup}
c=${q(input.clone)}
slots_root="${input.dataRootShell}/ci-slots"
slot_root="$slots_root/"${q(input.key)}
slot_wt="$slot_root/slot-0"
slot_target="$slot_root/target"
slot_lock="$slot_root/slot-0.lock"
slot_lease="$slot_root/slot-0.lease"
eph_wt="${input.dataRootShell}/ci/"${q(`${input.key}/${input.jobId}`)}
eph_target="${input.dataRootShell}/ci/"${q(`${input.key}/${input.jobId}-target`)}
now_sec=$(date +%s)
max_slot_gb="\${SHIP_QUEUE_CI_SLOT_MAX_GB:-${defaultMaxGb}}"
case "$max_slot_gb" in ''|*[!0-9]*|0) max_slot_gb=${defaultMaxGb} ;; esac
max_slot_kb=$((max_slot_gb * 1024 * 1024))
budget_gb="\${SHIP_QUEUE_CI_SLOTS_BUDGET_GB:-${defaultBudgetGb}}"
case "$budget_gb" in ''|*[!0-9]*|0) budget_gb=${defaultBudgetGb} ;; esac
budget_kb=$((budget_gb * 1024 * 1024))
mkdir -p "$slot_root" || exit 1
claim_slot() {
  if [ -f "$slot_lease" ]; then
    read -r lease_job lease_ts < "$slot_lease" 2>/dev/null || true
    if [ -n "\${lease_job:-}" ] && [ "$lease_job" != ${q(input.jobId)} ] && [ -n "\${lease_ts:-}" ] && [ $((now_sec - lease_ts)) -lt ${ttlSec} ]; then
      return 1
    fi
  fi
  printf '%s %s\\n' ${q(input.jobId)} "$now_sec" > "$slot_lease.tmp.$$" && mv -f "$slot_lease.tmp.$$" "$slot_lease"
}
slot_mode=ephemeral
if command -v flock >/dev/null 2>&1; then
  ( exec 9>"$slot_lock"; flock -w 15 9 && claim_slot ) && slot_mode=slot-0
else
  claim_slot && slot_mode=slot-0
fi
safe_rm() {
  [ -L "$1" ] && { rm -f "$1"; return $?; }
  [ -e "$1" ] || return 0
  rm -rf "$1" 2>/dev/null || { chmod -R u+rwX "$1" 2>/dev/null || true; rm -rf "$1"; }
}
fail_setup() {
  if [ "$slot_mode" = slot-0 ]; then
    rm -f "$slot_lease"
  else
    cd "$c" && { git worktree remove --force "$wt" 2>/dev/null || safe_rm "$wt"; safe_rm "$cargo_target"; git worktree prune; git branch -D -q ${ephBranch} 2>/dev/null; }
  fi
  exit 1
}
if [ "$slot_mode" = slot-0 ]; then
  wt="$slot_wt"
  cargo_target="$slot_target"
  cd "$c" || fail_setup
  if [ -d "$wt" ] && ! git -C "$wt" rev-parse --git-dir >/dev/null 2>&1; then
    git worktree remove --force "$wt" 2>/dev/null || safe_rm "$wt"
    git worktree prune
  fi
  if [ ! -d "$wt" ]; then
    git -c core.hooksPath=/dev/null worktree add -q -f --detach --no-checkout "$wt" ${q(input.activeRef)} || fail_setup
  else
    git -C "$wt" -c core.hooksPath=/dev/null checkout -q --force --detach ${q(input.activeRef)} || {
      git worktree remove --force "$wt" 2>/dev/null || safe_rm "$wt"
      git worktree prune
      git -c core.hooksPath=/dev/null worktree add -q -f --detach --no-checkout "$wt" ${q(input.activeRef)} || fail_setup
    }
  fi
  cd "$wt" && git -c core.hooksPath=/dev/null reset -q --hard --no-recurse-submodules && (git clean -ffdx || { chmod -R u+rwX "$wt" 2>/dev/null || true; git clean -ffdx; }) && g=$(git rev-parse --absolute-git-dir) || fail_setup
  printf '%s\\n' "$now_sec" > "$slot_root/.last-used"
  if [ -d "$slot_target" ]; then
    sz_kb=$(du -sk "$slot_target" 2>/dev/null | awk '{print $1}')
    if [ -n "\${sz_kb:-}" ] && [ "$sz_kb" -gt "$max_slot_kb" ]; then safe_rm "$slot_target"; fi
  fi
  total_kb=$(du -sk "$slots_root"/*/target 2>/dev/null | awk '{s+=$1} END{print s+0}')
  if [ "\${total_kb:-0}" -gt "$budget_kb" ]; then
    evict_cand() {
      cand="$1"
      if [ -f "$cand/slot-0.lease" ]; then
        read -r cj ct < "$cand/slot-0.lease" 2>/dev/null || true
        if [ -n "\${ct:-}" ] && [ $((now_sec - ct)) -lt ${ttlSec} ]; then return 1; fi
      fi
      safe_rm "$cand/target"
    }
    while IFS= read -r cand; do
      [ -n "$cand" ] || continue
      [ "$total_kb" -le "$budget_kb" ] && break
      ckb=$(du -sk "$cand/target" 2>/dev/null | awk '{print $1}')
      if command -v flock >/dev/null 2>&1; then
        ( exec 8>"$cand/slot-0.lock"; flock -n 8 && evict_cand "$cand" ) && total_kb=$((total_kb - \${ckb:-0})) || true
      else
        evict_cand "$cand" && total_kb=$((total_kb - \${ckb:-0})) || true
      fi
    done <<EOF
$(for d in "$slots_root"/*; do [ -d "$d/target" ] || continue; [ "$d" = "$slot_root" ] && continue; ts=$(cat "$d/.last-used" 2>/dev/null || echo 0); printf '%s %s\\n' "$ts" "$d"; done | sort -n | cut -d' ' -f2-)
EOF
  fi
  mkdir -p "$cargo_target" || fail_setup
else
  wt="$eph_wt"
  cargo_target="$eph_target"
  cd "$c" || exit 1
  if [ -e "$wt" ]; then git worktree remove --force "$wt" 2>/dev/null || safe_rm "$wt"; git worktree prune; fi
  mkdir -p "\${wt%/*}" "$cargo_target" && git -c core.hooksPath=/dev/null worktree add -q -f --no-checkout -B ${ephBranch} "$wt" ${q(input.activeRef)} || fail_setup
  cd "$wt" && git -c core.hooksPath=/dev/null reset -q --hard --no-recurse-submodules && g=$(git rev-parse --absolute-git-dir) || fail_setup
fi
rm -rf "$g/ship-queue-base" "$g/ship-queue-playbook-evidence" "$g/ship-queue-bin" "$g/ship-queue-doppler-config" && mkdir -p "$g/ship-queue-base" || fail_setup
${stepPaths ? `git archive ${q(input.stepsRef)} -- ${stepPaths} | tar -x -C "$g/ship-queue-base" || fail_setup` : ":"}
${input.hasBody ? 'cat > "$g/ship-queue-body.md" || fail_setup' : 'rm -f "$g/ship-queue-body.md"'}
echo "slot_mode $slot_mode"
echo "cargo_target $cargo_target"
echo "wt $wt"`;
}

/**
 * Remote bash cleanup after a CI run: always drops job refs; releases `slot-0` lease while keeping
 * warm checkout and target intact, or removes ephemeral worktree + target dir.
 */
export function buildRemoteSlotDropScript(input: {
  readonly clone: string;
  readonly worktree: string;
  readonly jobId: string;
  readonly slotMode: CiSlotMode;
  readonly dataRootShell: string;
  readonly key: string;
  readonly cargoTarget?: string | undefined;
  readonly ephemeralBranch: string;
  readonly refs: ReadonlyArray<string>;
}): string {
  const q = shellSingleQuote;
  const refs = input.refs.map(q).join(" ");
  if (input.slotMode === "slot-0") {
    return `cd ${q(input.clone)} || exit 0
slot_root="${input.dataRootShell}/ci-slots/"${q(input.key)}
slot_lock="$slot_root/slot-0.lock"
slot_lease="$slot_root/slot-0.lease"
release_lease() {
  g=$(git -C ${q(input.worktree)} rev-parse --absolute-git-dir 2>/dev/null || true)
  if [ -n "\${g:-}" ]; then rm -rf "$g/ship-queue-doppler-config" "$g/ship-queue-body.md"; fi
  if [ -f "$slot_lease" ]; then
    read -r lease_job _ < "$slot_lease" 2>/dev/null || true
    if [ "\${lease_job:-}" = ${q(input.jobId)} ]; then rm -f "$slot_lease"; fi
  fi
}
if command -v flock >/dev/null 2>&1; then
  ( exec 9>"$slot_lock"; flock -w 15 9 && release_lease ) || release_lease
else
  release_lease
fi
for r in ${refs}; do git update-ref -d "$r" 2>/dev/null; done
exit 0`;
  }
  return `cd ${q(input.clone)} || exit 0
safe_rm() {
  [ -L "$1" ] && { rm -f "$1"; return $?; }
  [ -e "$1" ] || return 0
  rm -rf "$1" 2>/dev/null || { chmod -R u+rwX "$1" 2>/dev/null || true; rm -rf "$1"; }
}
git worktree remove --force ${q(input.worktree)} 2>/dev/null || safe_rm ${q(input.worktree)}
${input.cargoTarget ? `safe_rm ${q(input.cargoTarget)}` : ":"}
git worktree prune
git branch -D -q ${q(input.ephemeralBranch)} 2>/dev/null
for r in ${refs}; do git update-ref -d "$r" 2>/dev/null; done
exit 0`;
}

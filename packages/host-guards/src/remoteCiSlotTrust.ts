// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Fail-closed remote ship-queue CI slot trust check for tree-guard.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import {
  isCleanNonAgentBatchCaller,
  isDirectLeafSymlink,
  isSafeSegment,
  parseCiSlotWorktreePath,
} from "./ciSlotGitOps.ts";
import type { HostGuardsConfig } from "./hostConfig.ts";
import { readProcCgroup, type ProcFsReader } from "./procFs.ts";
import type { RepoInfo } from "./repoScope.ts";

// Mirrors DEFAULT_CI_SLOT_LEASE_TTL_SEC in @t3tools/ship-queue/ciSlot.ts.
const CI_SLOT_LEASE_TTL_SEC = 7200;
const FUTURE_SKEW_TOLERANCE_SEC = 60;
const PLAIN_JOB_ID_RE = /^[A-Za-z0-9_]{1,48}$/;
const REMOTE_CI_SCOPE_RE = /\/(sq-ci-[^/\s]+\.scope)(?:\/|\s|$)/;
const SCOPE_SUFFIX_RE = /^[0-9]+-[0-9]+\.scope$/;
const DIGITS_RE = /^\d+$/;

// Mirrors remoteStepScopePrefix in @t3tools/ship-queue/ciStepScope.ts.
function expectedRemoteStepScopePrefix(jobId: string): string {
  if (PLAIN_JOB_ID_RE.test(jobId)) {
    return `sq-ci-${jobId}-`;
  }
  const safe = jobId.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 39) || "job";
  const digest = NodeCrypto.createHash("sha256").update(jobId).digest("hex").slice(0, 8);
  return `sq-ci-${safe}_${digest}-`;
}

function hasValidScopeIfPresent(jobId: string, procFs: ProcFsReader): boolean {
  const selfPid = procFs.selfPid();
  const cgroup = readProcCgroup(selfPid, procFs) || readProcCgroup("self", procFs);
  if (!cgroup.includes("/sq-ci-")) return true;
  const match = REMOTE_CI_SCOPE_RE.exec(cgroup);
  const scopeName = match?.[1];
  if (!scopeName) return false;
  const prefix = expectedRemoteStepScopePrefix(jobId);
  return scopeName.startsWith(prefix) && SCOPE_SUFFIX_RE.test(scopeName.slice(prefix.length));
}

function hasValidSlotLease(
  slotWorktreePath: string,
  jobId: string,
  nowSec: number,
  procFs: ProcFsReader,
): boolean {
  const leasePath = NodePath.join(NodePath.dirname(slotWorktreePath), "slot-0.lease");
  if (isDirectLeafSymlink(leasePath, "/")) return false;
  const raw = procFs.readText(leasePath);
  if (!raw) return false;
  const parts = raw.trim().split(/\s+/);
  if (parts.length !== 2) return false;
  const [leaseJob, leaseTsRaw] = parts as [string, string];
  if (leaseJob !== jobId || !DIGITS_RE.test(leaseTsRaw)) return false;
  const leaseTs = Number.parseInt(leaseTsRaw, 10);
  if (!Number.isSafeInteger(leaseTs)) return false;
  const ageSec = nowSec - leaseTs;
  return ageSec >= -FUTURE_SKEW_TOLERANCE_SEC && ageSec < CI_SLOT_LEASE_TTL_SEC;
}

/**
 * Fail-closed check for remote `ship-queue` CI slot runs (where the worker runs on another host):
 * requires env markers, repo slug, slot path, active lease/branch, `sq-ci-` scope (if present), and
 * root-`sshd` batch ancestry. Same-UID limit matches `drillTrust.ts`; `BASH_FUNC_*` is allowed
 * because CI exports functions while the guard runs via `bash -p` into Node.
 */
export function hasActiveRemoteCiSlotContext(
  repo: RepoInfo,
  cwd: string,
  config: HostGuardsConfig,
  env: NodeJS.ProcessEnv,
  procFs: ProcFsReader,
  nowSec: number = Math.floor(Date.now() / 1000),
): boolean {
  if (env.SHIP_QUEUE_CI !== "1") return false;
  const jobId = env.SHIP_QUEUE_JOB?.trim() ?? "";
  if (!isSafeSegment(jobId)) return false;
  const envRepo = env.SHIP_QUEUE_REPO?.trim().toLowerCase() ?? "";
  if (!repo.slug || repo.slug === "?" || envRepo !== repo.slug.toLowerCase()) return false;

  const target = parseCiSlotWorktreePath(repo.top, cwd, repo, config);
  if (!target) return false;

  if (target.kind === "slot-0") {
    if (!hasValidSlotLease(target.resolved, jobId, nowSec, procFs)) return false;
  } else if (target.jobId !== jobId || repo.headBranch !== `ship-queue-ci-${jobId}`) {
    return false;
  }

  if (!hasValidScopeIfPresent(jobId, procFs)) return false;
  return isCleanNonAgentBatchCaller(env, procFs, { allowBashFuncEnv: true });
}

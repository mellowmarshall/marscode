// oxlint-disable effecttsgo/node-builtin-import -- Strict validation of T3 server temporary hooks dirs (quarantine fetch and checkpoint index prep).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { safeRealpath } from "./hostConfig.ts";
import type { RepoInfo } from "./repoScope.ts";

const T3_QUARANTINE_OBJDIR_RE = /^tmp_objdir-t3code-[A-Za-z0-9._-]+$/;
const T3_CHECKPOINT_PREP_DIR_RE = /^t3-checkpoint-prep-[A-Za-z0-9._-]+$/;

function verifyOwnedDir(
  dirPath: string,
  hostUid: number | null,
  forbiddenModeMask: number,
): string | null {
  if (!dirPath || dirPath === "?" || dirPath.split(/[\\/]/).includes("..")) {
    return null;
  }
  try {
    const st = NodeFS.lstatSync(dirPath);
    if (!st.isDirectory()) return null;
    if (hostUid !== null && st.uid !== hostUid) return null;
    if ((st.mode & forbiddenModeMask) !== 0) return null;
    return NodeFS.realpathSync(dirPath);
  } catch {
    return null;
  }
}

/**
 * Validates `<gitCommonDir>/objects/tmp_objdir-t3code-<id>/hooks` for T3 server quarantine fetches.
 */
export function isT3QuarantineFetchHooksDir(requestedHooks: string, repo: RepoInfo): boolean {
  const hostUid = typeof process.getuid === "function" ? process.getuid() : null;
  const realRequested = verifyOwnedDir(requestedHooks, hostUid, 0o002);
  if (!realRequested || NodePath.basename(realRequested) !== "hooks") return false;
  const quarantineDir = NodePath.dirname(realRequested);
  if (!T3_QUARANTINE_OBJDIR_RE.test(NodePath.basename(quarantineDir))) return false;
  if (!verifyOwnedDir(quarantineDir, hostUid, 0o002)) return false;
  const realObjectsDir = safeRealpath(NodePath.join(repo.commonDir, "objects"));
  return NodePath.dirname(quarantineDir) === realObjectsDir;
}

/**
 * Validates T3 server checkpoint index prep operations:
 * - `git ... -c core.hooksPath=<gitCommonDir>/t3-checkpoint-prep-<id>/worktree read-tree --reset <ref>`
 * - `git ... -c core.hooksPath=<gitCommonDir>/t3-checkpoint-prep-<id>/worktree ls-files -v -z`
 * with `GIT_INDEX_FILE=<prepDir>/index` and `GIT_WORK_TREE=<prepDir>/worktree`.
 */
export function isT3CheckpointPrepOp(
  sub: ReadonlyArray<string>,
  requestedHooks: string,
  runEnv: NodeJS.ProcessEnv,
  repo: RepoInfo,
): boolean {
  const isReadTreeReset =
    sub.length === 3 &&
    sub[0] === "read-tree" &&
    sub[1] === "--reset" &&
    Boolean(sub[2]) &&
    !sub[2]!.startsWith("-");
  const isLsFilesScan =
    sub.length === 3 && sub[0] === "ls-files" && sub[1] === "-v" && sub[2] === "-z";
  if (!isReadTreeReset && !isLsFilesScan) return false;

  const hostUid = typeof process.getuid === "function" ? process.getuid() : null;
  const realWorkTree = verifyOwnedDir(requestedHooks, hostUid, 0o002);
  if (!realWorkTree || NodePath.basename(realWorkTree) !== "worktree") return false;
  const prepDir = NodePath.dirname(realWorkTree);
  if (!T3_CHECKPOINT_PREP_DIR_RE.test(NodePath.basename(prepDir))) return false;
  // `mkdtemp` creates `t3-checkpoint-prep-*` with 0700; refuse group/world-accessible prep dirs.
  const realPrepDir = verifyOwnedDir(prepDir, hostUid, 0o077);
  if (!realPrepDir) return false;

  const realCommonDir = safeRealpath(repo.commonDir);
  if (NodePath.dirname(realPrepDir) !== realCommonDir) return false;

  const workTreeEnv = runEnv.GIT_WORK_TREE?.trim() ?? "";
  const indexEnv = runEnv.GIT_INDEX_FILE?.trim() ?? "";
  if (!workTreeEnv || !indexEnv) return false;
  if (workTreeEnv.split(/[\\/]/).includes("..") || indexEnv.split(/[\\/]/).includes("..")) {
    return false;
  }
  const realEnvWorkTree = verifyOwnedDir(workTreeEnv, hostUid, 0o002);
  if (!realEnvWorkTree || realEnvWorkTree !== realWorkTree) return false;
  const expectedIndex = NodePath.join(realPrepDir, "index");
  if (indexEnv.endsWith("/") || indexEnv.endsWith("\\")) return false;
  if (NodePath.basename(indexEnv) !== "index") return false;
  if (safeRealpath(NodePath.dirname(indexEnv)) !== realPrepDir) return false;
  try {
    const st = NodeFS.lstatSync(indexEnv);
    return (
      st.isFile() &&
      (hostUid === null || st.uid === hostUid) &&
      safeRealpath(indexEnv) === expectedIndex
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

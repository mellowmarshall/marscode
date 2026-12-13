// oxlint-disable effecttsgo/node-builtin-import -- Link-safe tree walks, sizes and removals for reaper sweeps.
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

interface WalkEntry {
  readonly path: string;
  readonly name: string;
  readonly parentRel: ReadonlyArray<string>;
}

/** Every entry below root, depth first, never following a link. Stops when visit returns true. */
async function walk(root: string, visit: (entry: WalkEntry) => Promise<boolean>): Promise<boolean> {
  const stack: Array<{ dir: string; rel: ReadonlyArray<string> }> = [{ dir: root, rel: [] }];
  while (stack.length > 0) {
    const { dir, rel } = stack.pop()!;
    let children: Array<NodeFS.Dirent>;
    try {
      children = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const child of children) {
      const childPath = NodePath.join(dir, child.name);
      if (await visit({ path: childPath, name: child.name, parentRel: rel })) return true;
      if (child.isDirectory()) stack.push({ dir: childPath, rel: [...rel, child.name] });
    }
  }
  return false;
}

/**
 * True at the first entry (root included) changed at or after cutoffMs. With `gitIsRecent`,
 * a `.git` anywhere outside node_modules counts too: a checkout is never exhaust.
 */
export async function hasRecentEntry(
  root: string,
  cutoffMs: number,
  options: { readonly gitIsRecent?: boolean } = {},
): Promise<boolean> {
  try {
    if ((await NodeFSP.lstat(root)).mtimeMs >= cutoffMs) return true;
  } catch {
    return false;
  }
  return walk(root, async (entry) => {
    if (
      options.gitIsRecent === true &&
      entry.name === ".git" &&
      !entry.parentRel.includes("node_modules")
    ) {
      return true;
    }
    try {
      return (await NodeFSP.lstat(entry.path)).mtimeMs >= cutoffMs;
    } catch {
      return false;
    }
  });
}

/** Entries a git-data check reads before it gives up and treats the tree as unsafe. */
const GIT_DATA_SCAN_LIMIT = 200_000;
const LSTAT_BATCH_SIZE = 64;

export type InspectTreeResult =
  | { readonly kind: "ok"; readonly bytes: number }
  | { readonly kind: "missing" }
  | { readonly kind: "other-device" }
  | { readonly kind: "recent" }
  | { readonly kind: "git"; readonly reason: string };

/**
 * Single-pass link-safe inspection combining mount-point guard, mtime recency check, git-data
 * guard, and hardlink-deduplicated disk usage. Avoids walking the same subtree four times.
 */
export async function inspectTree(
  target: string,
  root: string,
  options: {
    readonly cutoffMs: number;
    readonly deviceOf?: DeviceOf;
    readonly rootDev?: number | null;
    readonly computeBytes?: boolean;
  },
): Promise<InspectTreeResult> {
  const customDevice = options.deviceOf !== undefined && options.deviceOf !== lstatDevice;
  const deviceOf = options.deviceOf ?? lstatDevice;
  const rootDev = options.rootDev !== undefined ? options.rootDev : await deviceOf(root);
  const st = await NodeFSP.lstat(target).catch(() => null);
  if (st === null) return { kind: "missing" };
  const targetDev = customDevice ? await deviceOf(target) : st.dev;
  if (rootDev === null || targetDev !== rootDev) return { kind: "other-device" };
  if (st.mtimeMs >= options.cutoffMs) return { kind: "recent" };
  if (gitDataName(NodePath.basename(target), st.isDirectory())) {
    return { kind: "git", reason: `git data ${target}` };
  }
  const computeBytes = options.computeBytes !== false;
  if (!st.isDirectory()) {
    return { kind: "ok", bytes: computeBytes ? st.blocks * 512 : 0 };
  }

  let totalBytes = computeBytes ? st.blocks * 512 : 0;
  const inodes = new Set<string>();
  const stack = [target];
  let seen = 0;

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let children: Array<NodeFS.Dirent>;
    try {
      children = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      return { kind: "git", reason: `unreadable folder ${dir}` };
    }
    if (bareRepoLayout(children)) return { kind: "git", reason: `bare git repository ${dir}` };
    for (const child of children) {
      if (gitDataName(child.name, child.isDirectory())) {
        return { kind: "git", reason: `git data ${NodePath.join(dir, child.name)}` };
      }
    }
    seen += children.length;
    if (seen > GIT_DATA_SCAN_LIMIT) {
      return { kind: "git", reason: `more than ${GIT_DATA_SCAN_LIMIT} entries to check` };
    }
    for (let offset = 0; offset < children.length; offset += LSTAT_BATCH_SIZE) {
      const slice = children.slice(offset, offset + LSTAT_BATCH_SIZE);
      const paths = slice.map((child) => NodePath.join(dir, child.name));
      const results = await Promise.all(
        paths.map(async (childPath) => {
          try {
            return { stat: await NodeFSP.lstat(childPath), code: null as string | null };
          } catch (cause) {
            return {
              stat: null,
              code: (cause as NodeJS.ErrnoException)?.code ?? "UNKNOWN",
            };
          }
        }),
      );
      for (let i = 0; i < slice.length; i += 1) {
        const child = slice[i]!;
        const childPath = paths[i]!;
        const res = results[i]!;
        if (res.stat === null) {
          if (res.code === "ENOENT") continue;
          return { kind: "git", reason: `unreadable entry ${childPath}` };
        }
        const childSt = res.stat;
        if (childSt.isDirectory()) {
          const childDev = customDevice ? await deviceOf(childPath) : childSt.dev;
          if (childDev !== null && childDev !== targetDev) return { kind: "other-device" };
        }
        if (childSt.mtimeMs >= options.cutoffMs) return { kind: "recent" };
        if (computeBytes) {
          if (childSt.nlink > 1 && !childSt.isDirectory()) {
            const key = `${childSt.dev}:${childSt.ino}`;
            if (!inodes.has(key)) {
              inodes.add(key);
              totalBytes += childSt.blocks * 512;
            }
          } else {
            totalBytes += childSt.blocks * 512;
          }
        }
        if (child.isDirectory() || childSt.isDirectory()) stack.push(childPath);
      }
    }
  }
  return { kind: "ok", bytes: totalBytes };
}

/** Git's data by name: a `.git` entry or a `*.git` directory, in any case. */
function gitDataName(name: string, isDirectory: boolean): boolean {
  const lower = name.toLowerCase();
  return lower === ".git" || (isDirectory && lower.endsWith(".git"));
}

/**
 * A bare repository or mirror: `HEAD` beside `objects` or `refs`. Entry types are ignored on
 * purpose, so links or unusual layouts still count; this errs towards keeping data.
 */
function bareRepoLayout(children: ReadonlyArray<NodeFS.Dirent>): boolean {
  const has = (name: string) => children.some((c) => c.name === name);
  return has("HEAD") && (has("objects") || has("refs"));
}

/**
 * Why removing target could destroy git history, or null when its tree holds no git data:
 * a `.git` entry, a `*.git` directory, or a bare repo layout, at target or anywhere below.
 * Stops at the first match. A folder it cannot read, or a tree past the scan limit, counts as
 * unsafe, since a forced removal unlocks and deletes what this check could not see.
 */
export async function gitDataIn(target: string): Promise<string | null> {
  const st = await NodeFSP.lstat(target).catch(() => null);
  if (st === null) return null;
  if (gitDataName(NodePath.basename(target), st.isDirectory())) return `git data ${target}`;
  if (!st.isDirectory()) return null;
  const stack = [target];
  let seen = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let children: Array<NodeFS.Dirent>;
    try {
      children = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code === "ENOENT") continue;
      return `unreadable folder ${dir}`;
    }
    if (bareRepoLayout(children)) return `bare git repository ${dir}`;
    for (const child of children) {
      const childPath = NodePath.join(dir, child.name);
      if (gitDataName(child.name, child.isDirectory())) return `git data ${childPath}`;
      if (child.isDirectory()) stack.push(childPath);
    }
    seen += children.length;
    if (seen > GIT_DATA_SCAN_LIMIT) return `more than ${GIT_DATA_SCAN_LIMIT} entries to check`;
  }
  return null;
}

/**
 * Why a sweep root must not be swept at all, or null: it is git data by name, a bare repo
 * (whose `HEAD`, `objects` and `refs` a per-child check sees one at a time), or a checkout
 * (a `.git` child). Its children's subtrees still need gitDataIn each. Unreadable is unsafe.
 */
export async function gitDataAtRoot(root: string): Promise<string | null> {
  if (gitDataName(NodePath.basename(root), true)) return `git data ${root}`;
  let children: Array<NodeFS.Dirent>;
  try {
    children = await NodeFSP.readdir(root, { withFileTypes: true });
  } catch {
    return `unreadable folder ${root}`;
  }
  if (bareRepoLayout(children)) return `bare git repository ${root}`;
  const dotGit = children.find((c) => c.name.toLowerCase() === ".git");
  return dotGit === undefined ? null : `git data ${NodePath.join(root, dotGit.name)}`;
}

/** Allocated bytes under target; a hard-linked file counts once. */
export async function diskBytes(target: string): Promise<number> {
  let total = 0;
  const inodes = new Set<string>();
  const add = async (p: string) => {
    try {
      const st = await NodeFSP.lstat(p);
      if (st.nlink > 1 && !st.isDirectory()) {
        const key = `${st.dev}:${st.ino}`;
        if (inodes.has(key)) return;
        inodes.add(key);
      }
      total += st.blocks * 512;
    } catch {
      // gone since listed
    }
  };
  await add(target);
  await walk(target, async (entry) => {
    await add(entry.path);
    return false;
  });
  return total;
}

/** The device a path is on, by lstat; null when it is gone. Tests may stand in a mount. */
export type DeviceOf = (target: string) => Promise<number | null>;

export const lstatDevice: DeviceOf = async (target) =>
  (await NodeFSP.lstat(target).catch(() => null))?.dev ?? null;

/** True when a folder below root is on another device: a mount point. */
export async function holdsMount(root: string, deviceOf: DeviceOf = lstatDevice): Promise<boolean> {
  const dev = await deviceOf(root);
  if (dev === null) return false;
  const customDevice = deviceOf !== lstatDevice;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let children: Array<NodeFS.Dirent>;
    try {
      children = await NodeFSP.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const subdirs = children
      .filter((child) => child.isDirectory())
      .map((child) => NodePath.join(dir, child.name));
    for (let offset = 0; offset < subdirs.length; offset += LSTAT_BATCH_SIZE) {
      const slice = subdirs.slice(offset, offset + LSTAT_BATCH_SIZE);
      const devs = await Promise.all(
        slice.map(async (childPath) => {
          if (customDevice) return deviceOf(childPath);
          const st = await NodeFSP.lstat(childPath).catch(() => null);
          return st?.isDirectory() === true ? st.dev : null;
        }),
      );
      for (let i = 0; i < slice.length; i += 1) {
        const childDev = devs[i]!;
        if (childDev !== null && childDev !== dev) return true;
        stack.push(slice[i]!);
      }
    }
  }
  return false;
}

async function exists(target: string): Promise<boolean> {
  try {
    await NodeFSP.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/** Removes a file, link or tree, unlocking read-only folders (Go's module cache); true when gone. */
export async function forceRemove(target: string): Promise<boolean> {
  try {
    await NodeFSP.rm(target, { recursive: true, force: true });
  } catch {
    const st = await NodeFSP.lstat(target).catch(() => null);
    if (st?.isDirectory() === true) {
      await NodeFSP.chmod(target, 0o700).catch(() => undefined);
      await walk(target, async (entry) => {
        const child = await NodeFSP.lstat(entry.path).catch(() => null);
        if (child?.isDirectory() === true) {
          await NodeFSP.chmod(entry.path, 0o700).catch(() => undefined);
        }
        return false;
      });
      await NodeFSP.rm(target, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return !(await exists(target));
}

// oxlint-disable effecttsgo/node-builtin-import -- Resolves repository ship declarations (`.ship-queue.conf`, falling back to legacy `.tree-guard.conf`).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  LEGACY_SHIP_DECLARATION_FILE,
  SHIP_DECLARATION_FILE,
  SHIP_DECLARATION_FILES,
} from "@t3tools/guard-protocol/protected-rules";

import { git, gitOut } from "./gitQueries.ts";
import type { ProcessRunner } from "./types.ts";

export { LEGACY_SHIP_DECLARATION_FILE, SHIP_DECLARATION_FILE, SHIP_DECLARATION_FILES };

export interface ShipConfRead {
  readonly file: string;
  readonly text: string;
}

export interface ShipConfPathMatch {
  readonly file: string;
  readonly path: string;
  readonly exists: boolean;
}

const REGULAR_GIT_MODES = new Set(["100644", "100755"]);
const LS_TREE_LINE_RE = /^([0-7]{6})\s+(\S+)\s+([0-9a-f]{40,64})\t(.+)$/;

type GitTreeEntryCheck =
  | { readonly kind: "absent" }
  | { readonly kind: "regular" }
  | { readonly kind: "non-regular"; readonly mode: string }
  | { readonly kind: "error" };

async function inspectGitDeclarationEntry(
  run: ProcessRunner,
  cwd: string,
  commit: string,
  file: string,
): Promise<GitTreeEntryCheck> {
  const listed = await git(run, cwd, ["ls-tree", commit, "--", file]);
  if (listed.exitCode !== 0) return { kind: "error" };
  const line = listed.stdout
    .split(/\r?\n/)
    .map((entry) => entry.trimEnd())
    .find((entry) => entry.length > 0);
  if (!line) return { kind: "absent" };
  const match = LS_TREE_LINE_RE.exec(line);
  if (!match?.[1] || !match[2]) return { kind: "error" };
  if (match[2] === "blob" && REGULAR_GIT_MODES.has(match[1])) {
    return { kind: "regular" };
  }
  return { kind: "non-regular", mode: `${match[1]} ${match[2]}` };
}

/** Reads regular-file `.ship-queue.conf` at COMMIT, falling back to `.tree-guard.conf`; null when absent or non-regular. */
export async function readShipConfAtCommit(
  run: ProcessRunner,
  cwd: string,
  commit: string,
): Promise<ShipConfRead | null> {
  for (const file of SHIP_DECLARATION_FILES) {
    const entry = await inspectGitDeclarationEntry(run, cwd, commit, file);
    if (entry.kind === "absent") continue;
    if (entry.kind !== "regular") return null;
    const text = await gitOut(run, cwd, ["show", `${commit}:${file}`]);
    if (text !== null) return { file, text };
    return null;
  }
  return null;
}

/**
 * Fail-closed git read: returns null only when `git ls-tree` confirms neither declaration file
 * exists in COMMIT's tree; throws if an entry is a tree/symlink/non-regular file, its blob is
 * unreadable/corrupt, or git cannot read the commit.
 */
export async function readShipConfAtCommitStrict(
  run: ProcessRunner,
  cwd: string,
  commit: string,
): Promise<ShipConfRead | null> {
  for (const file of SHIP_DECLARATION_FILES) {
    const spec = `${commit}:${file}`;
    const entry = await inspectGitDeclarationEntry(run, cwd, commit, file);
    if (entry.kind === "absent") continue;
    if (entry.kind === "non-regular") {
      throw new Error(`${spec} is not a regular file (${entry.mode}) in ${cwd}`);
    }
    if (entry.kind === "error") {
      throw new Error(`cannot read ${spec} in ${cwd}`);
    }
    const existsRes = await git(run, cwd, ["cat-file", "-e", spec]);
    if (existsRes.exitCode !== 0) {
      throw new Error(`cannot read ${spec} in ${cwd}`);
    }
    const text = await gitOut(run, cwd, ["show", spec]);
    if (text === null) throw new Error(`cannot read ${spec} in ${cwd}`);
    return { file, text };
  }
  return null;
}

/**
 * Resolves `.ship-queue.conf` in DIR first, else `.tree-guard.conf`; defaults to `.ship-queue.conf`
 * when neither entry exists. Uses `lstatSync` so dangling/looping symlinks are selected and handled
 * fail-closed by callers rather than silently falling back.
 */
export function resolveShipConfInDir(dir: string): ShipConfPathMatch {
  for (const file of SHIP_DECLARATION_FILES) {
    const candidate = NodePath.join(dir, file);
    try {
      NodeFS.lstatSync(candidate);
      return { file, path: candidate, exists: true };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      return { file, path: candidate, exists: true };
    }
  }
  return {
    file: SHIP_DECLARATION_FILE,
    path: NodePath.join(dir, SHIP_DECLARATION_FILE),
    exists: false,
  };
}

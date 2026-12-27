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

/** Reads `.ship-queue.conf` at COMMIT, falling back to `.tree-guard.conf`; null when absent. */
export async function readShipConfAtCommit(
  run: ProcessRunner,
  cwd: string,
  commit: string,
): Promise<ShipConfRead | null> {
  for (const file of SHIP_DECLARATION_FILES) {
    const text = await gitOut(run, cwd, ["show", `${commit}:${file}`]);
    if (text !== null) return { file, text };
  }
  return null;
}

/**
 * Fail-closed git read: returns null only when neither declaration file exists at COMMIT;
 * throws if git reports the file exists but `git show` fails.
 */
export async function readShipConfAtCommitStrict(
  run: ProcessRunner,
  cwd: string,
  commit: string,
): Promise<ShipConfRead | null> {
  for (const file of SHIP_DECLARATION_FILES) {
    const spec = `${commit}:${file}`;
    if ((await git(run, cwd, ["cat-file", "-e", spec])).exitCode !== 0) continue;
    const text = await gitOut(run, cwd, ["show", spec]);
    if (text === null) throw new Error(`cannot read ${spec} in ${cwd}`);
    return { file, text };
  }
  return null;
}

/** Resolves `.ship-queue.conf` in DIR first, else `.tree-guard.conf`; defaults to `.ship-queue.conf` when neither exists. */
export function resolveShipConfInDir(dir: string): ShipConfPathMatch {
  for (const file of SHIP_DECLARATION_FILES) {
    const candidate = NodePath.join(dir, file);
    if (NodeFS.existsSync(candidate)) {
      return { file, path: candidate, exists: true };
    }
  }
  return {
    file: SHIP_DECLARATION_FILE,
    path: NodePath.join(dir, SHIP_DECLARATION_FILE),
    exists: false,
  };
}

// oxlint-disable effecttsgo/node-builtin-import -- Discovers repositories configured with playbook.json on this host.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { loadHostConfig } from "@t3tools/host-guards/host-config";

const PLAYBOOK_DISCOVERY_TTL_MS = 15_000;
const MAX_REGISTRATION_BYTES = 64 * 1024;

export interface PlaybookDiscoveryRoots {
  readonly sourceRoot?: string | undefined;
  readonly queueRoot?: string | undefined;
}

let cachedDefault: { readonly atMs: number; readonly repos: ReadonlyArray<string> } | null = null;

function hasRegularPlaybookFile(dirPath: string): boolean {
  try {
    const st = NodeFS.lstatSync(NodePath.join(dirPath, "playbook.json"));
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function addRepoName(target: Map<string, string>, raw: string): void {
  const name = raw.trim();
  if (!name || name === "." || name === ".." || name.startsWith(".")) return;
  const lower = name.toLowerCase();
  if (!target.has(lower)) target.set(lower, name);
}

function scanSourceRoot(sourceRoot: string, found: Map<string, string>): void {
  if (!sourceRoot || !NodePath.isAbsolute(sourceRoot)) return;
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(sourceRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
    const repoDir = NodePath.join(sourceRoot, entry.name);
    if (hasRegularPlaybookFile(repoDir)) {
      addRepoName(found, entry.name);
    }
  }
}

function scanRegisteredQueueRepos(queueRoot: string, found: Map<string, string>): void {
  if (!queueRoot || !NodePath.isAbsolute(queueRoot)) return;
  const reposDir = NodePath.join(queueRoot, "repos");
  let entries: NodeFS.Dirent[];
  try {
    entries = NodeFS.readdirSync(reposDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const regPath = NodePath.join(reposDir, entry.name, "registration.json");
    try {
      const st = NodeFS.lstatSync(regPath);
      if (
        !st.isFile() ||
        st.isSymbolicLink() ||
        st.size === 0 ||
        st.size > MAX_REGISTRATION_BYTES
      ) {
        continue;
      }
      const parsed = JSON.parse(NodeFS.readFileSync(regPath, "utf8")) as unknown;
      const primary =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as { readonly primary?: unknown }).primary
          : null;
      if (typeof primary !== "string" || !NodePath.isAbsolute(primary)) continue;
      if (hasRegularPlaybookFile(primary)) {
        addRepoName(found, NodePath.basename(primary));
      }
    } catch {
      continue;
    }
  }
}

/**
 * Discovers every repository on this host that declares a root `playbook.json`, checking both
 * direct children of `sourceRoot` and nested checkouts registered under `queueRoot/repos/`.
 */
export function discoverPlaybookRepos(roots?: PlaybookDiscoveryRoots): ReadonlyArray<string> {
  const cfg =
    roots?.sourceRoot !== undefined && roots?.queueRoot !== undefined ? null : loadHostConfig();
  const sourceRoot = roots?.sourceRoot ?? cfg?.sourceRoot ?? "";
  const queueRoot = roots?.queueRoot ?? cfg?.queueRoot ?? "";
  const found = new Map<string, string>();
  scanSourceRoot(sourceRoot, found);
  scanRegisteredQueueRepos(queueRoot, found);
  return Array.from(found.values()).toSorted((a, b) => a.localeCompare(b));
}

export function readCachedPlaybookRepos(
  nowMs: number,
  roots?: PlaybookDiscoveryRoots,
  force = false,
): ReadonlyArray<string> {
  if (roots) return discoverPlaybookRepos(roots);
  if (!force && cachedDefault && nowMs - cachedDefault.atMs < PLAYBOOK_DISCOVERY_TTL_MS) {
    return cachedDefault.repos;
  }
  const repos = discoverPlaybookRepos();
  cachedDefault = { atMs: nowMs, repos };
  return repos;
}

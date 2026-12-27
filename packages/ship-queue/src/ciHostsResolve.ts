// oxlint-disable effecttsgo/node-builtin-import -- Host-local ci-hosts.json path resolution and lenient host-entry extraction.
import * as NodeFS from "node:fs";
import { canonicalConfigHomeDir, marscodeConfigPath } from "@t3tools/guard-protocol/config-home";

import { DEFAULT_REMOTE_DATA_ROOT } from "./dataRootPolicy.ts";
import type { CiHostEntry, ResolveCiHostsPathOptions } from "./ciHosts.ts";

const SAFE_SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/;

const isValidIpcFactor = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0.1 && v <= 10;

export function isValidSshAlias(alias: string): boolean {
  return SAFE_SSH_ALIAS_RE.test(alias);
}

function isReadableFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves `ci-hosts.json`: `overridePath` (a caller's own, never the environment's), then
 * MarsCode's host-local file (`~/.local/lib/marscode/ci-hosts.json`, migrated once from the
 * retired queue's folder by the shared config-home loader).
 */
export function resolveCiHostsPath(options: ResolveCiHostsPathOptions = {}): string | null {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? canonicalConfigHomeDir(env);

  if (options.overridePath?.trim()) {
    const p = options.overridePath.trim();
    return isReadableFile(p) ? p : null;
  }
  const hostLocal = marscodeConfigPath("ci-hosts.json", { homeDir });
  return isReadableFile(hostLocal) ? hostLocal : null;
}

/**
 * Lenient host-list reader shared by MarsCode fleet discovery, host-config sync, and job-host
 * inference. Tolerates minimal manifests (e.g., unit-test fixtures that only declare `hosts`).
 */
export function readCiHostEntries(
  options: ResolveCiHostsPathOptions = {},
): ReadonlyArray<CiHostEntry> {
  const filePath = options.overridePath?.trim() || resolveCiHostsPath(options);
  if (!filePath) return [];
  try {
    const raw = JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as unknown;
    return extractCiHostEntries(raw);
  } catch {
    return [];
  }
}

export function extractCiHostEntries(raw: unknown): ReadonlyArray<CiHostEntry> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const hostsRaw = (raw as { readonly hosts?: unknown }).hosts;
  if (!Array.isArray(hostsRaw)) return [];
  const out: CiHostEntry[] = [];
  for (const item of hostsRaw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name) continue;
    const ssh = typeof rec.ssh === "string" && rec.ssh.trim() ? rec.ssh.trim() : null;
    if (ssh !== null && !isValidSshAlias(ssh)) continue;
    const role = typeof rec.role === "string" && rec.role.trim() ? rec.role.trim() : "ci";
    const defaultDataRoot = ssh === null ? "/data/Dev" : DEFAULT_REMOTE_DATA_ROOT;
    const data_root =
      typeof rec.data_root === "string" && rec.data_root.trim()
        ? rec.data_root.trim()
        : defaultDataRoot;
    out.push({
      name,
      ssh,
      role,
      data_root,
      ...(typeof rec.priority === "number" && Number.isInteger(rec.priority) && rec.priority >= 1
        ? { priority: rec.priority }
        : {}),
      ...(isValidIpcFactor(rec.ipc_factor) ? { ipc_factor: rec.ipc_factor } : {}),
      ...(typeof rec.wsl === "string" && rec.wsl.trim() ? { wsl: rec.wsl.trim() } : {}),
      ...(rec.sudo === true ? { sudo: true } : {}),
      ...(typeof rec.on === "string" && rec.on.trim() ? { on: rec.on.trim() } : {}),
      ...(typeof rec.note === "string" ? { note: rec.note } : {}),
    });
  }
  return out;
}

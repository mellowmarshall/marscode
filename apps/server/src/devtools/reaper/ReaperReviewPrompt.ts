// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeCrypto from "node:crypto";

import type { StorageManifest } from "../StorageManifest.ts";

export const REAPER_LIST_TOOL = "t3_reaper_rules_list";
export const REAPER_UPSERT_TOOL = "t3_reaper_rules_upsert";
export const REAPER_DELETE_TOOL = "t3_reaper_rules_delete";
export const REAPER_PROPOSE_TOOL = "t3_reaper_propose_rules";

export interface StorageReviewMountInput {
  readonly mount: string;
  readonly usedPct: number;
  readonly availBytes?: number;
}

const HOST_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MOUNT_PATH_RE = /^\/[A-Za-z0-9._/@-]{0,128}$/;
const MAX_REVIEW_MOUNTS = 16;

export function normalizeReviewHostToken(raw: string | null | undefined): string {
  return (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.local$/, "")
    .replace(/(?:[\s_-]+wsl)+$/, "")
    .replace(/[^a-z0-9]+/g, "");
}

export function isLocalStorageReviewHost(input: {
  readonly targetHost: string;
  readonly manifestHost: string;
  readonly osHostname?: string;
  readonly hostScanHost?: string | null;
  readonly explicitIsLocalHost?: boolean;
}): boolean {
  if (input.explicitIsLocalHost !== undefined) {
    return input.explicitIsLocalHost;
  }
  const target = input.targetHost.trim().toLowerCase();
  if (!target || target === "local" || target === "localhost" || target === "127.0.0.1") {
    return true;
  }
  const targetShort = target.split(".")[0] ?? target;
  const localAliases = new Set<string>();
  const addAlias = (value: string | null | undefined) => {
    const cleaned = value?.trim().toLowerCase();
    if (!cleaned) return;
    localAliases.add(cleaned);
    const short = cleaned.split(".")[0];
    if (short) localAliases.add(short);
  };
  addAlias(input.manifestHost);
  addAlias(input.osHostname);
  addAlias(input.hostScanHost);
  return localAliases.has(target) || localAliases.has(targetShort);
}

export function validateStorageReviewInput(input: {
  readonly host: unknown;
  readonly defaultHost: string;
  readonly mounts?: unknown;
  readonly isLocalHost?: unknown;
}):
  | {
      readonly ok: true;
      readonly host: string;
      readonly mounts?: ReadonlyArray<StorageReviewMountInput>;
      readonly isLocalHost?: boolean;
    }
  | { readonly ok: false; readonly error: string } {
  const hostRaw =
    input.host === undefined || input.host === null || input.host === ""
      ? input.defaultHost
      : typeof input.host === "string"
        ? input.host.trim()
        : null;
  if (!hostRaw || !HOST_NAME_RE.test(hostRaw)) {
    return { ok: false, error: "Invalid host name (allowed: 1-64 chars of A-Za-z0-9._-)" };
  }
  if (input.isLocalHost !== undefined && typeof input.isLocalHost !== "boolean") {
    return { ok: false, error: "isLocalHost must be a boolean" };
  }
  const explicitLocal =
    typeof input.isLocalHost === "boolean" ? { isLocalHost: input.isLocalHost } : {};

  if (input.mounts === undefined) {
    return { ok: true, host: hostRaw, ...explicitLocal };
  }
  if (!Array.isArray(input.mounts)) {
    return { ok: false, error: "mounts must be an array" };
  }
  const mounts: StorageReviewMountInput[] = [];
  for (const item of input.mounts) {
    if (mounts.length >= MAX_REVIEW_MOUNTS) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const mount = typeof row.mount === "string" ? row.mount.trim() : "";
    const usedPct = typeof row.usedPct === "number" ? row.usedPct : Number(row.used_pct ?? NaN);
    if (!MOUNT_PATH_RE.test(mount)) continue;
    if (!Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) continue;
    const availBytes =
      typeof row.availBytes === "number" && Number.isFinite(row.availBytes) && row.availBytes >= 0
        ? row.availBytes
        : undefined;
    mounts.push({
      mount,
      usedPct,
      ...(availBytes !== undefined ? { availBytes } : {}),
    });
  }
  return mounts.length > 0
    ? { ok: true, host: hostRaw, mounts, ...explicitLocal }
    : { ok: true, host: hostRaw, ...explicitLocal };
}

export function nextStorageReviewRequestId(): string {
  return `storage-review:${NodeCrypto.randomUUID()}`;
}

export function buildStorageCleanupReviewPrompt(input: {
  readonly host: string;
  readonly isLocalHost: boolean;
  readonly targetEnvironmentId?: string;
  readonly linkedEnvironmentsAvailable?: boolean;
  readonly mounts?: ReadonlyArray<StorageReviewMountInput>;
  readonly manifest?: StorageManifest | null;
}): string {
  const mountSummary =
    input.mounts && input.mounts.length > 0
      ? input.mounts.map((m) => `- \`${m.mount}\`: ${m.usedPct.toFixed(1)}% used`).join("\n")
      : "- Run `df -h` and inspect `/` and `/data` (or `/Users` on macOS).";
  const protectedList = (input.manifest?.entries ?? [])
    .filter((e) => e.trust === "history")
    .map((e) => `- \`${e.path}\` (${e.provider})`)
    .slice(0, 12)
    .join("\n");

  const output = input.isLocalHost
    ? [
        `5. First call \`${REAPER_LIST_TOOL}\` to inspect existing Reaper rules (current \`maxAgeDays\`, \`keepLatest\`, \`enabled\`) and pending proposals. Then finish by calling the \`${REAPER_PROPOSE_TOOL}\` tool (or \`${REAPER_UPSERT_TOOL}\` / \`${REAPER_DELETE_TOOL}\` in \`full-access\` mode) with one rule per recurring \`garbage\` or \`safe\` directory. For each rule give \`path\`, \`maxAgeDays\`, \`keepLatest\`, and, in plain words for the user, \`deletes\` (what it deletes) and \`safeBecause\` (why that is safe: who owns it, how it comes back). In \`full-access\` mode validated rules apply directly with an audit log entry; otherwise rules wait in the Reaper tab for user approval.`,
        "6. If a tool refuses a rule, read the reason and either fix the path (target a subdirectory) or drop the rule. Then summarize which rules were applied or wait in the Reaper tab.",
      ]
    : input.targetEnvironmentId
      ? [
          `5. This review targets linked remote host **${input.host}** (\`environmentId: "${input.targetEnvironmentId}"\`). Pass \`environmentId: "${input.targetEnvironmentId}"\` to \`${REAPER_LIST_TOOL}\` and \`${REAPER_PROPOSE_TOOL}\` (or \`${REAPER_UPSERT_TOOL}\` / \`${REAPER_DELETE_TOOL}\` in \`full-access\` mode) so rules target that host rather than the local machine.`,
          "6. If a tool refuses a rule, read the reason and either fix the path or drop the rule. Summarize which rules were applied or wait in the remote Reaper tab.",
        ]
      : input.linkedEnvironmentsAvailable
        ? [
            `5. This review targets remote machine **${input.host}**, and calling \`${REAPER_PROPOSE_TOOL}\` without \`environmentId\` adds rules only to this local machine. Check \`t3_environment_links\` first: if **${input.host}** is linked, pass its \`environmentId\` to \`${REAPER_LIST_TOOL}\` and \`${REAPER_PROPOSE_TOOL}\` (or \`${REAPER_UPSERT_TOOL}\`). Otherwise do not call it without \`environmentId\`; list your proposed rules (path, max age, keep latest, what it deletes, why it is safe) in the report instead.`,
          ]
        : [
            `5. This review targets a remote machine, and \`${REAPER_PROPOSE_TOOL}\` adds rules only to this machine without a linked \`environmentId\`. Do not call it. List your proposed rules (path, max age, keep latest, what it deletes, why it is safe) in the report instead.`,
          ];

  return [
    `Review disk usage on host **${input.host}** and find directories the Reaper can clean safely. You only inspect and manage Reaper rules. Never delete, move, or truncate anything yourself, even if it looks like garbage.`,
    "",
    "Current mount pressure:",
    mountSummary,
    "",
    "Instructions:",
    `1. Find the largest consumers with read-only commands (\`du -xh --max-depth=2\`, \`ls -la\`, \`stat\`).${input.isLocalHost ? "" : " Use SSH for a remote host."}`,
    "2. For each candidate, check these four things before you call it safe:",
    "   - **Ownership**: which tool or project writes it (a cache dir name, a lockfile, a `target/` next to `Cargo.toml`). Unknown owner means `check`.",
    "   - **Age**: when entries were last written (`find <dir> -maxdepth 1 -mtime +N`). Recent writes mean something still uses it.",
    "   - **Regenerability**: build caches, package caches, temp files, and leftovers of merged worktrees come back by themselves. Data, models you trained, and anything without a source do not.",
    "   - **Protection**: never propose a repo or worktree root (a directory with `.git`), version-control history, T3 Code or agent history, installed CLI/CI tool runtimes (`~/.local/share/ship-queue-ci` and anything linked from it, e.g. Renovate/Node/Go/UV/Chrome runtimes), a live database, credentials, backups, or the user's own documents and data.",
    "   - **Inside a checkout or under `/data`**: target build output (`target`, `cargo-target`, `*-target`, `target-*`, scoped subpaths like `cargo-target/debug`, `node_modules`, `dist`, `build`, `.next`, `.turbo`, `.cache`, `.lake`, `out`, `coverage`, `__pycache__`, `.venv`), tmp/cache directories (`cache/*`, `caches/*`, `*-cache`, `*_cache`, `/data/cache`), or tool cache dirs under `$HOME/.local/share/<tool>/.../*cache*`.",
    "3. Classify every notable consumer into exactly one bucket:",
    "   - **`garbage`**: dead caches, stale temp or build output, leftovers of merged worktrees.",
    "   - **`safe`**: reproducible artifacts that rebuild with small cost.",
    "   - **`check`**: large data, checkpoints, or active project output that needs the owner first.",
    "   - **`preserve`**: active repos, history, databases, credentials, backups, user data (NEVER delete).",
    "4. Present a short Markdown table: Path, Size, Bucket, Reason.",
    ...output,
    ...(protectedList
      ? ["", "Hard-protected T3 history roots (always `preserve`):", protectedList]
      : []),
  ].join("\n");
}

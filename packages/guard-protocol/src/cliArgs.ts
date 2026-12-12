// @effect-diagnostics nodeBuiltinImport:off - Shared CLI flag parsing and scoped task-grant subcommand for marscode-guard.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { requestGuardGrant } from "./client.ts";
import { normalizeRepoSlug } from "./digests.ts";
import {
  DEPLOY_SCRATCH_TASK_CAPABILITIES,
  DEPLOY_TASK_CAPABILITIES,
  parseTaskSpec,
  TASK_GUARD,
} from "./taskGrant.ts";

export interface ParsedGuardFlags {
  readonly positional: ReadonlyArray<string>;
  readonly values: ReadonlyMap<string, string>;
  readonly booleans: ReadonlySet<string>;
}

const VALUE_FLAGS = new Set([
  "--worktree",
  "--branch",
  "--base",
  "--pr",
  "--reason",
  "--refusal",
  "--cwd",
  "--thread-id",
  "--session",
  "--timeout",
  "--pubkey",
  "--payload",
  "--sig",
  "--plan",
  "--file",
  "--repo",
  "--env",
  "--sha",
  "--capabilities",
  "--targets",
  "--ttl",
  "--preset",
]);

function inferGitOriginRepoFromCwd(rawCwd: string): {
  readonly inGitRepo: boolean;
  readonly repo: string;
} {
  if (!rawCwd) return { inGitRepo: false, repo: "" };
  let cur = NodePath.resolve(rawCwd);
  let homeDir = "";
  try {
    cur = NodeFS.realpathSync(cur);
  } catch {}
  try {
    homeDir = NodeFS.realpathSync(NodeOS.homedir());
  } catch {
    homeDir = NodeOS.homedir();
  }
  for (let depth = 0; depth < 32; depth += 1) {
    if (!cur || cur === NodePath.parse(cur).root || (homeDir && cur === homeDir)) {
      return { inGitRepo: false, repo: "" };
    }
    const dotGit = NodePath.join(cur, ".git");
    if (NodeFS.existsSync(dotGit)) {
      try {
        const st = NodeFS.statSync(dotGit);
        let gitDir = dotGit;
        if (st.isFile()) {
          const match = /^gitdir:\s*(.+)$/im.exec(NodeFS.readFileSync(dotGit, "utf8"));
          if (match?.[1]) gitDir = NodePath.resolve(cur, match[1].trim());
        }
        let commonDir = gitDir;
        const commonFile = NodePath.join(gitDir, "commondir");
        if (NodeFS.existsSync(commonFile)) {
          const rel = NodeFS.readFileSync(commonFile, "utf8").trim();
          if (rel) commonDir = NodePath.resolve(gitDir, rel);
        }
        const configPath = NodePath.join(commonDir, "config");
        if (NodeFS.existsSync(configPath)) {
          const cfg = NodeFS.readFileSync(configPath, "utf8");
          const originBlock = /\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/.exec(cfg);
          const urlMatch = originBlock ? /^\s*url\s*=\s*(.+)$/m.exec(originBlock[1] ?? "") : null;
          const slug = urlMatch?.[1] ? normalizeRepoSlug(urlMatch[1].trim()) : "";
          if (slug) return { inGitRepo: true, repo: slug };
        }
      } catch {}
      return { inGitRepo: true, repo: normalizeRepoSlug(NodePath.basename(cur)) };
    }
    const parent = NodePath.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { inGitRepo: false, repo: "" };
}

function taskGrantUsage(): string {
  return (
    "usage: marscode-guard task-grant --reason <why> [--preset deploy] [--repo OWNER/REPO]\n" +
    "       [--capabilities cap1,cap2] [--targets t1,t2] [--env ENV] [--ttl SECONDS]\n" +
    "       [--cwd DIR] [--timeout SECONDS] [--json]\n"
  );
}

export function splitDashDash(args: ReadonlyArray<string>): {
  readonly flags: ReadonlyArray<string>;
  readonly command: ReadonlyArray<string>;
} {
  const idx = args.indexOf("--");
  if (idx === -1) return { flags: args, command: [] };
  return { flags: args.slice(0, idx), command: args.slice(idx + 1) };
}

export function parseFlagMap(flags: ReadonlyArray<string>): ParsedGuardFlags {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < flags.length; i += 1) {
    const arg = flags[i] ?? "";
    if (VALUE_FLAGS.has(arg) && i + 1 < flags.length) {
      values.set(arg, flags[i + 1] ?? "");
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      booleans.add(arg);
      continue;
    }
    positional.push(arg);
  }
  return { positional, values, booleans };
}

export function parseTimeoutMs(values: ReadonlyMap<string, string>): number | null | undefined {
  if (!values.has("--timeout")) return undefined;
  const raw = values.get("--timeout")?.trim() ?? "";
  const sec = Number(raw);
  if (!raw || !Number.isFinite(sec) || sec <= 0) return null;
  return sec * 1_000;
}

export async function runTaskGrantSubcommand(
  rest: ReadonlyArray<string>,
  allowTestOverride: boolean,
): Promise<number> {
  if (rest.includes("--help") || rest.includes("-h")) {
    process.stdout.write(taskGrantUsage());
    return 0;
  }
  const parsed = parseFlagMap(rest);
  const timeoutMs = parseTimeoutMs(parsed.values);
  if (timeoutMs === null) {
    process.stderr.write("marscode-guard: --timeout must be a positive number of seconds\n");
    return 64;
  }
  const cwd = parsed.values.get("--cwd") || process.cwd();
  const reason =
    parsed.values.get("--reason")?.trim() || process.env.HOST_GUARD_OVERRIDE?.trim() || "";
  if (reason.split(/\s+/).filter(Boolean).length < 3) {
    process.stderr.write(
      "marscode-guard task-grant: --reason must explain why in at least 3 words\n",
    );
    return 64;
  }
  const inferred = inferGitOriginRepoFromCwd(cwd);
  const presetRaw = parsed.values.get("--preset")?.trim().toLowerCase() ?? "";
  let presetCaps: ReadonlyArray<string> = [];
  if (presetRaw) {
    if (presetRaw !== "deploy") {
      process.stderr.write(
        `marscode-guard task-grant: unknown --preset ${JSON.stringify(presetRaw)} (supported: deploy)\n`,
      );
      return 64;
    }
    presetCaps = inferred.inGitRepo ? DEPLOY_TASK_CAPABILITIES : DEPLOY_SCRATCH_TASK_CAPABILITIES;
  }
  const explicitCaps = (parsed.values.get("--capabilities") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const capabilities = [...presetCaps, ...explicitCaps];
  const targets = (parsed.values.get("--targets") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const rawTtlSec = parsed.values.get("--ttl")?.trim();
  const ttlMs = rawTtlSec ? Number(rawTtlSec) * 1_000 : undefined;
  const repo = parsed.values.get("--repo")?.trim() || inferred.repo;
  const spec = parseTaskSpec({
    repo,
    capabilities,
    targets,
    env: parsed.values.get("--env"),
    ttlMs,
  });
  if (!spec.ok) {
    process.stderr.write(`marscode-guard task-grant: ${spec.error}\n`);
    return 64;
  }
  const requested = await requestGuardGrant({
    guard: TASK_GUARD,
    command: ["marscode-guard", "task-grant", spec.task.repo, ...spec.task.capabilities],
    cwd,
    repo: spec.task.repo,
    task: spec.task,
    refusal: `Scoped task approval requested: ${spec.task.summary}`,
    proposedReason: reason,
    timeoutMs,
    threadId: parsed.values.get("--thread-id"),
    session: parsed.values.get("--session"),
    allowTestOverride,
  });
  if (parsed.booleans.has("--json")) process.stdout.write(`${JSON.stringify(requested)}\n`);
  if (requested.ok) {
    if (requested.alreadyApproved) {
      process.stderr.write(
        `marscode-guard: reused active task grant (${spec.task.summary}; grant ${requested.grantId ?? "active"}).\n`,
      );
    } else {
      process.stderr.write(
        `marscode-guard: task grant approved (${spec.task.summary}); valid for ${Math.round(spec.task.ttlMs / 60_000)}m.\n`,
      );
    }
    return 0;
  }
  process.stderr.write(
    `marscode-guard (task): ${requested.error || "owner approval was not granted"}\n`,
  );
  return 1;
}

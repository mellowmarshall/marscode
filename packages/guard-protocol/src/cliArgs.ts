// @effect-diagnostics nodeBuiltinImport:off - Shared CLI flag parsing and scoped task-grant subcommand for marscode-guard.
import { requestGuardGrant } from "./client.ts";
import { parseTaskSpec, TASK_GUARD } from "./taskGrant.ts";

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
]);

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
  const capabilities = (parsed.values.get("--capabilities") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const targets = (parsed.values.get("--targets") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const rawTtlSec = parsed.values.get("--ttl")?.trim();
  const ttlMs = rawTtlSec ? Number(rawTtlSec) * 1_000 : undefined;
  const spec = parseTaskSpec({
    repo: parsed.values.get("--repo") ?? "",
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
    process.stderr.write(
      `marscode-guard: task grant approved (${spec.task.summary}); valid for ${Math.round(spec.task.ttlMs / 60_000)}m.\n`,
    );
    return 0;
  }
  process.stderr.write(
    `marscode-guard (task): ${requested.error || "owner approval was not granted"}\n`,
  );
  return 1;
}

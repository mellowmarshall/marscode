// oxlint-disable effecttsgo/node-builtin-import -- Runs ship-queue's idle worktree sweep in-process and persists the latest summary for ReaperService.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { defaultDeps, resolveQueueRoot } from "@t3tools/ship-queue/cli";
import type { ProcessRunner } from "@t3tools/ship-queue/types";
import { runSweepSubcommand } from "@t3tools/ship-queue/worktreeSweep";

import type {
  ReaperWorktreeSweepEntry,
  ReaperWorktreeSweepResult,
  ReaperWorktreeSweepSummary,
} from "./ReaperTypes.ts";

const MAX_STORED_ITEMS = 200;
const MAX_ERROR_BYTES = 8 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 90_000;

export function summarizeWorktreeSweep(
  items: ReadonlyArray<ReaperWorktreeSweepEntry>,
  dryRun: boolean,
  ranAt: string,
  error: string | null,
): ReaperWorktreeSweepResult {
  let swept = 0;
  let archived = 0;
  let kept = 0;
  for (const item of items) {
    if (item.action === "swept" || item.action === "would_sweep") swept += 1;
    else if (item.action === "archived" || item.action === "would_archive") archived += 1;
    else kept += 1;
  }
  return {
    dry_run: dryRun,
    ok: error === null,
    error,
    swept,
    archived,
    kept,
    truncated: items.length > MAX_STORED_ITEMS,
    items: items.slice(0, MAX_STORED_ITEMS),
    ran_at: ranAt,
  };
}

export function emptyWorktreeSweepSummary(): ReaperWorktreeSweepSummary {
  return { last_run: null, age_s: null, ok: null, error: null, swept: 0, archived: 0, kept: 0 };
}

export async function readLastWorktreeSweep(
  stampPath: string,
  nowMs: number,
): Promise<ReaperWorktreeSweepSummary> {
  const st = await NodeFSP.lstat(stampPath).catch(() => null);
  if (st === null || !st.isFile()) return emptyWorktreeSweepSummary();
  const raw = await NodeFSP.readFile(stampPath, "utf8").catch(() => "");
  try {
    const parsed = JSON.parse(raw) as Partial<ReaperWorktreeSweepResult>;
    const ranAt = typeof parsed.ran_at === "string" && parsed.ran_at ? parsed.ran_at : null;
    const parsedMs = ranAt ? Date.parse(ranAt) : Number.NaN;
    const refMs = Number.isFinite(parsedMs) ? parsedMs : st.mtimeMs;
    return {
      last_run: ranAt,
      age_s: Math.max(0, Math.round((nowMs - refMs) / 100) / 10),
      ok: typeof parsed.ok === "boolean" ? parsed.ok : null,
      error: typeof parsed.error === "string" ? parsed.error : null,
      swept: typeof parsed.swept === "number" ? parsed.swept : 0,
      archived: typeof parsed.archived === "number" ? parsed.archived : 0,
      kept: typeof parsed.kept === "number" ? parsed.kept : 0,
    };
  } catch {
    return emptyWorktreeSweepSummary();
  }
}

async function writeLastWorktreeSweep(
  stampPath: string,
  result: ReaperWorktreeSweepResult,
): Promise<void> {
  const dir = NodePath.dirname(stampPath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tmpPath = `${stampPath}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await NodeFSP.writeFile(tmpPath, `${JSON.stringify(result)}\n`, "utf8");
    await NodeFSP.rename(tmpPath, stampPath);
  } catch (err) {
    await NodeFSP.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

function makeBoundedRunner(
  base: ProcessRunner,
  commandTimeoutMs: number,
  totalTimeoutMs: number,
): { readonly run: ProcessRunner; readonly isDeadlineExceeded: () => boolean } {
  const startNs = process.hrtime.bigint();
  let deadlineExceeded = false;
  const elapsedMs = () => Number((process.hrtime.bigint() - startNs) / 1_000_000n);
  return {
    isDeadlineExceeded: () => deadlineExceeded,
    run: (cmd) => {
      const remainingMs = totalTimeoutMs - elapsedMs();
      if (remainingMs <= 0) {
        deadlineExceeded = true;
        return Promise.resolve({
          exitCode: 124,
          stdout: "",
          stderr: `ship-queue sweep exceeded total timeout of ${totalTimeoutMs}ms\n`,
        });
      }
      const requested = cmd.timeoutMs ?? commandTimeoutMs;
      return base({
        ...cmd,
        timeoutMs: Math.max(1, Math.min(requested, Math.floor(remainingMs))),
      }).then((res) => {
        if (res.exitCode === 124 && elapsedMs() >= totalTimeoutMs) {
          deadlineExceeded = true;
        }
        return res;
      });
    },
  };
}

export async function runReaperWorktreeSweep(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly nowIso: string;
  readonly dryRun: boolean;
  readonly stampPath: string;
  readonly commandTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly run?: ProcessRunner;
  readonly runSweep?: typeof runSweepSubcommand;
}): Promise<ReaperWorktreeSweepResult> {
  const queueRoot = resolveQueueRoot(input.env);
  const deps = defaultDeps(queueRoot);
  const totalTimeoutMs = input.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const bounded = makeBoundedRunner(
    input.run ?? deps.run,
    input.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
    totalTimeoutMs,
  );
  const items: ReaperWorktreeSweepEntry[] = [];
  let stderr = "";
  const appendError = (chunk: string) => {
    if (stderr.length >= MAX_ERROR_BYTES) return;
    stderr += chunk.slice(0, MAX_ERROR_BYTES - stderr.length);
  };
  let result: ReaperWorktreeSweepResult;
  try {
    const code = await (input.runSweep ?? runSweepSubcommand)(
      queueRoot,
      input.dryRun ? ["--dry-run"] : [],
      {
        cwd: input.homeDir,
        env: input.env,
        stdout: () => {},
        stderr: appendError,
      },
      { run: bounded.run, clock: { now: () => input.nowIso } },
      {
        onEntry: (entry) => {
          items.push(entry);
        },
      },
    );
    const error =
      code !== 0
        ? stderr.trim() || `worktree sweep exited ${code}`
        : bounded.isDeadlineExceeded()
          ? `ship-queue sweep exceeded total timeout of ${totalTimeoutMs}ms`
          : null;
    result = summarizeWorktreeSweep(items, input.dryRun, input.nowIso, error);
  } catch (err) {
    result = summarizeWorktreeSweep(
      items,
      input.dryRun,
      input.nowIso,
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!input.dryRun) {
    try {
      await writeLastWorktreeSweep(input.stampPath, result);
    } catch (err) {
      const detail = `failed to persist sweep summary: ${err instanceof Error ? err.message : String(err)}`;
      result = {
        ...result,
        ok: false,
        error: result.error ? `${result.error}; ${detail}` : detail,
      };
    }
  }
  return result;
}

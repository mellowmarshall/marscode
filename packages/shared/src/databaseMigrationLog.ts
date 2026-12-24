// The server logs these around pending migrations; the desktop reads them from its output tail,
// which keeps only the last few thousand characters, so each progress line also marks a running upgrade.
import type { DatabaseMigrationProgress as MigrationCounts } from "@t3tools/contracts/server";

export const DATABASE_MIGRATIONS_STARTED_MESSAGE = "Running database migrations";
export const DATABASE_MIGRATION_PROGRESS_MESSAGE = "Upgrading database";
export const DATABASE_MIGRATIONS_FINISHED_MESSAGE = "Migrations ran successfully";

export interface DatabaseMigrationProgress {
  readonly current: number | null;
  readonly total: number | null;
  readonly migration: string | null;
  readonly long?: boolean;
}

export type DatabaseMigrationLogState =
  | { readonly state: "idle" }
  | { readonly state: "running"; readonly progress: DatabaseMigrationProgress }
  | { readonly state: "finished" };

const LONG_STEP_SUFFIX = ", long step";

export function formatDatabaseMigrationProgress(progress: MigrationCounts): string {
  const suffix = progress.long ? LONG_STEP_SUFFIX : "";
  return `${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${progress.current} of ${progress.total}${suffix})`;
}

const PROGRESS_COUNT_PATTERNS = [
  /^Upgrading database \((\d+) of (\d+)(, long step)?\)/,
  /progress="(\d+)\s+of\s+(\d+)"/,
  /progress=(\d+)\s+of\s+(\d+)/,
  /"progress"\s*:\s*"(\d+)\s+of\s+(\d+)"/,
] as const;

const MIGRATION_NAME_PATTERNS = [
  /migration="([^"]+)"/,
  /migration=([^\s"]+)/,
  /"migration"\s*:\s*"([^"]+)"/,
] as const;

function extractMigrationProgress(line: string): DatabaseMigrationProgress {
  let current: number | null = null;
  let total: number | null = null;
  let long = false;
  for (const pattern of PROGRESS_COUNT_PATTERNS) {
    const match = pattern.exec(line);
    if (!match) continue;
    const parsedCurrent = Number(match[1]);
    const parsedTotal = Number(match[2]);
    if (
      Number.isSafeInteger(parsedCurrent) &&
      Number.isSafeInteger(parsedTotal) &&
      parsedCurrent >= 1 &&
      parsedTotal >= parsedCurrent
    ) {
      current = parsedCurrent;
      total = parsedTotal;
      long = match[3] === LONG_STEP_SUFFIX;
      break;
    }
  }

  let migration: string | null = null;
  for (const pattern of MIGRATION_NAME_PATTERNS) {
    const match = pattern.exec(line);
    if (match?.[1]) {
      migration = match[1];
      break;
    }
  }

  return { current, total, migration, ...(long ? { long: true } : {}) };
}

export function parseDatabaseMigrationStatus(output: string): DatabaseMigrationLogState {
  const startedIdx = output.lastIndexOf(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  const progressIdx = output.lastIndexOf(DATABASE_MIGRATION_PROGRESS_MESSAGE);
  const finishedIdx = output.lastIndexOf(DATABASE_MIGRATIONS_FINISHED_MESSAGE);
  const lastRunningIdx = Math.max(startedIdx, progressIdx);

  if (lastRunningIdx === -1 && finishedIdx === -1) {
    return { state: "idle" };
  }
  if (finishedIdx > lastRunningIdx) {
    return { state: "finished" };
  }
  if (progressIdx >= startedIdx && progressIdx !== -1) {
    const lineEnd = output.indexOf("\n", progressIdx);
    const line = lineEnd === -1 ? output.slice(progressIdx) : output.slice(progressIdx, lineEnd);
    return {
      state: "running",
      progress: extractMigrationProgress(line),
    };
  }
  return {
    state: "running",
    progress: { current: null, total: null, migration: null },
  };
}

export function isRunningDatabaseMigrations(output: string): boolean {
  return parseDatabaseMigrationStatus(output).state === "running";
}

export function databaseMigrationProgress(
  output: string,
  previous: MigrationCounts | null = null,
): MigrationCounts | null {
  const status = parseDatabaseMigrationStatus(output);
  if (status.state === "idle") return previous;
  if (status.state === "finished") return null;
  if (
    output.lastIndexOf(DATABASE_MIGRATION_PROGRESS_MESSAGE) <
    output.lastIndexOf(DATABASE_MIGRATIONS_STARTED_MESSAGE)
  ) {
    return null;
  }
  const { current, total, long } = status.progress;
  return current === null || total === null
    ? previous
    : { current, total, ...(long ? { long: true } : {}) };
}

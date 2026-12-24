import type { DesktopStartupStatus } from "@t3tools/contracts/ipc";
import { parseDatabaseMigrationStatus } from "@t3tools/shared/databaseMigrationLog";

const MAX_PENDING_STATUS_LINE_CHARS = 4_096;

export const INITIAL_DESKTOP_STARTUP_STATUS: DesktopStartupStatus = {
  phase: "starting",
  migrationCurrent: null,
  migrationTotal: null,
  migrationName: null,
};

export const READY_DESKTOP_STARTUP_STATUS: DesktopStartupStatus = {
  phase: "ready",
  migrationCurrent: null,
  migrationTotal: null,
  migrationName: null,
};

export const FAILING_DESKTOP_STARTUP_STATUS: DesktopStartupStatus = {
  phase: "failing",
  migrationCurrent: null,
  migrationTotal: null,
  migrationName: null,
};

const RECOVERING_DESKTOP_STARTUP_STATUS: DesktopStartupStatus = {
  phase: "recovering",
  migrationCurrent: null,
  migrationTotal: null,
  migrationName: null,
};

export function extractCompleteLines(
  pending: string,
  chunkText: string,
): { readonly lines: ReadonlyArray<string>; readonly pending: string } {
  const combined = pending + chunkText;
  const parts = combined.split("\n");
  const trailing = parts.pop() ?? "";
  return {
    lines: parts.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line)),
    pending: trailing.slice(-MAX_PENDING_STATUS_LINE_CHARS),
  };
}

export function advanceBackendStartupStatus(
  previous: DesktopStartupStatus,
  line: string,
): DesktopStartupStatus {
  if (previous.phase === "ready" || previous.phase === "failing") {
    return previous;
  }
  const migration = parseDatabaseMigrationStatus(line);
  if (migration.state === "idle") {
    return previous;
  }
  if (migration.state === "finished") {
    return RECOVERING_DESKTOP_STARTUP_STATUS;
  }
  if (previous.phase === "recovering") {
    return previous;
  }
  if (
    previous.phase === "migrating" &&
    migration.progress.current === null &&
    migration.progress.total === null &&
    migration.progress.migration === null
  ) {
    return previous;
  }
  return {
    phase: "migrating",
    migrationCurrent: migration.progress.current,
    migrationTotal: migration.progress.total,
    migrationName: migration.progress.migration,
  };
}

export function startupStatusEquals(
  left: DesktopStartupStatus | null,
  right: DesktopStartupStatus,
): boolean {
  return (
    left !== null &&
    left.phase === right.phase &&
    left.migrationCurrent === right.migrationCurrent &&
    left.migrationTotal === right.migrationTotal &&
    left.migrationName === right.migrationName
  );
}

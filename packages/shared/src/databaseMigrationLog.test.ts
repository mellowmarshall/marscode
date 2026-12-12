import { describe, expect, it } from "vite-plus/test";

import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  isRunningDatabaseMigrations,
  parseDatabaseMigrationStatus,
} from "./databaseMigrationLog.ts";

describe("databaseMigrationLog", () => {
  it("reports idle when no migration markers are present", () => {
    expect(parseDatabaseMigrationStatus("Server listening on 127.0.0.1:3773\n")).toEqual({
      state: "idle",
    });
    expect(isRunningDatabaseMigrations("Server listening on 127.0.0.1:3773\n")).toBe(false);
  });

  it("reports running without counts after the start marker", () => {
    const log = `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n`;
    expect(parseDatabaseMigrationStatus(log)).toEqual({
      state: "running",
      progress: { current: null, total: null, migration: null },
    });
    expect(isRunningDatabaseMigrations(log)).toBe(true);
  });

  it("parses the latest logfmt migration progress counts and name", () => {
    const log = [
      `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}`,
      `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=115_StripInheritedSubagentIssues progress="1 of 2"`,
      `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=116_StartupRecoveryIndexes progress="2 of 2"`,
    ].join("\n");
    expect(parseDatabaseMigrationStatus(log)).toEqual({
      state: "running",
      progress: {
        current: 2,
        total: 2,
        migration: "116_StartupRecoveryIndexes",
      },
    });
    expect(isRunningDatabaseMigrations(log)).toBe(true);
  });

  it("parses JSON-formatted migration progress lines", () => {
    const log = JSON.stringify({
      message: DATABASE_MIGRATION_PROGRESS_MESSAGE,
      migration: "116_StartupRecoveryIndexes",
      progress: "1 of 3",
    });
    expect(parseDatabaseMigrationStatus(log)).toEqual({
      state: "running",
      progress: {
        current: 1,
        total: 3,
        migration: "116_StartupRecoveryIndexes",
      },
    });
  });

  it("reports finished once Migrations ran successfully follows progress lines", () => {
    const log = [
      `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}`,
      `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=116_StartupRecoveryIndexes progress="1 of 1"`,
      `INFO ${DATABASE_MIGRATIONS_FINISHED_MESSAGE}`,
    ].join("\n");
    expect(parseDatabaseMigrationStatus(log)).toEqual({ state: "finished" });
    expect(isRunningDatabaseMigrations(log)).toBe(false);
  });

  it("ignores invalid progress counts where current exceeds total", () => {
    const log = `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=116_Bad progress="5 of 2"\n`;
    expect(parseDatabaseMigrationStatus(log)).toEqual({
      state: "running",
      progress: {
        current: null,
        total: null,
        migration: "116_Bad",
      },
    });
  });
});

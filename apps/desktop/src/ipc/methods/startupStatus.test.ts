import { assert, describe, it } from "@effect/vitest";
import type { DesktopStartupStatus } from "@t3tools/contracts/ipc";
import {
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as DesktopState from "../../app/DesktopState.ts";
import {
  FAILING_DESKTOP_STARTUP_STATUS,
  INITIAL_DESKTOP_STARTUP_STATUS,
  READY_DESKTOP_STARTUP_STATUS,
  advanceBackendStartupStatus,
  extractCompleteLines,
} from "../../backend/startupStatus.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import { getStartupStatus, installStartupStatusForwarding } from "./startupStatus.ts";

describe("startupStatus IPC", () => {
  it("advances startup phases monotonically across complete lines", () => {
    const started = advanceBackendStartupStatus(
      INITIAL_DESKTOP_STARTUP_STATUS,
      `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}`,
    );
    assert.deepEqual(started, {
      phase: "migrating",
      migrationCurrent: null,
      migrationTotal: null,
      migrationName: null,
    });

    const first = advanceBackendStartupStatus(
      started,
      `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=116_StartupRecoveryIndexes progress="1 of 2"`,
    );
    assert.deepEqual(first, {
      phase: "migrating",
      migrationCurrent: 1,
      migrationTotal: 2,
      migrationName: "116_StartupRecoveryIndexes",
    });

    // Unrelated output or a generic start marker must not erase detailed progress.
    assert.deepEqual(advanceBackendStartupStatus(first, "DEBUG scanning table"), first);
    assert.deepEqual(
      advanceBackendStartupStatus(first, `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}`),
      first,
    );

    const recovering = advanceBackendStartupStatus(
      first,
      `INFO ${DATABASE_MIGRATIONS_FINISHED_MESSAGE}`,
    );
    assert.deepEqual(recovering, {
      phase: "recovering",
      migrationCurrent: null,
      migrationTotal: null,
      migrationName: null,
    });

    // Recovery and terminal phases never regress on later log lines.
    assert.deepEqual(advanceBackendStartupStatus(recovering, "INFO still booting"), recovering);
    assert.deepEqual(
      advanceBackendStartupStatus(recovering, `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}`),
      recovering,
    );
    assert.deepEqual(
      advanceBackendStartupStatus(
        FAILING_DESKTOP_STARTUP_STATUS,
        `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}`,
      ),
      FAILING_DESKTOP_STARTUP_STATUS,
    );
    assert.deepEqual(
      advanceBackendStartupStatus(
        READY_DESKTOP_STARTUP_STATUS,
        `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}`,
      ),
      READY_DESKTOP_STARTUP_STATUS,
    );
  });

  it("buffers partial chunks until a newline completes the line", () => {
    const part1 = extractCompleteLines(
      "",
      `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=116_Startup`,
    );
    assert.deepEqual(part1.lines, []);
    assert.equal(
      part1.pending,
      `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=116_Startup`,
    );

    const part2 = extractCompleteLines(part1.pending, `RecoveryIndexes progress="1 of 2"\r\nnext`);
    assert.deepEqual(part2.lines, [
      `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} migration=116_StartupRecoveryIndexes progress="1 of 2"`,
    ]);
    assert.equal(part2.pending, "next");
  });

  it.effect("reads current startup status and forwards changes to all windows", () =>
    Effect.gen(function* () {
      const sent = yield* Queue.unbounded<readonly [string, DesktopStartupStatus]>();
      const windowLayer = Layer.succeed(ElectronWindow.ElectronWindow, {
        sendAll: (channel: string, status: unknown) =>
          Queue.offer(sent, [channel, status as DesktopStartupStatus] as const).pipe(Effect.asVoid),
      } as unknown as ElectronWindow.ElectronWindow["Service"]);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const { primaryBackendStartupStatus } = yield* DesktopState.DesktopState;
          assert.deepEqual(
            yield* getStartupStatus.handler(undefined),
            INITIAL_DESKTOP_STARTUP_STATUS,
          );

          yield* installStartupStatusForwarding();
          yield* Effect.yieldNow;

          const migrating: DesktopStartupStatus = {
            phase: "migrating",
            migrationCurrent: 1,
            migrationTotal: 2,
            migrationName: "116_StartupRecoveryIndexes",
          };
          yield* SubscriptionRef.set(primaryBackendStartupStatus, migrating);
          assert.deepEqual(yield* Queue.take(sent), [
            IpcChannels.STARTUP_STATUS_CHANNEL,
            migrating,
          ]);
          assert.deepEqual(yield* getStartupStatus.handler(undefined), migrating);

          yield* SubscriptionRef.set(primaryBackendStartupStatus, READY_DESKTOP_STARTUP_STATUS);
          assert.deepEqual(yield* Queue.take(sent), [
            IpcChannels.STARTUP_STATUS_CHANNEL,
            READY_DESKTOP_STARTUP_STATUS,
          ]);
          assert.deepEqual(
            yield* getStartupStatus.handler(undefined),
            READY_DESKTOP_STARTUP_STATUS,
          );
        }),
      ).pipe(Effect.provide(Layer.mergeAll(DesktopState.layer, windowLayer)));
    }),
  );
});

import { CommandId, ThreadId, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_PROVIDER_INTERACTION_MODE } from "@t3tools/contracts/providerPolicy";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";

export const SYSTEM_APPROVALS_THREAD_ID = ThreadId.make("thread:system-approvals");
const SYSTEM_APPROVALS_THREAD_TITLE = "System Approvals";
const SYSTEM_SENTINEL_THREADS = new Set(["", "ship-queue-system", "system-override"]);

export const isSystemSentinelThread = (threadId: string | null | undefined): boolean =>
  SYSTEM_SENTINEL_THREADS.has(threadId?.trim() ?? "");

const isSystemApprovalsThread = (threadId: string) =>
  threadId === SYSTEM_APPROVALS_THREAD_ID || threadId.startsWith(`${SYSTEM_APPROVALS_THREAD_ID}:`);

export const findNoticeThread = Effect.fn("ServerApprovalThreadTarget.findNoticeThread")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
  threadId: string | null | undefined,
) {
  const trimmed = threadId?.trim() ?? "";
  if (isSystemSentinelThread(trimmed) || isSystemApprovalsThread(trimmed)) return null;
  const shell = yield* threads
    .getThreadShell(ThreadId.make(trimmed))
    .pipe(Effect.orElseSucceed(() => null));
  return shell === null || shell.deletedAt !== null || shell.archivedAt !== null ? null : shell;
});

export interface ApprovalThreadResolver {
  readonly resolveTargetThread: (
    requestedThreadId: string | null | undefined,
  ) => Effect.Effect<ThreadId | null>;
}

const DEFAULT_SYSTEM_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.3-codex",
};

const pickModelSelection = (
  settingsOpt: Option.Option<ServerSettings.ServerSettingsService["Service"]>,
): Effect.Effect<ModelSelection> => {
  if (Option.isNone(settingsOpt)) return Effect.succeed(DEFAULT_SYSTEM_MODEL);
  return settingsOpt.value.getSettings.pipe(
    Effect.map((settings) => {
      if (settings.defaultModelSelection) return settings.defaultModelSelection;
      if (settings.textGenerationModelSelection) return settings.textGenerationModelSelection;
      const firstFavorite = settings.favorites?.[0];
      if (firstFavorite) {
        return { instanceId: firstFavorite.provider, model: firstFavorite.model };
      }
      const firstInstanceId = Object.keys(settings.providerInstances)[0];
      if (firstInstanceId) {
        return {
          instanceId: ProviderInstanceId.make(firstInstanceId),
          model: DEFAULT_SYSTEM_MODEL.model,
        };
      }
      return DEFAULT_SYSTEM_MODEL;
    }),
    Effect.orElseSucceed(() => DEFAULT_SYSTEM_MODEL),
  );
};

const resolveSystemProjectId = Effect.fn("ServerApprovalThreadTarget.resolveSystemProjectId")(
  function* (
    managedFoldersOpt: Option.Option<ManagedProjectFolders.ManagedProjectFolders["Service"]>,
    projectStoreOpt: Option.Option<ProjectStore.ProjectStoreV2["Service"]>,
  ): Effect.fn.Return<ProjectId | null> {
    if (Option.isSome(managedFoldersOpt)) {
      const ensured = yield* managedFoldersOpt.value.ensureScratchProject.pipe(
        Effect.map((res) => res.projectId),
        Effect.orElseSucceed(() => null),
      );
      if (ensured !== null) return ensured;
    }
    if (Option.isSome(projectStoreOpt)) {
      const shells = yield* projectStoreOpt.value.listShells().pipe(Effect.orElseSucceed(() => []));
      const active = shells[0];
      if (active !== undefined) return active.id;
    }
    return null;
  },
);

export const makeApprovalThreadResolver = Effect.fn("ServerApprovalThreadTarget.make")(function* (
  threads: ThreadManagement.ThreadManagementService["Service"],
) {
  const managedFoldersOpt = yield* Effect.serviceOption(
    ManagedProjectFolders.ManagedProjectFolders,
  );
  const projectionStoreOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const settingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const lock = yield* Semaphore.make(1);
  let cachedSystemThreadId: ThreadId = SYSTEM_APPROVALS_THREAD_ID;
  let commandSeq = 0;

  const nextCommandId = (tag: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((ms) => {
        commandSeq += 1;
        return CommandId.make(`server-approval:${tag}:${ms}:${commandSeq}`);
      }),
    );

  const findExistingFallbackSystemThread = Effect.fn(
    "ServerApprovalThreadTarget.findFallbackSystemThread",
  )(function* () {
    if (Option.isNone(projectionStoreOpt)) return null;
    const prefix = `${SYSTEM_APPROVALS_THREAD_ID}:`;
    const active = yield* projectionStoreOpt.value
      .listActiveThreads()
      .pipe(Effect.orElseSucceed(() => []));
    const match = active.find((entry) => entry.id.startsWith(prefix));
    return match ? match.id : null;
  });

  const ensureSystemThread = lock.withPermits(1)(
    Effect.gen(function* () {
      const existing = yield* threads
        .getThreadShell(cachedSystemThreadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (existing !== null && existing.deletedAt === null) {
        if (existing.archivedAt !== null) {
          yield* threads
            .dispatch({
              type: "thread.unarchive",
              commandId: yield* nextCommandId("unarchive-system"),
              threadId: existing.id,
            })
            .pipe(Effect.ignore);
        }
        return existing.id;
      }

      const fallbackId = yield* findExistingFallbackSystemThread();
      if (fallbackId !== null) {
        cachedSystemThreadId = fallbackId;
        return fallbackId;
      }

      const projectId = yield* resolveSystemProjectId(managedFoldersOpt, projectStoreOpt);
      if (projectId === null) {
        yield* Effect.logWarning(
          "Cannot create System Approvals thread: no scratch or active project is available",
        );
        return null;
      }

      const candidateId =
        existing === null
          ? cachedSystemThreadId
          : ThreadId.make(`thread:system-approvals:${yield* Clock.currentTimeMillis}`);
      const modelSelection = yield* pickModelSelection(settingsOpt);
      const created = yield* threads
        .dispatch({
          type: "thread.create",
          commandId: yield* nextCommandId("create-system"),
          threadId: candidateId,
          projectId,
          title: SYSTEM_APPROVALS_THREAD_TITLE,
          titleRenamed: true,
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.as(candidateId),
          Effect.catch((err) =>
            Effect.logWarning("Failed to create System Approvals thread", { err }).pipe(
              Effect.as(null),
            ),
          ),
        );
      if (created !== null) {
        cachedSystemThreadId = created;
      }
      return created;
    }),
  );

  const resolveTargetThread: ApprovalThreadResolver["resolveTargetThread"] = Effect.fn(
    "ServerApprovalThreadTarget.resolveTargetThread",
  )(function* (requestedThreadId: string | null | undefined) {
    const trimmed = requestedThreadId?.trim() ?? "";
    if (!isSystemSentinelThread(trimmed)) {
      const shell = yield* threads
        .getThreadShell(ThreadId.make(trimmed))
        .pipe(Effect.orElseSucceed(() => null));
      if (shell !== null && shell.deletedAt === null && shell.archivedAt === null) {
        return shell.id;
      }
    }
    return yield* ensureSystemThread;
  });

  return { resolveTargetThread } satisfies ApprovalThreadResolver;
});

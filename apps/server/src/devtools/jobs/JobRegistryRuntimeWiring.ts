// oxlint-disable effecttsgo/node-builtin-import -- Effect runtime service adapters supplying JobRegistry.layer.
import * as NodeCrypto from "node:crypto";

import { CommandId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as CommandOutputHub from "../../orchestration-v2/CommandOutputHub.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  fetchRemoteShipQueueLog,
  isRemoteShipQueueConfigured,
} from "../../peer/PeerShipQueueSpokeClient.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as KnownWorkspaces from "../../workspace/KnownWorkspaces.ts";
import { findBranchRestoreSource } from "../../workspace/restoreMissingWorktree.ts";
import type { CommandExecutionTurnItem } from "./BackgroundTaskLifecycle.ts";
import type { BackgroundBridgeConfig, JobRegistryOptions } from "./JobRegistry.ts";
import type { ShipQueueWorktreeDetacherOptions } from "./ShipQueueWorktreeDetach.ts";

function createShipWorktreeDetacherOptions(input: {
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>;
  readonly getShellSnapshot: ThreadManagementService.ThreadManagementService["Service"]["getShellSnapshot"];
  readonly getThreadShell: ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"];
  readonly dispatch: ThreadManagementService.ThreadManagementService["Service"]["dispatch"];
  readonly streamDomainEvents: ThreadManagementService.ThreadManagementService["Service"]["streamDomainEvents"];
  readonly isBranchRemoved: NonNullable<ShipQueueWorktreeDetacherOptions["isBranchRemoved"]>;
  readonly pathExists?: ShipQueueWorktreeDetacherOptions["pathExists"];
}): ShipQueueWorktreeDetacherOptions {
  return {
    findThreadsByWorktreePath: (worktreePath) =>
      input.runPromise(
        input.getShellSnapshot({ worktreePath }).pipe(
          Effect.map((snapshot) => snapshot.threads),
          Effect.orElseSucceed(() => []),
        ),
      ),
    getThreadById: (threadId) =>
      input.runPromise(
        input.getThreadShell(ThreadId.make(threadId)).pipe(Effect.orElseSucceed(() => null)),
      ),
    isBranchRemoved: input.isBranchRemoved,
    detachThread: async ({ threadId, expectedWorktreePath, expectedBranch }) => {
      await input.runPromise(
        input.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`ship-queue-worktree-detach:${NodeCrypto.randomUUID()}`),
          threadId: ThreadId.make(threadId),
          worktreePath: null,
          branch: null,
          expectedWorktreePath,
          expectedBranch,
          expectedIdle: true,
        }),
      );
    },
    streamDomainEvents: input.streamDomainEvents,
    ...(input.pathExists ? { pathExists: input.pathExists } : {}),
  };
}

export const buildShipWorktreeDetacherOptions = Effect.fn(
  "JobRegistryRuntimeWiring.buildShipWorktreeDetacherOptions",
)(function* (overrides?: {
  readonly isBranchRemoved?: NonNullable<ShipQueueWorktreeDetacherOptions["isBranchRemoved"]>;
  readonly pathExists?: ShipQueueWorktreeDetacherOptions["pathExists"];
}) {
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const threadMgmt = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  return createShipWorktreeDetacherOptions({
    runPromise,
    getShellSnapshot: threadMgmt.getShellSnapshot,
    getThreadShell: threadMgmt.getThreadShell,
    dispatch: threadMgmt.dispatch,
    streamDomainEvents: threadMgmt.streamDomainEvents,
    isBranchRemoved:
      overrides?.isBranchRemoved ??
      (({ projectId, branch }) =>
        projectId
          ? runPromise(
              Effect.gen(function* () {
                const project = Option.getOrUndefined(
                  yield* projects.getById(ProjectId.make(projectId)),
                );
                if (project === undefined) return false;
                const source = yield* findBranchRestoreSource(
                  gitWorkflow,
                  project.workspaceRoot,
                  branch,
                );
                return source.kind === "missing";
              }).pipe(Effect.orElseSucceed(() => false)),
            )
          : Promise.resolve(false)),
    ...(overrides?.pathExists ? { pathExists: overrides.pathExists } : {}),
  });
});

export const buildJobRegistryLayerOptions = Effect.gen(function* () {
  const context = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(context);
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const threadMgmt = yield* ThreadManagementService.ThreadManagementService;
  const commandOutputHub = yield* CommandOutputHub.CommandOutputHub;
  const platform = yield* HostProcess.Platform;
  const linksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const settingsOpt = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const envOpt = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const httpOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
  const remoteShipDetail =
    Option.isSome(linksOpt) &&
    Option.isSome(settingsOpt) &&
    Option.isSome(envOpt) &&
    Option.isSome(httpOpt)
      ? {
          isRemoteConfigured: () =>
            runPromise(
              isRemoteShipQueueConfigured({
                settings: settingsOpt.value,
                environment: envOpt.value,
              }),
            ),
          fetchDetail: (jobId: string, includeLive: boolean, signal?: AbortSignal) =>
            runPromise(
              fetchRemoteShipQueueLog({
                jobId,
                includeLive,
                links: linksOpt.value,
                settings: settingsOpt.value,
                environment: envOpt.value,
                httpClient: httpOpt.value,
              }).pipe(
                Effect.orElseSucceed(() => ({
                  mode: "remote" as const,
                  logState: "unreadable" as const,
                  logTail: [] as ReadonlyArray<string>,
                })),
              ),
              signal ? { signal } : undefined,
            ),
        }
      : undefined;

  const isWorkspaceAllowed = (realPath: string) =>
    runPromise(knownWorkspaces.contains(realPath).pipe(Effect.orElseSucceed(() => false)));

  const shipWorktreeDetacher = yield* buildShipWorktreeDetacherOptions();

  const backgroundBridge: BackgroundBridgeConfig = {
    isWorkspaceAllowed,
    getShellSnapshot: () => runPromise(threadMgmt.getShellSnapshot({ location: "active" })),
    getRunningCommandsForThread: (threadId) =>
      runPromise(
        threadMgmt
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["command_execution"],
            turnItemStatuses: ["running", "waiting"],
          })
          .pipe(
            Effect.map((records) =>
              records.turnItems.filter(
                (item): item is CommandExecutionTurnItem => item.type === "command_execution",
              ),
            ),
          ),
      ),
    streamDomainEvents: threadMgmt.streamDomainEvents,
    subscribeCommandOutput: (target) =>
      commandOutputHub.subscribe(target).pipe(Stream.catch(() => Stream.empty)),
    stopThread: async (threadId, reason) => {
      try {
        await runPromise(
          threadMgmt.dispatch({
            type: "thread.stop",
            commandId: CommandId.make(`devtools-job-stop:${NodeCrypto.randomUUID()}`),
            threadId: ThreadId.make(threadId),
            stopDelegatedTasks: false,
            reason,
          }),
        );
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };

  const options: JobRegistryOptions = {
    enableShipBridge: true,
    ...(remoteShipDetail ? { remoteShipDetail } : {}),
    cernoBridge: { platform, isWorkspaceAllowed },
    shipWorktreeDetacher,
    backgroundBridge,
  };
  return options;
});

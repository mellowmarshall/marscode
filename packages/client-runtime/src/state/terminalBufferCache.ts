import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { TerminalAttachStreamEvent, TerminalSummary } from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import type * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { subscribe, type EnvironmentRpcInput } from "../rpc/client.ts";
import {
  applyTerminalAttachStreamEvent,
  applyTerminalMetadataStreamEvent,
  nextTerminalAttachSeedState,
  type TerminalBufferState,
} from "./terminalSession.ts";
import { withoutTerminalQueries } from "./terminalOutput.ts";

export interface TerminalMetadataFeed {
  readonly terminals: ReadonlyArray<TerminalSummary>;
  readonly snapshotId: string | symbol;
}

export const terminalThreadKey = ({
  environmentId,
  input,
}: {
  readonly environmentId: string;
  readonly input: { readonly threadId: string; readonly terminalId?: string | undefined };
}) => JSON.stringify([environmentId, input.threadId]);

export const terminalSessionKey = ({
  environmentId,
  input,
}: {
  readonly environmentId: string;
  readonly input: { readonly threadId: string; readonly terminalId?: string | undefined };
}) => JSON.stringify([environmentId, input.threadId, input.terminalId ?? null]);

export const subscribeTerminalMetadataFeed = () =>
  subscribe(WS_METHODS.subscribeTerminalMetadata, {}).pipe(
    Stream.scan(
      (): TerminalMetadataFeed => ({ terminals: [], snapshotId: Symbol() }),
      (feed, event): TerminalMetadataFeed => ({
        terminals: applyTerminalMetadataStreamEvent(feed.terminals, event),
        snapshotId: event.type === "snapshot" ? (event.managerId ?? Symbol()) : feed.snapshotId,
      }),
    ),
    // The scan seed is not an authoritative empty server snapshot.
    Stream.drop(1),
  );

export interface CachedTerminalBuffer {
  readonly buffer: TerminalBufferState;
  readonly attachSignature: string | undefined;
}

const MAX_CACHED_TERMINAL_BUFFERS = 64;

export const attachLaunchSignature = (
  input: EnvironmentRpcInput<typeof WS_METHODS.terminalAttach>,
): string => {
  const envEntries =
    input.env === undefined
      ? undefined
      : Object.entries(input.env).sort(([left], [right]) =>
          left < right ? -1 : left > right ? 1 : 0,
        );
  return JSON.stringify({
    cwd: input.cwd,
    worktreePath: input.worktreePath,
    env: envEntries && envEntries.length > 0 ? envEntries : undefined,
    providerInstanceId: input.providerInstanceId,
    stopOnSettle: input.stopOnSettle,
    restartIfNotRunning: input.restartIfNotRunning,
  });
};

export const incrementalCursor = (buffer: TerminalBufferState) =>
  buffer.sessionGeneration !== null && buffer.lastSequence !== null
    ? {
        sessionGeneration: buffer.sessionGeneration,
        afterSequence: buffer.lastSequence,
      }
    : {};

export function createTerminalBufferCache() {
  const cachedBuffers = new Map<string, CachedTerminalBuffer>();

  const read = (key: string): CachedTerminalBuffer | undefined => {
    const cached = cachedBuffers.get(key);
    if (!cached) return undefined;
    cachedBuffers.delete(key);
    cachedBuffers.set(key, cached);
    return {
      ...cached,
      buffer: { ...cached.buffer, output: withoutTerminalQueries(cached.buffer.output) },
    };
  };

  const write = (key: string, buffer: TerminalBufferState, attachSignature?: string) => {
    const existingSignature = cachedBuffers.get(key)?.attachSignature;
    cachedBuffers.delete(key);
    if (buffer.version === 0 || buffer.status === "closed") return;
    cachedBuffers.set(key, {
      buffer,
      attachSignature: attachSignature ?? existingSignature,
    });
    if (cachedBuffers.size > MAX_CACHED_TERMINAL_BUFFERS) {
      const oldest = cachedBuffers.keys().next().value;
      if (oldest !== undefined) cachedBuffers.delete(oldest);
    }
  };

  const subscribeBuffer = <Input, StreamError>(
    cacheKey: string,
    resumable: TerminalBufferState | undefined,
    buildInput: (latest: TerminalBufferState) => Input,
    subscribeAttempts: (
      makeInput: () => Effect.Effect<Input>,
    ) => Stream.Stream<
      readonly [attempt: unknown, event: TerminalAttachStreamEvent],
      StreamError,
      EnvironmentSupervisor.EnvironmentSupervisor
    >,
    options?: {
      readonly attachSignature?: string;
      readonly onReply?: () => void;
    },
  ) => {
    let latest = resumable ?? nextTerminalAttachSeedState();
    // Drop queued events from replaced attempts so a reconnect cannot apply them after sampling `latest`.
    let activeAttempt: unknown;
    const updates = subscribeAttempts(() =>
      Effect.sync(() => {
        const attempt = buildInput(latest);
        activeAttempt = attempt;
        return attempt;
      }),
    ).pipe(
      Stream.filterMap(([attempt, event]) => {
        if (attempt !== activeAttempt) return Result.failVoid;
        options?.onReply?.();
        const next = applyTerminalAttachStreamEvent(latest, event);
        latest = next;
        write(cacheKey, next, options?.attachSignature);
        return Result.succeed(next);
      }),
    );
    // Do not emit a cached pre-detach buffer as authoritative before the server responds.
    return resumable === undefined
      ? Stream.concat(Stream.fromEffect(Effect.sync(() => latest)), updates)
      : updates;
  };

  return { read, subscribeBuffer };
}

/**
 * Multiplexes DevTools SSE topics (`guards`, `jobs`, `devdeck`, `ship-queue`) onto a single
 * `GET /api/devtools/events?topics=...` stream with prefixed SSE event names (`<topic>:<event>`),
 * independent sub-stream resilience, and unified AbortSignal teardown.
 */
import * as ShipQueueEventStream from "./ShipQueueEventStream.ts";
import type { NativeFleetService } from "./fleet/NativeFleetService.ts";
import type { GuardGrantBroker } from "./GuardGrantBroker.ts";
import type * as JobRegistry from "./jobs/JobRegistry.ts";

export type DevtoolsMuxTopic = "guards" | "grants" | "jobs" | "devdeck" | "ship-queue";

const VALID_TOPICS: ReadonlySet<string> = new Set<DevtoolsMuxTopic>([
  "guards",
  "grants",
  "jobs",
  "devdeck",
  "ship-queue",
]);

const MAX_FRAME_BUFFER_CHARS = 2 * 1024 * 1024;
const FRAME_DELIM_RE = /\r?\n\r?\n/;
const encoder = new TextEncoder();

export function parseMuxTopics(raw: string | null): ReadonlySet<DevtoolsMuxTopic> | null {
  if (!raw) return null;
  const parsed = new Set<DevtoolsMuxTopic>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (!VALID_TOPICS.has(trimmed)) return null;
    parsed.add(trimmed as DevtoolsMuxTopic);
  }
  return parsed.size > 0 ? parsed : null;
}

function rewriteSseFrame(topic: DevtoolsMuxTopic, rawFrame: string): string | null {
  let eventName = "message";
  const dataLines: string[] = [];
  for (const line of rawFrame.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      const candidate = line.slice(6).trim();
      if (candidate) eventName = candidate;
    } else if (line.startsWith("data:")) {
      // SSE spec strips at most one leading U+0020 space after `data:`.
      dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
    }
  }
  if (dataLines.length === 0) return null;
  const payload = dataLines.map((line) => `data: ${line}`).join("\n");
  return `event: ${topic}:${eventName}\n${payload}\n\n`;
}

export interface CreateMuxStreamOptions {
  readonly topics: ReadonlySet<DevtoolsMuxTopic>;
  readonly broker: GuardGrantBroker;
  readonly jobRegistry: JobRegistry.JobRegistryService;
  readonly includeCmdline: boolean;
  readonly devdeckApiPath: string;
  readonly nativeFleet?: NativeFleetService | undefined;
  readonly shipQueueSignal?: AbortSignal | undefined;
  readonly hostGuardsSignal?: AbortSignal | undefined;
  readonly hostGuardsEnabled?: boolean | undefined;
  readonly subscribeHostGuardsEnabled?:
    | ((listener: (enabled: boolean) => void) => () => void)
    | undefined;
}

function filterGrantsByHostGuards<T extends { readonly kind: string }>(
  grants: ReadonlyArray<T>,
  hostGuardsEnabled: boolean,
): ReadonlyArray<T> {
  return hostGuardsEnabled ? grants : grants.filter((g) => g.kind === "secret_access");
}

export function createMultiplexedEventStream(
  outerSignal: AbortSignal,
  options: CreateMuxStreamOptions,
): ReadableStream<Uint8Array> {
  const innerCtrl = new AbortController();
  const readers: Array<ReadableStreamDefaultReader<Uint8Array>> = [];
  let unsubGuards: (() => void) | null = null;
  let unsubGuardsPlugin: (() => void) | null = null;
  let unsubGrants: (() => void) | null = null;
  let unsubGrantsPlugin: (() => void) | null = null;
  let onHostGuardsAbortRef: (() => void) | null = null;
  let onOuterAbortRef: (() => void) | null = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (onOuterAbortRef) {
      outerSignal.removeEventListener("abort", onOuterAbortRef);
      onOuterAbortRef = null;
    }
    if (onHostGuardsAbortRef && options.hostGuardsSignal) {
      options.hostGuardsSignal.removeEventListener("abort", onHostGuardsAbortRef);
      onHostGuardsAbortRef = null;
    }
    if (unsubGuards) {
      const fn = unsubGuards;
      unsubGuards = null;
      fn();
    }
    if (unsubGuardsPlugin) {
      const fn = unsubGuardsPlugin;
      unsubGuardsPlugin = null;
      fn();
    }
    if (unsubGrants) {
      const fn = unsubGrants;
      unsubGrants = null;
      fn();
    }
    if (unsubGrantsPlugin) {
      const fn = unsubGrantsPlugin;
      unsubGrantsPlugin = null;
      fn();
    }
    innerCtrl.abort();
    while (readers.length > 0) {
      const reader = readers.pop()!;
      void reader.cancel().catch(() => undefined);
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueueText = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          cleanup();
        }
      };

      const onOuterAbort = () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      if (outerSignal.aborted) {
        onOuterAbort();
        return;
      }
      onOuterAbortRef = onOuterAbort;
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });

      const pipeTopic = (topic: DevtoolsMuxTopic, source: ReadableStream<Uint8Array>) => {
        const reader = source.getReader();
        readers.push(reader);
        const decoder = new TextDecoder();
        let buffer = "";
        let discardingOversizedFrame = false;
        let sawUnavailable = false;

        void (async () => {
          try {
            while (!innerCtrl.signal.aborted) {
              const { value, done } = await reader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              const chunk = decoder.decode(value, { stream: true });
              if (discardingOversizedFrame) {
                const delimMatch = FRAME_DELIM_RE.exec(chunk);
                if (!delimMatch) continue;
                discardingOversizedFrame = false;
                buffer = chunk.slice(delimMatch.index + delimMatch[0].length);
              } else {
                buffer += chunk;
                if (buffer.length > MAX_FRAME_BUFFER_CHARS) {
                  buffer = "";
                  discardingOversizedFrame = true;
                  continue;
                }
              }
              const parts = buffer.split(FRAME_DELIM_RE);
              buffer = parts.pop() ?? "";
              for (const rawFrame of parts) {
                const rewritten = rewriteSseFrame(topic, rawFrame);
                if (!rewritten) continue;
                if (rewritten.startsWith(`event: ${topic}:unavailable\n`)) {
                  sawUnavailable = true;
                }
                enqueueText(rewritten);
              }
            }
          } catch {
            // Isolate sub-stream failures so sibling topics stay live on this connection.
          } finally {
            if (!innerCtrl.signal.aborted && !sawUnavailable) {
              enqueueText(`event: ${topic}:unavailable\ndata: {"error":"stream disconnected"}\n\n`);
            }
          }
        })();
      };

      try {
        if (options.topics.has("guards")) {
          // Subscribe first and buffer events until the initial snapshot is enqueued so snapshot is
          // strictly frame #1 and no events emitted during listActiveGrants() are lost.
          let guardsGen = 0;
          let guardsActive = false;
          const startGuardsTopic = () => {
            if (closed || innerCtrl.signal.aborted || guardsActive) return;
            guardsActive = true;
            const gen = ++guardsGen;
            let snapshotSent = false;
            const buffered: Array<unknown> = [];
            unsubGuards = options.broker.subscribe((event) => {
              if (!guardsActive || gen !== guardsGen) return;
              if (!snapshotSent) {
                buffered.push(event);
                return;
              }
              enqueueText(`event: guards:event\ndata: ${JSON.stringify(event)}\n\n`);
            });
            void options.broker
              .listActiveGrants()
              .catch(() => [])
              .then((grants) => {
                if (closed || !guardsActive || gen !== guardsGen) return;
                enqueueText(
                  `event: guards:event\ndata: ${JSON.stringify({
                    type: "snapshot",
                    pending: options.broker.listPending(),
                    grants,
                  })}\n\n`,
                );
                snapshotSent = true;
                for (const ev of buffered) {
                  if (closed || !guardsActive || gen !== guardsGen) break;
                  enqueueText(`event: guards:event\ndata: ${JSON.stringify(ev)}\n\n`);
                }
                buffered.length = 0;
              });
          };
          const stopGuardsTopic = () => {
            guardsGen += 1;
            const wasActive = guardsActive;
            guardsActive = false;
            if (unsubGuards) {
              const fn = unsubGuards;
              unsubGuards = null;
              fn();
            }
            if (wasActive && !closed && !innerCtrl.signal.aborted) {
              enqueueText(
                `event: guards:unavailable\ndata: {"error":"hostGuards plugin disabled"}\n\n`,
              );
            }
          };

          const initiallyEnabled =
            options.hostGuardsEnabled ?? options.hostGuardsSignal?.aborted !== true;
          if (initiallyEnabled) {
            startGuardsTopic();
          } else {
            enqueueText(
              `event: guards:unavailable\ndata: {"error":"hostGuards plugin disabled"}\n\n`,
            );
          }

          if (options.subscribeHostGuardsEnabled) {
            unsubGuardsPlugin = options.subscribeHostGuardsEnabled((nextEnabled) => {
              if (closed || innerCtrl.signal.aborted) return;
              if (nextEnabled) startGuardsTopic();
              else stopGuardsTopic();
            });
          } else if (options.hostGuardsSignal && initiallyEnabled) {
            onHostGuardsAbortRef = stopGuardsTopic;
            options.hostGuardsSignal.addEventListener("abort", stopGuardsTopic, { once: true });
          }
        }

        if (!innerCtrl.signal.aborted && options.topics.has("grants")) {
          let grantsSnapshotSent = false;
          let hostGuardsOn =
            options.hostGuardsEnabled ?? options.hostGuardsSignal?.aborted !== true;
          const bufferedGrants: Array<ReadonlyArray<{ readonly kind: string }>> = [];
          const emitGrantsFrame = (
            type: "snapshot" | "grants_changed",
            grants: ReadonlyArray<{ readonly kind: string }>,
          ) => {
            if (closed || innerCtrl.signal.aborted) return;
            enqueueText(
              `event: grants:event\ndata: ${JSON.stringify({
                type,
                grants: filterGrantsByHostGuards(grants, hostGuardsOn),
              })}\n\n`,
            );
          };
          unsubGrants = options.broker.subscribe((event) => {
            if (event.type !== "grants_changed") return;
            if (!grantsSnapshotSent) {
              bufferedGrants.push(event.grants);
              return;
            }
            emitGrantsFrame("grants_changed", event.grants);
          });
          if (options.subscribeHostGuardsEnabled) {
            unsubGrantsPlugin = options.subscribeHostGuardsEnabled((nextEnabled) => {
              if (nextEnabled === hostGuardsOn) return;
              hostGuardsOn = nextEnabled;
              if (!grantsSnapshotSent) return;
              void options.broker
                .listActiveGrants()
                .catch(() => [])
                .then((grants) => {
                  emitGrantsFrame("grants_changed", grants);
                });
            });
          }
          void options.broker
            .listActiveGrants()
            .catch(() => [])
            .then((grants) => {
              if (closed || innerCtrl.signal.aborted) return;
              emitGrantsFrame("snapshot", grants);
              grantsSnapshotSent = true;
              for (const batch of bufferedGrants) {
                if (closed || innerCtrl.signal.aborted) break;
                emitGrantsFrame("grants_changed", batch);
              }
              bufferedGrants.length = 0;
            });
        }

        if (!innerCtrl.signal.aborted && options.topics.has("jobs")) {
          pipeTopic(
            "jobs",
            options.jobRegistry.createEventsStream(innerCtrl.signal, {
              includeCmdline: options.includeCmdline,
            }),
          );
        }

        if (!innerCtrl.signal.aborted && options.topics.has("devdeck") && options.nativeFleet) {
          pipeTopic(
            "devdeck",
            options.nativeFleet.createEventStream(innerCtrl.signal, options.devdeckApiPath),
          );
        }

        if (!innerCtrl.signal.aborted && options.topics.has("ship-queue")) {
          const shipSignal = options.shipQueueSignal
            ? AbortSignal.any([innerCtrl.signal, options.shipQueueSignal])
            : innerCtrl.signal;
          pipeTopic("ship-queue", ShipQueueEventStream.createShipQueueEventStream(shipSignal));
        }
      } catch {
        cleanup();
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
    cancel() {
      cleanup();
    },
  });
}

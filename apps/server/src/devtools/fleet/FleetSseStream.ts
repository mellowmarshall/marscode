// oxlint-disable effecttsgo/global-timers -- Backpressure-bounded SSE stream builder for native Fleet Console updates.

const SSE_STALL_TIMEOUT_MS = 30_000;

export type FleetSseListener = (eventName: string, payload: unknown) => void;

export interface FleetSseStreamDeps {
  readonly signal: AbortSignal;
  readonly apiPath: string;
  readonly activeListeners: Set<FleetSseListener>;
  readonly passiveListeners: Set<FleetSseListener>;
  readonly onActiveStart: () => void;
  readonly onIdleStop: () => void;
  readonly readInitialSnapshot: (
    requestedPanels?: ReadonlySet<string>,
  ) => Promise<Record<string, unknown>>;
}

export function createFleetEventStream(deps: FleetSseStreamDeps): ReadableStream<Uint8Array> {
  const qIdx = deps.apiPath.indexOf("?");
  const params = new URLSearchParams(qIdx >= 0 ? deps.apiPath.slice(qIdx + 1) : "");
  const passive = params.get("passive") === "1";
  const panelsParam = params.get("panels");
  const requestedPanels = panelsParam
    ? new Set(
        panelsParam
          .split(",")
          .map((p) => p.trim())
          .filter(Boolean),
      )
    : undefined;

  const encoder = new TextEncoder();
  const bucket = passive ? deps.passiveListeners : deps.activeListeners;
  let listener: FleetSseListener | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let snapshotSent = false;
  const pendingByEvent = new Map<string, unknown>();
  const pendingActions: unknown[] = [];
  const MAX_PENDING_ACTIONS = 32;

  const clearStallTimer = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };

  const teardown = () => {
    if (closed) return;
    closed = true;
    clearStallTimer();
    pendingByEvent.clear();
    pendingActions.length = 0;
    if (listener) {
      bucket.delete(listener);
      listener = null;
    }
    deps.onIdleStop();
  };

  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const armStallTimer = () => {
    if (stallTimer || closed) return;
    stallTimer = setTimeout(() => {
      const ctrl = streamController;
      teardown();
      try {
        ctrl?.close();
      } catch {
        // already closed
      }
    }, SSE_STALL_TIMEOUT_MS);
    stallTimer.unref();
  };

  const tryEnqueue = (eventName: string, payload: unknown): boolean => {
    if (closed || !streamController) return false;
    if ((streamController.desiredSize ?? 0) <= 0) {
      armStallTimer();
      return false;
    }
    clearStallTimer();
    try {
      streamController.enqueue(
        encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`),
      );
      return true;
    } catch {
      teardown();
      return false;
    }
  };

  const queueEvent = (eventName: string, payload: unknown) => {
    if (closed) return;
    if (eventName === "action") {
      if (pendingActions.length >= MAX_PENDING_ACTIONS) pendingActions.shift();
      pendingActions.push(payload);
      return;
    }
    pendingByEvent.set(eventName, payload);
  };

  const flushPending = () => {
    if (closed || !snapshotSent) return;
    while (pendingActions.length > 0) {
      const next = pendingActions[0];
      if (!tryEnqueue("action", next)) return;
      pendingActions.shift();
    }
    for (const [eventName, payload] of pendingByEvent) {
      if (!tryEnqueue(eventName, payload)) return;
      pendingByEvent.delete(eventName);
    }
  };

  return new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        streamController = controller;
        const enqueueEvent = (eventName: string, payload: unknown) => {
          if (closed) return;
          if (!snapshotSent && eventName !== "snapshot") {
            queueEvent(eventName, payload);
            return;
          }
          if (eventName === "snapshot") {
            snapshotSent = true;
            if (!tryEnqueue("snapshot", payload)) {
              pendingByEvent.set("snapshot", payload);
              return;
            }
            flushPending();
            return;
          }
          if (!tryEnqueue(eventName, payload)) {
            queueEvent(eventName, payload);
          }
        };

        const onAbort = () => {
          teardown();
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        if (deps.signal.aborted) {
          onAbort();
          return;
        }
        deps.signal.addEventListener("abort", onAbort, { once: true });

        listener = (eventName, payload) => {
          if (eventName !== "action" && requestedPanels && !requestedPanels.has(eventName)) {
            return;
          }
          enqueueEvent(eventName, payload);
        };
        bucket.add(listener);
        if (!passive) {
          deps.onActiveStart();
        }

        void deps
          .readInitialSnapshot(requestedPanels)
          .then((snap) => {
            if (!closed) enqueueEvent("snapshot", snap);
          })
          .catch(() => {
            if (!closed && !snapshotSent) {
              snapshotSent = true;
              flushPending();
            }
          });
      },
      pull: () => {
        clearStallTimer();
        flushPending();
      },
      cancel: () => {
        teardown();
      },
    },
    { highWaterMark: 4 },
  );
}

import {
  advanceScrollSample,
  CONTINUATION_MIN_TOP_PX,
  CONTINUATION_TOP_VIEWPORTS,
  INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  makeStillSample,
  nextContinuationDirection,
  pickAutoLoadTarget,
  resolveThreadHistoryPrefetchDistance,
  THREAD_HISTORY_LOAD_START_TIMEOUT_MS,
  THREAD_HISTORY_MAX_CONSECUTIVE_AUTO_LOADS,
  THREAD_HISTORY_SETTLE_TIMEOUT_MS,
  threadHistoryAutoLoadSignature,
  type ThreadHistoryAutoLoadBoundary,
  type ThreadHistoryAutoLoadDirection,
  type ThreadHistoryAutoLoadEvent,
  type ThreadHistoryAutoLoadState,
  type ThreadHistoryAutoLoadTarget,
  type ThreadHistoryAutoLoadTransition,
  type ThreadHistoryAutoLoadViewport,
  type ThreadHistoryScrollSample,
} from "./threadHistoryScroll.ts";

function startRequesting(input: {
  readonly target: ThreadHistoryAutoLoadTarget;
  readonly direction: ThreadHistoryAutoLoadDirection;
  readonly consecutiveLoads: number;
  readonly boundary: ThreadHistoryAutoLoadBoundary;
  readonly viewport: ThreadHistoryAutoLoadViewport;
  readonly lastScroll: ThreadHistoryScrollSample | null;
}): ThreadHistoryAutoLoadTransition {
  return {
    state: {
      phase: "requesting",
      target: input.target,
      direction: input.direction,
      continueDirection: input.direction,
      consecutiveLoads: input.consecutiveLoads,
      boundarySignature: threadHistoryAutoLoadSignature(input.boundary),
      startedAtMs: input.viewport.timestampMs,
      lastScroll: input.lastScroll,
    },
    effect: { type: "load", target: input.target },
  };
}

export function transitionThreadHistoryAutoLoad(
  state: ThreadHistoryAutoLoadState,
  event: ThreadHistoryAutoLoadEvent,
): ThreadHistoryAutoLoadTransition {
  if (event.type === "reset") {
    return { state: INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, effect: null };
  }

  const { viewport, boundary } = event;
  if (viewport.viewportSize <= 0) {
    return { state, effect: null };
  }

  if (boundary.error !== null) {
    const sample = viewport.suppressed
      ? null
      : event.type === "scroll" || event.type === "layout-settled"
        ? makeStillSample(viewport)
        : state.lastScroll;
    return { state: { phase: "paused-error", lastScroll: sample }, effect: null };
  }

  if (state.phase === "paused-error") {
    const sample = viewport.suppressed
      ? null
      : event.type === "scroll" || event.type === "layout-settled"
        ? makeStillSample(viewport)
        : state.lastScroll;
    return { state: { phase: "idle", lastScroll: sample }, effect: null };
  }

  if (state.phase === "requesting") {
    const signature = threadHistoryAutoLoadSignature(boundary);
    const scrollUpdate =
      event.type === "scroll" && !viewport.suppressed
        ? advanceScrollSample(state.lastScroll, viewport)
        : null;
    const nextScroll = viewport.suppressed
      ? null
      : scrollUpdate !== null
        ? scrollUpdate.sample
        : event.type === "layout-settled"
          ? makeStillSample(viewport)
          : state.lastScroll;
    const continueDirection = nextContinuationDirection(
      state,
      event,
      scrollUpdate?.direction ?? null,
    );
    if (boundary.loading) {
      return {
        state: {
          phase: "loading",
          target: state.target,
          direction: state.direction,
          continueDirection,
          consecutiveLoads: state.consecutiveLoads,
          boundarySignature: state.boundarySignature,
          lastScroll: nextScroll,
        },
        effect: null,
      };
    }
    if (signature !== state.boundarySignature) {
      return {
        state: {
          phase: "settling",
          direction: state.direction,
          continueDirection,
          consecutiveLoads: state.consecutiveLoads,
          boundarySignature: state.boundarySignature,
          startedAtMs: viewport.timestampMs,
          lastScroll: nextScroll,
        },
        effect: null,
      };
    }
    if (viewport.timestampMs - state.startedAtMs >= THREAD_HISTORY_LOAD_START_TIMEOUT_MS) {
      const recovered: ThreadHistoryAutoLoadState = {
        phase: "idle",
        lastScroll: viewport.suppressed ? null : state.lastScroll,
      };
      return event.type === "scroll" || event.type === "intent-up"
        ? transitionThreadHistoryAutoLoad(recovered, event)
        : { state: recovered, effect: null };
    }
    return { state: { ...state, continueDirection, lastScroll: nextScroll }, effect: null };
  }

  if (state.phase === "loading") {
    const signature = threadHistoryAutoLoadSignature(boundary);
    const scrollUpdate =
      event.type === "scroll" && !viewport.suppressed
        ? advanceScrollSample(state.lastScroll, viewport)
        : null;
    const nextScroll = viewport.suppressed
      ? null
      : scrollUpdate !== null
        ? scrollUpdate.sample
        : event.type === "layout-settled"
          ? makeStillSample(viewport)
          : state.lastScroll;
    const continueDirection = nextContinuationDirection(
      state,
      event,
      scrollUpdate?.direction ?? null,
    );
    if (boundary.loading) {
      return { state: { ...state, continueDirection, lastScroll: nextScroll }, effect: null };
    }
    if (signature !== state.boundarySignature) {
      return {
        state: {
          phase: "settling",
          direction: state.direction,
          continueDirection,
          consecutiveLoads: state.consecutiveLoads,
          boundarySignature: state.boundarySignature,
          startedAtMs: viewport.timestampMs,
          lastScroll: nextScroll,
        },
        effect: null,
      };
    }
    return { state: { phase: "idle", lastScroll: nextScroll }, effect: null };
  }

  if (state.phase === "settling") {
    if (
      event.type !== "layout-settled" &&
      viewport.timestampMs - state.startedAtMs >= THREAD_HISTORY_SETTLE_TIMEOUT_MS
    ) {
      const recovered: ThreadHistoryAutoLoadState = {
        phase: "idle",
        lastScroll: viewport.suppressed ? null : state.lastScroll,
      };
      return event.type === "scroll" || event.type === "intent-up"
        ? transitionThreadHistoryAutoLoad(recovered, event)
        : { state: recovered, effect: null };
    }
    if (event.type === "scroll") {
      if (viewport.suppressed) {
        return {
          state: { ...state, continueDirection: null, lastScroll: null },
          effect: null,
        };
      }
      const { sample, direction } = advanceScrollSample(state.lastScroll, viewport);
      const continueDirection = nextContinuationDirection(state, event, direction);
      return { state: { ...state, continueDirection, lastScroll: sample }, effect: null };
    }
    if (event.type !== "layout-settled") {
      const continueDirection = nextContinuationDirection(state, event, null);
      const lastScroll = viewport.suppressed ? null : state.lastScroll;
      return {
        state:
          continueDirection === state.continueDirection && lastScroll === state.lastScroll
            ? state
            : { ...state, continueDirection, lastScroll },
        effect: null,
      };
    }
    const settledScroll = viewport.suppressed ? null : makeStillSample(viewport);
    const signature = threadHistoryAutoLoadSignature(boundary);
    if (
      viewport.suppressed ||
      boundary.loading ||
      state.continueDirection === null ||
      signature === state.boundarySignature ||
      state.consecutiveLoads >= THREAD_HISTORY_MAX_CONSECUTIVE_AUTO_LOADS
    ) {
      return { state: { phase: "idle", lastScroll: settledScroll }, effect: null };
    }
    const maxScrollOffset = Math.max(0, viewport.contentSize - viewport.viewportSize);
    const prefetchDistance = resolveThreadHistoryPrefetchDistance(
      viewport.viewportSize,
      0,
      maxScrollOffset,
    );
    const continuationTopDistance = Math.max(
      viewport.viewportSize * CONTINUATION_TOP_VIEWPORTS,
      CONTINUATION_MIN_TOP_PX,
    );
    const target = pickAutoLoadTarget({
      direction: state.continueDirection,
      viewport,
      boundary,
      prefetchDistance,
      topDistanceOverride: continuationTopDistance,
    });
    if (target === null) {
      return { state: { phase: "idle", lastScroll: settledScroll }, effect: null };
    }
    return startRequesting({
      target,
      direction: state.continueDirection,
      consecutiveLoads: state.consecutiveLoads + 1,
      boundary,
      viewport,
      lastScroll: settledScroll,
    });
  }

  // phase === "idle"
  if (viewport.suppressed) {
    return { state: { phase: "idle", lastScroll: null }, effect: null };
  }

  if (event.type === "layout-settled") {
    return {
      state: { phase: "idle", lastScroll: makeStillSample(viewport) },
      effect: null,
    };
  }

  if (event.type === "sync") {
    if (state.lastScroll === null) {
      return { state: { phase: "idle", lastScroll: makeStillSample(viewport) }, effect: null };
    }
    if (state.lastScroll.contentSize !== viewport.contentSize) {
      return { state: { phase: "idle", lastScroll: null }, effect: null };
    }
    return { state, effect: null };
  }

  if (boundary.loading) {
    const sample =
      event.type === "scroll"
        ? advanceScrollSample(state.lastScroll, viewport).sample
        : makeStillSample(viewport);
    return { state: { phase: "idle", lastScroll: sample }, effect: null };
  }

  if (event.type === "intent-up") {
    const sample = makeStillSample(viewport);
    const prefetchDistance = resolveThreadHistoryPrefetchDistance(viewport.viewportSize, 0);
    const target = pickAutoLoadTarget({
      direction: "up",
      viewport,
      boundary,
      prefetchDistance,
    });
    if (target === null) {
      return { state: { phase: "idle", lastScroll: sample }, effect: null };
    }
    return startRequesting({
      target,
      direction: "up",
      consecutiveLoads: 1,
      boundary,
      viewport,
      lastScroll: sample,
    });
  }

  // event.type === "scroll"
  const { sample, direction } = advanceScrollSample(state.lastScroll, viewport);
  if (direction === null) {
    return { state: { phase: "idle", lastScroll: sample }, effect: null };
  }
  const speed =
    direction === "up"
      ? Math.max(0, -sample.velocityPxPerSec)
      : Math.max(0, sample.velocityPxPerSec);
  const maxScrollOffset = Math.max(0, viewport.contentSize - viewport.viewportSize);
  const prefetchDistance = resolveThreadHistoryPrefetchDistance(
    viewport.viewportSize,
    speed,
    maxScrollOffset,
  );
  const target = pickAutoLoadTarget({
    direction,
    viewport,
    ...(state.lastScroll === null ? {} : { previousOffset: state.lastScroll.offset }),
    boundary,
    prefetchDistance,
  });
  if (target === null) {
    return { state: { phase: "idle", lastScroll: sample }, effect: null };
  }
  return startRequesting({
    target,
    direction,
    consecutiveLoads: 1,
    boundary,
    viewport,
    lastScroll: sample,
  });
}

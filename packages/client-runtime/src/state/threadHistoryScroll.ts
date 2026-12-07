export type ThreadHistoryAutoLoadTarget =
  | { readonly kind: "top" }
  | { readonly kind: "gap"; readonly seamItemId: string };

export type ThreadHistoryAutoLoadDirection = "up" | "down";

export interface ThreadHistoryAutoLoadGap {
  readonly seamItemId: string;
  /** Offset along the scroll axis in the same coordinate space as `scrollOffset`. */
  readonly offset: number;
}

export interface ThreadHistoryAutoLoadBoundary {
  readonly hasMoreHistory: boolean;
  readonly loading: boolean;
  readonly error: string | null;
  /** Identifier of the oldest loaded boundary item/cursor; changes on prepends, not live appends. */
  readonly leadingItemId: string | null;
  readonly gaps: ReadonlyArray<ThreadHistoryAutoLoadGap>;
}

export interface ThreadHistoryAutoLoadViewport {
  readonly scrollOffset: number;
  readonly viewportSize: number;
  readonly contentSize: number;
  readonly timestampMs: number;
  /** True during initial positioning, thread-switch restore, find navigation, or citation jumps. */
  readonly suppressed: boolean;
}

export interface ThreadHistoryScrollSample {
  readonly offset: number;
  readonly contentSize: number;
  readonly timestampMs: number;
  /** Smoothed velocity in px/s along the scroll axis (negative = up, positive = down). */
  readonly velocityPxPerSec: number;
}

export type ThreadHistoryAutoLoadState =
  | {
      readonly phase: "idle";
      readonly lastScroll: ThreadHistoryScrollSample | null;
    }
  | {
      readonly phase: "requesting";
      readonly target: ThreadHistoryAutoLoadTarget;
      readonly direction: ThreadHistoryAutoLoadDirection;
      readonly continueDirection: ThreadHistoryAutoLoadDirection | null;
      readonly consecutiveLoads: number;
      readonly boundarySignature: string;
      readonly startedAtMs: number;
      readonly lastScroll: ThreadHistoryScrollSample | null;
    }
  | {
      readonly phase: "loading";
      readonly target: ThreadHistoryAutoLoadTarget;
      readonly direction: ThreadHistoryAutoLoadDirection;
      readonly continueDirection: ThreadHistoryAutoLoadDirection | null;
      readonly consecutiveLoads: number;
      readonly boundarySignature: string;
      readonly lastScroll: ThreadHistoryScrollSample | null;
    }
  | {
      readonly phase: "settling";
      readonly direction: ThreadHistoryAutoLoadDirection;
      readonly continueDirection: ThreadHistoryAutoLoadDirection | null;
      readonly consecutiveLoads: number;
      readonly boundarySignature: string;
      readonly startedAtMs: number;
      readonly lastScroll: ThreadHistoryScrollSample | null;
    }
  | {
      readonly phase: "paused-error";
      readonly lastScroll: ThreadHistoryScrollSample | null;
    };

export type ThreadHistoryAutoLoadEvent =
  | { readonly type: "reset" }
  | {
      readonly type: "scroll";
      readonly viewport: ThreadHistoryAutoLoadViewport;
      readonly boundary: ThreadHistoryAutoLoadBoundary;
    }
  | {
      readonly type: "intent-up";
      readonly viewport: ThreadHistoryAutoLoadViewport;
      readonly boundary: ThreadHistoryAutoLoadBoundary;
    }
  | {
      readonly type: "sync";
      readonly viewport: ThreadHistoryAutoLoadViewport;
      readonly boundary: ThreadHistoryAutoLoadBoundary;
    }
  | {
      readonly type: "layout-settled";
      readonly viewport: ThreadHistoryAutoLoadViewport;
      readonly boundary: ThreadHistoryAutoLoadBoundary;
    };

export type ThreadHistoryAutoLoadEffect = {
  readonly type: "load";
  readonly target: ThreadHistoryAutoLoadTarget;
};

export interface ThreadHistoryAutoLoadTransition {
  readonly state: ThreadHistoryAutoLoadState;
  readonly effect: ThreadHistoryAutoLoadEffect | null;
}

const THREAD_HISTORY_PREFETCH_VIEWPORTS = 1.25;
const THREAD_HISTORY_MIN_PREFETCH_DISTANCE_PX = 700;
const THREAD_HISTORY_MAX_PREFETCH_VIEWPORTS = 3;
const THREAD_HISTORY_MAX_PREFETCH_DISTANCE_PX = 2_400;
const THREAD_HISTORY_MAX_SCROLL_PREFETCH_RATIO = 0.65;
const THREAD_HISTORY_VELOCITY_LOOKAHEAD_SECONDS = 0.6;
export const THREAD_HISTORY_MAX_CONSECUTIVE_AUTO_LOADS = 4;
export const THREAD_HISTORY_LOAD_START_TIMEOUT_MS = 1_500;
export const THREAD_HISTORY_SETTLE_TIMEOUT_MS = 500;

const MAX_TRACKED_VELOCITY_PX_PER_SEC = 8_000;
const VELOCITY_RESET_GAP_MS = 400;
const MIN_VELOCITY_SAMPLE_DT_MS = 8;
const SCROLL_DELTA_EPSILON_PX = 1;
const CONTENT_RESIZE_EPSILON_PX = 2;
const PREPEND_ANCHOR_TOLERANCE_PX = 4;
export const CONTINUATION_TOP_VIEWPORTS = 0.75;
export const CONTINUATION_MIN_TOP_PX = 500;

export const INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE: ThreadHistoryAutoLoadState = {
  phase: "idle",
  lastScroll: null,
};

export function threadHistoryAutoLoadSignature(boundary: ThreadHistoryAutoLoadBoundary): string {
  const gapsKey = boundary.gaps.map((gap) => gap.seamItemId).join(",");
  return `${boundary.hasMoreHistory ? 1 : 0}:${boundary.leadingItemId ?? ""}:${gapsKey}`;
}

export function resolveThreadHistoryPrefetchDistance(
  viewportSize: number,
  speedPxPerSec = 0,
  maxScrollOffset?: number,
): number {
  const rawBase = Math.max(
    viewportSize * THREAD_HISTORY_PREFETCH_VIEWPORTS,
    THREAD_HISTORY_MIN_PREFETCH_DISTANCE_PX,
  );
  const base =
    maxScrollOffset !== undefined && Number.isFinite(maxScrollOffset) && maxScrollOffset > 0
      ? Math.min(rawBase, maxScrollOffset * THREAD_HISTORY_MAX_SCROLL_PREFETCH_RATIO)
      : rawBase;
  const max = Math.max(
    viewportSize * THREAD_HISTORY_MAX_PREFETCH_VIEWPORTS,
    THREAD_HISTORY_MAX_PREFETCH_DISTANCE_PX,
  );
  const clampedSpeed = Math.max(0, Math.min(MAX_TRACKED_VELOCITY_PX_PER_SEC, speedPxPerSec));
  return Math.min(max, base + clampedSpeed * THREAD_HISTORY_VELOCITY_LOOKAHEAD_SECONDS);
}

function clampScrollOffset(viewport: ThreadHistoryAutoLoadViewport): number {
  if (viewport.contentSize > 0) {
    const maxOffset = Math.max(0, viewport.contentSize - viewport.viewportSize);
    return Math.max(0, Math.min(maxOffset, viewport.scrollOffset));
  }
  return Math.max(0, viewport.scrollOffset);
}

export function makeStillSample(
  viewport: ThreadHistoryAutoLoadViewport,
): ThreadHistoryScrollSample {
  return {
    offset: clampScrollOffset(viewport),
    contentSize: viewport.contentSize,
    timestampMs: viewport.timestampMs,
    velocityPxPerSec: 0,
  };
}

export function advanceScrollSample(
  previous: ThreadHistoryScrollSample | null,
  viewport: ThreadHistoryAutoLoadViewport,
): {
  readonly sample: ThreadHistoryScrollSample;
  readonly direction: ThreadHistoryAutoLoadDirection | null;
} {
  if (previous === null) {
    return { sample: makeStillSample(viewport), direction: null };
  }
  const clampedOffset = clampScrollOffset(viewport);
  const deltaOffset = clampedOffset - previous.offset;
  const deltaContent = viewport.contentSize - previous.contentSize;
  const contentResized = Math.abs(deltaContent) > CONTENT_RESIZE_EPSILON_PX;
  // Prepending rows with visible-content anchoring shifts scrollOffset by deltaContent;
  // ignore that programmatic adjustment so it never reads as downward user scrolling.
  if (contentResized && Math.abs(deltaOffset - deltaContent) <= PREPEND_ANCHOR_TOLERANCE_PX) {
    return { sample: makeStillSample(viewport), direction: null };
  }
  const direction: ThreadHistoryAutoLoadDirection | null =
    deltaOffset < -SCROLL_DELTA_EPSILON_PX
      ? "up"
      : deltaOffset > SCROLL_DELTA_EPSILON_PX
        ? "down"
        : null;
  const dtMs = viewport.timestampMs - previous.timestampMs;
  let velocityPxPerSec = 0;
  if (!contentResized && dtMs > 0 && dtMs <= VELOCITY_RESET_GAP_MS) {
    const instant = (deltaOffset / Math.max(dtMs, MIN_VELOCITY_SAMPLE_DT_MS)) * 1_000;
    const clamped = Math.max(
      -MAX_TRACKED_VELOCITY_PX_PER_SEC,
      Math.min(MAX_TRACKED_VELOCITY_PX_PER_SEC, instant),
    );
    velocityPxPerSec = previous.velocityPxPerSec * 0.6 + clamped * 0.4;
  }
  return {
    sample: {
      offset: clampedOffset,
      contentSize: viewport.contentSize,
      timestampMs: viewport.timestampMs,
      velocityPxPerSec,
    },
    direction,
  };
}

export function nextContinuationDirection(
  state: Extract<ThreadHistoryAutoLoadState, { phase: "requesting" | "loading" | "settling" }>,
  event: Exclude<ThreadHistoryAutoLoadEvent, { type: "reset" }>,
  scrollDirection: ThreadHistoryAutoLoadDirection | null,
): ThreadHistoryAutoLoadDirection | null {
  if (state.continueDirection === null || event.viewport.suppressed) return null;
  if (event.type === "scroll" && scrollDirection !== null && scrollDirection !== state.direction) {
    return null;
  }
  if (event.type === "intent-up" && state.direction === "down") {
    return null;
  }
  return state.continueDirection;
}

export function pickAutoLoadTarget(input: {
  readonly direction: ThreadHistoryAutoLoadDirection;
  readonly viewport: ThreadHistoryAutoLoadViewport;
  readonly previousOffset?: number;
  readonly boundary: ThreadHistoryAutoLoadBoundary;
  readonly prefetchDistance: number;
  readonly topDistanceOverride?: number;
}): ThreadHistoryAutoLoadTarget | null {
  const { direction, viewport, boundary, prefetchDistance } = input;
  const viewportTop = Math.max(0, viewport.scrollOffset);
  const viewportBottom = viewportTop + viewport.viewportSize;
  const prevTop =
    input.previousOffset === undefined ? viewportTop : Math.max(0, input.previousOffset);

  if (direction === "up") {
    const upperReach = Math.max(viewportTop, prevTop);
    let bestGap: { readonly seamItemId: string; readonly distance: number } | null = null;
    for (const gap of boundary.gaps) {
      if (!Number.isFinite(gap.offset) || gap.offset > upperReach) continue;
      const distance = Math.max(0, viewportTop - gap.offset);
      if (distance <= prefetchDistance && (bestGap === null || distance < bestGap.distance)) {
        bestGap = { seamItemId: gap.seamItemId, distance };
      }
    }
    if (bestGap !== null) {
      return { kind: "gap", seamItemId: bestGap.seamItemId };
    }
    const topThreshold = input.topDistanceOverride ?? prefetchDistance;
    if (boundary.hasMoreHistory && viewportTop <= topThreshold) {
      return { kind: "top" };
    }
    return null;
  }

  const lowerReach = Math.min(viewportTop, prevTop);
  let bestGap: { readonly seamItemId: string; readonly distance: number } | null = null;
  for (const gap of boundary.gaps) {
    if (!Number.isFinite(gap.offset) || gap.offset < lowerReach) continue;
    const distance = Math.max(0, gap.offset - viewportBottom);
    if (distance <= prefetchDistance && (bestGap === null || distance < bestGap.distance)) {
      bestGap = { seamItemId: gap.seamItemId, distance };
    }
  }
  return bestGap === null ? null : { kind: "gap", seamItemId: bestGap.seamItemId };
}

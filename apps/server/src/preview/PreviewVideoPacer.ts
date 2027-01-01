const INITIAL_BITRATE = 3_500_000;
const MIN_BITRATE = 800_000;
const MAX_BITRATE = 8_000_000;
const MAX_IN_FLIGHT_VIDEO_FRAMES = 8;
const MAX_IN_FLIGHT_KEYFRAME_LIMIT = MAX_IN_FLIGHT_VIDEO_FRAMES * 2;
const SOFT_BUFFER_BYTES = 256 * 1024;
const HARD_BUFFER_BYTES = 1024 * 1024;
const KEYFRAME_COOLDOWN_MS = 300;
const BITRATE_STEP_DOWN_COOLDOWN_MS = 1_000;
const BITRATE_STEP_UP_INTERVAL_MS = 5_000;
const HIGH_RTT_MS = 150;
const LOW_RTT_MS = 60;
const RTT_EWMA_ALPHA = 0.25;

export interface VideoPacerDecision {
  readonly decision: "send" | "drop";
  readonly requestKeyframe: boolean;
  readonly nextBitrate: number | null;
}

/**
 * GOP-safe congestion pacer for H.264/VP8 WebSocket video frames.
 * On backlog, drops deltas until the next keyframe and adapts bitrate.
 */
export const makePreviewVideoPacer = () => {
  let awaitingKeyframe = true;
  let inFlight = 0;
  let ewmaRttMs = 0;
  let hasRtt = false;
  let bitrate = INITIAL_BITRATE;
  let lastKeyframeRequestAt = Number.NEGATIVE_INFINITY;
  let lastStepDownAt = Number.NEGATIVE_INFINITY;
  let lastCongestionAt = Number.NEGATIVE_INFINITY;
  let lastBitrateReportAt = Number.NEGATIVE_INFINITY;

  const shouldRequestKeyframe = (now: number): boolean => {
    if (now - lastKeyframeRequestAt < KEYFRAME_COOLDOWN_MS) return false;
    lastKeyframeRequestAt = now;
    return true;
  };

  const maybeStepDown = (now: number): number | null => {
    if (now - lastStepDownAt < BITRATE_STEP_DOWN_COOLDOWN_MS) return null;
    if (bitrate <= MIN_BITRATE) return null;
    const next = Math.max(MIN_BITRATE, Math.round(bitrate * 0.65));
    if (next === bitrate) return null;
    bitrate = next;
    lastStepDownAt = now;
    lastBitrateReportAt = now;
    return bitrate;
  };

  return {
    onConfig: () => {
      awaitingKeyframe = true;
    },
    onPaused: () => {
      awaitingKeyframe = true;
    },
    admit: (input: {
      readonly key: boolean;
      readonly writableLength: number;
      readonly now: number;
    }): VideoPacerDecision => {
      const { key, writableLength, now } = input;
      if (awaitingKeyframe) {
        if (!key) {
          return {
            decision: "drop",
            requestKeyframe: inFlight < MAX_IN_FLIGHT_KEYFRAME_LIMIT && shouldRequestKeyframe(now),
            nextBitrate: null,
          };
        }
        if (writableLength > HARD_BUFFER_BYTES || inFlight >= MAX_IN_FLIGHT_KEYFRAME_LIMIT) {
          lastCongestionAt = now;
          return {
            decision: "drop",
            requestKeyframe: inFlight < MAX_IN_FLIGHT_KEYFRAME_LIMIT && shouldRequestKeyframe(now),
            nextBitrate: maybeStepDown(now),
          };
        }
        awaitingKeyframe = false;
        inFlight += 1;
        return { decision: "send", requestKeyframe: false, nextBitrate: null };
      }

      const congested = key
        ? writableLength > HARD_BUFFER_BYTES || inFlight >= MAX_IN_FLIGHT_KEYFRAME_LIMIT
        : writableLength > SOFT_BUFFER_BYTES || inFlight >= MAX_IN_FLIGHT_VIDEO_FRAMES;
      if (congested) {
        awaitingKeyframe = true;
        lastCongestionAt = now;
        return {
          decision: "drop",
          requestKeyframe: inFlight < MAX_IN_FLIGHT_KEYFRAME_LIMIT && shouldRequestKeyframe(now),
          nextBitrate: maybeStepDown(now),
        };
      }
      inFlight += 1;
      return { decision: "send", requestKeyframe: false, nextBitrate: null };
    },
    onAck: (
      sentAt: number,
      now: number,
    ): { readonly nextBitrate: number | null; readonly requestKeyframe: boolean } => {
      const wasAtCap = inFlight >= MAX_IN_FLIGHT_KEYFRAME_LIMIT;
      inFlight = Math.max(0, inFlight - 1);
      const requestKeyframe =
        awaitingKeyframe &&
        wasAtCap &&
        inFlight < MAX_IN_FLIGHT_KEYFRAME_LIMIT &&
        shouldRequestKeyframe(now);
      const rtt = Math.max(0, now - sentAt);
      ewmaRttMs = hasRtt ? ewmaRttMs * (1 - RTT_EWMA_ALPHA) + rtt * RTT_EWMA_ALPHA : rtt;
      hasRtt = true;
      if (ewmaRttMs > HIGH_RTT_MS) {
        lastCongestionAt = now;
        return { nextBitrate: maybeStepDown(now), requestKeyframe };
      }
      if (
        ewmaRttMs < LOW_RTT_MS &&
        inFlight <= 2 &&
        bitrate < MAX_BITRATE &&
        now - lastCongestionAt >= BITRATE_STEP_UP_INTERVAL_MS &&
        now - lastBitrateReportAt >= BITRATE_STEP_UP_INTERVAL_MS
      ) {
        bitrate = Math.min(MAX_BITRATE, Math.round(bitrate * 1.25));
        lastBitrateReportAt = now;
        return { nextBitrate: bitrate, requestKeyframe };
      }
      return { nextBitrate: null, requestKeyframe };
    },
    state: () => ({ awaitingKeyframe, inFlight, bitrate, ewmaRttMs }),
  };
};

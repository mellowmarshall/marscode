const MAX_FRAMES_IN_FLIGHT = 6;
const STALE_AFTER_MS = 60_000;
const FRAME_INTERVAL_MS = 33;
const FRAMES_TO_FAST = 2;
const FRAMES_TO_SLOW = 4;
const LATENCY_EWMA_ALPHA = 0.25;
const TRANSFER_EWMA_ALPHA = 0.35;

// Tracks link speed via probe latency and EWMA transfer time so Wi-Fi jitter spikes and
// short reading pauses do not collapse pipelining back to 1 frame per RTT.
export const makePreviewFrameWindow = () => {
  let lastAckAt = Number.NEGATIVE_INFINITY;
  let latency = Number.POSITIVE_INFINITY;
  let ewmaTransfer = Number.POSITIVE_INFINITY;
  let fast = false;
  let contrary = 0;
  const inFlight: Array<{ readonly sentAt: number; readonly probe: boolean }> = [];

  const forgetStale = (now: number) => {
    if (now - lastAckAt <= STALE_AFTER_MS) return;
    latency = Number.POSITIVE_INFINITY;
    ewmaTransfer = Number.POSITIVE_INFINITY;
    fast = false;
    contrary = 0;
  };

  return {
    /** An idle link can be measured: send an empty message and report it before the frame. */
    idle: () => inFlight.length === 0,
    fast: () => fast,
    inFlightFrames: () => inFlight.filter((sent) => !sent.probe).length,
    estimatedLatencyMs: () => latency,
    canSend: (now: number) => {
      forgetStale(now);
      if (inFlight.length === 0) return true;
      return fast && inFlight.filter((sent) => !sent.probe).length < MAX_FRAMES_IN_FLIGHT;
    },
    sent: (now: number, probe: boolean) => {
      inFlight.push({ sentAt: now, probe });
    },
    /** Which of the sent messages the viewer's ack answers. */
    acked: (now: number) => {
      const acked = inFlight.shift();
      if (acked === undefined) return undefined;
      forgetStale(now);
      lastAckAt = now;
      const roundTrip = Math.max(0, now - acked.sentAt);
      if (acked.probe) {
        latency = Number.isFinite(latency)
          ? latency * (1 - LATENCY_EWMA_ALPHA) + roundTrip * LATENCY_EWMA_ALPHA
          : roundTrip;
        return "probe" as const;
      }
      if (!Number.isFinite(latency)) return "frame" as const;
      const transfer = Math.max(0, roundTrip - latency);
      ewmaTransfer = Number.isFinite(ewmaTransfer)
        ? ewmaTransfer * (1 - TRANSFER_EWMA_ALPHA) + transfer * TRANSFER_EWMA_ALPHA
        : transfer;
      // Both entering and leaving fast mode use the EWMA transfer estimate so periodic Wi-Fi
      // jitter spikes cannot phase-lock the link out of fast mode or stall an active stream.
      const sampleIsFast = fast
        ? ewmaTransfer <= FRAME_INTERVAL_MS || transfer <= FRAME_INTERVAL_MS
        : ewmaTransfer <= FRAME_INTERVAL_MS;
      if (sampleIsFast === fast) {
        contrary = 0;
      } else {
        const threshold = fast ? FRAMES_TO_SLOW : FRAMES_TO_FAST;
        if (++contrary >= threshold) {
          fast = !fast;
          contrary = 0;
        }
      }
      return "frame" as const;
    },
  };
};

import { describe, expect, it } from "vite-plus/test";

import { makePreviewVideoPacer } from "./PreviewVideoPacer.ts";

describe("PreviewVideoPacer", () => {
  it("waits for an initial keyframe, streams healthy deltas, and drops GOP-safely on congestion", () => {
    const pacer = makePreviewVideoPacer();

    // Never sends an orphan delta before the first keyframe.
    const orphan = pacer.admit({ key: false, writableLength: 0, now: 100 });
    expect(orphan.decision).toBe("drop");
    expect(orphan.requestKeyframe).toBe(true);

    // First keyframe opens the GOP.
    expect(pacer.admit({ key: true, writableLength: 0, now: 120 })).toEqual({
      decision: "send",
      requestKeyframe: false,
      nextBitrate: null,
    });
    expect(pacer.admit({ key: false, writableLength: 16_000, now: 153 })).toEqual({
      decision: "send",
      requestKeyframe: false,
      nextBitrate: null,
    });

    // Socket buffer backlog triggers GOP-safe drop + bitrate step-down + keyframe request.
    const congested = pacer.admit({ key: false, writableLength: 400_000, now: 1_000 });
    expect(congested.decision).toBe("drop");
    expect(congested.requestKeyframe).toBe(true);
    expect(congested.nextBitrate).not.toBeNull();
    expect(congested.nextBitrate!).toBeLessThan(3_500_000);

    // Subsequent deltas are skipped even after socket buffer drains, until a keyframe arrives.
    const skipped = pacer.admit({ key: false, writableLength: 0, now: 1_033 });
    expect(skipped.decision).toBe("drop");
    expect(skipped.requestKeyframe).toBe(false); // rate-limited within 300 ms

    // Keyframe recovers playback cleanly.
    expect(pacer.admit({ key: true, writableLength: 0, now: 1_100 })).toEqual({
      decision: "send",
      requestKeyframe: false,
      nextBitrate: null,
    });
    expect(pacer.admit({ key: false, writableLength: 0, now: 1_133 }).decision).toBe("send");
  });

  it("caps in-flight unacked video frames and ramps bitrate back up when RTT recovers", () => {
    const pacer = makePreviewVideoPacer();
    expect(pacer.admit({ key: true, writableLength: 0, now: 0 }).decision).toBe("send");
    for (let i = 1; i < 8; i += 1) {
      expect(pacer.admit({ key: false, writableLength: 0, now: i * 33 }).decision).toBe("send");
    }
    // 9th unacked delta hits MAX_IN_FLIGHT_VIDEO_FRAMES and triggers step-down.
    const overflow = pacer.admit({ key: false, writableLength: 0, now: 300 });
    expect(overflow.decision).toBe("drop");
    expect(overflow.nextBitrate).not.toBeNull();
    const loweredBitrate = overflow.nextBitrate!;

    // Drain in-flight acks with low RTT (15 ms), then wait past the 5 s ramp-up cooldown.
    for (let i = 0; i < 8; i += 1) {
      pacer.onAck(i * 33, i * 33 + 15);
    }
    expect(pacer.admit({ key: true, writableLength: 0, now: 6_000 }).decision).toBe("send");
    const ramped = pacer.onAck(6_000, 6_015);
    expect(ramped.nextBitrate).not.toBeNull();
    expect(ramped.nextBitrate!).toBeGreaterThan(loweredBitrate);
  });

  it("resets to awaitingKeyframe on config change and pause", () => {
    const pacer = makePreviewVideoPacer();
    expect(pacer.admit({ key: true, writableLength: 0, now: 0 }).decision).toBe("send");
    pacer.onConfig();
    expect(pacer.admit({ key: false, writableLength: 0, now: 100 }).decision).toBe("drop");
    expect(pacer.admit({ key: true, writableLength: 0, now: 120 }).decision).toBe("send");
    pacer.onPaused();
    expect(pacer.admit({ key: false, writableLength: 0, now: 500 }).decision).toBe("drop");
  });
});

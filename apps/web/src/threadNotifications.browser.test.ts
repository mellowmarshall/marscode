import { describe, expect, it, vi } from "vite-plus/test";

import approvalUrl from "./assets/notification-approval.mp3";

describe("threadNotifications in Chromium", () => {
  it("decodes the bundled approval chime asset via real Web Audio in Chromium", async () => {
    const response = await fetch(approvalUrl);
    expect(response.ok).toBe(true);
    const bytes = await response.arrayBuffer();
    expect(bytes.byteLength).toBeGreaterThan(1_000);

    const context = new AudioContext();
    try {
      const decoded = await context.decodeAudioData(bytes);
      expect(decoded.duration).toBeGreaterThan(0.5);
      expect(decoded.numberOfChannels).toBeGreaterThanOrEqual(1);
    } finally {
      await context.close();
    }
  });

  it("plays the HTMLAudioElement fallback before unlock without constructing AudioContext", async () => {
    const playedSrcs: string[] = [];
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      playedSrcs.push(this.src);
      return Promise.resolve();
    });
    const OrigAudioContext = globalThis.AudioContext;
    let constructed = 0;
    const TrackedAudioContext = new Proxy(OrigAudioContext, {
      construct(target, args, newTarget) {
        constructed += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
    vi.stubGlobal("AudioContext", TrackedAudioContext);
    try {
      const { playNotificationSound } = await import("./threadNotifications");
      await playNotificationSound("input", () => true);
      expect(constructed).toBe(0);
      expect(playedSrcs).toHaveLength(1);
      expect(playedSrcs[0]).toContain("notification-input");
    } finally {
      playSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("times out a hanging suspended AudioContext.resume(), falls back to HTMLAudioElement, and skips stale playback when resume later resolves", async () => {
    const playedSrcs: string[] = [];
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      playedSrcs.push(this.src);
      return Promise.resolve();
    });

    const createdContexts: AudioContext[] = [];
    const pendingResumeResolvers: Array<() => void> = [];
    let bufferSourcesCreated = 0;
    const OrigAudioContext = globalThis.AudioContext;
    const TrackedAudioContext = new Proxy(OrigAudioContext, {
      construct(target, args, newTarget) {
        const ctx = Reflect.construct(target, args, newTarget) as AudioContext;
        createdContexts.push(ctx);
        Object.defineProperty(ctx, "state", {
          configurable: true,
          get: () => "suspended",
        });
        ctx.resume = () =>
          new Promise<void>((resolve) => {
            pendingResumeResolvers.push(resolve);
          });
        const origCreateBufferSource = ctx.createBufferSource.bind(ctx);
        ctx.createBufferSource = () => {
          bufferSourcesCreated += 1;
          return origCreateBufferSource();
        };
        return ctx;
      },
    });
    vi.stubGlobal("AudioContext", TrackedAudioContext);
    try {
      const { unlockNotificationAudio, playNotificationSound } =
        await import("./threadNotifications");
      unlockNotificationAudio();
      expect(createdContexts).toHaveLength(1);

      await playNotificationSound("approval", () => true);

      expect(playedSrcs).toHaveLength(1);
      expect(playedSrcs[0]).toContain("notification-approval");
      expect(bufferSourcesCreated).toBe(0);

      // Simulate user gesture later resolving the queued resume() promises.
      for (const resolve of pendingResumeResolvers) resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(bufferSourcesCreated).toBe(0);
    } finally {
      playSpy.mockRestore();
      vi.unstubAllGlobals();
      await Promise.all(createdContexts.map((ctx) => ctx.close().catch(() => undefined)));
    }
  });
});

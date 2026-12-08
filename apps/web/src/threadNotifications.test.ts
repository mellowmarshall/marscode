import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = {
  constructed: 0,
  currentTime: 0,
  started: 0,
  resumed: 0,
  initialState: "running" as "running" | "suspended",
  hangResume: false,
  lastInstance: null as FakeAudioContext | null,
  pendingResumeResolvers: [] as Array<() => void>,
};

class FakeAudioContext {
  state = audio.initialState;
  destination = {};
  constructor() {
    audio.constructed += 1;
    audio.lastInstance = this;
  }
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    audio.resumed += 1;
    if (audio.hangResume) {
      return new Promise<void>((resolve) => {
        audio.pendingResumeResolvers.push(() => {
          this.state = "running";
          resolve();
        });
      });
    }
    this.state = "running";
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return {
      buffer: null,
      connect() {},
      start() {
        audio.started += 1;
      },
    };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.constructed = 0;
  audio.currentTime = 0;
  audio.started = 0;
  audio.resumed = 0;
  audio.initialState = "running";
  audio.hangResume = false;
  audio.lastInstance = null;
  audio.pendingResumeResolvers = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playNotificationSound", () => {
  it("preloads all three sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(3);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    await playNotificationSound("approval", () => true);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(audio.started).toBe(3);
  });

  it("retries failed preloads on an alert rather than every gesture", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(3);

    unlockNotificationAudio();
    expect(fetch).toHaveBeenCalledTimes(3);

    vi.mocked(fetch).mockResolvedValue(new Response(new ArrayBuffer(0)));
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(audio.started).toBe(1);
  });

  it("plays one sound for threads that complete together", async () => {
    const { playNotificationSound } = await loadUnlocked();

    await Promise.all(
      Array.from({ length: 4 }, () => playNotificationSound("completion", () => true)),
    );

    expect(audio.started).toBe(1);
  });

  it("still plays an input alert over a completion sound", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);

    await playNotificationSound("input", () => true);

    expect(audio.started).toBe(2);
  });

  it("still plays an approval chime over completion and input sounds", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);

    await playNotificationSound("approval", () => true);

    expect(audio.started).toBe(3);
  });

  it("uses HTMLAudioElement fallback directly before unlock without creating an AudioContext", async () => {
    const fallbackPlayed: string[] = [];
    class FakeAudio {
      preload = "";
      currentTime = 0;
      private readonly src: string;
      constructor(src: string) {
        this.src = src;
      }
      play() {
        fallbackPlayed.push(this.src);
        return Promise.resolve();
      }
    }
    vi.stubGlobal("Audio", FakeAudio);
    const { playNotificationSound } = await import("./threadNotifications");

    await playNotificationSound("approval", () => true);
    // Burst coalescing avoids overlapping fallback chimes.
    await playNotificationSound("approval", () => true);

    expect(audio.constructed).toBe(0);
    expect(audio.started).toBe(0);
    expect(fallbackPlayed).toHaveLength(1);
  });

  it("resumes a previously unlocked suspended AudioContext for background alerts", async () => {
    const { playNotificationSound } = await loadUnlocked();
    // Simulate OS/tab re-suspending an already-unlocked AudioContext in the background.
    audio.lastInstance!.state = "suspended";
    audio.resumed = 0;

    await playNotificationSound("approval", () => true);

    expect(audio.resumed).toBe(1);
    expect(audio.started).toBe(1);
  });

  it("times out a hanging AudioContext.resume() in background, falls back to HTMLAudioElement, and never plays stale chimes on later unlock", async () => {
    vi.useFakeTimers();
    try {
      audio.initialState = "suspended";
      audio.hangResume = true;
      const fallbackPlayed: string[] = [];
      class FakeAudio {
        preload = "";
        currentTime = 0;
        private readonly src: string;
        constructor(src: string) {
          this.src = src;
        }
        play() {
          fallbackPlayed.push(this.src);
          return Promise.resolve();
        }
      }
      vi.stubGlobal("Audio", FakeAudio);
      const { playNotificationSound } = await loadUnlocked();

      const playPromise = playNotificationSound("approval", () => true);
      await vi.advanceTimersByTimeAsync(350);
      await playPromise;

      expect(audio.started).toBe(0);
      expect(fallbackPlayed).toHaveLength(1);

      // Simulate user clicking minutes later, resolving the old queued resume() promises.
      for (const resolve of audio.pendingResumeResolvers) resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(audio.started).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the slot free when a sound is turned off before it plays", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => false);

    await playNotificationSound("completion", () => true);

    expect(audio.started).toBe(1);
  });
});

// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- Manages async Playwright/Electron video encoder lifecycle outside Effect.
import type { PreviewVideoCodecName, PreviewVideoConfig } from "@t3tools/shared/previewVideoWire";
import * as NodeCrypto from "node:crypto";
import type { Page } from "playwright-core";

import {
  createPreviewVideoTranscoder,
  type PreviewVideoTranscoder,
} from "./PreviewVideoTranscoder.ts";

const DEFAULT_STARTUP_TIMEOUT_MS = 4_000;
const DEFAULT_DISPLAY_FIRST_FRAME_TIMEOUT_MS = 3_500;
const KEYFRAME_REQUEST_COOLDOWN_MS = 200;

export interface PreviewViewerVideoBridgeCallbacks {
  readonly onConfig: (config: PreviewVideoConfig) => void;
  readonly onPacket: (packet: Uint8Array) => void;
  readonly onFallback: (reason: string) => void;
}

export interface PreviewViewerVideoBridge {
  /** True while video streaming is starting, running, or paused and has not fallen back or closed. */
  readonly active: () => boolean;
  readonly mode: "display" | "frames";
  readonly pushJpegFrame: (jpeg: Uint8Array) => boolean;
  readonly requestKeyframe: () => void;
  readonly setBitrate: (bitrate: number) => void;
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => void;
  readonly setPaused: (paused: boolean) => void;
  readonly disable: (reason: string) => void;
  readonly close: () => Promise<void>;
}

/**
 * Coordinates one viewer's WebCodecs video stream ("display" GPU capture or "frames" transcode)
 * with pause-aware resource teardown so paused viewers hold no desktop capture or encoder page,
 * falling back cleanly to JPEG once on any startup error, timeout, or crash.
 */
export function createPreviewViewerVideoBridge(input: {
  readonly mode: "display" | "frames";
  readonly codecs: ReadonlyArray<PreviewVideoCodecName>;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly paused: boolean;
  readonly startupTimeoutMs?: number;
  readonly displayFirstFrameTimeoutMs?: number;
  readonly startDesktop?: (
    streamId: string,
    encoderUrl: string,
    onFailed: (reason: string) => void,
  ) => () => Promise<void>;
  readonly openScratchPage?: () => Promise<Page>;
  readonly callbacks: PreviewViewerVideoBridgeCallbacks;
}): PreviewViewerVideoBridge {
  const startupTimeoutMs = input.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const firstFrameTimeoutMs =
    input.displayFirstFrameTimeoutMs ?? DEFAULT_DISPLAY_FIRST_FRAME_TIMEOUT_MS;

  let closed = false;
  let fellBack = false;
  let paused = input.paused;
  let sessionEpoch = 0;
  let maxGenerationSeen = 0;
  let maxWidth = Math.max(2, Math.round(input.maxWidth));
  let maxHeight = Math.max(2, Math.round(input.maxHeight));
  let pendingBitrate: number | null = null;
  let pendingJpeg: Uint8Array | null = null;
  let encoderReady = false;
  let receivedFirstPacket = false;
  let lastKeyframeAt = Number.NEGATIVE_INFINITY;
  let firstFrameTimer: ReturnType<typeof setTimeout> | null = null;

  let transcoder: PreviewVideoTranscoder | null = null;
  let scratchPage: Page | null = null;
  let stopDesktop: (() => Promise<void>) | null = null;
  let inFlightSetup: Promise<void> | null = null;
  let lastTeardown: Promise<void> = Promise.resolve();

  const clearFirstFrameTimer = () => {
    if (firstFrameTimer !== null) {
      clearTimeout(firstFrameTimer);
      firstFrameTimer = null;
    }
  };

  const armFirstFrameWatchdog = (epoch: number) => {
    if (
      closed ||
      fellBack ||
      paused ||
      epoch !== sessionEpoch ||
      receivedFirstPacket ||
      !encoderReady ||
      input.mode !== "display" ||
      firstFrameTimer !== null
    ) {
      return;
    }
    firstFrameTimer = setTimeout(() => {
      firstFrameTimer = null;
      if (!closed && !fellBack && !paused && epoch === sessionEpoch && !receivedFirstPacket) {
        triggerFallback("desktop video stream produced no initial frame");
      }
    }, firstFrameTimeoutMs);
  };

  const closeActiveHandles = (): Promise<void> => {
    clearFirstFrameTimer();
    pendingJpeg = null;
    encoderReady = false;
    receivedFirstPacket = false;
    const currentStopDesktop = stopDesktop;
    const currentScratchPage = scratchPage;
    const currentTranscoder = transcoder;
    stopDesktop = null;
    scratchPage = null;
    transcoder = null;
    return Promise.allSettled([
      currentStopDesktop?.() ?? Promise.resolve(),
      currentScratchPage?.close() ?? Promise.resolve(),
      currentTranscoder?.close() ?? Promise.resolve(),
    ]).then(() => undefined);
  };

  const teardownSession = (): Promise<void> => {
    sessionEpoch += 1;
    const setupToWait = inFlightSetup;
    const run = async () => {
      await closeActiveHandles();
      if (setupToWait !== null) {
        await setupToWait.catch(() => undefined);
      }
      await closeActiveHandles();
    };
    lastTeardown = lastTeardown.then(run, run);
    return lastTeardown;
  };

  const triggerFallback = (reason: string) => {
    if (closed || fellBack) return;
    fellBack = true;
    void teardownSession();
    input.callbacks.onFallback(reason);
  };

  const syncReadyState = (
    readyTranscoder: PreviewVideoTranscoder,
    initialWidth: number,
    initialHeight: number,
  ) => {
    if (maxWidth !== initialWidth || maxHeight !== initialHeight) {
      readyTranscoder.setFrameCap(maxWidth, maxHeight);
    }
    if (pendingBitrate !== null) {
      readyTranscoder.setBitrate(pendingBitrate);
    }
    if (pendingJpeg !== null && input.mode === "frames" && !paused) {
      const queued = pendingJpeg;
      pendingJpeg = null;
      readyTranscoder.pushJpegFrame(queued);
    }
  };

  const startSession = () => {
    if (closed || fellBack || paused) return;
    const epoch = ++sessionEpoch;
    const initialWidth = maxWidth;
    const initialHeight = maxHeight;
    const generationStart = maxGenerationSeen;
    const previousTeardown = lastTeardown;

    let setupResolve: (() => void) | null = null;
    const setupDone = new Promise<void>((resolve) => {
      setupResolve = resolve;
    });
    inFlightSetup = setupDone;
    const markSetupDone = () => {
      if (inFlightSetup === setupDone) inFlightSetup = null;
      setupResolve?.();
      setupResolve = null;
    };

    void (async () => {
      try {
        await previousTeardown.catch(() => undefined);
        if (closed || fellBack || paused || epoch !== sessionEpoch) {
          markSetupDone();
          return;
        }
        const created = await createPreviewVideoTranscoder({
          mode: input.mode,
          codecs: input.codecs,
          maxWidth: initialWidth,
          maxHeight: initialHeight,
          generationStart,
          startupTimeoutMs,
          callbacks: {
            onReady: () => {
              if (closed || fellBack || paused || epoch !== sessionEpoch) return;
              encoderReady = true;
              syncReadyState(created, initialWidth, initialHeight);
              armFirstFrameWatchdog(epoch);
            },
            onConfig: (config) => {
              if (closed || fellBack || paused || epoch !== sessionEpoch) return;
              maxGenerationSeen = Math.max(maxGenerationSeen, config.generation);
              input.callbacks.onConfig(config);
            },
            onPacket: (packet) => {
              if (closed || fellBack || paused || epoch !== sessionEpoch) return;
              if (!receivedFirstPacket) {
                receivedFirstPacket = true;
                clearFirstFrameTimer();
              }
              input.callbacks.onPacket(packet);
            },
            onFallback: (reason) => {
              if (epoch !== sessionEpoch) return;
              triggerFallback(reason);
            },
          },
        });
        if (closed || fellBack || paused || epoch !== sessionEpoch) {
          await created.close().catch(() => undefined);
          markSetupDone();
          return;
        }
        transcoder = created;
        if (pendingJpeg !== null && input.mode === "frames" && !paused) {
          const queued = pendingJpeg;
          pendingJpeg = null;
          created.pushJpegFrame(queued);
        }

        if (input.mode === "display") {
          if (!input.startDesktop) {
            markSetupDone();
            triggerFallback("desktop video capture is unavailable");
            return;
          }
          const streamId = NodeCrypto.randomUUID();
          const stop = input.startDesktop(streamId, created.encoderUrl, (reason) => {
            if (epoch !== sessionEpoch) return;
            triggerFallback(reason);
          });
          if (closed || fellBack || paused || epoch !== sessionEpoch) {
            await stop().catch(() => undefined);
            markSetupDone();
            return;
          }
          stopDesktop = stop;
          markSetupDone();
          return;
        }

        if (!input.openScratchPage) {
          markSetupDone();
          triggerFallback("headless scratch page is unavailable");
          return;
        }
        const page = await input.openScratchPage();
        if (closed || fellBack || paused || epoch !== sessionEpoch) {
          await page.close().catch(() => undefined);
          markSetupDone();
          return;
        }
        scratchPage = page;
        markSetupDone();
        page.once("crash", () => {
          if (epoch === sessionEpoch) triggerFallback("video encoder page crashed");
        });
        page.once("close", () => {
          if (epoch === sessionEpoch) triggerFallback("video encoder page closed");
        });
        await page.goto(created.encoderUrl, {
          waitUntil: "domcontentloaded",
          timeout: startupTimeoutMs,
        });
      } catch (cause) {
        markSetupDone();
        if (epoch === sessionEpoch) {
          triggerFallback(cause instanceof Error ? cause.message : String(cause));
        }
      }
    })();
  };

  if (!paused) {
    startSession();
  }

  return {
    active: () => !closed && !fellBack,
    mode: input.mode,
    pushJpegFrame: (jpeg) => {
      if (closed || fellBack || input.mode !== "frames" || paused) return false;
      if (transcoder === null) {
        pendingJpeg = jpeg;
        return true;
      }
      return transcoder.pushJpegFrame(jpeg);
    },
    requestKeyframe: () => {
      if (closed || fellBack || paused) return;
      const now = Date.now();
      if (now - lastKeyframeAt < KEYFRAME_REQUEST_COOLDOWN_MS) return;
      lastKeyframeAt = now;
      transcoder?.requestKeyframe();
    },
    setBitrate: (bitrate) => {
      if (closed || fellBack) return;
      pendingBitrate = bitrate;
      transcoder?.setBitrate(bitrate);
    },
    setFrameCap: (nextWidth, nextHeight) => {
      if (closed || fellBack) return;
      maxWidth = Math.max(2, Math.round(nextWidth));
      maxHeight = Math.max(2, Math.round(nextHeight));
      transcoder?.setFrameCap(maxWidth, maxHeight);
    },
    setPaused: (nextPaused) => {
      if (closed || fellBack || paused === nextPaused) return;
      paused = nextPaused;
      if (paused) {
        void teardownSession();
      } else {
        lastKeyframeAt = Number.NEGATIVE_INFINITY;
        startSession();
      }
    },
    disable: (reason) => {
      triggerFallback(reason);
    },
    close: async () => {
      if (closed) {
        await lastTeardown;
        return;
      }
      closed = true;
      await teardownSession();
    },
  };
}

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
  /** True while video streaming is starting or running and has not fallen back or closed. */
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
 * and falls back cleanly to JPEG once on any startup error, timeout, or crash.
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
  let maxWidth = Math.max(2, Math.round(input.maxWidth));
  let maxHeight = Math.max(2, Math.round(input.maxHeight));
  let initialWidth = maxWidth;
  let initialHeight = maxHeight;
  let pendingBitrate: number | null = null;
  let pendingJpeg: Uint8Array | null = null;
  let encoderReady = false;
  let receivedFirstPacket = false;
  let lastKeyframeAt = Number.NEGATIVE_INFINITY;
  let firstFrameTimer: ReturnType<typeof setTimeout> | null = null;

  let transcoder: PreviewVideoTranscoder | null = null;
  let scratchPage: Page | null = null;
  let stopDesktop: (() => Promise<void>) | null = null;
  let teardownPromise: Promise<void> | null = null;

  const clearFirstFrameTimer = () => {
    if (firstFrameTimer !== null) {
      clearTimeout(firstFrameTimer);
      firstFrameTimer = null;
    }
  };

  const armFirstFrameWatchdog = () => {
    if (
      closed ||
      fellBack ||
      paused ||
      receivedFirstPacket ||
      !encoderReady ||
      input.mode !== "display" ||
      firstFrameTimer !== null
    ) {
      return;
    }
    firstFrameTimer = setTimeout(() => {
      firstFrameTimer = null;
      if (!closed && !fellBack && !paused && !receivedFirstPacket) {
        triggerFallback("desktop video stream produced no initial frame");
      }
    }, firstFrameTimeoutMs);
  };

  const teardownResources = (): Promise<void> => {
    if (teardownPromise !== null) return teardownPromise;
    clearFirstFrameTimer();
    pendingJpeg = null;
    const currentStopDesktop = stopDesktop;
    const currentScratchPage = scratchPage;
    const currentTranscoder = transcoder;
    stopDesktop = null;
    scratchPage = null;
    transcoder = null;
    teardownPromise = Promise.allSettled([
      currentStopDesktop?.() ?? Promise.resolve(),
      currentScratchPage?.close() ?? Promise.resolve(),
      currentTranscoder?.close() ?? Promise.resolve(),
    ]).then(() => undefined);
    return teardownPromise;
  };

  const triggerFallback = (reason: string) => {
    if (closed || fellBack) return;
    fellBack = true;
    void teardownResources();
    input.callbacks.onFallback(reason);
  };

  const syncReadyState = (readyTranscoder: PreviewVideoTranscoder) => {
    if (paused) readyTranscoder.setPaused(true);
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

  void (async () => {
    try {
      const created = await createPreviewVideoTranscoder({
        mode: input.mode,
        codecs: input.codecs,
        maxWidth,
        maxHeight,
        startupTimeoutMs,
        callbacks: {
          onReady: () => {
            if (closed || fellBack) return;
            encoderReady = true;
            syncReadyState(created);
            armFirstFrameWatchdog();
          },
          onConfig: (config) => {
            if (closed || fellBack) return;
            input.callbacks.onConfig(config);
          },
          onPacket: (packet) => {
            if (closed || fellBack) return;
            if (!receivedFirstPacket) {
              receivedFirstPacket = true;
              clearFirstFrameTimer();
            }
            input.callbacks.onPacket(packet);
          },
          onFallback: (reason) => {
            triggerFallback(reason);
          },
        },
      });
      if (closed || fellBack) {
        await created.close().catch(() => undefined);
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
          triggerFallback("desktop video capture is unavailable");
          return;
        }
        const streamId = NodeCrypto.randomUUID();
        const stop = input.startDesktop(streamId, created.encoderUrl, (reason) => {
          triggerFallback(reason);
        });
        if (closed || fellBack) {
          await stop().catch(() => undefined);
          return;
        }
        stopDesktop = stop;
        return;
      }

      if (!input.openScratchPage) {
        triggerFallback("headless scratch page is unavailable");
        return;
      }
      const page = await input.openScratchPage();
      if (closed || fellBack) {
        await page.close().catch(() => undefined);
        return;
      }
      scratchPage = page;
      page.once("crash", () => triggerFallback("video encoder page crashed"));
      page.once("close", () => triggerFallback("video encoder page closed"));
      await page.goto(created.encoderUrl, {
        waitUntil: "domcontentloaded",
        timeout: startupTimeoutMs,
      });
    } catch (cause) {
      triggerFallback(cause instanceof Error ? cause.message : String(cause));
    }
  })();

  return {
    active: () => !closed && !fellBack,
    mode: input.mode,
    pushJpegFrame: (jpeg) => {
      if (closed || fellBack || input.mode !== "frames" || paused) return false;
      if (transcoder === null) {
        pendingJpeg = jpeg;
        return true;
      }
      transcoder.pushJpegFrame(jpeg);
      return true;
    },
    requestKeyframe: () => {
      if (closed || fellBack) return;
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
        pendingJpeg = null;
        clearFirstFrameTimer();
      } else {
        lastKeyframeAt = Number.NEGATIVE_INFINITY;
        armFirstFrameWatchdog();
      }
      transcoder?.setPaused(paused);
    },
    disable: (reason) => {
      triggerFallback(reason);
    },
    close: async () => {
      if (closed) {
        await teardownPromise;
        return;
      }
      closed = true;
      await teardownResources();
    },
  };
}

import { describe, expect, it, vi } from "vite-plus/test";
import type { Page } from "playwright-core";

import { createPreviewViewerVideoBridge } from "./PreviewViewerVideoBridge.ts";

describe("PreviewViewerVideoBridge", () => {
  it("falls back cleanly once when desktop video capture reports a failure", async () => {
    const fallbacks: string[] = [];
    const stopped = vi.fn(async () => undefined);
    let reportDesktopFailure: ((reason: string) => void) | null = null;
    const started = Promise.withResolvers<string>();

    const bridge = createPreviewViewerVideoBridge({
      mode: "display",
      codecs: ["h264"],
      maxWidth: 1280,
      maxHeight: 800,
      paused: false,
      startupTimeoutMs: 5_000,
      startDesktop: (_streamId, encoderUrl, onFailed) => {
        reportDesktopFailure = onFailed;
        started.resolve(encoderUrl);
        return stopped;
      },
      callbacks: {
        onConfig: () => undefined,
        onPacket: () => undefined,
        onFallback: (reason) => fallbacks.push(reason),
      },
    });

    const url = await started.promise;
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect(bridge.active()).toBe(true);

    reportDesktopFailure!("desktop capture permission denied");
    reportDesktopFailure!("duplicate failure should be ignored");

    await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
    expect(bridge.active()).toBe(false);
    expect(fallbacks).toEqual(["desktop capture permission denied"]);
    await bridge.close();
  });

  it("falls back cleanly when opening a headless scratch page fails", async () => {
    const fallbacks: string[] = [];
    const bridge = createPreviewViewerVideoBridge({
      mode: "frames",
      codecs: ["h264", "vp8"],
      maxWidth: 1280,
      maxHeight: 800,
      paused: false,
      openScratchPage: async () => {
        throw new Error("no headless chromium available");
      },
      callbacks: {
        onConfig: () => undefined,
        onPacket: () => undefined,
        onFallback: (reason) => fallbacks.push(reason),
      },
    });

    await vi.waitFor(() => expect(fallbacks).toHaveLength(1));
    expect(fallbacks[0]).toContain("no headless chromium available");
    expect(bridge.active()).toBe(false);
    expect(bridge.pushJpegFrame(new Uint8Array([0xff, 0xd8]))).toBe(false);
    await bridge.close();
  });

  it("closes scratch page and tears down without firing fallback when closed explicitly", async () => {
    const fallbacks: string[] = [];
    const closePage = vi.fn(async () => undefined);
    const gotoCalled = Promise.withResolvers<void>();
    const fakePage = {
      once: vi.fn(),
      goto: vi.fn(async () => {
        gotoCalled.resolve();
        await new Promise(() => undefined);
      }),
      close: closePage,
    } as unknown as Page;

    const bridge = createPreviewViewerVideoBridge({
      mode: "frames",
      codecs: ["h264"],
      maxWidth: 1280,
      maxHeight: 800,
      paused: false,
      openScratchPage: async () => fakePage,
      callbacks: {
        onConfig: () => undefined,
        onPacket: () => undefined,
        onFallback: (reason) => fallbacks.push(reason),
      },
    });

    await gotoCalled.promise;
    await bridge.close();
    expect(closePage).toHaveBeenCalledTimes(1);
    expect(fallbacks).toEqual([]);
    expect(bridge.active()).toBe(false);
  });

  it("defers desktop capture while paused, tears down on pause, and restarts on resume", async () => {
    const startedUrls: string[] = [];
    const stopped = vi.fn(async () => undefined);
    const fallbacks: string[] = [];
    const bridge = createPreviewViewerVideoBridge({
      mode: "display",
      codecs: ["h264"],
      maxWidth: 1280,
      maxHeight: 800,
      paused: true,
      startDesktop: (_streamId, encoderUrl) => {
        startedUrls.push(encoderUrl);
        return stopped;
      },
      callbacks: {
        onConfig: () => undefined,
        onPacket: () => undefined,
        onFallback: (reason) => fallbacks.push(reason),
      },
    });

    // While attached paused, no desktop capture starts.
    await Promise.resolve();
    await Promise.resolve();
    expect(startedUrls).toHaveLength(0);
    expect(bridge.active()).toBe(true);

    // Unpausing starts desktop capture; pausing tears it down without firing fallback.
    bridge.setPaused(false);
    await vi.waitFor(() => expect(startedUrls).toHaveLength(1));
    bridge.setPaused(true);
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
    expect(fallbacks).toEqual([]);
    expect(bridge.active()).toBe(true);

    // Resuming starts a fresh capture session cleanly.
    bridge.setPaused(false);
    await vi.waitFor(() => expect(startedUrls).toHaveLength(2));
    await bridge.close();
    expect(stopped).toHaveBeenCalledTimes(2);
    expect(fallbacks).toEqual([]);
  });

  it("waits for an in-flight openScratchPage() to settle and closes the page during close()", async () => {
    const openStarted = Promise.withResolvers<void>();
    const releaseOpen = Promise.withResolvers<Page>();
    const closePage = vi.fn(async () => undefined);
    const fakePage = {
      once: vi.fn(),
      goto: vi.fn(async () => undefined),
      close: closePage,
    } as unknown as Page;

    const bridge = createPreviewViewerVideoBridge({
      mode: "frames",
      codecs: ["h264"],
      maxWidth: 1280,
      maxHeight: 800,
      paused: false,
      openScratchPage: async () => {
        openStarted.resolve();
        return releaseOpen.promise;
      },
      callbacks: {
        onConfig: () => undefined,
        onPacket: () => undefined,
        onFallback: () => undefined,
      },
    });

    await openStarted.promise;
    let closeResolved = false;
    const closing = bridge.close().then(() => {
      closeResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(closeResolved).toBe(false);

    releaseOpen.resolve(fakePage);
    await closing;
    expect(closeResolved).toBe(true);
    expect(closePage).toHaveBeenCalledTimes(1);
  });
});

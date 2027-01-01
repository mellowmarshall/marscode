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
});

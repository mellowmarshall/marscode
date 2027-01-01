import {
  decodePreviewVideoFrame,
  PREVIEW_VIDEO_CODEC_ID_H264,
  type PreviewVideoConfig,
} from "@t3tools/shared/previewVideoWire";
import { chromium } from "playwright-core";
import { describe, expect, it } from "vite-plus/test";

import { createPreviewVideoTranscoder } from "./PreviewVideoTranscoder.ts";

function createAsyncQueue<T>() {
  const buffered: T[] = [];
  const waiters: Array<(value: T) => void> = [];
  return {
    push: (value: T) => {
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else buffered.push(value);
    },
    take: (): Promise<T> => {
      if (buffered.length > 0) return Promise.resolve(buffered.shift()!);
      return new Promise<T>((resolve) => {
        waiters.push(resolve);
      });
    },
  };
}

describe("PreviewVideoTranscoder live Chromium WebCodecs E2E", () => {
  it("encodes real browser JPEGs into H.264 Annex-B T3V1 packets and decodes onto a live canvas with >2x bandwidth savings", async () => {
    const browser = await chromium.launch({
      headless: true,
      args: ["--disable-gpu"],
    });
    try {
      const sourcePage = await browser.newPage({ viewport: { width: 640, height: 360 } });
      const encoderPage = await browser.newPage();
      const viewerPage = await browser.newPage({ viewport: { width: 640, height: 360 } });

      // Generate 12 realistic scrolling JPEG frames from a real Chromium page.
      await sourcePage.setContent(`
        <!doctype html>
        <body style="margin:0;background:#101420;color:#f5f7ff;font:16px monospace">
          <div id="banner" style="height:120px;background:#e02020;display:flex;align-items:center;justify-content:center;font-size:32px">RED HEADER</div>
          <div style="height:1200px;padding:16px;background:linear-gradient(#1b2436,#0c1018)">
            ${Array.from({ length: 40 }, (_, i) => `<p>Row ${i}: live browser streaming benchmark text content.</p>`).join("")}
          </div>
        </body>
      `);
      const sourceJpegs: Uint8Array[] = [];
      for (let i = 0; i < 12; i += 1) {
        await sourcePage.evaluate(`scrollTo(0, ${i * 18})`);
        const shot = await sourcePage.screenshot({ type: "jpeg", quality: 75 });
        sourceJpegs.push(new Uint8Array(shot));
      }
      const totalJpegBytes = sourceJpegs.reduce((sum, buf) => sum + buf.byteLength, 0);

      const configQueue = createAsyncQueue<PreviewVideoConfig>();
      const packetQueue = createAsyncQueue<Uint8Array>();
      const configs: PreviewVideoConfig[] = [];
      const packets: Uint8Array[] = [];
      const fallbacks: string[] = [];
      const ready = Promise.withResolvers<void>();

      const transcoder = await createPreviewVideoTranscoder({
        mode: "frames",
        codecs: ["h264", "vp8"],
        maxWidth: 640,
        maxHeight: 360,
        startupTimeoutMs: 10_000,
        callbacks: {
          onReady: () => ready.resolve(),
          onConfig: (config) => {
            configs.push(config);
            configQueue.push(config);
          },
          onPacket: (packet) => {
            packets.push(packet);
            packetQueue.push(packet);
          },
          onFallback: (reason) => fallbacks.push(reason),
        },
      });

      try {
        // Before the real encoder connects, verify missing/wrong Origin WS upgrades are rejected.
        const parsedEncoder = new URL(transcoder.encoderUrl);
        const wsPath = parsedEncoder.searchParams.get("ws")!;
        const badOriginRejected = await new Promise<boolean>((resolve) => {
          const probeWs = new WebSocket(`ws://${parsedEncoder.host}${wsPath}`);
          probeWs.addEventListener("open", () => {
            probeWs.close();
            resolve(false);
          });
          probeWs.addEventListener("error", () => resolve(true));
          probeWs.addEventListener("close", () => resolve(true));
        });
        expect(badOriginRejected).toBe(true);

        const navRes = await encoderPage.goto(transcoder.encoderUrl, {
          waitUntil: "domcontentloaded",
        });
        expect(navRes?.status()).toBe(200);
        expect(navRes?.headers()["content-security-policy"]).toContain("default-src 'none'");
        expect(navRes?.headers()["content-security-policy"]).toContain("script-src 'self'");
        await ready.promise;

        for (const jpeg of sourceJpegs) {
          expect(transcoder.pushJpegFrame(jpeg)).toBe(true);
          await packetQueue.take();
        }
        const initialConfig = await configQueue.take();

        expect(fallbacks).toEqual([]);
        expect(initialConfig.codec).toMatch(/^avc1\./);
        expect(initialConfig.width).toBe(640);
        expect(initialConfig.height).toBe(360);
        expect(packets).toHaveLength(sourceJpegs.length);

        const decodedPackets = packets.map((raw) => decodePreviewVideoFrame(raw));
        expect(decodedPackets.every((p) => p !== null)).toBe(true);
        expect(decodedPackets[0]!.key).toBe(true);
        expect(decodedPackets[0]!.codecId).toBe(PREVIEW_VIDEO_CODEC_ID_H264);

        const totalVideoBytes = packets.reduce((sum, buf) => sum + buf.byteLength, 0);
        expect(totalVideoBytes).toBeLessThan(totalJpegBytes / 2);

        // Decode the real T3V1 packets inside a second real Chromium secure context onto a <canvas>.
        const viewerOrigin = new URL(transcoder.encoderUrl).origin;
        await viewerPage.route(`${viewerOrigin}/viewer.html`, (route) =>
          route.fulfill({
            status: 200,
            contentType: "text/html",
            body: `<!doctype html><html><body><canvas id="c" width="640" height="360"></canvas><script>
              globalThis.__decodeAll = async ({ config, encodedFrames }) => {
                const canvas = document.getElementById("c");
                const ctx = canvas.getContext("2d");
                let decodedCount = 0;
                let firstPixel = [];
                const decoder = new VideoDecoder({
                  output: (frame) => {
                    ctx.drawImage(frame, 0, 0, canvas.width, canvas.height);
                    if (decodedCount === 0) {
                      firstPixel = Array.from(ctx.getImageData(320, 40, 1, 1).data);
                    }
                    decodedCount += 1;
                    frame.close();
                  },
                  error: (err) => { throw err; },
                });
                decoder.configure({
                  codec: config.codec,
                  codedWidth: config.width,
                  codedHeight: config.height,
                  optimizeForLatency: true,
                });
                for (const item of encodedFrames) {
                  decoder.decode(new EncodedVideoChunk({
                    type: item.key ? "key" : "delta",
                    timestamp: item.timestampUs,
                    data: new Uint8Array(item.payload),
                  }));
                }
                await decoder.flush();
                decoder.close();
                return { decodedCount, firstPixel };
              };
            </script></body></html>`,
          }),
        );
        await viewerPage.goto(`${viewerOrigin}/viewer.html`, { waitUntil: "domcontentloaded" });

        const decodeResult = await viewerPage.evaluate(
          (payload) =>
            (
              globalThis as unknown as {
                __decodeAll: (arg: typeof payload) => Promise<{
                  decodedCount: number;
                  firstPixel: number[];
                }>;
              }
            ).__decodeAll(payload),
          {
            config: initialConfig,
            encodedFrames: decodedPackets.map((p) => ({
              key: p!.key,
              timestampUs: p!.timestampUs,
              payload: Array.from(p!.payload),
            })),
          },
        );

        expect(decodeResult.decodedCount).toBe(packets.length);
        // Top banner was #e02020 (strong red channel, low green/blue).
        expect(decodeResult.firstPixel[0]).toBeGreaterThan(170);
        expect(decodeResult.firstPixel[1]).toBeLessThan(70);
        expect(decodeResult.firstPixel[2]).toBeLessThan(70);

        // Changing frame cap concurrently with new JPEGs bumps generation cleanly without detached ImageBitmap errors.
        transcoder.setFrameCap(320, 180);
        expect(transcoder.pushJpegFrame(sourceJpegs[0]!)).toBe(true);
        const resizedConfig = await configQueue.take();
        const postResizeRaw = await packetQueue.take();
        expect(resizedConfig.width).toBe(320);
        expect(resizedConfig.height).toBe(180);
        expect(resizedConfig.generation).toBeGreaterThan(initialConfig.generation);
        expect(fallbacks).toEqual([]);

        const postResizePacket = decodePreviewVideoFrame(postResizeRaw);
        expect(postResizePacket?.key).toBe(true);
        expect(postResizePacket?.generation).toBe(resizedConfig.generation);
      } finally {
        await transcoder.close();
      }
    } finally {
      await browser.close();
    }
  });
});

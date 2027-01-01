// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Manages a local loopback HTTP/WS bridge to an in-browser WebCodecs VideoEncoder page.
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  isPreviewVideoFrame,
  type PreviewVideoCodecName,
  type PreviewVideoConfig,
} from "@t3tools/shared/previewVideoWire";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import { rawAsset } from "../rawAsset.ts";

const ENCODER_SCRIPT = rawAsset("preview/previewVideoEncoder.raw.js");
const MAX_ENCODER_BUFFER_BYTES = 2 * 1024 * 1024;
const DEFAULT_STARTUP_TIMEOUT_MS = 4_000;

export interface PreviewVideoTranscoderCallbacks {
  readonly onReady?: () => void;
  readonly onConfig: (config: PreviewVideoConfig) => void;
  readonly onPacket: (packet: Uint8Array) => void;
  readonly onFallback: (reason: string) => void;
}

export interface PreviewVideoTranscoder {
  readonly encoderUrl: string;
  readonly ready: () => boolean;
  readonly pushJpegFrame: (jpeg: Uint8Array) => boolean;
  readonly requestKeyframe: () => void;
  readonly setBitrate: (bitrate: number) => void;
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => void;
  readonly setPaused: (paused: boolean) => void;
  readonly close: () => Promise<void>;
}

const buildEncoderHtml = (jsPath: string) =>
  `<!doctype html><html><head><meta charset="utf-8"></head><body><script src="${jsPath}"></script></body></html>`;

/**
 * Ephemeral loopback HTTP + binary WebSocket bridge for a single viewer's WebCodecs
 * `VideoEncoder`. Serves `previewVideoEncoder.raw.js` on `http://127.0.0.1:<port>` so
 * Chromium treats it as a Secure Context where `VideoEncoder` is available.
 */
export async function createPreviewVideoTranscoder(input: {
  readonly mode: "frames" | "display";
  readonly codecs: ReadonlyArray<PreviewVideoCodecName>;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly generationStart?: number;
  readonly startupTimeoutMs?: number;
  readonly callbacks: PreviewVideoTranscoderCallbacks;
}): Promise<PreviewVideoTranscoder> {
  const secret = NodeCrypto.randomBytes(24).toString("base64url");
  const htmlPath = `/${secret}/encoder.html`;
  const jsPath = `/${secret}/encoder.js`;
  const wsPath = `/${secret}/ws`;
  const htmlBody = buildEncoderHtml(jsPath);

  let closed = false;
  let ready = false;
  let fallbackReported = false;
  let socket: NodeWS.WebSocket | null = null;
  let pendingJpeg: Uint8Array | null = null;
  let expectedOrigin = "";
  let cspHeader = "";

  const reportFallback = (reason: string) => {
    if (closed || fallbackReported) return;
    fallbackReported = true;
    input.callbacks.onFallback(reason);
  };

  const server = NodeHttp.createServer((req, res) => {
    const pathname = req.url ? (URL.parse(req.url, "http://127.0.0.1")?.pathname ?? "") : "";
    if (req.method === "GET" && pathname === htmlPath) {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...(cspHeader ? { "content-security-policy": cspHeader } : {}),
        connection: "close",
      });
      res.end(htmlBody);
      return;
    }
    if (req.method === "GET" && pathname === jsPath) {
      res.writeHead(200, {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        connection: "close",
      });
      res.end(ENCODER_SCRIPT);
      return;
    }
    res.writeHead(404, { connection: "close" });
    res.end();
  });

  const wss = new NodeWS.WebSocketServer({ noServer: true, perMessageDeflate: false });

  server.on("upgrade", (req, rawSocket, head) => {
    const pathname = req.url ? (URL.parse(req.url, "http://127.0.0.1")?.pathname ?? "") : "";
    if (
      closed ||
      expectedOrigin === "" ||
      req.headers.origin !== expectedOrigin ||
      pathname !== wsPath ||
      socket !== null
    ) {
      rawSocket.destroy();
      return;
    }
    wss.handleUpgrade(req, rawSocket, head, (ws) => {
      if (closed) {
        ws.close();
        return;
      }
      socket = ws;
      ws.on("message", (data, isBinary) => {
        if (closed || socket !== ws) return;
        if (isBinary) {
          const bytes =
            data instanceof Uint8Array
              ? data
              : Array.isArray(data)
                ? Buffer.concat(data)
                : new Uint8Array(data);
          if (isPreviewVideoFrame(bytes)) {
            input.callbacks.onPacket(bytes);
          }
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(typeof data === "string" ? data : String(data));
        } catch {
          return;
        }
        if (typeof parsed !== "object" || parsed === null || !("type" in parsed)) return;
        const msg = parsed as Record<string, unknown>;
        if (msg.type === "ready") {
          ready = true;
          clearTimeout(startupTimer);
          input.callbacks.onReady?.();
          if (pendingJpeg !== null && input.mode === "frames") {
            const buffered = pendingJpeg;
            pendingJpeg = null;
            if (ws.readyState === NodeWS.WebSocket.OPEN) ws.send(buffered);
          }
        } else if (
          msg.type === "videoConfig" &&
          typeof msg.codec === "string" &&
          typeof msg.width === "number" &&
          typeof msg.height === "number" &&
          typeof msg.generation === "number"
        ) {
          input.callbacks.onConfig({
            codec: msg.codec,
            width: msg.width,
            height: msg.height,
            generation: msg.generation,
          });
        } else if (msg.type === "error") {
          reportFallback(typeof msg.message === "string" ? msg.message : "encoder error");
        }
      });
      ws.on("close", () => {
        if (socket === ws) socket = null;
        reportFallback("video encoder disconnected");
      });
      ws.on("error", () => {
        if (socket === ws) socket = null;
        reportFallback("video encoder socket error");
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address() as NodeNet.AddressInfo;
  expectedOrigin = `http://127.0.0.1:${address.port}`;
  cspHeader = [
    "default-src 'none'",
    "script-src 'self'",
    `connect-src ws://127.0.0.1:${address.port}`,
    "img-src blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");

  const query = new URLSearchParams({
    mode: input.mode,
    ws: wsPath,
    codecs: input.codecs.join(","),
    maxWidth: String(Math.max(2, Math.round(input.maxWidth))),
    maxHeight: String(Math.max(2, Math.round(input.maxHeight))),
    ...(input.generationStart && input.generationStart > 0
      ? { genStart: String(Math.floor(input.generationStart)) }
      : {}),
  });
  const encoderUrl = `${expectedOrigin}${htmlPath}?${query.toString()}`;

  const startupTimer = setTimeout(() => {
    if (!ready && !closed) {
      reportFallback("video encoder startup timed out");
    }
  }, input.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS);

  const sendControl = (payload: Record<string, unknown>) => {
    if (closed || socket?.readyState !== NodeWS.WebSocket.OPEN) return;
    socket.send(JSON.stringify(payload));
  };

  return {
    encoderUrl,
    ready: () => ready && !closed && !fallbackReported,
    pushJpegFrame: (jpeg) => {
      if (closed || fallbackReported || input.mode !== "frames") return false;
      if (!ready || socket?.readyState !== NodeWS.WebSocket.OPEN) {
        pendingJpeg = jpeg;
        return true;
      }
      if (socket.bufferedAmount > MAX_ENCODER_BUFFER_BYTES) return false;
      socket.send(jpeg);
      return true;
    },
    requestKeyframe: () => sendControl({ type: "requestKeyframe" }),
    setBitrate: (bitrate) => sendControl({ type: "setBitrate", bitrate }),
    setFrameCap: (maxWidth, maxHeight) => sendControl({ type: "setFrameCap", maxWidth, maxHeight }),
    setPaused: (paused) => sendControl({ type: paused ? "pause" : "resume" }),
    close: async () => {
      if (closed) return;
      closed = true;
      clearTimeout(startupTimer);
      pendingJpeg = null;
      const ws = socket;
      socket = null;
      if (ws) {
        try {
          if (ws.readyState === NodeWS.WebSocket.OPEN) ws.send(JSON.stringify({ type: "stop" }));
          ws.terminate();
        } catch {}
      }
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {}
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

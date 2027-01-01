// oxlint-disable effecttsgo/global-date -- This browser and WebView painter runs without an Effect runtime.
import type {
  PreviewVideoCodecName,
  PreviewVideoConfig,
  PreviewVideoFramePacket,
} from "@t3tools/shared/previewVideoWire";

const MAX_DECODE_QUEUE_SIZE = 3;
const MAX_CONSECUTIVE_ERRORS = 3;
const MAX_PENDING_CONFIG_PACKETS = 8;
const KEYFRAME_REQUEST_COOLDOWN_MS = 350;

let cachedSupportedCodecs: Promise<ReadonlyArray<PreviewVideoCodecName>> | null = null;

export const isPreviewWebCodecsSupported = (): boolean =>
  typeof globalThis !== "undefined" &&
  "VideoDecoder" in globalThis &&
  "EncodedVideoChunk" in globalThis;

/** Probes once per runtime which WebCodecs video decoders are supported for low-latency playback. */
export const probeSupportedPreviewVideoCodecs = (): Promise<
  ReadonlyArray<PreviewVideoCodecName>
> => {
  if (!isPreviewWebCodecsSupported()) return Promise.resolve([]);
  if (cachedSupportedCodecs !== null) return cachedSupportedCodecs;
  cachedSupportedCodecs = (async () => {
    const supported: Array<PreviewVideoCodecName> = [];
    const candidates: ReadonlyArray<readonly [PreviewVideoCodecName, string]> = [
      ["h264", "avc1.42E028"],
      ["vp8", "vp8"],
    ];
    for (const [name, codec] of candidates) {
      try {
        const result = await VideoDecoder.isConfigSupported({
          codec,
          optimizeForLatency: true,
        });
        if (result.supported) supported.push(name);
      } catch {}
    }
    return supported;
  })();
  return cachedSupportedCodecs;
};

export interface PreviewVideoPainterCallbacks {
  readonly onPainted?: () => void;
  readonly onRequestKeyframe?: () => void;
  readonly onFallback?: () => void;
}

export interface PreviewVideoPainter {
  readonly configure: (config: PreviewVideoConfig) => void;
  readonly paint: (packet: PreviewVideoFramePacket) => void;
  readonly reset: () => void;
  readonly stop: () => void;
}

/**
 * Low-latency WebCodecs decoder painting H.264/VP8 frames onto a 2D canvas.
 * Falls back cleanly to JPEG if the decoder is unsupported or fails repeatedly.
 */
export function createPreviewVideoPainter(
  canvas: HTMLCanvasElement,
  callbacks: PreviewVideoPainterCallbacks = {},
): PreviewVideoPainter {
  const context = canvas.getContext("2d");
  let stopped = false;
  let fellBack = false;
  let decoder: VideoDecoder | null = null;
  let activeConfig: PreviewVideoConfig | null = null;
  let configEpoch = 0;
  let configuring = false;
  let pendingPackets: Array<PreviewVideoFramePacket> = [];
  let awaitingKeyframe = true;
  let pendingOverflow = false;
  let consecutiveErrors = 0;
  let lastKeyframeRequestAt = 0;

  const requestKeyframe = () => {
    if (stopped || fellBack) return;
    const now = Date.now();
    if (now - lastKeyframeRequestAt < KEYFRAME_REQUEST_COOLDOWN_MS) return;
    lastKeyframeRequestAt = now;
    callbacks.onRequestKeyframe?.();
  };

  const closeDecoder = () => {
    const current = decoder;
    decoder = null;
    configuring = false;
    pendingPackets = [];
    pendingOverflow = false;
    awaitingKeyframe = true;
    if (!current) return;
    try {
      if (current.state !== "closed") current.close();
    } catch {}
  };

  const triggerFallback = () => {
    if (stopped || fellBack) return;
    fellBack = true;
    closeDecoder();
    callbacks.onFallback?.();
  };

  const handleDecodeError = () => {
    if (stopped || fellBack) return;
    closeDecoder();
    consecutiveErrors += 1;
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      triggerFallback();
      return;
    }
    if (activeConfig !== null) {
      configure(activeConfig);
    }
    requestKeyframe();
  };

  const decodePacket = (packet: PreviewVideoFramePacket) => {
    if (stopped || fellBack || activeConfig === null) return;
    if (!decoder || decoder.state !== "configured") return;
    if (awaitingKeyframe) {
      if (!packet.key) {
        requestKeyframe();
        return;
      }
      awaitingKeyframe = false;
    }
    if (decoder.decodeQueueSize > MAX_DECODE_QUEUE_SIZE) {
      if (packet.key) {
        try {
          decoder.reset();
          decoder.configure({
            codec: activeConfig.codec,
            codedWidth: activeConfig.width,
            codedHeight: activeConfig.height,
            optimizeForLatency: true,
          });
        } catch {
          handleDecodeError();
          return;
        }
      } else {
        awaitingKeyframe = true;
        requestKeyframe();
        return;
      }
    }
    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: packet.key ? "key" : "delta",
          timestamp: packet.timestampUs,
          data: packet.payload,
        }),
      );
    } catch {
      handleDecodeError();
    }
  };

  const makeDecoder = () =>
    new VideoDecoder({
      output: (frame) => {
        try {
          if (stopped || !context) return;
          const width = frame.displayWidth || frame.codedWidth;
          const height = frame.displayHeight || frame.codedHeight;
          if (width > 0 && height > 0) {
            if (canvas.width !== width || canvas.height !== height) {
              canvas.width = width;
              canvas.height = height;
            }
            context.drawImage(frame, 0, 0, width, height);
            consecutiveErrors = 0;
            callbacks.onPainted?.();
          }
        } finally {
          frame.close();
        }
      },
      error: () => {
        handleDecodeError();
      },
    });

  const configure = (config: PreviewVideoConfig) => {
    if (stopped) return;
    if (fellBack) {
      callbacks.onFallback?.();
      return;
    }
    if (!isPreviewWebCodecsSupported()) {
      triggerFallback();
      return;
    }
    activeConfig = config;
    const epoch = ++configEpoch;
    closeDecoder();
    configuring = true;
    const decoderConfig: VideoDecoderConfig = {
      codec: config.codec,
      codedWidth: config.width,
      codedHeight: config.height,
      optimizeForLatency: true,
    };
    void VideoDecoder.isConfigSupported(decoderConfig)
      .then((support) => {
        if (stopped || fellBack || epoch !== configEpoch) return;
        if (!support.supported) {
          triggerFallback();
          return;
        }
        const buffered = pendingPackets;
        const hadOverflow = pendingOverflow;
        pendingPackets = [];
        pendingOverflow = false;
        configuring = false;
        try {
          const next = makeDecoder();
          next.configure(decoderConfig);
          decoder = next;
          awaitingKeyframe = true;
          for (const packet of buffered) {
            if (stopped || fellBack || epoch !== configEpoch) break;
            decodePacket(packet);
          }
          if (hadOverflow && awaitingKeyframe) {
            requestKeyframe();
          }
        } catch {
          handleDecodeError();
        }
      })
      .catch(() => {
        if (!stopped && !fellBack && epoch === configEpoch) triggerFallback();
      });
  };

  return {
    configure,
    paint: (packet) => {
      if (stopped || fellBack || activeConfig === null) return;
      if (packet.generation !== (activeConfig.generation & 0xffff)) return;
      if (configuring) {
        if (packet.key) {
          pendingPackets = [packet];
          pendingOverflow = false;
        } else if (pendingPackets.length > 0) {
          if (pendingPackets.length < MAX_PENDING_CONFIG_PACKETS) {
            pendingPackets.push(packet);
          } else {
            pendingPackets = [];
            pendingOverflow = true;
          }
        }
        return;
      }
      if (!decoder || decoder.state !== "configured") {
        if (packet.key) requestKeyframe();
        return;
      }
      decodePacket(packet);
    },
    reset: () => {
      awaitingKeyframe = true;
      pendingPackets = [];
      pendingOverflow = false;
      if (activeConfig !== null && !stopped && !fellBack) {
        requestKeyframe();
      }
    },
    stop: () => {
      stopped = true;
      configEpoch += 1;
      activeConfig = null;
      closeDecoder();
    },
  };
}

export interface PreviewFramePainter {
  readonly paint: (jpeg: ArrayBuffer) => void;
  readonly configureVideo: (config: PreviewVideoConfig) => void;
  readonly paintVideo: (packet: PreviewVideoFramePacket) => void;
  readonly resetVideo: () => void;
  readonly stop: () => void;
}

/** One decode at a time for JPEG, plus low-latency WebCodecs decoding for H.264/VP8 video. */
export function createPreviewFramePainter(
  canvas: HTMLCanvasElement,
  onPainted?: () => void,
  videoCallbacks?: Omit<PreviewVideoPainterCallbacks, "onPainted">,
): PreviewFramePainter {
  const context = canvas.getContext("2d");
  let stopped = false;
  let decoding = false;
  let waiting: ArrayBuffer | null = null;
  let videoPainter: PreviewVideoPainter | null = null;
  const ensureVideoPainter = () => {
    if (videoPainter === null) {
      videoPainter = createPreviewVideoPainter(canvas, {
        ...(onPainted ? { onPainted } : {}),
        ...videoCallbacks,
      });
    }
    return videoPainter;
  };
  const draw = (jpeg: ArrayBuffer) => {
    decoding = true;
    void createImageBitmap(new Blob([jpeg], { type: "image/jpeg" }))
      .then((bitmap) => {
        if (stopped || !context) {
          bitmap.close();
          return;
        }
        if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
        }
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        onPainted?.();
      })
      .catch(() => undefined)
      .finally(() => {
        decoding = false;
        const next = waiting;
        waiting = null;
        if (next && !stopped) draw(next);
      });
  };
  return {
    paint: (jpeg) => {
      if (stopped) return;
      if (decoding) waiting = jpeg;
      else draw(jpeg);
    },
    configureVideo: (config) => {
      if (stopped) return;
      ensureVideoPainter().configure(config);
    },
    paintVideo: (packet) => {
      if (stopped) return;
      ensureVideoPainter().paint(packet);
    },
    resetVideo: () => {
      videoPainter?.reset();
    },
    stop: () => {
      stopped = true;
      waiting = null;
      videoPainter?.stop();
      videoPainter = null;
    },
  };
}

(() => {
  const MAGIC_0 = 0x54;
  const MAGIC_1 = 0x33;
  const MAGIC_2 = 0x56;
  const MAGIC_3 = 0x31;
  const HEADER_BYTES = 16;
  const FLAG_KEY = 0x01;
  const CODEC_ID_H264 = 1;
  const CODEC_ID_VP8 = 2;
  const MAX_ENCODE_QUEUE = 2;
  const MAX_WS_BUFFER = 1024 * 1024;
  const MIN_BITRATE = 600_000;
  const MAX_BITRATE = 12_000_000;

  const params = new URLSearchParams(location.search);
  const mode = params.get("mode") === "display" ? "display" : "frames";
  const wsPath = params.get("ws") || "";
  if (
    !wsPath.startsWith("/") ||
    wsPath.startsWith("//") ||
    wsPath.includes("\\") ||
    wsPath.includes("@")
  ) {
    try {
      window.close();
    } catch {}
    return;
  }
  const requestedCodecs = (params.get("codecs") || "h264,vp8")
    .split(",")
    .map((c) => c.trim().toLowerCase())
    .filter(Boolean);
  let maxWidth = Math.max(2, Number(params.get("maxWidth")) || 1280);
  let maxHeight = Math.max(2, Number(params.get("maxHeight")) || 800);

  const even = (n) => {
    const r = Math.max(2, Math.round(n));
    return r % 2 === 0 ? r : Math.max(2, r - 1);
  };

  const h264ProfileFor = (w, h) => {
    const px = w * h;
    if (px > 2048 * 1088) return "avc1.42E033";
    if (px > 1280 * 720) return "avc1.42E028";
    return "avc1.42E01F";
  };

  const defaultBitrateFor = (w, h) =>
    Math.min(MAX_BITRATE, Math.max(1_200_000, Math.round(w * h * 3.5)));

  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
  const ws = new WebSocket(`ws://${location.host}${wsPath}`);
  ws.binaryType = "arraybuffer";

  let stopped = false;
  let paused = false;
  let encoder = null;
  let activeCodecString = null;
  let activeWidth = 0;
  let activeHeight = 0;
  let activeBitrate = 0;
  let lastRawWidth = 0;
  let lastRawHeight = 0;
  let bitrateOverride = null;
  let generation = Math.max(0, Math.floor(Number(params.get("genStart")) || 0));
  let forceKeyframe = true;
  let frameIndex = 0;
  let lastTimestampUs = 0;
  let lastBitmap = null;
  let lastDisplayFrame = null;
  let decodingFrame = false;
  let pendingJpeg = null;
  let reencodeRequested = false;
  let displayStream = null;
  let displayReader = null;
  let configuring = Promise.resolve();

  const nextTimestamp = (candidateUs) => {
    const raw =
      Number.isFinite(candidateUs) && candidateUs > 0
        ? Math.round(candidateUs)
        : ++frameIndex * 33_333;
    lastTimestampUs = Math.max(lastTimestampUs + 1_000, raw);
    return lastTimestampUs;
  };

  const sendJson = (obj) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  };

  const fail = (message) => {
    if (stopped) return;
    stopped = true;
    sendJson({ type: "error", message });
    cleanup();
  };

  const closeEncoder = () => {
    const cur = encoder;
    encoder = null;
    if (!cur) return;
    try {
      if (cur.state !== "closed") cur.close();
    } catch {}
  };

  const cleanup = () => {
    stopped = true;
    pendingJpeg = null;
    reencodeRequested = false;
    closeEncoder();
    if (lastBitmap) {
      lastBitmap.close();
      lastBitmap = null;
    }
    if (lastDisplayFrame) {
      lastDisplayFrame.close();
      lastDisplayFrame = null;
    }
    if (displayReader) {
      void displayReader.cancel().catch(() => {});
      displayReader = null;
    }
    if (displayStream) {
      for (const track of displayStream.getTracks()) track.stop();
      displayStream = null;
    }
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
    try {
      window.close();
    } catch {}
  };

  const selectEncoderConfig = async (width, height) => {
    const bitrate = Math.min(
      MAX_BITRATE,
      Math.max(MIN_BITRATE, bitrateOverride ?? defaultBitrateFor(width, height)),
    );
    for (const name of requestedCodecs) {
      if (name === "h264") {
        const candidates = [h264ProfileFor(width, height), "avc1.42001f"];
        for (const codec of candidates) {
          const cfg = {
            codec,
            width,
            height,
            bitrate,
            framerate: 30,
            latencyMode: "realtime",
            bitrateMode: "variable",
            avc: { format: "annexb" },
          };
          const sup = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
          if (sup.supported) return { name: "h264", codec, cfg };
        }
      } else if (name === "vp8") {
        const cfg = {
          codec: "vp8",
          width,
          height,
          bitrate,
          framerate: 30,
          latencyMode: "realtime",
          bitrateMode: "variable",
        };
        const sup = await VideoEncoder.isConfigSupported(cfg).catch(() => ({ supported: false }));
        if (sup.supported) return { name: "vp8", codec: "vp8", cfg };
      }
    }
    return null;
  };

  const ensureConfigured = (rawWidth, rawHeight) => {
    const scale = Math.min(1, maxWidth / Math.max(1, rawWidth), maxHeight / Math.max(1, rawHeight));
    const width = even(rawWidth * scale);
    const height = even(rawHeight * scale);
    const targetBitrate = Math.min(
      MAX_BITRATE,
      Math.max(MIN_BITRATE, bitrateOverride ?? defaultBitrateFor(width, height)),
    );
    if (
      encoder &&
      encoder.state === "configured" &&
      activeWidth === width &&
      activeHeight === height &&
      Math.abs(activeBitrate - targetBitrate) <= activeBitrate * 0.12
    ) {
      return Promise.resolve(true);
    }
    configuring = configuring.then(async () => {
      try {
        if (stopped) return false;
        const chosen = await selectEncoderConfig(width, height);
        if (!chosen) {
          fail("No supported WebCodecs video encoder found.");
          return false;
        }
        if (stopped) return false;
        const dimensionsChanged =
          activeWidth !== width || activeHeight !== height || activeCodecString !== chosen.codec;
        if (encoder && encoder.state === "configured" && !dimensionsChanged) {
          try {
            encoder.configure(chosen.cfg);
            activeBitrate = chosen.cfg.bitrate;
            return true;
          } catch {}
        }
        closeEncoder();
        const myGen = ++generation;
        const codecId = chosen.name === "h264" ? CODEC_ID_H264 : CODEC_ID_VP8;
        const next = new VideoEncoder({
          output: (chunk) => {
            if (stopped || myGen !== generation || ws.readyState !== WebSocket.OPEN) return;
            const out = new Uint8Array(HEADER_BYTES + chunk.byteLength);
            out[0] = MAGIC_0;
            out[1] = MAGIC_1;
            out[2] = MAGIC_2;
            out[3] = MAGIC_3;
            out[4] = chunk.type === "key" ? FLAG_KEY : 0;
            out[5] = codecId;
            const view = new DataView(out.buffer);
            view.setUint16(6, myGen & 0xffff, false);
            view.setFloat64(8, chunk.timestamp, false);
            chunk.copyTo(out.subarray(HEADER_BYTES));
            ws.send(out);
          },
          error: (err) => {
            fail(err instanceof Error ? err.message : String(err));
          },
        });
        next.configure(chosen.cfg);
        encoder = next;
        activeCodecString = chosen.codec;
        activeWidth = width;
        activeHeight = height;
        activeBitrate = chosen.cfg.bitrate;
        forceKeyframe = true;
        sendJson({
          type: "videoConfig",
          codec: chosen.codec,
          width,
          height,
          generation: myGen,
        });
        return true;
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
        return false;
      }
    });
    return configuring;
  };

  const encodeDrawable = async (source, srcWidth, srcHeight, candidateTs) => {
    if (stopped || paused) return;
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_WS_BUFFER) return;
    lastRawWidth = srcWidth;
    lastRawHeight = srcHeight;
    const ok = await ensureConfigured(srcWidth, srcHeight);
    if (!ok || stopped || paused || !encoder || encoder.state !== "configured") return;
    if (encoder.encodeQueueSize >= MAX_ENCODE_QUEUE && !forceKeyframe) return;
    const keyFrame = forceKeyframe;
    forceKeyframe = false;
    const timestampUs = nextTimestamp(candidateTs);
    let vf = null;
    try {
      if (source instanceof VideoFrame && srcWidth === activeWidth && srcHeight === activeHeight) {
        vf = new VideoFrame(source, { timestamp: timestampUs });
      } else {
        if (canvas.width !== activeWidth || canvas.height !== activeHeight) {
          canvas.width = activeWidth;
          canvas.height = activeHeight;
        }
        ctx.drawImage(source, 0, 0, activeWidth, activeHeight);
        vf = new VideoFrame(canvas, { timestamp: timestampUs });
      }
      encoder.encode(vf, { keyFrame });
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    } finally {
      vf?.close();
    }
  };

  const finishFrameStep = () => {
    decodingFrame = false;
    if (stopped || paused) {
      pendingJpeg = null;
      reencodeRequested = false;
      return;
    }
    if (pendingJpeg) {
      const next = pendingJpeg;
      pendingJpeg = null;
      reencodeRequested = false;
      void drainJpeg(next);
    } else if (reencodeRequested && lastBitmap) {
      reencodeRequested = false;
      void drainReencodeBitmap();
    }
  };

  const drainReencodeBitmap = async () => {
    if (stopped || paused || !lastBitmap) return;
    decodingFrame = true;
    try {
      await encodeDrawable(lastBitmap, lastBitmap.width, lastBitmap.height, 0);
    } finally {
      finishFrameStep();
    }
  };

  const reencodeLastFrame = () => {
    if (stopped || paused) return;
    if (mode === "frames") {
      if (!lastBitmap) return;
      if (decodingFrame) {
        reencodeRequested = true;
        return;
      }
      void drainReencodeBitmap();
      return;
    }
    if (mode === "display" && lastDisplayFrame) {
      let snap = null;
      try {
        snap = lastDisplayFrame.clone();
      } catch {
        return;
      }
      const w = snap.displayWidth || snap.codedWidth;
      const h = snap.displayHeight || snap.codedHeight;
      void encodeDrawable(snap, w, h, 0).finally(() => snap.close());
    }
  };

  const drainJpeg = async (buffer) => {
    decodingFrame = true;
    try {
      let bitmap;
      try {
        bitmap = await createImageBitmap(new Blob([buffer], { type: "image/jpeg" }));
      } catch {
        // Ignore corrupt JPEG input frame and wait for next.
        return;
      }
      if (stopped) {
        bitmap.close();
        return;
      }
      if (lastBitmap) lastBitmap.close();
      lastBitmap = bitmap;
      const ts = ++frameIndex * 33_333;
      await encodeDrawable(bitmap, bitmap.width, bitmap.height, ts);
    } finally {
      finishFrameStep();
    }
  };

  const startDisplayCapture = async () => {
    if (typeof MediaStreamTrackProcessor === "undefined") {
      fail("MediaStreamTrackProcessor unavailable.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        audio: false,
        video: { frameRate: { ideal: 30, max: 60 } },
      });
      if (stopped) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      displayStream = stream;
      const track = displayStream.getVideoTracks()[0];
      if (!track) {
        fail("Display media returned no video track.");
        return;
      }
      track.addEventListener("ended", () => cleanup());
      const processor = new MediaStreamTrackProcessor({ track });
      displayReader = processor.readable.getReader();
      sendJson({ type: "ready" });
      while (!stopped) {
        const { value: frame, done } = await displayReader.read();
        if (done || !frame) break;
        if (stopped) {
          frame.close();
          break;
        }
        try {
          if (!paused) {
            try {
              const copy = frame.clone();
              if (lastDisplayFrame) lastDisplayFrame.close();
              lastDisplayFrame = copy;
            } catch {}
            const width = frame.displayWidth || frame.codedWidth;
            const height = frame.displayHeight || frame.codedHeight;
            await encodeDrawable(frame, width, height, frame.timestamp);
          }
        } finally {
          frame.close();
        }
      }
      if (!stopped) {
        fail("Display capture stream ended.");
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  };

  ws.addEventListener("open", () => {
    if (typeof VideoEncoder === "undefined") {
      fail("WebCodecs VideoEncoder is unavailable in this context.");
      return;
    }
    if (mode === "display") {
      void startDisplayCapture();
    } else {
      sendJson({ type: "ready" });
    }
  });

  ws.addEventListener("message", (event) => {
    if (stopped) return;
    if (event.data instanceof ArrayBuffer) {
      if (paused) return;
      if (decodingFrame) pendingJpeg = event.data;
      else void drainJpeg(event.data);
      return;
    }
    if (typeof event.data !== "string") return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "requestKeyframe") {
      forceKeyframe = true;
      reencodeLastFrame();
    } else if (msg.type === "setBitrate" && typeof msg.bitrate === "number") {
      bitrateOverride = Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, Math.round(msg.bitrate)));
      if (lastRawWidth > 0 && lastRawHeight > 0) {
        void ensureConfigured(lastRawWidth, lastRawHeight);
      }
    } else if (
      msg.type === "setFrameCap" &&
      typeof msg.maxWidth === "number" &&
      typeof msg.maxHeight === "number"
    ) {
      maxWidth = Math.max(2, Math.round(msg.maxWidth));
      maxHeight = Math.max(2, Math.round(msg.maxHeight));
      reencodeLastFrame();
    } else if (msg.type === "pause") {
      paused = true;
      pendingJpeg = null;
      reencodeRequested = false;
    } else if (msg.type === "resume") {
      paused = false;
      forceKeyframe = true;
      reencodeLastFrame();
    } else if (msg.type === "stop") {
      cleanup();
    }
  });

  ws.addEventListener("close", () => cleanup());
  ws.addEventListener("error", () => cleanup());
})();

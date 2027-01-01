const PREVIEW_VIDEO_MAGIC_0 = 0x54; // 'T'
const PREVIEW_VIDEO_MAGIC_1 = 0x33; // '3'
const PREVIEW_VIDEO_MAGIC_2 = 0x56; // 'V'
const PREVIEW_VIDEO_MAGIC_3 = 0x31; // '1'
export const PREVIEW_VIDEO_HEADER_BYTES = 16;

export const PREVIEW_VIDEO_FLAG_KEY = 0x01;

export const PREVIEW_VIDEO_CODEC_ID_H264 = 1;
export const PREVIEW_VIDEO_CODEC_ID_VP8 = 2;

export type PreviewVideoCodecName = "h264" | "vp8";

const PREVIEW_VIDEO_CODEC_ORDER: ReadonlyArray<PreviewVideoCodecName> = ["h264", "vp8"];

export interface PreviewVideoConfig {
  readonly codec: string;
  readonly width: number;
  readonly height: number;
  readonly generation: number;
}

export interface PreviewVideoFramePacket {
  readonly key: boolean;
  readonly codecId: number;
  readonly generation: number;
  readonly timestampUs: number;
  readonly payload: Uint8Array;
}

export const codecIdForName = (name: PreviewVideoCodecName): number =>
  name === "h264" ? PREVIEW_VIDEO_CODEC_ID_H264 : PREVIEW_VIDEO_CODEC_ID_VP8;

export const codecNameForString = (codec: string): PreviewVideoCodecName | null => {
  const lower = codec.trim().toLowerCase();
  if (lower === "h264" || lower.startsWith("avc1.")) return "h264";
  if (lower === "vp8") return "vp8";
  return null;
};

/** Parses and validates the `codecs=` query parameter in server preference order. */
export const parseRequestedPreviewVideoCodecs = (
  raw: string | null | undefined,
): ReadonlyArray<PreviewVideoCodecName> => {
  if (!raw) return [];
  const requested = new Set<PreviewVideoCodecName>();
  for (const part of raw.split(",").slice(0, 8)) {
    const codec = codecNameForString(part);
    if (codec !== null) requested.add(codec);
  }
  return PREVIEW_VIDEO_CODEC_ORDER.filter((codec) => requested.has(codec));
};

/** Picks the H.264 Constrained Baseline profile level suitable for `width x height`. */
export const h264CodecForDimensions = (width: number, height: number): string => {
  const pixels = width * height;
  if (pixels > 2048 * 1088) return "avc1.42E033"; // Level 5.1 (up to 4K)
  if (pixels > 1280 * 720) return "avc1.42E028"; // Level 4.0 (up to 2048x1088)
  return "avc1.42E01F"; // Level 3.1 (up to 1280x720)
};

/** H.264 4:2:0 encoders require even non-zero dimensions. */
export const evenVideoDimension = (value: number, min = 2): number => {
  const rounded = Math.max(min, Math.round(value));
  return rounded % 2 === 0 ? rounded : Math.max(min, rounded - 1);
};

export const isPreviewVideoFrame = (data: ArrayBuffer | Uint8Array): boolean => {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  return (
    bytes.byteLength >= PREVIEW_VIDEO_HEADER_BYTES &&
    bytes[0] === PREVIEW_VIDEO_MAGIC_0 &&
    bytes[1] === PREVIEW_VIDEO_MAGIC_1 &&
    bytes[2] === PREVIEW_VIDEO_MAGIC_2 &&
    bytes[3] === PREVIEW_VIDEO_MAGIC_3
  );
};

export const encodePreviewVideoFrame = (packet: PreviewVideoFramePacket): Uint8Array => {
  const out = new Uint8Array(PREVIEW_VIDEO_HEADER_BYTES + packet.payload.byteLength);
  out[0] = PREVIEW_VIDEO_MAGIC_0;
  out[1] = PREVIEW_VIDEO_MAGIC_1;
  out[2] = PREVIEW_VIDEO_MAGIC_2;
  out[3] = PREVIEW_VIDEO_MAGIC_3;
  out[4] = packet.key ? PREVIEW_VIDEO_FLAG_KEY : 0;
  out[5] = packet.codecId & 0xff;
  const view = new DataView(out.buffer, out.byteOffset, PREVIEW_VIDEO_HEADER_BYTES);
  view.setUint16(6, packet.generation & 0xffff, false);
  view.setFloat64(8, packet.timestampUs, false);
  out.set(packet.payload, PREVIEW_VIDEO_HEADER_BYTES);
  return out;
};

export const decodePreviewVideoFrame = (
  data: ArrayBuffer | Uint8Array,
): PreviewVideoFramePacket | null => {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (!isPreviewVideoFrame(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, PREVIEW_VIDEO_HEADER_BYTES);
  const flags = bytes[4]!;
  const codecId = bytes[5]!;
  const generation = view.getUint16(6, false);
  const timestampUs = view.getFloat64(8, false);
  if (!Number.isFinite(timestampUs) || timestampUs < 0) return null;
  return {
    key: (flags & PREVIEW_VIDEO_FLAG_KEY) !== 0,
    codecId,
    generation,
    timestampUs,
    payload: bytes.subarray(PREVIEW_VIDEO_HEADER_BYTES),
  };
};

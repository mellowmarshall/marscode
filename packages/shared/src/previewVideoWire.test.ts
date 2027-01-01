import { describe, expect, it } from "vite-plus/test";

import {
  codecIdForName,
  codecNameForString,
  decodePreviewVideoFrame,
  encodePreviewVideoFrame,
  evenVideoDimension,
  h264CodecForDimensions,
  isPreviewVideoFrame,
  parseRequestedPreviewVideoCodecs,
  PREVIEW_VIDEO_CODEC_ID_H264,
  PREVIEW_VIDEO_CODEC_ID_VP8,
  PREVIEW_VIDEO_HEADER_BYTES,
} from "./previewVideoWire.ts";

describe("previewVideoWire", () => {
  it("encodes and decodes binary T3V1 frames without colliding with JPEG SOI markers", () => {
    const payload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x28]);
    const encoded = encodePreviewVideoFrame({
      key: true,
      codecId: PREVIEW_VIDEO_CODEC_ID_H264,
      generation: 7,
      timestampUs: 1_234_567,
      payload,
    });

    expect(encoded.byteLength).toBe(PREVIEW_VIDEO_HEADER_BYTES + payload.byteLength);
    expect(isPreviewVideoFrame(encoded)).toBe(true);
    expect(
      isPreviewVideoFrame(
        new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      ),
    ).toBe(false);
    expect(isPreviewVideoFrame(new Uint8Array([0x54, 0x33, 0x56, 0x31]))).toBe(false);

    const decoded = decodePreviewVideoFrame(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded?.key).toBe(true);
    expect(decoded?.codecId).toBe(PREVIEW_VIDEO_CODEC_ID_H264);
    expect(decoded?.generation).toBe(7);
    expect(decoded?.timestampUs).toBe(1_234_567);
    expect(Array.from(decoded?.payload ?? [])).toEqual(Array.from(payload));
  });

  it("parses requested codecs in server preference order and ignores unknown entries", () => {
    expect(parseRequestedPreviewVideoCodecs("vp8,h264,av1,bogus")).toEqual(["h264", "vp8"]);
    expect(parseRequestedPreviewVideoCodecs("avc1.42E028")).toEqual(["h264"]);
    expect(parseRequestedPreviewVideoCodecs("vp8")).toEqual(["vp8"]);
    expect(parseRequestedPreviewVideoCodecs("")).toEqual([]);
    expect(parseRequestedPreviewVideoCodecs(null)).toEqual([]);
    expect(codecIdForName("h264")).toBe(PREVIEW_VIDEO_CODEC_ID_H264);
    expect(codecIdForName("vp8")).toBe(PREVIEW_VIDEO_CODEC_ID_VP8);
    expect(codecNameForString("avc1.42001f")).toBe("h264");
    expect(codecNameForString("unknown")).toBeNull();
  });

  it("selects valid H.264 levels and even dimensions", () => {
    expect(h264CodecForDimensions(1280, 720)).toBe("avc1.42E01F");
    expect(h264CodecForDimensions(1920, 1080)).toBe("avc1.42E028");
    expect(h264CodecForDimensions(3840, 2160)).toBe("avc1.42E033");
    expect(evenVideoDimension(1281)).toBe(1280);
    expect(evenVideoDimension(1)).toBe(2);
    expect(evenVideoDimension(800)).toBe(800);
  });
});

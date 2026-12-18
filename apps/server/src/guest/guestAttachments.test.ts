import { chatMarkdownImageSources } from "@t3tools/shared/markdownPipeline";
import { describe, expect, it } from "vite-plus/test";

import { classifyGuestUploads, guestHostImageType, repliesShowImage } from "./guestAttachments.ts";

describe("guest host images", () => {
  it.each([
    ["![a](/w/a.png)", "/w/a.png", "image/png"],
    ["![a](</w/my shot.jpg>)", "/w/my shot.jpg", "image/jpeg"],
    ["![a](file:///w/url%20form.png)", "/w/url form.png", "image/png"],
    ["![a](C:\\w\\win.png)", "C:\\w\\win.png", "image/png"],
    // Shown as a link, in code, or not at all: the guest sees no image, so none loads.
    ["[a](/w/link.png)", "/w/link.png", null],
    ["```\n![a](/w/code.png)\n```", "/w/code.png", null],
    ["![a](/w/a.png)", "/a.png", null],
    ["![a](//host/s/x.png)", "//host/s/x.png", null],
    ["![a](/w/a.svg)", "/w/a.svg", null],
  ])("%j serves %j as %j", (text, path, type) => {
    const served =
      guestHostImageType(path) !== null &&
      repliesShowImage(path, [{ text }], (reply) => chatMarkdownImageSources(reply.text));
    expect(served ? guestHostImageType(path) : null).toBe(type);
  });
});

describe("guest upload names", () => {
  it("cuts a long name between characters, never inside an emoji", () => {
    const name = `${"a".repeat(254)}\u{1F600}.txt`;
    const classified = classifyGuestUploads([
      { name, contentType: "text/plain", sizeBytes: 1, header: new Uint8Array([0x61]) },
    ]);
    expect(classified.ok && classified.attachments[0]?.name).toBe("a".repeat(254));
  });
});

describe("classifyGuestUploads", () => {
  it.each(["image/jpeg", "image/jpg"])(
    "records a JPEG labelled %s as image/jpeg",
    (contentType) => {
      const header = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
      expect(
        classifyGuestUploads([{ name: "photo.jpg", contentType, sizeBytes: 4, header }]),
      ).toEqual({
        ok: true,
        attachments: [{ type: "image", name: "photo.jpg", mimeType: "image/jpeg", sizeBytes: 4 }],
      });
    },
  );
});

import { describe, expect, it } from "vite-plus/test";

import { splitForMiddleTruncate } from "./middle-truncate";

describe("splitForMiddleTruncate", () => {
  it("keeps a short last path segment whole", () => {
    expect(splitForMiddleTruncate("feature/ui-polish")).toEqual({
      head: "feature/",
      tail: "ui-polish",
    });
  });

  it("never cuts inside a grapheme cluster", () => {
    expect(splitForMiddleTruncate("readme-file-👨‍👩‍👧", 2)).toEqual({
      head: "readme-file-",
      tail: "👨‍👩‍👧",
    });
    expect(splitForMiddleTruncate("thumbs-up-👍🏽", 1)).toEqual({
      head: "thumbs-up-",
      tail: "👍🏽",
    });
    expect(splitForMiddleTruncate("👨‍👩‍👧‍👦", 2)).toBeNull();
  });

  it("never starts the tail on a Myanmar vowel sign split off its letter", () => {
    // Intl.Segmenter gives ာ (U+102C) its own cluster, so the cut must move before ရော.
    expect(splitForMiddleTruncate("ဈေးဆိုင် အရောင်းစာရင်း")).toEqual({
      head: "ဈေးဆိုင် အ",
      tail: "ရောင်းစာရင်း",
    });
  });

  it("keeps combining marks with their base letter", () => {
    expect(splitForMiddleTruncate("t3/abcdefghijklmnopqrstuvwxye\u0301abcdefghi")?.tail).toBe(
      "e\u0301abcdefghi",
    );
    expect(splitForMiddleTruncate("t3/परीक्षणशाखानयापेजबदलावक")?.tail).toBe("यापेजबदलावक");
  });

  it("keeps a flag together when the cut falls between its indicators", () => {
    const flag = "\uD83C\uDDEF\uD83C\uDDF5";
    const value = `${"a".repeat(11)}${flag}${"b".repeat(9)}`;
    const whole = {
      head: "a".repeat(11),
      tail: `${flag}${"b".repeat(9)}`,
    };
    // Default tail: branch labels and the project breadcrumb pass no tail length.
    expect(splitForMiddleTruncate(value)).toEqual(whole);
    expect(splitForMiddleTruncate(value, 10)).toEqual(whole);
  });

  it("keeps a flag that already sits wholly in the head", () => {
    const flag = "\uD83C\uDDEF\uD83C\uDDF5";
    const split = splitForMiddleTruncate(`${"a".repeat(10)}${flag}${"b".repeat(10)}`, 10);
    expect(split).toEqual({
      head: `${"a".repeat(10)}${flag}`,
      tail: "b".repeat(10),
    });
  });
});

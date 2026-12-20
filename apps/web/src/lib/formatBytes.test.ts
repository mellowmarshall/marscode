import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { formatBinaryBytes, formatBytes } from "./formatBytes";

const runtime = vi.hoisted(() => ({ formattingLocale: "en" as string | undefined }));
vi.mock("../i18n/runtime", () => ({ getFormattingLocale: () => runtime.formattingLocale }));

afterEach(() => {
  runtime.formattingLocale = "en";
});

describe("formatBytes", () => {
  it.each([
    [0, "0 B"],
    [1_536, "1.50 KB"],
    [10_235, "10.0 KB"],
    [102_350, "100 KB"],
    [1_047_552, "1023 KB"],
    [1_048_576, "1.00 MB"],
  ])("formats %d bytes as %s", (value, label) => {
    expect(formatBytes(value)).toBe(label);
  });

  it("uses locale digits below one kilobyte", () => {
    runtime.formattingLocale = "ar-EG";
    expect(formatBytes(512)).toBe("٥١٢ B");
  });
});

describe("formatBinaryBytes", () => {
  it.each([
    [undefined, ""],
    [0, ""],
    [-10, ""],
    [Number.NaN, ""],
    [512 * 1_024, "512 KiB"],
    [520 * 1_024 ** 2, "520 MiB"],
    [6 * 1_024 ** 3, "6.0 GiB"],
  ])("formats %s as %s", (value, label) => {
    expect(formatBinaryBytes(value)).toBe(label);
  });
});

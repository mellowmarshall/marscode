import { describe, expect, it } from "vite-plus/test";

import { formatApprovalCountdown } from "./ApprovalCountdown";

describe("formatApprovalCountdown", () => {
  const baseMs = Date.parse("2026-11-28T20:00:00.000Z");

  it("formats seconds, minutes+seconds, and hours+minutes", () => {
    expect(formatApprovalCountdown("2026-11-28T20:00:45.000Z", baseMs)).toEqual({
      label: "45s",
      expired: false,
      remainingMs: 45_000,
    });
    expect(formatApprovalCountdown("2026-11-28T20:04:12.400Z", baseMs)).toEqual({
      label: "4m 13s",
      expired: false,
      remainingMs: 252_400,
    });
    expect(formatApprovalCountdown("2026-11-28T21:15:30.000Z", baseMs)).toEqual({
      label: "1h 15m",
      expired: false,
      remainingMs: 4_530_000,
    });
  });

  it("shows Expired at or past 0s and returns null for missing or invalid timestamps", () => {
    expect(formatApprovalCountdown("2026-11-28T20:00:00.000Z", baseMs)).toEqual({
      label: "Expired",
      expired: true,
      remainingMs: 0,
    });
    expect(formatApprovalCountdown("2026-11-28T19:59:10.000Z", baseMs)).toEqual({
      label: "Expired",
      expired: true,
      remainingMs: 0,
    });
    expect(formatApprovalCountdown(null, baseMs)).toBeNull();
    expect(formatApprovalCountdown(undefined, baseMs)).toBeNull();
    expect(formatApprovalCountdown("not-a-timestamp", baseMs)).toBeNull();
  });
});

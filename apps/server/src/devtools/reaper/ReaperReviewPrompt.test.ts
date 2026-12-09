import { expect, it } from "@effect/vitest";

import {
  buildStorageCleanupReviewPrompt,
  isLocalStorageReviewHost,
  REAPER_LIST_TOOL,
  REAPER_PROPOSE_TOOL,
  REAPER_UPSERT_TOOL,
} from "./ReaperReviewPrompt.ts";

it("asks a local review to inspect and manage rules through the Reaper tools and a remote one only to report when unlinked", () => {
  const local = buildStorageCleanupReviewPrompt({ host: "host-a", isLocalHost: true });
  const remote = buildStorageCleanupReviewPrompt({ host: "remote-box", isLocalHost: false });
  for (const prompt of [local, remote]) {
    expect(prompt).toContain("Never delete, move, or truncate anything yourself");
    expect(prompt).toContain("never propose a repo or worktree root");
  }
  expect(local).toContain(REAPER_LIST_TOOL);
  expect(local).toContain(`calling the \`${REAPER_PROPOSE_TOOL}\` tool`);
  expect(local).toContain(REAPER_UPSERT_TOOL);
  expect(local).not.toContain("Use SSH for a remote host.");
  expect(remote).toContain("Do not call it.");
  expect(remote).toContain("Use SSH for a remote host.");
});

it("guides linked remote reviews to pass environmentId instead of blocking Reaper tools", () => {
  const linked = buildStorageCleanupReviewPrompt({
    host: "remote-box",
    isLocalHost: false,
    targetEnvironmentId: "env:remote-box",
    linkedEnvironmentsAvailable: true,
  });
  expect(linked).toContain('environmentId: "env:remote-box"');
  expect(linked).toContain(REAPER_LIST_TOOL);
  expect(linked).toContain(REAPER_PROPOSE_TOOL);
  expect(linked).not.toContain("Do not call it.");

  const discoverable = buildStorageCleanupReviewPrompt({
    host: "remote-box",
    isLocalHost: false,
    linkedEnvironmentsAvailable: true,
  });
  expect(discoverable).toContain("t3_environment_links");
  expect(discoverable).toContain("environmentId");
});

it("detects local hosts across short names, FQDNs, localhost aliases, and explicit UI flags", () => {
  expect(isLocalStorageReviewHost({ targetHost: "local", manifestHost: "devbox" })).toBe(true);
  expect(isLocalStorageReviewHost({ targetHost: "localhost", manifestHost: "devbox" })).toBe(true);
  expect(
    isLocalStorageReviewHost({
      targetHost: "devbox.tailnet.ts.net",
      manifestHost: "devbox",
      osHostname: "devbox.local",
    }),
  ).toBe(true);
  expect(
    isLocalStorageReviewHost({
      targetHost: "fleet-alias",
      manifestHost: "devbox",
      explicitIsLocalHost: true,
    }),
  ).toBe(true);
  expect(
    isLocalStorageReviewHost({
      targetHost: "devbox",
      manifestHost: "devbox",
      explicitIsLocalHost: false,
    }),
  ).toBe(false);
  expect(
    isLocalStorageReviewHost({
      targetHost: "other-host",
      manifestHost: "devbox",
      osHostname: "devbox.local",
    }),
  ).toBe(false);
});

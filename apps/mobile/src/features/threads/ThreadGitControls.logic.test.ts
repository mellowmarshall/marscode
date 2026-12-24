import { expect, it } from "vite-plus/test";

import { compactBranchLabel as compactMenuBranchLabel } from "@t3tools/client-runtime/checkout-branch";

it("keeps emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feature/😀-long-branch-name-😀-for-me")).toBe("feature/…-for-me");
});

it("keeps flag emoji whole at both cuts of a long branch name", () => {
  expect(compactMenuBranchLabel("feat/ab🇺🇸-12345678901234567890")).toBe("feat/ab…34567890");
  expect(compactMenuBranchLabel("feature/12345678901234567890-🇺🇸123456")).toBe("feature/1…123456");
  expect(compactMenuBranchLabel("feature/12345678901234567890-🇺🇸\u{1D165}1234")).toBe(
    "feature/1…1234",
  );
});

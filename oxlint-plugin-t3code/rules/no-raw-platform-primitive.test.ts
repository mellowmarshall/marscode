import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-platform-primitive", {
  filename: "apps/web/src/devtools/Example.tsx",
});

describe("t3code/no-raw-platform-primitive", () => {
  rule.valid(
    "allows canonical wrappers from primitives.json",
    `
      const text = formatDayAwareTimestamp(iso, timestampFormat);
      await writeTextToClipboard(text);
      const saved = getLocalStorageItem("k", schema);
      const stop = observeIntersection(el, onChange);
    `,
  );

  rule.valid(
    "allows unrelated properties named localStorage or clipboard on non-global objects",
    `
      const x = config.localStorage;
      const y = customObj.clipboard.writeText("ok");
      const n = count.toLocaleString();
    `,
  );

  rule.invalid(
    "reports new Intl.DateTimeFormat",
    `const fmt = new Intl.DateTimeFormat(undefined, { hour: "numeric" });`,
  );

  rule.invalid(
    "reports Intl.DateTimeFormat called without new",
    `const fmt = Intl.DateTimeFormat("en-US");`,
  );

  rule.invalid(
    "reports Date.prototype.toLocaleTimeString and toLocaleDateString",
    `
      const a = new Date().toLocaleTimeString();
      const b = new Date().toLocaleDateString();
    `,
  );

  rule.invalid(
    "reports manual Date.prototype.getHours and getMinutes formatting",
    `const hhmm = \`\${d.getHours()}:\${d.getMinutes()}\`;`,
  );

  rule.invalid(
    "reports navigator.clipboard.writeText and optional chaining",
    `
      void navigator.clipboard.writeText("hello");
      void window.navigator.clipboard?.readText();
    `,
  );

  rule.invalid(
    "reports raw IntersectionObserver construction",
    `
      const a = new IntersectionObserver(cb);
      const b = new window.IntersectionObserver(cb);
    `,
  );

  rule.invalid(
    "reports raw localStorage and window.localStorage access",
    `
      const a = localStorage.getItem("k");
      window.localStorage.setItem("k", "v");
      const b = globalThis.localStorage;
    `,
  );
});

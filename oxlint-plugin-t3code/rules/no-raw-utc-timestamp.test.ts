import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-raw-utc-timestamp", {
  filename: "apps/web/src/devtools/Example.tsx",
});

describe("t3code/no-raw-utc-timestamp", () => {
  rule.valid(
    "allows formatting timestamps through timestampFormat helpers",
    `
      const el = (
        <span>
          {formatDayAwareTimestamp(f.timestampUtc, timestampFormat) || f.timestampUtc}
        </span>
      );
    `,
  );

  rule.valid(
    "allows passing raw timestamp props into components or sorting by timestamp",
    `
      const el = <TimeBadge iso={f.timestampUtc} />;
      const sorted = items.toSorted((a, b) => b.timestampUtc.localeCompare(a.timestampUtc));
    `,
  );

  rule.valid(
    "allows slicing non-timestamp identifiers",
    `const shortId = entry.threadId.slice(0, 10);`,
  );

  rule.invalid(
    "reports slicing and replacing T on an ISO timestamp",
    `const text = f.timestampUtc.slice(0, 19).replace("T", " ");`,
  );

  rule.invalid(
    "reports slicing a UTC date off toISOString",
    `const day = new Date().toISOString().slice(0, 10);`,
  );

  rule.invalid(
    "reports slicing raw ISO date from a timestamp field",
    `const day = cargoLastRun.slice(0, 10);`,
  );

  rule.invalid(
    "reports rendering raw timestampUtc directly in JSX",
    `const el = <span>{f.timestampUtc}</span>;`,
  );

  rule.invalid(
    "reports rendering raw scanned_at directly in JSX",
    `const el = <span>{scan.hostScan.scanned_at}</span>;`,
  );
});

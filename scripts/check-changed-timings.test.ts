import { assert, describe, it } from "@effect/vitest";

import { formatCheckStepOutput, formatKnipStepOutput } from "./check-changed-timings.ts";

const SAMPLE_CHECK_OUTPUT = `Found 0 warnings and 0 errors.
Finished in 69.6s on 9390 files with 337 rules using 16 threads.

Rule timings:
Rule                                                 Time (ms)  Relative  Calls  Source
---------------------------------------------------  ---------  --------  -----  ----------
typescript/effecttsgo/no-floating-effect              31200.50     50.0%   9390  type-aware
t3code/no-inline-schema-compile                        8400.25     13.5%   9390  js-plugin
oxc/bad-comparison-sequence                             420.10      0.7%   9390  native

JS plugin runtime:
  Total:               12.400s
  Rule callbacks:      8.400s
  Shared overhead:     4.000s`;

const SAMPLE_KNIP_OUTPUT = `Unused exports (1)
Foo  function  packages/shared/src/foo.ts:1:1

Name                   size      min        max     median         sum    %
--------------------  -----  -------  ---------  ---------  ----------  ---
build                     1  28772ms  28789.7ms  28789.7ms  28781.31ms  94%
walkAndAnalyze            1  26491ms  26508.0ms  26508.0ms  26499.61ms  87%
parseFile             13076   0.01ms    958.4ms     0.15ms  11461.26ms  37%
analyzeGraph              1   1568ms   1569.7ms   1569.7ms   1569.19ms   5%

Total running time: 47s (+887ms startup)`;

describe("check:changed granular sub-step timings", () => {
  it("strips verbose vp lint rule timings at or under 30s IPC-weighted and emits breakdown above 30s", () => {
    const fast = formatCheckStepOutput(SAMPLE_CHECK_OUTPUT, 12.5, 1);
    assert.strictEqual(
      fast,
      "Found 0 warnings and 0 errors.\nFinished in 69.6s on 9390 files with 337 rules using 16 threads.",
    );

    const slowHostUnderThreshold = formatCheckStepOutput(SAMPLE_CHECK_OUTPUT, 45, 0.6);
    assert.isFalse(slowHostUnderThreshold.includes("check sub-step timings"));

    const slow = formatCheckStepOutput(SAMPLE_CHECK_OUTPUT, 69.6, 1);
    assert.isTrue(slow.includes("check sub-step timings (over 30s IPC-weighted; 69.6s):"));
    assert.isTrue(
      slow.includes("js-plugin runtime: 12.40s (callbacks 8.40s, shared overhead 4.00s)"),
    );
    assert.isTrue(
      slow.includes("rule time by source: type-aware 31.2s, js-plugin 8.4s, native 0.4s"),
    );
    assert.isTrue(slow.includes("typescript/effecttsgo/no-floating-effect (type-aware)"));

    const fastHostOverThreshold = formatCheckStepOutput(SAMPLE_CHECK_OUTPUT, 25, 1.5);
    assert.isTrue(
      fastHostOverThreshold.includes(
        "check sub-step timings (over 30s IPC-weighted; 25.0s raw, 37.5s normalized (IPC 1.5x)):",
      ),
    );
  });

  it("strips verbose knip performance table at or under 30s IPC-weighted and emits breakdown above 30s", () => {
    const fast = formatKnipStepOutput({
      output: SAMPLE_KNIP_OUTPUT,
      fingerprintSeconds: 0.4,
      cacheSyncSeconds: 0.1,
      knipSeconds: 18,
      ipcFactor: 1,
    });
    assert.strictEqual(fast, "Unused exports (1)\nFoo  function  packages/shared/src/foo.ts:1:1");

    const slow = formatKnipStepOutput({
      output: SAMPLE_KNIP_OUTPUT,
      fingerprintSeconds: 0.4,
      cacheSyncSeconds: 0.1,
      knipSeconds: 47.6,
      ipcFactor: 1,
    });
    assert.isTrue(slow.includes("knip sub-step timings (over 30s IPC-weighted; 48.1s):"));
    assert.isTrue(slow.includes("fingerprint: 0.4s"));
    assert.isTrue(slow.includes("cache-sync: 0.1s"));
    assert.isTrue(slow.includes("knip cli: 47.6s (Total running time: 47s (+887ms startup))"));
    assert.isTrue(slow.includes("build (94%)"));
    assert.isTrue(slow.includes("parseFile (37%)"));
  });

  it("parses ANSI-colored timing tables without leaking debug rows", () => {
    const ansiCheck = `\u001b[32mFound 0 warnings and 0 errors.\u001b[0m\n\n\u001b[1mRule timings:\u001b[0m\n\u001b[33mtypescript/no-floating-promises\u001b[0m  1200.00  90.0%  100  type-aware\n`;
    assert.strictEqual(
      formatCheckStepOutput(ansiCheck, 10, 1),
      "\u001b[32mFound 0 warnings and 0 errors.\u001b[0m",
    );
    const slowAnsiCheck = formatCheckStepOutput(ansiCheck, 40, 1);
    assert.isTrue(slowAnsiCheck.includes("typescript/no-floating-promises (type-aware)"));

    const ansiKnip = `\u001b[31mUnused files (1)\u001b[0m\n\n\u001b[1mName  size  min  max  median  sum  %\u001b[0m\nbuild  1  5000ms  5000ms  5000ms  5000ms  95%\n\u001b[2mTotal running time: 35s (+200ms startup)\u001b[0m`;
    assert.strictEqual(
      formatKnipStepOutput({
        output: ansiKnip,
        fingerprintSeconds: 0.2,
        cacheSyncSeconds: 0.1,
        knipSeconds: 5,
      }),
      "\u001b[31mUnused files (1)\u001b[0m",
    );
    const slowAnsiKnip = formatKnipStepOutput({
      output: ansiKnip,
      fingerprintSeconds: 0.2,
      cacheSyncSeconds: 0.1,
      knipSeconds: 35,
    });
    assert.isTrue(slowAnsiKnip.includes("build (95%)"));
  });
});

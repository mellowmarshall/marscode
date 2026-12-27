import { defineConfig } from "vite-plus";
import "vite-plus/test/config";

// Astro reads astro.config.mjs. This file only configures `vp run` tasks.
export default defineConfig({
  // scripts/typecheck.test.ts runs the whole `astro check`.
  test: { testTimeout: 60_000 },
  run: {
    tasks: {
      build: {
        command:
          "node scripts/stage-install-scripts.mjs && astro build && node scripts/copy-docs.mjs",
        dependsOn: ["@t3tools/docs#build"],
        // Vite+ passes a cached task only the env it lists. stats.ts reads both.
        cache: { env: ["T3CODE_GITHUB_STARS"], untrackedEnv: ["GITHUB_TOKEN"] },
      },
      // Astro writes .astro/*.d.ts under its root, so the check runs on a scratch copy
      // (scripts/typecheck.mjs). `astro dev` and `astro build` still write .astro here,
      // which is not an input to the check.
      typecheck: {
        command: "node scripts/typecheck.mjs",
        cache: { input: [{ auto: true }, "!.astro/**"] },
      },
      test: {
        command: "vp test run",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests;
          // ignore Astro's generated .astro/ directory to match typecheck above.
          input: [
            { auto: true },
            "!.astro/**",
            "!**/node_modules/.vite/**",
            "!**/node_modules/.vitest-cache/**",
          ],
          output: [],
          untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
        },
      },
    },
  },
});

import { defineConfig } from "vite-plus";
import "vite-plus/test/config";

// Astro reads astro.config.mjs. This file only configures `vp run` tasks.
export default defineConfig({
  // scripts/typecheck.test.ts runs the whole `astro check`.
  test: { testTimeout: 60_000 },
  run: {
    tasks: {
      // Astro writes .astro/*.d.ts under its root, so the check runs on a scratch copy
      // (scripts/typecheck.mjs). `astro dev` and `astro build` still write .astro here,
      // which is not an input to the check.
      typecheck: {
        command: "node scripts/typecheck.mjs",
        cache: { input: [{ auto: true }, "!.astro/**"] },
      },
    },
  },
});

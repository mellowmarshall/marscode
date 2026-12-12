import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: { bin: "src/cli.ts" },
    outDir: "dist",
    platform: "node",
    clean: true,
    dts: false,
    sourcemap: false,
    deps: { alwaysBundle: [/^@t3tools\//] },
  },
});

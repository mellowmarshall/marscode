// @effect-diagnostics nodeBuiltinImport:off - loads the real Metro config from disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const mobileRoot = NodePath.resolve(__dirname, "..");
const generatedRoot = NodePath.join(mobileRoot, ".generated");
const requireFromMobile = NodeModule.createRequire(NodePath.join(mobileRoot, "package.json"));

// Every file under .generated/ with its size and mtime; empty when the folder is missing.
function generatedState() {
  if (!NodeFS.existsSync(generatedRoot)) return [];
  return NodeFS.readdirSync(generatedRoot, { recursive: true })
    .map(String)
    .sort()
    .map((file) => {
      const stat = NodeFS.statSync(NodePath.join(generatedRoot, file));
      return `${file} ${stat.isDirectory() ? "dir" : `${stat.size} ${stat.mtimeMs}`}`;
    });
}

describe("metro.config.js", () => {
  // knip calls a function config with its plugin options; tests call it with nothing.
  it("writes nothing under .generated/ when a check tool loads it", async () => {
    const before = generatedState();
    const load: (options?: unknown) => Promise<{
      resolver: { extraNodeModules: Record<string, string> };
    }> = requireFromMobile("./metro.config.js");
    for (const options of [undefined, { cwd: mobileRoot, isProduction: false }]) {
      const config = await load(options);
      // The config still points Metro at the generated modules it creates when it bundles.
      expect(config.resolver.extraNodeModules["@t3tools/mobile-device-stream"]).toBe(
        NodePath.join(generatedRoot, "device-stream"),
      );
    }
    expect(generatedState()).toEqual(before);
  });
});

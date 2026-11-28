// @effect-diagnostics nodeBuiltinImport:off - loads the real Metro config from disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

const mobileRoot = NodePath.resolve(__dirname, "..");
const workspaceRoot = NodePath.resolve(mobileRoot, "../..");
const requireFromMobile = NodeModule.createRequire(NodePath.join(mobileRoot, "package.json"));
const { isMetroDefaults }: { isMetroDefaults: (value: unknown) => boolean } =
  requireFromMobile("./metroDefaults.js");

// The app's top-level files at the same depth, with no .generated/ yet, so any write shows up.
const scratch = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-metro-config-")),
);
const copy = NodePath.join(scratch, "apps", "mobile");
NodeFS.mkdirSync(copy, { recursive: true });
for (const entry of NodeFS.readdirSync(mobileRoot, { withFileTypes: true })) {
  if (entry.isFile()) {
    NodeFS.copyFileSync(NodePath.join(mobileRoot, entry.name), NodePath.join(copy, entry.name));
  }
}
NodeFS.symlinkSync(
  NodePath.join(mobileRoot, "node_modules"),
  NodePath.join(copy, "node_modules"),
  "junction",
);
NodeFS.symlinkSync(
  NodePath.join(workspaceRoot, "node_modules"),
  NodePath.join(scratch, "node_modules"),
  "junction",
);
afterAll(() => NodeFS.rmSync(scratch, { recursive: true, force: true }));

// Records each write under .generated/ when it is requested, before it can fail or finish.
const writeLog = NodePath.join(scratch, "writes.log");
const recorder = NodePath.join(scratch, "record-writes.cjs");
NodeFS.writeFileSync(
  recorder,
  `const fs = require("node:fs");
  const record = (target) => {
    if (String(target).includes(".generated")) fs.appendFileSync(${JSON.stringify(writeLog)}, target + "\\n");
  };
  for (const [owner, names] of [
    [fs, ["mkdirSync", "writeFileSync"]],
    [fs.promises, ["mkdir", "writeFile"]],
  ]) {
    for (const name of names) {
      const original = owner[name];
      owner[name] = (target, ...rest) => (record(target), original.call(owner, target, ...rest));
    }
  }`,
);

// Loads the copy in its own process and lets that process end by itself, so generation that
// was started but not awaited still runs before the check.
function loadCopy(argument: string) {
  NodeFS.rmSync(writeLog, { force: true });
  const script = `
    const load = require(process.argv[1]);
    const argument = ${argument};
    load(argument).then((config) => {
      if (!config.resolver.extraNodeModules["@t3tools/mobile-device-stream"]) process.exitCode = 2;
    });`;
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    ["-r", recorder, "-e", script, NodePath.join(copy, "metro.config.js")],
    { cwd: copy, encoding: "utf8" },
  );
  const writes = NodeFS.existsSync(writeLog)
    ? NodeFS.readFileSync(writeLog, "utf8").split("\n").filter(Boolean)
    : [];
  return { ...result, writes };
}

describe("metro.config.js", () => {
  // knip calls a function config with its plugin options; tests call it with nothing.
  it.each([
    ["no argument", "undefined"],
    ["knip's plugin options", `{ cwd: process.cwd(), isProduction: false }`],
  ])("writes nothing under .generated/ when loaded with %s", (_name, argument) => {
    const result = loadCopy(argument);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.writes).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(copy, ".generated"))).toBe(false);
  });

  // Proves the recorder sees a write: with Metro's defaults the config starts generating. The
  // copy has no generator scripts, so the run fails after it asks for .generated/.
  it("starts generating .generated/ when Metro loads it", () => {
    const result = loadCopy(`require("expo/metro-config").getDefaultConfig(process.cwd())`);
    expect(result.status).not.toBe(0);
    expect(result.writes).toContain(NodePath.join(copy, ".generated", "third-party-licenses"));
    NodeFS.rmSync(NodePath.join(copy, ".generated"), { recursive: true, force: true });
  });

  // Generation depends on this check, so a renamed default field must fail here, not in a bundle.
  it("recognizes Metro's and Expo's default configs and nothing else", async () => {
    const expoMetroConfig = NodePath.dirname(
      requireFromMobile.resolve("@expo/metro-config/package.json", {
        paths: [requireFromMobile.resolve("expo/package.json")],
      }),
    );
    const metroConfig: { getDefaultConfig: (root: string) => Promise<unknown> } =
      NodeModule.createRequire(NodePath.join(expoMetroConfig, "package.json"))(
        "@expo/metro/metro-config",
      );
    const expoConfig: { getDefaultConfig: (root: string) => unknown } =
      requireFromMobile("expo/metro-config");
    expect(isMetroDefaults(await metroConfig.getDefaultConfig(mobileRoot))).toBe(true);
    expect(isMetroDefaults(expoConfig.getDefaultConfig(mobileRoot))).toBe(true);
    expect(isMetroDefaults(undefined)).toBe(false);
    expect(isMetroDefaults({ cwd: mobileRoot, isProduction: false })).toBe(false);
  });
});

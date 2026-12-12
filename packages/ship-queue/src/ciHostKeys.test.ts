// oxlint-disable effecttsgo/node-builtin-import -- CI keys on the host: data paths, evidence packs, the host GPU and video env, Doppler tokens, and exact tool pins.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { validateCiHostsManifest } from "./ciHosts.ts";
import { dataPathsScript, readDataPathsResult } from "./ciDataPaths.ts";
import { mintJobDopplerTokens, revokeJobDopplerTokens } from "./ciDopplerTokens.ts";
import { evidencePackScript, unpackEvidence } from "./ciEvidence.ts";
import { unmatchedExactPins } from "./ciToolPins.ts";
import { parseShipDeclaration } from "./declaration.ts";
import type { DopplerHttpClient } from "./dopplerBroker.ts";
import { HOST_MEDIA_ENV_SH, readHostMediaEnv } from "./hostMediaEnv.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0).toReversed()) {
    if (NodeFS.existsSync(d)) NodeFS.chmodSync(d, 0o755);
    NodeFS.rmSync(d, { recursive: true, force: true });
  }
});
function tmp(prefix: string): string {
  const d = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));
  dirs.push(d);
  return d;
}
const bash = (script: string, cwd: string, env: Record<string, string> = {}) =>
  NodeChildProcess.spawnSync("bash", ["-c", script], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...env },
  });

describe("ship_ci_path", () => {
  it("makes the declared paths under the data root, and names one only an admin can make", async () => {
    const root = tmp("sq-paths-");
    NodeFS.mkdirSync(NodePath.join(root, "locked"));
    NodeFS.mkdirSync(NodePath.join(root, "store"));
    const paths = ["store", "repo-ci/target"];
    const made = bash(dataPathsScript(`'${root}'`, paths), "/");
    const ok = readDataPathsResult("ci-1", paths, {
      exitCode: made.status ?? 1,
      stdout: made.stdout,
      stderr: made.stderr,
    });
    expect(ok).toEqual({
      ok: true,
      lines: [
        `PROVISION host=ci-1 path=${root}/store result=ok`,
        `PROVISION host=ci-1 path=${root}/repo-ci/target result=created`,
      ],
    });
    expect(NodeFS.statSync(NodePath.join(root, "repo-ci/target")).isDirectory()).toBe(true);
    NodeFS.chmodSync(NodePath.join(root, "locked"), 0o555);
    dirs.push(NodePath.join(root, "locked"));
    const denied = bash(dataPathsScript(`'${root}'`, ["locked/sub"]), "/");
    const res = readDataPathsResult("ci-1", ["locked/sub"], {
      exitCode: denied.status ?? 1,
      stdout: denied.stdout,
      stderr: denied.stderr,
    });
    expect(res).toMatchObject({
      ok: false,
      reason: `ci_host_missing_path host=ci-1 path=${root}/locked/sub`,
    });
  });
});

describe("ship_ci_evidence", () => {
  it("packs the declared paths with a manifest, and unpacks only regular files inside the job's directory", async () => {
    const wt = tmp("sq-evidence-wt-");
    NodeFS.mkdirSync(NodePath.join(wt, "test-results", "trace"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(wt, "test-results", "report.txt"), "1 failed\n");
    NodeFS.writeFileSync(NodePath.join(wt, "test-results", "trace", "run.webm"), "video");
    NodeFS.symlinkSync("/etc/passwd", NodePath.join(wt, "test-results", "link"));
    // A branch that plants a symlink where a manifest once went: its target is never opened.
    const victim = NodePath.join(tmp("sq-evidence-victim-"), "precious.txt");
    NodeFS.writeFileSync(victim, "keep me\n");
    NodeFS.symlinkSync(victim, NodePath.join(wt, ".ship-queue-evidence.txt"));
    const packed = bash(
      evidencePackScript({ jobId: "1001", exitCode: 3, paths: ["test-results", "absent"] }),
      wt,
    );
    expect(packed.status).toBe(0);
    const dest = NodePath.join(tmp("sq-evidence-dest-"), "ci-1");
    const out = await unpackEvidence({ run: nodeProcessRunner, base64: packed.stdout, dest });
    expect(out).toEqual({ ok: true, files: 3 });
    expect(NodeFS.readFileSync(NodePath.join(dest, "test-results", "report.txt"), "utf8")).toBe(
      "1 failed\n",
    );
    const manifest = NodeFS.readFileSync(NodePath.join(dest, ".ship-queue-evidence.txt"), "utf8");
    expect(manifest).toContain("job 1001: exit 3");
    expect(manifest.indexOf("report.txt")).toBeLessThan(manifest.indexOf("run.webm"));
    expect(NodeFS.existsSync(NodePath.join(dest, "test-results", "link"))).toBe(false);
    expect(NodeFS.readFileSync(victim, "utf8")).toBe("keep me\n");
    expect(await unpackEvidence({ run: nodeProcessRunner, base64: "", dest })).toEqual({
      ok: false,
      why: "the declared paths held nothing",
    });
  });
});

describe("host GPU and video env", () => {
  it("gives a CI step the host's Chrome GPU path and WebKit word only while the records say they work", () => {
    const home = tmp("sq-media-");
    const rec = NodePath.join(home, ".local/share/ship-queue-ci");
    NodeFS.mkdirSync(rec, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(rec, "chrome-gpu"),
      "path=vulkan\nargs=--use-angle=vulkan --enable-features=Vulkan\nenv=MESA_VK_DEVICE_SELECT=1\nhardware=1\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(rec, "webkit-video"),
      "env=GST_PLUGIN_FEATURE_RANK=vah264dec:MAX\npresents=1\n",
    );
    const want = {
      SHIP_QUEUE_CHROME_GPU_ARGS: "--use-angle=vulkan --enable-features=Vulkan",
      SHIP_QUEUE_CHROME_GPU_ENV: "MESA_VK_DEVICE_SELECT=1",
      GST_PLUGIN_FEATURE_RANK: "vah264dec:MAX",
    };
    expect(readHostMediaEnv(home)).toEqual(want);
    const shell = bash(
      `${HOST_MEDIA_ENV_SH}\nprintf '%s|%s|%s' "$SHIP_QUEUE_CHROME_GPU_ARGS" "$SHIP_QUEUE_CHROME_GPU_ENV" "$GST_PLUGIN_FEATURE_RANK"`,
      home,
      { HOME: home },
    );
    expect(shell.stdout).toBe(Object.values(want).join("|"));
    // A record that names anything but switches and Mesa words is not taken: nothing from it runs.
    NodeFS.writeFileSync(
      NodePath.join(rec, "chrome-gpu"),
      "args=--x=1 $(touch pwned)\nenv=LD_PRELOAD=x\nhardware=1\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(rec, "webkit-video"),
      "env=GST_PLUGIN_FEATURE_RANK=a;b\npresents=1\n",
    );
    expect(readHostMediaEnv(home)).toEqual({});
    const refused = bash(
      `${HOST_MEDIA_ENV_SH}\nprintf '%s%s' "\${SHIP_QUEUE_CHROME_GPU_ARGS-unset}" "\${GST_PLUGIN_FEATURE_RANK-unset}"`,
      home,
      { HOME: home },
    );
    expect(refused.stdout).toBe("unsetunset");
    expect(NodeFS.existsSync(NodePath.join(home, "pwned"))).toBe(false);
  });
});

describe("ship_ci_doppler", () => {
  it("mints one read token per declared config and the project's config list, and revokes them after", async () => {
    const root = tmp("sq-doppler-");
    NodeFS.mkdirSync(NodePath.join(root, "jobs", "1001"), { recursive: true });
    const calls: string[] = [];
    // Doppler's API, as the broker speaks to it (the only network fake here).
    const http: DopplerHttpClient = async ({ method, path, body }) => {
      calls.push(`${method} ${path}`);
      if (method === "POST") {
        return {
          status: 200,
          body: {
            token: {
              key: `dp.st.${String(body?.config)}`,
              slug: `s-${String(body?.config)}`,
              access: "read",
              expires_at: "x",
            },
          },
        };
      }
      if (method === "GET")
        return { status: 200, body: { configs: [{ name: "prd" }, { name: "sbx" }] } };
      return { status: 200, body: {} };
    };
    const decl = parseShipDeclaration(
      "ship_ci_secret=DOPPLER_TOKEN\nship_ci_doppler=app/prd\nship_ci_doppler=app/sbx\n",
    );
    const log: string[] = [];
    const deps = { run: nodeProcessRunner, http, login: async () => "dp.ct.login" };
    const env = await mintJobDopplerTokens({
      deps,
      root,
      jobId: "1001",
      decl,
      nowMs: 0,
      log: (t) => log.push(t),
    });
    expect(env).toEqual({
      DOPPLER_TOKEN_APP_PRD: "dp.st.prd",
      DOPPLER_TOKEN_APP_SBX: "dp.st.sbx",
      DOPPLER_CONFIGS_APP: "prd,sbx",
    });
    await revokeJobDopplerTokens({ deps, root, jobId: "1001", log: (t) => log.push(t) });
    expect(calls.filter((c) => c.startsWith("DELETE"))).toHaveLength(2);
    expect(log.at(-1)).toBe("ci doppler read tokens revoked");
    const none = await mintJobDopplerTokens({
      deps: { ...deps, login: async () => null },
      root,
      jobId: "1001",
      decl,
      nowMs: 0,
      log: (t) => log.push(t),
    });
    expect(none).toEqual({});
    expect(log.at(-1)).toContain("this host has no Doppler CLI login");
  });
});

describe("exact tool pins", () => {
  it("names a pin no CI host has, with what the hosts have", () => {
    const manifest = validateCiHostsManifest({
      schema: 1,
      hosts: [{ name: "hub", ssh: null, role: "ci", priority: 1, data_root: "~/data" }],
      toolchain: {
        git: { version: ">=2.40", probe: "git --version", install: null, base: true },
        pnpm: { version: ">=9.15 <10", probe: "pnpm --version", install: null },
      },
    }).manifest!;
    const probes = { hub: { git: "2.43.0", pnpm: "9.15.9" } };
    expect(unmatchedExactPins(["pnpm@>=9.15 <10", "pnpm@9.15.9"], manifest, probes)).toEqual([]);
    const [why] = unmatchedExactPins(["pnpm@9.15.0"], manifest, probes);
    expect(why).toMatch(/^ci_tool_pin_unmatched pin=pnpm@9\.15\.0 hosts_have=9\.15\.9 /);
    expect(why).toContain("pnpm@>=9.15 <10");
  });
});

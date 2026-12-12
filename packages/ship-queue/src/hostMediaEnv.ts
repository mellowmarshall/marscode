// oxlint-disable effecttsgo/node-builtin-import -- The CI host's browser GPU path and WebKit video word for a CI step, read from the records the host probes write (ci-chrome.sh, ci-webkit-video.sh).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Written by infra/ci-host/ci-chrome.sh: path, args, env, renderer, hardware. */
export const CHROME_GPU_RECORD_REL = ".local/share/ship-queue-ci/chrome-gpu";
/** Written by infra/ci-host/ci-webkit-video.sh: env, presents. */
export const WEBKIT_VIDEO_RECORD_REL = ".local/share/ship-queue-ci/webkit-video";

/**
 * Bash for a remote CI step, the legacy `ci_tool_env_sh` text: only while a record says the path
 * works, and only Chrome switches, GALLIUM_/MESA_ words and decoder ranks are taken from it, as
 * text; nothing from it is run. Holds no single quote.
 */
export const HOST_MEDIA_ENV_SH = [
  'unset SHIP_QUEUE_CHROME_GPU_ARGS SHIP_QUEUE_CHROME_GPU_ENV; sq_g="$HOME/.local/share/ship-queue-ci/chrome-gpu"; sq_a=""; sq_e=""; sq_h=""; if [ -r "$sq_g" ]; then while IFS="=" read -r sq_k sq_v; do case "$sq_k" in args) sq_a=$sq_v ;; env) sq_e=$sq_v ;; hardware) sq_h=$sq_v ;; esac; done < "$sq_g"; fi; case "$sq_a$sq_e" in *[!A-Za-z0-9=,._\\ -]*) sq_h=0 ;; esac; if [ "$sq_h" = 1 ]; then for sq_k in $sq_a; do case "$sq_k" in --[a-z]*) ;; *) sq_h=0 ;; esac; done; for sq_k in $sq_e; do case "$sq_k" in GALLIUM_[A-Z]*=*|MESA_[A-Z]*=*) ;; *) sq_h=0 ;; esac; done; fi; if [ "$sq_h" = 1 ] && [ -n "$sq_a" ]; then export SHIP_QUEUE_CHROME_GPU_ARGS="$sq_a" SHIP_QUEUE_CHROME_GPU_ENV="$sq_e"; fi; unset sq_g sq_a sq_e sq_h sq_k sq_v',
  'unset GST_PLUGIN_FEATURE_RANK; sq_w="$HOME/.local/share/ship-queue-ci/webkit-video"; sq_e=""; sq_p=""; sq_v=""; if [ -r "$sq_w" ]; then while IFS="=" read -r sq_k sq_v; do case "$sq_k" in env) sq_e=$sq_v ;; presents) sq_p=$sq_v ;; esac; done < "$sq_w"; fi; sq_v=${sq_e#GST_PLUGIN_FEATURE_RANK=}; case "$sq_e" in GST_PLUGIN_FEATURE_RANK=?*) case "$sq_v" in *[!A-Za-z0-9_:,]*) sq_p=0 ;; esac ;; *) sq_p=0 ;; esac; if [ "$sq_p" = 1 ]; then export GST_PLUGIN_FEATURE_RANK="$sq_v"; fi; unset sq_w sq_e sq_p sq_k sq_v',
].join("\n");

/** KEY=VALUE lines of a record; a later line wins, as the shell's `read` loop does. */
function readRecord(path: string): Map<string, string> {
  const out = new Map<string, string>();
  let text: string;
  try {
    text = NodeFS.readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out.set(line.slice(0, eq), line.slice(eq + 1));
  }
  return out;
}

/** The same rules as HOST_MEDIA_ENV_SH, for a local CI step's environment. */
export function readHostMediaEnv(homeDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  const gpu = readRecord(NodePath.join(homeDir, CHROME_GPU_RECORD_REL));
  const args = gpu.get("args") ?? "";
  const words = gpu.get("env") ?? "";
  let hardware = gpu.get("hardware") === "1" && /^[A-Za-z0-9=,._ -]*$/.test(`${args}${words}`);
  const split = (s: string) => s.split(/\s+/).filter(Boolean);
  if (hardware && !split(args).every((w) => /^--[a-z]/.test(w))) hardware = false;
  if (hardware && !split(words).every((w) => /^(GALLIUM_|MESA_)[A-Z][^=]*=/.test(w))) {
    hardware = false;
  }
  if (hardware && args) {
    env.SHIP_QUEUE_CHROME_GPU_ARGS = args;
    env.SHIP_QUEUE_CHROME_GPU_ENV = words;
  }
  const video = readRecord(NodePath.join(homeDir, WEBKIT_VIDEO_RECORD_REL));
  const word = video.get("env") ?? "";
  const rank = word.startsWith("GST_PLUGIN_FEATURE_RANK=")
    ? word.slice("GST_PLUGIN_FEATURE_RANK=".length)
    : "";
  if (video.get("presents") === "1" && /^[A-Za-z0-9_:,]+$/.test(rank)) {
    env.GST_PLUGIN_FEATURE_RANK = rank;
  }
  return env;
}

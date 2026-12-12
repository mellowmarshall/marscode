// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge host and Git inspection helpers without Effect/node_modules.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import type { SyncCliOptions } from "./marscode-sync-cli.ts";
import { parseGlibcVersionFromLdd } from "./marscode-sync-desktop-env.ts";
import { findCommandOnPath, runChecked, runCmd } from "./marscode-sync-install.ts";
import type { DesktopHostStatus } from "./marscode-sync-plan.ts";

export function detectHostGlibcVersion(): string | null {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone post-merge script runs from extracted base tree with no Effect runtime.
  if (NodeOS.platform() !== "linux") return null;
  try {
    const res = NodeChildProcess.spawnSync("ldd", ["--version"], { encoding: "utf8" });
    return parseGlibcVersionFromLdd(`${res.stdout ?? ""}\n${res.stderr ?? ""}`);
  } catch {
    return null;
  }
}

export function checkDesktopHost(appDir: string, envPath: string): DesktopHostStatus {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone post-merge script runs from extracted base tree with no Effect runtime.
  const platform = NodeOS.platform();
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone post-merge script runs from extracted base tree with no Effect runtime.
  const arch = NodeOS.arch();
  if (platform !== "linux" || arch !== "x64") {
    return { eligible: false, reason: `unsupported platform ${platform}/${arch}` };
  }
  if (!NodeFS.existsSync(appDir)) {
    return { eligible: false, reason: `app dir missing (${appDir})` };
  }
  try {
    NodeFS.accessSync(appDir, NodeFS.constants.W_OK);
  } catch {
    return { eligible: false, reason: `app dir not writable (${appDir})` };
  }
  if (!findCommandOnPath("cargo", envPath)) {
    return { eligible: false, reason: "cargo not found on PATH" };
  }
  return { eligible: true };
}

function parseRemoteBranch(baseRef: string): { readonly remote: string; readonly branch: string } {
  if (baseRef.startsWith("refs/remotes/")) {
    const rest = baseRef.slice("refs/remotes/".length);
    const slash = rest.indexOf("/");
    if (slash > 0) return { remote: rest.slice(0, slash), branch: rest.slice(slash + 1) };
  }
  if (baseRef.startsWith("refs/heads/")) {
    return { remote: "origin", branch: baseRef.slice("refs/heads/".length) };
  }
  const slash = baseRef.indexOf("/");
  if (slash > 0) return { remote: baseRef.slice(0, slash), branch: baseRef.slice(slash + 1) };
  return { remote: "origin", branch: baseRef || "main" };
}

export function resolveHeadSha(options: SyncCliOptions): string {
  if (options.explicitTargetSha && options.targetSha) {
    return runChecked("git", ["-C", options.primary, "rev-parse", options.targetSha], {
      cwd: options.primary,
    }).trim();
  }
  let targetRef = options.targetSha ?? "HEAD";
  if (!options.dryRun) {
    const { remote, branch } = parseRemoteBranch(options.baseRef);
    const fetched = runCmd("git", ["-C", options.primary, "fetch", "--quiet", remote, branch], {
      cwd: options.primary,
    });
    if (fetched.status === 0) {
      const rev = runCmd(
        "git",
        ["-C", options.primary, "rev-parse", "--verify", `${remote}/${branch}^{commit}`],
        { cwd: options.primary },
      );
      const fetchedSha = rev.status === 0 ? rev.stdout.trim() : "";
      if (fetchedSha) {
        if (
          !options.targetSha ||
          runCmd(
            "git",
            ["-C", options.primary, "merge-base", "--is-ancestor", options.targetSha, fetchedSha],
            {
              cwd: options.primary,
            },
          ).status === 0
        ) {
          targetRef = fetchedSha;
        }
      }
    }
  }
  return runChecked("git", ["-C", options.primary, "rev-parse", targetRef], {
    cwd: options.primary,
  }).trim();
}

export function listChangedFilesBetween(
  primary: string,
  fromSha: string,
  toSha: string,
): ReadonlyArray<string> | null {
  const verify = runCmd("git", ["-C", primary, "cat-file", "-e", `${fromSha}^{commit}`], {
    cwd: primary,
  });
  if (verify.status !== 0) return null;
  const diff = runCmd("git", ["-C", primary, "diff", "--name-only", `${fromSha}..${toSha}`], {
    cwd: primary,
  });
  if (diff.status !== 0) return null;
  return diff.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

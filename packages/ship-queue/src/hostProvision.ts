// @effect-diagnostics nodeBuiltinImport:off - CI host payload sync (infra/ci-host + MarsCode packages) and tool provisioning.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { shellSingleQuote } from "@t3tools/ssh/command";

import { syncProvisionHostExceptions } from "./ciExceptionsSync.ts";
import { loadCiHostsManifest, type CiHostEntry } from "./ciHosts.ts";
import { expandManifestWithObservedDeps, isObservedAptToolName } from "./ciObservedDeps.ts";
import { computeHostLacks, isToolOutOfScope } from "./ciToolVersion.ts";
import { execOnHost, probeCiHost, type HostExecDeps } from "./hostProbe.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import {
  buildPayloadBundles,
  missingPayloadBundles,
  PAYLOAD_BUNDLE_PACKAGES,
  PAYLOAD_BUNDLE_PATHS,
  payloadBundleCacheDir,
  readRemotePayloadSha,
  REMOTE_PAYLOAD_DIR,
  REMOTE_PAYLOAD_SHA_FILE,
  resolveTargetPayloadSha,
} from "./payloadBundles.ts";
import {
  buildWslProvisionLines,
  expandRootCommand,
  rootCommandOf,
  SELF_SUDO_TOKEN,
} from "./rootGrant.ts";
import { buildToolchainShellSetup, formatDataRootShell } from "./toolchainEnv.ts";
import type { ProcessRunner } from "./types.ts";

const BUNDLED_PACKAGE_CANDIDATES: ReadonlyArray<string> = [
  "packages/runlog",
  "packages/guard-protocol",
  "packages/host-guards",
  "packages/playbook",
];

const GUARD_SHIMMED_TOOLS: ReadonlySet<string> = new Set([
  "node",
  "git",
  "gh",
  "pnpm",
  "npm",
  "yarn",
  "bun",
  "pip",
  "pip3",
  "vp",
  "docker",
  "python3",
  "uv",
  "fly",
  "flyctl",
  "doppler",
]);

/**
 * The MarsCode paths to archive for `hosts sync`, read from the synced commit itself (never the
 * checkout's working tree): `infra/ci-host` and each bundled package that commit has. The commit
 * must have `infra/ci-host` and every package whose CLI the payload carries, so a payload never
 * pairs a built CLI with a missing installer.
 */
export async function resolveHostSyncPaths(
  run: ProcessRunner,
  marscodeRoot: string,
  sha: string,
): Promise<{ readonly paths: ReadonlyArray<string>; readonly error?: string | undefined }> {
  const wanted = ["infra/ci-host", ...BUNDLED_PACKAGE_CANDIDATES];
  const ls = await run({
    command: "git",
    args: ["-C", marscodeRoot, "ls-tree", "--name-only", sha, "--", ...wanted],
    cwd: marscodeRoot,
  });
  if (ls.exitCode !== 0) {
    return { paths: [], error: ls.stderr.trim() || `git ls-tree failed at ${sha}` };
  }
  const present = new Set(ls.stdout.split("\n").filter(Boolean));
  const paths = wanted.filter((rel) => present.has(rel));
  const required = ["infra/ci-host", ...PAYLOAD_BUNDLE_PACKAGES.map((p) => `packages/${p}`)];
  const missing = required.filter((rel) => !present.has(rel));
  return missing.length > 0
    ? { paths, error: `commit ${sha} lacks ${missing.join(", ")}, which the payload needs` }
    : { paths };
}

/** The one line an installer prints when it kept another install's CLI (ci-marscode-cli.sh). */
export const SKIPPED_INSTALL = /^[\w.-]+: warning: skipped .*$/m;

/**
 * Ships `marscode@sourceRef:infra/ci-host` + bundled MarsCode packages to a CI host, plus each
 * package's `dist/bin.mjs` built from that same commit (`buildPayloadBundles`, cached per commit).
 */
export async function syncCiHostPayload(input: {
  readonly host: CiHostEntry;
  readonly marscodeRoot: string;
  readonly sourceRef?: string | undefined;
  /** `payloadBundleCacheDir(...)`: where per-commit bundle builds are kept. */
  readonly bundleCacheDir: string;
  readonly deps?: HostExecDeps | undefined;
}): Promise<{
  readonly ok: boolean;
  readonly sha?: string | undefined;
  readonly paths: ReadonlyArray<string>;
  readonly error?: string | undefined;
}> {
  let paths: ReadonlyArray<string> = [];
  const ref = (input.sourceRef ?? "HEAD").trim();
  if (!ref || ref.startsWith("-") || /[\s\0]/.test(ref)) {
    return { ok: false, paths, error: `invalid sourceRef: ${JSON.stringify(input.sourceRef)}` };
  }
  const runLocal = input.deps?.runLocal ?? nodeProcessRunner;
  const rev = await runLocal({
    command: "git",
    args: [
      "-C",
      input.marscodeRoot,
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ref}^{commit}`,
    ],
    cwd: input.marscodeRoot,
  });
  if (rev.exitCode !== 0) {
    return { ok: false, paths, error: rev.stderr.trim() || `unknown ref ${ref}` };
  }
  const sha = rev.stdout.trim();
  const selected = await resolveHostSyncPaths(runLocal, input.marscodeRoot, sha);
  paths = selected.paths;
  if (selected.error) return { ok: false, paths, error: selected.error };
  const built = await buildPayloadBundles({
    marscodeRoot: input.marscodeRoot,
    sha,
    cacheDir: input.bundleCacheDir,
    run: runLocal,
  });
  if (!built.ok) return { ok: false, paths, error: built.error };
  // Every bundle is archived by its exact path, and a missing one stops the sync before the
  // host's working payload is replaced.
  const missing = missingPayloadBundles(built.dir);
  if (missing.length > 0) {
    return { ok: false, paths, error: `payload bundles missing: ${missing.join(", ")}` };
  }
  // The base64 payload goes to a file, not stdout: the process runner caps captured output.
  const payloadFile = NodePath.join(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-payload-")),
    "payload.b64",
  );
  let payload: string;
  try {
    const archive = await runLocal({
      command: "bash",
      args: [
        "-c",
        [
          "set -euo pipefail",
          "t=$(mktemp); trap 'rm -f \"$t\"' EXIT",
          "r=$1; sha=$2; b=$3; out=$4; bundles=$5; shift 5",
          'git -C "$r" archive --format=tar -o "$t" "$sha" -- "$@"',
          // The bundle paths are fixed package names (PAYLOAD_BUNDLE_PATHS), split on spaces.
          'tar -rf "$t" -C "$b" $bundles',
          'base64 < "$t" > "$out"',
        ].join("; "),
        "--",
        input.marscodeRoot,
        sha,
        built.dir,
        payloadFile,
        PAYLOAD_BUNDLE_PATHS.join(" "),
        ...paths,
      ],
      cwd: input.marscodeRoot,
    });
    if (archive.exitCode !== 0) {
      return {
        ok: false,
        paths,
        error: archive.stderr.trim() || `git archive exited ${archive.exitCode}`,
      };
    }
    payload = NodeFS.readFileSync(payloadFile, "utf8");
  } finally {
    NodeFS.rmSync(NodePath.dirname(payloadFile), { recursive: true, force: true });
  }
  const unpackScript = [
    `d=${REMOTE_PAYLOAD_DIR}`,
    'mkdir -p "$(dirname "$d")"',
    'next="$d.next.$$"',
    "trap 'rm -rf \"$next\"' EXIT",
    'rm -rf "$next" && mkdir -p "$next"',
    'python3 -c "import base64,sys; sys.stdout.buffer.write(base64.b64decode(sys.stdin.buffer.read()))" | tar -x -C "$next"',
    `printf '%s\\n' ${shellSingleQuote(sha)} > "$next/${REMOTE_PAYLOAD_SHA_FILE}"`,
    'swap() { rm -rf "$d" && mv "$next" "$d"; }',
    'if command -v flock >/dev/null 2>&1; then (flock -w 120 9 && swap) 9>"$d.lock"; else swap; fi',
  ].join(" && ");
  const unpack = await execOnHost(input.host, unpackScript, input.deps, {
    stdin: payload,
    timeoutMs: 120_000,
  });
  if (unpack.exitCode !== 0) {
    return {
      ok: false,
      sha,
      paths,
      error: unpack.stderr.trim() || `remote unpack exited ${unpack.exitCode}`,
    };
  }
  return {
    ok: true,
    sha,
    paths: [...paths, ...PAYLOAD_BUNDLE_PATHS],
  };
}

/** Provisions missing user-level tools (and optionally WSL/passwordless-sudo root tools) on one CI host. */
export async function provisionCiHost(input: {
  readonly queueRoot: string;
  readonly hostName: string;
  readonly manifestPath?: string | undefined;
  readonly marscodeRoot?: string | undefined;
  readonly sourceRef?: string | undefined;
  /** When true with `marscodeRoot`, skip payload upload if `.marscode-payload-sha` already matches and warn-continue on sync failure. */
  readonly syncPayloadIfStale?: boolean | undefined;
  /** Restrict provisioning to this subset of tool names (used by automated drift convergence). */
  readonly onlyTools?: ReadonlyArray<string> | undefined;
  /** When false, never executes root/sudo/WSL-root commands; owner root-grant approval remains required. */
  readonly allowRoot?: boolean | undefined;
  /** When set, only these catalog tools may run their `root` command (never co-drifted tools). */
  readonly allowedRootTools?: ReadonlyArray<string> | undefined;
  readonly onProgress?: ((line: string) => void) | undefined;
  readonly deps?: HostExecDeps | undefined;
}): Promise<{
  readonly ok: boolean;
  readonly message: string;
  readonly installedTools?: ReadonlyArray<string> | undefined;
  readonly skippedRootTools?: ReadonlyArray<string> | undefined;
  /** Tools whose installer kept another install's CLI that the new one has no flag parity with. */
  readonly skippedTools?: ReadonlyArray<string> | undefined;
}> {
  const loaded = loadCiHostsManifest({ overridePath: input.manifestPath });
  if (!loaded.ok || !loaded.manifest) {
    return { ok: false, message: loaded.errors.join("; ") };
  }
  const manifest = expandManifestWithObservedDeps(loaded.manifest, input.queueRoot);
  const host = manifest.hosts.find((h) => h.name === input.hostName);
  if (!host) return { ok: false, message: `no CI host ${input.hostName} in manifest` };

  if (input.marscodeRoot) {
    const bundleCacheDir = payloadBundleCacheDir(
      loaded.manifest.hosts,
      input.deps?.homeDir ?? NodeOS.homedir(),
    );
    if (!bundleCacheDir) {
      const detail = "the manifest has no local (ssh: null) host to build payload bundles on";
      if (input.syncPayloadIfStale) {
        input.onProgress?.(`PROVISION host=${host.name} sync result=warning: ${detail}`);
      } else {
        const msg = `PROVISION host=${host.name} sync result=failed: ${detail}`;
        input.onProgress?.(msg);
        return { ok: false, message: msg };
      }
    } else {
      let needsSync = true;
      let resolvedRef = input.sourceRef;
      if (input.syncPayloadIfStale) {
        const targetSha = await resolveTargetPayloadSha(
          input.marscodeRoot,
          input.sourceRef,
          input.deps,
        );
        if (targetSha) {
          resolvedRef = targetSha;
          const remoteSha = await readRemotePayloadSha(host, input.deps);
          if (remoteSha === targetSha) {
            needsSync = false;
            input.onProgress?.(
              `PROVISION host=${host.name} sync result=current (${targetSha.slice(0, 10)})`,
            );
          }
        }
      }
      if (needsSync) {
        const synced = await syncCiHostPayload({
          host,
          marscodeRoot: input.marscodeRoot,
          sourceRef: resolvedRef,
          bundleCacheDir,
          deps: input.deps,
        });
        if (!synced.ok) {
          if (input.syncPayloadIfStale) {
            input.onProgress?.(`PROVISION host=${host.name} sync result=warning: ${synced.error}`);
          } else {
            const msg = `PROVISION host=${host.name} sync result=failed: ${synced.error}`;
            input.onProgress?.(msg);
            return { ok: false, message: msg };
          }
        } else {
          input.onProgress?.(
            `PROVISION host=${host.name} sync result=ok (${synced.paths.join(", ")})`,
          );
        }
      }
    }
  }

  const probe = await probeCiHost({
    queueRoot: input.queueRoot,
    manifest,
    manifestPath: loaded.path ?? undefined,
    host,
    fresh: true,
    deps: input.deps,
  });
  if (!probe) {
    return { ok: false, message: `PROVISION host=${host.name} result=failed: host unreachable` };
  }

  const onlySpecs = input.onlyTools ? [...input.onlyTools] : null;
  const onlyNames = onlySpecs
    ? new Set(onlySpecs.map((spec) => spec.split("@", 1)[0] ?? spec).filter(Boolean))
    : null;
  const lacks = onlySpecs
    ? computeHostLacks(manifest, probe, "base", onlySpecs)
    : computeHostLacks(manifest, probe, "all");
  const lackingNames = new Set(lacks.map((l) => l.split("@", 1)[0] ?? ""));
  const setup = buildToolchainShellSetup({ dataRootShell: formatDataRootShell(host.data_root) });
  const envPrefix = `${setup}; export CI_HOST_PAYLOAD=${REMOTE_PAYLOAD_DIR} CI_DEVTOOLS=${REMOTE_PAYLOAD_DIR}`;
  const installedTools: string[] = [];
  const skippedRootTools: string[] = [];
  const skippedTools: string[] = [];
  let failed = "";

  for (const [toolName, spec] of Object.entries(manifest.toolchain)) {
    if (onlyNames && !onlyNames.has(toolName)) continue;
    // A tool for another OS is never installed, refresh or not (its installer refuses this OS).
    if (isToolOutOfScope(spec, probe.__os)) continue;
    if (!lackingNames.has(toolName) && (onlyNames || !spec.refresh)) continue;
    if (!spec.install) {
      if (lackingNames.has(toolName) && input.allowRoot === false) {
        skippedRootTools.push(toolName);
        input.onProgress?.(
          `PROVISION host=${host.name} tool=${toolName} result=skipped_needs_root`,
        );
      }
      continue;
    }
    const res = await execOnHost(host, `${envPrefix}\n${spec.install}`, input.deps, {
      timeoutMs: 15 * 60_000,
    });
    // An installer that kept another install's CLI (no flag parity) says so in one line: skipped, not failed.
    const skippedWhy = res.exitCode === 0 ? SKIPPED_INSTALL.exec(res.stdout)?.[0] : undefined;
    const line =
      res.exitCode !== 0
        ? `PROVISION host=${host.name} tool=${toolName} result=failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`
        : skippedWhy
          ? `PROVISION host=${host.name} tool=${toolName} result=skipped: ${skippedWhy}`
          : `PROVISION host=${host.name} tool=${toolName} result=installed`;
    input.onProgress?.(line);
    if (res.exitCode !== 0) {
      if (!failed) failed = line;
    } else if (skippedWhy) {
      skippedTools.push(toolName);
    } else {
      installedTools.push(toolName);
    }
  }

  const allowRoot = input.allowRoot !== false;
  const allowedRootSet = input.allowedRootTools ? new Set(input.allowedRootTools) : null;
  const selfRootToken = allowRoot ? (host.wsl ?? (host.sudo ? SELF_SUDO_TOKEN : "")) : "";
  if (selfRootToken && probe.__os && probe.__home) {
    const rootCmds: string[] = [];
    const rootToolsAttempted: string[] = [];
    try {
      for (const toolName of lackingNames) {
        if (onlyNames && !onlyNames.has(toolName)) continue;
        if (allowedRootSet && !allowedRootSet.has(toolName)) continue;
        // Synthetic observed `apt:<pkg>` entries always require explicit owner approval via allowedRootTools.
        if (isObservedAptToolName(toolName) && !allowedRootSet?.has(toolName)) {
          skippedRootTools.push(toolName);
          input.onProgress?.(
            `PROVISION host=${host.name} tool=${toolName} result=skipped_needs_root`,
          );
          continue;
        }
        const rcmd = rootCommandOf(manifest.toolchain[toolName], probe.__os);
        if (rcmd) {
          rootCmds.push(expandRootCommand(rcmd, probe.__home));
          rootToolsAttempted.push(toolName);
        }
      }
      if (rootCmds.length > 0) {
        let rootOk = true;
        for (const cmd of buildWslProvisionLines(selfRootToken, rootCmds)) {
          const res = await execOnHost(host, cmd, input.deps, { timeoutMs: 15 * 60_000 });
          const line =
            res.exitCode === 0
              ? `PROVISION host=${host.name} root result=ran`
              : `PROVISION host=${host.name} root result=failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`;
          input.onProgress?.(line);
          if (res.exitCode !== 0) {
            rootOk = false;
            if (!failed) failed = line;
            break;
          }
        }
        if (rootOk) {
          for (const toolName of rootToolsAttempted) {
            if (!installedTools.includes(toolName)) installedTools.push(toolName);
          }
        }
      }
    } catch (err) {
      const line = `PROVISION host=${host.name} root result=failed: ${err instanceof Error ? err.message : String(err)}`;
      input.onProgress?.(line);
      if (!failed) failed = line;
    }
  }

  const guards = loaded.manifest.guards;
  const targetLacking = onlyNames
    ? [...lackingNames].filter((name) => onlyNames.has(name))
    : [...lackingNames];
  const shouldRefreshGuards =
    guards !== undefined &&
    (!onlyNames || targetLacking.some((name) => GUARD_SHIMMED_TOOLS.has(name)));
  let guardsRefreshed = false;
  if (shouldRefreshGuards) {
    const res = await execOnHost(host, `${envPrefix}\n${guards.install}`, input.deps, {
      timeoutMs: 15 * 60_000,
    });
    const guardsSkipped = res.exitCode === 0 ? SKIPPED_INSTALL.exec(res.stdout)?.[0] : undefined;
    const line =
      res.exitCode !== 0
        ? `PROVISION host=${host.name} guards result=failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`
        : guardsSkipped
          ? `PROVISION host=${host.name} guards result=skipped: ${guardsSkipped}`
          : `PROVISION host=${host.name} guards result=installed`;
    input.onProgress?.(line);
    if (res.exitCode !== 0) {
      if (!failed) failed = line;
    } else if (!guardsSkipped) {
      guardsRefreshed = true;
    }
  }

  if (installedTools.length > 0 || guardsRefreshed) {
    const afterProbe = await probeCiHost({
      queueRoot: input.queueRoot,
      manifest,
      manifestPath: loaded.path ?? undefined,
      host,
      fresh: true,
      deps: input.deps,
    });
    if (!failed) {
      if (!afterProbe) {
        failed = `PROVISION host=${host.name} result=failed: host unreachable after install`;
        input.onProgress?.(failed);
      } else {
        const verifiedTools = new Set<string>([
          ...installedTools,
          ...(guardsRefreshed ? targetLacking.filter((name) => GUARD_SHIMMED_TOOLS.has(name)) : []),
        ]);
        if (verifiedTools.size > 0) {
          const remainingLacks = onlySpecs
            ? computeHostLacks(manifest, afterProbe, "base", onlySpecs)
            : computeHostLacks(manifest, afterProbe, "all");
          const stillDrifted = remainingLacks.filter((lack) =>
            verifiedTools.has(lack.split("@", 1)[0] ?? ""),
          );
          if (stillDrifted.length > 0) {
            failed = `PROVISION host=${host.name} result=failed: still drifted after install (${stillDrifted.join(", ")})`;
            input.onProgress?.(failed);
          }
        }
      }
    }
  }

  if (host.ssh !== null && !onlyNames) {
    const excErr = await syncProvisionHostExceptions(host, input.onProgress, input.deps);
    if (excErr && !failed) failed = excErr;
  }

  return failed
    ? { ok: false, message: failed, installedTools, skippedRootTools, skippedTools }
    : {
        ok: true,
        message: `Provisioned ${host.name}`,
        installedTools,
        skippedRootTools,
        skippedTools,
      };
}

// oxlint-disable effecttsgo/node-builtin-import -- Archives and atomically unpacks MarsCode CI host payloads (infra/ci-host + bundled CLIs).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { shellSingleQuote } from "@t3tools/ssh/command";

import type { CiHostEntry } from "./ciHosts.ts";
import { execOnHost, type HostExecDeps } from "./hostProbe.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import {
  buildPayloadBundles,
  clearHostSyncStamp,
  missingPayloadBundles,
  PAYLOAD_BUNDLE_PACKAGES,
  PAYLOAD_BUNDLE_PATHS,
  REMOTE_PAYLOAD_DIR,
  REMOTE_PAYLOAD_SHA_FILE,
} from "./payloadBundles.ts";
import type { ProcessRunner } from "./types.ts";

const BUNDLED_PACKAGE_CANDIDATES: ReadonlyArray<string> = [
  "packages/runlog",
  "packages/guard-protocol",
  "packages/host-guards",
  "packages/playbook",
];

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
  /** When provided, clears any local pre-route sync success stamp before swapping the remote payload. */
  readonly queueRoot?: string | undefined;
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
  if (input.queueRoot) clearHostSyncStamp(input.queueRoot, input.host.name);
  const unpackScript = [
    "umask 022",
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

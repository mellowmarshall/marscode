// oxlint-disable effecttsgo/node-builtin-import -- Serialized workspace preparation, tipSha step-tree extraction, safe data-path provisioning, and fault-tolerant cleanup for PeerLink CI.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  validateRemoteBaseRef,
  type ShipQueueCiRunRequest,
  type ShipQueueCiRunStreamEvent,
} from "@t3tools/guard-protocol/ship-queue-ci-types";
import { dataPathsScript, readDataPathsResult } from "@t3tools/ship-queue/ciDataPaths";
import { ensureLocalRepoCheckout } from "@t3tools/ship-queue/ciRepoClone";
import {
  declaredStepPaths,
  parseShipDeclaration,
  type ShipDeclaration,
} from "@t3tools/ship-queue/declaration";
import { readShipConfAtCommit } from "@t3tools/ship-queue/declarationFile";
import { extractBaseStepTree } from "@t3tools/ship-queue/declarationValidation";
import { makeTreeWritableSync, removeDirForceSync } from "@t3tools/ship-queue/fsPerm";
import { git, gitOut, revParse } from "@t3tools/ship-queue/gitQueries";
import { parseSafeStepCommand } from "@t3tools/ship-queue/stepRunner";
import type { ProcessRunner } from "@t3tools/ship-queue/types";
import { shellSingleQuote } from "@t3tools/ssh/command";

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_STEP_OUTPUT_UTF8_BYTES = 256 * 1024;
const MAX_STEP_EVENT_JSON_BYTES = 1_500_000;

export function decodeStrictBase64(raw: string): Buffer | null {
  if (!raw || raw.length % 4 !== 0 || !BASE64_RE.test(raw)) return null;
  const buf = Buffer.from(raw, "base64");
  return buf.byteLength > 0 ? buf : null;
}

function isMissingBundlePrereq(output: string): boolean {
  return /lacks (?:this|these) prerequisite|missing.*prerequisite|requires (?:this|these) (?:\d+ )?refs?|cannot verify.*thin/i.test(
    output,
  );
}

function truncateHeadTailUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return text;
  const omittedBytes = buf.byteLength - maxBytes;
  const headBytes = Math.min(64 * 1024, Math.floor(maxBytes / 4));
  const tailBytes = Math.max(0, maxBytes - headBytes);
  const head = buf.subarray(0, headBytes).toString("utf8");
  const tail = buf.subarray(buf.byteLength - tailBytes).toString("utf8");
  return `${head}\n... [truncated ${omittedBytes} bytes for PeerLink stream] ...\n${tail}`;
}

/** Bounds a `step` NDJSON event strictly under the PeerLink stream line limit even under heavy JSON escaping. */
export function boundPeerStepEvent(input: {
  readonly name: string;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}): Extract<ShipQueueCiRunStreamEvent, { readonly type: "step" }> {
  let limit = MAX_STEP_OUTPUT_UTF8_BYTES;
  for (let pass = 0; pass < 4; pass += 1) {
    const ev: Extract<ShipQueueCiRunStreamEvent, { readonly type: "step" }> = {
      type: "step",
      name: input.name,
      exitCode: input.exitCode,
      stdout: truncateHeadTailUtf8(input.stdout, limit),
      stderr: truncateHeadTailUtf8(input.stderr, limit),
      durationMs: input.durationMs,
    };
    if (Buffer.byteLength(JSON.stringify(ev), "utf8") <= MAX_STEP_EVENT_JSON_BYTES) {
      return ev;
    }
    limit = Math.max(4_096, Math.floor(limit / 2));
  }
  return {
    type: "step",
    name: input.name,
    exitCode: input.exitCode,
    stdout: truncateHeadTailUtf8(input.stdout, 4_096),
    stderr: truncateHeadTailUtf8(input.stderr, 4_096),
    durationMs: input.durationMs,
  };
}

export type PreparePeerCiWorkspaceResult =
  | {
      readonly kind: "ready";
      readonly repoDir: string;
      readonly tipDecl: ShipDeclaration | null;
    }
  | { readonly kind: "need_full_bundle"; readonly detail: string }
  | { readonly kind: "refused"; readonly detail: string }
  | { readonly kind: "infra"; readonly detail: string };

/**
 * Serializes all repository-level git mutations (clone/bootstrap, bundle verify/fetch,
 * remote-tracking ref update, detached worktree creation, and `tipSha` step-tree extraction)
 * inside `withRepoLock` against an isolated `<dataRoot>/peer-repos/<key>` mirror so PeerLink CI
 * never mutates developer checkouts under `~/Dev/<repo>`.
 */
export async function preparePeerCiWorkspace(input: {
  readonly payload: ShipQueueCiRunRequest;
  readonly dataRootExpanded: string;
  readonly key: string;
  readonly bundlePath: string;
  readonly worktreeDir: string;
  readonly stepTreeDir: string;
  readonly baseRefName: string;
  readonly tipRefName: string;
  readonly cloneUrlOverride?: string | undefined;
  readonly run: ProcessRunner;
  readonly withRepoLock: <T>(repo: string, fn: () => Promise<T>) => Promise<T>;
  readonly log: (text: string) => void;
}): Promise<PreparePeerCiWorkspaceResult> {
  const { payload, run } = input;
  const targetBaseRef = validateRemoteBaseRef(payload.baseRef);
  if (!targetBaseRef) {
    return { kind: "refused", detail: `invalid baseRef '${payload.baseRef}'` };
  }

  return input.withRepoLock(payload.repo, async (): Promise<PreparePeerCiWorkspaceResult> => {
    const mirrorDir = NodePath.join(input.dataRootExpanded, "peer-repos", input.key);
    const ensured = await ensureLocalRepoCheckout({
      repoSlug: payload.repo,
      targetDir: mirrorDir,
      allowEmptyInit: true,
      cloneUrlOverride: input.cloneUrlOverride,
      run,
      log: input.log,
    });
    if (!ensured.ok) {
      return { kind: "infra", detail: ensured.reason };
    }
    const repoDir = ensured.dir;

    const verifyBundle = () =>
      run({
        command: "git",
        args: ["bundle", "verify", input.bundlePath],
        cwd: repoDir,
        env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      });
    let verified = await verifyBundle();
    if (
      verified.exitCode !== 0 &&
      isMissingBundlePrereq(`${verified.stderr}\n${verified.stdout}`)
    ) {
      await run({
        command: "git",
        args: [
          "-c",
          "http.lowSpeedLimit=1024",
          "-c",
          "http.lowSpeedTime=15",
          "fetch",
          "-q",
          "origin",
        ],
        cwd: repoDir,
        env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        timeoutMs: 60_000,
      }).catch(() => {});
      verified = await verifyBundle();
    }
    if (verified.exitCode !== 0) {
      const combined = `${verified.stderr}\n${verified.stdout}`;
      if (isMissingBundlePrereq(combined)) {
        return {
          kind: "need_full_bundle",
          detail: "peer repository lacks prerequisite commits for delta bundle",
        };
      }
      return {
        kind: "infra",
        detail: `could not verify git bundle on peer: ${(verified.stderr || verified.stdout).trim() || `exit ${verified.exitCode}`}`,
      };
    }

    const bundleBaseRef = `refs/ci-bundle/${payload.jobId}/base`;
    const bundleTipRef = `refs/ci-bundle/${payload.jobId}/tip`;
    const fetched = await git(run, repoDir, [
      "fetch",
      "--no-tags",
      input.bundlePath,
      `${bundleBaseRef}:${input.baseRefName}`,
      `${bundleTipRef}:${input.tipRefName}`,
    ]);
    if (fetched.exitCode !== 0) {
      return {
        kind: "infra",
        detail: `git fetch from bundle failed: ${fetched.stderr.trim() || `exit ${fetched.exitCode}`}`,
      };
    }

    const [gotBase, gotTip] = await Promise.all([
      revParse(run, repoDir, input.baseRefName),
      revParse(run, repoDir, input.tipRefName),
    ]);
    if (gotBase !== payload.ontoSha || gotTip !== payload.tipSha) {
      return {
        kind: "infra",
        detail: "imported bundle SHAs did not match requested ontoSha/tipSha",
      };
    }
    if ((await git(run, repoDir, ["check-ref-format", targetBaseRef])).exitCode !== 0) {
      return { kind: "refused", detail: `invalid baseRef '${payload.baseRef}'` };
    }
    // Never mutate shared `refs/remotes/*` on the mirror: each concurrent job runs with its own
    // immutable `input.baseRefName` (`refs/ci/<jobId>/base-<nonce>`) as `SHIP_QUEUE_BASE_REF`.

    const addWt = await git(run, repoDir, [
      "worktree",
      "add",
      "--detach",
      input.worktreeDir,
      payload.tipSha,
    ]);
    if (addWt.exitCode !== 0) {
      return {
        kind: "infra",
        detail: `could not create peer CI worktree: ${addWt.stderr.trim() || `exit ${addWt.exitCode}`}`,
      };
    }

    const confAtTip = await readShipConfAtCommit(run, input.worktreeDir, payload.tipSha);
    const playbookAtTip =
      confAtTip !== null
        ? ((await gitOut(run, input.worktreeDir, ["show", `${payload.tipSha}:playbook.json`])) ??
          "")
        : "";
    const tipDecl =
      confAtTip !== null
        ? parseShipDeclaration(confAtTip.text, playbookAtTip, confAtTip.file)
        : null;

    const candidatePaths = new Set<string>(tipDecl ? declaredStepPaths(tipDecl) : []);
    for (const step of payload.steps) {
      const parsed = parseSafeStepCommand(step.cmdline);
      if (parsed.ok) candidatePaths.add(parsed.script);
    }
    const existingPaths = [...candidatePaths].filter((rel) =>
      NodeFS.existsSync(NodePath.join(input.worktreeDir, rel)),
    );
    const extracted = await extractBaseStepTree({
      run,
      primary: repoDir,
      baseSha: payload.tipSha,
      decl: tipDecl ?? parseShipDeclaration(""),
      destDir: input.stepTreeDir,
      paths: existingPaths,
    });
    if (!extracted.ok) {
      return {
        kind: "infra",
        detail: `could not extract peer step tree at tipSha: ${extracted.error ?? "extract failed"}`,
      };
    }
    return { kind: "ready", repoDir, tipDecl };
  });
}

/** Ensures declared `ship_ci_path` directories exist under this worker's data root. */
export async function provisionPeerCiDataPaths(input: {
  readonly hostName: string;
  readonly dataRootExpanded: string;
  readonly ciPaths: ReadonlyArray<string> | undefined;
  readonly run: ProcessRunner;
  readonly log: (text: string) => void;
}): Promise<{ readonly kind: "admin" | "infra"; readonly reason: string } | null> {
  const paths = input.ciPaths ?? [];
  if (paths.length === 0) return null;
  NodeFS.mkdirSync(input.dataRootExpanded, { recursive: true });
  const res = await input.run({
    command: "bash",
    args: ["-c", dataPathsScript(shellSingleQuote(input.dataRootExpanded), paths)],
    cwd: input.dataRootExpanded,
    timeoutMs: 60_000,
  });
  const verdict = readDataPathsResult(input.hostName, paths, res);
  for (const line of verdict.lines) input.log(`  ${line}`);
  return verdict.ok ? null : { kind: verdict.kind, reason: verdict.reason };
}

/**
 * Serialized, exception-safe workspace teardown: restores permissions on read-only test dirs via
 * `removeDirForceSync` and removes worktrees/refs inside `withRepoLock` without ever throwing.
 */
export async function cleanupPeerCiWorkspace(input: {
  readonly repo: string;
  readonly repoDir: string;
  readonly worktreeDir: string;
  readonly stepTreeDir: string;
  readonly runQueueRoot: string;
  readonly bundlePath: string;
  readonly bodyFilePath: string;
  readonly liveLogPath: string;
  readonly baseRefName: string;
  readonly tipRefName: string;
  readonly run: ProcessRunner;
  readonly withRepoLock: <T>(repo: string, fn: () => Promise<T>) => Promise<T>;
}): Promise<void> {
  const safeRmDir = (dir: string) => {
    if (!dir) return;
    try {
      removeDirForceSync(dir);
    } catch {
      // Best-effort cleanup; never throw out of finally.
    }
  };
  const safeRmFile = (file: string) => {
    if (!file) return;
    try {
      NodeFS.rmSync(file, { force: true });
    } catch {
      // Best-effort cleanup.
    }
  };

  if (input.repoDir) {
    await input
      .withRepoLock(input.repo, async () => {
        if (NodeFS.existsSync(input.worktreeDir)) {
          try {
            makeTreeWritableSync(input.worktreeDir);
          } catch {
            // Best-effort permission restoration before git worktree remove.
          }
          await git(input.run, input.repoDir, [
            "worktree",
            "remove",
            "--force",
            input.worktreeDir,
          ]).catch(() => {});
          safeRmDir(input.worktreeDir);
        }
        await git(input.run, input.repoDir, ["worktree", "prune"]).catch(() => {});
        await git(input.run, input.repoDir, ["update-ref", "-d", input.baseRefName]).catch(
          () => {},
        );
        await git(input.run, input.repoDir, ["update-ref", "-d", input.tipRefName]).catch(() => {});
      })
      .catch(() => {});
  } else {
    safeRmDir(input.worktreeDir);
  }
  safeRmDir(input.stepTreeDir);
  safeRmDir(input.runQueueRoot);
  safeRmFile(input.bundlePath);
  safeRmFile(input.bodyFilePath);
  safeRmFile(input.liveLogPath);
}

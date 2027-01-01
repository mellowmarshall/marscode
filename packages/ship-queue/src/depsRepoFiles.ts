// oxlint-disable effecttsgo/node-builtin-import -- Hardened git manifest/lockfile reader and registered repo lookup.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  DEP_PATHSPECS,
  DEP_PIN_EXACT_PATHS,
  DEP_REPO_NAME_RE,
  extractPackageJsonPatchedPackages,
  extractPnpmPatchedPackages,
  isTrackedDepPath,
  normalizeDepRepoKey,
  resolveSafeTmpDir,
} from "./depsEcosystems.ts";
import { readRegistration } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { computePinDigests, validatePinsSpec } from "./pins.ts";
import { resolveShipConfInDir } from "./declarationFile.ts";
import type { ProcessRunner } from "./types.ts";

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@^{}-]+$/;

async function extractBlobs(
  repoDir: string,
  commit: string,
  paths: ReadonlyArray<string>,
  dir: string,
): Promise<Record<string, string>> {
  const digests: Record<string, string> = {};
  const child = NodeChildProcess.spawn("git", ["-C", repoDir, "cat-file", "--batch"], {
    cwd: repoDir,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk.toString("utf8")).slice(-2000);
  });
  const exited = new Promise<number>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
  child.stdin.end(paths.map((relPath) => `${commit}:${relPath}`).join("\n") + "\n");

  let index = 0;
  let header = Buffer.alloc(0);
  let remaining = -1;
  let fd = -1;
  let hash: NodeCrypto.Hash | undefined;
  const finishBlob = () => {
    NodeFS.closeSync(fd);
    fd = -1;
    digests[paths[index]!] = hash!.digest("hex");
    index += 1;
  };
  try {
    for await (const piece of child.stdout) {
      let chunk = piece as Buffer;
      while (chunk.length > 0) {
        if (remaining < 0) {
          const eol = chunk.indexOf(0x0a);
          if (eol < 0) {
            header = Buffer.concat([header, chunk]);
            chunk = Buffer.alloc(0);
            continue;
          }
          const line = Buffer.concat([header, chunk.subarray(0, eol)]).toString("utf8");
          header = Buffer.alloc(0);
          chunk = chunk.subarray(eol + 1);
          const relPath = paths[index];
          const match = /^[0-9a-f]+ blob (\d+)$/.exec(line);
          if (relPath === undefined || !match) {
            throw new Error(
              `git cat-file --batch could not read ${relPath ?? "past the last path"}: ${line}`,
            );
          }
          const target = NodePath.join(dir, relPath);
          NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
          fd = NodeFS.openSync(target, "w");
          hash = NodeCrypto.createHash("sha256");
          remaining = Number(match[1]);
        }
        if (remaining > 0) {
          const take = Math.min(remaining, chunk.length);
          const part = chunk.subarray(0, take);
          NodeFS.writeSync(fd, part);
          hash!.update(part);
          remaining -= take;
          chunk = chunk.subarray(take);
        }
        if (remaining === 0 && chunk.length > 0) {
          if (chunk[0] !== 0x0a) throw new Error("git cat-file --batch output is malformed");
          chunk = chunk.subarray(1);
          finishBlob();
          remaining = -1;
        }
      }
    }
    if (remaining === 0 && fd >= 0) finishBlob();
  } finally {
    if (fd >= 0) NodeFS.closeSync(fd);
    if (child.exitCode === null) child.kill();
  }
  const code = await exited;
  if (code !== 0) throw new Error(stderr.trim() || `git cat-file --batch exited ${code}`);
  if (index !== paths.length) {
    throw new Error(`git cat-file --batch returned ${index} of ${paths.length} dependency files`);
  }
  return digests;
}

function isSafeRepoPath(relPath: string): boolean {
  return (
    relPath.length > 0 &&
    !relPath.startsWith("/") &&
    !relPath.split("/").some((part) => part === ".." || part === "." || part === "")
  );
}

async function listCommitFiles(
  run: ProcessRunner,
  repoDir: string,
  commit: string,
  paths: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> {
  if (paths.length === 0) return [];
  const ls = await run({
    command: "git",
    args: ["-C", repoDir, "ls-tree", "-z", "--full-tree", commit, "--", ...paths],
    cwd: repoDir,
  });
  if (ls.exitCode !== 0) throw new Error(ls.stderr.trim() || `git ls-tree failed at ${commit}`);
  return ls.stdout
    .split("\0")
    .filter(Boolean)
    .flatMap((entry) => {
      const match = /^\d+ blob [0-9a-f]+\t(.+)$/s.exec(entry);
      return match ? [match[1]!] : [];
    });
}

function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-") || !SAFE_GIT_REF_RE.test(trimmed)) {
    throw new Error(`unsafe git ref: ${JSON.stringify(ref)}`);
  }
  return trimmed;
}

export function parseGitHubSlug(remoteUrl: string): string | null {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
      remoteUrl.trim(),
    );
  return match?.[1] ?? null;
}

export async function resolveBaseBranchAndWorktreeRoot(
  run: ProcessRunner,
  primary: string,
): Promise<{ readonly baseBranch: string; readonly worktreeRoot: string }> {
  let baseBranch = "";
  let worktreeRoot = "";
  const confMatch = resolveShipConfInDir(primary);
  if (confMatch.exists) {
    try {
      for (const line of NodeFS.readFileSync(confMatch.path, "utf8").split("\n")) {
        const trimmed = line.trim();
        const baseMatch = /^base_ref\s*=\s*(.+)$/.exec(trimmed);
        if (baseMatch?.[1]) baseBranch = baseMatch[1].trim().replace(/^origin\//, "");
        const wtMatch = /^ship_worktree_root\s*=\s*(.+)$/.exec(trimmed);
        if (wtMatch?.[1] && NodePath.isAbsolute(wtMatch[1].trim()))
          worktreeRoot = wtMatch[1].trim();
      }
    } catch {
      // fall back to git defaults
    }
  }
  if (!baseBranch) {
    const sym = await run({
      command: "git",
      args: ["-C", primary, "symbolic-ref", "refs/remotes/origin/HEAD"],
      cwd: primary,
    });
    if (sym.exitCode === 0 && sym.stdout.trim()) {
      baseBranch = sym.stdout.trim().replace(/^refs\/remotes\/origin\//, "");
    }
  }
  if (!baseBranch) baseBranch = "main";
  if (!worktreeRoot) {
    const repoDirName = NodePath.basename(primary);
    const envDataRoot = process.env.SHIP_QUEUE_DATA_ROOT?.trim();
    worktreeRoot =
      envDataRoot && NodePath.isAbsolute(envDataRoot)
        ? NodePath.join(envDataRoot, repoDirName)
        : NodePath.join(resolveSafeTmpDir(), "ship-queue-deps-worktrees", repoDirName);
  }
  return { baseBranch, worktreeRoot };
}

export async function cleanupWorktreeAndBranch(
  run: ProcessRunner,
  primary: string | null,
  worktree: string | undefined,
  branch: string | undefined,
): Promise<void> {
  if (primary && worktree) {
    await run({
      command: "git",
      args: ["-C", primary, "worktree", "remove", "--force", worktree],
      cwd: primary,
    }).catch(() => undefined);
  }
  if (worktree && NodeFS.existsSync(worktree)) {
    NodeFS.rmSync(worktree, { recursive: true, force: true });
  }
  if (primary && branch) {
    await run({
      command: "git",
      args: ["-C", primary, "branch", "-D", branch],
      cwd: primary,
    }).catch(() => undefined);
  }
}

export function resolveRegisteredRepoPrimary(queueRoot: string, repo: string): string | null {
  const key = normalizeDepRepoKey(repo);
  if (!DEP_REPO_NAME_RE.test(key)) return null;
  const registered = readRegistration(queueRoot, key)?.primary;
  let target = typeof registered === "string" ? registered.trim() : "";
  if (!target) {
    try {
      target = NodeFS.readFileSync(
        NodePath.join(queueRoot, "repos", key, "primary"),
        "utf8",
      ).trim();
    } catch {
      return null;
    }
  }
  if (!target || !NodePath.isAbsolute(target)) return null;
  try {
    return NodeFS.statSync(target).isDirectory() ? target : null;
  } catch {
    return null;
  }
}

export async function readRepoDependencyFilesAtRef(input: {
  readonly repoDir: string;
  readonly ref: string;
  readonly run?: ProcessRunner | undefined;
  readonly keepTree?: boolean | undefined;
}): Promise<{
  readonly commit: string;
  readonly files: Readonly<Record<string, string>>;
  readonly paths: ReadonlyArray<string>;
  readonly tree?: string | undefined;
  readonly pinsText?: string | undefined;
  readonly patchedPackages?: ReadonlyArray<string> | undefined;
}> {
  const run = input.run ?? nodeProcessRunner;
  const ref = validateGitRef(input.ref);

  const rev = await run({
    command: "git",
    args: ["-C", input.repoDir, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    cwd: input.repoDir,
  });
  if (rev.exitCode !== 0) {
    throw new Error(rev.stderr.trim() || `git ref '${ref}' not found in ${input.repoDir}`);
  }
  const commit = rev.stdout.trim();

  const emptyTree = await run({
    command: "git",
    args: ["-C", input.repoDir, "hash-object", "-t", "tree", "/dev/null"],
    cwd: input.repoDir,
  });
  if (emptyTree.exitCode !== 0) {
    throw new Error(emptyTree.stderr.trim() || "git hash-object failed");
  }
  const listDir = NodeFS.mkdtempSync(NodePath.join(resolveSafeTmpDir(), "sq-deps-paths-"));
  let listing: string;
  try {
    const listFile = NodePath.join(listDir, "paths");
    const ls = await run({
      command: "bash",
      args: [
        "-c",
        'r=$1; out=$2; shift 2; exec git -C "$r" diff-tree -r -z --name-only --no-commit-id "$@" > "$out"',
        "--",
        input.repoDir,
        listFile,
        emptyTree.stdout.trim(),
        commit,
        "--",
        ...DEP_PATHSPECS,
      ],
      cwd: input.repoDir,
    });
    if (ls.exitCode !== 0) {
      throw new Error(ls.stderr.trim() || `git diff-tree failed at ${commit}`);
    }
    listing = NodeFS.readFileSync(listFile, "utf8");
  } finally {
    NodeFS.rmSync(listDir, { recursive: true, force: true });
  }

  let trackedPaths = listing
    .split("\0")
    .filter((p) => p.length > 0 && isTrackedDepPath(p))
    .toSorted();

  const files: Record<string, string> = {};
  const pinSourceTexts: Record<string, string> = {};
  if (trackedPaths.length === 0) return { commit, files, paths: trackedPaths };

  const tree = NodeFS.mkdtempSync(NodePath.join(resolveSafeTmpDir(), "sq-deps-tree-"));
  let handedOver = false;
  try {
    Object.assign(files, await extractBlobs(input.repoDir, commit, trackedPaths, tree));
    const patchedSet = new Set<string>();
    for (const relPath of trackedPaths) {
      if (DEP_PIN_EXACT_PATHS.has(relPath)) {
        pinSourceTexts[relPath] = NodeFS.readFileSync(NodePath.join(tree, relPath), "utf8");
      }
      const base = NodePath.basename(relPath);
      if (base === "pnpm-workspace.yaml") {
        const text = NodeFS.readFileSync(NodePath.join(tree, relPath), "utf8");
        for (const pkg of extractPnpmPatchedPackages(text)) patchedSet.add(pkg);
      } else if (base === "package.json") {
        const text = NodeFS.readFileSync(NodePath.join(tree, relPath), "utf8");
        for (const pkg of extractPackageJsonPatchedPackages(text)) patchedSet.add(pkg);
      }
    }
    const pinsRaw = pinSourceTexts["infra/ci-host/sq_pins.json"];
    if (pinsRaw !== undefined) {
      const spec = validatePinsSpec(JSON.parse(pinsRaw) as unknown, "infra/ci-host/sq_pins.json");
      const declared = [...new Set(spec.pins.map((pin) => pin.file))].filter(
        (file) => !trackedPaths.includes(file) && isSafeRepoPath(file),
      );
      const present = await listCommitFiles(run, input.repoDir, commit, declared);
      if (present.length > 0) {
        Object.assign(files, await extractBlobs(input.repoDir, commit, present, tree));
        for (const file of present) {
          pinSourceTexts[file] = NodeFS.readFileSync(NodePath.join(tree, file), "utf8");
        }
        trackedPaths = [...trackedPaths, ...present].toSorted();
      }
      Object.assign(files, computePinDigests(pinSourceTexts, spec));
    }
    const patchedPackages = [...patchedSet].toSorted();
    handedOver = Boolean(input.keepTree);
    return {
      commit,
      files,
      paths: trackedPaths,
      ...(input.keepTree ? { tree } : {}),
      ...(pinsRaw !== undefined ? { pinsText: pinsRaw } : {}),
      ...(patchedPackages.length > 0 ? { patchedPackages } : {}),
    };
  } finally {
    if (!handedOver) NodeFS.rmSync(tree, { recursive: true, force: true });
  }
}

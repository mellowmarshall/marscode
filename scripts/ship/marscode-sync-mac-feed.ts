// macOS ARM64 generic HTTPS update-feed announcement parsing, SCP fetch, and atomic publishing.
// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge script runs from extracted base tree without Effect/node_modules.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { CommandRunner } from "./marscode-sync-fleet.ts";
import { assertValidSha, assertValidVersion } from "./marscode-sync-fleet-scripts.ts";
import { writeFileAtomic } from "./marscode-sync-install.ts";
import {
  copyFileAtomic,
  NIGHTLY_MAC_MANIFEST_NAME,
  pruneUpdateFeed,
  rewriteManifestForVersionDir,
  withDatabaseMigration,
} from "./marscode-sync-update-feed.ts";

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const SAFE_REMOTE_FEED_DIR = /^\/[A-Za-z0-9._/@+-]+$/;
const SAFE_ZIP_FILE = /^[A-Za-z0-9][A-Za-z0-9._+-]*\.zip$/;
const MAC_FEED_FETCH_TIMEOUT_MS = 5 * 60_000;

export interface MacFeedAnnouncement {
  readonly version: string;
  readonly remoteFeedDir: string;
  readonly zipFile: string;
  readonly blockmapFile?: string | undefined;
}

export interface MacFeedRecord {
  readonly sha: string;
  readonly version: string;
  readonly zipFile: string;
}

function assertValidRemoteFeedDir(rawDir: string): string {
  const trimmed = rawDir.trim().replace(/\/+$/, "");
  if (
    !SAFE_REMOTE_FEED_DIR.test(trimmed) ||
    trimmed.split("/").some((segment) => segment === "..")
  ) {
    throw new Error(`marscode-sync: invalid remote macOS feed directory: ${rawDir}`);
  }
  return trimmed;
}

function assertValidZipFileName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!SAFE_ZIP_FILE.test(trimmed)) {
    throw new Error(`marscode-sync: invalid macOS feed zip filename: ${rawName}`);
  }
  return trimmed;
}

/**
 * Parses `MAC_FEED\t<version>\t<remoteFeedDir>\t<zipFile>[\t<blockmapFile>]` emitted by the
 * remote macOS build script, strictly validating every path and filename before SCP.
 */
export function parseMacFeedAnnouncement(stdout: string): MacFeedAnnouncement | undefined {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.startsWith("MAC_FEED\t")) continue;
    const parts = line.split("\t");
    if (parts.length < 4 || parts.length > 5) {
      throw new Error(`marscode-sync: malformed MAC_FEED announcement: ${line}`);
    }
    const version = assertValidVersion(parts[1] ?? "");
    const remoteFeedDir = assertValidRemoteFeedDir(parts[2] ?? "");
    const zipFile = assertValidZipFileName(parts[3] ?? "");
    const rawBlockmap = (parts[4] ?? "").trim();
    let blockmapFile: string | undefined;
    if (rawBlockmap.length > 0) {
      if (rawBlockmap !== `${zipFile}.blockmap`) {
        throw new Error(`marscode-sync: unexpected macOS blockmap filename: ${rawBlockmap}`);
      }
      blockmapFile = rawBlockmap;
    }
    return {
      version,
      remoteFeedDir,
      zipFile,
      ...(blockmapFile ? { blockmapFile } : {}),
    };
  }
  return undefined;
}

/**
 * Validates electron-builder's `nightly-mac.yml` for `expectedVersion` and rewrites every
 * relative `url:` / `path:` entry to `v<version>/<file>` so releases stay immutable on disk.
 */
export function rewriteMacManifestForVersionDir(
  rawYaml: string,
  expectedVersion: string,
): {
  readonly manifestYaml: string;
  readonly referencedFiles: ReadonlyArray<string>;
  readonly zipFile: string;
} {
  const { manifestYaml, referencedFiles, primaryFile } = rewriteManifestForVersionDir(
    rawYaml,
    expectedVersion,
    { manifestName: NIGHTLY_MAC_MANIFEST_NAME, requiredExtension: ".zip" },
  );
  return { manifestYaml, referencedFiles, zipFile: primaryFile };
}

function computeFileSha512Base64(filePath: string): string {
  const hash = NodeCrypto.createHash("sha512");
  const fd = NodeFS.openSync(filePath, "r");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const bytesRead = NodeFS.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    NodeFS.closeSync(fd);
  }
  return hash.digest("base64");
}

function readTopLevelManifestSha512(rawYaml: string): string | undefined {
  const match = /^sha512:\s*(.+?)\s*$/m.exec(rawYaml);
  if (!match?.[1]) return undefined;
  const trimmed = match[1].trim();
  return (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

function assertValidZipFile(filePath: string, expectedSha512?: string): void {
  if (!NodeFS.existsSync(filePath)) {
    throw new Error(`marscode-sync: built macOS ZIP missing at ${filePath}`);
  }
  const stat = NodeFS.statSync(filePath);
  if (!stat.isFile() || stat.size < 4) {
    throw new Error(`marscode-sync: invalid macOS ZIP file ${filePath}`);
  }
  const header = Buffer.alloc(4);
  const fd = NodeFS.openSync(filePath, "r");
  try {
    NodeFS.readSync(fd, header, 0, 4, 0);
  } finally {
    NodeFS.closeSync(fd);
  }
  if (!header.equals(ZIP_MAGIC)) {
    throw new Error(`marscode-sync: ${filePath} is not a valid ZIP archive`);
  }
  if (expectedSha512 !== undefined) {
    const actualSha512 = computeFileSha512Base64(filePath);
    if (actualSha512 !== expectedSha512) {
      throw new Error(
        `marscode-sync: macOS ZIP sha512 mismatch for ${NodePath.basename(filePath)} (expected ${expectedSha512}, got ${actualSha512})`,
      );
    }
  }
}

/**
 * Atomically publishes one macOS ARM64 release (`v<version>/*.zip` + optional `.blockmap`,
 * then `nightly-mac.yml` LAST) into `feedDir` and prunes older releases while keeping live manifests.
 */
export function publishMacUpdateFeedRelease(input: {
  readonly feedDir: string;
  readonly version: string;
  readonly sha: string;
  readonly macOutputDir: string;
  readonly databaseMigration: number;
  readonly keepReleases: number;
}): MacFeedRecord {
  const version = assertValidVersion(input.version);
  const sha = assertValidSha(input.sha);
  const rawManifestPath = NodePath.join(input.macOutputDir, NIGHTLY_MAC_MANIFEST_NAME);
  if (!NodeFS.existsSync(rawManifestPath)) {
    throw new Error(`marscode-sync: missing ${NIGHTLY_MAC_MANIFEST_NAME} at ${rawManifestPath}`);
  }
  const rawYaml = NodeFS.readFileSync(rawManifestPath, "utf8");
  const { manifestYaml, referencedFiles, zipFile } = rewriteMacManifestForVersionDir(
    rawYaml,
    version,
  );
  for (const fileName of referencedFiles) {
    const src = NodePath.join(input.macOutputDir, fileName);
    if (!NodeFS.existsSync(src)) {
      throw new Error(`marscode-sync: macOS feed asset referenced by manifest is missing: ${src}`);
    }
  }
  assertValidZipFile(
    NodePath.join(input.macOutputDir, zipFile),
    readTopLevelManifestSha512(rawYaml),
  );

  const versionDir = NodePath.join(input.feedDir, `v${version}`);
  NodeFS.mkdirSync(versionDir, { recursive: true, mode: 0o755 });
  NodeFS.chmodSync(versionDir, 0o755);

  for (const fileName of referencedFiles) {
    const src = NodePath.join(input.macOutputDir, fileName);
    copyFileAtomic(src, NodePath.join(versionDir, fileName), 0o644);
    const blockmapSrc = `${src}.blockmap`;
    if (NodeFS.existsSync(blockmapSrc)) {
      copyFileAtomic(blockmapSrc, NodePath.join(versionDir, `${fileName}.blockmap`), 0o644);
    }
  }

  // Write nightly-mac.yml LAST so macOS clients never see a manifest before the ZIP exists.
  writeFileAtomic(
    NodePath.join(input.feedDir, NIGHTLY_MAC_MANIFEST_NAME),
    withDatabaseMigration(manifestYaml, input.databaseMigration),
    0o644,
  );

  pruneUpdateFeed(input.feedDir, { keepReleases: input.keepReleases, currentVersion: version });
  return { sha, version, zipFile };
}

/** Fetches the staged macOS feed artifacts from the builder host via SCP and publishes atomically. */
export function fetchAndPublishMacFeedFromHost(input: {
  readonly sshTarget: string;
  readonly sshCommonArgs: ReadonlyArray<string>;
  readonly feedDir: string;
  readonly keepReleases: number;
  readonly dataRoot: string;
  readonly headSha: string;
  readonly databaseMigration: number;
  readonly announcement: MacFeedAnnouncement;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly runner: CommandRunner;
}): MacFeedRecord {
  const tmpParent = NodePath.join(input.dataRoot, ".tmp");
  NodeFS.mkdirSync(tmpParent, { recursive: true });
  const stageDir = NodeFS.mkdtempSync(NodePath.join(tmpParent, "mac-feed-"));
  try {
    const filesToFetch = [
      NIGHTLY_MAC_MANIFEST_NAME,
      input.announcement.zipFile,
      ...(input.announcement.blockmapFile ? [input.announcement.blockmapFile] : []),
    ];
    for (const fileName of filesToFetch) {
      const remotePath = `${input.announcement.remoteFeedDir}/${fileName}`;
      const localPath = NodePath.join(stageDir, fileName);
      const res = input.runner.runCmd(
        "scp",
        [...input.sshCommonArgs, "-q", "--", `${input.sshTarget}:${remotePath}`, localPath],
        { cwd: input.cwd, env: input.env, timeoutMs: MAC_FEED_FETCH_TIMEOUT_MS },
      );
      if (res.status !== 0) {
        throw new Error(
          `scp ${fileName} failed (${res.status}): ${(res.stderr || res.stdout).trim() || "unknown error"}`,
        );
      }
    }
    return publishMacUpdateFeedRelease({
      feedDir: input.feedDir,
      version: input.announcement.version,
      sha: input.headSha,
      macOutputDir: stageDir,
      databaseMigration: input.databaseMigration,
      keepReleases: input.keepReleases,
    });
  } finally {
    NodeFS.rmSync(stageDir, { recursive: true, force: true });
  }
}

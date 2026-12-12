// Pure planning, manifest rewriting, atomic publishing, and pruning for the MarsCode generic HTTPS update feed.
// oxlint-disable effecttsgo/node-builtin-import -- Standalone post-merge script runs from extracted base tree without Effect/node_modules.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  FLEET_ROLLOUT_TARGET_ID,
  matchesFleetServerSource,
  type FleetHostConfig,
  type UpdateFeedConfig,
  type UpdateFeedRecord,
} from "./marscode-sync-fleet-config.ts";
import { assertValidSha, assertValidVersion } from "./marscode-sync-fleet-scripts.ts";
import { writeFileAtomic } from "./marscode-sync-install.ts";
import type { DesktopHostStatus, SyncState, TargetDecision } from "./marscode-sync-plan.ts";

export const UPDATE_FEED_TARGET_ID = "update-feed";
export const NIGHTLY_LINUX_MANIFEST_NAME = "nightly-linux.yml";
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const NIGHTLY_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)-nightly\.(\d{8})\.(\d+)$/;

/** Compares two `X.Y.Z-nightly.YYYYMMDD.N` versions numerically; falls back to lexicographic order. */
export function compareNightlyVersions(left: string, right: string): number {
  const a = NIGHTLY_VERSION_RE.exec(left);
  const b = NIGHTLY_VERSION_RE.exec(right);
  if (a && b) {
    for (let i = 1; i <= 5; i += 1) {
      const diff = Number(a[i]) - Number(b[i]);
      if (diff !== 0) return diff;
    }
    return 0;
  }
  return left.localeCompare(right);
}

export function newerNightlyVersion(a?: string, b?: string): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return compareNightlyVersions(a, b) >= 0 ? a : b;
}

export function planUpdateFeedSync(input: {
  readonly headSha: string;
  readonly state: SyncState;
  readonly updateFeed?: UpdateFeedConfig | undefined;
  readonly fleetHosts: ReadonlyArray<FleetHostConfig>;
  readonly manifestExists: boolean;
  readonly only: ReadonlySet<string> | null;
  readonly skipApp: boolean;
  readonly skipFleet: boolean;
  readonly force: boolean;
  readonly jobsBehind: number;
  readonly desktopHost: DesktopHostStatus;
  readonly getChanged: (fromSha: string) => ReadonlyArray<string> | null;
  readonly matchesDesktopSource: (filePath: string) => boolean;
}): TargetDecision | undefined {
  if (!input.updateFeed) return undefined;
  const feedHostNames = new Set(
    input.fleetHosts.filter((h) => h.delivery === "feed").map((h) => h.name),
  );
  if (
    input.only &&
    !input.only.has(UPDATE_FEED_TARGET_ID) &&
    !input.only.has("feed") &&
    !input.only.has("app") &&
    !input.only.has("desktop-appimage") &&
    !input.only.has("fleet") &&
    !input.only.has(FLEET_ROLLOUT_TARGET_ID) &&
    ![...feedHostNames].some((name) => input.only!.has(name))
  ) {
    return { action: "skip", reason: "filtered" };
  }
  if (input.skipApp || input.skipFleet) {
    return { action: "skip", reason: "flag-skipped" };
  }
  if (!input.desktopHost.eligible) {
    return {
      action: "skip",
      reason: "non-desktop-host",
      detail: input.desktopHost.reason ?? "host cannot build linux desktop + server feed",
    };
  }
  if (!input.force && input.jobsBehind > 0) {
    return { action: "skip", reason: "burst-coalesced", detail: `jobs_behind=${input.jobsBehind}` };
  }
  if (input.force) {
    return { action: "build", reason: "forced", sinceSha: null };
  }
  if (!input.manifestExists) {
    return { action: "build", reason: "missing", sinceSha: null };
  }
  const lastSha = input.state.updateFeed?.sha;
  if (!lastSha) {
    return { action: "build", reason: "initial", sinceSha: null };
  }
  if (lastSha === input.headSha) {
    return { action: "skip", reason: "unchanged" };
  }
  const changed = input.getChanged(lastSha);
  if (changed === null) {
    return { action: "build", reason: "initial", sinceSha: lastSha };
  }
  if (changed.some((file) => input.matchesDesktopSource(file) || matchesFleetServerSource(file))) {
    return { action: "build", reason: "changed", sinceSha: lastSha };
  }
  return { action: "skip", reason: "unchanged" };
}

export function formatUpdateFeedDryRunLine(
  updateFeed: UpdateFeedConfig,
  decision: TargetDecision,
): string {
  const desc =
    decision.action === "build"
      ? `publish (${decision.reason}) -> ${updateFeed.dir} (${updateFeed.url})`
      : `skip (${decision.reason}${decision.detail ? `: ${decision.detail}` : ""})`;
  return `[dry-run] ${UPDATE_FEED_TARGET_ID}: ${desc}`;
}

/**
 * Resolves the published feed AppImage to install locally only when the feed was skipped because
 * sources are already unchanged (never when filtered by `--only` or disabled by `--skip-app`/`--skip-fleet`).
 */
export function resolveFeedAppBootstrapSrc(input: {
  readonly updateFeed?: UpdateFeedConfig | undefined;
  readonly updateFeedDecision?: TargetDecision | undefined;
  readonly previousFeed?: UpdateFeedRecord | undefined;
  readonly installApp: boolean;
  readonly appImageExists: boolean;
}): string | undefined {
  if (
    !input.updateFeed ||
    !input.previousFeed ||
    input.updateFeedDecision?.action !== "skip" ||
    input.updateFeedDecision.reason !== "unchanged" ||
    (!input.installApp && input.appImageExists)
  ) {
    return undefined;
  }
  return NodePath.join(
    input.updateFeed.dir,
    `v${input.previousFeed.version}`,
    input.previousFeed.appImageFile,
  );
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function sanitizeManifestFileName(rawValue: string, version: string): string {
  const unquoted = unquoteYamlScalar(rawValue).replace(/^\.\//, "");
  const versionPrefix = `v${version}/`;
  const normalized = unquoted.startsWith(versionPrefix)
    ? unquoted.slice(versionPrefix.length)
    : unquoted;
  if (
    normalized.length === 0 ||
    normalized.includes("://") ||
    normalized.startsWith("/") ||
    normalized.includes("\\") ||
    normalized.includes("/") ||
    normalized === "." ||
    normalized === ".." ||
    /[\r\n\0]/.test(normalized)
  ) {
    throw new Error(`marscode-sync: unsafe file reference in nightly-linux.yml: ${rawValue}`);
  }
  return normalized;
}

/**
 * Validates electron-builder's `nightly-linux.yml` for `expectedVersion` and rewrites every
 * relative `url:` / `path:` entry to `v<version>/<file>` so releases stay immutable on disk.
 */
export function rewriteGenericManifestForVersionDir(
  rawYaml: string,
  expectedVersion: string,
): {
  readonly manifestYaml: string;
  readonly referencedFiles: ReadonlyArray<string>;
  readonly appImageFile: string;
} {
  const version = assertValidVersion(expectedVersion);
  const referenced = new Set<string>();
  let foundVersion: string | undefined;
  let inFilesSection = false;
  const outLines: string[] = [];

  for (const line of rawYaml.split(/\r?\n/)) {
    const versionMatch = /^version:\s*(.+?)\s*$/.exec(line);
    if (versionMatch?.[1]) {
      foundVersion = unquoteYamlScalar(versionMatch[1]);
      inFilesSection = false;
      outLines.push(line);
      continue;
    }
    if (/^files:\s*$/.test(line)) {
      inFilesSection = true;
      outLines.push(line);
      continue;
    }
    if (/^[A-Za-z0-9_-]+:/.test(line)) {
      inFilesSection = false;
      const topPathMatch = /^(path:\s*)(.+?)\s*$/.exec(line);
      if (topPathMatch?.[1] && topPathMatch[2]) {
        const fileName = sanitizeManifestFileName(topPathMatch[2], version);
        referenced.add(fileName);
        const rewritten = `v${version}/${fileName}`;
        const needsQuotes = /[\s:#'"]/.test(rewritten);
        outLines.push(`${topPathMatch[1]}${needsQuotes ? JSON.stringify(rewritten) : rewritten}`);
        continue;
      }
      outLines.push(line);
      continue;
    }
    if (inFilesSection) {
      const fileUrlMatch = /^(\s*(?:-\s+)?url:\s*)(.+?)\s*$/.exec(line);
      if (fileUrlMatch?.[1] && fileUrlMatch[2]) {
        const fileName = sanitizeManifestFileName(fileUrlMatch[2], version);
        referenced.add(fileName);
        const rewritten = `v${version}/${fileName}`;
        const needsQuotes = /[\s:#'"]/.test(rewritten);
        outLines.push(`${fileUrlMatch[1]}${needsQuotes ? JSON.stringify(rewritten) : rewritten}`);
        continue;
      }
    }
    outLines.push(line);
  }

  if (foundVersion !== version) {
    throw new Error(
      `marscode-sync: nightly-linux.yml version mismatch (expected ${version}, got ${foundVersion ?? "missing"})`,
    );
  }
  const referencedFiles = [...referenced];
  const appImageFile = referencedFiles.find((name) => name.endsWith(".AppImage"));
  if (!appImageFile) {
    throw new Error("marscode-sync: nightly-linux.yml does not reference an .AppImage file");
  }
  const manifestYaml = outLines.join("\n").endsWith("\n")
    ? outLines.join("\n")
    : `${outLines.join("\n")}\n`;
  return { manifestYaml, referencedFiles, appImageFile };
}

export function computeFileSha256(filePath: string): string {
  const hash = NodeCrypto.createHash("sha256");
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
  return hash.digest("hex");
}

function copyFileAtomic(sourcePath: string, destPath: string, mode = 0o644): void {
  NodeFS.mkdirSync(NodePath.dirname(destPath), { recursive: true });
  const tmpPath = NodePath.join(
    NodePath.dirname(destPath),
    `.${NodePath.basename(destPath)}.tmp.${process.pid}`,
  );
  try {
    NodeFS.copyFileSync(sourcePath, tmpPath);
    NodeFS.chmodSync(tmpPath, mode);
    NodeFS.renameSync(tmpPath, destPath);
  } catch (err) {
    NodeFS.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function assertValidAppImageFile(filePath: string, skipVersionProbe?: boolean): void {
  if (!NodeFS.existsSync(filePath)) {
    throw new Error(`marscode-sync: built AppImage missing at ${filePath}`);
  }
  const stat = NodeFS.statSync(filePath);
  if (!stat.isFile() || stat.size < 4) {
    throw new Error(`marscode-sync: invalid AppImage file ${filePath}`);
  }
  const header = Buffer.alloc(4);
  const fd = NodeFS.openSync(filePath, "r");
  try {
    NodeFS.readSync(fd, header, 0, 4, 0);
  } finally {
    NodeFS.closeSync(fd);
  }
  if (!header.equals(ELF_MAGIC)) {
    throw new Error(`marscode-sync: ${filePath} is not a valid ELF AppImage`);
  }
  if (!skipVersionProbe) {
    NodeFS.chmodSync(filePath, 0o755);
    const probe = NodeChildProcess.spawnSync(filePath, ["--appimage-version"], {
      encoding: "utf8",
    });
    if (probe.status !== 0) {
      throw new Error(
        `marscode-sync: AppImage --appimage-version failed (${probe.status}): ${probe.stderr || probe.stdout}`,
      );
    }
  }
}

/** Keeps the newest `keepReleases` `v<version>/` directories (always keeping `currentVersion`). */
export function pruneUpdateFeed(
  feedDir: string,
  options: { readonly keepReleases: number; readonly currentVersion: string },
): ReadonlyArray<string> {
  if (!NodeFS.existsSync(feedDir)) return [];
  const versionDirs: string[] = [];
  for (const entry of NodeFS.readdirSync(feedDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("v")) continue;
    const ver = entry.name.slice(1);
    if (NIGHTLY_VERSION_RE.test(ver)) versionDirs.push(ver);
  }
  const sortedDesc = versionDirs.toSorted((a, b) => compareNightlyVersions(b, a));
  const keep = new Set<string>([options.currentVersion]);
  for (const ver of sortedDesc) {
    if (keep.size >= options.keepReleases) break;
    keep.add(ver);
  }
  const removed: string[] = [];
  for (const ver of sortedDesc) {
    if (keep.has(ver)) continue;
    NodeFS.rmSync(NodePath.join(feedDir, `v${ver}`), { recursive: true, force: true });
    removed.push(ver);
  }
  return removed;
}

/**
 * Atomically publishes one unified release (`v<version>/` CLI archive + SHA256SUMS + AppImage,
 * then `nightly-linux.yml` LAST) into `feedDir` and prunes older releases.
 */
export function publishUpdateFeedRelease(input: {
  readonly feedDir: string;
  readonly version: string;
  readonly sha: string;
  readonly desktopOutputDir: string;
  readonly cliArchivePath: string;
  readonly keepReleases: number;
  readonly skipVersionProbe?: boolean | undefined;
}): UpdateFeedRecord {
  const version = assertValidVersion(input.version);
  const sha = assertValidSha(input.sha);
  const rawManifestPath = NodePath.join(input.desktopOutputDir, NIGHTLY_LINUX_MANIFEST_NAME);
  if (!NodeFS.existsSync(rawManifestPath)) {
    throw new Error(`marscode-sync: missing ${NIGHTLY_LINUX_MANIFEST_NAME} at ${rawManifestPath}`);
  }
  const { manifestYaml, referencedFiles, appImageFile } = rewriteGenericManifestForVersionDir(
    NodeFS.readFileSync(rawManifestPath, "utf8"),
    version,
  );
  for (const fileName of referencedFiles) {
    const src = NodePath.join(input.desktopOutputDir, fileName);
    if (!NodeFS.existsSync(src)) {
      throw new Error(`marscode-sync: feed asset referenced by manifest is missing: ${src}`);
    }
  }
  assertValidAppImageFile(
    NodePath.join(input.desktopOutputDir, appImageFile),
    input.skipVersionProbe,
  );
  if (!NodeFS.existsSync(input.cliArchivePath)) {
    throw new Error(`marscode-sync: CLI archive missing at ${input.cliArchivePath}`);
  }

  const versionDir = NodePath.join(input.feedDir, `v${version}`);
  NodeFS.mkdirSync(versionDir, { recursive: true, mode: 0o755 });
  NodeFS.chmodSync(versionDir, 0o755);

  const cliArchiveName = `t3-${version}-linux-x64.tar.gz`;
  const cliSha256 = computeFileSha256(input.cliArchivePath);
  copyFileAtomic(input.cliArchivePath, NodePath.join(versionDir, cliArchiveName), 0o644);
  writeFileAtomic(
    NodePath.join(versionDir, "SHA256SUMS"),
    `${cliSha256}  ${cliArchiveName}\n`,
    0o644,
  );

  for (const fileName of referencedFiles) {
    const src = NodePath.join(input.desktopOutputDir, fileName);
    copyFileAtomic(src, NodePath.join(versionDir, fileName), 0o644);
    const blockmapSrc = `${src}.blockmap`;
    if (NodeFS.existsSync(blockmapSrc)) {
      copyFileAtomic(blockmapSrc, NodePath.join(versionDir, `${fileName}.blockmap`), 0o644);
    }
  }

  // Write the manifest LAST so desktop clients never advertise a version before server archives exist.
  writeFileAtomic(NodePath.join(input.feedDir, NIGHTLY_LINUX_MANIFEST_NAME), manifestYaml, 0o644);

  pruneUpdateFeed(input.feedDir, { keepReleases: input.keepReleases, currentVersion: version });
  return { sha, version, appImageFile };
}

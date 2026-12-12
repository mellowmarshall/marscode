// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone self-hosted signed Expo Updates v1 publisher runs without Effect/node_modules.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { UpdateFeedConfig } from "./marscode-sync-fleet-config.ts";
import { assertValidSha, assertValidVersion } from "./marscode-sync-fleet-scripts.ts";
import { writeFileAtomic } from "./marscode-sync-install.ts";
import {
  computeBase64UrlSha256,
  computeHexSha256,
  guessAssetContentType,
  OTA_ASSETS_DIR,
  OTA_CURRENT_FILENAME,
  OTA_FINGERPRINT_PATTERN,
  OTA_RUNTIMES_DIR,
  readPublishedOtaEnvelope,
  signExpoManifestBytes,
  verifyExpoManifestSignature,
  type PublishedOtaEnvelope,
} from "./marscode-mobile-ota-protocol.ts";
import {
  mobileAndroidOtaDir,
  mobileAndroidOtaUrl,
  type MobileAndroidConfig,
} from "./marscode-sync-mobile-android-config.ts";

export const DEFAULT_ASSET_PRUNE_GRACE_MS = 10 * 60 * 1000;

const SAFE_KEY_PATTERN = /^[A-Za-z0-9._-]+$/;
const SAFE_EXT_PATTERN = /^[a-z0-9]{1,16}$/i;

interface ExpoExportAssetEntry {
  readonly path: string;
  readonly ext: string;
}

interface ExpoExportMetadata {
  readonly fileMetadata?: {
    readonly android?: {
      readonly bundle?: unknown;
      readonly assets?: unknown;
    };
  };
}

interface StagedBinaryAsset {
  readonly filename: string;
  readonly bytes: Buffer;
}

export interface ExpoUpdateAsset {
  readonly hash: string;
  readonly key: string;
  readonly contentType: string;
  readonly fileExtension: string;
  readonly url: string;
}

export function parseExpoConfigJson(stdout: string): Record<string, unknown> {
  const start = stdout.indexOf("{");
  if (start === -1) {
    throw new Error("marscode-sync: expo config --type public --json produced no JSON output");
  }
  const parsed: unknown = JSON.parse(stdout.slice(start));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("marscode-sync: expo config --type public --json did not return an object");
  }
  return parsed as Record<string, unknown>;
}

function stripOptionalNestedKey(
  record: Record<string, unknown>,
  sectionKey: string,
  fieldKey: string,
): void {
  const section = record[sectionKey];
  if (section && typeof section === "object" && !Array.isArray(section)) {
    const copy = { ...(section as Record<string, unknown>) };
    delete copy[fieldKey];
    record[sectionKey] = copy;
  }
}

export function sanitizeExpoClientConfig(input: {
  readonly rawConfig: Record<string, unknown>;
  readonly version: string;
  readonly fingerprint: string;
  readonly updatesUrl: string;
  readonly channel: string;
}): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...input.rawConfig };
  delete sanitized._internal;
  stripOptionalNestedKey(sanitized, "android", "googleServicesFile");
  stripOptionalNestedKey(sanitized, "ios", "googleServicesFile");

  const rawUpdates =
    sanitized.updates && typeof sanitized.updates === "object" && !Array.isArray(sanitized.updates)
      ? { ...(sanitized.updates as Record<string, unknown>) }
      : {};
  delete rawUpdates.codeSigningCertificate;
  rawUpdates.enabled = true;
  rawUpdates.url = input.updatesUrl;
  rawUpdates.requestHeaders = { "expo-channel-name": input.channel };

  return {
    ...sanitized,
    version: input.version,
    runtimeVersion: input.fingerprint,
    updates: rawUpdates,
  };
}

function resolveSafeExportFile(exportDir: string, relativePath: string): string {
  const realRoot = NodeFS.realpathSync(exportDir);
  const candidate = NodePath.resolve(realRoot, relativePath);
  if (!candidate.startsWith(`${realRoot}${NodePath.sep}`)) {
    throw new Error(`marscode-sync: expo export path escapes export directory: ${relativePath}`);
  }
  if (!NodeFS.existsSync(candidate)) {
    throw new Error(`marscode-sync: exported file is missing: ${relativePath}`);
  }
  const realResolved = NodeFS.realpathSync(candidate);
  if (!realResolved.startsWith(`${realRoot}${NodePath.sep}`)) {
    throw new Error(`marscode-sync: expo export symlink escapes export directory: ${relativePath}`);
  }
  if (!NodeFS.statSync(realResolved).isFile()) {
    throw new Error(`marscode-sync: exported file is not a regular file: ${relativePath}`);
  }
  return realResolved;
}

function writeBinaryFileAtomic(destPath: string, bytes: Buffer): void {
  const dir = NodePath.dirname(destPath);
  NodeFS.mkdirSync(dir, { recursive: true, mode: 0o755 });
  NodeFS.chmodSync(dir, 0o755);
  const tmpPath = NodePath.join(dir, `.${NodePath.basename(destPath)}.tmp-${process.pid}`);
  try {
    NodeFS.writeFileSync(tmpPath, bytes, { mode: 0o644 });
    NodeFS.chmodSync(tmpPath, 0o644);
    NodeFS.renameSync(tmpPath, destPath);
  } catch (err) {
    NodeFS.rmSync(tmpPath, { force: true });
    throw err;
  }
}

function readExpoExportAndroidMetadata(exportDir: string): {
  readonly bundle: string;
  readonly assets: ReadonlyArray<ExpoExportAssetEntry>;
} {
  const metadataPath = NodePath.join(exportDir, "metadata.json");
  if (!NodeFS.existsSync(metadataPath)) {
    throw new Error(`marscode-sync: expo export did not create metadata.json in ${exportDir}`);
  }
  const parsed = JSON.parse(NodeFS.readFileSync(metadataPath, "utf8")) as ExpoExportMetadata;
  const android = parsed.fileMetadata?.android;
  if (!android || typeof android.bundle !== "string" || android.bundle.trim().length === 0) {
    throw new Error(
      "marscode-sync: expo export metadata.json is missing fileMetadata.android.bundle",
    );
  }
  const rawAssets = Array.isArray(android.assets) ? android.assets : [];
  const assets: ExpoExportAssetEntry[] = [];
  for (const item of rawAssets) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as { path?: unknown }).path !== "string" ||
      typeof (item as { ext?: unknown }).ext !== "string"
    ) {
      throw new Error("marscode-sync: expo export metadata.json contains an invalid asset entry");
    }
    assets.push({
      path: (item as { path: string }).path,
      ext: (item as { ext: string }).ext,
    });
  }
  return { bundle: android.bundle, assets };
}

export function pruneMobileAndroidOta(
  otaDir: string,
  options: {
    readonly keepReleases: number;
    readonly pinnedFingerprints: ReadonlySet<string>;
    readonly dereferencedAssets?: ReadonlyArray<string> | undefined;
    readonly assetGraceMs?: number | undefined;
    readonly nowMs?: number | undefined;
  },
): {
  readonly removedRuntimes: ReadonlyArray<string>;
  readonly removedAssets: ReadonlyArray<string>;
} {
  const runtimesDir = NodePath.join(otaDir, OTA_RUNTIMES_DIR);
  const assetsDir = NodePath.join(otaDir, OTA_ASSETS_DIR);
  if (!NodeFS.existsSync(runtimesDir)) {
    return { removedRuntimes: [], removedAssets: [] };
  }
  const records: Array<{
    readonly fp: string;
    readonly createdAt: string;
    readonly assets: ReadonlyArray<string>;
  }> = [];
  for (const entry of NodeFS.readdirSync(runtimesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !OTA_FINGERPRINT_PATTERN.test(entry.name)) continue;
    const envelope = readPublishedOtaEnvelope(
      NodePath.join(runtimesDir, entry.name, OTA_CURRENT_FILENAME),
    );
    records.push({
      fp: entry.name,
      createdAt: envelope?.createdAt ?? "",
      assets: envelope?.assetFiles ?? [],
    });
  }
  const sorted = records.toSorted((left, right) => right.createdAt.localeCompare(left.createdAt));
  const existingFps = new Set(sorted.map((record) => record.fp));
  const keep = new Set<string>();
  for (const fp of options.pinnedFingerprints) {
    if (existingFps.has(fp)) keep.add(fp);
  }
  for (const record of sorted) {
    if (keep.size >= options.keepReleases) break;
    keep.add(record.fp);
  }
  const removedRuntimes: string[] = [];
  const referencedAssets = new Set<string>();
  const justDereferenced = new Set<string>(options.dereferencedAssets ?? []);
  for (const record of sorted) {
    if (keep.has(record.fp)) {
      for (const fileName of record.assets) referencedAssets.add(fileName);
    } else {
      for (const fileName of record.assets) justDereferenced.add(fileName);
      NodeFS.rmSync(NodePath.join(runtimesDir, record.fp), { recursive: true, force: true });
      removedRuntimes.push(record.fp);
    }
  }
  const assetGraceMs = options.assetGraceMs ?? DEFAULT_ASSET_PRUNE_GRACE_MS;
  const nowMs = options.nowMs ?? Date.now();
  const removedAssets: string[] = [];
  if (NodeFS.existsSync(assetsDir)) {
    for (const entry of NodeFS.readdirSync(assetsDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith(".")) continue;
      if (referencedAssets.has(entry.name)) continue;
      const assetPath = NodePath.join(assetsDir, entry.name);
      if (assetGraceMs > 0) {
        if (justDereferenced.has(entry.name)) {
          try {
            const stampSec = nowMs / 1000;
            NodeFS.utimesSync(assetPath, stampSec, stampSec);
          } catch {}
          continue;
        }
        try {
          const stat = NodeFS.statSync(assetPath);
          if (nowMs - stat.mtimeMs < assetGraceMs) continue;
        } catch {
          continue;
        }
      }
      NodeFS.rmSync(assetPath, { force: true });
      removedAssets.push(entry.name);
    }
  }
  return { removedRuntimes, removedAssets };
}

function resolveMonotonicCreatedAt(
  explicitCreatedAt: string | undefined,
  previousEnvelope: PublishedOtaEnvelope | undefined,
  nowMs: number,
): string {
  if (explicitCreatedAt !== undefined) return explicitCreatedAt;
  const prevMs = previousEnvelope ? Date.parse(previousEnvelope.createdAt) : Number.NaN;
  const effectiveMs = Number.isFinite(prevMs) && nowMs <= prevMs ? prevMs + 1 : nowMs;
  return new Date(effectiveMs).toISOString();
}

export function publishMobileAndroidOta(input: {
  readonly updateFeed: UpdateFeedConfig;
  readonly config: MobileAndroidConfig;
  readonly exportDir: string;
  readonly fingerprint: string;
  readonly sha: string;
  readonly version: string;
  readonly expoClientConfig: Record<string, unknown>;
  readonly pinnedFingerprints?: ReadonlyArray<string> | undefined;
  readonly createdAt?: string | undefined;
  readonly updateId?: string | undefined;
  readonly assetGraceMs?: number | undefined;
  readonly nowMs?: number | undefined;
}): {
  readonly updateId: string;
  readonly otaDir: string;
  readonly otaUrl: string;
  readonly assetCount: number;
  readonly envelopePath: string;
} {
  const sha = assertValidSha(input.sha);
  const version = assertValidVersion(input.version);
  const fingerprint = input.fingerprint.trim();
  if (!OTA_FINGERPRINT_PATTERN.test(fingerprint)) {
    throw new Error(
      `marscode-sync: invalid Android runtime fingerprint: ${JSON.stringify(fingerprint)}`,
    );
  }

  const exported = readExpoExportAndroidMetadata(input.exportDir);
  const privateKeyPem = NodeFS.readFileSync(input.config.codeSigningPrivateKey, "utf8");
  const certificatePem = NodeFS.readFileSync(input.config.codeSigningCertificate, "utf8");

  const otaDir = mobileAndroidOtaDir(input.updateFeed, input.config);
  const otaUrl = mobileAndroidOtaUrl(input.updateFeed, input.config);
  const assetsDir = NodePath.join(otaDir, OTA_ASSETS_DIR);
  const runtimeDir = NodePath.join(otaDir, OTA_RUNTIMES_DIR, fingerprint);
  const envelopePath = NodePath.join(runtimeDir, OTA_CURRENT_FILENAME);
  const previousEnvelope = readPublishedOtaEnvelope(envelopePath);

  const stagedAssets = new Map<string, StagedBinaryAsset>();
  const bundleSource = resolveSafeExportFile(input.exportDir, exported.bundle);
  const bundleBytes = NodeFS.readFileSync(bundleSource);
  const bundleHex = computeHexSha256(bundleBytes);
  const bundleRawExt = NodePath.extname(exported.bundle).replace(/^\.+/, "").toLowerCase();
  const bundleExt = SAFE_EXT_PATTERN.test(bundleRawExt) ? `.${bundleRawExt}` : ".bundle";
  const bundleFilename = `${bundleHex}${bundleExt}`;
  stagedAssets.set(bundleFilename, { filename: bundleFilename, bytes: bundleBytes });

  const launchAsset: ExpoUpdateAsset = {
    hash: computeBase64UrlSha256(bundleBytes),
    key: bundleHex,
    contentType: guessAssetContentType(bundleExt),
    fileExtension: bundleExt,
    url: `${otaUrl}/${OTA_ASSETS_DIR}/${bundleFilename}`,
  };

  const seenAssetKeys = new Set<string>();
  const manifestAssets: ExpoUpdateAsset[] = [];
  for (const item of exported.assets) {
    const extClean = item.ext.trim().replace(/^\.+/, "").toLowerCase();
    if (!SAFE_EXT_PATTERN.test(extClean)) {
      throw new Error(
        `marscode-sync: unsafe exported asset extension: ${JSON.stringify(item.ext)}`,
      );
    }
    const key = NodePath.basename(item.path);
    if (!SAFE_KEY_PATTERN.test(key) || key === "." || key === "..") {
      throw new Error(`marscode-sync: unsafe exported asset key: ${JSON.stringify(item.path)}`);
    }
    const fileExtension = `.${extClean}`;
    const dedupeKey = `${key}${fileExtension}`;
    if (seenAssetKeys.has(dedupeKey)) continue;
    seenAssetKeys.add(dedupeKey);

    const sourcePath = resolveSafeExportFile(input.exportDir, item.path);
    const bytes = NodeFS.readFileSync(sourcePath);
    const storedFilename = `${computeHexSha256(bytes)}${fileExtension}`;
    if (!stagedAssets.has(storedFilename)) {
      stagedAssets.set(storedFilename, { filename: storedFilename, bytes });
    }

    manifestAssets.push({
      hash: computeBase64UrlSha256(bytes),
      key,
      contentType: guessAssetContentType(fileExtension),
      fileExtension,
      url: `${otaUrl}/${OTA_ASSETS_DIR}/${storedFilename}`,
    });
  }

  const nowMs = input.nowMs ?? Date.now();
  const updateId = input.updateId ?? NodeCrypto.randomUUID();
  const createdAt = resolveMonotonicCreatedAt(input.createdAt, previousEnvelope, nowMs);
  const manifest = {
    id: updateId,
    createdAt,
    runtimeVersion: fingerprint,
    launchAsset,
    assets: manifestAssets,
    metadata: {
      channel: input.config.channel,
      sha,
      version,
    },
    extra: {
      scopeKey: `@${input.config.slug}/${input.config.slug}`,
      expoClient: sanitizeExpoClientConfig({
        rawConfig: input.expoClientConfig,
        version,
        fingerprint,
        updatesUrl: otaUrl,
        channel: input.config.channel,
      }),
    },
  };

  const manifestBody = JSON.stringify(manifest);
  const manifestBytes = Buffer.from(manifestBody, "utf8");
  const { signatureHeader } = signExpoManifestBytes(
    manifestBytes,
    privateKeyPem,
    input.config.codeSigningKeyId,
  );
  verifyExpoManifestSignature(
    manifestBytes,
    signatureHeader,
    certificatePem,
    input.config.codeSigningKeyId,
    nowMs,
  );

  NodeFS.mkdirSync(assetsDir, { recursive: true, mode: 0o755 });
  NodeFS.chmodSync(otaDir, 0o755);
  NodeFS.chmodSync(assetsDir, 0o755);
  NodeFS.mkdirSync(runtimeDir, { recursive: true, mode: 0o755 });
  NodeFS.chmodSync(NodePath.join(otaDir, OTA_RUNTIMES_DIR), 0o755);
  NodeFS.chmodSync(runtimeDir, 0o755);

  for (const staged of stagedAssets.values()) {
    writeBinaryFileAtomic(NodePath.join(assetsDir, staged.filename), staged.bytes);
  }

  const envelope: PublishedOtaEnvelope = {
    id: updateId,
    createdAt,
    runtimeVersion: fingerprint,
    channel: input.config.channel,
    sha,
    version,
    signatureHeader,
    manifestBody,
    assetFiles: [...stagedAssets.keys()].toSorted(),
  };

  writeFileAtomic(envelopePath, `${JSON.stringify(envelope, null, 2)}\n`, 0o644);

  const pinned = new Set<string>([fingerprint, ...(input.pinnedFingerprints ?? [])]);
  pruneMobileAndroidOta(otaDir, {
    keepReleases: input.config.keepReleases,
    pinnedFingerprints: pinned,
    dereferencedAssets: previousEnvelope?.assetFiles,
    assetGraceMs: input.assetGraceMs,
    nowMs,
  });

  return {
    updateId,
    otaDir,
    otaUrl,
    assetCount: manifestAssets.length,
    envelopePath,
  };
}

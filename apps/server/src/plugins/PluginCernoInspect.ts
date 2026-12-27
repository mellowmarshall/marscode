// oxlint-disable effecttsgo/node-builtin-import -- Cerno plugin platform/arch support, repo resolution, receipt persistence, and fast status inspection.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type {
  HostStateBlocker,
  HostStateInstalledPlugin,
  HostStateSourcePlugin,
} from "@t3tools/contracts/hostState";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { type PluginCliPaths } from "./PluginCliCatalog.ts";

const DEFAULT_CERNO_REPO_URL = "https://github.com/mars-soft/cernibundus.git";
const DEFAULT_CERNO_REPO_BRANCH = "main";

export const CERNO_SYMLINKS = [
  "cerno-monitor-guard",
  "cerno-post-hook",
  "cerno-acp-harness",
  "cerno-exec",
  "cerno-bash-delegate",
] as const;

export const CERNO_TELEMETRY_TARGET = "../share/cerno/cerno_telemetry.py";

export const CERNO_MANAGED_BIN_NAMES = new Set<string>([
  "cerno",
  ...CERNO_SYMLINKS,
  "cerno-telemetry",
]);

const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]{1,128}$/;
export const SAFE_SHA_RE = /^[0-9a-f]{40}$/i;
const SAFE_SHA256_RE = /^[0-9a-f]{64}$/i;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface CernoInstallReceipt {
  readonly schema: 1;
  readonly repoUrl: string;
  readonly branch: string;
  readonly commitSha: string;
  readonly commitTimestampMs: number;
  readonly managedByMarsCode: boolean;
  readonly installedBinarySha256?: string | undefined;
  readonly displacedEntries?: ReadonlyArray<string> | undefined;
}

export function sha256File(filePath: string): string | null {
  try {
    const st = NodeFS.lstatSync(filePath);
    if (!st.isFile()) return null;
    return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

export function isCernoNativeArchSupported(platform: NodeJS.Platform, arch: string): boolean {
  const normArch = arch.trim().toLowerCase();
  return (
    platform === "linux" && (normArch === "x64" || normArch === "x86_64" || normArch === "amd64")
  );
}

function isSafeRepoUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("-") || CTRL_CHAR_RE.test(trimmed)) return false;
  return (
    trimmed.startsWith("https://") || trimmed.startsWith("file://") || NodePath.isAbsolute(trimmed)
  );
}

function isSafeBranch(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    SAFE_BRANCH_RE.test(trimmed) &&
    !trimmed.startsWith("-") &&
    !trimmed.startsWith("/") &&
    !trimmed.endsWith("/") &&
    !trimmed.includes("..")
  );
}

export function resolveCernoRepoUrl(override?: string): string {
  const candidate = (override ?? DEFAULT_CERNO_REPO_URL).trim();
  return isSafeRepoUrl(candidate) ? candidate : DEFAULT_CERNO_REPO_URL;
}

export function resolveCernoRepoBranch(override?: string): string {
  const candidate = (override ?? DEFAULT_CERNO_REPO_BRANCH).trim();
  return isSafeBranch(candidate) ? candidate : DEFAULT_CERNO_REPO_BRANCH;
}

export function resolveCernoRepoDir(paths: PluginCliPaths, override?: string): string {
  const explicit = (override ?? "").trim();
  if (explicit && NodePath.isAbsolute(explicit) && !CTRL_CHAR_RE.test(explicit)) {
    return explicit;
  }
  return NodePath.join(paths.pluginReposDir, "cernibundus");
}

export function readCernoReceipt(receiptPath: string): CernoInstallReceipt | null {
  try {
    const raw = JSON.parse(
      NodeFS.readFileSync(receiptPath, "utf8"),
    ) as Partial<CernoInstallReceipt>;
    if (
      !raw ||
      raw.schema !== 1 ||
      typeof raw.repoUrl !== "string" ||
      typeof raw.branch !== "string" ||
      typeof raw.commitSha !== "string" ||
      !SAFE_SHA_RE.test(raw.commitSha) ||
      typeof raw.commitTimestampMs !== "number" ||
      !Number.isFinite(raw.commitTimestampMs)
    ) {
      return null;
    }
    const installedBinarySha256 =
      typeof raw.installedBinarySha256 === "string" &&
      SAFE_SHA256_RE.test(raw.installedBinarySha256.trim())
        ? raw.installedBinarySha256.trim().toLowerCase()
        : undefined;
    const displacedEntries = Array.isArray(raw.displacedEntries)
      ? raw.displacedEntries.filter(
          (entry): entry is string =>
            typeof entry === "string" && CERNO_MANAGED_BIN_NAMES.has(entry),
        )
      : undefined;
    return {
      schema: 1,
      repoUrl: raw.repoUrl,
      branch: raw.branch,
      commitSha: raw.commitSha.toLowerCase(),
      commitTimestampMs: raw.commitTimestampMs,
      managedByMarsCode: raw.managedByMarsCode === true,
      ...(installedBinarySha256 ? { installedBinarySha256 } : {}),
      ...(displacedEntries && displacedEntries.length > 0 ? { displacedEntries } : {}),
    };
  } catch {
    return null;
  }
}

export function saveCernoReceipt(receiptPath: string, receipt: CernoInstallReceipt): void {
  NodeFS.mkdirSync(NodePath.dirname(receiptPath), { recursive: true });
  const tmpPath = `${receiptPath}.next.${process.pid}.${NodeCrypto.randomBytes(4).toString("hex")}`;
  try {
    NodeFS.writeFileSync(tmpPath, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o644 });
    NodeFS.renameSync(tmpPath, receiptPath);
  } catch (err) {
    NodeFS.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function isExecutableFile(filePath: string): boolean {
  try {
    if (!NodeFS.statSync(filePath).isFile()) return false;
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isCernoBinaryPresent(paths: PluginCliPaths): boolean {
  const cernoBin = NodePath.join(paths.binDir, "cerno");
  if (!isExecutableFile(cernoBin)) return false;
  return CERNO_SYMLINKS.every((name) => isExecutableFile(NodePath.join(paths.binDir, name)));
}

export function isMarsCodeOwnedCernoEntry(
  paths: PluginCliPaths,
  name: string,
  receipt: CernoInstallReceipt | null,
): boolean {
  if (!receipt?.managedByMarsCode) return false;
  const destPath = NodePath.join(paths.binDir, name);
  if (name === "cerno") {
    if (!receipt.installedBinarySha256) return false;
    return sha256File(destPath) === receipt.installedBinarySha256;
  }
  try {
    const st = NodeFS.lstatSync(destPath);
    if (!st.isSymbolicLink()) return false;
    const target = NodeFS.readlinkSync(destPath);
    if (name === "cerno-telemetry") return target === CERNO_TELEMETRY_TARGET;
    return target === "cerno";
  } catch {
    return false;
  }
}

function resolveCanonicalWithFallback(targetPath: string): string {
  const abs = NodePath.resolve(targetPath);
  try {
    return NodeFS.realpathSync(abs);
  } catch {
    const parent = NodePath.dirname(abs);
    if (parent === abs) return abs;
    return NodePath.join(resolveCanonicalWithFallback(parent), NodePath.basename(abs));
  }
}

export function inspectManagedCheckoutDir(
  candidate: string,
  parentDir: string,
): { readonly isManaged: boolean; readonly isSymlink: boolean } {
  let isSymlink = false;
  try {
    isSymlink = NodeFS.lstatSync(candidate).isSymbolicLink();
  } catch {
    isSymlink = false;
  }
  if (isSymlink) {
    return { isManaged: false, isSymlink: true };
  }
  const canonicalParent = resolveCanonicalWithFallback(parentDir);
  const canonicalCandidate = resolveCanonicalWithFallback(candidate);
  const rel = NodePath.relative(canonicalParent, canonicalCandidate);
  const isManaged = Boolean(rel) && !rel.startsWith("..") && !NodePath.isAbsolute(rel);
  return { isManaged, isSymlink: false };
}

function readExternalCernoManifestSha(cernoShareDir: string): string | undefined {
  try {
    const raw = JSON.parse(
      NodeFS.readFileSync(NodePath.join(cernoShareDir, "install_manifest.json"), "utf8"),
    ) as { readonly repo_git_sha?: unknown };
    if (typeof raw.repo_git_sha === "string" && SAFE_SHA_RE.test(raw.repo_git_sha.trim())) {
      return raw.repo_git_sha.trim().toLowerCase();
    }
  } catch {
    // External manifest is optional.
  }
  return undefined;
}

export function inspectCernoPluginStatus(input: {
  readonly enabled: boolean;
  readonly paths: PluginCliPaths;
  readonly platform: NodeJS.Platform;
  readonly arch?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly repoUrl?: string | undefined;
  readonly branch?: string | undefined;
}): {
  readonly installed: HostStateInstalledPlugin;
  readonly sourcePlugin: HostStateSourcePlugin;
  readonly blocker?: HostStateBlocker | undefined;
} {
  const arch = input.arch ?? HostProcess.Architecture.defaultValue();
  const repoUrl = resolveCernoRepoUrl(input.repoUrl);
  const branch = resolveCernoRepoBranch(input.branch);
  const receipt = readCernoReceipt(input.paths.cernoReceiptPath);
  const externalSha = readExternalCernoManifestSha(input.paths.cernoShareDir);
  const hasBin = isExecutableFile(NodePath.join(input.paths.binDir, "cerno"));
  const commitSha = receipt?.commitSha ?? externalSha;
  const commitTimestampMs = receipt?.commitTimestampMs;

  const sourcePlugin: HostStateSourcePlugin = {
    pluginId: "cerno",
    repoUrl,
    branch,
    ...(commitSha ? { commitSha } : {}),
    ...(commitTimestampMs !== undefined ? { commitTimestampMs } : {}),
  };

  if (!isCernoNativeArchSupported(input.platform, arch)) {
    const detail = `cerno native C11 AVX2 binary requires linux-x64 (host is ${input.platform}-${arch})`;
    return {
      installed: {
        id: "cerno",
        enabled: input.enabled,
        status: "unsupported",
        detail,
      },
      sourcePlugin,
      ...(input.enabled
        ? {
            blocker: {
              domain: "plugins" as const,
              item: "cerno",
              reason: detail,
            },
          }
        : {}),
    };
  }

  if (hasBin) {
    const allLinksPresent = isCernoBinaryPresent(input.paths);
    return {
      installed: {
        id: "cerno",
        enabled: input.enabled,
        status: allLinksPresent ? "installed" : "stale",
        ...(commitSha ? { version: commitSha.slice(0, 12) } : {}),
        ...(!allLinksPresent ? { detail: "missing one or more cerno helper symlinks" } : {}),
      },
      sourcePlugin,
    };
  }

  return {
    installed: {
      id: "cerno",
      enabled: input.enabled,
      status: "missing",
      ...(input.enabled ? { detail: "cerno binary not installed in ~/.local/bin" } : {}),
    },
    sourcePlugin,
    ...(input.enabled
      ? {
          blocker: {
            domain: "plugins" as const,
            item: "cerno",
            reason: "cerno binary not installed yet",
          },
        }
      : {}),
  };
}

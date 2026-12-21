export type BinaryTargetKind = "vp-pack-cli" | "guard-protocol" | "host-guards";

export interface SyncBinaryTarget {
  readonly id: string;
  readonly kind: BinaryTargetKind;
  readonly binName: string;
  readonly pkgName: string;
  readonly pkgRel: string;
  readonly watchPrefixes: ReadonlyArray<string>;
  readonly stageShipQueue?: boolean;
}

export const APP_IMAGE_TARGET_ID = "desktop-appimage";

const SHARED_BUILD_FILES = ["pnpm-lock.yaml", "vite.config.ts", "tsconfig.base.json"] as const;
const PARITY_PROBE_FILE = "scripts/ship/marscode-sync-parity.ts";

export const SYNC_BINARY_TARGETS: ReadonlyArray<SyncBinaryTarget> = [
  {
    id: "ship-queue",
    kind: "vp-pack-cli",
    binName: "ship-queue",
    pkgName: "@t3tools/ship-queue",
    pkgRel: "packages/ship-queue",
    watchPrefixes: [
      "packages/ship-queue/",
      "packages/guard-protocol/",
      "packages/ssh/",
      "packages/shared/",
      "packages/contracts/",
      ...SHARED_BUILD_FILES,
    ],
    stageShipQueue: true,
  },
  {
    id: "playbook",
    kind: "vp-pack-cli",
    binName: "playbook",
    pkgName: "@t3tools/playbook",
    pkgRel: "packages/playbook",
    watchPrefixes: [
      "packages/playbook/",
      "packages/rsi-core/",
      "packages/fleet/",
      "packages/guard-protocol/",
      "packages/surface/",
      PARITY_PROBE_FILE,
      ...SHARED_BUILD_FILES,
    ],
  },
  {
    id: "runlog",
    kind: "vp-pack-cli",
    binName: "runlog",
    pkgName: "@t3tools/runlog",
    pkgRel: "packages/runlog",
    watchPrefixes: ["packages/runlog/", PARITY_PROBE_FILE, ...SHARED_BUILD_FILES],
  },
  {
    id: "fleet",
    kind: "vp-pack-cli",
    binName: "fleet",
    pkgName: "@t3tools/fleet",
    pkgRel: "packages/fleet",
    watchPrefixes: ["packages/fleet/", PARITY_PROBE_FILE, ...SHARED_BUILD_FILES],
  },
  {
    id: "surface",
    kind: "vp-pack-cli",
    binName: "surface",
    pkgName: "@t3tools/surface",
    pkgRel: "packages/surface",
    watchPrefixes: ["packages/surface/", PARITY_PROBE_FILE, ...SHARED_BUILD_FILES],
  },
  {
    id: "marscode-guard",
    kind: "guard-protocol",
    binName: "marscode-guard",
    pkgName: "@t3tools/guard-protocol",
    pkgRel: "packages/guard-protocol",
    watchPrefixes: ["packages/guard-protocol/"],
  },
  {
    id: "marscode-host-guard",
    kind: "host-guards",
    binName: "marscode-host-guard",
    pkgName: "@t3tools/host-guards",
    pkgRel: "packages/host-guards",
    watchPrefixes: [
      "packages/host-guards/",
      "packages/guard-protocol/",
      "packages/shared/",
      "packages/contracts/",
      ...SHARED_BUILD_FILES,
    ],
  },
];

export function matchesPathPrefix(filePath: string, prefix: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return prefix.endsWith("/") ? normalized.startsWith(prefix) : normalized === prefix;
}

export function matchesBinaryTarget(target: SyncBinaryTarget, filePath: string): boolean {
  return target.watchPrefixes.some((prefix) => matchesPathPrefix(filePath, prefix));
}

const APP_IMAGE_EXACT_FILES = new Set([
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "package.json",
  "vite.config.ts",
  "scripts/build-desktop-artifact.ts",
  "scripts/lib/stage-plugin-clis.ts",
  "scripts/linux-after-pack.ts",
  "scripts/linux-glibc.ts",
  "scripts/update-release-package-versions.ts",
]);

const APP_IMAGE_EXCLUDED_PREFIXES = ["apps/marketing/", "apps/mobile/"];

const APP_IMAGE_INCLUDED_PREFIXES = ["apps/", "packages/", "native/", "assets/", "packaging/"];

export function matchesAppImageSource(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (APP_IMAGE_EXACT_FILES.has(normalized)) return true;
  if (APP_IMAGE_EXCLUDED_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return false;
  return APP_IMAGE_INCLUDED_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function isDependencyManifestFile(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return (
    normalized === "pnpm-lock.yaml" ||
    normalized === "pnpm-workspace.yaml" ||
    normalized === "package.json" ||
    normalized.endsWith("/package.json")
  );
}

// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export const DEP_REPO_NAME_RE = /^[A-Za-z0-9._-]+$/;

export interface DepEcosystemSpec {
  readonly manager: string;
  readonly label: string;
  readonly matchManifest: (relPath: string, base: string) => boolean;
  readonly lockfiles: ReadonlyArray<string>;
}

const PIN_EXACT_PATHS: ReadonlySet<string> = new Set([
  "infra/ci-host/sq_pins.json",
  "infra/ci-host/ci-hosts.json",
  "infra/ci-host/ci-fleet-tools.sh",
]);

const NPM_MANIFEST_BASENAMES: ReadonlySet<string> = new Set([
  "package.json",
  "pnpm-workspace.yaml",
  ".yarnrc.yml",
  ".yarnrc",
  ".npmrc",
]);

const PIP_REQ_RE = /^[\w-]*requirements([-._]\w+)?\.(txt|pip)$/;
const DOCKERFILE_RE =
  /^(?:[Dd]ocker|[Cc]ontainer)file(?:\.[^/]+)?$|^[^/]+\.(?:[Dd]ocker|[Cc]ontainer)file$/;
const COMPOSE_RE = /^(?:docker-)?compose[^/]*\.ya?ml$/;
const GH_ACTION_WORKFLOW_RE =
  /(?:^|\/)(?:workflow-templates|\.(?:github|gitea|forgejo)\/(?:workflows|actions))\/.+\.ya?ml$/;
const MISE_RE =
  /(?:^|\/)(?:\.mise(?:\.[^/]+)?\.toml|mise(?:\.[^/]+)?\.toml|mise\/config(?:\.[^/]+)?\.toml|\.mise\/config(?:\.[^/]+)?\.toml|\.config\/mise\/(?:mise|config)(?:\.[^/]+)?\.toml|\.config\/mise\/conf\.d\/[^/]+\.toml|\.rtx(?:\.[^/]+)?\.toml)$/;
const GRADLE_FILE_RE =
  /(?:\.gradle(?:\.kts)?$|(?:^|\/)gradle\.properties$|(?:^|\/)gradle\/.+\.toml$|(?:^|\/)buildSrc\/.+\.kt$|\.versions\.toml$|(?:^|\/)versions\.(?:props|lock)$)/;
const GRADLE_WRAPPER_RE = /(?:^|\/)gradle\/wrapper\/gradle-wrapper\.properties$/;
const RUST_TOOLCHAIN_RE = /^rust-toolchain(?:\.toml)?$/;

export const DEP_ECOSYSTEMS: ReadonlyArray<DepEcosystemSpec> = [
  {
    manager: "npm",
    label: "npm/pnpm",
    matchManifest: (_p, base) => NPM_MANIFEST_BASENAMES.has(base),
    lockfiles: [
      "pnpm-lock.yaml",
      "package-lock.json",
      "npm-shrinkwrap.json",
      "yarn.lock",
      "bun.lock",
    ],
  },
  {
    manager: "pep621",
    label: "Python (pyproject)",
    matchManifest: (_p, base) => base === "pyproject.toml",
    lockfiles: ["uv.lock"],
  },
  {
    manager: "pip_requirements",
    label: "Python (requirements)",
    matchManifest: (_p, base) => PIP_REQ_RE.test(base),
    lockfiles: [],
  },
  {
    manager: "cargo",
    label: "Cargo",
    matchManifest: (_p, base) => base === "Cargo.toml",
    lockfiles: ["Cargo.lock"],
  },
  {
    manager: "rust-toolchain",
    label: "Rust toolchain",
    matchManifest: (_p, base) => RUST_TOOLCHAIN_RE.test(base),
    lockfiles: [],
  },
  {
    manager: "gomod",
    label: "Go modules",
    matchManifest: (_p, base) => base === "go.mod",
    lockfiles: ["go.sum"],
  },
  {
    manager: "gradle",
    label: "Gradle",
    matchManifest: (p) => GRADLE_FILE_RE.test(p),
    lockfiles: ["gradle.lockfile"],
  },
  {
    manager: "gradle-wrapper",
    label: "Gradle wrapper",
    matchManifest: (p) => GRADLE_WRAPPER_RE.test(p),
    lockfiles: ["gradlew", "gradlew.bat", "gradle-wrapper.jar"],
  },
  {
    manager: "dockerfile",
    label: "Docker images",
    matchManifest: (_p, base) => DOCKERFILE_RE.test(base),
    lockfiles: [],
  },
  {
    manager: "docker-compose",
    label: "Compose images",
    matchManifest: (_p, base) => COMPOSE_RE.test(base),
    lockfiles: [],
  },
  {
    manager: "github-actions",
    label: "GitHub Actions",
    matchManifest: (p, base) =>
      GH_ACTION_WORKFLOW_RE.test(p) || base === "action.yml" || base === "action.yaml",
    lockfiles: [],
  },
  {
    manager: "mise",
    label: "mise tools",
    matchManifest: (p) => MISE_RE.test(p),
    lockfiles: [],
  },
  {
    manager: "asdf",
    label: "asdf .tool-versions",
    matchManifest: (_p, base) => base === ".tool-versions",
    lockfiles: [],
  },
  {
    manager: "nvm",
    label: "Node (.nvmrc)",
    matchManifest: (_p, base) => base === ".nvmrc" || base === ".node-version",
    lockfiles: [],
  },
  {
    manager: "pyenv",
    label: "Python (.python-version)",
    matchManifest: (_p, base) => base === ".python-version",
    lockfiles: [],
  },
];

export const DEP_LOCKFILE_BASENAMES: ReadonlySet<string> = new Set(
  DEP_ECOSYSTEMS.flatMap((eco) => eco.lockfiles),
);

export const DEP_PIN_EXACT_PATHS: ReadonlySet<string> = PIN_EXACT_PATHS;

export const DEP_ECOSYSTEM_BY_MANAGER: ReadonlyMap<string, DepEcosystemSpec> = new Map(
  DEP_ECOSYSTEMS.map((eco) => [eco.manager, eco]),
);

const EXCLUDED_SEGMENTS: ReadonlySet<string> = new Set(["node_modules", "fixtures", "vendor"]);

export function isTrackedDepPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith("/") || relPath.split("/").includes("..")) return false;
  if (PIN_EXACT_PATHS.has(relPath)) return true;
  const parts = relPath.split("/");
  if (parts[0] === ".repos" || parts.some((seg) => EXCLUDED_SEGMENTS.has(seg))) return false;
  const base = parts[parts.length - 1] ?? "";
  if (DEP_LOCKFILE_BASENAMES.has(base)) return true;
  return DEP_ECOSYSTEMS.some((eco) => eco.matchManifest(relPath, base));
}

export const DEP_PATHSPECS: ReadonlyArray<string> = [
  ":(glob)**/package.json",
  ":(glob)**/pnpm-workspace.yaml",
  ":(glob)**/.yarnrc.yml",
  ":(glob)**/.yarnrc",
  ":(glob)**/.npmrc",
  ":(glob)**/pnpm-lock.yaml",
  ":(glob)**/package-lock.json",
  ":(glob)**/npm-shrinkwrap.json",
  ":(glob)**/yarn.lock",
  ":(glob)**/bun.lock",
  ":(glob)**/pyproject.toml",
  ":(glob)**/uv.lock",
  ":(glob)**/*requirements*.txt",
  ":(glob)**/*requirements*.pip",
  ":(glob)**/Cargo.toml",
  ":(glob)**/Cargo.lock",
  ":(glob)**/rust-toolchain",
  ":(glob)**/rust-toolchain.toml",
  ":(glob)**/go.mod",
  ":(glob)**/go.sum",
  ":(glob)**/*.gradle",
  ":(glob)**/*.gradle.kts",
  ":(glob)**/gradle.properties",
  ":(glob)**/gradle/**/*.toml",
  ":(glob)**/buildSrc/**/*.kt",
  ":(glob)**/*.versions.toml",
  ":(glob)**/versions.props",
  ":(glob)**/versions.lock",
  ":(glob)**/gradle.lockfile",
  ":(glob)**/gradle/wrapper/gradle-wrapper.properties",
  ":(glob)**/Dockerfile*",
  ":(glob)**/dockerfile*",
  ":(glob)**/Containerfile*",
  ":(glob)**/containerfile*",
  ":(glob)**/*.Dockerfile",
  ":(glob)**/*.Containerfile",
  ":(glob)**/*compose*.yml",
  ":(glob)**/*compose*.yaml",
  ":(glob)**/.github/workflows/*.yml",
  ":(glob)**/.github/workflows/*.yaml",
  ":(glob)**/.github/actions/**/*.yml",
  ":(glob)**/.github/actions/**/*.yaml",
  ":(glob)**/.gitea/workflows/*.yml",
  ":(glob)**/.gitea/workflows/*.yaml",
  ":(glob)**/.forgejo/workflows/*.yml",
  ":(glob)**/.forgejo/workflows/*.yaml",
  ":(glob)**/workflow-templates/*.yml",
  ":(glob)**/workflow-templates/*.yaml",
  ":(glob)**/action.yml",
  ":(glob)**/action.yaml",
  ":(glob)**/.mise*.toml",
  ":(glob)**/mise*.toml",
  ":(glob)**/mise/config*.toml",
  ":(glob)**/.mise/config*.toml",
  ":(glob)**/.config/mise/**/*.toml",
  ":(glob)**/.rtx*.toml",
  ":(glob)**/.tool-versions",
  ":(glob)**/.nvmrc",
  ":(glob)**/.node-version",
  ":(glob)**/.python-version",
  ...PIN_EXACT_PATHS,
  ":(exclude,glob).repos/**",
  ":(exclude,glob)**/node_modules/**",
  ":(exclude,glob)**/fixtures/**",
  ":(exclude,glob)**/vendor/**",
];

export function detectActiveManagers(
  paths: ReadonlyArray<string>,
  hasPins: boolean,
): ReadonlyArray<string> {
  const active = new Set<string>();
  for (const relPath of paths) {
    const parts = relPath.split("/");
    const base = parts[parts.length - 1] ?? "";
    for (const eco of DEP_ECOSYSTEMS) {
      if (!active.has(eco.manager) && eco.matchManifest(relPath, base)) {
        active.add(eco.manager);
      }
    }
  }
  if (hasPins) active.add("custom.regex");
  return [...active];
}

export function normalizeDepRepoKey(repo: string): string {
  const trimmed = repo.trim().replaceAll("/", "_");
  return trimmed;
}

export function isValidDepRepoKey(repo: string): boolean {
  return DEP_REPO_NAME_RE.test(normalizeDepRepoKey(repo));
}

export function ensureRenovateCacheDir(
  queueRoot?: string,
  renovateBin?: string,
  repoKey?: string,
): string | undefined {
  let base: string | undefined;
  if (queueRoot) {
    base = NodePath.join(queueRoot, "dependencies", "renovate-cache");
  } else if (renovateBin) {
    try {
      const runtimeRoot = NodePath.resolve(NodeFS.realpathSync(renovateBin), "../../..");
      base = NodePath.join(runtimeRoot, "renovate-cache");
    } catch {
      base = undefined;
    }
  }
  if (!base) return undefined;
  const safeRepo = repoKey ? normalizeDepRepoKey(repoKey) : "";
  const target = safeRepo && DEP_REPO_NAME_RE.test(safeRepo) ? NodePath.join(base, safeRepo) : base;
  try {
    NodeFS.mkdirSync(target, { recursive: true, mode: 0o700 });
    NodeFS.chmodSync(target, 0o700);
    return target;
  } catch {
    return undefined;
  }
}

const RENOVATE_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "PATH",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
]);

/**
 * Returns `os.tmpdir()` when it exists as a directory, otherwise falls back to `/tmp`.
 * Detached workers can outlive an ephemeral session `TMPDIR` whose parent directory was removed.
 */
export function resolveSafeTmpDir(): string {
  const dir = NodeOS.tmpdir();
  try {
    if (NodeFS.statSync(dir).isDirectory()) return dir;
  } catch {
    // Ephemeral TMPDIR disappeared; fall back to /tmp.
  }
  return "/tmp";
}

export function buildSafeRenovateEnv(
  extra: Readonly<Record<string, string>>,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of RENOVATE_ENV_ALLOWLIST) {
    const value = sourceEnv[key];
    if (value !== undefined) env[key] = value;
  }
  if (env.TMPDIR) {
    try {
      if (!NodeFS.statSync(env.TMPDIR).isDirectory()) env.TMPDIR = resolveSafeTmpDir();
    } catch {
      env.TMPDIR = resolveSafeTmpDir();
    }
  }
  return { ...env, ...extra };
}

export function renovateEcosystemPackageRules(): ReadonlyArray<Record<string, unknown>> {
  return [{ matchDepTypes: ["indirect"], enabled: true }];
}

function parsePatchedPackageName(rawKey: string): string | null {
  let key = rawKey.trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1).trim();
  }
  const peerIdx = key.indexOf("(");
  if (peerIdx > 0) key = key.slice(0, peerIdx);
  const atIdx = key.indexOf("@", 1);
  if (atIdx > 0) key = key.slice(0, atIdx);
  key = key.trim();
  return key.length > 0 ? key : null;
}

function addPatchedPackage(found: Set<string>, rawKey: string): void {
  const pkg = parsePatchedPackageName(rawKey);
  if (!pkg) return;
  found.add(pkg);
  // `playwright` pins exact `playwright-core` version, so keep both aligned when core is patched.
  if (pkg === "playwright-core") found.add("playwright");
}

/** Extracts package names from top-level `patchedDependencies:` in `pnpm-workspace.yaml`. */
export function extractPnpmPatchedPackages(yamlText: string): ReadonlyArray<string> {
  const found = new Set<string>();
  const clean = yamlText.replace(/^\uFEFF/, "");
  let inBlock = false;
  let blockIndent: number | null = null;
  for (const rawLine of clean.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!inBlock) {
      const header =
        /^(?:"patchedDependencies"|'patchedDependencies'|patchedDependencies)\s*:(.*)$/.exec(
          rawLine,
        );
      if (!header) continue;
      const tail = (header[1] ?? "").trim();
      if (tail.startsWith("{")) {
        const flow = tail.slice(
          1,
          tail.lastIndexOf("}") >= 0 ? tail.lastIndexOf("}") : tail.length,
        );
        for (const entry of flow.split(",")) {
          const m = /^\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^:]+?)\s*:/.exec(entry);
          if (m?.[1]) addPatchedPackage(found, m[1]);
        }
        break;
      }
      if (!tail || tail.startsWith("#")) inBlock = true;
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) break;
    if (blockIndent === null) blockIndent = indent;
    if (indent !== blockIndent) continue;
    const body = rawLine.slice(indent);
    const explicitKey = /^\?\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|.+?)\s*(?:#.*)?$/.exec(body);
    if (explicitKey?.[1]) {
      addPatchedPackage(found, explicitKey[1]);
      continue;
    }
    const match = /^("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^:]+?)\s*:(?:\s|$)/.exec(body);
    if (match?.[1]) addPatchedPackage(found, match[1]);
  }
  return [...found].toSorted();
}

/** Extracts package names from `pnpm.patchedDependencies` in `package.json`. */
export function extractPackageJsonPatchedPackages(pkgJsonText: string): ReadonlyArray<string> {
  try {
    const parsed = JSON.parse(pkgJsonText) as unknown;
    const pnpm =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { readonly pnpm?: unknown }).pnpm
        : null;
    const patched =
      pnpm && typeof pnpm === "object" && !Array.isArray(pnpm)
        ? (pnpm as { readonly patchedDependencies?: unknown }).patchedDependencies
        : null;
    if (!patched || typeof patched !== "object" || Array.isArray(patched)) return [];
    const found = new Set<string>();
    for (const key of Object.keys(patched as Record<string, unknown>)) {
      addPatchedPackage(found, key);
    }
    return [...found].toSorted();
  } catch {
    return [];
  }
}

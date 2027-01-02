export const SHIP_DECLARATION_FILE = ".ship-queue.conf";
export const LEGACY_SHIP_DECLARATION_FILE = ".tree-guard.conf";
export const SHIP_DECLARATION_FILES: ReadonlyArray<string> = [
  SHIP_DECLARATION_FILE,
  LEGACY_SHIP_DECLARATION_FILE,
];

export interface ProtectedRule {
  readonly test: (relPath: string) => boolean;
  readonly gateId: string;
  readonly reason: string;
}

export function isRsiManifestPath(relPath: string): boolean {
  if (
    relPath === ".playbook/evidence/rsi.json" ||
    relPath.endsWith("/.playbook/evidence/rsi.json")
  ) {
    return false;
  }
  return relPath === "rsi.json" || relPath.endsWith("/rsi.json");
}

export const PROTECTED_RULES: ReadonlyArray<ProtectedRule> = [
  {
    test: (p) => p === "host-guards/exceptions.json" || p.endsWith("/exceptions.json"),
    gateId: "allowlist",
    reason: "host-guards exceptions modified",
  },
  {
    test: (p) =>
      p === ".gitleaks.toml" ||
      p === ".gitleaksignore" ||
      p.endsWith("/.gitleaks.toml") ||
      p === "osv-scanner.toml" ||
      p.endsWith("/osv-scanner.toml") ||
      p === ".osv-scanner.toml" ||
      p.endsWith("/.osv-scanner.toml"),
    gateId: "allowlist",
    reason: "security-scanner allowlist modified",
  },
  {
    test: (p) => p === "hygiene.exceptions.json",
    gateId: "allowlist",
    reason: "public-hygiene exceptions modified",
  },
  {
    test: (p) =>
      p === "playbook/PLAYBOOK.md" || p === "PLAYBOOK.md" || p === "packages/playbook/PLAYBOOK.md",
    gateId: "playbook-amend",
    reason: "PLAYBOOK.md amended",
  },
  {
    test: (p) => p === "playbook.json",
    gateId: "playbook-declaration",
    reason: "playbook.json modified",
  },
  {
    test: (p) => p.startsWith("host-guards/") || p.startsWith("packages/host-guards/"),
    gateId: "host-guards",
    reason: "host-guards policy modified",
  },
  {
    test: (p) =>
      p === SHIP_DECLARATION_FILE ||
      p.startsWith(`${SHIP_DECLARATION_FILE}/`) ||
      p === LEGACY_SHIP_DECLARATION_FILE ||
      p.startsWith(`${LEGACY_SHIP_DECLARATION_FILE}/`) ||
      p.startsWith("scripts/ship/"),
    gateId: "ship-declaration",
    reason: "ship-queue declaration or step script modified",
  },
  {
    test: (p) => p.startsWith(".github/workflows/"),
    gateId: "ci-workflow",
    reason: "CI workflow modified",
  },
  {
    test: isRsiManifestPath,
    gateId: "rsi-manifest",
    reason: "rsi.json modified",
  },
];

export const UNTRACKED_PROTECTED_FIXED_PATHS: ReadonlyArray<string> = [
  "host-guards",
  "packages/host-guards",
  ".github/workflows",
  SHIP_DECLARATION_FILE,
  LEGACY_SHIP_DECLARATION_FILE,
  "scripts/ship",
  "playbook/PLAYBOOK.md",
  "packages/playbook/PLAYBOOK.md",
  "PLAYBOOK.md",
  "playbook.json",
  "rsi.json",
  ".gitleaks.toml",
  ".gitleaksignore",
  "osv-scanner.toml",
  ".osv-scanner.toml",
  "hygiene.exceptions.json",
];

export const UNTRACKED_PROTECTED_NESTED_GLOBS: ReadonlyArray<string> = [
  ":(glob)**/exceptions.json",
  ":(glob)**/.gitleaks.toml",
  ":(glob)**/osv-scanner.toml",
  ":(glob)**/.osv-scanner.toml",
  ":(glob)**/rsi.json",
];

export function classifyProtectedPath(relPath: string): ProtectedRule | null {
  if (relPath.startsWith("node_modules/") || relPath.includes("/node_modules/")) {
    return null;
  }
  for (const rule of PROTECTED_RULES) {
    if (rule.test(relPath)) return rule;
  }
  return null;
}

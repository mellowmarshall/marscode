// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { canonicalHomeDir } from "./hostConfig.ts";
import { ALLOW_VERDICT, type GuardVerdict } from "./pushGuard.ts";

const GITLEAKS_LEAKS_EXIT = 99;

const DEFAULT_GITLEAKS_CONFIG = `[extend]
useDefault = true

[[rules]]
id = "generic-api-key"
[[rules.allowlists]]
description = "JSON KTX metadata-section checksum, not an API key"
condition = "AND"
paths = ["\\\\.json$"]
regexTarget = "match"
regexes = ["^keyValueSha256[\\"']\\\\s*:\\\\s*[\\"'][a-f0-9]{64}[\\"']$"]

[[rules]]
id = "sourcegraph-access-token"
description = "Sourcegraph prefixed access token"
regex = "(?i)\\\\b(sgp_(?:[a-f0-9]{16}|local)_[a-f0-9]{40}|sgp_[a-f0-9]{40})\\\\b(?:[\\\\x60'\\"\\\\s;]|\\\\\\\\[nr]|$)"
secretGroup = 1
entropy = 3
keywords = ["sgp_"]

[[rules]]
id = "sourcegraph-legacy-access-token"
description = "Legacy Sourcegraph access token assigned in Sourcegraph context"
regex = "(?i)\\\\b[\\\\w.-]*sourcegraph[\\\\w.-]{0,40}[\\\\s'\\"]{0,3}(?:=|:)[\\\\x60'\\"\\\\s]{0,5}([a-f0-9]{40})\\\\b(?:[\\\\x60'\\"\\\\s;]|\\\\\\\\[nr]|$)"
secretGroup = 1
entropy = 3
keywords = ["sourcegraph"]
`;

const TAILSCALE_GITLEAKS_RULE = `[[rules]]
id = "tailscale-key"
description = "Tailscale API, Auth, OAuth Client, Webhook, or SCIM Key"
regex = '''\\btskey-(?:(?:auth|api|client|webhook|scim)-[A-Za-z0-9_-]{8,}|[A-Za-z0-9]{20,})\\b'''
keywords = ["tskey-"]
[[rules.allowlists]]
description = "Known upstream synthetic test fixture"
regexTarget = "match"
regexes = ['''^tskey[-]auth-secret-token-value$''']
`;

export function buildGitleaksConfig(baseToml?: string): string {
  const base = baseToml && baseToml.length > 0 ? baseToml : DEFAULT_GITLEAKS_CONFIG;
  const sep = base.endsWith("\n") ? "\n" : "\n\n";
  return `${base}${sep}${TAILSCALE_GITLEAKS_RULE}`;
}

export const BINARY_STRINGS_GITLEAKS_CONFIG = `${buildGitleaksConfig()}
[[rules]]
id = "generic-api-key"
[[rules.allowlists]]
description = "Compiled UPPER_SNAKE_CASE identifier constants in binary strings"
regexTarget = "secret"
regexes = ['''^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$''']
`;

function isExecutableFile(filePath: string): boolean {
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function resolveGitleaksBin(overrideBin?: string | null): string | null {
  if (overrideBin !== undefined) {
    return overrideBin && isExecutableFile(overrideBin) ? overrideBin : null;
  }
  const candidates = [
    NodePath.join(canonicalHomeDir(), ".local", "bin", "gitleaks"),
    "/usr/local/bin/gitleaks",
    "/opt/homebrew/bin/gitleaks",
    "/usr/bin/gitleaks",
  ];
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

function summarizeReport(reportPath: string, fallbackLabel: string): string {
  try {
    const raw = JSON.parse(NodeFS.readFileSync(reportPath, "utf8")) as unknown;
    if (!Array.isArray(raw) || raw.length === 0) return fallbackLabel;
    const lines = raw.slice(0, 10).map((entry) => {
      const obj = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      const rule = typeof obj.RuleID === "string" && obj.RuleID ? obj.RuleID : "secret";
      const file = typeof obj.File === "string" && obj.File ? obj.File : fallbackLabel;
      const line = typeof obj.StartLine === "number" ? obj.StartLine : 0;
      return `  ${rule} (${file}:${line})`;
    });
    const extra = raw.length > 10 ? `\n  ...and ${raw.length - 10} more` : "";
    return `${raw.length} finding(s):\n${lines.join("\n")}${extra}`;
  } catch {
    return fallbackLabel;
  }
}

const HARDENED_SCANNER_PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin";

function runGitleaks(input: {
  readonly bin: string;
  readonly args: ReadonlyArray<string>;
  readonly reportPath: string;
  readonly context: string;
  readonly label: string;
  readonly cwd?: string;
  readonly stdin?: string;
  readonly env: NodeJS.ProcessEnv;
}): GuardVerdict {
  const binDir = NodePath.dirname(input.bin);
  const pathEnv =
    binDir && NodePath.isAbsolute(binDir)
      ? `${binDir}:${HARDENED_SCANNER_PATH}`
      : HARDENED_SCANNER_PATH;
  const res = NodeChildProcess.spawnSync(input.bin, input.args, {
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.stdin !== undefined ? { input: input.stdin } : {}),
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...input.env, PATH: pathEnv },
  });
  if (res.error || res.status === null) {
    return {
      verdict: "deny",
      reason: `host guard secret-scan: gitleaks failed while scanning ${input.context}; refusing unscanned output.`,
    };
  }
  if (res.status === 0) return ALLOW_VERDICT;
  if (res.status === GITLEAKS_LEAKS_EXIT) {
    const summary = summarizeReport(input.reportPath, input.label);
    return {
      verdict: "deny",
      reason: `host guard secret-scan: gitleaks found secrets in ${input.context}: ${summary}`,
    };
  }
  return {
    verdict: "deny",
    reason: `host guard secret-scan: gitleaks exited ${res.status} while scanning ${input.context}; refusing unscanned output.`,
  };
}

function missingGitleaksVerdict(context: string): GuardVerdict {
  return {
    verdict: "deny",
    reason: `host guard secret-scan: gitleaks is not installed on this host; refusing unscanned ${context}.`,
  };
}

function hasUnexpectedGitDirIgnore(gitDir: string): boolean {
  try {
    NodeFS.lstatSync(NodePath.join(gitDir, ".gitleaksignore"));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export function scanGitRangeWithGitleaks(input: {
  readonly cwd: string;
  readonly gitDir?: string | undefined;
  readonly rangeArgs: ReadonlyArray<string>;
  readonly configText: string;
  readonly ignoreText?: string | undefined;
  readonly label: string;
  readonly env: NodeJS.ProcessEnv;
  readonly gitleaksBin?: string | null | undefined;
}): GuardVerdict {
  const bin = resolveGitleaksBin(input.gitleaksBin);
  if (!bin) return missingGitleaksVerdict(input.label);
  let targetDir = input.gitDir?.trim() || "";
  if (!targetDir) {
    const resolved = NodeChildProcess.spawnSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: input.cwd,
      encoding: "utf8",
      timeout: 10_000,
      env: { ...input.env, PATH: HARDENED_SCANNER_PATH },
    });
    if (resolved.error || resolved.status !== 0 || !resolved.stdout.trim()) {
      return {
        verdict: "deny",
        reason: `host guard secret-scan: cannot resolve git directory for ${input.label}; refusing unscanned output.`,
      };
    }
    targetDir = resolved.stdout.trim();
  }
  if (hasUnexpectedGitDirIgnore(targetDir)) {
    return {
      verdict: "deny",
      reason: `host guard secret-scan: unexpected .gitleaksignore inside git directory for ${input.label}; remove it before pushing.`,
    };
  }
  return withTempDir("hg-gitleaks-git-", (dir) => {
    const confPath = NodePath.join(dir, "gitleaks.toml");
    const reportPath = NodePath.join(dir, "report.json");
    NodeFS.writeFileSync(confPath, input.configText, { mode: 0o600 });
    const args = [
      "git",
      `--log-opts=--text --no-textconv --no-ext-diff -m ${input.rangeArgs.join(" ")}`,
      "--redact",
      "--no-banner",
      "--ignore-gitleaks-allow",
      "--config",
      confPath,
      "--report-format",
      "json",
      "--report-path",
      reportPath,
      "--exit-code",
      String(GITLEAKS_LEAKS_EXIT),
    ];
    if (input.ignoreText && input.ignoreText.length > 0) {
      const ignorePath = NodePath.join(dir, ".gitleaksignore");
      NodeFS.writeFileSync(ignorePath, input.ignoreText, { mode: 0o600 });
      args.push("--gitleaks-ignore-path", ignorePath);
    }
    args.push(targetDir);
    return runGitleaks({
      bin,
      args,
      reportPath,
      context: input.label,
      label: input.label,
      cwd: dir,
      env: input.env,
    });
  });
}

export function scanTextWithGitleaks(input: {
  readonly text: string;
  readonly context: string;
  readonly env: NodeJS.ProcessEnv;
  readonly gitleaksBin?: string | null | undefined;
  readonly configText?: string | undefined;
}): GuardVerdict {
  if (!input.text.trim()) return ALLOW_VERDICT;
  const bin = resolveGitleaksBin(input.gitleaksBin);
  if (!bin) return missingGitleaksVerdict(input.context);
  return withTempDir("hg-gitleaks-stdin-", (dir) => {
    const confPath = NodePath.join(dir, "gitleaks.toml");
    const reportPath = NodePath.join(dir, "report.json");
    NodeFS.writeFileSync(confPath, input.configText ?? buildGitleaksConfig(), { mode: 0o600 });
    return runGitleaks({
      bin,
      args: [
        "stdin",
        "--redact",
        "--no-banner",
        "--ignore-gitleaks-allow",
        "--config",
        confPath,
        "--report-format",
        "json",
        "--report-path",
        reportPath,
        "--exit-code",
        String(GITLEAKS_LEAKS_EXIT),
      ],
      reportPath,
      context: input.context,
      label: input.context,
      cwd: dir,
      stdin: input.text,
      env: input.env,
    });
  });
}

export function scanFileWithGitleaks(input: {
  readonly filePath: string;
  readonly label: string;
  readonly context: string;
  readonly env: NodeJS.ProcessEnv;
  readonly gitleaksBin?: string | null | undefined;
  readonly configText?: string | undefined;
}): GuardVerdict {
  const bin = resolveGitleaksBin(input.gitleaksBin);
  if (!bin) return missingGitleaksVerdict(input.context);
  const absFile = NodePath.resolve(input.filePath);
  return withTempDir("hg-gitleaks-file-", (dir) => {
    const confPath = NodePath.join(dir, "gitleaks.toml");
    const reportPath = NodePath.join(dir, "report.json");
    NodeFS.writeFileSync(confPath, input.configText ?? buildGitleaksConfig(), { mode: 0o600 });
    return runGitleaks({
      bin,
      args: [
        "dir",
        "--max-archive-depth",
        "2",
        "--redact",
        "--no-banner",
        "--ignore-gitleaks-allow",
        "--config",
        confPath,
        "--report-format",
        "json",
        "--report-path",
        reportPath,
        "--exit-code",
        String(GITLEAKS_LEAKS_EXIT),
        absFile,
      ],
      reportPath,
      context: `${input.context} (${input.label})`,
      label: input.label,
      cwd: dir,
      env: input.env,
    });
  });
}

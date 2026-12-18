// oxlint-disable effecttsgo/node-builtin-import -- `house secret-scan BASE TIP`: gitleaks over a commit range with the base's rules, and the declared ship_secret_scan step.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { combinedOutput } from "./ciSteps.ts";
import { runLocalStep, type StepJobContext, type StepMode } from "./stepRunner.ts";
import type { ProcessResult, ProcessRunner } from "./types.ts";

/** gitleaks' exit for "found secrets", distinct from its own errors. */
export const GITLEAKS_LEAKS_EXIT = 99;

/**
 * The rules when the base commits no `.gitleaks.toml`: gitleaks' defaults plus narrow
 * false-positive guards for KTX keyValueSha256 checksums and bare 40-hex Git SHAs in files that
 * mention sourcegraph.
 */
export const DEFAULT_GITLEAKS_CONFIG = `[extend]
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

/** House rule layered onto every gitleaks scan; default gitleaks 8.30 has no Tailscale rule. */
export const TAILSCALE_GITLEAKS_RULE = `[[rules]]
id = "tailscale-key"
description = "Tailscale API, Auth, OAuth Client, Webhook, or SCIM Key"
regex = '''\\btskey-(?:(?:auth|api|client|webhook|scim)-[A-Za-z0-9_-]{8,}|[A-Za-z0-9]{20,})\\b'''
keywords = ["tskey-"]
[[rules.allowlists]]
description = "Known upstream synthetic test fixture"
regexTarget = "match"
regexes = ['''^tskey[-]auth-secret-token-value$''']
`;

/** Appends the house Tailscale rule without adding an `[extend]` nesting level. */
export function buildHouseGitleaksConfig(baseToml?: string): string {
  const base = baseToml && baseToml.length > 0 ? baseToml : DEFAULT_GITLEAKS_CONFIG;
  const sep = base.endsWith("\n") ? "\n" : "\n\n";
  return `${base}${sep}${TAILSCALE_GITLEAKS_RULE}`;
}

/** Reads `BASE:.gitleaks.toml` (falling back to the default house config) and appends house rules. */
export async function resolveHouseGitleaksConfig(
  run: ProcessRunner,
  cwd: string,
  base: string,
): Promise<string> {
  const baseConf = await run({ command: "git", args: ["show", `${base}:.gitleaks.toml`], cwd });
  return buildHouseGitleaksConfig(
    baseConf.exitCode === 0 && baseConf.stdout.length > 0 ? baseConf.stdout : undefined,
  );
}

/** Reads `REF:.gitleaksignore` when present and non-empty. */
export async function resolveHouseGitleaksIgnore(
  run: ProcessRunner,
  cwd: string,
  ref: string,
): Promise<string | undefined> {
  const res = await run({ command: "git", args: ["show", `${ref}:.gitleaksignore`], cwd });
  return res.exitCode === 0 && res.stdout.length > 0 ? res.stdout : undefined;
}

function safeTmpDir(): string {
  const cand = NodeOS.tmpdir();
  try {
    if (NodeFS.statSync(cand).isDirectory()) return cand;
  } catch {
    // Fall back to /tmp when TMPDIR points at a vanished directory.
  }
  return "/tmp";
}

/** Writes `conf` (and optional `ignoreText`) to a private temp dir for the duration of `fn`. */
export async function withGitleaksConfig<T>(
  conf: string,
  fn: (confPath: string, tempDir: string) => Promise<T>,
  ignoreText?: string,
): Promise<T> {
  const dir = NodeFS.mkdtempSync(NodePath.join(safeTmpDir(), "house-gitleaks-"));
  const confPath = NodePath.join(dir, "gitleaks.toml");
  NodeFS.writeFileSync(confPath, conf, { mode: 0o600 });
  if (ignoreText && ignoreText.length > 0) {
    NodeFS.writeFileSync(NodePath.join(dir, ".gitleaksignore"), ignoreText, { mode: 0o600 });
  }
  try {
    return await fn(confPath, dir);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Runs `gitleaks git` over `base..tip` against the resolved `--absolute-git-dir` from a clean
 * temp directory so untracked worktree `.gitleaksignore` files cannot suppress findings, while
 * scanning binary-attributed files (`--text`) and merge conflict resolutions (`-m`) and
 * ignoring inline allow markers (`--ignore-gitleaks-allow`).
 */
function hasUnexpectedGitDirIgnore(gitDir: string): boolean {
  try {
    NodeFS.lstatSync(NodePath.join(gitDir, ".gitleaksignore"));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export async function runGitleaksGitRange(input: {
  readonly run: ProcessRunner;
  readonly cwd: string;
  readonly base: string;
  readonly tip: string;
  readonly configRef: string;
}): Promise<ProcessResult> {
  const gitDirRes = await input.run({
    command: "git",
    args: ["rev-parse", "--absolute-git-dir"],
    cwd: input.cwd,
  });
  const absGitDir = gitDirRes.exitCode === 0 ? gitDirRes.stdout.trim() : "";
  if (!absGitDir) {
    return {
      exitCode: gitDirRes.exitCode || 1,
      stdout: "",
      stderr: `cannot resolve git directory for ${input.cwd}`,
    };
  }
  if (hasUnexpectedGitDirIgnore(absGitDir)) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "unexpected .gitleaksignore inside git directory; refusing unscanned commits",
    };
  }
  const conf = await resolveHouseGitleaksConfig(input.run, input.cwd, input.configRef);
  const ignoreText = await resolveHouseGitleaksIgnore(input.run, input.cwd, input.configRef);
  return withGitleaksConfig(
    conf,
    (confPath, tempDir) => {
      const args = [
        "git",
        `--log-opts=--text --no-textconv --no-ext-diff -m ${input.base}..${input.tip}`,
        "--redact",
        "--no-banner",
        "--ignore-gitleaks-allow",
        "--config",
        confPath,
        "--exit-code",
        String(GITLEAKS_LEAKS_EXIT),
      ];
      if (ignoreText && ignoreText.length > 0) {
        args.push("--gitleaks-ignore-path", NodePath.join(tempDir, ".gitleaksignore"));
      }
      args.push(absGitDir);
      return input.run({ command: "gitleaks", args, cwd: tempDir });
    },
    ignoreText,
  );
}

export interface HouseVerdict {
  readonly ok: boolean;
  readonly output: string;
  readonly allowlistBlocked?: boolean | undefined;
}

/**
 * `house secret-scan BASE TIP`, in the checkout: gitleaks over BASE..TIP with the `.gitleaks.toml`
 * committed on BASE (the defaults when BASE has none), secrets redacted. A range that changes the
 * scanner's allowlist is refused unless the owner's override set `allowlistOk`.
 */
export async function houseSecretScan(
  run: ProcessRunner,
  cwd: string,
  base: string,
  tip: string,
  allowlistOk: boolean,
): Promise<HouseVerdict> {
  const fail = (output: string): HouseVerdict => ({ ok: false, output });
  const missing = fail("house secret-scan: gitleaks is not installed on this host");
  try {
    if ((await run({ command: "gitleaks", args: ["version"], cwd })).exitCode !== 0) return missing;
  } catch {
    return missing;
  }
  const changedRes = await run({
    command: "git",
    args: ["diff", "--name-only", base, tip, "--", ".gitleaks.toml", ".gitleaksignore"],
    cwd,
  });
  if (changedRes.exitCode !== 0) {
    return fail(
      `house secret-scan: cannot tell whether this job changes the scanner's allowlist (git diff ${base.slice(0, 12)} ${tip.slice(0, 12)} exited ${changedRes.exitCode})`,
    );
  }
  const changed = changedRes.stdout.split("\n").filter((l) => l.length > 0);
  if (changed.length > 0 && !allowlistOk) {
    return {
      ok: false,
      allowlistBlocked: true,
      output: `house secret-scan: this job changes the scanner's allowlist (${changed.join(" ")}); that is the owner's to approve: submit it with HOST_GUARD_OVERRIDE="<why, in words>" (opens the T3 approval prompt in T3 Code, or run from a terminal)`,
    };
  }
  let res: ProcessResult;
  try {
    res = await runGitleaksGitRange({
      run,
      cwd,
      base,
      tip,
      configRef: allowlistOk ? tip : base,
    });
  } catch {
    return missing;
  }
  const scanned = combinedOutput(res).trim();
  const prefix = scanned ? `${scanned}\n` : "";
  if (res.exitCode === 0)
    return { ok: true, output: `${prefix}house secret-scan: no secret in ${base}..${tip}` };
  if (res.exitCode === GITLEAKS_LEAKS_EXIT) {
    return fail(
      `${prefix}house secret-scan: gitleaks found secrets in ${base}..${tip}; remove them from the history before shipping`,
    );
  }
  return fail(
    `${prefix}house secret-scan: gitleaks could not scan (exit ${res.exitCode}); nothing ships unscanned`,
  );
}

/**
 * The repo's own `ship_secret_scan`, which only adds to the host's scan: the base tree's script,
 * given BASE TIP, in the checkout. `stage` in a job's ship, `plain` in a preflight.
 */
export async function runDeclaredSecretScan(input: {
  readonly run: ProcessRunner;
  readonly mode: Extract<StepMode, "stage" | "plain">;
  readonly ctx: StepJobContext;
  readonly cmdline: string;
  readonly base: string;
  readonly tip: string;
}): Promise<HouseVerdict> {
  const res = await runLocalStep({
    mode: input.mode,
    ctx: input.ctx,
    cmdline: input.cmdline,
    extraArgs: [input.base, input.tip],
    run: input.run,
  });
  return { ok: res.exitCode === 0, output: combinedOutput(res).trim() };
}

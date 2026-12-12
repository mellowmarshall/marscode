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

/** Writes `conf` to a private temp file for the duration of `fn`, always cleaning it up. */
export async function withGitleaksConfig<T>(
  conf: string,
  fn: (confPath: string) => Promise<T>,
): Promise<T> {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "house-gitleaks-"));
  const confPath = NodePath.join(dir, "gitleaks.toml");
  NodeFS.writeFileSync(confPath, conf, { mode: 0o600 });
  try {
    return await fn(confPath);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

export interface HouseVerdict {
  readonly ok: boolean;
  readonly output: string;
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
    return fail(
      `house secret-scan: this job changes the scanner's allowlist (${changed.join(" ")}); that is the owner's to approve: submit it with HOST_GUARD_OVERRIDE="<why, in words>" (opens the T3 approval prompt in T3 Code, or run from a terminal)`,
    );
  }
  const conf = await resolveHouseGitleaksConfig(run, cwd, allowlistOk ? tip : base);
  let res: ProcessResult;
  try {
    res = await withGitleaksConfig(conf, (confPath) =>
      run({
        command: "gitleaks",
        args: [
          "git",
          `--log-opts=${base}..${tip}`,
          "--redact",
          "--no-banner",
          "--config",
          confPath,
          "--exit-code",
          String(GITLEAKS_LEAKS_EXIT),
          ".",
        ],
        cwd,
      }),
    );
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

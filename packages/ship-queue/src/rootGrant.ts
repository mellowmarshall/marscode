// oxlint-disable effecttsgo/node-builtin-import -- Root command validation, grant formatting, and needs-root planning for CI hosts.
import * as NodeCrypto from "node:crypto";

const WORD_RE = /^[A-Za-z0-9._/:=+~-]+$/;
const HOME_RE = /^\/[A-Za-z0-9._/-]+$/;
const DISTRO_RE = /^[A-Za-z0-9._-]+$/;
const SSH_RE = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;
const TILDE_RE = /(^|[=:])~\//g;

export const WSL_EXE = "/mnt/c/Windows/System32/wsl.exe";
export const SELF_SUDO_TOKEN = "+sudo";

export interface ToolRootSpec {
  readonly install?: string | null | undefined;
  readonly root?: Readonly<Record<string, string>> | undefined;
}

export interface ProvidePlanItem {
  readonly kind: "user" | "root" | "both" | "none";
  readonly tool: string;
  readonly reason?: string | undefined;
}

export interface RootGrantHostRow {
  readonly host: string;
  readonly ssh: string;
  readonly home: string;
  readonly os: string;
  readonly tools: ReadonlyArray<string>;
  readonly wsl?: string | undefined;
}

export interface RootGrantHostEntry {
  readonly host: string;
  readonly ssh: string;
  readonly tools: ReadonlyArray<string>;
  readonly wsl?: string | undefined;
  readonly grant: ReadonlyArray<string>;
  readonly local: ReadonlyArray<string>;
}

export interface RootGrantRequest {
  readonly request: string;
  readonly hosts: ReadonlyArray<RootGrantHostEntry>;
}

/** Validates a manifest `root` command; returns an error message or `null` if valid. */
export function validateRootCommand(cmd: unknown): string | null {
  if (typeof cmd !== "string" || cmd.length === 0 || cmd !== cmd.trim() || cmd.includes("  ")) {
    return "is not one line of words separated by single spaces";
  }
  const words = cmd.split(" ");
  for (const w of words) {
    if (!WORD_RE.test(w)) {
      return `word ${JSON.stringify(w)} holds a character outside [A-Za-z0-9._/:=+~-] (a quote, variable, glob or separator)`;
    }
    if (w.startsWith("=") || w === "-" || w === "--") {
      return `word ${JSON.stringify(w)} is read by a shell (zsh's =cmd) or dropped by PowerShell`;
    }
    if (w.replace(TILDE_RE, "$1").includes("~")) {
      return `word ${JSON.stringify(w)} has a ~ that is not ~/ at its start or after = or :`;
    }
  }
  const program = words[0] ?? "";
  if (!program.startsWith("/") && !program.startsWith("~/")) {
    return `its program ${JSON.stringify(program)} is not an absolute path (/... or ~/...)`;
  }
  return null;
}

/** Validates a manifest tool's `root` OS -> command mapping; returns error strings. */
export function validateToolRootCommands(
  toolName: string,
  rootObj: unknown,
  allowedOses: ReadonlyArray<string> | null,
  knownOses: ReadonlySet<string>,
): ReadonlyArray<string> {
  if (
    !rootObj ||
    typeof rootObj !== "object" ||
    Array.isArray(rootObj) ||
    Object.keys(rootObj).length === 0
  ) {
    return [`tool ${toolName}: root is an object of system -> command (darwin, linux)`];
  }
  const errors: string[] = [];
  for (const [osKey, cmd] of Object.entries(rootObj as Record<string, unknown>)) {
    if (!knownOses.has(osKey) || (allowedOses && !allowedOses.includes(osKey))) {
      errors.push(
        `tool ${toolName}: root names ${JSON.stringify(osKey)}, not a system the tool applies to`,
      );
      continue;
    }
    const why = validateRootCommand(cmd);
    if (why) errors.push(`tool ${toolName}: root command for ${osKey} ${why}`);
  }
  return errors;
}

/** Replaces leading/prefixed `~/` tokens in a validated root command with `home/`. */
export function expandRootCommand(cmd: string, home: string): string {
  if (!HOME_RE.test(home)) {
    throw new Error(
      `the host's home ${JSON.stringify(home)} is not an absolute path of [A-Za-z0-9._/-]`,
    );
  }
  return cmd
    .split(" ")
    .map((w) => w.replace(TILDE_RE, `$1${home}/`))
    .join(" ");
}

/** Merges commands that differ only in their final argument (e.g. `apt-get install -y a` + `... b`). */
export function mergeRootCommands(cmds: ReadonlyArray<string>): ReadonlyArray<string> {
  const merged: string[][] = [];
  for (const c of cmds) {
    const why = validateRootCommand(c);
    if (why || c.includes("~")) {
      throw new Error(
        `root command ${JSON.stringify(c)} ${why ?? "still has a ~/ the queue did not expand"}`,
      );
    }
    const lastSpace = c.lastIndexOf(" ");
    const head = lastSpace >= 0 ? c.slice(0, lastSpace) : "";
    const last = lastSpace >= 0 ? c.slice(lastSpace + 1) : c;
    let found = false;
    if (head) {
      for (const m of merged) {
        if (m[0] === head) {
          if (!m.slice(1).includes(last)) m.push(last);
          found = true;
          break;
        }
      }
    }
    if (!found) {
      merged.push(head ? [head, last] : [c]);
    }
  }
  return merged.map((m) => m.filter(Boolean).join(" "));
}

const APT_UPDATE_CMD = "/usr/bin/apt-get update";
const APT_INSTALL_PREFIX = "/usr/bin/apt-get install ";

/** Wraps a WSL root command so non-interactive SSH shells resolve a working `WSL_INTEROP` socket. */
export function wrapWslInteropScript(
  distro: string,
  commandExpr: string,
  options: {
    readonly wslExe?: string | undefined;
    readonly interopGlob?: string | undefined;
  } = {},
): string {
  if (!DISTRO_RE.test(distro)) {
    throw new Error(`the WSL distro ${JSON.stringify(distro)} is not a name of [A-Za-z0-9._-]`);
  }
  const wslExe = options.wslExe ?? WSL_EXE;
  const interopGlob = options.interopGlob ?? "/run/WSL/*_interop";
  return [
    `_sq_wsl_ok() { ${wslExe} -d ${distro} -u root -e /usr/bin/true >/dev/null 2>&1; }`,
    'if [ -z "${WSL_INTEROP:-}" ] || ! _sq_wsl_ok; then',
    `  for _sq_sock in $(ls -dt ${interopGlob} 2>/dev/null); do`,
    '    [ -S "$_sq_sock" ] || continue',
    '    if WSL_INTEROP="$_sq_sock" _sq_wsl_ok; then',
    '      export WSL_INTEROP="$_sq_sock"',
    "      break",
    "    fi",
    "  done",
    "fi",
    commandExpr,
  ].join("\n");
}

/** Formats root commands for direct execution on a WSL host or passwordless-sudo Linux guest. */
export function buildWslRootLines(
  distro: string,
  cmds: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (distro === SELF_SUDO_TOKEN) {
    return mergeRootCommands(cmds).map((line) => `/usr/bin/sudo -n ${line}`);
  }
  if (!DISTRO_RE.test(distro)) {
    throw new Error(`the WSL distro ${JSON.stringify(distro)} is not a name of [A-Za-z0-9._-]`);
  }
  return mergeRootCommands(cmds).map((line) => `${WSL_EXE} -d ${distro} -u root -e ${line}`);
}

/**
 * Formats root provisioning scripts for WSL hosts and passwordless-sudo guests: chains
 * `apt-get update` ahead of all `apt-get install` groups inside one ordered shell command so no
 * install runs after a failed update, and discovers a live `WSL_INTEROP` socket over SSH.
 */
export function buildWslProvisionLines(
  distro: string,
  cmds: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const merged = mergeRootCommands(cmds);
  if (distro !== SELF_SUDO_TOKEN && !DISTRO_RE.test(distro)) {
    throw new Error(`the WSL distro ${JSON.stringify(distro)} is not a name of [A-Za-z0-9._-]`);
  }
  const prefixLine = (line: string) =>
    distro === SELF_SUDO_TOKEN
      ? `/usr/bin/sudo -n ${line}`
      : `${WSL_EXE} -d ${distro} -u root -e ${line}`;

  const installs = merged.filter((line) => line.startsWith(APT_INSTALL_PREFIX));
  const aptSteps =
    installs.length > 0
      ? [APT_UPDATE_CMD, ...installs]
      : merged.includes(APT_UPDATE_CMD)
        ? [APT_UPDATE_CMD]
        : [];
  const otherSteps = merged.filter(
    (line) => line !== APT_UPDATE_CMD && !line.startsWith(APT_INSTALL_PREFIX),
  );
  const exprs = [
    ...(aptSteps.length > 0 ? [aptSteps.map(prefixLine).join(" && ")] : []),
    ...otherSteps.map(prefixLine),
  ];

  return exprs.map((expr) =>
    distro === SELF_SUDO_TOKEN ? expr : wrapWslInteropScript(distro, expr),
  );
}

/** Formats owner-run grant commands (with `ssh -t` when `ssh` is non-empty). */
export function buildGrantLines(
  ssh: string,
  cmds: ReadonlyArray<string>,
  wsl = "",
): ReadonlyArray<string> {
  if (ssh && !SSH_RE.test(ssh)) {
    throw new Error(`ssh destination ${JSON.stringify(ssh)} is not a host name`);
  }
  if (wsl) {
    return buildWslRootLines(wsl, cmds).map((line) => (ssh ? `ssh ${ssh} ${line}` : line));
  }
  const prefix = ssh ? `ssh -t ${ssh} ` : "";
  return mergeRootCommands(cmds).map((line) => `${prefix}sudo ${line}`);
}

export function rootCommandOf(tool: ToolRootSpec | undefined, osName: string): string | null {
  const cmd = tool?.root?.[osName];
  return typeof cmd === "string" && cmd.length > 0 ? cmd : null;
}

/** Plans how each lacking tool can be provided on a host of `osName`. */
export function planToolProvides(
  tools: Readonly<Record<string, ToolRootSpec>>,
  osName: string,
  lacks: ReadonlyArray<string>,
): ReadonlyArray<ProvidePlanItem> {
  const out: ProvidePlanItem[] = [];
  for (const line of lacks) {
    const atIdx = line.indexOf("@");
    const name = (atIdx >= 0 ? line.slice(0, atIdx) : line).trim();
    const spec = tools[name];
    if (!spec) {
      out.push({ kind: "none", tool: name, reason: "it is not a tool of the manifest" });
      continue;
    }
    const notOn = /\(not on ([^)]+)\)$/.exec(line);
    if (notOn) {
      out.push({
        kind: "none",
        tool: name,
        reason: `it is not for ${notOn[1] ?? (osName || "this system")}`,
      });
      continue;
    }
    const hasUser = Boolean(spec.install);
    const hasRoot = Boolean(rootCommandOf(spec, osName));
    if (hasUser && hasRoot) out.push({ kind: "both", tool: name });
    else if (hasUser) out.push({ kind: "user", tool: name });
    else if (hasRoot) out.push({ kind: "root", tool: name });
    else {
      out.push({
        kind: "none",
        tool: name,
        reason: `no user-level install and no root command for ${osName || "this system"}`,
      });
    }
  }
  return out;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).toSorted(([a], [b]) =>
      a.localeCompare(b),
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Builds a deterministic needs-root grant request across one or more hosts. */
export function buildRootGrantRequest(
  tools: Readonly<Record<string, ToolRootSpec>>,
  rows: ReadonlyArray<RootGrantHostRow>,
): RootGrantRequest {
  const hosts: RootGrantHostEntry[] = [];
  for (const row of rows) {
    const cmds: string[] = [];
    for (const toolName of row.tools) {
      const rootCmd = rootCommandOf(tools[toolName], row.os);
      if (!rootCmd) {
        throw new Error(`${toolName} declares no root command for ${row.os || "this system"}`);
      }
      cmds.push(expandRootCommand(rootCmd, row.home));
    }
    hosts.push({
      host: row.host,
      ssh: row.ssh,
      tools: [...row.tools],
      ...(row.wsl ? { wsl: row.wsl } : {}),
      grant: buildGrantLines(row.ssh || row.host, cmds, row.wsl ?? ""),
      local: buildGrantLines("", cmds, row.wsl ?? ""),
    });
  }
  const request = NodeCrypto.createHash("sha256")
    .update(stableJson(hosts))
    .digest("hex")
    .slice(0, 12);
  return { request, hosts };
}

export function formatNeedsRootMarks(jobId: string, req: RootGrantRequest): ReadonlyArray<string> {
  const out: string[] = [];
  for (const h of req.hosts) {
    const lines = h.ssh ? h.grant : h.local;
    for (const line of lines) {
      out.push(
        `NEEDS_ROOT job=${jobId} host=${h.host} tools=${h.tools.join(",")} request=${req.request}: ${line}`,
      );
    }
  }
  return out;
}

/** Plans single-host root grant metadata (`grants`, `noGrant`, `grantError`) for `evaluateHostCheckEntry`. */
export function planHostCheckRootGrants(input: {
  readonly toolchain: Readonly<
    Record<string, ToolRootSpec & { readonly install?: string | null | undefined }>
  >;
  readonly host: {
    readonly name: string;
    readonly ssh: string | null;
    readonly wsl?: string | undefined;
  };
  readonly platform: string;
  readonly home: string;
  readonly needsRootLacks: ReadonlyArray<string>;
}): {
  readonly grants: {
    readonly host: string;
    readonly grant: ReadonlyArray<string>;
    readonly local: ReadonlyArray<string>;
  } | null;
  readonly noGrant: ReadonlyArray<{ readonly tool: string; readonly why: string }>;
  readonly grantError: string;
} {
  let grants: {
    readonly host: string;
    readonly grant: ReadonlyArray<string>;
    readonly local: ReadonlyArray<string>;
  } | null = null;
  const noGrant: Array<{ readonly tool: string; readonly why: string }> = [];
  let grantError = "";
  if (input.needsRootLacks.length === 0) return { grants, noGrant, grantError };
  const planned = planToolProvides(input.toolchain, input.platform, input.needsRootLacks);
  const rootTools: string[] = [];
  for (const item of planned) {
    if (item.kind === "root" || item.kind === "both") rootTools.push(item.tool);
    else if (item.kind === "none")
      noGrant.push({ tool: item.tool, why: item.reason ?? "no grant" });
  }
  if (rootTools.length > 0) {
    try {
      const req = buildRootGrantRequest(input.toolchain, [
        {
          host: input.host.name,
          ssh: input.host.ssh ?? "",
          home: input.home,
          os: input.platform,
          tools: rootTools,
          ...(input.host.wsl ? { wsl: input.host.wsl } : {}),
        },
      ]);
      const first = req.hosts[0];
      if (first) grants = { host: first.host, grant: first.grant, local: first.local };
    } catch (err) {
      grantError = err instanceof Error ? err.message : String(err);
    }
  }
  return { grants, noGrant, grantError };
}

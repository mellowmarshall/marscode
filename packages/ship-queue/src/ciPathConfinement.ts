// @effect-diagnostics nodeBuiltinImport:off - Strict POSIX-only PATH confinement for CI steps, preserving host-guards shims and failing closed on undeclared catalog tools.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { shellSingleQuote } from "@t3tools/ssh/command";

import type { CiToolEntry } from "./ciHosts.ts";
import { trackedToolCatalog } from "./ciHostsCatalog.ts";

const BIN_NAME_RE = /^[A-Za-z0-9._+-]+$/;

/**
 * Standard POSIX and basic shell utilities allowed in every CI step's confined PATH.
 * Language runtimes, package managers, compilers, linters, container engines, cloud CLIs,
 * and media/PDF/OCR binaries stay out and must be declared via `ship_ci_tool`.
 */
export const POSIX_CI_BINS: ReadonlyArray<string> = [
  "[",
  "arch",
  "awk",
  "base32",
  "base64",
  "basename",
  "bash",
  "bc",
  "bunzip2",
  "bzcat",
  "bzip2",
  "caffeinate",
  "cat",
  "chgrp",
  "chmod",
  "chown",
  "cksum",
  "cmp",
  "column",
  "comm",
  "cp",
  "csplit",
  "cut",
  "dash",
  "date",
  "dd",
  "df",
  "diff",
  "diff3",
  "dirname",
  "du",
  "echo",
  "egrep",
  "env",
  "expand",
  "expr",
  "false",
  "fgrep",
  "file",
  "find",
  "flock",
  "fmt",
  "fold",
  "free",
  "fuser",
  "gawk",
  "getconf",
  "getopt",
  "grep",
  "groups",
  "gunzip",
  "gzip",
  "head",
  "hexdump",
  "hostname",
  "iconv",
  "id",
  "install",
  "ionice",
  "join",
  "kill",
  "killall",
  "ln",
  "locale",
  "ls",
  "lsof",
  "mawk",
  "md5sum",
  "mkdir",
  "mkfifo",
  "mknod",
  "mktemp",
  "mv",
  "nice",
  "nl",
  "nohup",
  "nproc",
  "numfmt",
  "od",
  "paste",
  "patch",
  "pathchk",
  "pgrep",
  "pkill",
  "pr",
  "printenv",
  "printf",
  "ps",
  "pwd",
  "readlink",
  "realpath",
  "rev",
  "rm",
  "rmdir",
  "sed",
  "seq",
  "setsid",
  "sh",
  "sha1sum",
  "sha256sum",
  "sha512sum",
  "shasum",
  "shuf",
  "sleep",
  "sort",
  "split",
  "ss",
  "stat",
  "stdbuf",
  "strings",
  "stty",
  "sync",
  "sysctl",
  "tac",
  "tail",
  "tar",
  "taskset",
  "tee",
  "test",
  "time",
  "timeout",
  "touch",
  "tput",
  "tr",
  "true",
  "truncate",
  "tsort",
  "tty",
  "uname",
  "unexpand",
  "uniq",
  "unzip",
  "uptime",
  "wc",
  "which",
  "whoami",
  "xargs",
  "xxd",
  "yes",
  "zcat",
  "zip",
];

/** Validates an optional `bins` array on a `ci-hosts.json` toolchain entry. */
export function validateToolBins(toolName: string, rawBins: unknown): string | null {
  if (!Array.isArray(rawBins)) {
    return `tool ${toolName}: bins is not a list of executable names`;
  }
  const seen = new Set<string>();
  for (const item of rawBins) {
    if (
      typeof item !== "string" ||
      !BIN_NAME_RE.test(item) ||
      item === "." ||
      item === ".." ||
      seen.has(item)
    ) {
      return `tool ${toolName}: bins must list unique safe executable basenames`;
    }
    seen.add(item);
  }
  return null;
}

/** Executable names exposed by a catalog tool (explicit `bins` list, or `[toolName]` by default). */
export function toolBinaryNames(toolName: string, entry: CiToolEntry): ReadonlyArray<string> {
  return entry.bins !== undefined ? entry.bins : [toolName];
}

export interface ConfinedCiToolPlan {
  readonly allowedTools: ReadonlyArray<string>;
  readonly allowedBins: ReadonlyArray<string>;
  /** Cataloged binary -> owning catalog tool name for every undeclared tool binary. */
  readonly blockedBins: Readonly<Record<string, string>>;
}

function toolNameOfSpec(spec: string): string {
  const at = spec.indexOf("@");
  return (at >= 0 ? spec.slice(0, at) : spec).trim();
}

/** Returns the tracked `infra/ci-host/ci-hosts.json` toolchain entries for PATH confinement. */
export function trackedCatalogToolchain(): Readonly<Record<string, CiToolEntry>> {
  const catalog = trackedToolCatalog();
  if (!catalog || typeof catalog !== "object" || Array.isArray(catalog)) return {};
  const tc = (catalog as { readonly toolchain?: unknown }).toolchain;
  if (!tc || typeof tc !== "object" || Array.isArray(tc)) return {};
  return tc as Readonly<Record<string, CiToolEntry>>;
}

/**
 * Computes the allowed and explicitly-blocked binaries for a CI run given the catalog toolchain
 * and the repository's declared `ship_ci_tool` (+ service / dynamic `ship_ci_needs`) specs.
 */
export function resolveConfinedCiToolPlan(input: {
  readonly toolchain: Readonly<Record<string, CiToolEntry>>;
  readonly declaredTools: ReadonlyArray<string>;
}): ConfinedCiToolPlan {
  const allowedTools = new Set<string>();
  for (const [name, entry] of Object.entries(input.toolchain)) {
    if (entry.base) allowedTools.add(name);
  }
  for (const spec of input.declaredTools) {
    const name = toolNameOfSpec(spec);
    if (name && name in input.toolchain) allowedTools.add(name);
  }
  // Expand transitive `needs` dependencies of every allowed tool.
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const name of allowedTools) {
      for (const dep of input.toolchain[name]?.needs ?? []) {
        if (dep in input.toolchain && !allowedTools.has(dep)) {
          allowedTools.add(dep);
          expanded = true;
        }
      }
    }
  }
  // Rust toolchains wire `RUSTC_WRAPPER=sccache` automatically in toolchainEnv.ts when installed.
  if ((allowedTools.has("cargo") || allowedTools.has("rust")) && "sccache" in input.toolchain) {
    allowedTools.add("sccache");
  }

  const allowedBins = new Set<string>(POSIX_CI_BINS);
  for (const name of allowedTools) {
    const entry = input.toolchain[name];
    if (!entry) continue;
    for (const bin of toolBinaryNames(name, entry)) {
      if (BIN_NAME_RE.test(bin)) allowedBins.add(bin);
    }
  }

  const blockedBins: Record<string, string> = {};
  for (const name of Object.keys(input.toolchain).toSorted()) {
    if (allowedTools.has(name)) continue;
    const entry = input.toolchain[name];
    if (!entry) continue;
    for (const bin of toolBinaryNames(name, entry)) {
      if (!BIN_NAME_RE.test(bin) || allowedBins.has(bin) || bin in blockedBins) continue;
      blockedBins[bin] = name;
    }
  }

  return {
    allowedTools: [...allowedTools].toSorted(),
    allowedBins: [...allowedBins].toSorted(),
    blockedBins,
  };
}

function findExecutableOnPath(
  searchPath: string,
  binName: string,
  sep: string = NodePath.delimiter,
): string | null {
  for (const rawDir of searchPath.split(sep)) {
    const dir = rawDir.trim();
    if (!dir || !NodePath.isAbsolute(dir)) continue;
    const candidate = NodePath.join(dir, binName);
    try {
      const st = NodeFS.statSync(candidate);
      if (!st.isFile()) continue;
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // continue searching
    }
  }
  return null;
}

function undeclaredToolStubContent(binName: string, toolName: string): string {
  return [
    "#!/bin/sh",
    `printf 'ship-queue: undeclared CI tool %s (catalog tool %s); add ship_ci_tool=%s to .tree-guard.conf\\n' '${binName}' '${toolName}' '${toolName}' >&2`,
    "exit 127",
    "",
  ].join("\n");
}

/** Materializes a confined bin dir preserving host-guards shims and stubbing undeclared catalog tools. */
export function materializeConfinedBinDir(input: {
  readonly binDir: string;
  readonly searchPath: string;
  readonly plan: ConfinedCiToolPlan;
  readonly pathSeparator?: string | undefined;
}): string {
  NodeFS.rmSync(input.binDir, { recursive: true, force: true });
  NodeFS.mkdirSync(input.binDir, { recursive: true, mode: 0o700 });

  for (const bin of input.plan.allowedBins) {
    const target = findExecutableOnPath(input.searchPath, bin, input.pathSeparator);
    if (!target) continue;
    NodeFS.symlinkSync(target, NodePath.join(input.binDir, bin));
  }

  for (const [bin, toolName] of Object.entries(input.plan.blockedBins)) {
    const stubPath = NodePath.join(input.binDir, bin);
    NodeFS.writeFileSync(stubPath, undeclaredToolStubContent(bin, toolName), { mode: 0o755 });
  }

  return input.binDir;
}

/**
 * Emits a POSIX bash snippet that confines `PATH` on a remote CI host identically to
 * `materializeConfinedBinDir`, resolving allowed binaries from the host's current `PATH`
 * (already prepared by `buildToolchainShellSetup`) and writing stubs for undeclared catalog tools.
 */
export function buildRemotePathConfinementScript(input: {
  readonly plan: ConfinedCiToolPlan;
  readonly binDirShellExpr: string;
}): string {
  const allowedWords = input.plan.allowedBins.map(shellSingleQuote).join(" ");
  const blockedPairs = Object.entries(input.plan.blockedBins)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([bin, tool]) => `${shellSingleQuote(`${bin}:${tool}`)}`)
    .join(" ");

  return [
    `sq_bin=${input.binDirShellExpr}`,
    `rm -rf "$sq_bin" && mkdir -p "$sq_bin" || exit 99`,
    `IFS=: read -r -a sq_dirs <<< "$PATH"`,
    `sq_resolve_bin() { local sq_d; sq_t=""; for sq_d in "\${sq_dirs[@]}"; do case "$sq_d" in /*) [ -f "$sq_d/$1" ] && [ -x "$sq_d/$1" ] && { sq_t="$sq_d/$1"; return 0; } ;; esac; done; return 1; }`,
    ...(allowedWords
      ? [
          `for sq_b in ${allowedWords}; do sq_resolve_bin "$sq_b" && ln -s "$sq_t" "$sq_bin/$sq_b"; done`,
        ]
      : []),
    ...(blockedPairs
      ? [
          `sq_stubs=()`,
          `for sq_p in ${blockedPairs}; do sq_b=\${sq_p%%:*}; sq_n=\${sq_p#*:}; printf '#!/bin/sh\\nprintf "ship-queue: undeclared CI tool %s (catalog tool %s); add ship_ci_tool=%s to .tree-guard.conf\\\\n" >&2\\nexit 127\\n' "$sq_b" "$sq_n" "$sq_n" > "$sq_bin/$sq_b" && sq_stubs+=("$sq_bin/$sq_b"); done`,
          `[ "\${#sq_stubs[@]}" -eq 0 ] || chmod 0755 "\${sq_stubs[@]}"`,
        ]
      : []),
    `export PATH="$sq_bin"`,
    `unset -f sq_resolve_bin; unset sq_bin sq_dirs sq_b sq_t sq_p sq_n sq_stubs`,
  ].join("\n");
}

/** Applies local CI PATH confinement onto `env` (mutating `PATH` and stripping undeclared `sccache`). */
export function applyLocalConfinedCiPath(input: {
  readonly env: Record<string, string>;
  readonly declaredTools: ReadonlyArray<string>;
  readonly binDir: string;
  readonly toolchain?: Readonly<Record<string, CiToolEntry>> | undefined;
}): void {
  const plan = resolveConfinedCiToolPlan({
    toolchain: input.toolchain ?? trackedCatalogToolchain(),
    declaredTools: input.declaredTools,
  });
  input.env.PATH = materializeConfinedBinDir({
    binDir: input.binDir,
    searchPath: input.env.PATH ?? "",
    plan,
  });
  if (input.env.RUSTC_WRAPPER === "sccache" && !plan.allowedTools.includes("sccache")) {
    delete input.env.RUSTC_WRAPPER;
    delete input.env.CARGO_INCREMENTAL;
  }
}

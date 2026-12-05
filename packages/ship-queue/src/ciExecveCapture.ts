// @effect-diagnostics nodeBuiltinImport:off - Async passive strace --seccomp-bpf execve capture and trace resolution for local CI steps.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { queryDpkgObservedAptPackagesAsync } from "./ciDpkgGraph.ts";
import { STRACE_SUPERVISOR_PY } from "./ciExecveRemote.ts";
import type { CiToolEntry } from "./ciHosts.ts";
import {
  buildCatalogObservedLookup,
  classifyObservedPayload,
  mergeObservedRepoDeps,
  normalizeObservedBinName,
  type ObservedRepoDeps,
  type RawObservedTracePayload,
} from "./ciObservedDeps.ts";
import { trackedCatalogToolchain } from "./ciPathConfinement.ts";

const EXECVE_LINE_RE = /\bexecve\("((?:[^"\\]|\\.)+)"/;
const EXECVEAT_LINE_RE = /\bexecveat\([^,]+,\s*"((?:[^"\\]|\\.)+)"/;
const IGNORED_EXEC_PREFIXES: ReadonlyArray<string> = [
  "/tmp/",
  "/proc/",
  "/sys/",
  "/dev/",
  "/run/",
  "/etc/",
  "/usr/libexec/cerno-real/",
];
const IGNORED_EXEC_BINS: ReadonlySet<string> = new Set(["strace", "cerno", "marscode-host-guard"]);

/** Internal distro helper directories owned by catalog tools (aligned with `ciExecveRemote.ts`). */
const CATALOG_INTERNAL_DIR_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/usr\/(?:libexec|lib)\/gcc\//, "cc"],
  [/^\/usr\/lib\/llvm-[0-9]+\//, "clang"],
  [/^\/usr\/lib\/go(?:-[0-9.]+)?\//, "go"],
  [/^\/usr\/lib\/git-core\//, "git"],
  [/^\/usr\/lib\/openssh\//, "git"],
  [/^\/usr\/lib\/postgresql\//, "postgres"],
  [/^\/usr\/lib\/jvm\//, "java"],
  [/^\/usr\/(?:libexec|lib)\/docker\//, "docker"],
  [/^\/usr\/lib\/gnupg\//, "gpg"],
];

/** Errors indicating ptrace/seccomp prevented a setuid helper or sanitizer from running (triggers untraced retry). */
export const PTRACE_INCOMPATIBLE_OUTPUT_RE =
  /must be owned by uid 0 and have the setuid bit set|no new privileges|effective uid is not 0|LeakSanitizer has encountered a fatal error|cannot be run under ptrace|ASan.*ptrace|Operation not permitted.*ptrace/i;

interface LocalTraceTools {
  readonly straceBin: string;
  readonly pythonBin: string;
}

let cachedLocalTraceTools: LocalTraceTools | null | undefined;

/** Finds local Linux `/usr/bin/python3` and `strace --seccomp-bpf -s 0 -I 1` (cached per process). */
export function resolveLocalExecveStrace(): string | null {
  return resolveLocalTraceTools()?.straceBin ?? null;
}

function resolveLocalTraceTools(): LocalTraceTools | null {
  if (cachedLocalTraceTools !== undefined) return cachedLocalTraceTools;
  const pythonBin = NodeFS.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : null;
  if (!pythonBin) {
    cachedLocalTraceTools = null;
    return null;
  }
  for (const candidate of ["/usr/bin/strace", "/bin/strace"]) {
    if (!NodeFS.existsSync(candidate)) continue;
    try {
      const res = NodeChildProcess.spawnSync(
        candidate,
        [
          "--seccomp-bpf",
          "-f",
          "-qq",
          "-s",
          "0",
          "-I",
          "1",
          "-e",
          "signal=none",
          "-e",
          "status=successful",
          "-e",
          "trace=execve,execveat",
          "-o",
          "/dev/null",
          "--",
          "/bin/true",
        ],
        { timeout: 3000, stdio: "ignore" },
      );
      if (res.status === 0) {
        cachedLocalTraceTools = { straceBin: candidate, pythonBin };
        return cachedLocalTraceTools;
      }
    } catch {
      // try next candidate
    }
  }
  cachedLocalTraceTools = null;
  return null;
}

/**
 * Wraps a local CI step argv in the non-hanging pipe-sentinel `strace --seccomp-bpf -s 0 -I 1`
 * supervisor when available. Leaves `argv` unchanged when unavailable or disabled.
 */
export function wrapLocalArgvWithExecveTrace(
  argv: ReadonlyArray<string>,
  traceFile: string,
): { readonly argv: ReadonlyArray<string>; readonly traced: boolean } {
  const tools = resolveLocalTraceTools();
  if (!tools) return { argv, traced: false };
  try {
    NodeFS.mkdirSync(NodePath.dirname(traceFile), { recursive: true, mode: 0o700 });
    NodeFS.rmSync(traceFile, { force: true });
  } catch {
    return { argv, traced: false };
  }
  return {
    argv: [tools.pythonBin, "-c", STRACE_SUPERVISOR_PY, tools.straceBin, traceFile, ...argv],
    traced: true,
  };
}

/** Extracts unique absolute executable paths from `strace -e trace=execve,execveat` output. */
export function parseExecvePathsFromTrace(traceText: string): ReadonlyArray<string> {
  const paths = new Set<string>();
  for (const line of traceText.split(/\r?\n/)) {
    const m = EXECVE_LINE_RE.exec(line) ?? EXECVEAT_LINE_RE.exec(line);
    if (!m) continue;
    const raw = m[1]!;
    if (raw.startsWith("/")) paths.add(raw);
  }
  return [...paths].toSorted();
}

function matchCatalogInternalDir(p: string): string | null {
  for (const [re, binAlias] of CATALOG_INTERNAL_DIR_RULES) {
    if (re.test(p)) return binAlias;
  }
  return null;
}

/** Asynchronously resolves local `strace` trace files into catalog tools and uncataloged apt packages. */
export async function resolveObservedDepsFromTraceFiles(input: {
  readonly traceFiles: ReadonlyArray<string>;
  readonly worktree: string;
  readonly homeDir?: string | undefined;
  readonly toolchain?: Readonly<Record<string, CiToolEntry>> | undefined;
}): Promise<{
  readonly tools: ReadonlyArray<string>;
  readonly aptPackages: ReadonlyArray<string>;
}> {
  const toolchain = input.toolchain ?? trackedCatalogToolchain();
  const home = input.homeDir ?? NodeOS.homedir();
  let realWorktree = input.worktree;
  try {
    realWorktree = NodeFS.realpathSync(input.worktree);
  } catch {
    // keep raw worktree path
  }
  const rawPaths = new Set<string>();
  for (const traceFile of input.traceFiles) {
    if (!NodeFS.existsSync(traceFile)) continue;
    try {
      for (const p of parseExecvePathsFromTrace(NodeFS.readFileSync(traceFile, "utf8"))) {
        rawPaths.add(p);
      }
    } catch {
      // ignore unreadable trace file
    }
  }
  if (rawPaths.size === 0) return { tools: [], aptPackages: [] };

  const lookup = buildCatalogObservedLookup(toolchain);
  const managedPrefixes = [
    NodePath.join(home, ".local/share/ship-queue-ci/"),
    NodePath.join(home, ".local/bin/"),
    NodePath.join(home, ".cargo/bin/"),
    NodePath.join(home, ".vite-plus/"),
    "/usr/local/bin/",
  ];

  const execBins = new Set<string>();
  const execSysPairs: Array<readonly [string, string]> = [];

  const considerPath = (p: string): boolean => {
    if (p === realWorktree || p.startsWith(`${realWorktree}/`)) return true;
    if (p === input.worktree || p.startsWith(`${input.worktree}/`)) return true;
    if (IGNORED_EXEC_PREFIXES.some((pref) => p.startsWith(pref))) return true;
    const base = NodePath.posix.basename(p);
    if (IGNORED_EXEC_BINS.has(base)) return true;
    const internalAlias = matchCatalogInternalDir(p);
    if (internalAlias) {
      execBins.add(internalAlias);
      return true;
    }
    const normalized = normalizeObservedBinName(base);
    if (lookup.allCatalogBins.has(base) || lookup.allCatalogBins.has(normalized)) {
      execBins.add(base);
      return true;
    }
    if (managedPrefixes.some((pref) => p.startsWith(pref))) {
      execBins.add(base);
      return true;
    }
    return false;
  };

  for (const p of rawPaths) {
    const handledRaw = considerPath(p);
    let real = p;
    try {
      real = NodeFS.realpathSync(p);
    } catch {
      // keep raw path
    }
    const handledReal = real !== p ? considerPath(real) : handledRaw;
    if (handledRaw || handledReal) continue;
    if (
      real.startsWith("/usr/") ||
      real.startsWith("/lib/") ||
      real.startsWith("/bin/") ||
      real.startsWith("/sbin/")
    ) {
      execSysPairs.push([p, real]);
    }
  }

  const aptPackages = await queryDpkgObservedAptPackagesAsync(execSysPairs);
  return classifyObservedPayload({
    payload: { execBins: [...execBins], aptPackages },
    toolchain,
  });
}

/** Async best-effort post-pass recorder: merges local or remote observed deps into `observed-deps.json`. */
export async function recordPassedCiObservedDeps(input: {
  readonly queueRoot: string;
  readonly repo: string;
  readonly worktree: string;
  readonly localTraceFiles?: ReadonlyArray<string> | undefined;
  readonly remotePayload?: RawObservedTracePayload | null | undefined;
  readonly toolchain?: Readonly<Record<string, CiToolEntry>> | undefined;
  readonly log?: ((text: string) => void) | undefined;
}): Promise<ObservedRepoDeps | null> {
  const toolchain = input.toolchain ?? trackedCatalogToolchain();
  try {
    let tools: ReadonlyArray<string> = [];
    let aptPackages: ReadonlyArray<string> = [];
    if (input.remotePayload) {
      const classified = classifyObservedPayload({
        payload: input.remotePayload,
        toolchain,
      });
      tools = classified.tools;
      aptPackages = classified.aptPackages;
    } else if (input.localTraceFiles && input.localTraceFiles.length > 0) {
      const resolved = await resolveObservedDepsFromTraceFiles({
        traceFiles: input.localTraceFiles,
        worktree: input.worktree,
        toolchain,
      });
      tools = resolved.tools;
      aptPackages = resolved.aptPackages;
    }
    if (tools.length === 0 && aptPackages.length === 0) return null;
    const saved = mergeObservedRepoDeps({
      queueRoot: input.queueRoot,
      repo: input.repo,
      tools,
      aptPackages,
    });
    input.log?.(
      `observed-deps: tools=[${saved.tools.join(",")}] apt=[${saved.aptPackages.join(",")}]`,
    );
    return saved;
  } catch {
    return null;
  } finally {
    for (const f of input.localTraceFiles ?? []) {
      try {
        NodeFS.rmSync(f, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
  }
}

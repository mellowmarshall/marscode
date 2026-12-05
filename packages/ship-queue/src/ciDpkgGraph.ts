// @effect-diagnostics nodeBuiltinImport:off - Async dpkg-query/ldd resolution and Essential+Depends graph pruning for observed CI dependencies.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { isSafeAptPackageName } from "./ciObservedDeps.ts";

interface DpkgGraph {
  readonly baseClosure: ReadonlySet<string>;
  readonly depsMap: ReadonlyMap<string, ReadonlySet<string>>;
}

function buildDpkgGraph(dpkgMetaStdout: string): DpkgGraph {
  const baseRoots = new Set<string>();
  const depsMap = new Map<string, Set<string>>();
  for (const line of dpkgMetaStdout.split(/\r?\n/)) {
    if (!line) continue;
    const [pkg, ess, prio, depsRaw = ""] = line.split("\t");
    if (!pkg) continue;
    if (ess === "yes" || prio === "required") baseRoots.add(pkg);
    const deps = new Set<string>();
    for (const group of depsRaw.split(",")) {
      for (const alt of group.split("|")) {
        const name = alt.trim().split(/[\s(:]/)[0] ?? "";
        if (name) deps.add(name);
      }
    }
    depsMap.set(pkg, deps);
  }

  const baseClosure = new Set<string>(baseRoots);
  const stack = [...baseRoots];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const dep of depsMap.get(cur) ?? []) {
      if (!baseClosure.has(dep)) {
        baseClosure.add(dep);
        stack.push(dep);
      }
    }
  }
  return { baseClosure, depsMap };
}

function pruneByTransitiveDepends(
  rawPkgs: ReadonlySet<string>,
  graph: DpkgGraph,
): ReadonlyArray<string> {
  const nonBase = [...rawPkgs]
    .filter((pkg) => !graph.baseClosure.has(pkg) && isSafeAptPackageName(pkg))
    .toSorted();

  const reachable = (start: string): Set<string> => {
    const seen = new Set<string>();
    const q = [...(graph.depsMap.get(start) ?? [])];
    while (q.length > 0) {
      const cur = q.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const next of graph.depsMap.get(cur) ?? []) {
        if (!seen.has(next)) q.push(next);
      }
    }
    return seen;
  };

  const covered = new Set<string>();
  for (const pkg of nonBase) {
    const reach = reachable(pkg);
    for (const other of nonBase) {
      if (other !== pkg && reach.has(other)) covered.add(other);
    }
  }
  return nonBase.filter((pkg) => !covered.has(pkg));
}

function parseDpkgSearchByPath(stdout: string): Map<string, Set<string>> {
  const byPath = new Map<string, Set<string>>();
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("diversion ") || line.startsWith("local diversion ")) continue;
    const idx = line.indexOf(": ");
    if (idx <= 0) continue;
    const pathText = line.slice(idx + 2).trim();
    const pkgs = byPath.get(pathText) ?? new Set<string>();
    for (const part of line.slice(0, idx).split(",")) {
      const pkg = part.trim().split(":")[0] ?? "";
      if (pkg) pkgs.add(pkg);
    }
    byPath.set(pathText, pkgs);
  }
  return byPath;
}

/**
 * Computes top-level non-base Debian/Ubuntu packages from `dpkg-query -S` and `dpkg-query -W`
 * output by dropping the transitive `Essential`/`Priority: required` OS base closure and pruning
 * packages already pulled in via `Pre-Depends`/`Depends` of another observed package.
 */
export function pruneObservedAptPackages(input: {
  readonly dpkgSearchStdout: string;
  readonly dpkgMetaStdout: string;
}): ReadonlyArray<string> {
  const rawPkgs = new Set<string>();
  for (const pkgs of parseDpkgSearchByPath(input.dpkgSearchStdout).values()) {
    for (const pkg of pkgs) rawPkgs.add(pkg);
  }
  if (rawPkgs.size === 0) return [];
  return pruneByTransitiveDepends(rawPkgs, buildDpkgGraph(input.dpkgMetaStdout));
}

function addUsrmergeVariants(paths: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  for (const p of paths) {
    out.add(p);
    if (p.startsWith("/usr/bin/") || p.startsWith("/usr/lib/") || p.startsWith("/usr/sbin/")) {
      out.add(p.slice(4));
    } else if (p.startsWith("/bin/") || p.startsWith("/lib/") || p.startsWith("/sbin/")) {
      out.add(`/usr${p}`);
    }
  }
  return [...out];
}

function execFileAsync(
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
  maxBuffer = 20 * 1024 * 1024,
): Promise<{ readonly exitCode: number; readonly stdout: string }> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      command,
      args,
      { encoding: "utf8", timeout: timeoutMs, maxBuffer },
      (err, stdout) => {
        const code = err && typeof err.code === "number" ? err.code : err ? 1 : 0;
        resolve({ exitCode: code, stdout: stdout ?? "" });
      },
    );
  });
}

async function queryDpkgSearchAsync(paths: ReadonlySet<string>): Promise<Map<string, Set<string>>> {
  if (paths.size === 0) return new Map();
  const candidates = addUsrmergeVariants(paths);
  const chunks: string[] = [];
  for (let i = 0; i < candidates.length; i += 400) {
    const res = await execFileAsync(
      "/usr/bin/dpkg-query",
      ["-S", ...candidates.slice(i, i + 400)],
      5000,
    );
    if (res.stdout) chunks.push(res.stdout);
  }
  return parseDpkgSearchByPath(chunks.join("\n"));
}

async function collectLddSystemPathsAsync(
  binPath: string,
  systemPaths: Set<string>,
): Promise<void> {
  const ldd = await execFileAsync("/usr/bin/ldd", [binPath], 2500);
  if (ldd.exitCode !== 0) return;
  for (const line of ldd.stdout.split(/\r?\n/)) {
    const match = /=>\s+(\/\S+)/.exec(line) ?? /^\s+(\/\S+)/.exec(line);
    if (!match) continue;
    const libPath = match[1]!;
    if (libPath.startsWith("/usr/") || libPath.startsWith("/lib/")) {
      systemPaths.add(libPath);
      try {
        const real = NodeFS.realpathSync(libPath);
        if (real.startsWith("/usr/") || real.startsWith("/lib/")) systemPaths.add(real);
      } catch {
        // ignore unresolvable symlink
      }
    }
  }
}

/** Resolves uncataloged system executables (plus their non-base `ldd` libs) to top-level apt packages asynchronously. */
export async function queryDpkgObservedAptPackagesAsync(
  execPairs: ReadonlyArray<readonly [string, string]>,
): Promise<ReadonlyArray<string>> {
  if (execPairs.length === 0 || !NodeFS.existsSync("/usr/bin/dpkg-query")) return [];
  const meta = await execFileAsync(
    "/usr/bin/dpkg-query",
    ["-W", "-f=${Package}\t${Essential}\t${Priority}\t${Pre-Depends}, ${Depends}\n"],
    5000,
    50 * 1024 * 1024,
  );
  if (meta.exitCode !== 0) return [];
  const graph = buildDpkgGraph(meta.stdout);

  // Filter OS base executables BEFORE calling ldd so bash/env/grep never spawn ldd.
  const execPathSet = new Set<string>();
  for (const [orig, real] of execPairs) {
    execPathSet.add(orig);
    execPathSet.add(real);
  }
  const execHits = await queryDpkgSearchAsync(execPathSet);

  const rawPkgs = new Set<string>();
  const nonBaseExecs: string[] = [];
  for (const [orig, real] of execPairs) {
    const found = new Set<string>();
    for (const cand of addUsrmergeVariants(new Set([orig, real]))) {
      for (const pkg of execHits.get(cand) ?? []) found.add(pkg);
    }
    const nonBase = [...found].filter((p) => !graph.baseClosure.has(p));
    if (nonBase.length === 0) continue;
    for (const pkg of nonBase) rawPkgs.add(pkg);
    nonBaseExecs.push(real);
  }
  if (rawPkgs.size === 0) return [];

  const libPaths = new Set<string>();
  if (NodeFS.existsSync("/usr/bin/ldd")) {
    await Promise.all(nonBaseExecs.map((bin) => collectLddSystemPathsAsync(bin, libPaths)));
  }
  if (libPaths.size > 0) {
    const libHits = await queryDpkgSearchAsync(libPaths);
    for (const pkgs of libHits.values()) {
      for (const pkg of pkgs) {
        if (!graph.baseClosure.has(pkg)) rawPkgs.add(pkg);
      }
    }
  }
  return pruneByTransitiveDepends(rawPkgs, graph);
}

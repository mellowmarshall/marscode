// @effect-diagnostics nodeBuiltinImport:off - Centralized ship-queue house OSV vulnerability diff gate for dependency changes.
import * as NodeFS from "node:fs";

import { isTrackedDepPath } from "./depsEcosystems.ts";
import {
  findIntroducedVulnerabilities,
  formatOsvFinding,
  scanTreeWithOsv,
  type OsvTreeScanResult,
} from "./depsOsv.ts";
import { readRepoDependencyFilesAtRef } from "./depsRepoFiles.ts";
import type { ProcessRunner, VulnerabilityGate } from "./types.ts";

export function makeOsvVulnerabilityGate(
  run: ProcessRunner,
  options?: {
    readonly scanTree?:
      | ((input: { readonly tree: string }) => Promise<OsvTreeScanResult>)
      | undefined;
    readonly osvBin?: string | undefined;
  },
): VulnerabilityGate {
  const scanTree =
    options?.scanTree ??
    ((input: { readonly tree: string }) =>
      scanTreeWithOsv({ tree: input.tree, run, osvBin: options?.osvBin }));

  return async ({ worktree, baseSha }) => {
    const diff = await run({
      command: "git",
      args: ["-C", worktree, "diff", "--name-only", `${baseSha}..HEAD`],
      cwd: worktree,
    });
    if (diff.exitCode !== 0) {
      const detail = diff.stderr.trim() || `git diff exited ${diff.exitCode}`;
      return {
        kind: "fail",
        reason: "house_osv_scan",
        log: `osv-scan failed: could not list changed files (${detail})\n`,
      };
    }

    const changedDepPaths = diff.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && isTrackedDepPath(line));

    if (changedDepPaths.length === 0) {
      return { kind: "skip", log: "osv-scan skipped: no dependency files changed\n" };
    }

    let headTree: string | undefined;
    let baseTree: string | undefined;
    try {
      const headFiles = await readRepoDependencyFilesAtRef({
        repoDir: worktree,
        ref: "HEAD",
        run,
        keepTree: true,
      });
      headTree = headFiles.tree;
      if (!headTree || headFiles.paths.length === 0) {
        return { kind: "pass", log: "osv-scan: no dependency lockfiles remain at HEAD\n" };
      }

      const headScan = await scanTree({ tree: headTree });
      if (!headScan.ok) {
        return {
          kind: "fail",
          reason: "house_osv_scan",
          log: `osv-scan failed on updated dependencies (fail-closed): ${headScan.reason}\n`,
        };
      }
      if (headScan.findings.length === 0) {
        return {
          kind: "pass",
          log: "osv-scan: 0 known vulnerabilities in updated dependencies\n",
        };
      }

      const baseFiles = await readRepoDependencyFilesAtRef({
        repoDir: worktree,
        ref: baseSha,
        run,
        keepTree: true,
      });
      baseTree = baseFiles.tree;
      let baseFindings: ReadonlyArray<(typeof headScan.findings)[number]> = [];
      if (baseTree && baseFiles.paths.length > 0) {
        const baseScan = await scanTree({ tree: baseTree });
        if (!baseScan.ok) {
          return {
            kind: "fail",
            reason: "house_osv_scan",
            log: `osv-scan failed on base dependencies (fail-closed): ${baseScan.reason}\n`,
          };
        }
        baseFindings = baseScan.findings;
      }

      const introduced = findIntroducedVulnerabilities(baseFindings, headScan.findings);
      if (introduced.length > 0) {
        const lines = introduced.slice(0, 25).map((v) => `  - ${formatOsvFinding(v)}`);
        if (introduced.length > 25) {
          lines.push(`  - ...and ${introduced.length - 25} more vulnerabilities`);
        }
        return {
          kind: "fail",
          reason: "house_osv_scan",
          log: `osv-scan blocked: ${introduced.length} new known vulnerability(ies) introduced:\n${lines.join("\n")}\n`,
        };
      }

      return {
        kind: "pass",
        log: `osv-scan: 0 new vulnerabilities introduced (${headScan.findings.length} pre-existing advisory(ies) remain on base)\n`,
      };
    } catch (err) {
      return {
        kind: "fail",
        reason: "house_osv_scan",
        log: `osv-scan error (fail-closed): ${err instanceof Error ? err.message : String(err)}\n`,
      };
    } finally {
      if (headTree) NodeFS.rmSync(headTree, { recursive: true, force: true });
      if (baseTree) NodeFS.rmSync(baseTree, { recursive: true, force: true });
    }
  };
}

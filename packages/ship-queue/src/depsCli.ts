// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { normalizeDepRepoKey } from "./depsEcosystems.ts";
import { decideShipQueueDeps, listShipQueueDeps } from "./depsEngine.ts";
import { runDepPatchExport } from "./depsExportPatch.ts";
import { prepareApprovedDepAttempt, processPendingDepAttempts } from "./depsPrepare.ts";
import { rollbackShipQueueDepsAttempt } from "./depsRollback.ts";
import { scanDueDepsRepos, scanShipQueueDepsRepo } from "./depsScan.ts";
import { readRegistration, writeRegistration } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";

export async function runDepsSubcommand(
  root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
): Promise<number> {
  const [action, ...rest] = args;
  const usage =
    "ship-queue deps <status [--json] [REPO] | decide REPORT_ID approve|reject | scan REPO|--all [--due] | prepare [ATTEMPT_ID] | sync-repos LEGACY_ROOT | rollback ATTEMPT_ID --reason TEXT>\n";

  if (!action || action === "--help" || action === "-h") {
    io.stdout(usage);
    return 0;
  }

  if (action === "export-patch") {
    const dataFile = io.env.RENOVATE_POST_UPGRADE_COMMAND_DATA_FILE ?? "";
    try {
      if (!dataFile) throw new Error("RENOVATE_POST_UPGRADE_COMMAND_DATA_FILE is not set");
      runDepPatchExport(io.cwd, dataFile);
      return 0;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      try {
        const parsed = JSON.parse(NodeFS.readFileSync(dataFile, "utf8")) as {
          readonly output?: string;
        };
        if (parsed.output && NodeFS.existsSync(parsed.output)) {
          const complete = NodePath.join(parsed.output, "complete.json");
          if (!NodeFS.existsSync(complete)) {
            NodeFS.writeFileSync(NodePath.join(parsed.output, "error.txt"), `${msg}\n`);
          }
        }
      } catch {
        // ignore error recording failure
      }
      io.stderr(`${msg}\n`);
      return 1;
    }
  }

  if (action === "status") {
    const json = rest.includes("--json");
    const rawRepo = rest.find((a) => a !== "--json");
    const repo = rawRepo ? normalizeDepRepoKey(rawRepo) : undefined;
    const payload = listShipQueueDeps(root);
    const repos = repo ? payload.repos.filter((r) => r.repo === repo) : payload.repos;
    if (json) {
      io.stdout(`${JSON.stringify({ queueRoot: payload.queueRoot, repos }, null, 2)}\n`);
    } else {
      for (const r of repos) {
        const attemptSuffix = r.attemptStatus
          ? ` attempt=${r.attemptStatus}${r.attemptId ? `(${r.attemptId})` : ""}${r.attemptError ? ` error=${JSON.stringify(r.attemptError)}` : ""}`
          : "";
        io.stdout(
          `${r.repo}: status=${r.status} holding=${r.holding}${r.exempt ? " exempt=true" : ""} pending=${r.pendingCount} waiting=${r.waitingCount} held=${r.heldCount} report=${r.reportId ?? "none"}${attemptSuffix}\n`,
        );
      }
    }
    return 0;
  }

  if (action === "decide") {
    const [reportId, decision] = rest;
    if (!reportId || (decision !== "approve" && decision !== "reject")) {
      io.stderr(usage);
      return 64;
    }
    const res = await decideShipQueueDeps(
      { queueRoot: root },
      { reportId, decision, cwd: io.cwd, threadId: io.env.T3CODE_THREAD_ID },
    );
    (res.ok ? io.stdout : io.stderr)(`${res.ok ? res.message : res.error}\n`);
    if (res.ok && decision === "approve" && res.attemptId) {
      const prep = await prepareApprovedDepAttempt({ queueRoot: root }, res.attemptId);
      if (prep.ok && !prep.skipped) {
        io.stdout(`Prepared ${prep.attemptId}: branch=${prep.branch} worktree=${prep.worktree}\n`);
      } else if (!prep.ok) {
        io.stderr(`Preparation failed for ${prep.attemptId}: ${prep.error ?? "unknown error"}\n`);
        return 2;
      }
    }
    return res.ok ? 0 : 2;
  }

  if (action === "scan") {
    if (rest.includes("--all")) {
      const res = await scanDueDepsRepos({ queueRoot: root });
      io.stdout(
        `scan all: scanned=${res.scanned.length} skipped=${res.skipped.length} failed=${res.failed.length}\n`,
      );
      return res.failed.length > 0 ? 2 : 0;
    }
    const repo = rest.find((a) => !a.startsWith("--")) ?? "";
    if (!repo) {
      io.stderr(usage);
      return 64;
    }
    const res = await scanShipQueueDepsRepo(
      { queueRoot: root },
      { repo, due: rest.includes("--due") },
    );
    if (!res.ok) {
      io.stderr(`ship-queue deps scan: ${res.error ?? "failed"}\n`);
      return 2;
    }
    io.stdout(
      `scan ${normalizeDepRepoKey(repo)}: ${res.skipped ? `skipped${res.skipReason ? ` (${res.skipReason})` : ""}` : "recorded"}\n`,
    );
    return 0;
  }

  if (action === "prepare") {
    const attemptId = rest.find((a) => !a.startsWith("--"));
    if (attemptId) {
      const res = await prepareApprovedDepAttempt({ queueRoot: root }, attemptId);
      if (!res.ok) {
        io.stderr(`prepare ${attemptId}: ${res.error ?? "failed"}\n`);
        return 2;
      }
      io.stdout(
        res.skipped
          ? `prepare ${attemptId}: skipped${res.skipReason ? ` (${res.skipReason})` : ""}\n`
          : `prepare ${attemptId}: branch=${res.branch} worktree=${res.worktree}\n`,
      );
      return 0;
    }
    const res = await processPendingDepAttempts({ queueRoot: root });
    io.stdout(`prepare pending: prepared=${res.prepared.length} failed=${res.failed.length}\n`);
    return res.failed.length > 0 ? 2 : 0;
  }

  if (action === "sync-repos") {
    const legacyRoot = rest[0] ?? "";
    if (!legacyRoot) {
      io.stderr("usage: ship-queue deps sync-repos LEGACY_ROOT\n");
      return 64;
    }
    const legacyReposDir = NodePath.join(legacyRoot, "repos");
    if (!NodeFS.existsSync(legacyReposDir)) {
      io.stderr(`legacy repos directory not found: ${legacyReposDir}\n`);
      return 2;
    }
    let synced = 0;
    let skipped = 0;
    for (const entry of NodeFS.readdirSync(legacyReposDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const primaryFile = NodePath.join(legacyReposDir, entry.name, "primary");
      if (!NodeFS.existsSync(primaryFile)) continue;
      const primary = NodeFS.readFileSync(primaryFile, "utf8").trim();
      if (!primary || !NodeFS.existsSync(primary)) continue;
      const remote = await nodeProcessRunner({
        command: "git",
        args: ["-C", primary, "remote", "get-url", "origin"],
        cwd: primary,
      });
      const remoteUrl = remote.exitCode === 0 ? remote.stdout.trim() : "";
      const slugMatch =
        /(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
          remoteUrl,
        );
      const slug = slugMatch?.[1] ?? entry.name;
      if (readRegistration(root, slug)) {
        skipped += 1;
        continue;
      }
      writeRegistration(root, slug, { primary, remoteUrl });
      synced += 1;
    }
    io.stdout(
      `synced ${synced} repository registration(s) from ${legacyReposDir} (kept ${skipped} existing)\n`,
    );
    return 0;
  }

  if (action === "rollback") {
    const attemptId = rest[0] ?? "";
    const reasonIdx = rest.indexOf("--reason");
    const reason = reasonIdx >= 0 ? (rest[reasonIdx + 1] ?? "") : "";
    if (!attemptId || !reason) {
      io.stderr(usage);
      return 64;
    }
    const res = await rollbackShipQueueDepsAttempt(
      { queueRoot: root },
      { attemptId, reason, cwd: io.cwd, threadId: io.env.T3CODE_THREAD_ID },
    );
    (res.ok ? io.stdout : io.stderr)(`${res.ok ? res.message : res.error}\n`);
    return res.ok ? 0 : 2;
  }

  io.stderr(`ship-queue deps: unknown subcommand '${action}'\n${usage}`);
  return 64;
}

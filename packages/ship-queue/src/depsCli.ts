// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { readAutoDepsState, runDueDepAutoUpdates, runRepoDepAutoUpdate } from "./depsAutoUpdate.ts";
import { normalizeDepRepoKey } from "./depsEcosystems.ts";
import { runDepPatchExport } from "./depsExportPatch.ts";
import { readRegistration, writeRegistration } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";

export async function runDepsSubcommand(
  root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
): Promise<number> {
  const [action, ...rest] = args;
  const usage = "ship-queue deps <status [--json] [REPO] | run [REPO] | sync-repos LEGACY_ROOT>\n";

  if (!action || action === "--help" || action === "-h") {
    io.stdout(usage);
    return 0;
  }

  if (action === "export-patch") {
    const dataFile = io.env.RENOVATE_POST_UPGRADE_COMMAND_DATA_FILE ?? "";
    try {
      if (!dataFile) throw new Error("RENOVATE_POST_UPGRADE_COMMAND_DATA_FILE is not set");
      await runDepPatchExport(io.cwd, dataFile);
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
    const filter = rawRepo ? normalizeDepRepoKey(rawRepo) : undefined;
    const state = readAutoDepsState(root);
    const entries = Object.entries(state.repos)
      .filter(([repo]) => !filter || repo === filter)
      .toSorted(([a], [b]) => a.localeCompare(b));
    if (json) {
      io.stdout(
        `${JSON.stringify({ queueRoot: root, repos: Object.fromEntries(entries) }, null, 2)}\n`,
      );
    } else if (entries.length === 0) {
      io.stdout("no automatic dependency runs recorded yet\n");
    } else {
      for (const [repo, info] of entries) {
        const jobPart = info.lastJobId ? ` job=${info.lastJobId}` : "";
        const errPart = info.lastError ? ` error=${JSON.stringify(info.lastError)}` : "";
        io.stdout(
          `${repo}: status=${info.lastStatus} lastRunAt=${info.lastRunAt}${jobPart}${errPart}\n`,
        );
      }
    }
    return 0;
  }

  if (action === "run") {
    const rawRepo = rest.find((a) => !a.startsWith("--"));
    if (rawRepo) {
      const res = await runRepoDepAutoUpdate({ queueRoot: root }, rawRepo);
      const detail = res.jobId ? ` job=${res.jobId}` : res.error ? ` error=${res.error}` : "";
      io.stdout(`deps ${res.repo}: ${res.status}${detail}\n`);
      return res.status === "error" ? 2 : 0;
    }
    const res = await runDueDepAutoUpdates({ queueRoot: root });
    for (const outcome of res.outcomes) {
      const detail = outcome.jobId
        ? ` job=${outcome.jobId}`
        : outcome.error
          ? ` error=${outcome.error}`
          : "";
      io.stdout(`deps ${outcome.repo}: ${outcome.status}${detail}\n`);
    }
    if (res.outcomes.length === 0) io.stdout("deps: no repositories due\n");
    return res.outcomes.some((o) => o.status === "error") ? 2 : 0;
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

  io.stderr(`ship-queue deps: unknown subcommand '${action}'\n${usage}`);
  return 64;
}

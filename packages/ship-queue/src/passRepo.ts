// oxlint-disable effecttsgo/node-builtin-import -- A pass's repo: its declaration at ONE base sha asked of the remote (decl_load), or at origin/HEAD (decl_read).
import * as NodePath from "node:path";

import { declaredStepPaths, parseShipDeclaration, type ShipDeclaration } from "./declaration.ts";
import { SHIP_DECLARATION_FILE, SHIP_DECLARATION_FILES } from "./declarationFile.ts";
import { loadCiHostsManifest, type CiHostsManifest } from "./ciHosts.ts";
import { trackedCatalogToolchain } from "./ciPathConfinement.ts";
import { validateShipDeclaration } from "./declarationValidation.ts";
import { resolveRepoSlug } from "./gitQueries.ts";
import { PASS_NET_TIMEOUT_MS, passGit, passGitOut, type PassGit } from "./passTree.ts";
import { PassRefusal, type PassContext } from "./passTypes.ts";

const PLAYBOOK_FILE = "playbook.json";

export interface PassRepo {
  /** The checkout's top level. */
  readonly wt: string;
  readonly primary: string;
  readonly decl: ShipDeclaration;
  readonly baseRef: string;
  readonly baseSha: string;
  /** Where the declaration and the step scripts are read: the base. */
  readonly stepsSha: string;
  /** The repo's `owner/name`, as the queue's jobs name it: its CI turn is this repo's. */
  readonly slug: string;
}

export function passGitOf(ctx: PassContext): PassGit {
  return { run: ctx.deps.run, env: ctx.io.env };
}

/** The declaration and playbook.json at REV; a commit with no declaration declares nothing. */
export async function readPassDeclaration(
  g: PassGit,
  wt: string,
  rev: string,
): Promise<ShipDeclaration | null> {
  const sha = await passGitOut(g, wt, ["rev-parse", "-q", "--verify", `${rev}^{commit}`]);
  if (!sha) return null;
  let conf = "";
  let declFile = SHIP_DECLARATION_FILE;
  for (const file of SHIP_DECLARATION_FILES) {
    const read = await passGitOut(g, wt, ["show", `${sha}:${file}`]);
    if (read !== null) {
      conf = read;
      declFile = file;
      break;
    }
  }
  const playbook = (await passGitOut(g, wt, ["show", `${sha}:${PLAYBOOK_FILE}`])) ?? "";
  return parseShipDeclaration(conf, playbook, declFile);
}

/** DIR's checkout and origin's default branch as this checkout has it (no network). */
export async function readDefaultDeclaration(
  g: PassGit,
  dir: string,
): Promise<{
  readonly wt: string;
  readonly ref: string;
  readonly decl: ShipDeclaration;
} | null> {
  const wt = await passGitOut(g, dir, ["rev-parse", "--show-toplevel"]);
  if (!wt) return null;
  const ref = await passGitOut(g, wt, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  if (!ref) return null;
  const decl = await readPassDeclaration(g, wt, ref);
  return decl ? { wt, ref, decl } : null;
}

async function haveCommit(g: PassGit, wt: string, sha: string): Promise<boolean> {
  return (await passGit(g, wt, ["cat-file", "-e", `${sha}^{commit}`])).exitCode === 0;
}

/** The commit is here, fetched from REMOTE when it is not; 124 on a timeout, 1 on a failure. */
async function fetchFor(g: PassGit, wt: string, remote: string, sha: string): Promise<number> {
  if (await haveCommit(g, wt, sha)) return 0;
  const res = await passGit(g, wt, ["fetch", "-q", remote], { timeoutMs: PASS_NET_TIMEOUT_MS });
  if (await haveCommit(g, wt, sha)) return 0;
  return res.exitCode === 124 ? 124 : 1;
}

function timedOut(what: string, exitCode: number): string {
  return exitCode === 124
    ? `${what} timed out after ${PASS_NET_TIMEOUT_MS / 1000}s`
    : `${what} failed`;
}

/** The repo, as a refusal names it: its GitHub slug, else its primary checkout. */
async function repoName(g: PassGit, wt: string, primary: string): Promise<string> {
  const url = (await passGitOut(g, wt, ["remote", "get-url", "origin"])) ?? "";
  if (!url.includes("github.com")) return primary;
  const parts = url
    .replace(/\.git$/, "")
    .split(/[/:]/)
    .filter(Boolean);
  return parts.slice(-2).join("/");
}

/**
 * The declaration of the repo WT belongs to, at the base sha asked of the remote. Refuses with
 * the reason when it cannot be read or the queue would not ship the repo.
 */
export async function loadPassRepo(ctx: PassContext, wt: string): Promise<PassRepo> {
  const g = passGitOf(ctx);
  const common = await passGitOut(g, wt, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  if (!common) throw new PassRefusal(`${wt} is not a git checkout`);
  const primary = NodePath.dirname(common);
  const symref = await passGit(g, wt, ["ls-remote", "--symref", "origin", "HEAD"], {
    timeoutMs: PASS_NET_TIMEOUT_MS,
  });
  const branch = /^ref: refs\/heads\/(.*)\tHEAD$/m.exec(symref.stdout)?.[1] ?? "";
  const dsha =
    symref.stdout
      .split("\n")
      .map((l) => l.split("\t"))
      .find(([a, b]) => a && !a.startsWith("ref:") && b === "HEAD")?.[0] ?? "";
  if (symref.exitCode !== 0 || !branch || !dsha) {
    throw new PassRefusal(
      `cannot ask origin for its default branch (${timedOut("ls-remote", symref.exitCode)})`,
    );
  }
  const fetched = await fetchFor(g, wt, "origin", dsha);
  if (fetched !== 0) {
    throw new PassRefusal(
      `cannot fetch origin/${branch} at ${dsha.slice(0, 12)}${fetched === 124 ? ` (fetch timed out after ${PASS_NET_TIMEOUT_MS / 1000}s)` : ""}`,
    );
  }
  let decl = await readPassDeclaration(g, wt, dsha);
  if (!decl) {
    throw new PassRefusal(`cannot read the declaration at origin/${branch} ${dsha.slice(0, 12)}`);
  }
  if (!decl.repo) {
    throw new PassRefusal(
      `${await repoName(g, wt, primary)} has no ship declaration, so the queue does not ship it.`,
    );
  }
  const firstRef = decl.baseRef || `origin/${branch}`;
  const slash = firstRef.indexOf("/");
  const remote = slash < 0 ? firstRef : firstRef.slice(0, slash);
  const baseBranch = slash < 0 ? "" : firstRef.slice(slash + 1);
  const heads = await passGit(g, wt, ["ls-remote", remote, `refs/heads/${baseBranch}`], {
    timeoutMs: PASS_NET_TIMEOUT_MS,
  });
  if (heads.exitCode === 124) {
    throw new PassRefusal(
      `cannot ask ${remote} for ${baseBranch} (ls-remote timed out after ${PASS_NET_TIMEOUT_MS / 1000}s)`,
    );
  }
  const baseSha = heads.stdout.split("\n")[0]?.split("\t")[0]?.trim() ?? "";
  if (!baseSha) throw new PassRefusal(`${firstRef} does not exist on the remote`);
  if (baseSha !== dsha) {
    const again = await fetchFor(g, wt, remote, baseSha);
    if (again !== 0) {
      throw new PassRefusal(
        again === 124
          ? `cannot fetch ${firstRef} (fetch timed out after ${PASS_NET_TIMEOUT_MS / 1000}s)`
          : `cannot fetch ${firstRef}`,
      );
    }
    decl = await readPassDeclaration(g, wt, baseSha);
    if (!decl) {
      throw new PassRefusal(`cannot read the declaration at ${firstRef} ${baseSha.slice(0, 12)}`);
    }
    if (!decl.repo) {
      throw new PassRefusal(
        `${firstRef} has no ship declaration (${SHIP_DECLARATION_FILE} with ship_repo)`,
      );
    }
    const baseRef = decl.baseRef || `origin/${branch}`;
    if (baseRef !== firstRef) {
      throw new PassRefusal(
        `${SHIP_DECLARATION_FILE} names base_ref ${firstRef} on the default branch but ${baseRef} on it`,
      );
    }
  }
  const checkPaths = [
    ...declaredStepPaths(decl),
    ...(decl.ciServices.length > 0
      ? ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"]
      : []),
  ];
  const files =
    checkPaths.length > 0
      ? await passGit(g, primary, ["ls-tree", "-r", "--name-only", baseSha, "--", ...checkPaths])
      : { exitCode: 0, stdout: "", stderr: "" };
  const loadedManifest = loadCiHostsManifest({ overridePath: ctx.pass.manifestPath });
  const manifest: CiHostsManifest =
    loadedManifest.ok && loadedManifest.manifest
      ? loadedManifest.manifest
      : { schema: 1, hosts: [], toolchain: trackedCatalogToolchain() };
  const checked = validateShipDeclaration(decl, {
    existingFiles: files.exitCode === 0 ? new Set(files.stdout.split("\n")) : undefined,
    manifest,
  });
  if (!checked.ok) throw new PassRefusal(checked.errors[0] ?? "the declaration is not valid");
  const slug = (await resolveRepoSlug(ctx.deps.run, wt, "origin")) ?? decl.ghRepo.toLowerCase();
  return { wt, primary, decl, baseRef: firstRef, baseSha, stepsSha: baseSha, slug };
}

// oxlint-disable effecttsgo/node-builtin-import -- What `ship-queue init` reads from a repository and this host: its GitHub slug, CI entry, and lanes' root.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { loadStorageRoots } from "@t3tools/runlog";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { gitOut } from "./gitQueries.ts";
import type { ProcessRunner } from "./types.ts";

/** `OWNER/REPO` of a GitHub origin URL, case kept; an error line when origin is not GitHub. */
export async function initSlug(
  run: ProcessRunner,
  wt: string,
): Promise<{ readonly slug: string } | { readonly error: string }> {
  const url = await gitOut(run, wt, ["config", "--get", "remote.origin.url"]);
  if (url === null) {
    return {
      error: "remote 'origin' is not configured: ship-queue requires a GitHub repository remote",
    };
  }
  if (!url.includes("github.com") || !/(github\.com[:/]|git@github\.com:)/.test(url)) {
    return {
      error: `remote 'origin' (${url}) is not a GitHub repository: ship-queue requires a GitHub repository remote`,
    };
  }
  let tail = url.slice(url.indexOf("github.com") + "github.com".length);
  if (tail.startsWith(":") || tail.startsWith("/")) tail = tail.slice(1);
  if (tail.endsWith(".git")) tail = tail.slice(0, -4);
  if (tail.endsWith("/")) tail = tail.slice(0, -1);
  if (!tail || !tail.includes("/")) {
    return { error: `cannot parse GitHub OWNER/REPO from origin URL '${url}'` };
  }
  return { slug: tail };
}

function isExecutableFile(p: string): boolean {
  try {
    NodeFS.accessSync(p, NodeFS.constants.X_OK);
    return NodeFS.statSync(p).isFile();
  } catch {
    return false;
  }
}

const exists = (p: string) => NodeFS.existsSync(p);

/** The repo's CI command, detected from its entry scripts and project files; "" when none. */
export function detectCiEntry(wt: string): string {
  const at = (rel: string) => NodePath.join(wt, rel);
  for (const rel of [
    "ci-local.sh",
    "scripts/ci-local.sh",
    "scripts/ci_local.sh",
    "scripts/ci.sh",
    "ci.sh",
  ]) {
    if (isExecutableFile(at(rel))) return `./${rel}`;
  }
  if (exists(at("package.json"))) {
    if (exists(at("pnpm-lock.yaml"))) return "pnpm test";
    if (exists(at("yarn.lock"))) return "yarn test";
    if (exists(at("bun.lockb")) || exists(at("bun.lock"))) return "bun test";
    return "npm test";
  }
  if (exists(at("Cargo.toml"))) return "cargo test";
  if (exists(at("go.mod"))) return "go test ./...";
  if (exists(at("pom.xml"))) return "mvn test";
  if (isExecutableFile(at("gradlew"))) return "./gradlew test";
  let names: string[] = [];
  try {
    names = NodeFS.readdirSync(wt);
  } catch {
    names = [];
  }
  if (names.some((n) => n.endsWith(".sln") || n.endsWith(".csproj"))) return "dotnet test";
  if (exists(at("composer.json"))) return "composer test";
  try {
    if (/^test:/m.test(NodeFS.readFileSync(at("Makefile"), "utf8"))) return "make test";
  } catch {
    // no Makefile
  }
  if (exists(at("pyproject.toml")) || exists(at("setup.py")) || exists(at("requirements.txt"))) {
    return "pytest";
  }
  return "";
}

/** Where a repo's lanes live: `<data_root>/<name>`, else `<source_root>/.worktrees/<name>`. */
export function defaultWorktreeRoot(name: string, env: SubcommandIo["env"]): string {
  try {
    const roots = loadStorageRoots(env);
    if (roots.dataRoot && roots.dataRoot !== roots.sourceRoot) {
      return NodePath.join(roots.dataRoot, name);
    }
    return NodePath.join(roots.sourceRoot, ".worktrees", name);
  } catch {
    return NodePath.join(env.HOME || NodeOS.homedir(), "Dev", ".worktrees", name);
  }
}

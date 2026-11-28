// The directories a CI writes on its host (`ship_ci_path=REL`, relative to the host's data root):
// made by the CI user where its own rule allows (never with sudo), as the legacy provide step's
// `hosts_provision_paths` did. A path only an admin can make stops the job, naming it.
import { shellSingleQuote } from "@t3tools/ssh/command";

import type { ProcessResult } from "./types.ts";

/**
 * One bash run on the CI host; ROOT_EXPR is a shell word for the data root (a quoted path, or the
 * remote's `"$HOME/..."` form). Prints `ok|created|admin PATH[: why]` per path.
 */
export function dataPathsScript(rootExpr: string, paths: ReadonlyArray<string>): string {
  return [
    `r=${rootExpr}`,
    `for p in ${paths.map(shellSingleQuote).join(" ")}; do p="$r/$p"`,
    `  if [ -d "$p" ] && [ -w "$p" ]; then echo "ok $p"; continue; fi`,
    `  a=$p; while [ ! -e "$a" ]; do a=$(dirname "$a"); done`,
    `  if [ -e "$p" ] || [ ! -d "$a" ] || [ ! -w "$a" ]; then echo "admin $p: $a is not a directory $(id -un) can write; an admin makes $p and gives $(id -un) write access"`,
    `  elif mkdir -p "$p"; then echo "created $p"; else echo "admin $p: mkdir failed"; fi`,
    `done`,
  ].join("\n");
}

/** `admin`: only an admin can make a path (the job fails); `infra`: the host gave no verdict. */
export type DataPathsResult =
  | { readonly ok: true; readonly lines: ReadonlyArray<string> }
  | {
      readonly ok: false;
      readonly kind: "admin" | "infra";
      readonly reason: string;
      readonly lines: ReadonlyArray<string>;
    };

/** Reads the script's answer: every path ok or created, or the first one an admin must make. */
export function readDataPathsResult(
  host: string,
  paths: ReadonlyArray<string>,
  res: ProcessResult,
): DataPathsResult {
  const lines = res.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const verdicts = lines.map((l) => {
    const space = l.indexOf(" ");
    return { verdict: l.slice(0, space), rest: l.slice(space + 1) };
  });
  const log = verdicts.map(
    ({ verdict, rest }) =>
      `PROVISION host=${host} path=${verdict === "admin" ? rest.split(":")[0] : rest} result=${verdict === "admin" ? `needs-admin:${rest.slice(rest.indexOf(":") + 1)}` : verdict}`,
  );
  const admin = verdicts.find((v) => v.verdict === "admin");
  if (admin) {
    return {
      ok: false,
      kind: "admin",
      reason: `ci_host_missing_path host=${host} path=${admin.rest.split(":")[0]}`,
      lines: log,
    };
  }
  if (res.exitCode !== 0 || verdicts.length !== paths.length) {
    return {
      ok: false,
      kind: "infra",
      reason: `ci_host_missing_path host=${host} path=unprobed (${`${res.stderr}`.trim().split("\n").at(-1) ?? `exit ${res.exitCode}`})`,
      lines: log,
    };
  }
  return { ok: true, lines: log };
}

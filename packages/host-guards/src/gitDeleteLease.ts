import type { RepoInfo } from "./repoScope.ts";

const SAFE_REMOTE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const HEX40_RE = /^[0-9a-f]{40}$/;

export function isSafeDeleteOnlyLeasePush(
  sub: ReadonlyArray<string>,
  configs: ReadonlyArray<string>,
  repo: RepoInfo,
  runEnv: NodeJS.ProcessEnv,
): boolean {
  if (sub[0] !== "push") return false;
  if (configs.length !== 1 || configs[0] !== "core.hooksPath=/dev/null") return false;
  for (const [key, value] of Object.entries(runEnv)) {
    if ((key === "GIT_CONFIG" || key.startsWith("GIT_CONFIG_")) && value && value.length > 0) {
      return false;
    }
  }
  let lease: string | null = null;
  const positionals: string[] = [];
  for (const arg of sub.slice(1)) {
    if (arg === "-q" || arg === "--quiet") continue;
    if (arg.startsWith("--force-with-lease=")) {
      if (lease !== null) return false;
      lease = arg.slice("--force-with-lease=".length);
      continue;
    }
    if (arg.startsWith("-")) return false;
    positionals.push(arg);
  }
  if (lease === null || positionals.length !== 2) return false;
  const [remote, refspec] = positionals;
  if (!remote || !SAFE_REMOTE_NAME_RE.test(remote) || !refspec?.startsWith(":refs/heads/")) {
    return false;
  }
  const ref = refspec.slice(1);
  const branch = ref.slice("refs/heads/".length);
  if (!branch || branch === "main" || branch === "master" || repo.bases().includes(branch)) {
    return false;
  }
  const colon = lease.indexOf(":");
  if (colon <= 0) return false;
  const leaseRef = lease.slice(0, colon);
  const leaseSha = lease.slice(colon + 1);
  return leaseRef === ref && HEX40_RE.test(leaseSha);
}

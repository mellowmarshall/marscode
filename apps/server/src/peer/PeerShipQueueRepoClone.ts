// oxlint-disable effecttsgo/node-builtin-import -- On-demand controller repository discovery, clone, and registration for PeerLink-forwarded ship-queue submits.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ensureLocalRepoCheckout } from "@t3tools/ship-queue/ciRepoClone";
import { repoKey, writeRegistration } from "@t3tools/ship-queue/jobStore";
import type { ShipQueueDeps } from "@t3tools/ship-queue/types";

import { resolveRegisteredPrimaryForSlug } from "./PeerShipQueuePreflight.ts";

export type EnsureRegisteredPrimaryResult =
  | { readonly ok: true; readonly primary: string; readonly cloned: boolean }
  | { readonly ok: false; readonly reason: string; readonly httpStatus: number };

/**
 * Resolves a registered primary checkout for `repo` (`owner/name`) on the controller,
 * cloning or discovering `~/Dev/<name>` (or `<root>/repos/<repoKey>/primary` fallback)
 * on demand under `withRepoLock` when the repository is not yet registered.
 */
export async function ensureRegisteredPrimaryForSlug(input: {
  readonly root: string;
  readonly deps: ShipQueueDeps;
  readonly repo: string;
  readonly withRepoLock: <T>(repo: string, fn: () => Promise<T>) => Promise<T>;
  readonly homeDir?: string | undefined;
  readonly cloneUrlOverride?: string | undefined;
}): Promise<EnsureRegisteredPrimaryResult> {
  const existing = await resolveRegisteredPrimaryForSlug(input.root, input.deps, input.repo);
  if (existing) {
    return { ok: true, primary: existing, cloned: false };
  }

  return input.withRepoLock(input.repo, async () => {
    const rechecked = await resolveRegisteredPrimaryForSlug(input.root, input.deps, input.repo);
    if (rechecked) {
      return { ok: true, primary: rechecked, cloned: false };
    }

    const repoName = input.repo.split("/")[1] ?? "";
    const homeDir = input.homeDir ?? NodeOS.homedir();
    const devCheckout = NodePath.join(homeDir, "Dev", repoName);
    const managedPrimary = NodePath.join(input.root, "repos", repoKey(input.repo), "primary");

    const ensured = await ensureLocalRepoCheckout({
      repoSlug: input.repo,
      targetDir: devCheckout,
      fallbackDirs: [managedPrimary],
      fallbackCloneDir: managedPrimary,
      allowEmptyInit: false,
      cloneUrlOverride: input.cloneUrlOverride,
      run: input.deps.run,
    });
    if (!ensured.ok) {
      return {
        ok: false,
        reason: `repository ${input.repo} is not registered on this controller and on-demand clone failed (${ensured.reason})`,
        httpStatus: 404,
      };
    }

    writeRegistration(input.root, input.repo, {
      primary: ensured.dir,
      remoteUrl: ensured.remoteUrl,
    });
    return { ok: true, primary: ensured.dir, cloned: ensured.action === "cloned" };
  });
}

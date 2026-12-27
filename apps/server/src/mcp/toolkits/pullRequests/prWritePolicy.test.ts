// oxlint-disable effecttsgo/node-builtin-import -- Exercises real ship-queue registration and .tree-guard.conf merge policy checks.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { assertMergeAllowedForRepository } from "./prWritePolicy.ts";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeProject(
  workspaceRoot: string,
  repo?: { readonly owner: string; readonly name: string },
): OrchestrationProjectShell {
  return {
    id: ProjectId.make("proj-test"),
    title: "Test Project",
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    repositoryIdentity: repo
      ? {
          provider: "github",
          canonicalKey: `github:${repo.owner}/${repo.name}`,
          owner: repo.owner,
          name: repo.name,
          displayName: `${repo.owner}/${repo.name}`,
          locator: { host: "github.com", owner: repo.owner, name: repo.name },
          remoteUrl: `https://github.com/${repo.owner}/${repo.name}.git`,
          defaultBranch: "main",
        }
      : null,
  } as unknown as OrchestrationProjectShell;
}

describe("assertMergeAllowedForRepository", () => {
  it.effect("blocks cross-workspace merges targeting a registered ship-queue repository", () =>
    Effect.gen(function* () {
      const root = makeTempDir("t3-pr-policy-");
      const scratchWorkspace = NodePath.join(root, "scratch");
      const queueRoot = NodePath.join(root, "ship-queue");
      const regDir = NodePath.join(queueRoot, "repos", "managed-app");
      NodeFS.mkdirSync(scratchWorkspace, { recursive: true });
      NodeFS.mkdirSync(regDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(regDir, "registration.json"),
        JSON.stringify({
          primary: NodePath.join(root, "managed-primary"),
          remoteUrl: "https://github.com/Example-Org/Managed-App.git",
        }),
      );
      const scratchProject = makeProject(scratchWorkspace);

      const err = yield* assertMergeAllowedForRepository(
        scratchProject,
        "example-org/managed-app",
        { queueRoot, exceptionsPaths: [] },
      ).pipe(Effect.flip);
      expect(err.detail).toContain("host merge guard");
      expect(err.detail).toContain("example-org/managed-app");

      // Unrelated external repo from the same scratch workspace is allowed.
      yield* assertMergeAllowedForRepository(scratchProject, "external-org/other-repo", {
        queueRoot,
        exceptionsPaths: [],
      });
    }),
  );

  it.effect(
    "allows external repo merges from inside a ship-queue workspace while guarding the local repo",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("t3-pr-policy-local-");
        const managedWorkspace = NodePath.join(root, "managed");
        const queueRoot = NodePath.join(root, "empty-queue");
        NodeFS.mkdirSync(managedWorkspace, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(managedWorkspace, ".tree-guard.conf"),
          "ship_repo=managed-app\nship_gh_repo=example-org/managed-app\n",
        );
        const managedProject = makeProject(managedWorkspace, {
          owner: "example-org",
          name: "managed-app",
        });

        const localErr = yield* assertMergeAllowedForRepository(
          managedProject,
          "example-org/managed-app",
          { queueRoot, exceptionsPaths: [] },
        ).pipe(Effect.flip);
        expect(localErr.detail).toContain("example-org/managed-app");

        // Merging an external PR via explicit repository arg is not falsely blocked by the caller workspace's .tree-guard.conf.
        yield* assertMergeAllowedForRepository(managedProject, "other-org/external-repo", {
          queueRoot,
          exceptionsPaths: [],
        });

        // Guards exemption applies against the actual target repository.
        const excPath = NodePath.join(root, "exceptions.json");
        NodeFS.writeFileSync(
          excPath,
          JSON.stringify({ repos: { "example-org/managed-app": { guards: "approved" } } }),
        );
        yield* assertMergeAllowedForRepository(managedProject, "example-org/managed-app", {
          queueRoot,
          exceptionsPaths: [excPath],
        });
      }),
  );

  it.effect(
    "refuses direct merges when a symlink or empty .ship-queue.conf shadows .tree-guard.conf",
    () =>
      Effect.gen(function* () {
        const root = makeTempDir("t3-pr-policy-shadow-");
        const managedWorkspace = NodePath.join(root, "managed");
        const queueRoot = NodePath.join(root, "empty-queue");
        NodeFS.mkdirSync(managedWorkspace, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(managedWorkspace, ".tree-guard.conf"),
          "ship_repo=managed-app\nship_gh_repo=example-org/managed-app\n",
        );
        const managedProject = makeProject(managedWorkspace, {
          owner: "example-org",
          name: "managed-app",
        });

        // A symlink pointing to an empty file at .ship-queue.conf cannot disable the merge guard.
        const emptyTarget = NodePath.join(root, "empty.conf");
        NodeFS.writeFileSync(emptyTarget, "");
        NodeFS.symlinkSync(emptyTarget, NodePath.join(managedWorkspace, ".ship-queue.conf"));
        const symlinkErr = yield* assertMergeAllowedForRepository(
          managedProject,
          "example-org/managed-app",
          { queueRoot, exceptionsPaths: [] },
        ).pipe(Effect.flip);
        expect(symlinkErr.detail).toContain("example-org/managed-app");

        // An empty regular .ship-queue.conf also cannot mask .tree-guard.conf slugs.
        NodeFS.rmSync(NodePath.join(managedWorkspace, ".ship-queue.conf"));
        NodeFS.writeFileSync(NodePath.join(managedWorkspace, ".ship-queue.conf"), "");
        const emptyErr = yield* assertMergeAllowedForRepository(
          managedProject,
          "example-org/managed-app",
          { queueRoot, exceptionsPaths: [] },
        ).pipe(Effect.flip);
        expect(emptyErr.detail).toContain("example-org/managed-app");
      }),
  );
});

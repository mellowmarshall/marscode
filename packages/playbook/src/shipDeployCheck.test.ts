// oxlint-disable effecttsgo/node-builtin-import -- Unit tests for static ship_deploy* enforcement on live hosted fleet apps.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { checkShipDeployDeclaration } from "./shipDeployCheck.ts";

const tmpDirs: string[] = [];

function makeRepo(files: Record<string, string>): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "pb-ship-deploy-"));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = NodePath.join(dir, rel);
    NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
    NodeFS.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0).toReversed()) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("checkShipDeployDeclaration", () => {
  it("fails when live hosted apps exist in fleet-shape.json without ship_deploy* in .tree-guard.conf", () => {
    const dir = makeRepo({
      ".tree-guard.conf": "ship_repo=demo\nship_ci=scripts/ci.sh\nship_merge=scripts/merge.sh\n",
      "fleet-shape.json": JSON.stringify({
        apps: {
          "demo-api": { provider: "fly", environment: "production", status: "integrated" },
          "demo-api-sbx": { provider: "fly", environment: "sandbox" },
          "demo-local": { provider: "compose", environment: "development" },
        },
      }),
    });
    const res = checkShipDeployDeclaration(dir, { file: "fleet-shape.json" });
    expect(res).not.toBeNull();
    expect(res!.status).toBe("FAIL");
    expect(res!.check).toBe("ship-deploy");
    expect(res!.summary).toContain("demo-api");
    expect(res!.summary).toContain("demo-api-sbx");
  });

  it("passes when .tree-guard.conf declares ship_deploy, ship_deploy_test, ship_deploy_prod, or ship_post_merge", () => {
    for (const line of [
      "ship_deploy=scripts/ship/deploy.sh",
      "ship_deploy_test=scripts/ship/ship-steps.sh deploy-test",
      "ship_deploy_prod=scripts/ship/ship-steps.sh deploy-prod",
      "ship_post_merge=scripts/ship/ship-steps.sh post-merge",
    ]) {
      const dir = makeRepo({
        ".tree-guard.conf": `ship_repo=demo\n${line}\n`,
        "fleet-shape.json": JSON.stringify({
          apps: {
            "demo-api": { provider: "fly", environment: "production", status: "integrated" },
          },
        }),
      });
      expect(checkShipDeployDeclaration(dir, { file: "fleet-shape.json" })).toBeNull();
    }
  });

  it("skips non-live statuses, non-hosted providers, and repos without .tree-guard.conf", () => {
    const plannedDir = makeRepo({
      ".tree-guard.conf": "ship_repo=demo\nship_ci=scripts/ci.sh\n",
      "fleet-shape.json": JSON.stringify({
        apps: {
          "future-web": { provider: "fly", status: "planned" },
          "local-api": { provider: "native", status: "defined" },
          "cli-tool": { provider: "local-cli", status: "defined" },
          "old-app": { provider: "cloudflare", status: "retired" },
          "ci-worker": { provider: "ci-hosts" },
          "dev-db": { provider: "compose-local" },
        },
      }),
    });
    expect(checkShipDeployDeclaration(plannedDir, { file: "fleet-shape.json" })).toBeNull();

    const noConfDir = makeRepo({
      "fleet-shape.json": JSON.stringify({
        apps: { "demo-api": { provider: "fly", status: "integrated" } },
      }),
    });
    expect(checkShipDeployDeclaration(noConfDir, { file: "fleet-shape.json" })).toBeNull();
  });

  it("honors existing contracts.fleet.exceptions entries for ship-deploy:<app> and ship-deploy:*", () => {
    const dir = makeRepo({
      ".tree-guard.conf": "ship_repo=demo\nship_ci=scripts/ci.sh\n",
      "deploy/fleet-shape.json": JSON.stringify({
        apps: {
          "docs-site": { provider: "cloudflare", status: "integrated" },
          "preview-api": { provider: "fly" },
        },
      }),
    });

    // Exempting only one app still fails on the remaining app.
    const partial = checkShipDeployDeclaration(dir, {
      file: "deploy/fleet-shape.json",
      exceptions: [
        { subject: "ship-deploy:docs-site", reason: "CF Pages Git deploy", issue: "#1" },
      ],
    });
    expect(partial?.status).toBe("FAIL");
    expect(partial?.summary).toContain("preview-api");
    expect(partial?.summary).not.toContain("docs-site");

    // Exempting both apps or using wildcard passes cleanly.
    expect(
      checkShipDeployDeclaration(dir, {
        file: "deploy/fleet-shape.json",
        exceptions: [
          { subject: "ship-deploy:docs-site", reason: "CF Pages Git deploy", issue: "#1" },
          { subject: "ship-deploy:preview-api", reason: "manual external deploy", issue: "#2" },
        ],
      }),
    ).toBeNull();
    expect(
      checkShipDeployDeclaration(dir, {
        file: "deploy/fleet-shape.json",
        exceptions: [{ subject: "ship-deploy:*", reason: "external CD pipeline", issue: "#3" }],
      }),
    ).toBeNull();
  });
});

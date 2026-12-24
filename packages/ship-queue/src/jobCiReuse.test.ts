// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- intentional boundary outside Effect runtime
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { ciOutputPath } from "./ciSteps.ts";
import { parseShipDeclaration } from "./declaration.ts";
import { CI_REUSE_TTL_S, ciPassRecordPath, recordJobCiPass, reuseJobCiPass } from "./jobCiReuse.ts";
import { jobBodyPath, readJob, readLog, registerWatcher } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { submitJob } from "./submit.ts";
import type { RemoteCommandRunner } from "./sshExec.ts";
import { fixtureCleanups, makeFixture, SELF, sh } from "./testing/shipStepsFixture.ts";
import type { ProcessRunner, ShipQueueDeps } from "./types.ts";
import { runJob } from "./worker.ts";

afterEach(() => {
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
});

async function submitWithBody(
  deps: ShipQueueDeps,
  wt: string,
  branch: string,
  body: string,
  identity: { readonly session?: string; readonly thread?: string } = {},
): Promise<string> {
  const res = await submitJob(deps, {
    worktree: wt,
    branch,
    title: `ship ${branch}`,
    body,
    identity,
  });
  if (!res.ok) throw new Error(`submit refused: ${res.reason}`);
  registerWatcher(deps.root, res.id, SELF);
  return res.id;
}

describe("identical-diff ship_ci resubmit reuse", () => {
  it("reuses a prior passing local ship_ci on identical resubmit after pr_create failure and restores ci-output.txt", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/781-local-reuse", { "a.txt": "v1\n" });

    let failCreate = true;
    const deps: ShipQueueDeps = {
      ...fx.deps,
      forge: {
        ...fx.deps.forge,
        createPullRequest: async (input) => {
          if (failCreate) {
            throw new Error(
              "gh pr create failed: GraphQL: Something went wrong while executing your query",
            );
          }
          return fx.deps.forge.createPullRequest(input);
        },
      },
    };

    const id1 = await submitWithBody(deps, wt, "feat/781-local-reuse", "Closes #781\n", {
      session: "11111111-1111-1111-1111-111111111111",
    });
    expect(await runJob(deps, id1)).toBe("ended");
    expect(readJob(fx.root, id1)).toMatchObject({ state: "failed", reason: "pr_create" });
    expect(fx.ciRuns()).toBe(1);
    expect(readLog(fx.root, id1)).toContain(`ci-reuse: recorded ship_ci from job ${id1}`);

    failCreate = false;
    const id2 = await submitWithBody(deps, wt, "feat/781-local-reuse", "Closes #781\n", {
      session: "22222222-2222-2222-2222-222222222222",
    });
    expect(await runJob(deps, id2)).toBe("ended");
    expect(readJob(fx.root, id2)).toMatchObject({ state: "done" });
    expect(fx.ciRuns()).toBe(1);
    expect(readLog(fx.root, id2)).toContain(`ci-reuse: reused ship_ci from job ${id1} (host local`);
    const reusedOut = NodeFS.readFileSync(ciOutputPath(fx.root, id2), "utf8");
    expect(reusedOut).toContain("ci: 42 tests passed");
    expect(fx.reviews).toHaveLength(2);
    expect(fx.reviews[1]!.ciOutput).toBe(reusedOut);
  });

  it("reuses a prior passing remote ship_ci with verified remote proof without ship_pass_record=ci", async () => {
    const fx = makeFixture();
    const home = NodePath.join(fx.tmp, "ci-home");
    const hostClone = NodePath.join(home, "Dev", "sample-repo");
    NodeFS.mkdirSync(NodePath.dirname(hostClone), { recursive: true });
    sh(fx.tmp, [
      "clone",
      "-q",
      NodePath.join(fx.tmp, "remotes", "acme-fixture", "sample-repo.git"),
      hostClone,
    ]);

    let remoteCalls = 0;
    const runRemote: RemoteCommandRunner = (_alias, script, options = {}) => {
      remoteCalls += 1;
      return nodeProcessRunner({
        command: "bash",
        args: ["-c", script],
        cwd: home,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        replaceEnv: true,
        stdin: options.stdin,
      });
    };
    const run: ProcessRunner = (input) =>
      nodeProcessRunner({
        ...input,
        args: input.args.map((a) => a.replace(/^ssh:\/\/ci-1(?=\/)/, "")),
      });

    let failCreate = true;
    const deps: ShipQueueDeps = {
      ...fx.deps,
      run,
      runRemote,
      ciPlacer: async () => ({
        kind: "remote",
        host: { name: "ci-1", ssh: "ci-1", role: "ci", data_root: NodePath.join(home, "data") },
        note: "ci host ci-1: room",
      }),
      forge: {
        ...fx.deps.forge,
        createPullRequest: async (input) => {
          if (failCreate) throw new Error("gh pr create failed: HTTP 502: Bad Gateway");
          return fx.deps.forge.createPullRequest(input);
        },
      },
    };

    const wt = fx.worktree("feat/781-remote-reuse", { "r.txt": "remote\n" });
    const id1 = await submitWithBody(deps, wt, "feat/781-remote-reuse", "Closes #781\n");
    expect(await runJob(deps, id1)).toBe("ended");
    expect(readJob(fx.root, id1)).toMatchObject({ state: "failed", reason: "pr_create" });
    expect(readJob(fx.root, id1)?.steps?.map((s) => [s.name, s.host, s.exit])).toEqual([
      ["ship_body_check", "local", 0],
      ["ship_install", "ci-1", 0],
      ["ship_ci", "ci-1", 0],
    ]);
    const callsAfterFirst = remoteCalls;
    expect(callsAfterFirst).toBeGreaterThan(0);
    expect(readLog(fx.root, id1)).toContain(
      `ci-reuse: recorded ship_ci from job ${id1} (host ci-1`,
    );

    failCreate = false;
    const id2 = await submitWithBody(deps, wt, "feat/781-remote-reuse", "Closes #781\n");
    expect(await runJob(deps, id2)).toBe("ended");
    expect(readJob(fx.root, id2)).toMatchObject({ state: "done" });
    expect(remoteCalls).toBe(callsAfterFirst);
    expect(readJob(fx.root, id2)?.steps?.map((s) => [s.name, s.host, s.exit])).toEqual([
      ["ship_body_check", "local", 0],
    ]);
    expect(readLog(fx.root, id2)).toContain(`ci-reuse: reused ship_ci from job ${id1} (host ci-1`);
    expect(fx.reviews[1]!.ciOutput).toContain("=== ship_ci (host ci-1, exit 0");
  });

  it("does not reuse when the PR body changes and logs the reason", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/781-body-change", { "b.txt": "v1\n" });

    let failCreate = true;
    const deps: ShipQueueDeps = {
      ...fx.deps,
      forge: {
        ...fx.deps.forge,
        createPullRequest: async (input) => {
          if (failCreate) throw new Error("gh pr create failed: HTTP 500");
          return fx.deps.forge.createPullRequest(input);
        },
      },
    };

    const id1 = await submitWithBody(deps, wt, "feat/781-body-change", "Closes #781\n");
    expect(await runJob(deps, id1)).toBe("ended");
    expect(fx.ciRuns()).toBe(1);

    failCreate = false;
    const id2 = await submitWithBody(
      deps,
      wt,
      "feat/781-body-change",
      "Closes #781\n\nUpdated body summary.\n",
    );
    expect(await runJob(deps, id2)).toBe("ended");
    expect(readJob(fx.root, id2)).toMatchObject({ state: "done" });
    expect(fx.ciRuns()).toBe(2);
    expect(readLog(fx.root, id2)).toContain(
      `ci-reuse: skipped (PR body or step scripts changed since job ${id1})`,
    );
  });

  it("does not reuse when main moves before resubmit", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/781-base-moved", { "m.txt": "v1\n" });

    let failCreate = true;
    const deps: ShipQueueDeps = {
      ...fx.deps,
      forge: {
        ...fx.deps.forge,
        createPullRequest: async (input) => {
          if (failCreate) throw new Error("gh pr create failed: HTTP 500");
          return fx.deps.forge.createPullRequest(input);
        },
      },
    };

    const id1 = await submitWithBody(deps, wt, "feat/781-base-moved", "Closes #781\n");
    expect(await runJob(deps, id1)).toBe("ended");
    expect(fx.ciRuns()).toBe(1);

    NodeFS.writeFileSync(NodePath.join(fx.primary, "upstream.txt"), "new main\n");
    sh(fx.primary, ["add", "upstream.txt"]);
    sh(fx.primary, ["commit", "-q", "-m", "advance main"]);
    sh(fx.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);

    failCreate = false;
    const id2 = await submitWithBody(deps, wt, "feat/781-base-moved", "Closes #781\n");
    expect(await runJob(deps, id2)).toBe("ended");
    expect(readJob(fx.root, id2)).toMatchObject({ state: "done" });
    expect(fx.ciRuns()).toBe(2);
    expect(readLog(fx.root, id2)).toContain("ci-reuse: none (no prior passing ship_ci");
  });

  it("records and reuses passing remote ship_ci with declared secrets when sent, and refuses to record when missing", async () => {
    const fx = makeFixture({ declaration: "ship_ci_secret=HCLOUD_TOKEN\n" });
    const home = NodePath.join(fx.tmp, "ci-secret-home");
    const hostClone = NodePath.join(home, "Dev", "sample-repo");
    NodeFS.mkdirSync(NodePath.dirname(hostClone), { recursive: true });
    sh(fx.tmp, [
      "clone",
      "-q",
      NodePath.join(fx.tmp, "remotes", "acme-fixture", "sample-repo.git"),
      hostClone,
    ]);

    const runRemote: RemoteCommandRunner = (_alias, script, options = {}) =>
      nodeProcessRunner({
        command: "bash",
        args: ["-c", script],
        cwd: home,
        env: { HOME: home, PATH: process.env.PATH ?? "" },
        replaceEnv: true,
        stdin: options.stdin,
      });
    const run: ProcessRunner = (input) =>
      nodeProcessRunner({
        ...input,
        args: input.args.map((a) => a.replace(/^ssh:\/\/ci-1(?=\/)/, "")),
      });

    let failCreate = true;
    const deps: ShipQueueDeps = {
      ...fx.deps,
      run,
      runRemote,
      ciPlacer: async () => ({
        kind: "remote",
        host: {
          name: "ci-1",
          ssh: "ci-1",
          role: "ci",
          data_root: NodePath.join(home, "data"),
        },
        note: "ci host ci-1: room",
      }),
      forge: {
        ...fx.deps.forge,
        createPullRequest: async (input) => {
          if (failCreate) throw new Error("gh pr create failed: HTTP 500");
          return fx.deps.forge.createPullRequest(input);
        },
      },
    };

    const prevToken = process.env.HCLOUD_TOKEN;
    try {
      delete process.env.HCLOUD_TOKEN;
      const wtMissing = fx.worktree("feat/781-secrets-missing", { "sm.txt": "s\n" });
      const idMiss = await submitWithBody(
        deps,
        wtMissing,
        "feat/781-secrets-missing",
        "Closes #781\n",
      );
      expect(await runJob(deps, idMiss)).toBe("ended");
      expect(readLog(fx.root, idMiss)).toContain(
        "ci-reuse: not recorded (one or more declared secrets or Doppler tokens were not sent)",
      );

      process.env.HCLOUD_TOKEN = "test-secret-value";
      const wt = fx.worktree("feat/781-secrets", { "s.txt": "s\n" });
      const id1 = await submitWithBody(deps, wt, "feat/781-secrets", "Closes #781\n");
      expect(await runJob(deps, id1)).toBe("ended");
      expect(readLog(fx.root, id1)).toContain(`ci-reuse: recorded ship_ci from job ${id1}`);

      failCreate = false;
      const id2 = await submitWithBody(deps, wt, "feat/781-secrets", "Closes #781\n");
      expect(await runJob(deps, id2)).toBe("ended");
      expect(readJob(fx.root, id2)).toMatchObject({ state: "done" });
      expect(readLog(fx.root, id2)).toContain(`ci-reuse: reused ship_ci from job ${id1}`);
    } finally {
      if (prevToken === undefined) delete process.env.HCLOUD_TOKEN;
      else process.env.HCLOUD_TOKEN = prevToken;
    }
  });

  it("refuses to record when CI prints pass-record: incomplete or leaves untracked files", async () => {
    const fx = makeFixture();

    const wtIncomplete = fx.worktree("feat/781-incomplete", {
      "scripts/ship/steps.sh": NodeFS.readFileSync(
        NodePath.join(fx.primary, "scripts", "ship", "steps.sh"),
        "utf8",
      ).replace(
        'echo "ci: 42 tests passed',
        'echo "pass-record: incomplete"\necho "ci: 42 tests passed',
      ),
    });
    let failCreate = true;
    const deps: ShipQueueDeps = {
      ...fx.deps,
      forge: {
        ...fx.deps.forge,
        createPullRequest: async (input) => {
          if (failCreate) throw new Error("gh pr create failed: HTTP 500");
          return fx.deps.forge.createPullRequest(input);
        },
      },
    };
    const id1 = await submitWithBody(deps, wtIncomplete, "feat/781-incomplete", "Closes #781\n");
    expect(await runJob(deps, id1)).toBe("ended");
    expect(readLog(fx.root, id1)).toContain(
      "ci-reuse: not recorded (the step printed 'pass-record: incomplete')",
    );

    const wtDirty = fx.worktree("feat/781-dirty", {
      "scripts/ship/steps.sh": NodeFS.readFileSync(
        NodePath.join(fx.primary, "scripts", "ship", "steps.sh"),
        "utf8",
      ).replace('echo "ci: 42 tests passed', 'echo stray > stray.txt\necho "ci: 42 tests passed'),
    });
    const id2 = await submitWithBody(deps, wtDirty, "feat/781-dirty", "Closes #781\n");
    expect(await runJob(deps, id2)).toBe("ended");
    expect(readLog(fx.root, id2)).toContain(
      "ci-reuse: not recorded (the run left uncommitted files outside the excluded paths)",
    );
  });

  it("enforces remote proof, approval context, TTL, manifest, exceptions, and ci-output integrity", async () => {
    const fx = makeFixture();
    const manifestPath = NodePath.join(fx.tmp, "ci-hosts.json");
    const excHome = NodePath.join(fx.tmp, "exc-home");
    const excFile = NodePath.join(excHome, ".local", "lib", "exceptions.json");
    NodeFS.mkdirSync(NodePath.dirname(excFile), { recursive: true });
    NodeFS.writeFileSync(excFile, JSON.stringify({ rules: [] }), { mode: 0o600 });

    const hostName = NodeOS.hostname().split(".")[0]!;
    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: hostName, ssh: null, role: "ci", data_root: NodePath.join(fx.tmp, "d") }],
        toolchain: { node: { version: ">=20", probe: "node -v", install: null, base: true } },
      }),
    );

    let nowMs = Date.UTC(2026, 5, 1, 0, 0, 0);
    const deps: ShipQueueDeps = {
      ...fx.deps,
      clock: { now: () => new Date(nowMs).toISOString() },
    };

    const wt = fx.worktree("feat/781-provenance", { "p.txt": "p\n" });
    const onto = sh(fx.primary, ["rev-parse", "origin/main"]);
    const rev = sh(wt, ["rev-parse", "HEAD"]);
    const decl = parseShipDeclaration(
      NodeFS.readFileSync(NodePath.join(wt, ".tree-guard.conf"), "utf8"),
    );

    const id1 = await submitWithBody(deps, wt, "feat/781-provenance", "Closes #781\n");
    const job1 = readJob(fx.root, id1)!;
    const out1 = ciOutputPath(fx.root, id1);
    NodeFS.writeFileSync(out1, "=== ship_ci (host ci-1, exit 0, 1.0s) ===\nall ok\n", {
      mode: 0o600,
    });

    const baseRecordInput = {
      deps,
      job: job1,
      decl,
      ctx: { ownerApproved: true, approvedGates: ["infra"], verifiedOpenIssues: [] },
      onto,
      rev,
      bodyFile: jobBodyPath(fx.root, id1),
      outputFile: out1,
      host: "ci-1",
      ranRemote: true,
      output: "all ok\n",
      manifestPath,
      exceptionsHomeDir: excHome,
    };
    await recordJobCiPass(baseRecordInput);
    await recordJobCiPass({
      ...baseRecordInput,
      remoteProof: { head: "0".repeat(40), clean: true, tools: {} },
    });
    await recordJobCiPass({
      ...baseRecordInput,
      remoteProof: { head: rev, clean: false, tools: {} },
    });
    expect(NodeFS.existsSync(ciPassRecordPath(fx.root, job1.repo, rev))).toBe(false);

    await recordJobCiPass({
      ...baseRecordInput,
      remoteProof: { head: rev, clean: true, tools: {} },
    });
    expect(NodeFS.existsSync(ciPassRecordPath(fx.root, job1.repo, rev))).toBe(true);

    const id2 = await submitWithBody(deps, wt, "feat/781-provenance-2", "Closes #781\n").catch(
      async () => {
        const wt2 = fx.worktree("feat/781-provenance-check", { "x.txt": "x\n" });
        return submitWithBody(deps, wt2, "feat/781-provenance-check", "Closes #781\n");
      },
    );
    const job2 = { ...readJob(fx.root, id2)!, worktree: wt, repo: job1.repo };
    const out2 = ciOutputPath(fx.root, id2);
    const baseReuseInput = {
      deps,
      job: job2,
      decl,
      ctx: { ownerApproved: true, approvedGates: ["infra"], verifiedOpenIssues: [] },
      onto,
      rev,
      bodyFile: jobBodyPath(fx.root, id2),
      outputFile: out2,
      manifestPath,
      exceptionsHomeDir: excHome,
    };

    expect(await reuseJobCiPass({ ...baseReuseInput, onto: "a".repeat(40) })).toBe(false);
    expect(readLog(fx.root, id2)).toContain(`base commit changed since job ${id1}`);

    expect(
      await reuseJobCiPass({
        ...baseReuseInput,
        ctx: { ownerApproved: false, approvedGates: [], verifiedOpenIssues: [] },
      }),
    ).toBe(false);
    expect(readLog(fx.root, id2)).toContain(
      `approval or verified-issue context changed since job ${id1}`,
    );

    expect(await reuseJobCiPass(baseReuseInput)).toBe(true);
    expect(NodeFS.readFileSync(out2, "utf8")).toContain("all ok");

    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: hostName, ssh: null, role: "ci", data_root: NodePath.join(fx.tmp, "d") }],
        toolchain: { node: { version: ">=22", probe: "node -v", install: null, base: true } },
      }),
    );
    expect(await reuseJobCiPass(baseReuseInput)).toBe(false);
    expect(readLog(fx.root, id2)).toContain(`ci-hosts.json changed since job ${id1}`);

    NodeFS.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 1,
        hosts: [{ name: hostName, ssh: null, role: "ci", data_root: NodePath.join(fx.tmp, "d") }],
        toolchain: { node: { version: ">=20", probe: "node -v", install: null, base: true } },
      }),
    );
    NodeFS.writeFileSync(excFile, JSON.stringify({ rules: ["changed"] }), { mode: 0o600 });
    expect(await reuseJobCiPass(baseReuseInput)).toBe(false);
    expect(readLog(fx.root, id2)).toContain(`exceptions.json changed since job ${id1}`);

    NodeFS.writeFileSync(excFile, JSON.stringify({ rules: [] }), { mode: 0o600 });
    NodeFS.writeFileSync(out1, "tampered output\n", { mode: 0o600 });
    expect(await reuseJobCiPass(baseReuseInput)).toBe(false);
    expect(readLog(fx.root, id2)).toContain(
      `prior CI output from job ${id1} is missing or modified`,
    );

    NodeFS.writeFileSync(out1, "=== ship_ci (host ci-1, exit 0, 1.0s) ===\nall ok\n", {
      mode: 0o600,
    });
    nowMs += (CI_REUSE_TTL_S + 1) * 1000;
    expect(await reuseJobCiPass(baseReuseInput)).toBe(false);
    expect(readLog(fx.root, id2)).toContain(`prior pass from job ${id1} is older than 24h`);
  });

  it("does not bypass pass-record: complete attestation when ship_pass_record=ci is declared", async () => {
    const fx = makeFixture({ declaration: "ship_pass_record=ci\n" });
    const wt = fx.worktree("feat/781-optin-pass", { "o.txt": "o\n" });

    let failCreate = true;
    const deps: ShipQueueDeps = {
      ...fx.deps,
      forge: {
        ...fx.deps.forge,
        createPullRequest: async (input) => {
          if (failCreate) throw new Error("gh pr create failed: HTTP 500");
          return fx.deps.forge.createPullRequest(input);
        },
      },
    };

    const id1 = await submitWithBody(deps, wt, "feat/781-optin-pass", "Closes #781\n");
    expect(await runJob(deps, id1)).toBe("ended");
    expect(readLog(fx.root, id1)).toContain(
      "pass-record ci: not recorded (the step did not say 'pass-record: complete')",
    );
    expect(NodeFS.existsSync(NodePath.join(fx.root, "ci-passes"))).toBe(false);

    failCreate = false;
    const id2 = await submitWithBody(deps, wt, "feat/781-optin-pass", "Closes #781\n");
    expect(await runJob(deps, id2)).toBe("ended");
    expect(fx.ciRuns()).toBe(2);
  });

  it("handles disk write errors in recordJobCiPass and reuseJobCiPass without failing the job", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/781-disk-err", { "d.txt": "d\n" });
    const onto = sh(fx.primary, ["rev-parse", "origin/main"]);
    const rev = sh(wt, ["rev-parse", "HEAD"]);
    const decl = parseShipDeclaration(
      NodeFS.readFileSync(NodePath.join(wt, ".tree-guard.conf"), "utf8"),
    );

    const id1 = await submitWithBody(fx.deps, wt, "feat/781-disk-err", "Closes #781\n");
    const job1 = readJob(fx.root, id1)!;
    const out1 = ciOutputPath(fx.root, id1);
    NodeFS.writeFileSync(out1, "=== ship_ci (host local, exit 0, 1.0s) ===\nall ok\n", {
      mode: 0o600,
    });

    const blocker = NodePath.join(fx.root, "ci-passes");
    NodeFS.writeFileSync(blocker, "not-a-dir\n");
    await expect(
      recordJobCiPass({
        deps: fx.deps,
        job: job1,
        decl,
        ctx: { ownerApproved: false, approvedGates: [], verifiedOpenIssues: [] },
        onto,
        rev,
        bodyFile: jobBodyPath(fx.root, id1),
        outputFile: out1,
        host: "local",
        ranRemote: false,
        output: "all ok\n",
      }),
    ).resolves.toBeUndefined();
    expect(readLog(fx.root, id1)).toContain("ci-reuse: not recorded (cannot write pass record)");

    NodeFS.rmSync(blocker, { force: true });
    await recordJobCiPass({
      deps: fx.deps,
      job: job1,
      decl,
      ctx: { ownerApproved: false, approvedGates: [], verifiedOpenIssues: [] },
      onto,
      rev,
      bodyFile: jobBodyPath(fx.root, id1),
      outputFile: out1,
      host: "local",
      ranRemote: false,
      output: "all ok\n",
    });

    const wt2 = fx.worktree("feat/781-disk-err-2", { "d2.txt": "d2\n" });
    const id2 = await submitWithBody(fx.deps, wt2, "feat/781-disk-err-2", "Closes #781\n");
    const job2 = { ...readJob(fx.root, id2)!, worktree: wt, repo: job1.repo };
    const blockedParent = NodePath.join(fx.tmp, "blocked-parent");
    NodeFS.writeFileSync(blockedParent, "file\n");
    const unwritableOut = NodePath.join(blockedParent, "ci-output.txt");
    expect(
      await reuseJobCiPass({
        deps: fx.deps,
        job: job2,
        decl,
        ctx: { ownerApproved: false, approvedGates: [], verifiedOpenIssues: [] },
        onto,
        rev,
        bodyFile: jobBodyPath(fx.root, id2),
        outputFile: unwritableOut,
      }),
    ).toBe(false);
    expect(readLog(fx.root, id2)).toContain("ci-reuse: skipped (cannot restore prior CI output)");
  });
});

// oxlint-disable effecttsgo/node-builtin-import -- The repo's declared house stages (ship_secret_scan, tracked-junk with ship_junk_allow) over real temporary git repositories.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { readJob, readLog } from "./jobStore.ts";
import { houseTrackedJunk } from "./junkGate.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { submitJob } from "./submit.ts";
import { fixtureCleanups, makeFixture, sh } from "./testing/shipStepsFixture.ts";
import { runJob } from "./worker.ts";

afterEach(() => {
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
});

/** The repo's own secret scan: records its arguments and the job's names, fails on the branch's `leak.txt`. */
const SCAN_SCRIPT = `#!/usr/bin/env bash
echo "scan args: $* onto=$SHIP_QUEUE_ONTO tip=$SHIP_QUEUE_TIP job=$SHIP_QUEUE_JOB" >> "$SHIP_QUEUE_STATE/scan-calls"
if [ -f leak.txt ]; then echo "repo scan: leak.txt holds a key"; exit 2; fi
echo "repo scan: clean"
`;

function addToBase(fx: ReturnType<typeof makeFixture>, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    const path = NodePath.join(fx.primary, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, text);
  }
  sh(fx.primary, ["add", "-A"]);
  sh(fx.primary, ["commit", "-q", "-m", "base: add files"]);
  sh(fx.primary, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
}

describe("declared ship_secret_scan", () => {
  it("runs the base's script with BASE TIP after the host's scan and stops the job when it fails", async () => {
    const fx = makeFixture({ declaration: "ship_secret_scan=scripts/ship/scan.sh\n" });
    addToBase(fx, { "scripts/ship/scan.sh": SCAN_SCRIPT });
    const wt = fx.worktree("feat/scan-red", { "leak.txt": "key\n" });
    const id = await fx.submit(wt, "feat/scan-red");

    expect(await runJob(fx.deps, id)).toBe("ended");
    const job = readJob(fx.root, id)!;
    expect(job).toMatchObject({ state: "failed", reason: "house stage=secret-scan" });
    expect(readLog(fx.root, id)).toContain("repo scan: leak.txt holds a key");
    const onto = job.rebased_onto!;
    const tip = sh(wt, ["rev-parse", "HEAD"]);
    expect(NodeFS.readFileSync(fx.stateFile("scan-calls"), "utf8")).toBe(
      `scan args: ${onto} ${tip} onto=${onto} tip=${tip} job=${id}\n`,
    );
    expect(fx.prs.size).toBe(0);
  });

  it("runs the base's script even when the branch rewrites it, and ships when it passes", async () => {
    const fx = makeFixture({ declaration: "ship_secret_scan=scripts/ship/scan.sh\n" });
    addToBase(fx, { "scripts/ship/scan.sh": SCAN_SCRIPT });
    const wt = fx.worktree("feat/scan-green", { "ok.txt": "ok\n" });
    NodeFS.writeFileSync(NodePath.join(wt, "scripts", "ship", "scan.sh"), "exit 0\n");
    sh(wt, ["commit", "-q", "-am", "rewrite the scan"]);
    const id = await fx.submit(wt, "feat/scan-green");

    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    expect(readLog(fx.root, id)).toContain("repo scan: clean");
    expect(NodeFS.readFileSync(fx.stateFile("scan-calls"), "utf8").split("\n")).toHaveLength(2);
  });
});

describe("house tracked-junk", () => {
  it("stops a job that adds a file the tracked .gitignore ignores", async () => {
    const fx = makeFixture();
    addToBase(fx, { ".gitignore": "*.log\n" });
    const wt = fx.worktree("feat/junk-red", { "a.txt": "a\n" });
    NodeFS.writeFileSync(NodePath.join(wt, "debug.log"), "noise\n");
    sh(wt, ["add", "-f", "debug.log"]);
    sh(wt, ["commit", "-q", "-m", "add a log"]);
    const id = await fx.submit(wt, "feat/junk-red");

    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({
      state: "failed",
      reason: "house stage=tracked-junk",
    });
    expect(readLog(fx.root, id)).toContain(
      "house tracked-junk: debug.log matches .gitignore; drop it from the commits (git rm --cached)",
    );
  });

  it("lets through what a ship_junk_allow entry matches", async () => {
    const fx = makeFixture({
      declaration: "ship_junk_allow=^shots/.*\\.log$ -- requested screenshots logs\n",
    });
    addToBase(fx, { ".gitignore": "*.log\n" });
    const wt = fx.worktree("feat/junk-allow", { "a.txt": "a\n" });
    NodeFS.mkdirSync(NodePath.join(wt, "shots"));
    NodeFS.writeFileSync(NodePath.join(wt, "shots", "run.log"), "ok\n");
    sh(wt, ["add", "-f", "shots/run.log"]);
    sh(wt, ["commit", "-q", "-m", "add a requested log"]);
    const id = await fx.submit(wt, "feat/junk-allow");

    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)?.state).toBe("done");
    expect(readLog(fx.root, id)).toContain("house tracked-junk: no ignored file or plan added");
  });

  it("refuses working plans in any case, counts past ten, and ignores the host's own excludes", async () => {
    const fx = makeFixture();
    addToBase(fx, { ".gitignore": "*.tmp\n" });
    const wt = fx.worktree("feat/junk-many", { "Plan-Rollout.md": "plan\n" });
    // The host's own exclude never decides.
    const commonDir = sh(wt, ["rev-parse", "--git-common-dir"]);
    NodeFS.writeFileSync(
      NodePath.join(NodePath.resolve(wt, commonDir), "info", "exclude"),
      "*.md\n",
    );
    for (let i = 0; i < 11; i++) NodeFS.writeFileSync(NodePath.join(wt, `f${i}.tmp`), "x\n");
    sh(wt, ["add", "-f", "-A"]);
    sh(wt, ["commit", "-q", "-m", "junk"]);
    const base = sh(wt, ["rev-parse", "origin/main"]);
    const verdict = await houseTrackedJunk(nodeProcessRunner, wt, base, "HEAD", []);
    expect(verdict.ok).toBe(false);
    const lines = verdict.output.split("\n");
    expect(lines).toContain(
      "house tracked-junk: Plan-Rollout.md is a working plan; plans stay untracked; drop it from the commits (git rm --cached)",
    );
    expect(lines.filter((l) => l.includes("drop it from the commits"))).toHaveLength(10);
    expect(lines.at(-1)).toBe("house tracked-junk: and 2 more");
  });

  it("does not count a file the base already tracks", async () => {
    const fx = makeFixture();
    addToBase(fx, { "old.log": "kept\n" });
    addToBase(fx, { ".gitignore": "*.log\n" });
    const wt = fx.worktree("feat/junk-old", { "old.log": "changed\n" });
    const base = sh(wt, ["rev-parse", "origin/main"]);
    const verdict = await houseTrackedJunk(nodeProcessRunner, wt, base, "HEAD", []);
    expect(verdict).toEqual({
      ok: true,
      output: `house tracked-junk: no ignored file or plan added in ${base}..HEAD`,
    });
  });
});

describe("ship_junk_allow with no reason", () => {
  it("refuses the submit, naming the entry", async () => {
    const fx = makeFixture({ declaration: "ship_junk_allow=^shots/ -- short\n" });
    const wt = fx.worktree("feat/junk-bad", { "a.txt": "a\n" });
    const res = await submitJob(fx.deps, {
      worktree: wt,
      branch: "feat/junk-bad",
      title: "t",
      body: "Closes #1\n",
      identity: {},
    });
    expect(res).toEqual({
      ok: false,
      reason:
        ".tree-guard.conf on origin/main names ship_junk_allow with no reason: ^shots/ -- short; write each as ship_junk_allow=REGEX -- WHY (10 or more characters: an exception carries its why)",
    });
  });

  it("stops a queued job when its base gains such an entry", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/junk-bad-later", { "a.txt": "a\n" });
    const id = await fx.submit(wt, "feat/junk-bad-later");
    const conf = NodeFS.readFileSync(NodePath.join(fx.primary, ".tree-guard.conf"), "utf8");
    addToBase(fx, { ".tree-guard.conf": `${conf}ship_junk_allow=^x/\n` });

    expect(await runJob(fx.deps, id)).toBe("ended");
    expect(readJob(fx.root, id)).toMatchObject({ state: "failed", reason: "declaration" });
    expect(readLog(fx.root, id)).toContain("names ship_junk_allow with no reason: ^x/");
  });
});

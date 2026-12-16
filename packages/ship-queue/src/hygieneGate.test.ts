// oxlint-disable effecttsgo/node-builtin-import -- Hygiene gate tests over real temporary git repositories with a stubbed gh.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { postOverrideComment } from "./challengeGate.ts";
import { scannerCommentHygieneGate, scannerHygieneGate } from "./hygieneGate.ts";
import { jobDir, jobEvidenceDir, jobReviewPath, readLog } from "./jobStore.ts";
import { nodeProcessRunner } from "./nodeProcess.ts";
import { postReviewComment } from "./prFlow.ts";
import { adversarialReviewPath, postAdversarialReview } from "./submitReview.ts";
import type {
  HygieneGate,
  JobRecord,
  ProcessInput,
  ProcessRunner,
  ShipQueueDeps,
} from "./types.ts";

const NOREPLY = "12345+octo-dev@users.noreply.github.com";
const JOB = "1042";

let tmp: string;
let repo: string;
let base: string;
let denyFile: string;
let ghCalls: string[];

function git(args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args],
    {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Octo Dev",
        GIT_AUTHOR_EMAIL: NOREPLY,
        GIT_COMMITTER_NAME: "Octo Dev",
        GIT_COMMITTER_EMAIL: NOREPLY,
      },
    },
  );
  if (res.status !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr}`);
  return res.stdout.trim();
}

function commitFile(file: string, text: string): void {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(repo, file), text);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", `add ${file}`]);
}

/** Real git; `gh` answers `visibility` (or fails), and the host guard reports a text guard. */
function runner(visibility: string | null): ProcessRunner {
  return async (input: ProcessInput) => {
    if (input.command === "gh") {
      ghCalls.push(input.args.join(" "));
      return visibility === null
        ? { exitCode: 1, stdout: "", stderr: "HTTP 502" }
        : { exitCode: 0, stdout: `${visibility}\n`, stderr: "" };
    }
    if (input.command === "marscode-host-guard") {
      return { exitCode: 0, stdout: "text-guard\n", stderr: "" };
    }
    return nodeProcessRunner(input);
  };
}

function gate(
  visibility: string | null,
  env?: Record<string, string>,
  exceptionsPaths?: ReadonlyArray<string>,
): HygieneGate {
  return scannerHygieneGate(
    runner(visibility),
    env ?? { MARSCODE_HYGIENE_DENYLIST: denyFile, HOME: "/home/dev" },
    { allowEnvOverride: true, ...(exceptionsPaths ? { exceptionsPaths } : {}) },
  );
}

function input(title = "feat: add notes", body = "Closes #3\n") {
  const bodyFile = NodePath.join(tmp, "body.md");
  NodeFS.writeFileSync(bodyFile, body);
  return {
    jobId: JOB,
    queueRoot: NodePath.join(tmp, "queue"),
    worktree: repo,
    repo: "acme-fixture/fallback",
    baseSha: base,
    title,
    bodyFile,
  };
}

beforeEach(() => {
  tmp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sq-hygiene-")));
  repo = NodePath.join(tmp, "repo");
  NodeFS.mkdirSync(repo);
  ghCalls = [];
  git(["init", "-q", "-b", "main"]);
  commitFile(
    ".gitignore",
    ".env*\n/plans/\n.claude/settings.local.json\n/fleet-shape.json\n/ci-hosts.json\n",
  );
  commitFile(".tree-guard.conf", "ship_gh_repo=acme-fixture/sample-repo\n");
  base = git(["rev-parse", "HEAD"]);
  denyFile = NodePath.join(tmp, "deny");
  NodeFS.writeFileSync(denyFile, "@class host-names\nwidget-box-\\d+\n", { mode: 0o600 });
});

function writePrivateRepoDenylist(): string {
  const path = NodePath.join(tmp, "deny-private-repos");
  NodeFS.writeFileSync(
    path,
    [
      "@class host-names",
      "widget-box-\\d+",
      "@class private-repos",
      "acme-fixture/(?!public-app\\b)[a-z0-9._-]+",
      "\\bsample-repo\\b",
      "\\bother-private\\b",
    ].join("\n"),
    { mode: 0o600 },
  );
  return path;
}

function writeExceptionsFile(doc: unknown): string {
  const excPath = NodePath.join(tmp, "exceptions.json");
  NodeFS.writeFileSync(excPath, JSON.stringify(doc), "utf8");
  return excPath;
}

afterEach(() => {
  NodeFS.rmSync(tmp, { recursive: true, force: true });
});

describe("scannerHygieneGate", () => {
  it("skips a private repo with one log line, asks gh once per job, and needs no denylist", async () => {
    commitFile("notes.md", "/data/Dev/project-a\n");
    const noDenylist = gate("private", { MARSCODE_HYGIENE_DENYLIST: "/nonexistent/deny" });
    expect(await noDenylist(input())).toEqual({
      kind: "skip",
      log: "house hygiene: skipped (acme-fixture/sample-repo is private)",
    });
    await noDenylist(input());
    expect(ghCalls).toEqual(["api repos/acme-fixture/sample-repo --jq .visibility"]);
  });

  it("scans an unknown-visibility repo as public and fails closed without the denylist", async () => {
    const verdict = await gate(null, {
      MARSCODE_HYGIENE_DENYLIST: "/home/dev/.config/deny",
      HOME: "/home/dev",
    })(input());
    expect(verdict).toMatchObject({ kind: "fail", reason: "house_hygiene_denylist_missing" });
    expect(verdict.log).toContain("visibility unknown, scanned as public");
    expect(verdict.log).toContain("~/.config/deny");
    expect(verdict.log).not.toContain("/home/dev");
  });

  it("fails on range and PR text findings with class ids and locations only", async () => {
    commitFile("notes.md", "ok\nworktree /data/Dev/widget-lab\nwidget-box-9\n");
    const verdict = await gate("public")(
      input("feat: notes", "Closes #3\nRan job=4821 on load1=2.5\n"),
    );
    expect(verdict.kind).toBe("fail");
    if (verdict.kind !== "fail") return;
    expect(verdict.reason).toBe(
      "house_hygiene classes=data-layout,host-names,operational-telemetry",
    );
    expect(verdict.log).toContain("data-layout notes.md:2 (public:data-dev-root)");
    expect(verdict.log).toMatch(/host-names [0-9a-f]{12}:notes\.md:3 \(private:host-names\)/);
    expect(verdict.log).toContain("operational-telemetry pr-body:2 (public:job-id)");
    expect(verdict.log).not.toMatch(/project-a|widget|4821/);
    expect(
      NodeFS.existsSync(NodePath.join(jobEvidenceDir(input().queueRoot, JOB), "hygiene.json")),
    ).toBe(false);
  });

  it("writes the hygiene receipt on a clean public job", async () => {
    commitFile("notes.md", "neutral text for /home/dev\n");
    const verdict = await gate("public")(input());
    expect(verdict.kind).toBe("pass");
    const receiptPath = NodePath.join(jobEvidenceDir(input().queueRoot, JOB), "hygiene.json");
    const receipt = JSON.parse(NodeFS.readFileSync(receiptPath, "utf8"));
    expect(receipt).toMatchObject({
      schema: "playbook-evidence/v1",
      section: "hygiene",
      status: "pass",
      jobId: JOB,
      tree: git(["rev-parse", "HEAD^{tree}"]),
      measurements: {
        surfaces: ["tree", "history", "commit-metadata", "github-text"],
        layers: ["ship-gate", "text-guard"],
        privateDenylist: "applied",
      },
    });
  });

  it("enforces full public hygiene on an opted-in private repo while allowing its own slug/name", async () => {
    const excFile = writeExceptionsFile({
      repos: { "acme-fixture/sample-repo": { hygiene: "enforced" } },
    });
    const env = {
      MARSCODE_HYGIENE_DENYLIST: writePrivateRepoDenylist(),
      HOME: "/home/dev",
    };

    // Mentioning the private repo's own name/slug passes and writes a hygiene receipt.
    commitFile("notes.md", "Docs for sample-repo (acme-fixture/sample-repo)\n");
    const clean = await gate("private", env, [excFile])(
      input("feat: sample-repo docs", "Update acme-fixture/sample-repo notes.\n"),
    );
    expect(clean.kind).toBe("pass");
    expect(clean.log).toContain("private (hygiene enforced)");

    // Another private repo or local path still fails.
    commitFile("leak.md", "See /data/Dev/widget-lab and acme-fixture/other-private\n");
    const leaked = await gate("private", env, [excFile])(input("feat: leak", "On widget-box-9\n"));
    expect(leaked.kind).toBe("fail");
    if (leaked.kind !== "fail") return;
    expect(leaked.reason).toBe("house_hygiene classes=data-layout,host-names,private-repos");
    expect(leaked.log).not.toMatch(/widget|other-private/);
  });
});

describe("scannerCommentHygieneGate and PR comment enforcement", () => {
  function makeCommentDeps(
    visibility: string | null,
    env: Record<string, string>,
    posted: string[],
    jobId = JOB,
    exceptionsPaths?: ReadonlyArray<string>,
  ): { readonly deps: ShipQueueDeps; readonly job: JobRecord } {
    const queueRoot = NodePath.join(tmp, "queue");
    const procRunner: ProcessRunner = async (proc) => {
      if (proc.command === "gitleaks") return { exitCode: 0, stdout: "", stderr: "" };
      return runner(visibility)(proc);
    };
    const deps: ShipQueueDeps = {
      root: queueRoot,
      run: procRunner,
      forge: {
        findOpenPullRequest: async () => null,
        createPullRequest: async () => ({ number: 12 }),
        isPullRequestMerged: async () => false,
        mergePullRequest: async () => ({ exitCode: 0, message: "merged" }),
        commentOnPullRequest: async ({ body }) => {
          posted.push(body);
        },
      },
      guard: { inspect: () => undefined, check: async () => ({ ok: true }) },
      secretScan: async () => [],
      hygieneScan: async () => ({ kind: "pass", log: "clean" }),
      commentHygieneScan: scannerCommentHygieneGate(procRunner, env, {
        allowEnvOverride: true,
        ...(exceptionsPaths ? { exceptionsPaths } : {}),
      }),
      clock: { now: () => "2026-01-01T00:00:00.000Z" },
      isProcessAlive: () => true,
      self: { pid: process.pid, startTicks: "0" },
      watcherWaitMs: 0,
    };
    const job: JobRecord = {
      id: jobId,
      repo: "acme-fixture/sample-repo",
      primary: repo,
      worktree: repo,
      branch: "feat/demo",
      base_branch: "main",
      remote: "origin",
      title: "feat: demo",
      head_sha: base,
      rebased_onto: base,
      submitted_at: "2026-01-01T00:00:00.000Z",
      key: "acme-fixture/sample-repo:feat/demo",
      state: "running",
      challenge_override: {
        reason: "Waived because widget-box-9 is offline",
        at: "2026-01-01T00:00:01.000Z",
        comment: true,
      },
    };
    NodeFS.mkdirSync(jobDir(queueRoot, jobId), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(jobDir(queueRoot, jobId), "job.json"), JSON.stringify(job));
    return { deps, job };
  }

  it("withholds public PR review and override comments with hygiene findings and posts clean ones", async () => {
    const posted: string[] = [];
    const env = { MARSCODE_HYGIENE_DENYLIST: denyFile, HOME: "/home/dev" };
    const { deps, job } = makeCommentDeps("public", env, posted);

    NodeFS.writeFileSync(
      adversarialReviewPath(deps.root, JOB),
      "Verdict: PASS on /data/Dev/widget-lab (widget-box-9).\n",
    );
    NodeFS.writeFileSync(
      jobReviewPath(deps.root, JOB),
      "PLAYBOOK REVIEW: PASS\nChecked widget-box-9.\n",
    );

    await postAdversarialReview(deps, job, 12);
    await postReviewComment(deps, job, 12, "abc123456789");
    await postOverrideComment(deps, job, 12);
    expect(posted).toEqual([]);

    const log = readLog(deps.root, JOB);
    expect(log).toContain("adversarial-review: withheld from PR #12");
    expect(log).toContain("review: withheld from PR #12");
    expect(log).toContain("override: withheld from PR #12");
    expect(log).toContain("data-layout adversarial-review:");
    expect(log).toContain("host-names playbook-review:");
    expect(log).toContain("host-names challenge-override:");
    expect(log).not.toMatch(/widget-lab|widget-box-9/);

    // Clean comments post normally.
    NodeFS.writeFileSync(adversarialReviewPath(deps.root, JOB), "Verdict: PASS. Clean diff.\n");
    NodeFS.writeFileSync(jobReviewPath(deps.root, JOB), "PLAYBOOK REVIEW: PASS\nAll clean.\n");
    const cleanJob: JobRecord = {
      ...job,
      challenge_override: {
        reason: "Approved minor waiver for release",
        at: "2026-01-01T00:00:02.000Z",
        comment: true,
      },
    };
    await postAdversarialReview(deps, cleanJob, 12);
    await postReviewComment(deps, cleanJob, 12, "def987654321");
    await postOverrideComment(deps, cleanJob, 12);
    expect(posted).toHaveLength(3);
  });

  it("skips private repo comments by default and enforces them when opted in via exceptions.json", async () => {
    const emptyExc = writeExceptionsFile({ repos: {} });
    const privatePosted: string[] = [];
    const { deps: defaultDeps, job: defaultJob } = makeCommentDeps(
      "private",
      {
        MARSCODE_HYGIENE_DENYLIST: "/nonexistent/deny",
        HOME: "/home/dev",
      },
      privatePosted,
      JOB,
      [emptyExc],
    );
    NodeFS.writeFileSync(adversarialReviewPath(defaultDeps.root, JOB), "Seen on widget-box-9.\n");
    await postAdversarialReview(defaultDeps, defaultJob, 12);
    expect(privatePosted).toHaveLength(1);

    // Now opt in via exceptions.json: own repo name passes, other leaks are withheld.
    const optedInExc = writeExceptionsFile({
      repos: { "sample-repo": { hygiene: "enforced" } },
    });
    const optedPosted: string[] = [];
    const optedJobId = "1043";
    const optedDepsAndJob = makeCommentDeps(
      "private",
      {
        MARSCODE_HYGIENE_DENYLIST: writePrivateRepoDenylist(),
        HOME: "/home/dev",
      },
      optedPosted,
      optedJobId,
      [optedInExc],
    );
    const { deps: optedDeps, job: optedJob } = optedDepsAndJob;
    // Clean self-reference comment posts.
    NodeFS.writeFileSync(
      adversarialReviewPath(optedDeps.root, optedJobId),
      "Verdict: PASS for sample-repo (acme-fixture/sample-repo).\n",
    );
    await postAdversarialReview(optedDeps, optedJob, 12);
    expect(optedPosted).toHaveLength(1);

    // Comment mentioning another private repo or local path is withheld.
    NodeFS.writeFileSync(
      jobReviewPath(optedDeps.root, optedJobId),
      "PLAYBOOK REVIEW: PASS\nReferences acme-fixture/other-private and /data/Dev/widget-lab.\n",
    );
    await postReviewComment(optedDeps, optedJob, 12, "111222333444");
    expect(optedPosted).toHaveLength(1);
    expect(readLog(optedDeps.root, optedJobId)).toContain("review: withheld from PR #12");
    expect(readLog(optedDeps.root, optedJobId)).not.toMatch(/other-private/);
  });
});

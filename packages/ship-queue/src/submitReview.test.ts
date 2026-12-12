// oxlint-disable effecttsgo/node-builtin-import -- The submit's adversarial review log: flags, sources (file, body, T3 thread), the job's archive, and its PR comment.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { readJob } from "./jobStore.ts";
import { pullRequestPhase } from "./prFlow.ts";
import { submitJob, type SubmitInput } from "./submit.ts";
import {
  adversarialReviewPath,
  formatAdversarialReviewComment,
  parseSubmitReviewFlags,
  postAdversarialReview,
  prCreatedByJobPath,
  type JobReviewFields,
} from "./submitReview.ts";
import { reviewStatsThread, tailLines } from "./reviewStatsLookup.ts";
import { fixtureCleanups, makeFixture, sh } from "./testing/shipStepsFixture.ts";
import type { JobRecord } from "./types.ts";

afterEach(() => {
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
});

/** A T3 home whose state database holds the projection tables the review gate reads. */
function t3Home(tmp: string): { readonly home: string; readonly db: NodeSqlite.DatabaseSync } {
  const home = NodePath.join(tmp, "t3home");
  NodeFS.mkdirSync(NodePath.join(home, "userdata"), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(NodePath.join(home, "userdata", "statev2.sqlite"));
  db.exec(`
    CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT, child_thread_id TEXT, thread_id TEXT, status TEXT, payload_json TEXT,
      updated_at TEXT, completed_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_messages (thread_id TEXT, payload_json TEXT, streaming INTEGER);
  `);
  return { home, db };
}

function addSubagent(
  db: NodeSqlite.DatabaseSync,
  row: { parent: string; child: string; status: string; prompt: string; result: string },
) {
  db.prepare(
    "INSERT INTO orchestration_v2_projection_subagents VALUES (?, ?, ?, ?, ?, '2026-01-01', '2026-01-01')",
  ).run(
    `sub-${row.child}`,
    row.child,
    row.parent,
    row.status,
    JSON.stringify({ prompt: row.prompt, result: row.result }),
  );
}

describe("parseSubmitReviewFlags", () => {
  it("takes leading review options in both spellings and leaves the positionals", () => {
    expect(parseSubmitReviewFlags(["--review", "r.md", "wt", "br", "t", "b.md"])).toEqual({
      ok: true,
      review: { file: "r.md", thread: undefined },
      rest: ["wt", "br", "t", "b.md"],
    });
    expect(parseSubmitReviewFlags(["--review-thread=th-1", "--", "-wt"])).toEqual({
      ok: true,
      review: { file: undefined, thread: "th-1" },
      rest: ["-wt"],
    });
  });

  it("refuses an empty value, a missing value and an unknown option", () => {
    expect(parseSubmitReviewFlags(["--review="])).toEqual({
      ok: false,
      reason: "--review requires a non-empty file path",
    });
    expect(parseSubmitReviewFlags(["--review-thread"])).toMatchObject({ ok: false });
    expect(parseSubmitReviewFlags(["--fast", "wt"])).toMatchObject({
      ok: false,
      reason: expect.stringContaining("unknown submit option: --fast"),
    });
  });
});

describe("submit with the review gate", () => {
  const input = (wt: string, branch: string, extra: Partial<SubmitInput> = {}): SubmitInput => ({
    worktree: wt,
    branch,
    title: `ship ${branch}`,
    body: "Closes #7\n",
    identity: {},
    ...extra,
  });

  it("refuses a submit with no review log", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/rv-none", { "a.txt": "a\n" });
    const res = await submitJob(fx.deps, input(wt, "feat/rv-none", { review: { t3Home: fx.tmp } }));
    expect(res).toMatchObject({
      ok: false,
      reason: expect.stringContaining("missing required adversarial code review log"),
    });
  });

  it("archives a --review file and records its source", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/rv-file", { "a.txt": "a\n" });
    const file = NodePath.join(fx.tmp, "review.md");
    NodeFS.writeFileSync(file, "Reviewed: no findings.\n\n\n");
    const res = await submitJob(fx.deps, input(wt, "feat/rv-file", { review: { file } }));
    if (!res.ok) throw new Error(res.reason);
    expect(NodeFS.readFileSync(adversarialReviewPath(fx.root, res.id), "utf8")).toBe(
      "Reviewed: no findings.\n",
    );
    const job = readJob(fx.root, res.id) as JobRecord & JobReviewFields;
    expect(job.adversarial_review).toBe("file");
    expect(job.review_thread_id).toBeUndefined();
  });

  it("refuses an empty review file and both flags at once", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/rv-empty", { "a.txt": "a\n" });
    const file = NodePath.join(fx.tmp, "empty.md");
    NodeFS.writeFileSync(file, "");
    expect(
      await submitJob(fx.deps, input(wt, "feat/rv-empty", { review: { file } })),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining("review log is empty"),
    });
    expect(
      await submitJob(fx.deps, input(wt, "feat/rv-empty", { review: { file, thread: "th-1234" } })),
    ).toEqual({
      ok: false,
      reason: "pass either --review <FILE> or --review-thread <THREAD_ID>, not both",
    });
  });

  it("takes the body's own section, outside code fences", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/rv-body", { "a.txt": "a\n" });
    const fenced = "Closes #7\n\n```\n## Adversarial Review\nnot this\n```\n";
    expect(
      await submitJob(
        fx.deps,
        input(wt, "feat/rv-body", { body: fenced, review: { t3Home: fx.tmp } }),
      ),
    ).toMatchObject({ ok: false });
    const body = "Closes #7\n\n## Adversarial Review\n<!-- x -->\nNo findings.\n\n## Notes\nz\n";
    const res = await submitJob(
      fx.deps,
      input(wt, "feat/rv-body", { body, review: { t3Home: fx.tmp } }),
    );
    if (!res.ok) throw new Error(res.reason);
    expect(NodeFS.readFileSync(adversarialReviewPath(fx.root, res.id), "utf8")).toBe(
      "## Adversarial Review\n<!-- x -->\nNo findings.\n",
    );
    expect((readJob(fx.root, res.id) as JobReviewFields).adversarial_review).toBe("body");
  });

  it("verifies a --review-thread in T3's state and refuses the submitter's own thread", async () => {
    const fx = makeFixture();
    const { home, db } = t3Home(fx.tmp);
    addSubagent(db, {
      parent: "thread-lane",
      child: "thread-review",
      status: "completed",
      prompt: "Act as the review sub-agent for this change",
      result: "Two findings, both fixed.",
    });
    addSubagent(db, {
      parent: "thread-lane",
      child: "thread-busy",
      status: "running",
      prompt: "Act as the review sub-agent",
      result: "",
    });
    db.close();
    const wt = fx.worktree("feat/rv-thread", { "a.txt": "a\n" });
    const identity = { thread: "thread-lane" };
    expect(
      await submitJob(
        fx.deps,
        input(wt, "feat/rv-thread", { identity, review: { thread: "thread-lane", t3Home: home } }),
      ),
    ).toMatchObject({
      ok: false,
      reason: expect.stringContaining("matches the submitter's own thread"),
    });
    expect(
      await submitJob(
        fx.deps,
        input(wt, "feat/rv-thread", { identity, review: { thread: "thread-busy", t3Home: home } }),
      ),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("has status `running`") });
    const res = await submitJob(
      fx.deps,
      input(wt, "feat/rv-thread", { identity, review: { thread: "thread-review", t3Home: home } }),
    );
    if (!res.ok) throw new Error(res.reason);
    const job = readJob(fx.root, res.id) as JobRecord & JobReviewFields;
    expect(job).toMatchObject({
      thread_id: "thread-lane",
      adversarial_review: "thread",
      review_thread_id: "thread-review",
    });
    expect(NodeFS.readFileSync(adversarialReviewPath(fx.root, res.id), "utf8")).toBe(
      "Two findings, both fixed.\n",
    );
  });

  it("finds the submitter's latest completed review child when nothing else is given", async () => {
    const fx = makeFixture();
    const { home, db } = t3Home(fx.tmp);
    addSubagent(db, {
      parent: "thread-lane",
      child: "thread-auto",
      status: "completed",
      prompt: "Act as the review sub-agent",
      result: "Auto review.",
    });
    db.close();
    const wt = fx.worktree("feat/rv-auto", { "a.txt": "a\n" });
    const res = await submitJob(
      fx.deps,
      input(wt, "feat/rv-auto", { identity: { thread: "thread-lane" }, review: { t3Home: home } }),
    );
    if (!res.ok) throw new Error(res.reason);
    expect(readJob(fx.root, res.id) as JobReviewFields).toMatchObject({
      adversarial_review: "thread",
      review_thread_id: "thread-auto",
    });
  });
});

describe("a review thread Review Stats records for the branch", () => {
  const input = (wt: string, branch: string, home: string): SubmitInput => ({
    worktree: wt,
    branch,
    title: `ship ${branch}`,
    body: "Closes #7\n",
    identity: { thread: "thread-lane-other" },
    review: { t3Home: home },
  });
  /** The server's review-stats.jsonl, as it writes a completed delegated review. */
  function withStats(tmp: string, records: ReadonlyArray<Record<string, unknown>>): () => void {
    const file = NodePath.join(tmp, "review-stats.jsonl");
    NodeFS.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n"));
    const before = process.env.T3_REVIEW_STATS_JSONL;
    process.env.T3_REVIEW_STATS_JSONL = file;
    return () => {
      if (before === undefined) delete process.env.T3_REVIEW_STATS_JSONL;
      else process.env.T3_REVIEW_STATS_JSONL = before;
    };
  }

  it("passes a submit with no flag when a completed review of its branch is recorded", async () => {
    const fx = makeFixture();
    const { home, db } = t3Home(fx.tmp);
    addSubagent(db, {
      parent: "thread-reviewer-parent",
      child: "thread-review-1",
      status: "completed",
      prompt: "Act as the review sub-agent",
      result: "No findings.",
    });
    db.close();
    const wt = fx.worktree("feat/rv-stats", { "a.txt": "a\n" });
    const restore = withStats(fx.tmp, [
      {
        id: "r1",
        source: "ship_queue_review",
        timestamp: "2026-01-01T00:00:00Z",
        repo: "sample-repo",
        branch: "feat/rv-stats",
        commit: sh(wt, ["rev-parse", "HEAD"]),
        worktree: wt,
        thread_id: "thread-lane",
        review_thread_id: "thread-review-1",
      },
    ]);
    try {
      const res = await submitJob(fx.deps, input(wt, "feat/rv-stats", home));
      if (!res.ok) throw new Error(res.reason);
      expect(readJob(fx.root, res.id) as JobReviewFields).toMatchObject({
        adversarial_review: "thread",
        review_thread_id: "thread-review-1",
      });
    } finally {
      restore();
    }
  });

  it("refuses with the ways to pass one when no completed review of the branch is recorded", async () => {
    const fx = makeFixture();
    const { home, db } = t3Home(fx.tmp);
    addSubagent(db, {
      parent: "thread-x",
      child: "thread-review-running",
      status: "running",
      prompt: "Act as the review sub-agent",
      result: "",
    });
    addSubagent(db, {
      parent: "thread-elsewhere",
      child: "thread-review-done",
      status: "completed",
      prompt: "Act as the review sub-agent",
      result: "A private review of another repo.",
    });
    db.close();
    const wt = fx.worktree("feat/rv-nostats", { "a.txt": "a\n" });
    const restore = withStats(fx.tmp, [
      // Completed reviews of a branch with the same name in another repo or worktree: never this job's.
      {
        id: "r2",
        timestamp: "2026-01-01T00:00:00Z",
        repo: "other-repo",
        branch: "feat/rv-nostats",
        worktree: "/elsewhere/other-repo",
        review_thread_id: "thread-review-done",
      },
      {
        id: "r4",
        timestamp: "2026-01-01T00:00:01Z",
        repo: "sample-repo",
        branch: "feat/rv-nostats",
        worktree: "/elsewhere/sample-repo",
        review_thread_id: "thread-review-done",
      },
      {
        id: "r3",
        timestamp: "2026-01-02T00:00:00Z",
        repo: "sample-repo",
        branch: "feat/rv-nostats",
        worktree: wt,
        review_thread_id: "thread-review-running",
      },
    ]);
    try {
      const res = await submitJob(fx.deps, input(wt, "feat/rv-nostats", home));
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.reason).toContain("missing required adversarial code review log");
      expect(res.reason).toContain(
        "`ship-queue submit --review-thread <childThreadId> WORKTREE BRANCH TITLE BODY.md`",
      );
      expect(res.reason).toContain("`--review <FILE>`");
      expect(res.reason).toContain("`## Adversarial Review`");
    } finally {
      restore();
    }
  });
});

describe("a recorded review of another head or no branch", () => {
  it("refuses a record with no branch, of another commit, or older than the head with no commit", () => {
    const fx = makeFixture();
    const { home, db } = t3Home(fx.tmp);
    addSubagent(db, {
      parent: "thread-p",
      child: "thread-review-ok",
      status: "completed",
      prompt: "Act as the review sub-agent",
      result: "Reviewed.",
    });
    db.close();
    const wt = fx.worktree("feat/rv-head", { "a.txt": "a\n" });
    const head = sh(wt, ["rev-parse", "HEAD"]);
    const headTime = sh(wt, ["show", "-s", "--format=%cI", head]);
    const file = NodePath.join(fx.tmp, "review-stats.jsonl");
    const base = { repo: "sample-repo", worktree: wt, review_thread_id: "thread-review-ok" };
    const lookup = (records: ReadonlyArray<Record<string, unknown>>) => {
      NodeFS.writeFileSync(file, records.map((r) => JSON.stringify(r)).join("\n"));
      return reviewStatsThread({
        repo: "acme-fixture/sample-repo",
        worktree: wt,
        branch: "feat/rv-head",
        head,
        headTime,
        t3Home: home,
        env: { ...process.env, T3_REVIEW_STATS_JSONL: file },
      });
    };
    expect(lookup([{ ...base, id: "a", timestamp: "2099-01-01T00:00:00Z" }])).toBeNull();
    expect(
      lookup([
        {
          ...base,
          id: "b",
          branch: "feat/rv-head",
          commit: "0123456789abcdef",
          timestamp: "2099-01-01T00:00:00Z",
        },
      ]),
    ).toBeNull();
    expect(
      lookup([{ ...base, id: "c", branch: "feat/rv-head", timestamp: "2000-01-01T00:00:00Z" }]),
    ).toBeNull();
    expect(
      lookup([{ ...base, id: "d", branch: "feat/rv-head", timestamp: "2099-01-01T00:00:00Z" }])
        ?.threadId,
    ).toBe("thread-review-ok");
    expect(
      lookup([
        {
          ...base,
          id: "e",
          branch: "feat/rv-head",
          commit: head.slice(0, 12),
          timestamp: "2000-01-01T00:00:00Z",
        },
      ])?.threadId,
    ).toBe("thread-review-ok");
  });
});

describe("the Review Stats read", () => {
  it("reads only the file's newest end, newest line first", () => {
    const fx = makeFixture();
    const file = NodePath.join(fx.tmp, "big.jsonl");
    const filler = `${JSON.stringify({ id: "old", pad: "x".repeat(1000) })}\n`;
    NodeFS.writeFileSync(file, `${filler.repeat(200)}{"id":"newer"}\n{"id":"newest"}\n`);
    const lines = [...tailLines(file, 10_000)];
    expect(lines.slice(0, 2)).toEqual(['{"id":"newest"}', '{"id":"newer"}']);
    // About 10 kB of a 200 kB file: the bound holds, and a line cut by it is dropped.
    expect(lines.length).toBeLessThan(12);
    expect(lines.every((l) => l.startsWith("{") && l.endsWith("}"))).toBe(true);
    expect([...tailLines(NodePath.join(fx.tmp, "none.jsonl"))]).toEqual([]);
  });
});

describe("the review's PR comment", () => {
  it("posts once, and not a body review on the PR this job created", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/rv-post", { "a.txt": "a\n" });
    const file = NodePath.join(fx.tmp, "review.md");
    NodeFS.writeFileSync(file, "Looks fine ``` here.\n");
    const res = await submitJob(fx.deps, {
      worktree: wt,
      branch: "feat/rv-post",
      title: "t",
      body: "Closes #7\n",
      identity: {},
      review: { file },
    });
    if (!res.ok) throw new Error(res.reason);
    const job = readJob(fx.root, res.id)!;
    await postAdversarialReview(fx.deps, job, 3);
    await postAdversarialReview(fx.deps, job, 3);
    expect(fx.comments).toEqual([
      `Adversarial code review log (ship-queue job ${res.id}, branch \`feat/rv-post\`):\n\n\`\`\`\`markdown\nLooks fine \`\`\` here.\n\`\`\`\`\n`,
    ]);

    const bodyJob = { ...job, id: "1999", adversarial_review: "body" as const };
    NodeFS.mkdirSync(NodePath.dirname(adversarialReviewPath(fx.root, "1999")), { recursive: true });
    NodeFS.writeFileSync(adversarialReviewPath(fx.root, "1999"), "body review\n");
    NodeFS.writeFileSync(NodePath.join(fx.root, "jobs", "1999", "log"), "");
    NodeFS.mkdirSync(NodePath.dirname(prCreatedByJobPath(fx.root, "1999")), { recursive: true });
    NodeFS.writeFileSync(prCreatedByJobPath(fx.root, "1999"), "");
    await postAdversarialReview(fx.deps, bodyJob, 4);
    expect(fx.comments).toHaveLength(1);
    NodeFS.rmSync(prCreatedByJobPath(fx.root, "1999"));
    await postAdversarialReview(fx.deps, bodyJob, 4);
    expect(fx.comments).toHaveLength(2);
  });

  it("withholds the review PR comment when gitleaks flags a secret", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/rv-secret", { "a.txt": "a\n" });
    const file = NodePath.join(fx.tmp, "review-secret.md");
    NodeFS.writeFileSync(file, "Found leaked token in output.\n");
    const res = await submitJob(fx.deps, {
      worktree: wt,
      branch: "feat/rv-secret",
      title: "t",
      body: "Closes #8\n",
      identity: {},
      review: { file },
    });
    if (!res.ok) throw new Error(res.reason);
    const job = readJob(fx.root, res.id)!;
    const depsWithSecretHit = {
      ...fx.deps,
      run: (input: Parameters<typeof fx.deps.run>[0]) =>
        input.command === "gitleaks"
          ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "leak detected" })
          : fx.deps.run(input),
    };
    await postAdversarialReview(depsWithSecretHit, job, 9);
    expect(fx.comments).toEqual([]);
    expect(NodeFS.readFileSync(NodePath.join(fx.root, "jobs", res.id, "log"), "utf8")).toContain(
      "withheld from PR #9: secret scanner flagged output",
    );
  });

  it("fails closed when gitleaks errors or cannot be spawned", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/rv-scan-err", { "a.txt": "a\n" });
    const file = NodePath.join(fx.tmp, "review-err.md");
    NodeFS.writeFileSync(file, "Clean review text.\n");
    const res = await submitJob(fx.deps, {
      worktree: wt,
      branch: "feat/rv-scan-err",
      title: "t",
      body: "Closes #8\n",
      identity: {},
      review: { file },
    });
    if (!res.ok) throw new Error(res.reason);
    const job = readJob(fx.root, res.id)!;

    const depsWithExit2 = {
      ...fx.deps,
      run: (input: Parameters<typeof fx.deps.run>[0]) =>
        input.command === "gitleaks"
          ? Promise.resolve({ exitCode: 2, stdout: "", stderr: "scanner error" })
          : fx.deps.run(input),
    };
    await postAdversarialReview(depsWithExit2, job, 10);
    expect(fx.comments).toEqual([]);

    const depsWithThrow = {
      ...fx.deps,
      run: (input: Parameters<typeof fx.deps.run>[0]) =>
        input.command === "gitleaks"
          ? Promise.reject(new Error("ENOENT gitleaks"))
          : fx.deps.run(input),
    };
    await postAdversarialReview(depsWithThrow, job, 11);
    expect(fx.comments).toEqual([]);
  });

  it("refuses to create a PR when gitleaks flags a secret in an embedded body review", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/rv-body-secret", { "a.txt": "a\n" });
    const body = "Closes #8\n\n## Adversarial Review\nLeaked token inside body.\n";
    const res = await submitJob(fx.deps, {
      worktree: wt,
      branch: "feat/rv-body-secret",
      title: "t",
      body,
      identity: {},
      review: { t3Home: fx.tmp },
    });
    if (!res.ok) throw new Error(res.reason);
    const job = readJob(fx.root, res.id)!;
    const depsWithBodyHit = {
      ...fx.deps,
      run: (input: Parameters<typeof fx.deps.run>[0]) =>
        input.command === "gitleaks"
          ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "leak detected" })
          : fx.deps.run(input),
    };
    const prRes = await pullRequestPhase(depsWithBodyHit, job);
    expect(prRes).toEqual({ ok: false, reason: "pr_body_secret" });
    expect(fx.prs.size).toBe(0);
  });

  it("truncates past 60,000 characters with a notice", () => {
    const text = "x".repeat(60_010);
    const comment = formatAdversarialReviewComment(text, "1001", "feat/a");
    expect(comment).toContain(
      "[Truncated at 60,000 characters; full log archived in ship-queue job 1001 adversarial-review.md]",
    );
    expect(comment).not.toContain("x".repeat(60_001));
  });
});

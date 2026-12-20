// oxlint-disable effecttsgo/node-builtin-import -- Review-stats store tests over temp state directories.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { classifyModel } from "./modelClassify.ts";
import { aggregateReviewStats, sortRecordsNewestFirst } from "./statsAggregate.ts";
import {
  challengeRecordFromJson,
  extractEffortFromOptions,
  parseAdversarialReviewCounts,
  parseStructuredReviewText,
} from "./statsParse.ts";
import {
  appendReviewStatRecord,
  clearReviewStatsDiskCaches,
  collectReviewRecords,
  defaultShipJobsDir,
  readOverrideDecisions,
  reviewStatsWriteGeneration,
} from "./statsStore.ts";
import type { ReviewStatRecord } from "./statsTypes.ts";
import { cleanupTempDirs, makeTempDir } from "./testing/fixtureRepo.ts";

afterEach(cleanupTempDirs);

const record = (over: Partial<ReviewStatRecord>): ReviewStatRecord => ({
  id: "x",
  source: "ship_queue_review",
  timestamp: "2026-11-20T00:00:00.000Z",
  repo: "sample-repo",
  branch: "feat/a",
  commit: "",
  worktree: "",
  threadId: "",
  reviewThreadId: "",
  verdict: "pass",
  reviewer: classifyModel("claude-opus-5-5", "claudeAgent"),
  submitter: classifyModel("gpt-6-astra (high)"),
  counts: { breaking: 0, critical: 0, high: 1, medium: 0, low: 2, info: 0, total: 3 },
  bypassDetected: false,
  playbookFriction: false,
  rejectedRisesCount: 0,
  fallbackUsed: false,
  durationS: null,
  ...over,
});

describe("review text parsing", () => {
  it("counts findings from prose, fenced code excluded, explicit summary lines winning", () => {
    expect(
      parseAdversarialReviewCounts(
        "- [high] a\n- medium: b\n```\n- [high] not counted\n```\nH1: c\n",
      ).total,
    ).toBe(3);
    expect(parseAdversarialReviewCounts("Findings: 2 high, 1 low\n- [high] ignored").total).toBe(3);
  });

  it("reads verdicts and actors from structured JSON or markdown", () => {
    const md = parseStructuredReviewText(
      "Reviewer: claude-opus-5-5\nVerdict: REQUEST CHANGES\n- [high] x",
    );
    expect(md).toMatchObject({ verdict: "fail", reviewer: { family: "Opus" } });
    const json = parseStructuredReviewText(
      JSON.stringify({
        reviewer: { model: "gpt-6-astra", effort: "medium" },
        verdict: "approve",
        findings: [],
      }),
    );
    expect(json).toMatchObject({
      verdict: "pass",
      reviewer: { family: "Astra", effort: "medium" },
    });
  });

  it("maps a challenge record's verdict from acceptance and rejected rises", () => {
    const base = { timestamp: "2026-11-01T00:00:00Z", reviewer: "gpt-6-astra (medium)" };
    expect(challengeRecordFromJson({ ...base, acceptable: true }, "r", "f")?.verdict).toBe("pass");
    expect(
      challengeRecordFromJson(
        { ...base, acceptable: false, rejected_rises: [{ subject: "x" }] },
        "r",
        "f",
      )?.verdict,
    ).toBe("rejected_budget");
    expect(challengeRecordFromJson({ ...base, reviewer: "owner-bypass" }, "r", "f")?.verdict).toBe(
      "bypassed",
    );
    expect(challengeRecordFromJson({ acceptable: true }, "r", "f")).toBeNull();
  });

  it("normalizes uppercase JSONL verdicts and extracts thinking_level effort options", () => {
    const dir = makeTempDir("pb-stats-norm-");
    const jsonlPath = NodePath.join(dir, "review-stats.jsonl");
    const base = {
      source: "playbook_challenge",
      timestamp: "2026-11-01T00:00:00Z",
      repo: "sample-repo",
      reviewer: { model: "gpt-6-astra", provider: "codex", effort: "medium" },
      counts: { breaking: 0, critical: 0, high: 0, medium: 0, low: 0, info: 0, total: 0 },
    };
    NodeFS.writeFileSync(
      jsonlPath,
      [
        JSON.stringify({ ...base, id: "gen:1", verdict: "PASS" }),
        JSON.stringify({ ...base, id: "gen:2", verdict: "CHALLENGED" }),
        JSON.stringify({ ...base, id: "gen:3", verdict: "REJECTED BUDGET REASON" }),
      ].join("\n") + "\n",
    );
    const records = collectReviewRecords({
      playbookStateDir: NodePath.join(dir, "pb"),
      shipJobsDir: NodePath.join(dir, "jobs"),
      jsonlPath,
    });
    expect(records.map((r) => r.verdict)).toEqual(["pass", "challenged", "rejected_budget"]);
    const stats = aggregateReviewStats(records, { side: "reviewer", by: "model" });
    expect(stats.totals).toMatchObject({
      reviews: 3,
      passed: 1,
      flagged: 2,
      challenges: 2,
    });
    expect(extractEffortFromOptions([{ id: "thinking_level", value: "XHIGH" }])).toBe("xhigh");
  });
});

describe("review stats store", () => {
  it("appends a record once, bumps the write generation and reads it back", () => {
    const dir = makeTempDir("pb-stats-");
    const jsonlPath = NodePath.join(dir, "devtools", "review-stats.jsonl");
    const before = reviewStatsWriteGeneration();
    expect(appendReviewStatRecord(record({ id: "ship:1" }), jsonlPath)).toBe(true);
    expect(appendReviewStatRecord(record({ id: "ship:1" }), jsonlPath)).toBe(false);
    expect(reviewStatsWriteGeneration()).toBe(before + 1);
    const paths = {
      playbookStateDir: NodePath.join(dir, "pb"),
      shipJobsDir: NodePath.join(dir, "jobs"),
      jsonlPath,
    };
    expect(collectReviewRecords(paths).map((r) => r.id)).toEqual(["ship:1"]);
  });

  it("counts playbook challenges and the ones a ship job overrode", () => {
    const dir = makeTempDir("pb-stats-");
    const pb = NodePath.join(dir, "pb", "sample-repo");
    NodeFS.mkdirSync(pb, { recursive: true });
    const challenge = (pass: number, commit: string) =>
      NodeFS.writeFileSync(
        NodePath.join(pb, `feat_x.${pass}.challenge.json`),
        JSON.stringify({
          acceptable: false,
          summary: "s",
          diagnosis: "d",
          repo: "sample-repo",
          branch: "feat/x",
          pass,
          commit,
          reviewer_model: "gpt-6.2-astra",
          reviewer_effort: "medium",
          timestamp: `2026-11-0${pass}T00:00:00Z`,
          defects: [{ severity: "high", file: "a.ts", summary: "bug" }],
        }),
      );
    challenge(1, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    challenge(2, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    // The queue's override index sits beside its jobs directory.
    NodeFS.mkdirSync(NodePath.join(dir, "jobs"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(dir, "challenge-overrides.jsonl"),
      `${JSON.stringify({ repo: "owner_sample-repo", tip: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", job: "7", at: "2026-11-02T00:01:00Z" })}\n`,
    );
    const records = collectReviewRecords({
      playbookStateDir: NodePath.join(dir, "pb"),
      shipJobsDir: NodePath.join(dir, "jobs"),
      jsonlPath: NodePath.join(dir, "x.jsonl"),
    });
    expect(records.filter((r) => r.overridden).map((r) => r.commit)).toEqual([
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    ]);
    const stats = aggregateReviewStats(records, { side: "reviewer", by: "model" });
    expect(stats.totals).toMatchObject({ challenges: 2, overrides: 1 });
    // An owner bypass is not a challenge.
    const bypass = { ...records[0]!, id: "bypass", verdict: "bypassed", overridden: false };
    expect(
      aggregateReviewStats([...records, bypass], {
        side: "reviewer",
        by: "model",
        includeBypasses: true,
      }).totals,
    ).toMatchObject({ challenges: 2, overrides: 1 });
    expect(stats.groups[0]).toMatchObject({ challenges: 2, overrides: 1 });
  });

  it("credits each override decision to the challenge before it, once", () => {
    const dir = makeTempDir("pb-stats-");
    const pb = NodePath.join(dir, "pb", "sample-repo");
    NodeFS.mkdirSync(pb, { recursive: true });
    const tip = "cccccccccccccccccccccccccccccccccccccccc";
    const challenge = (pass: number, day: string) =>
      NodeFS.writeFileSync(
        NodePath.join(pb, `feat_y.${pass}.challenge.json`),
        JSON.stringify({
          acceptable: false,
          summary: "s",
          diagnosis: "d",
          repo: "sample-repo",
          branch: "feat/y",
          pass,
          commit: tip,
          reviewer_model: "gpt-6.2-astra",
          reviewer_effort: "medium",
          timestamp: `2026-11-${day}T00:00:00Z`,
        }),
      );
    // The same tip is challenged three times; the first two are overridden, the third is not.
    challenge(1, "10");
    challenge(2, "11");
    challenge(3, "12");
    const jobs = NodePath.join(dir, "jobs");
    NodeFS.mkdirSync(jobs, { recursive: true });
    const index = NodePath.join(dir, "challenge-overrides.jsonl");
    const decision = (job: string, day: string) =>
      `${JSON.stringify({ repo: "owner_sample-repo", tip, job, at: `2026-11-${day}T00:00:10Z` })}\n`;
    NodeFS.writeFileSync(index, decision("1", "10"));
    const paths = {
      playbookStateDir: NodePath.join(dir, "pb"),
      shipJobsDir: jobs,
      jsonlPath: NodePath.join(dir, "x.jsonl"),
    };
    const overriddenPasses = () =>
      collectReviewRecords(paths)
        .filter((r) => r.overridden)
        .map((r) => r.timestamp)
        .toSorted();
    expect(overriddenPasses()).toEqual(["2026-11-10T00:00:00Z"]);
    // An appended decision is read too (only the new bytes), and credits the challenge before it.
    NodeFS.appendFileSync(index, decision("2", "11"));
    expect(readOverrideDecisions(jobs).map((d) => d.job)).toEqual(["1", "2"]);
    expect(overriddenPasses()).toEqual(["2026-11-10T00:00:00Z", "2026-11-11T00:00:00Z"]);
    const stats = aggregateReviewStats(collectReviewRecords(paths), {
      side: "reviewer",
      by: "model",
    });
    expect(stats.totals).toMatchObject({ challenges: 3, overrides: 2 });
  });

  it("merges a delegated review thread into the ship job that names it", () => {
    const dir = makeTempDir("pb-stats-");
    const job = NodePath.join(dir, "jobs", "42");
    NodeFS.mkdirSync(job, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(job, "adversarial-review.md"),
      "Verdict: approve\n- [low] nit\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(job, "job.json"),
      JSON.stringify({
        repo: "sample-repo",
        submitted_at: "2026-11-02T00:00:00Z",
        review_thread_id: "thread-r1",
      }),
    );
    const live = record({ id: "t3-review:thread-r1", reviewThreadId: "thread-r1", durationS: 12 });
    const records = collectReviewRecords(
      {
        playbookStateDir: NodePath.join(dir, "pb"),
        shipJobsDir: NodePath.join(dir, "jobs"),
        jsonlPath: NodePath.join(dir, "x.jsonl"),
      },
      [live],
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      id: "ship:42",
      durationS: 12,
      reviewer: { family: "Opus" },
    });
  });

  it("incrementally reads newly appended JSONL lines without re-parsing old bytes", () => {
    const dir = makeTempDir("pb-stats-jsonl-");
    const jsonlPath = NodePath.join(dir, "review-stats.jsonl");
    const oldTimeSec = Date.parse("2026-11-01T00:00:00.000Z") / 1000;
    const paths = {
      playbookStateDir: NodePath.join(dir, "pb"),
      shipJobsDir: NodePath.join(dir, "jobs"),
      jsonlPath,
    };
    const r1 = record({ id: "ship:101", timestamp: "2026-11-01T00:00:00Z" });
    const r2 = record({ id: "ship:102", timestamp: "2026-11-02T00:00:00Z" });
    expect(appendReviewStatRecord(r1, jsonlPath)).toBe(true);
    NodeFS.utimesSync(jsonlPath, oldTimeSec, oldTimeSec);
    expect(collectReviewRecords(paths).map((r) => r.id)).toEqual(["ship:101"]);

    // Append second record and verify incremental byte-offset read sees both records.
    expect(appendReviewStatRecord(r2, jsonlPath)).toBe(true);
    NodeFS.utimesSync(jsonlPath, oldTimeSec + 5, oldTimeSec + 5);
    expect(
      collectReviewRecords(paths)
        .map((r) => r.id)
        .toSorted(),
    ).toEqual(["ship:101", "ship:102"]);

    // Truncating/rewriting the file with fewer bytes invalidates the offset cache and drops old rows.
    const r3 = record({ id: "ship:103", timestamp: "2026-11-03T00:00:00Z" });
    NodeFS.writeFileSync(jsonlPath, `${JSON.stringify(r3)}\n`, "utf8");
    NodeFS.utimesSync(jsonlPath, oldTimeSec + 10, oldTimeSec + 10);
    expect(collectReviewRecords(paths).map((r) => r.id)).toEqual(["ship:103"]);
  });

  it("resolves ship jobs dir from env, host-guards.json, legacy conf, or ~/.local/share/ship-queue and picks head_sha before merged_sha/bootstrap_sha", () => {
    const home = makeTempDir("pb-stats-home-");
    expect(defaultShipJobsDir({ HOME: home, SHIP_QUEUE_ROOT: "~/custom-q" })).toBe(
      NodePath.join(home, "custom-q", "jobs"),
    );
    expect(defaultShipJobsDir({ HOME: home })).toBe(
      NodePath.join(home, ".local", "share", "ship-queue", "jobs"),
    );

    const legacyConf = NodePath.join(home, ".local", "lib", "host-guards.conf");
    NodeFS.mkdirSync(NodePath.dirname(legacyConf), { recursive: true });
    NodeFS.writeFileSync(legacyConf, "queue_root=~/legacy-q\n", "utf8");
    expect(defaultShipJobsDir({ HOME: home })).toBe(NodePath.join(home, "legacy-q", "jobs"));

    const canonJson = NodePath.join(home, ".local", "lib", "marscode", "host-guards.json");
    NodeFS.mkdirSync(NodePath.dirname(canonJson), { recursive: true });
    NodeFS.writeFileSync(canonJson, JSON.stringify({ queueRoot: "~/canon-q" }), "utf8");
    expect(defaultShipJobsDir({ HOME: home })).toBe(NodePath.join(home, "canon-q", "jobs"));

    const jobsDir = NodePath.join(home, "jobs");
    for (const [id, jobJson] of [
      ["1", { head_sha: "aaaa111", merged_sha: "bbbb222", bootstrap_sha: "cccc333" }],
      ["2", { head_sha: "", merged_sha: "bbbb222", bootstrap_sha: "cccc333" }],
      ["3", { head_sha: "", merged_sha: "", bootstrap_sha: "cccc333" }],
    ] as const) {
      const jdir = NodePath.join(jobsDir, id);
      NodeFS.mkdirSync(jdir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(jdir, "job.json"), JSON.stringify(jobJson), "utf8");
      NodeFS.writeFileSync(
        NodePath.join(jdir, "adversarial-review.md"),
        "Reviewer: claude-opus-5-5\nVerdict: PASS\n",
        "utf8",
      );
    }
    const recs = collectReviewRecords({
      playbookStateDir: NodePath.join(home, "pb"),
      shipJobsDir: jobsDir,
      jsonlPath: NodePath.join(home, "missing.jsonl"),
    });
    const byId = new Map(recs.map((r) => [r.id, r.commit]));
    expect(byId.get("ship:1")).toBe("aaaa111");
    expect(byId.get("ship:2")).toBe("bbbb222");
    expect(byId.get("ship:3")).toBe("cccc333");
  });

  it("handles JSONL same-inode O_TRUNC rewrites, partial lines, external truncates, and active ship-job updates", () => {
    const home = makeTempDir("pb-stats-coherence-");
    const pbDir = NodePath.join(home, "pb");
    const jobsDir = NodePath.join(home, "jobs");
    const jsonlPath = NodePath.join(home, "review-stats.jsonl");
    const overridesPath = NodePath.join(home, "challenge-overrides.jsonl");
    NodeFS.mkdirSync(jobsDir, { recursive: true });

    // 1. Append record, externally truncate review-stats.jsonl, and verify writtenIds re-validates.
    const recA = record({ id: "t3-review:ext-a", repo: "sample-repo" });
    expect(appendReviewStatRecord(recA, jsonlPath)).toBe(true);
    expect(appendReviewStatRecord(recA, jsonlPath)).toBe(false);
    // External same-inode truncate to a larger rewritten payload must replace cached records.
    const recB = record({ id: "t3-review:ext-b", repo: "sample-repo" });
    const recC = record({ id: "t3-review:ext-c", repo: "sample-repo" });
    const rewritten = `${JSON.stringify({ id: recB.id, source: recB.source, timestamp: recB.timestamp, repo: recB.repo, verdict: recB.verdict, reviewer: recB.reviewer, submitter: recB.submitter, counts: recB.counts })}\n${JSON.stringify({ id: recC.id, source: recC.source, timestamp: recC.timestamp, repo: recC.repo, verdict: recC.verdict, reviewer: recC.reviewer, submitter: recC.submitter, counts: recC.counts })}\n`;
    NodeFS.writeFileSync(jsonlPath, rewritten, "utf8");
    const afterRewrite = collectReviewRecords({
      playbookStateDir: pbDir,
      shipJobsDir: jobsDir,
      jsonlPath,
    });
    expect(afterRewrite.map((r) => r.id).toSorted()).toEqual([
      "t3-review:ext-b",
      "t3-review:ext-c",
    ]);
    // After external rewrite dropped recA, appendReviewStatRecord must re-append recA.
    expect(appendReviewStatRecord(recA, jsonlPath)).toBe(true);

    // 2. Partial line appended to challenge-overrides.jsonl is not dropped once completed.
    const tip1 = "a".repeat(40);
    const tip2 = "b".repeat(40);
    NodeFS.writeFileSync(
      overridesPath,
      `${JSON.stringify({ repo: "sample-repo", tip: tip1, at: "2026-11-20T01:00:00Z", job: "10" })}\n{"repo":"sample-repo","tip":"${tip2}"`,
      "utf8",
    );
    expect(readOverrideDecisions(jobsDir).map((d) => d.tip)).toEqual([tip1]);
    NodeFS.appendFileSync(overridesPath, `,"at":"2026-11-20T02:00:00Z","job":"11"}\n`, "utf8");
    expect(readOverrideDecisions(jobsDir).map((d) => d.tip)).toEqual([tip1, tip2]);

    // 3. Active (non-terminal) ship job picks up job.json updates even when adversarial-review.md is unchanged.
    const activeJobDir = NodePath.join(jobsDir, "99");
    NodeFS.mkdirSync(activeJobDir, { recursive: true });
    const reviewFile = NodePath.join(activeJobDir, "adversarial-review.md");
    const jobFile = NodePath.join(activeJobDir, "job.json");
    NodeFS.writeFileSync(reviewFile, "Reviewer: claude-opus-5-5\nVerdict: PASS\n", "utf8");
    NodeFS.writeFileSync(
      jobFile,
      JSON.stringify({ status: "running", repo: "sample-repo" }),
      "utf8",
    );
    const oldTime = 1_760_000_000;
    NodeFS.utimesSync(reviewFile, oldTime, oldTime);
    NodeFS.utimesSync(jobFile, oldTime, oldTime);
    NodeFS.utimesSync(activeJobDir, oldTime, oldTime);

    const firstShip = collectReviewRecords({
      playbookStateDir: pbDir,
      shipJobsDir: jobsDir,
      jsonlPath,
    });
    expect(firstShip.find((r) => r.id === "ship:99")?.commit).toBe("");

    NodeFS.writeFileSync(
      jobFile,
      JSON.stringify({ status: "done", repo: "sample-repo", merged_sha: "deadbeef1234" }),
      "utf8",
    );
    const updatedShip = collectReviewRecords({
      playbookStateDir: pbDir,
      shipJobsDir: jobsDir,
      jsonlPath,
    });
    expect(updatedShip.find((r) => r.id === "ship:99")?.commit).toBe("deadbeef1234");
    clearReviewStatsDiskCaches();
  });

  it("keeps on-disk challenge actors and overridden flag when JSONL holds a stale challenge row", () => {
    clearReviewStatsDiskCaches();
    const dir = makeTempDir("pb-stale-challenge-");
    const pbRepoDir = NodePath.join(dir, "playbook", "demo");
    const jobsDir = NodePath.join(dir, "jobs");
    const jsonlPath = NodePath.join(dir, "review-stats.jsonl");
    NodeFS.mkdirSync(pbRepoDir, { recursive: true });
    NodeFS.mkdirSync(jobsDir, { recursive: true });

    const tip = "a".repeat(40);
    NodeFS.writeFileSync(
      NodePath.join(pbRepoDir, "feat-x.1.challenge.json"),
      JSON.stringify({
        acceptable: false,
        repo: "demo",
        branch: "feat-x",
        commit: tip,
        reviewer: "claude-opus-5-5 (medium)",
        submitter_model: "gemini-4-neon",
        submitter_provider: "antigravity",
        submitter_effort: "xhigh",
        timestamp: "2026-11-20T00:00:00Z",
        defects: [],
      }),
    );
    NodeFS.writeFileSync(
      NodePath.join(dir, "challenge-overrides.jsonl"),
      `${JSON.stringify({ repo: "demo", tip, at: "2026-11-20T01:00:00Z", job: "1" })}\n`,
    );
    NodeFS.writeFileSync(
      jsonlPath,
      `${JSON.stringify({
        id: "challenge:demo:feat-x.1.challenge.json",
        source: "playbook_challenge",
        timestamp: "2026-11-20T00:00:00Z",
        repo: "demo",
        branch: "feat-x",
        commit: tip,
        verdict: "challenged",
        reviewer: { model: "claude-opus-5-5", effort: "medium", provider: "claudeAgent" },
        submitter: { model: "unknown", effort: "", provider: "unknown" },
        counts: {},
      })}\n`,
    );
    const records = collectReviewRecords({
      playbookStateDir: NodePath.join(dir, "playbook"),
      shipJobsDir: jobsDir,
      jsonlPath,
    });
    expect(records).toHaveLength(1);
    expect(records[0]?.overridden).toBe(true);
    expect(records[0]?.submitter).toMatchObject({
      model: "gemini-4-neon",
      effort: "xhigh",
    });
    clearReviewStatsDiskCaches();
  });
});

describe("review stats aggregation", () => {
  const records = sortRecordsNewestFirst([
    record({ id: "a", timestamp: "2026-11-20T00:00:00.000Z" }),
    record({ id: "b", timestamp: "2026-10-01T00:00:00.000Z", verdict: "fail" }),
    record({ id: "c", timestamp: "2026-11-21T00:00:00.000Z", verdict: "bypassed" }),
  ]);

  it("sorts newest first and drops bypasses unless asked", () => {
    expect(records.map((r) => r.id)).toEqual(["c", "a", "b"]);
    const stats = aggregateReviewStats(records, { localHostName: "hosta.lan" });
    expect(stats.totals).toMatchObject({ reviews: 2, passed: 1, flagged: 1, total: 6 });
    expect(stats.facets.hosts).toEqual(["hosta"]);
    expect(aggregateReviewStats(records, { includeBypasses: true }).totals.reviews).toBe(3);
  });

  it("counts `days` back from the caller's clock only", () => {
    const nowMs = Date.parse("2026-11-27T00:00:00.000Z");
    expect(aggregateReviewStats(records, { days: 30, nowMs }).totals.reviews).toBe(1);
    expect(aggregateReviewStats(records, { days: 30 }).totals.reviews).toBe(2);
  });

  it("groups by submitter and pairs", () => {
    const bySubmitter = aggregateReviewStats(records, { side: "submitter", by: "family" });
    expect(bySubmitter.groups.map((g) => g.key)).toEqual(["Astra"]);
    const pairs = aggregateReviewStats(records, { side: "pair" });
    expect(pairs.groups[0]?.key).toBe("gpt-6-astra (high) → claude-opus-5-5");
  });
});

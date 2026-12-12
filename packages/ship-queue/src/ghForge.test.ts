// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { ghForge, isTransientGhError } from "./ghForge.ts";
import { readJob, readLog } from "./jobStore.ts";
import { pullRequestPhase } from "./prFlow.ts";
import { fixtureCleanups, makeFixture } from "./testing/shipStepsFixture.ts";
import type { ProcessInput, ProcessResult, ProcessRunner } from "./types.ts";

afterEach(() => {
  for (const cleanup of fixtureCleanups.splice(0)) cleanup();
});

describe("isTransientGhError", () => {
  it("classifies transient GitHub GraphQL, HTTP 5xx, timeout, and transport errors", () => {
    const transientCases: ReadonlyArray<ProcessResult> = [
      {
        exitCode: 1,
        stdout: "",
        stderr:
          "pull request create failed: GraphQL: Something went wrong while executing your query\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "GraphQL: We couldn't respond to your request in time.\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 502: Bad Gateway (https://api.github.com/graphql)\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 503: Service Unavailable\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 504: Gateway Timeout\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 500: Internal Server Error\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: 'Post "https://api.github.com/graphql": read: connection reset by peer\n',
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "context deadline exceeded (Client.Timeout exceeded while awaiting headers)\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "dial tcp: lookup api.github.com: temporary failure in name resolution\n",
      },
      {
        exitCode: 124,
        stdout: "",
        stderr: "ship-queue: process timed out after 30000ms\n",
      },
    ];
    for (const res of transientCases) {
      expect(isTransientGhError(res), res.stderr).toBe(true);
    }
  });

  it("does not treat deterministic 4xx or GraphQL validation failures as transient", () => {
    const permanentCases: ReadonlyArray<ProcessResult> = [
      {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 422: Validation Failed\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 401: Bad credentials\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 403: Resource not accessible by integration\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 404: Not Found\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 501: Not Implemented\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: "pull request create failed: GraphQL: No commits between main and feat/x\n",
      },
      {
        exitCode: 1,
        stdout: "",
        stderr: 'a pull request for branch "feat/x" into branch "main" already exists:\n',
      },
      {
        exitCode: 1,
        stdout: "",
        stderr:
          "pull request create failed: GraphQL: was submitted too quickly; please try again later\n",
      },
      {
        exitCode: 0,
        stdout: "unexpected output without pull url\n",
        stderr: "",
      },
    ];
    for (const res of permanentCases) {
      expect(isTransientGhError(res), res.stderr || res.stdout).toBe(false);
    }
  });
});

describe("ghForge createPullRequest retry and recovery", () => {
  const baseParams = {
    cwd: "/tmp",
    repo: "acme/sample",
    head: "feat/retry",
    base: "main",
    title: "fix: retry",
    body: "Closes #781\n",
  };

  it("retries transient GraphQL 500 and HTTP 5xx errors with bounded backoff and succeeds", async () => {
    const calls: string[] = [];
    const sleeps: number[] = [];
    let createAttempt = 0;
    const run: ProcessRunner = async (input: ProcessInput) => {
      const sub = input.args.slice(0, 2).join(" ");
      calls.push(sub);
      if (sub === "pr list") {
        return { exitCode: 0, stdout: "[]\n", stderr: "" };
      }
      createAttempt += 1;
      if (createAttempt === 1) {
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            "pull request create failed: GraphQL: Something went wrong while executing your query\n",
        };
      }
      if (createAttempt === 2) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "HTTP 502: Bad Gateway\n",
        };
      }
      return {
        exitCode: 0,
        stdout: "https://github.com/acme/sample/pull/782\n",
        stderr: "",
      };
    };

    const forge = ghForge(run, {
      prCreateRetryDelaysMs: [100, 250, 500],
      sleepMs: async (ms) => {
        sleeps.push(ms);
      },
    });
    const pr = await forge.createPullRequest(baseParams);
    expect(pr).toEqual({ number: 782 });
    expect(sleeps).toEqual([100, 250]);
    expect(calls).toEqual(["pr create", "pr list", "pr create", "pr list", "pr create"]);
  });

  it("recovers an already-created PR via findOpenPullRequest before issuing a duplicate create", async () => {
    const calls: string[] = [];
    const sleeps: number[] = [];
    const run: ProcessRunner = async (input: ProcessInput) => {
      const sub = input.args.slice(0, 2).join(" ");
      calls.push(sub);
      if (sub === "pr create") {
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            "pull request create failed: GraphQL: Something went wrong while executing your query\n",
        };
      }
      return { exitCode: 0, stdout: '[{"number": 790}]\n', stderr: "" };
    };

    const forge = ghForge(run, {
      prCreateRetryDelaysMs: [50, 100],
      sleepMs: async (ms) => {
        sleeps.push(ms);
      },
    });
    const pr = await forge.createPullRequest(baseParams);
    expect(pr).toEqual({ number: 790 });
    expect(sleeps).toEqual([50]);
    expect(calls).toEqual(["pr create", "pr list"]);
  });

  it("recovers when findOpenPullRequest fails transiently and retry reports already exists", async () => {
    const calls: string[] = [];
    let listAttempt = 0;
    let createAttempt = 0;
    const run: ProcessRunner = async (input: ProcessInput) => {
      const sub = input.args.slice(0, 2).join(" ");
      calls.push(sub);
      if (sub === "pr list") {
        listAttempt += 1;
        if (listAttempt === 1) {
          return { exitCode: 1, stdout: "", stderr: "HTTP 503: Service Unavailable\n" };
        }
        return { exitCode: 0, stdout: '[{"number": 791}]\n', stderr: "" };
      }
      createAttempt += 1;
      if (createAttempt === 1) {
        return { exitCode: 1, stdout: "", stderr: "read: connection reset by peer\n" };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: 'a pull request for branch "feat/retry" into branch "main" already exists:\n',
      };
    };

    const forge = ghForge(run, {
      prCreateRetryDelaysMs: [10, 20],
      sleepMs: async () => {},
    });
    expect(await forge.createPullRequest(baseParams)).toEqual({ number: 791 });
    expect(calls).toEqual(["pr create", "pr list", "pr create", "pr list"]);
  });

  it("checks findOpenPullRequest after the final transient attempt before failing", async () => {
    let listCalls = 0;
    const run: ProcessRunner = async (input: ProcessInput) => {
      const sub = input.args.slice(0, 2).join(" ");
      if (sub === "pr create") {
        return { exitCode: 1, stdout: "", stderr: "HTTP 504: Gateway Timeout\n" };
      }
      listCalls += 1;
      if (listCalls === 2) {
        return { exitCode: 0, stdout: '[{"number": 795}]\n', stderr: "" };
      }
      return { exitCode: 0, stdout: "[]\n", stderr: "" };
    };

    const forge = ghForge(run, {
      prCreateRetryDelaysMs: [10],
      sleepMs: async () => {},
    });
    expect(await forge.createPullRequest(baseParams)).toEqual({ number: 795 });
    expect(listCalls).toBe(2);
  });

  it("fails immediately without sleeping or retrying on non-transient errors", async () => {
    const calls: string[] = [];
    const sleeps: number[] = [];
    const run: ProcessRunner = async (input: ProcessInput) => {
      calls.push(input.args.slice(0, 2).join(" "));
      return {
        exitCode: 1,
        stdout: "",
        stderr: "HTTP 422: Validation Failed: No commits between main and feat/retry\n",
      };
    };

    const forge = ghForge(run, {
      prCreateRetryDelaysMs: [100, 200],
      sleepMs: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(forge.createPullRequest(baseParams)).rejects.toThrow(
      "gh pr create failed: HTTP 422: Validation Failed: No commits between main and feat/retry",
    );
    expect(calls).toEqual(["pr create"]);
    expect(sleeps).toEqual([]);
  });

  it("throws after exhausting bounded retries when no open PR exists", async () => {
    const sleeps: number[] = [];
    let createCalls = 0;
    const run: ProcessRunner = async (input: ProcessInput) => {
      if (input.args[1] === "list") {
        return { exitCode: 0, stdout: "[]\n", stderr: "" };
      }
      createCalls += 1;
      return {
        exitCode: 1,
        stdout: "",
        stderr:
          "pull request create failed: GraphQL: Something went wrong while executing your query\n",
      };
    };

    const forge = ghForge(run, {
      prCreateRetryDelaysMs: [10, 20],
      sleepMs: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(forge.createPullRequest(baseParams)).rejects.toThrow(
      "gh pr create failed after 3 attempts: pull request create failed: GraphQL: Something went wrong while executing your query",
    );
    expect(createCalls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it("recovers inside pullRequestPhase without failing the job when gh pr create hits GraphQL 500", async () => {
    const fx = makeFixture();
    const wt = fx.worktree("feat/pr-create-recover", { "f.txt": "ok\n" });
    const id = await fx.submit(wt, "feat/pr-create-recover");
    let createCalls = 0;
    const ghRun: ProcessRunner = async (input: ProcessInput) => {
      if (input.args[1] === "list") {
        return { exitCode: 0, stdout: "[]\n", stderr: "" };
      }
      createCalls += 1;
      if (createCalls === 1) {
        return {
          exitCode: 1,
          stdout: "",
          stderr:
            "pull request create failed: GraphQL: Something went wrong while executing your query\n",
        };
      }
      return {
        exitCode: 0,
        stdout: "https://github.com/acme-fixture/sample-repo/pull/88\n",
        stderr: "",
      };
    };
    const deps = {
      ...fx.deps,
      forge: ghForge(ghRun, { prCreateRetryDelaysMs: [5], sleepMs: async () => {} }),
    };

    const res = await pullRequestPhase(deps, readJob(fx.root, id)!);
    expect(res).toEqual({ ok: true, value: 88 });
    expect(readJob(fx.root, id)?.pr).toBe(88);
    expect(fx.markers(id)).toContain("PR=88");
    expect(readLog(fx.root, id)).not.toContain("GraphQL:");
    expect(NodeFS.existsSync(NodePath.join(fx.root, "jobs", id, "work"))).toBe(true);
  });
});

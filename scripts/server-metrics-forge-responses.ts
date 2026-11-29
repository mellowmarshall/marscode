// Fake GitHub GraphQL and REST response builders for scripts/server-metrics-forge.ts.
import * as DateTime from "effect/DateTime";

export interface FakePullRequest {
  readonly number: number;
  readonly head: string;
  oid: string;
}

export interface FakeGitHubIdentity {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
}

const repositorySettings = {
  mergeCommitAllowed: true,
  squashMergeAllowed: true,
  rebaseMergeAllowed: true,
  autoMergeAllowed: false,
  viewerPermission: "ADMIN",
};

const page = <A>(nodes: ReadonlyArray<A>) => ({
  pageInfo: { hasNextPage: false, endCursor: null },
  nodes,
});

export function makeFakeGitHubResponders(
  identity: FakeGitHubIdentity,
  pullRequests: ReadonlyArray<FakePullRequest>,
) {
  const { host, owner, repo } = identity;
  const actor = { __typename: "User", id: "U_bench", login: owner, name: "Bench", avatarUrl: "" };

  /** Every field any of the polled reads selects; decoders ignore the ones a read did not ask for. */
  const pullRequestNode = (pr: FakePullRequest, now: number) => {
    const minute = Math.floor(now / 60_000);
    const at = (offsetMinutes: number) =>
      DateTime.formatIso(DateTime.makeUnsafe((minute - offsetMinutes) * 60_000));
    // The branch PR's CI reruns every other minute, so checks and their rollup keep changing.
    const running = pr.number === 1 && minute % 2 === 0;
    return {
      __typename: "PullRequest",
      id: `PR_bench_${pr.number}`,
      number: pr.number,
      title: `Bench change ${pr.number}`,
      url: `https://${host}/${owner}/${repo}/pull/${pr.number}`,
      body: "A pull request the soak polls.",
      baseRefName: "main",
      headRefName: pr.head,
      headRefOid: pr.oid,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: running ? "BLOCKED" : "CLEAN",
      reviewDecision: null,
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      createdAt: at(600 + pr.number),
      updatedAt: at(0),
      mergedAt: null,
      mergeCommit: null,
      mergedBy: null,
      closedAt: null,
      isCrossRepository: false,
      maintainerCanModify: false,
      headRepository: { name: repo, nameWithOwner: `${owner}/${repo}`, viewerPermission: "ADMIN" },
      headRepositoryOwner: { __typename: "User", login: owner },
      headRef: { id: `REF_bench_${pr.number}` },
      repository: { nameWithOwner: `${owner}/${repo}` },
      author: actor,
      autoMergeRequest: null,
      viewerCanUpdate: true,
      viewerDidAuthor: true,
      viewerCanUpdateBranch: false,
      baseRef: { compare: { behindBy: 0 } },
      reviewRequests: { nodes: [] },
      latestReviews: { nodes: [] },
      labels: { nodes: [] },
      commits: {
        nodes: [
          {
            commit: {
              statusCheckRollup: {
                state: running ? "PENDING" : "SUCCESS",
                contexts: {
                  nodes: [
                    {
                      __typename: "CheckRun",
                      name: "test",
                      status: running ? "IN_PROGRESS" : "COMPLETED",
                      conclusion: running ? null : "SUCCESS",
                      startedAt: at(1),
                      completedAt: running ? null : at(0),
                      detailsUrl: `https://${host}/${owner}/${repo}/actions/runs/${minute}`,
                      checkSuite: {
                        workflowRun: {
                          event: "pull_request",
                          runNumber: minute,
                          workflow: { id: "W_bench", name: "CI" },
                        },
                      },
                    },
                    {
                      __typename: "StatusContext",
                      context: "lint",
                      state: "SUCCESS",
                      targetUrl: null,
                      createdAt: at(5),
                      description: "Lint passed",
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        ],
      },
    };
  };

  /** The `data` of a GraphQL answer, each aliased slice (`_0_repository`) answered on its own. */
  const answer = (
    operation: string,
    variables: Readonly<Record<string, unknown>>,
    now: number,
  ): Record<string, unknown> | undefined => {
    const prefixes = new Set(
      Object.keys(variables).map((name) => /^(_\d+_)?/.exec(name)?.[1] ?? ""),
    );
    if (prefixes.size === 0) prefixes.add("");
    const data: Record<string, unknown> = {};
    for (const prefix of prefixes) {
      const variable = (name: string) => variables[`${prefix}${name}`];
      const byNumber = pullRequests.find((pr) => pr.number === variable("number"));
      const single = byNumber === undefined ? null : pullRequestNode(byNumber, now);
      const all = pullRequests.map((pr) => pullRequestNode(pr, now));
      switch (operation) {
        case "PullRequestsByHead":
        case "PullRequestHeads":
          data[`${prefix}repository`] = {
            pullRequests: page(all.filter((pr) => pr.headRefName === variable("head"))),
          };
          break;
        case "PullRequestList":
          data[`${prefix}repository`] = { pullRequests: page(all) };
          break;
        case "PullRequestSearch":
          data[`${prefix}search`] = page(all);
          break;
        case "PullRequestByNumber":
        case "PullRequestSummary":
        case "PullRequestStats":
        case "PullRequestCheckContexts":
          data[`${prefix}repository`] = { pullRequest: single };
          break;
        case "PullRequestCore":
          data[`${prefix}repository`] = { ...repositorySettings, pullRequest: single };
          break;
        case "RoutingIdentityViewer":
          data[`${prefix}viewer`] = { databaseId: 1, login: owner };
          break;
        case "ActorAvatars": {
          const ids = variable("ids");
          data[`${prefix}nodes`] = (Array.isArray(ids) ? ids : []).map(() => actor);
          break;
        }
        default:
          return undefined;
      }
    }
    return data;
  };

  /** REST answers by path under /api/v3; the body moves each minute where real polling sees change. */
  const restAnswer = (path: string, now: number): unknown => {
    const minute = Math.floor(now / 60_000);
    const repository = `repos/${owner}/${repo}`;
    if (path === "user")
      return { login: owner, id: 1, name: "Bench", avatar_url: "", type: "User" };
    if (path === repository) {
      return {
        id: 1,
        node_id: "R_bench",
        name: repo,
        full_name: `${owner}/${repo}`,
        private: false,
        default_branch: "main",
        html_url: `https://${host}/${owner}/${repo}`,
        owner: { login: owner, id: 1, type: "User" },
        permissions: { admin: true, maintain: true, push: true, triage: true, pull: true },
      };
    }
    if (path === `${repository}/actions/runs`) {
      return {
        total_count: minute % 2 === 0 ? 1 : 0,
        workflow_runs:
          minute % 2 === 0
            ? [
                {
                  id: minute,
                  name: "CI",
                  html_url: `https://${host}/${owner}/${repo}/actions/runs/${minute}`,
                  status: "in_progress",
                },
              ]
            : [],
      };
    }
    return undefined;
  };

  return { answer, restAnswer };
}

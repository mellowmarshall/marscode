// oxlint-disable effecttsgo/global-timers -- intentional boundary outside Effect runtime
import { readRepoVisibility } from "./repoVisibility.ts";
import type { ProcessResult, ProcessRunner, ShipForge } from "./types.ts";

const PR_URL_NUMBER_RE = /\/pull\/(\d+)\s*$/;
const DEFAULT_PR_CREATE_RETRY_DELAYS_MS: ReadonlyArray<number> = [2_000, 5_000, 10_000];
const TIMEOUT_EXIT_CODE = 124;

const TRANSIENT_GH_PATTERNS: ReadonlyArray<RegExp> = [
  /\bGraphQL:[^\n]*(?:something went wrong|internal(?: server)? error|service unavailable|bad gateway|gateway timeout|timed?\s*out|temporarily unavailable|server error|couldn'?t respond[^\n]*in time)/i,
  /\b(?:HTTP\s+50[0234]|status(?:\s+code)?\s*:?\s*50[0234]|500\s+internal server error|502\s+bad gateway|503\s+service unavailable|504\s+gateway timeout)\b/i,
  /\b(?:timed?\s*out|i\/o timeout|context deadline exceeded|ETIMEDOUT|TLS handshake timeout)\b/i,
  /\b(?:connection reset(?: by peer)?|ECONNRESET|ECONNREFUSED|EPIPE|broken pipe|unexpected EOF|server closed idle connection|use of closed network connection|temporary failure in name resolution)\b/i,
];

const PR_ALREADY_EXISTS_RE = /a pull request (?:for branch .* )?already exists/i;

export interface GhForgeOptions {
  readonly sleepMs?: ((ms: number) => Promise<void>) | undefined;
  readonly prCreateRetryDelaysMs?: ReadonlyArray<number> | undefined;
}

export function isTransientGhError(
  res: Pick<ProcessResult, "exitCode" | "stdout" | "stderr">,
): boolean {
  if (res.exitCode === TIMEOUT_EXIT_CODE) return true;
  const text = `${res.stderr}\n${res.stdout}`;
  return TRANSIENT_GH_PATTERNS.some((pattern) => pattern.test(text));
}

function defaultSleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function gh(run: ProcessRunner, cwd: string, args: ReadonlyArray<string>, stdin?: string) {
  return run({ command: "gh", args, cwd, env: { GH_PROMPT_DISABLED: "1" }, stdin });
}

export function ghForge(run: ProcessRunner, options: GhForgeOptions = {}): ShipForge {
  const sleep = options.sleepMs ?? defaultSleepMs;
  const retryDelays = options.prCreateRetryDelaysMs ?? DEFAULT_PR_CREATE_RETRY_DELAYS_MS;

  const findOpenPullRequest: ShipForge["findOpenPullRequest"] = async ({ cwd, repo, head }) => {
    const res = await gh(run, cwd, [
      "pr",
      "list",
      "--repo",
      repo,
      "--head",
      head,
      "--state",
      "open",
      "--json",
      "number",
      "--limit",
      "1",
    ]);
    if (res.exitCode !== 0) throw new Error(`gh pr list failed: ${res.stderr.trim()}`);
    const rows = JSON.parse(res.stdout || "[]") as ReadonlyArray<{ readonly number?: unknown }>;
    const number = rows[0]?.number;
    return typeof number === "number" ? { number } : null;
  };

  const tryRecoverOpenPullRequest = async (input: {
    readonly cwd: string;
    readonly repo: string;
    readonly head: string;
  }) => {
    try {
      return await findOpenPullRequest(input);
    } catch {
      return null;
    }
  };

  return {
    repoVisibility: ({ cwd, repo }) => readRepoVisibility(run, cwd, repo),
    findOpenPullRequest,
    createPullRequest: async ({ cwd, repo, head, base, title, body }) => {
      let lastDetail = "";
      for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
        if (attempt > 0) {
          const existing = await tryRecoverOpenPullRequest({ cwd, repo, head });
          if (existing) return existing;
        }
        const res = await gh(
          run,
          cwd,
          [
            "pr",
            "create",
            "--repo",
            repo,
            "--head",
            head,
            "--base",
            base,
            "--title",
            title,
            "--body-file",
            "-",
          ],
          body,
        );
        const number = PR_URL_NUMBER_RE.exec(res.stdout.trim())?.[1];
        if (res.exitCode === 0 && number) {
          return { number: Number(number) };
        }
        lastDetail = res.stderr.trim() || res.stdout.trim();
        if (attempt > 0 && PR_ALREADY_EXISTS_RE.test(lastDetail)) {
          const existing = await tryRecoverOpenPullRequest({ cwd, repo, head });
          if (existing) return existing;
        }
        if (!isTransientGhError(res)) {
          throw new Error(`gh pr create failed: ${lastDetail}`);
        }
        if (attempt < retryDelays.length) {
          await sleep(Math.max(0, retryDelays[attempt] ?? 0));
          continue;
        }
        const existing = await tryRecoverOpenPullRequest({ cwd, repo, head });
        if (existing) return existing;
      }
      throw new Error(
        retryDelays.length > 0
          ? `gh pr create failed after ${retryDelays.length + 1} attempts: ${lastDetail}`
          : `gh pr create failed: ${lastDetail}`,
      );
    },
    isPullRequestMerged: async ({ cwd, repo, number }) => {
      const res = await gh(run, cwd, [
        "pr",
        "view",
        String(number),
        "--repo",
        repo,
        "--json",
        "state",
      ]);
      if (res.exitCode !== 0) throw new Error(`gh pr view failed: ${res.stderr.trim()}`);
      return (JSON.parse(res.stdout || "{}") as { readonly state?: unknown }).state === "MERGED";
    },
    mergePullRequest: async ({ cwd, repo, number, headSha, title }) => {
      const res = await gh(run, cwd, [
        "pr",
        "merge",
        String(number),
        "--repo",
        repo,
        "--squash",
        "--match-head-commit",
        headSha,
        "--subject",
        `${title} (#${number})`,
      ]);
      return { exitCode: res.exitCode, message: `${res.stdout}${res.stderr}`.trim() };
    },
    commentOnPullRequest: async ({ cwd, repo, number, body }) => {
      const res = await gh(
        run,
        cwd,
        ["pr", "comment", String(number), "--repo", repo, "--body-file", "-"],
        body,
      );
      if (res.exitCode !== 0) {
        throw new Error(`gh pr comment failed: ${res.stderr.trim() || res.stdout.trim()}`);
      }
    },
  };
}

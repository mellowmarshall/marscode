import { classifyProtectedPath } from "@t3tools/guard-protocol/protected-rules";
import {
  displayPath,
  EMPTY_POLICY,
  formatFinding,
  isPrivateRepoHygieneEnforced,
  loadDenylist,
  parsePolicy,
  scanCommits,
  scanText,
  type DenyRule,
  type HygienePolicy,
} from "@t3tools/hygiene";

import { isPrivateVisibility, resolveRepoVisibility } from "./ghVisibility.ts";
import {
  buildGitleaksConfig,
  scanGitRangeWithGitleaks,
  scanTextWithGitleaks,
} from "./gitleaksRun.ts";
import type { HostGuardsConfig } from "./hostConfig.ts";
import { ALLOW_VERDICT, runPushGit, type GuardVerdict, type PushRefUpdate } from "./pushGuard.ts";
import { parseGithubSlug } from "./repoScope.ts";
import { resolveVerifiedUpstreamCommits } from "./upstreamVerify.ts";

export interface PushContentOptions {
  readonly gitleaksBin?: string | null | undefined;
  readonly exceptionsPaths?: ReadonlyArray<string> | undefined;
  readonly denylistPath?: string | undefined;
  readonly testMode?: boolean | undefined;
}

type GitExec = (
  args: ReadonlyArray<string>,
  timeoutMs?: number,
  stdin?: string,
) => ReturnType<typeof runPushGit>;

interface HygieneContext {
  readonly denylist: ReadonlyArray<DenyRule>;
  readonly policy: HygienePolicy;
  readonly targetRepo?: string;
}

const SHA_RE = /^[0-9a-f]{40,64}$/;

function isProtectedAllowlistPath(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return classifyProtectedPath(norm)?.gateId === "allowlist";
}

function readGitBlob(git: GitExec, ref: string, path: string): string | undefined {
  const out = git(["show", `${ref}:${path}`], 10_000);
  return out && out.status === 0 && out.stdout.length > 0 ? out.stdout : undefined;
}

function collectRemoteCommits(
  git: GitExec,
  remote: string,
  pushUrls: ReadonlyArray<string>,
): { readonly known: ReadonlySet<string>; readonly headSha: string | null } | null {
  const targets = pushUrls.length > 0 ? Array.from(new Set(pushUrls)) : [remote];
  const shas = new Set<string>();
  let headSha: string | null = null;
  for (const target of targets) {
    const out = git(["ls-remote", "--", target, "HEAD", "refs/heads/*", "refs/tags/*"], 30_000);
    if (!out || out.status !== 0) return null;
    for (const line of out.stdout.split(/\r?\n/)) {
      const [sha = "", ref = ""] = line.split("\t");
      if (!SHA_RE.test(sha)) continue;
      shas.add(sha);
      if (ref === "HEAD" && headSha === null) headSha = sha;
    }
  }
  if (shas.size === 0) return { known: new Set(), headSha: null };
  const batch = git(
    ["cat-file", "--batch-check=%(objecttype) %(objectname)"],
    15_000,
    `${[...shas].join("\n")}\n`,
  );
  if (!batch || batch.status !== 0) return null;
  const known = new Set<string>();
  for (const line of batch.stdout.split(/\r?\n/)) {
    const [kind, sha] = line.trim().split(/\s+/);
    if (kind === "commit" && sha && SHA_RE.test(sha)) known.add(sha);
  }
  return { known, headSha: headSha && known.has(headSha) ? headSha : null };
}

function resolveBaseRef(git: GitExec, remote: string, remoteHeadSha: string | null): string | null {
  if (remoteHeadSha) return remoteHeadSha;
  for (const candidate of [
    `refs/remotes/${remote}/HEAD^{commit}`,
    "refs/remotes/origin/HEAD^{commit}",
  ]) {
    const out = git(["rev-parse", "--verify", "--quiet", candidate], 10_000);
    const sha = out && out.status === 0 ? out.stdout.trim() : "";
    if (SHA_RE.test(sha)) return sha;
  }
  return null;
}

function scanAnnotatedTagChain(input: {
  readonly git: GitExec;
  readonly env: NodeJS.ProcessEnv;
  readonly srcRef: string;
  readonly dstRef: string;
  readonly remote: string;
  readonly configText: string;
  readonly hygiene: HygieneContext | null;
  readonly gitleaksBin?: string | null | undefined;
}): GuardVerdict {
  let current = input.srcRef;
  for (let depth = 0; depth < 10; depth += 1) {
    const kindRes = input.git(["cat-file", "-t", current], 10_000);
    if (!kindRes || kindRes.status !== 0) {
      return {
        verdict: "deny",
        reason: `host guard push-scan: cannot inspect pushed object ${current} for ${input.dstRef}.`,
      };
    }
    if (kindRes.stdout.trim() !== "tag") return ALLOW_VERDICT;
    const rawRes = input.git(["cat-file", "tag", current], 10_000);
    if (!rawRes || rawRes.status !== 0) {
      return {
        verdict: "deny",
        reason: `host guard push-scan: cannot read annotated tag ${current} for ${input.dstRef}.`,
      };
    }
    const secretVerdict = scanTextWithGitleaks({
      text: rawRes.stdout,
      context: `git push tag ${input.remote} ${input.dstRef}`,
      env: input.env,
      gitleaksBin: input.gitleaksBin,
      configText: input.configText,
    });
    if (secretVerdict.verdict === "deny") return secretVerdict;
    if (input.hygiene) {
      const targetOpts = input.hygiene.targetRepo ? { targetRepo: input.hygiene.targetRepo } : {};
      const findings = [
        ...scanText(input.dstRef, {
          source: `tag:${input.dstRef}`,
          surface: "commit-metadata",
          denylist: input.hygiene.denylist,
          policy: input.hygiene.policy,
          ...targetOpts,
        }),
        ...scanText(rawRes.stdout, {
          source: `tag:${input.dstRef}`,
          surface: "history",
          denylist: input.hygiene.denylist,
          policy: input.hygiene.policy,
          ...targetOpts,
        }),
      ];
      if (findings.length > 0) {
        return {
          verdict: "deny",
          reason: [
            `host guard push-scan: refusing push of tag ${input.dstRef} (${findings.length} hygiene finding(s)):`,
            ...findings.map((f) => `  ${formatFinding(f)}`),
          ].join("\n"),
        };
      }
    }
    const nextObj = /^object ([0-9a-f]{40,64})$/m.exec(rawRes.stdout)?.[1];
    if (!nextObj) return ALLOW_VERDICT;
    current = nextObj;
  }
  return ALLOW_VERDICT;
}

function checkAllowlistEdits(
  git: GitExec,
  rangeArgs: ReadonlyArray<string>,
  mergeCommits: ReadonlyArray<string>,
  dstRef: string,
): GuardVerdict {
  const touched = new Set<string>();
  const nonMerge = git(["log", "--format=", "--name-only", "--no-merges", ...rangeArgs], 30_000);
  if (!nonMerge || nonMerge.status !== 0) {
    return {
      verdict: "deny",
      reason: `host guard push-scan: cannot inspect changed paths for ${dstRef}; refusing unscanned push.`,
    };
  }
  for (const line of nonMerge.stdout.split(/\r?\n/)) {
    const file = line.trim();
    if (file && isProtectedAllowlistPath(file)) touched.add(file);
  }
  for (const mergeSha of mergeCommits) {
    const merged = git(
      ["diff-tree", "--no-commit-id", "--name-only", "-r", "--cc", mergeSha],
      15_000,
    );
    if (!merged || merged.status !== 0) {
      return {
        verdict: "deny",
        reason: `host guard push-scan: cannot inspect merge commit ${mergeSha.slice(0, 12)} for ${dstRef}.`,
      };
    }
    for (const line of merged.stdout.split(/\r?\n/)) {
      const file = line.trim();
      if (file && isProtectedAllowlistPath(file)) touched.add(file);
    }
  }
  if (touched.size === 0) return ALLOW_VERDICT;
  return {
    verdict: "deny",
    reason: `host guard push-scan: refusing direct push to ${dstRef} modifying protected scanner allowlist (${[...touched].join(", ")}). Ship allowlist changes through ship-queue with HOST_GUARD_OVERRIDE.`,
  };
}

export function checkPushContent(input: {
  readonly cwd: string;
  readonly configs: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly config: HostGuardsConfig;
  readonly remote: string;
  readonly urls: ReadonlyArray<string>;
  readonly pushUrls: ReadonlyArray<string>;
  readonly updates: ReadonlyArray<PushRefUpdate>;
  readonly options?: PushContentOptions | undefined;
}): GuardVerdict {
  const sending = input.updates.filter(
    (u) => (u.flag === " " || u.flag === "+" || u.flag === "*") && u.srcRef.length > 0,
  );
  if (sending.length === 0) return ALLOW_VERDICT;

  const git: GitExec = (args, timeoutMs, stdin) =>
    runPushGit(input.cwd, input.configs, args, input.env, input.config, timeoutMs, stdin);

  const remoteState = collectRemoteCommits(git, input.remote, input.pushUrls);
  if (!remoteState) {
    return {
      verdict: "deny",
      reason: `host guard push-scan: could not inspect remote refs on ${input.remote}; refusing unscanned push.`,
    };
  }

  const gitDirRes = git(["rev-parse", "--absolute-git-dir"], 10_000);
  const absGitDir = gitDirRes && gitDirRes.status === 0 ? gitDirRes.stdout.trim() : "";
  if (!absGitDir) {
    return {
      verdict: "deny",
      reason: `host guard push-scan: could not resolve git directory for ${input.remote}; refusing unscanned push.`,
    };
  }
  const baseRef = resolveBaseRef(git, input.remote, remoteState.headSha);
  const baseGitleaksToml = baseRef ? readGitBlob(git, baseRef, ".gitleaks.toml") : undefined;
  const baseGitleaksIgnore = baseRef ? readGitBlob(git, baseRef, ".gitleaksignore") : undefined;
  const configText = buildGitleaksConfig(baseGitleaksToml);

  const slugs = Array.from(
    new Set(
      input.urls
        .map((u) => parseGithubSlug(u))
        .filter((s): s is NonNullable<typeof s> => s !== null)
        .map((s) => `${s.owner}/${s.name}`),
    ),
  );
  const policyOptions = {
    ...(input.options?.exceptionsPaths ? { exceptionsPaths: input.options.exceptionsPaths } : {}),
    ...(input.options?.testMode === true ? { env: input.env, allowEnvOverride: true } : {}),
  };

  let hygieneResult:
    | { readonly ok: true; readonly ctx: HygieneContext | null }
    | { readonly ok: false; readonly verdict: GuardVerdict }
    | null = null;

  const ensureHygiene = ():
    | { readonly ok: true; readonly ctx: HygieneContext | null }
    | { readonly ok: false; readonly verdict: GuardVerdict } => {
    if (hygieneResult !== null) return hygieneResult;
    const visibilities = slugs.map((s) => resolveRepoVisibility(s, input.config, input.env));
    const allPrivate = visibilities.length > 0 && visibilities.every(isPrivateVisibility);
    const enforcedPrivate = allPrivate
      ? slugs.some((s) => isPrivateRepoHygieneEnforced(s, policyOptions))
      : false;
    if (allPrivate && !enforcedPrivate) {
      hygieneResult = { ok: true, ctx: null };
      return hygieneResult;
    }

    const denylist = loadDenylist(input.env, {
      allowEnvOverride: input.options?.testMode === true,
      path: input.options?.denylistPath,
    });
    if (denylist.kind !== "loaded") {
      hygieneResult = {
        ok: false,
        verdict: {
          verdict: "deny",
          reason: `host guard push-scan: private denylist at ${displayPath(denylist.path, input.env)} is ${denylist.kind}; refusing unscanned push.`,
        },
      };
      return hygieneResult;
    }
    let policy = EMPTY_POLICY;
    const rawPolicy = baseRef ? readGitBlob(git, baseRef, "hygiene.exceptions.json") : undefined;
    if (rawPolicy) {
      try {
        policy = parsePolicy(rawPolicy);
      } catch {
        hygieneResult = {
          ok: false,
          verdict: {
            verdict: "deny",
            reason: `host guard push-scan: invalid base hygiene.exceptions.json; refusing unscanned push.`,
          },
        };
        return hygieneResult;
      }
    }
    hygieneResult = {
      ok: true,
      ctx: {
        denylist: denylist.rules,
        policy,
        ...(allPrivate && slugs.length === 1 ? { targetRepo: slugs[0]! } : {}),
      },
    };
    return hygieneResult;
  };

  for (const update of sending) {
    const tagCheck = git(["cat-file", "-t", update.srcRef], 10_000);
    if (tagCheck && tagCheck.status === 0 && tagCheck.stdout.trim() === "tag") {
      const hRes = ensureHygiene();
      if (!hRes.ok) return hRes.verdict;
      const tagVerdict = scanAnnotatedTagChain({
        git,
        env: input.env,
        srcRef: update.srcRef,
        dstRef: update.dstRef,
        remote: input.remote,
        configText,
        hygiene: hRes.ctx,
        gitleaksBin: input.options?.gitleaksBin,
      });
      if (tagVerdict.verdict === "deny") return tagVerdict;
    }

    const tipRes = git(["rev-parse", "--verify", "--quiet", `${update.srcRef}^{commit}`], 10_000);
    const tipSha = tipRes && tipRes.status === 0 ? tipRes.stdout.trim() : "";
    if (!SHA_RE.test(tipSha)) {
      return {
        verdict: "deny",
        reason: `host guard push-scan: pushed ref ${update.srcRef} (${update.dstRef}) is not a commit.`,
      };
    }

    const stdinLines =
      [tipSha, ...[...remoteState.known].map((sha) => `^${sha}`)].join("\n") + "\n";
    const revRes = git(["rev-list", "--topo-order", "--parents", "--stdin"], 30_000, stdinLines);
    if (!revRes || revRes.status !== 0) {
      return {
        verdict: "deny",
        reason: `host guard push-scan: cannot enumerate pushed commits for ${update.dstRef}.`,
      };
    }

    const newCommits = new Set<string>();
    const commitParents = new Map<string, ReadonlyArray<string>>();
    const mergeCommits: string[] = [];
    for (const line of revRes.stdout.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/).filter(Boolean);
      const sha = parts[0];
      if (!sha || !SHA_RE.test(sha)) continue;
      const parents = parts.slice(1).filter((p) => SHA_RE.test(p));
      newCommits.add(sha);
      commitParents.set(sha, parents);
      if (parents.length > 1) mergeCommits.push(sha);
    }
    if (newCommits.size === 0) continue;

    const boundaryParents = new Set<string>();
    for (const parents of commitParents.values()) {
      for (const p of parents) {
        if (!newCommits.has(p)) boundaryParents.add(p);
      }
    }
    const rangeArgs = [tipSha, ...[...boundaryParents].map((p) => `^${p}`)];

    const allowlistVerdict = checkAllowlistEdits(git, rangeArgs, mergeCommits, update.dstRef);
    if (allowlistVerdict.verdict === "deny") return allowlistVerdict;

    const secretVerdict = scanGitRangeWithGitleaks({
      cwd: input.cwd,
      gitDir: absGitDir,
      rangeArgs,
      configText,
      ignoreText: baseGitleaksIgnore,
      label: `${input.remote} ${update.dstRef}`,
      env: input.env,
      gitleaksBin: input.options?.gitleaksBin,
    });
    if (secretVerdict.verdict === "deny") return secretVerdict;

    const hRes = ensureHygiene();
    if (!hRes.ok) return hRes.verdict;
    if (hRes.ctx) {
      const verifiedUpstreamCommits = resolveVerifiedUpstreamCommits({
        upstreamRepositories: hRes.ctx.policy.upstreamRepositories ?? [],
        newCommits,
        commitParents,
        mergeCommits,
        config: input.config,
        env: input.env,
        testMode: input.options?.testMode === true,
      });
      const findings = scanCommits(input.cwd, rangeArgs, {
        denylist: hRes.ctx.denylist,
        policy: hRes.ctx.policy,
        ...(verifiedUpstreamCommits.size > 0 ? { verifiedUpstreamCommits } : {}),
        ...(hRes.ctx.targetRepo ? { targetRepo: hRes.ctx.targetRepo } : {}),
      });
      if (findings.length > 0) {
        return {
          verdict: "deny",
          reason: [
            `host guard push-scan: refusing push to ${input.remote} ${update.dstRef} (${findings.length} PLAYBOOK §16 finding(s)):`,
            ...findings.map((f) => `  ${formatFinding(f)}`),
          ].join("\n"),
        };
      }
    }
  }
  return ALLOW_VERDICT;
}

import { shellSingleQuote } from "@t3tools/ssh/command";

import type { CiSlotMode } from "./ciSlot.ts";
import { buildRemoteSlotDropScript, buildRemoteSlotSetupScript } from "./ciSlotRemote.ts";
import { ciLiveLogPath } from "./ciLiveLog.ts";
import type { CiHostEntry } from "./ciHosts.ts";
import type { CiServicePlan } from "./ciServicesPlan.ts";
import { evidenceDir, evidencePackScript, unpackEvidence } from "./ciEvidence.ts";
import { remoteServiceShell, startCiServices, stopCiServices } from "./ciServicesRun.ts";
import { declaredStepPaths, type ShipDeclaration } from "./declaration.ts";
import { git } from "./gitQueries.ts";
import {
  buildRemotePassProofScript,
  parseRemotePassProof,
  type RemotePassProof,
} from "./remotePassProof.ts";
import { runRemoteStep, type StepJobContext } from "./stepRunner.ts";
import { sshRemoteCommandRunner, type RemoteCommandRunner } from "./sshExec.ts";
import { buildToolchainShellSetup, formatDataRootShell } from "./toolchainEnv.ts";
import type { ProcessResult, ProcessRunner } from "./types.ts";

const NAME_RE = /^[A-Za-z0-9._-]+$/;
const GH_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
/** The remote step runner's `cd <worktree> || exit 99`: the host, not the step, failed. */
export const REMOTE_INFRA_EXIT = 99;
/** ssh's own exit when the connection fails or drops. */
const SSH_LOST_EXIT = 255;

export interface RemoteStep {
  readonly name: string;
  readonly cmdline: string;
  readonly withholdSecrets: boolean;
  readonly timeoutMs: number;
  /** Stamp the step's output for the CI run judge (PLAYBOOK §14). */
  readonly stamp?: boolean | undefined;
}

export type RemoteCiResult =
  | { readonly kind: "infra"; readonly detail: string }
  /** The job's own files refuse its services there: no other host would start them either. */
  | { readonly kind: "refused"; readonly detail: string }
  | { readonly kind: "ran"; readonly passProof?: RemotePassProof | undefined };

export interface RemoteCiInput {
  readonly host: CiHostEntry & { readonly ssh: string };
  readonly decl: ShipDeclaration;
  readonly ctx: StepJobContext & { readonly ontoSha: string; readonly tipSha: string };
  readonly body: string;
  readonly steps: ReadonlyArray<RemoteStep>;
  readonly secrets: Readonly<Record<string, string>>;
  /** The job's CI services, started in the run's worktree before the first step. */
  readonly services?: CiServicePlan | null | undefined;
  /** Each services setup and teardown, timed, for the job's own record. */
  readonly onServiceTiming?: ((name: string, ms: number, ok: boolean) => void) | undefined;
  /** Host probe script to capture remote checkout + tool proof before teardown when steps pass. */
  readonly passProbeScript?: string | undefined;
  readonly run: ProcessRunner;
  readonly runRemote?: RemoteCommandRunner | undefined;
  readonly log: (text: string) => void;
  /** Polled while remote steps run so cancellation promptly stops a hung step. */
  readonly isCancelled?: (() => boolean) | undefined;
  /** Called after each step; returning false stops the run (a failed step). */
  readonly onStep: (step: RemoteStep, res: ProcessResult, ms: number) => boolean;
  readonly nowMs: () => number;
}

const ciRef = (jobId: string, name: "steps" | "base" | "active") => `refs/ci/${jobId}/${name}`;
const ciBranch = (jobId: string) => `ship-queue-ci-${jobId}`;

function remoteBaseRef(baseRef: string): string {
  if (baseRef.startsWith("refs/")) return baseRef;
  return `refs/remotes/${baseRef || "origin/main"}`;
}

/**
 * Ensures the remote SSH host has a git checkout at `~/Dev/<ship_repo>`:
 * reuses an existing checkout, else tries `git clone` -> `gh repo clone` -> empty `git init`
 * bootstrap so the immediately following `git push --force` transfers all commits over SSH even
 * for private repositories on credential-free CI workers.
 */
/**
 * Ensures the remote SSH host has a git checkout at `~/Dev/<ship_repo>`:
 * reuses an existing checkout, else stages in a private `mktemp -d` directory (`git clone` ->
 * `gh repo clone` -> empty `git init` bootstrap) and publishes atomically under a short `mkdir`
 * lock without ever recursively deleting `~/Dev/<ship_repo>`.
 */
function ensureCloneScript(setup: string, repo: string, ghRepo: string): string {
  const dir = `"$HOME/Dev/"${shellSingleQuote(repo)}`;
  const tmpTemplate = `"$HOME/Dev/.ship-queue-clone-"${shellSingleQuote(repo)}".XXXXXX"`;
  const lockDir = `"$HOME/Dev/.ship-queue-clone-"${shellSingleQuote(repo)}".lock"`;
  const url = shellSingleQuote(`https://github.com/${ghRepo}.git`);
  const slug = shellSingleQuote(ghRepo);
  return `${setup}
d=${dir}
if git -C "$d" rev-parse --git-dir >/dev/null 2>&1; then
  echo "ok $d"
elif [ -e "$d" ] && [ -n "$(ls -A "$d" 2>/dev/null)" ]; then
  echo "destination $d exists and is not a git repository" >&2
  exit 1
else
  mkdir -p "$HOME/Dev"
  tmp=$(mktemp -d ${tmpTemplate}) || exit 1
  lock=${lockDir}
  locked=0
  trap 'rm -rf "$tmp"; [ "$locked" = 1 ] && rmdir "$lock" 2>/dev/null || true' EXIT
  act=""
  if GIT_TERMINAL_PROMPT=0 git -c http.lowSpeedLimit=1024 -c http.lowSpeedTime=15 clone -q ${url} "$tmp/repo" >/dev/null 2>&1; then
    act="cloned"
  else
    rm -rf "$tmp/repo"
    if command -v gh >/dev/null 2>&1 && GIT_TERMINAL_PROMPT=0 gh repo clone ${slug} "$tmp/repo" -- -q >/dev/null 2>&1; then
      act="cloned"
    else
      rm -rf "$tmp/repo"
      mkdir -p "$tmp/repo" && git init -q "$tmp/repo" && git -C "$tmp/repo" remote add origin ${url} && act="bootstrapped"
    fi
  fi
  [ -n "$act" ] || exit 1
  i=0
  while ! mkdir "$lock" 2>/dev/null; do
    i=$((i + 1))
    [ "$i" -ge 50 ] && break
    sleep 0.1 2>/dev/null || sleep 1
  done
  [ "$i" -lt 50 ] && locked=1
  if git -C "$d" rev-parse --git-dir >/dev/null 2>&1; then
    echo "ok $d"
  else
    rmdir "$d" 2>/dev/null || true
    if [ ! -e "$d" ] && mv "$tmp/repo" "$d"; then
      echo "$act $d"
    elif git -C "$d" rev-parse --git-dir >/dev/null 2>&1; then
      echo "ok $d"
    else
      echo "destination $d exists and is not a git repository" >&2
      exit 1
    fi
  fi
fi`;
}

function dropRefs(jobId: string): ReadonlyArray<string> {
  return (["steps", "base", "active"] as const).map((r) => ciRef(jobId, r));
}

function lastLine(text: string, prefix: string): string | null {
  const line = text
    .trim()
    .split("\n")
    .toReversed()
    .find((l) => l.startsWith(prefix));
  return line ? line.slice(prefix.length).trim() : null;
}

/** A failed step's declared evidence, packed on the host and unpacked into the job's directory. */
async function fetchEvidence(
  input: RemoteCiInput,
  runRemote: RemoteCommandRunner,
  setup: string,
  worktree: string,
  exitCode: number,
): Promise<void> {
  const paths = input.decl.ciEvidence;
  if (paths.length === 0 || exitCode === REMOTE_INFRA_EXIT) return;
  const pack = await runRemote(
    input.host.ssh,
    `${setup}\ncd ${shellSingleQuote(worktree)} || exit 0\n${evidencePackScript({ jobId: input.ctx.jobId, exitCode, paths })}`,
    { timeoutMs: 600_000 },
  ).catch((err: unknown) => ({ exitCode: 255, stdout: "", stderr: String(err) }));
  const dest = evidenceDir(input.ctx.queueRoot, input.ctx.jobId, input.host.name);
  const out = await unpackEvidence({ run: input.run, base64: pack.stdout, dest });
  input.log(
    out.ok
      ? `CI evidence from ${input.host.name}: ${dest} (${out.files} file(s); kept and dropped: ${dest}/.ship-queue-evidence.txt)`
      : `no CI evidence came back from ${input.host.name} (${out.why})`,
  );
}

/**
 * Runs the declared steps on `host`. The run's refs are pushed fresh into the host's checkout, so
 * the host never needs GitHub credentials to fetch them. Any failure before a step runs is
 * `infra`: the caller runs the steps on this host instead.
 */
export async function runRemoteCi(input: RemoteCiInput): Promise<RemoteCiResult> {
  const { host, decl, ctx } = input;
  const ghRepo = decl.ghRepo || ctx.ghRepo || "";
  const repo = decl.repo || ghRepo.split("/")[1] || "";
  if (!NAME_RE.test(repo) || !GH_REPO_RE.test(ghRepo) || !NAME_RE.test(ctx.jobId)) {
    return { kind: "infra", detail: `repo '${repo}' or '${ghRepo}' is not a safe remote path` };
  }
  const runRemote = input.runRemote ?? sshRemoteCommandRunner;
  let dataRootShell: string;
  try {
    dataRootShell = formatDataRootShell(host.data_root);
  } catch (err) {
    return { kind: "infra", detail: err instanceof Error ? err.message : String(err) };
  }
  const setup = buildToolchainShellSetup({ dataRootShell });

  const clone = await runRemote(host.ssh, ensureCloneScript(setup, repo, ghRepo), {
    timeoutMs: 900_000,
  });
  const cloneDir =
    lastLine(clone.stdout, "ok ") ??
    lastLine(clone.stdout, "cloned ") ??
    lastLine(clone.stdout, "bootstrapped ");
  if (clone.exitCode !== 0 || !cloneDir) {
    return {
      kind: "infra",
      detail: `no checkout of ${ghRepo} on ${host.name}: ${clone.stderr.trim() || `exit ${clone.exitCode}`}`,
    };
  }

  const push = await git(input.run, ctx.worktree, [
    "-c",
    "core.sshCommand=ssh -o BatchMode=yes",
    "push",
    "--force",
    "-q",
    `ssh://${host.ssh}${cloneDir}`,
    `${ctx.tipSha}:${ciRef(ctx.jobId, "steps")}`,
    `${ctx.ontoSha}:${ciRef(ctx.jobId, "base")}`,
    `${ctx.tipSha}:${ciRef(ctx.jobId, "active")}`,
    `${ctx.ontoSha}:${remoteBaseRef(decl.baseRef)}`,
  ]);
  const key = ghRepo.replace("/", "_");
  const drop = async (worktree: string, slotMode: CiSlotMode, cargoTarget?: string) => {
    await runRemote(
      host.ssh,
      buildRemoteSlotDropScript({
        setup,
        clone: cloneDir,
        worktree,
        jobId: ctx.jobId,
        slotMode,
        dataRootShell,
        key,
        cargoTarget,
        ephemeralBranch: ciBranch(ctx.jobId),
        refs: dropRefs(ctx.jobId),
      }),
      { timeoutMs: 120_000 },
    );
  };
  if (push.exitCode !== 0) {
    await drop(`${cloneDir}/.ship-queue-none`, "ephemeral");
    return {
      kind: "infra",
      detail: `push to ${host.name} failed: ${push.stderr.trim() || `exit ${push.exitCode}`}`,
    };
  }

  const prepared = await runRemote(
    host.ssh,
    buildRemoteSlotSetupScript({
      setup,
      clone: cloneDir,
      dataRootShell,
      key,
      jobId: ctx.jobId,
      activeRef: ciRef(ctx.jobId, "active"),
      stepsRef: ciRef(ctx.jobId, "steps"),
      ephemeralBranch: ciBranch(ctx.jobId),
      paths: declaredStepPaths(decl),
      hasBody: input.body !== "",
    }),
    { stdin: input.body, timeoutMs: 900_000 },
  );
  const worktree = lastLine(prepared.stdout, "wt ");
  const rawMode = lastLine(prepared.stdout, "slot_mode ");
  const slotMode: CiSlotMode = rawMode === "slot-0" ? "slot-0" : "ephemeral";
  const cargoTarget = lastLine(prepared.stdout, "cargo_target ") ?? undefined;
  if (prepared.exitCode !== 0 || !worktree) {
    await drop(worktree ?? `${cloneDir}/.ship-queue-none`, slotMode, cargoTarget);
    return {
      kind: "infra",
      detail: `setup on ${host.name} failed: ${`${prepared.stdout}${prepared.stderr}`.trim() || `exit ${prepared.exitCode}`}`,
    };
  }

  const services = input.services ?? null;
  const serviceShell = remoteServiceShell({
    runRemote,
    ssh: host.ssh,
    toolchainSetup: setup,
    worktree,
  });
  try {
    let stepCtx: StepJobContext & { readonly ontoSha: string; readonly tipSha: string } = {
      ...ctx,
      hostIpcFactor: host.ipc_factor,
      ...(cargoTarget ? { cargoTargetDir: cargoTarget } : {}),
    };
    if (services) {
      const started = await startCiServices(serviceShell, services, input.log);
      input.onServiceTiming?.("ci_services_up", started.setupMs, started.kind === "up");
      if (started.kind === "refused") return { kind: "refused", detail: started.reason };
      if (started.kind === "failed") {
        return { kind: "infra", detail: `services on ${host.name}: ${started.reason}` };
      }
      stepCtx = { ...stepCtx, ciServiceEnv: started.env };
    }
    input.log(`running CI on ${host.name} (${slotMode} worktree ${worktree} of ${cloneDir})`);
    let stopped = false;
    for (const [index, step] of input.steps.entries()) {
      const started = input.nowMs();
      const res = await runRemoteStep({
        sshAlias: host.ssh,
        remoteWorktree: worktree,
        remoteDataRootDeclared: host.data_root,
        ctx: stepCtx,
        cmdline: step.cmdline,
        secrets: input.secrets,
        withholdSecrets: step.withholdSecrets,
        timeoutMs: step.timeoutMs,
        stamp: step.stamp,
        supervise: {
          liveLogPath: ciLiveLogPath(ctx.queueRoot, ctx.jobId),
          jobId: ctx.jobId,
          label: `${step.name} on ${host.name}`,
          log: input.log,
          isCancelled: input.isCancelled,
        },
        runRemote,
      });
      if (res.exitCode === SSH_LOST_EXIT || (index === 0 && res.exitCode === REMOTE_INFRA_EXIT)) {
        const lastErr = (res.stderr.trim() || res.stdout.trim()).split("\n").at(-1) ?? "";
        return {
          kind: "infra",
          detail: `${host.name} lost ${step.name} (exit ${res.exitCode}): ${lastErr}`,
        };
      }
      const passed = input.onStep(step, res, input.nowMs() - started);
      if (res.exitCode !== 0) {
        await fetchEvidence(input, runRemote, setup, worktree, res.exitCode);
      }
      if (!passed) {
        stopped = true;
        break;
      }
    }
    let passProof: RemotePassProof | undefined;
    if (!stopped && input.steps.length > 0 && input.passProbeScript) {
      const proofScript = buildRemotePassProofScript({
        setup,
        worktree,
        excludes: input.decl.passExcludes,
        probeScript: input.passProbeScript,
      });
      const proofRes = await runRemote(host.ssh, proofScript, { timeoutMs: 120_000 }).catch(
        () => null,
      );
      if (proofRes && proofRes.exitCode === 0) {
        passProof = parseRemotePassProof(proofRes.stdout);
      }
    }
    return {
      kind: "ran",
      ...(passProof ? { passProof } : {}),
    };
  } finally {
    // Pass, fail, a lost step or a cancel: the job's project goes before its worktree.
    if (services) {
      const stopped = await stopCiServices(serviceShell, services, input.log);
      input.onServiceTiming?.("ci_services_down", stopped.teardownMs, stopped.ok);
    }
    await drop(worktree, slotMode, cargoTarget);
  }
}

// @effect-diagnostics nodeBuiltinImport:off - Declaration-driven local and remote CI step runner sharing one unified toolchain env.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { shellSingleQuote } from "@t3tools/ssh/command";

import type { CiToolEntry } from "./ciHosts.ts";
import { ciEnvSourceShell, isStepEnvName, wrapArgvWithCiEnv } from "./ciEnvFile.ts";
import { PTRACE_INCOMPATIBLE_OUTPUT_RE, wrapLocalArgvWithExecveTrace } from "./ciExecveCapture.ts";
import { buildRemoteExecveTraceWrapperLine } from "./ciExecveRemote.ts";
import {
  buildRemotePathConfinementScript,
  materializeConfinedBinDir,
  resolveConfinedCiToolPlan,
  trackedCatalogToolchain,
} from "./ciPathConfinement.ts";
import { STAMP_PY, stampedArgv } from "./ciStageStamp.ts";
import type { ShipDeclaration } from "./declaration.ts";
import { formatSecretStdinPayload } from "./dopplerBroker.ts";
import { HOST_MEDIA_ENV_SH, readHostMediaEnv } from "./hostMediaEnv.ts";
import { jobEvidenceDir } from "./jobStore.ts";
import { sshRemoteCommandRunner, type RemoteCommandRunner } from "./sshExec.ts";
import { allowlistedStepBaseEnv, buildRemoteEnvAllowlistScript } from "./stepEnv.ts";
import {
  buildToolchainEnv,
  buildToolchainShellSetup,
  formatDataRootShell,
} from "./toolchainEnv.ts";
import type { ProcessResult, ProcessRunner, StepSuperviseOptions } from "./types.ts";

export type StepMode = "plain" | "stage" | "ci" | "post-merge";

/**
 * Builtin-only remote secret reader (no single quotes; runs inside remote bash -c). The allowlist
 * scrub runs first and already drops these names; the leading unsets stay as a second layer so the
 * reader never inherits a host credential if it is ever run without the scrub.
 */
const REMOTE_SECRET_READER =
  'unset CLOUDFLARE_API_TOKEN DOPPLER_TOKEN FLY_API_TOKEN FLY_ACCESS_TOKEN HCLOUD_TOKEN NEON_API_KEY OP_SERVICE_ACCOUNT_TOKEN; for l in $(compgen -v DOPPLER_TOKEN_) $(compgen -v DOPPLER_CONFIGS_); do unset "$l"; done; while IFS= read -r l && [ -n "$l" ]; do case "${l%%=*}" in CLOUDFLARE_API_TOKEN|HCLOUD_TOKEN|NEON_API_KEY|OP_SERVICE_ACCOUNT_TOKEN) export "${l%%=*}=${l#*=}" ;; FLY_API_TOKEN) export FLY_API_TOKEN="${l#*=}" FLY_ACCESS_TOKEN="${l#*=}" ;; DOPPLER_TOKEN_*|DOPPLER_CONFIGS_*) case "${l%%=*}" in *[!A-Z0-9_]*) ;; *) export "${l%%=*}=${l#*=}" ;; esac ;; esac; done; unset l';

export interface StepJobContext {
  readonly jobId: string;
  readonly repo: string;
  readonly primary: string;
  readonly worktree: string;
  readonly branch: string;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly ontoSha?: string | undefined;
  readonly tipSha?: string | undefined;
  readonly ghRepo?: string | undefined;
  readonly queueRoot: string;
  readonly stepTree: string;
  readonly dataRoot: string;
  readonly pr?: number | undefined;
  readonly worktreeRoot?: string | undefined;
  readonly jobsBehind?: number | undefined;
  /** The owner approved this job's protected diff at the house gate: `playbook check` reads it. */
  readonly ownerApproved?: boolean | undefined;
  /** `ship_ci_env`, relative to the worktree: a CI step's shell sources it first. */
  readonly ciEnvFile?: string | undefined;
  /** The PR body a CI step reads (SHIP_QUEUE_BODYFILE); absent for a gate that gets none. */
  readonly bodyFile?: string | undefined;
  /** What the job's started services give a CI step (`SHIP_QUEUE_CI_SERVICES`, the project). */
  readonly ciServiceEnv?: Readonly<Record<string, string>> | undefined;
  /** Host single-thread speed factor from `ci-hosts.json` (`PLAYBOOK_HOST_IPC_FACTOR`). */
  readonly hostIpcFactor?: number | undefined;
  /** Declared CI tool specs for strict POSIX PATH confinement (`[]` confines to POSIX + base). */
  readonly confinedPathTools?: ReadonlyArray<string> | undefined;
  /** Optional explicit directory for the confined PATH bin dir (default: job work `ci-bin`). */
  readonly confinedBinDir?: string | undefined;
  /** Toolchain catalog governing confined PATH binaries (defaults to tracked `ci-hosts.json`). */
  readonly toolchain?: Readonly<Record<string, CiToolEntry>> | undefined;
}

export interface LocalStepInput {
  readonly mode: StepMode;
  readonly ctx: StepJobContext;
  readonly cmdline: string;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly cwd?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
  readonly secrets?: Readonly<Record<string, string>> | undefined;
  readonly withholdSecrets?: boolean | undefined;
  /** The step writes to or fetches from the forge (`ship_merge`, post-merge): it gets the forge's credentials. */
  readonly forge?: boolean | undefined;
  /** An executable git hook run in place of a declared script: its own path, git's arguments and stdin. */
  readonly hook?: StepHook | undefined;
  readonly timeoutMs?: number | undefined;
  /** The step's output stamped line by line, stdout and stderr merged, for the CI run judge. */
  readonly stamp?: boolean | undefined;
  readonly postgresLibDir?: string | undefined;
  readonly postgresShareDir?: string | undefined;
  readonly supervise?: StepSuperviseOptions | undefined;
  /** Optional local file path for passive `strace --seccomp-bpf` execve capture in `ci` mode. */
  readonly traceFile?: string | undefined;
  readonly run: ProcessRunner;
}

export interface StepHook {
  readonly path: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin: string;
}

export interface RemoteStepInput {
  readonly sshAlias: string;
  readonly remoteWorktree: string;
  readonly remoteDataRootDeclared: string;
  readonly ctx: StepJobContext;
  readonly cmdline: string;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly secrets?: Readonly<Record<string, string>> | undefined;
  readonly withholdSecrets?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly stamp?: boolean | undefined;
  readonly supervise?: StepSuperviseOptions | undefined;
  /** Optional basename under `$sq_g` for passive `strace --seccomp-bpf` execve capture. */
  readonly traceFileName?: string | undefined;
  readonly runRemote?: RemoteCommandRunner | undefined;
}

/** Validates that a declared step command line starts with a safe repo-relative script path. */
export function parseSafeStepCommand(
  cmdline: string,
):
  | { readonly ok: true; readonly script: string; readonly args: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: string } {
  if (/[\r\n\0]/.test(cmdline)) {
    return { ok: false, error: "step command contains control characters" };
  }
  const words = cmdline.trim().split(/\s+/).filter(Boolean);
  const relScript = words[0];
  if (!relScript) {
    return { ok: false, error: "step command is empty" };
  }
  const segments = relScript.split("/");
  if (relScript.startsWith("/") || segments.includes("..") || segments.includes(".")) {
    return { ok: false, error: `step script '${relScript}' is outside the base tree` };
  }
  return { ok: true, script: relScript, args: words.slice(1) };
}

/** Resolves a declared step command line to `[bash, <stepTree>/<script>, ...args]`. */
export function resolveStepArgv(
  stepTree: string,
  cmdline: string,
  extraArgs: ReadonlyArray<string> = [],
):
  | { readonly ok: true; readonly argv: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: string } {
  const parsed = parseSafeStepCommand(cmdline);
  if (!parsed.ok) return parsed;
  const scriptPath = NodePath.join(stepTree, parsed.script);
  if (!NodeFS.existsSync(scriptPath) || !NodeFS.statSync(scriptPath).isFile()) {
    return { ok: false, error: `'${parsed.script}' is not in the base tree (${stepTree})` };
  }
  return { ok: true, argv: ["bash", scriptPath, ...parsed.args, ...extraArgs] };
}

/** Scales a CI step timeout inversely for slower hosts (`ipc_factor < 1`). */
export function effectiveCiTimeoutMs(
  timeoutMs: number | undefined,
  hostIpcFactor: number | undefined,
): number | undefined {
  if (
    timeoutMs === undefined ||
    hostIpcFactor === undefined ||
    !Number.isFinite(hostIpcFactor) ||
    hostIpcFactor < 0.1 ||
    hostIpcFactor >= 1
  ) {
    return timeoutMs;
  }
  return Math.round(timeoutMs / hostIpcFactor);
}

/** Short per-job Unix socket path (fits macOS's 104-byte `sun_path` limit). */
export function buildSccacheSocketPath(jobId: string): string {
  const safeId = jobId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 32) || "job";
  return `/tmp/sq-sc-${safeId}.sock`;
}

/**
 * Builds the environment for local step execution using the ONE unified `buildToolchainEnv`,
 * from the worker variables `stepEnv.ts` allows only. In `ci` mode it adds the declared secrets.
 */
export function buildLocalStepEnv(input: {
  readonly mode: StepMode;
  readonly ctx: StepJobContext;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly homeDir?: string | undefined;
  readonly secrets?: Readonly<Record<string, string>> | undefined;
  readonly withholdSecrets?: boolean | undefined;
  readonly forge?: boolean | undefined;
  readonly postgresLibDir?: string | undefined;
  readonly postgresShareDir?: string | undefined;
}): Record<string, string> {
  const base = allowlistedStepBaseEnv(input.baseEnv ?? process.env, { forge: input.forge });
  const env = buildToolchainEnv(base, {
    homeDir: input.homeDir,
    dataRoot: input.ctx.dataRoot,
    worktreeDir: input.ctx.worktree,
    sccacheSocketPath: buildSccacheSocketPath(input.ctx.jobId),
    postgresLibDir: input.postgresLibDir,
    postgresShareDir: input.postgresShareDir,
  });

  env.SHIP_QUEUE_JOB = input.ctx.jobId;
  env.SHIP_QUEUE_REPO = input.ctx.repo;
  env.SHIP_QUEUE_PRIMARY = input.ctx.primary;
  env.SHIP_QUEUE_BASE_REF = input.ctx.baseRef;
  env.SHIP_QUEUE_BASE_SHA = input.ctx.baseSha;
  env.SHIP_QUEUE_BASE_TREE = input.ctx.stepTree;
  env.SHIP_QUEUE_WORKTREE = input.ctx.worktree;
  env.SHIP_QUEUE_BRANCH = input.ctx.branch;
  env.SHIP_QUEUE_ROOT = input.ctx.queueRoot;
  env.SHIP_QUEUE_STATE = NodePath.join(input.ctx.queueRoot, "repos", input.ctx.repo);
  env.SHIP_QUEUE_REASON_FILE = NodePath.join(
    input.ctx.queueRoot,
    "jobs",
    input.ctx.jobId,
    "work",
    "reason",
  );
  env.PLAYBOOK_EVIDENCE_DIR = jobEvidenceDir(input.ctx.queueRoot, input.ctx.jobId);
  env.PLAYBOOK_EVIDENCE_JOB = input.ctx.jobId;
  if (input.ctx.ghRepo) env.SHIP_QUEUE_GH_REPO = input.ctx.ghRepo;
  if (input.ctx.ontoSha) env.SHIP_QUEUE_ONTO = input.ctx.ontoSha;
  if (input.ctx.tipSha) env.SHIP_QUEUE_TIP = input.ctx.tipSha;
  if (input.ctx.pr !== undefined) env.SHIP_QUEUE_PR = String(input.ctx.pr);
  if (input.ctx.worktreeRoot) env.SHIP_QUEUE_WORKTREE_ROOT = input.ctx.worktreeRoot;
  if (input.ctx.jobsBehind !== undefined) {
    env.SHIP_QUEUE_JOBS_BEHIND = String(input.ctx.jobsBehind);
  }
  if (input.ctx.ownerApproved) env.SHIP_QUEUE_OWNER_APPROVED = "1";

  if (input.mode === "ci") {
    env.SHIP_QUEUE_CI = "1";
    // Test runners read CI (focused tests fail under it); the allowlist drops the worker's own.
    env.CI = "1";
    if (env.RUSTC_WRAPPER === "sccache") {
      env.CARGO_INCREMENTAL = "0";
    }
    if (input.ctx.bodyFile) env.SHIP_QUEUE_BODYFILE = input.ctx.bodyFile;
    env.PLAYBOOK_HOST_IPC_FACTOR = String(input.ctx.hostIpcFactor ?? 1);
    // An empty Doppler config dir: the CLI never falls back to this host's own login.
    env.DOPPLER_CONFIG_DIR = NodePath.join(
      input.ctx.queueRoot,
      "jobs",
      input.ctx.jobId,
      "doppler-config",
    );
    // The host's browser GPU path and WebKit video word, as its probes recorded them.
    Object.assign(env, readHostMediaEnv(input.homeDir ?? NodeOS.homedir()));
    for (const [key, value] of Object.entries(input.ctx.ciServiceEnv ?? {})) {
      if (isStepEnvName(key)) env[key] = value;
    }
    if (!input.withholdSecrets && input.secrets) {
      for (const [key, value] of Object.entries(input.secrets)) {
        env[key] = value;
        if (key === "FLY_API_TOKEN") env.FLY_ACCESS_TOKEN = value;
      }
    }
  }
  return env;
}

/** Runs one declared step locally via the injected `ProcessRunner`. */
export async function runLocalStep(input: LocalStepInput): Promise<ProcessResult> {
  const resolved = input.hook
    ? ({ ok: true, argv: [input.hook.path, ...input.hook.args] } as const)
    : resolveStepArgv(input.ctx.stepTree, input.cmdline, input.extraArgs);
  if (!resolved.ok) {
    return { exitCode: 1, stdout: "", stderr: `ship-queue: ${resolved.error}\n` };
  }
  const env = buildLocalStepEnv({
    mode: input.mode,
    ctx: input.ctx,
    baseEnv: input.baseEnv,
    homeDir: input.homeDir,
    secrets: input.secrets,
    withholdSecrets: input.withholdSecrets,
    forge: input.forge,
    postgresLibDir: input.postgresLibDir,
    postgresShareDir: input.postgresShareDir,
  });
  if (input.mode === "ci" && input.ctx.confinedPathTools !== undefined) {
    const plan = resolveConfinedCiToolPlan({
      toolchain: input.ctx.toolchain ?? trackedCatalogToolchain(),
      declaredTools: input.ctx.confinedPathTools,
    });
    const binDir =
      input.ctx.confinedBinDir ??
      NodePath.join(input.ctx.queueRoot, "jobs", input.ctx.jobId, "work", "ci-bin");
    env.PATH = materializeConfinedBinDir({
      binDir,
      searchPath: env.PATH ?? "",
      plan,
    });
    if (env.RUSTC_WRAPPER === "sccache" && !plan.allowedTools.includes("sccache")) {
      delete env.RUSTC_WRAPPER;
      delete env.CARGO_INCREMENTAL;
    }
  }
  const stateDir = env.SHIP_QUEUE_STATE;
  if (stateDir) NodeFS.mkdirSync(stateDir, { recursive: true });
  const evidenceDir = env.PLAYBOOK_EVIDENCE_DIR;
  if (evidenceDir) NodeFS.mkdirSync(evidenceDir, { recursive: true });
  if (env.DOPPLER_CONFIG_DIR) NodeFS.mkdirSync(env.DOPPLER_CONFIG_DIR, { recursive: true });
  const sourced =
    input.mode === "ci" && input.ctx.ciEnvFile
      ? wrapArgvWithCiEnv(NodePath.join(input.ctx.worktree, input.ctx.ciEnvFile), resolved.argv)
      : resolved.argv;
  const stamped = input.stamp ? stampedArgv(sourced) : sourced;
  const allowTrace =
    input.mode === "ci" &&
    Boolean(input.traceFile) &&
    !input.hook &&
    (input.baseEnv ?? process.env).SHIP_QUEUE_CAPTURE_DEPS !== "0";
  const wrapped =
    allowTrace && input.traceFile
      ? wrapLocalArgvWithExecveTrace(stamped, input.traceFile)
      : { argv: stamped, traced: false };
  const execArgv = (argvToRun: ReadonlyArray<string>) => {
    const [command, ...args] = argvToRun;
    return input.run({
      command: command!,
      args,
      cwd: input.cwd ?? input.ctx.worktree,
      env,
      replaceEnv: true,
      timeoutMs:
        input.mode === "ci"
          ? effectiveCiTimeoutMs(input.timeoutMs, input.ctx.hostIpcFactor)
          : input.timeoutMs,
      ...(input.hook ? { stdin: input.hook.stdin } : {}),
      ...(input.supervise ? { supervise: input.supervise } : {}),
    });
  };
  const res = await execArgv(wrapped.argv);
  if (
    wrapped.traced &&
    res.exitCode !== 0 &&
    PTRACE_INCOMPATIBLE_OUTPUT_RE.test(`${res.stdout}\n${res.stderr}`)
  ) {
    if (input.traceFile) {
      try {
        NodeFS.rmSync(input.traceFile, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
    return execArgv(stamped);
  }
  return res;
}

/**
 * Builds the POSIX bash script for running a CI step on a remote CI host.
 * Uses the exact same `buildToolchainShellSetup` that host probes execute.
 */
export function buildRemoteStepScript(input: {
  readonly remoteWorktree: string;
  readonly remoteDataRootDeclared: string;
  readonly ctx: StepJobContext;
  readonly cmdline: string;
  readonly extraArgs?: ReadonlyArray<string> | undefined;
  readonly stamp?: boolean | undefined;
  readonly postgresLibDir?: string | undefined;
  readonly postgresShareDir?: string | undefined;
  readonly traceFileName?: string | undefined;
}): string {
  const dataRootShell = formatDataRootShell(input.remoteDataRootDeclared);
  const setup = buildToolchainShellSetup({
    dataRootShell,
    postgresLibDir: input.postgresLibDir,
    postgresShareDir: input.postgresShareDir,
  });
  const parsed = parseSafeStepCommand(input.cmdline);
  if (!parsed.ok) {
    throw new Error(`ship-queue: ${parsed.error}`);
  }
  const stepScript = parsed.script;
  const stepArgs = [...parsed.args, ...(input.extraArgs ?? [])].map(shellSingleQuote).join(" ");

  const exports = [
    "FAST=1",
    "SHIP_QUEUE_CI=1",
    "CI=1",
    "SHIP_QUEUE_REMOTE_CI=0",
    `SHIP_QUEUE_JOB=${shellSingleQuote(input.ctx.jobId)}`,
    `SHIP_QUEUE_REPO=${shellSingleQuote(input.ctx.repo)}`,
    `SHIP_QUEUE_BRANCH=${shellSingleQuote(input.ctx.branch)}`,
    `SHIP_QUEUE_BASE_REF=${shellSingleQuote(input.ctx.baseRef)}`,
    `SHIP_QUEUE_BASE_SHA=${shellSingleQuote(input.ctx.baseSha)}`,
    ...(input.ctx.ontoSha ? [`SHIP_QUEUE_ONTO=${shellSingleQuote(input.ctx.ontoSha)}`] : []),
    ...(input.ctx.tipSha ? [`SHIP_QUEUE_TIP=${shellSingleQuote(input.ctx.tipSha)}`] : []),
    ...(input.ctx.pr !== undefined
      ? [`SHIP_QUEUE_PR=${shellSingleQuote(String(input.ctx.pr))}`]
      : []),
    ...(input.ctx.ownerApproved ? ["SHIP_QUEUE_OWNER_APPROVED=1"] : []),
    `PLAYBOOK_HOST_IPC_FACTOR=${shellSingleQuote(String(input.ctx.hostIpcFactor ?? 1))}`,
    ...Object.entries(input.ctx.ciServiceEnv ?? {})
      .filter(([key]) => isStepEnvName(key))
      .map(([key, value]) => `${key}=${shellSingleQuote(value)}`),
  ].join(" ");

  const remoteSocketPath = buildSccacheSocketPath(input.ctx.jobId);
  const confinedPlan =
    input.ctx.confinedPathTools !== undefined
      ? resolveConfinedCiToolPlan({
          toolchain: input.ctx.toolchain ?? trackedCatalogToolchain(),
          declaredTools: input.ctx.confinedPathTools,
        })
      : null;
  return [
    buildRemoteEnvAllowlistScript(),
    setup,
    HOST_MEDIA_ENV_SH,
    ...(confinedPlan && !confinedPlan.allowedTools.includes("sccache")
      ? ['if [ "${RUSTC_WRAPPER:-}" = sccache ]; then unset RUSTC_WRAPPER; fi']
      : []),
    `if [ "\${RUSTC_WRAPPER:-}" = sccache ]; then export CARGO_INCREMENTAL=0 SCCACHE_BASEDIRS=${shellSingleQuote(`${input.remoteWorktree}:`)}"${dataRootShell}" SCCACHE_SERVER_UDS=${shellSingleQuote(remoteSocketPath)}; fi`,
    `cd ${shellSingleQuote(input.remoteWorktree)} || exit 99`,
    `sq_g=$(git rev-parse --absolute-git-dir) || exit 99`,
    ...(confinedPlan
      ? [
          buildRemotePathConfinementScript({
            plan: confinedPlan,
            binDirShellExpr: '"$sq_g/ship-queue-bin"',
          }),
        ]
      : []),
    `mkdir -p "$sq_g/ship-queue-playbook-evidence" || exit 99`,
    `export ${exports} DOPPLER_CONFIG_DIR="$sq_g/ship-queue-doppler-config" SHIP_QUEUE_BASE_TREE="$sq_g/ship-queue-base" PLAYBOOK_EVIDENCE_DIR="$sq_g/ship-queue-playbook-evidence" PLAYBOOK_EVIDENCE_JOB=${shellSingleQuote(input.ctx.jobId)}`,
    `[ ! -f "$sq_g/ship-queue-body.md" ] || export SHIP_QUEUE_BODYFILE="$sq_g/ship-queue-body.md"`,
    REMOTE_SECRET_READER,
    ...(input.ctx.ciEnvFile
      ? [ciEnvSourceShell(shellSingleQuote(`./${input.ctx.ciEnvFile}`))]
      : []),
    `sq_cmd=(bash "$SHIP_QUEUE_BASE_TREE"/${shellSingleQuote(stepScript)}${stepArgs ? ` ${stepArgs}` : ""})`,
    ...(input.stamp
      ? [
          `sq_stamp=${shellSingleQuote(STAMP_PY)}`,
          `sq_cmd=(python3 -c "$sq_stamp" -- "\${sq_cmd[@]}")`,
        ]
      : []),
    `if [ "$(uname -s 2>/dev/null)" = Darwin ] && command -v caffeinate >/dev/null 2>&1; then sq_cmd=(caffeinate -i -s "\${sq_cmd[@]}"); fi`,
    ...(input.traceFileName ? [buildRemoteExecveTraceWrapperLine(input.traceFileName)] : []),
    `"\${sq_cmd[@]}" <&0`,
  ].join("\n");
}

/** Runs one declared CI step on a remote host via `@t3tools/ssh/command`, piping secrets over stdin. */
export async function runRemoteStep(input: RemoteStepInput): Promise<ProcessResult> {
  const runner = input.runRemote ?? sshRemoteCommandRunner;
  const stdin = formatSecretStdinPayload(input.secrets ?? {}, input.withholdSecrets);
  const runOnce = (traceFileName?: string) => {
    const script = buildRemoteStepScript({
      remoteWorktree: input.remoteWorktree,
      remoteDataRootDeclared: input.remoteDataRootDeclared,
      ctx: input.ctx,
      cmdline: input.cmdline,
      extraArgs: input.extraArgs,
      stamp: input.stamp,
      traceFileName,
    });
    return runner(input.sshAlias, script, {
      stdin,
      timeoutMs: effectiveCiTimeoutMs(input.timeoutMs ?? 60 * 60_000, input.ctx.hostIpcFactor),
      ...(input.supervise ? { supervise: input.supervise } : {}),
    });
  };
  const res = await runOnce(input.traceFileName);
  if (
    input.traceFileName &&
    res.exitCode !== 0 &&
    PTRACE_INCOMPATIBLE_OUTPUT_RE.test(`${res.stdout}\n${res.stderr}`)
  ) {
    return runOnce(undefined);
  }
  return res;
}

/** Checks whether a repository declaration withholds CI secrets for a given stage (e.g. recorded merge gate). */
export function shouldWithholdSecretsForStage(
  decl: ShipDeclaration,
  stage: "ci" | "merge" | "deploy",
): boolean {
  return stage === "merge" && decl.passStages.includes("merge");
}

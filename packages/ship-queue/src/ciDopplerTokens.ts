// @effect-diagnostics nodeBuiltinImport:off globalDate:off - A job's Doppler read tokens (`ship_ci_doppler=PROJECT/CONFIG` with `ship_ci_secret=DOPPLER_TOKEN`): minted from this host's Doppler login per declared config, revoked when the CI ends.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ShipDeclaration } from "./declaration.ts";
import { mintDopplerTokens, revokeDopplerTokens, type DopplerHttpClient } from "./dopplerBroker.ts";
import { jobDir } from "./jobStore.ts";
import type { ProcessRunner } from "./types.ts";

const LOGIN_RE = /^dp\.[a-z]+\.[A-Za-z0-9]+$/;

export const dopplerRecordsPath = (root: string, id: string) =>
  NodePath.join(jobDir(root, id), "doppler-tokens.json");
/** The empty Doppler config dir every CI step gets, so the CLI never reads the host's own login. */
export const dopplerConfigDir = (root: string, id: string) =>
  NodePath.join(jobDir(root, id), "doppler-config");

/** This host's Doppler CLI login at the root scope, read with its own config; null when none. */
export async function readDopplerLogin(run: ProcessRunner): Promise<string | null> {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "USER", "XDG_CONFIG_HOME"]) {
    const v = process.env[name];
    if (v) env[name] = v;
  }
  const res = await run({
    command: "doppler",
    args: ["configure", "get", "token", "--scope", "/", "--plain", "--no-read-env"],
    cwd: "/",
    env,
    replaceEnv: true,
    timeoutMs: 20_000,
  }).catch(() => null);
  const token = res?.exitCode === 0 ? res.stdout.trim() : "";
  return LOGIN_RE.test(token) ? token : null;
}

export interface DopplerDeps {
  readonly run: ProcessRunner;
  readonly http?: DopplerHttpClient | undefined;
  readonly login?: (() => Promise<string | null>) | undefined;
}

/**
 * The broker's names for the CI: DOPPLER_TOKEN_<PROJECT>_<CONFIG> per declared config and
 * DOPPLER_CONFIGS_<PROJECT>. Every reason none is sent is said in the log, never invented.
 */
export async function mintJobDopplerTokens(input: {
  readonly deps: DopplerDeps;
  readonly root: string;
  readonly jobId: string;
  readonly decl: ShipDeclaration;
  readonly nowMs: number;
  readonly log: (text: string) => void;
}): Promise<Record<string, string>> {
  const { decl, log } = input;
  if (!decl.ciSecrets.includes("DOPPLER_TOKEN")) return {};
  NodeFS.mkdirSync(dopplerConfigDir(input.root, input.jobId), { recursive: true });
  if (decl.ciDoppler.length === 0) {
    log(
      "UNPROVEN: ci secret DOPPLER_TOKEN: the repo declares no ship_ci_doppler=PROJECT/CONFIG, so no Doppler token is sent",
    );
    return {};
  }
  const login = await (input.deps.login ?? (() => readDopplerLogin(input.deps.run)))();
  if (!login) {
    log(
      "UNPROVEN: ci secret DOPPLER_TOKEN: this host has no Doppler CLI login (doppler login); no Doppler token is sent",
    );
    return {};
  }
  try {
    const minted = await mintDopplerTokens({
      loginToken: login,
      jobId: input.jobId,
      recordsPath: dopplerRecordsPath(input.root, input.jobId),
      pairs: decl.ciDoppler,
      nowEpochSec: Math.floor(input.nowMs / 1000),
      http: input.deps.http,
    });
    log(`ci doppler read tokens minted: ${Object.keys(minted.envVars).toSorted().join(" ")}`);
    return { ...minted.envVars };
  } catch (err) {
    log(
      `UNPROVEN: ci secret DOPPLER_TOKEN: no read token was minted: ${err instanceof Error ? err.message : String(err)}`,
    );
    return {};
  }
}

/** The job's minted tokens revoked; nothing when it minted none. They expire within 4 hours anyway. */
export async function revokeJobDopplerTokens(input: {
  readonly deps: DopplerDeps;
  readonly root: string;
  readonly jobId: string;
  readonly log: (text: string) => void;
}): Promise<void> {
  const records = dopplerRecordsPath(input.root, input.jobId);
  if (!NodeFS.existsSync(records)) return;
  const login = await (input.deps.login ?? (() => readDopplerLogin(input.deps.run)))();
  const res = login
    ? await revokeDopplerTokens({ loginToken: login, recordsPath: records, http: input.deps.http })
    : { errors: ["this host has no Doppler CLI login"] };
  if (res.errors.length === 0) input.log("ci doppler read tokens revoked");
  else {
    input.log(
      `WARNING: ci doppler read tokens not all revoked; they expire within 4 hours: ${res.errors.at(-1)}`,
    );
  }
}

// oxlint-disable effecttsgo/node-builtin-import -- `ship-queue house STAGE BASE TIP [ALLOW...]`: the house stages over a commit range, in the current checkout.
import * as NodeFS from "node:fs";

import type { SubcommandIo } from "./cliSubcommands.ts";
import { revParse } from "./gitQueries.ts";
import { houseSecretScan } from "./houseSecretScan.ts";
import { houseTrackedJunk } from "./junkGate.ts";
import type { ProcessRunner, ShipQueueDeps } from "./types.ts";

const HOUSE_USAGE =
  "usage: house secret-scan|tracked-junk|playbook-text BASE TIP | house declaration-challenge BASE TIP";
const CHALLENGE_TIMEOUT_MS = 960_000;
const TEMP_ROOTS = [
  "/tmp/",
  "/var/tmp/",
  "/private/tmp/",
  "/var/folders/",
  "/private/var/folders/",
];

function refuse(io: SubcommandIo, why: string): number {
  io.stderr(`ship-queue: ${why}\n`);
  return 1;
}

function emit(io: SubcommandIo, text: string): void {
  if (text) io.stdout(`${text.replace(/\n+$/, "")}\n`);
}

/**
 * `house declaration-challenge BASE TIP [OUT_FILE]`: the advisory playbook review of the checkout
 * at TIP. Every outcome is reported, never a failure; with OUT_FILE every outcome is written there.
 */
async function declarationChallenge(
  run: ProcessRunner,
  io: SubcommandIo,
  base: string,
  tip: string,
  outFile: string,
): Promise<number> {
  const noReview = (why: string): number => {
    emit(io, `house declaration-challenge: advisory (${why}) against ${base}`);
    if (outFile) NodeFS.writeFileSync(outFile, `PLAYBOOK REVIEW: NOT RUN\n  ${why}\n`);
    return 0;
  };
  // The suites run with HOST_GUARDS_TEST set or a queue root under a temp directory.
  const root = io.env.SHIP_QUEUE_ROOT ?? "";
  if (io.env.HOST_GUARDS_TEST || TEMP_ROOTS.some((t) => root.startsWith(t))) {
    emit(io, "house declaration-challenge: skipped in test environment");
    return 0;
  }
  const head = await revParse(run, io.cwd, "HEAD");
  const tipSha = await revParse(run, io.cwd, tip);
  if (!head || head !== tipSha) return noReview(`the checkout is not at ${tip}`);
  // The review reads the checkout's files: they must be the tip's, every one, or what it judges
  // is not what ships.
  const status = await run({ command: "git", args: ["status", "--porcelain"], cwd: io.cwd });
  const dirty = status.stdout.split("\n").filter(Boolean).slice(0, 5);
  if (dirty.length > 0) {
    emit(io, dirty.join("\n"));
    return noReview("the checkout has changes the tip does not hold");
  }
  const args = ["challenge", "--advisory", "--base", base, "--tip", tip];
  if (outFile) args.push("--out", outFile);
  let res;
  try {
    res = await run({ command: "playbook", args, cwd: io.cwd, timeoutMs: CHALLENGE_TIMEOUT_MS });
  } catch {
    return noReview("playbook is not installed on this host");
  }
  const out = `${res.stdout}${res.stderr}`.replace(/\n+$/, "");
  emit(io, out);
  if (outFile) {
    let written = "";
    try {
      written = NodeFS.readFileSync(outFile, "utf8");
    } catch {
      written = "";
    }
    if (!written) NodeFS.writeFileSync(outFile, `${out}\n`);
  }
  const lines = out.split("\n");
  const summary = (lines.find((l) => l.startsWith("Summary: ")) ?? "")
    .slice("Summary: ".length)
    .replace(/[\r\n]/g, "");
  const rise = lines.find((l) => l.startsWith("RISE REFUSED"));
  if (rise) {
    const why = `budget reason rejected (${rise.replace(/^RISE REFUSED[^:]*: /, "")})`;
    emit(io, `house declaration-challenge: advisory (${summary || why}) against ${base}`);
  } else if (summary || res.exitCode !== 0) {
    emit(
      io,
      `house declaration-challenge: advisory (${summary || "changes challenged"}) against ${base}`,
    );
  } else {
    emit(io, `house declaration-challenge: passed against ${base}`);
  }
  return 0;
}

/** `ship-queue house STAGE BASE TIP [ALLOW...]`, run in `io.cwd`. */
export async function runHouseSubcommand(
  _root: string,
  args: ReadonlyArray<string>,
  io: SubcommandIo,
  deps: ShipQueueDeps,
): Promise<number> {
  const [stage = "", base, tip, ...extra] = args;
  if (!base || !tip) return refuse(io, HOUSE_USAGE);
  if (!(await revParse(deps.run, io.cwd, base)) || !(await revParse(deps.run, io.cwd, tip))) {
    return refuse(io, `house: ${base} or ${tip} is not a commit here`);
  }
  if (stage === "secret-scan") {
    const verdict = await houseSecretScan(
      deps.run,
      io.cwd,
      base,
      tip,
      Boolean(io.env.SHIP_QUEUE_ALLOWLIST_OK),
    );
    emit(io, verdict.output);
    return verdict.ok ? 0 : 1;
  }
  if (stage === "tracked-junk") {
    const verdict = await houseTrackedJunk(deps.run, io.cwd, base, tip, extra);
    emit(io, verdict.output);
    return verdict.ok ? 0 : 1;
  }
  if (stage === "declaration-challenge") {
    return declarationChallenge(deps.run, io, base, tip, extra[0] ?? "");
  }
  if (stage === "playbook-text") {
    return refuse(
      io,
      "house playbook-text: this queue has no record of the owner's playbook text approvals; the stage cannot run here",
    );
  }
  return refuse(io, HOUSE_USAGE);
}

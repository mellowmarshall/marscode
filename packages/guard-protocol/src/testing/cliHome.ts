// oxlint-disable effecttsgo/node-builtin-import -- Test-only: a temporary HOME for spawned MarsCode CLIs, and the check that no test spawns one with the real HOME.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/**
 * The real home, from the passwd entry: what a spawned CLI falls back to when its environment
 * has no HOME. Captured once, before a test can change `process.env.HOME`.
 */
export const REAL_HOME_DIR: string = NodePath.resolve(NodeOS.userInfo().homedir);

const created: string[] = [];

/** HOME and the XDG directories at `home`, a test's own temporary home. */
export function homeVars(home: string): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    XDG_DATA_HOME: NodePath.join(home, ".local", "share"),
    XDG_STATE_HOME: NodePath.join(home, ".local", "state"),
    XDG_CACHE_HOME: NodePath.join(home, ".cache"),
  };
}

/** `base` with HOME and the XDG directories at `home`. */
export function homeEnvAt(home: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...base, ...homeVars(home) };
}

/**
 * `base` with a new temporary HOME and XDG directories. A spawned `playbook` or `ship-queue`
 * migrates and writes host config under its HOME at start, so a test never gives it the real one.
 */
export function tempHomeEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "marscode-test-home-")),
  );
  created.push(home);
  return homeEnvAt(home, base);
}

/** Removes every HOME `tempHomeEnv` made. */
export function cleanupTempHomes(): void {
  for (const dir of created.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
}

const CLI_ENTRY_RE =
  /(?:^|\/)(?:playbook\/src\/bin\.ts|ship-queue\/src\/cli\.ts|(?:playbook|ship-queue)\/dist\/bin\.mjs)$/;
const CLI_BINARIES = new Set(["playbook", "ship-queue"]);

const SCRIPT_RUNNERS = new Set(["node", "bun"]);

/**
 * The CLI a spawn runs: the command itself (an installed binary or an entry file), or the
 * script a node or bun command runs. Other words of the spawn are only data.
 */
function spawnedCli(command: string, args: ReadonlyArray<string>): string | undefined {
  if (CLI_BINARIES.has(NodePath.basename(command)) || CLI_ENTRY_RE.test(command)) return command;
  if (command !== process.execPath && !SCRIPT_RUNNERS.has(NodePath.basename(command))) {
    return undefined;
  }
  const script = args.find((word) => typeof word === "string" && !word.startsWith("-"));
  return script && CLI_ENTRY_RE.test(script) ? script : undefined;
}

/**
 * Why spawning `command args` with `env` would run a MarsCode CLI in the real HOME, or null.
 * `env` undefined means the child inherits `process.env`; an env without HOME makes the child
 * fall back to the passwd home, which is the real one.
 */
export function realHomeCliSpawnProblem(
  command: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv | undefined,
): string | null {
  const cli = spawnedCli(command, args);
  if (!cli) return null;
  const home = (env ?? process.env).HOME?.trim();
  if (home && NodePath.resolve(home) !== REAL_HOME_DIR) return null;
  return `a test spawned ${cli} with the real HOME (${REAL_HOME_DIR}); give it tempHomeEnv() from @t3tools/guard-protocol/testing/cli-home`;
}

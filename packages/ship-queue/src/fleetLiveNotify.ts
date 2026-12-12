// oxlint-disable effecttsgo/node-builtin-import -- The live fleet check's page (over ssh to the pager hosts) and its GitHub incident notes (through `gh`).
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  isoSeconds,
  loadIssueNotes,
  localStamp,
  pyJson,
  writeAtomic,
  type IssueNote,
} from "./fleetLiveAssess.ts";
import { clip, readText, splitLines } from "./fleetLiveFindings.ts";
import type { RemoteCommandRunner } from "./sshExec.ts";
import type { ProcessRunner } from "./types.ts";

/** How often an unsent page or incident note is tried again, in seconds. */
export const LIVE_RETRY_S = 300;
const PAGE_TIMEOUT_MS = 150_000;
const GH_TIMEOUT_MS = 30_000;
// A session's own variables never reach `gh`: an incident is the queue's, not an agent's.
const SESSION_PREFIXES = [
  "CODEX_",
  "CLAUDE_",
  "ANTIGRAVITY_",
  "AGY_",
  "T3CODE_",
  "GEMINI_",
  "CURSOR_",
  "KITTY_",
];
const SESSION_SUFFIXES = ["_SESSION_ID", "_CONVERSATION_ID", "_THREAD_ID", "_SESSION"];

/** Where the page and the incident notes go; every field comes from the queue's environment. */
export interface LiveNotifyConfig {
  /** SSH aliases of the pager hosts, primary first (`SHIP_QUEUE_LIVE_PAGER_HOSTS`). */
  readonly pagerHosts: ReadonlyArray<string>;
  /** The command a pager host runs with the page on stdin (`SHIP_QUEUE_LIVE_PAGE_REMOTE`). */
  readonly pageRemote: string;
  /** `owner/name` for incident issues (`SHIP_QUEUE_LIVE_ISSUE_REPO`); empty or `none` is off. */
  readonly issueRepo: string;
}

export interface LiveNotifyPorts {
  readonly run: ProcessRunner;
  readonly runRemote: RemoteCommandRunner;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly nowMs: () => number;
  /** One line for the queue's daemon log. */
  readonly log: (line: string) => void;
}

export function liveNotifyConfig(
  env: Readonly<Record<string, string | undefined>>,
): LiveNotifyConfig {
  return {
    pagerHosts: (env.SHIP_QUEUE_LIVE_PAGER_HOSTS ?? "").split(/[\s,]+/).filter(Boolean),
    pageRemote: env.SHIP_QUEUE_LIVE_PAGE_REMOTE?.trim() ?? "",
    issueRepo: env.SHIP_QUEUE_LIVE_ISSUE_REPO?.trim() ?? "",
  };
}

/** A pager's complaint cut to words: a messenger's error may hold a phone number. */
function complaintWords(stderr: string): string {
  const lines = splitLines(stderr).filter((ln) => !ln.startsWith("INFO"));
  const last = lines.length > 0 ? `${lines[lines.length - 1]}\n` : "\n";
  return last
    .replace(/[^A-Za-z_ .:-]/g, " ")
    .replace(/ +/g, " ")
    .slice(0, 120);
}

/** Sends `text` as one page. ok: the host that sent it; else why no host could. */
async function sendPage(
  text: string,
  config: LiveNotifyConfig,
  ports: LiveNotifyPorts,
): Promise<{ readonly ok: boolean; readonly out: string }> {
  if (config.pagerHosts.length === 0) {
    return { ok: false, out: "no pager host is configured (SHIP_QUEUE_LIVE_PAGER_HOSTS)" };
  }
  if (!config.pageRemote) {
    return { ok: false, out: "no page command is configured (SHIP_QUEUE_LIVE_PAGE_REMOTE)" };
  }
  let why = "";
  for (const host of config.pagerHosts) {
    try {
      const res = await ports.runRemote(host, config.pageRemote, {
        stdin: text,
        timeoutMs: PAGE_TIMEOUT_MS,
      });
      if (res.exitCode === 0) return { ok: true, out: host };
      why += `${host}: ${complaintWords(res.stderr)}; `;
    } catch (err) {
      why += `${host}: ${complaintWords(err instanceof Error ? err.message : String(err))}; `;
    }
  }
  return { ok: false, out: why.replace(/; $/, "") };
}

function ghEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (SESSION_PREFIXES.some((p) => k.startsWith(p))) continue;
    if (SESSION_SUFFIXES.some((s) => k.endsWith(s)) || k === "AGENT_HEADLESS_UNIT") continue;
    out[k] = v;
  }
  return out;
}

async function gh(
  ports: LiveNotifyPorts,
  cwd: string,
  args: ReadonlyArray<string>,
  stdin?: string,
): Promise<{ readonly rc: number; readonly out: string; readonly err: string }> {
  try {
    const res = await ports.run({
      command: "gh",
      args,
      cwd,
      env: ghEnv(ports.env),
      replaceEnv: true,
      timeoutMs: GH_TIMEOUT_MS,
      stdin,
    });
    return { rc: res.exitCode, out: res.stdout.trim(), err: res.stderr.trim() };
  } catch (err) {
    return { rc: 1, out: "", err: err instanceof Error ? err.message : String(err) };
  }
}

/** Sends `d/issue.pending` to GitHub. 0: all sent (or issues are off); 1: why on `out`. */
export async function sendIssueNotes(
  d: string,
  repo: string,
  ports: LiveNotifyPorts,
): Promise<{ readonly rc: number; readonly out: string }> {
  const pendingPath = NodePath.join(d, "issue.pending");
  const pending = loadIssueNotes(pendingPath);
  if (pending.length === 0 || repo === "" || repo === "none") {
    NodeFS.rmSync(pendingPath, { force: true });
    return { rc: 0, out: "" };
  }
  let rest: IssueNote[] = [];
  let why: string | null = null;
  for (const [i, item] of pending.entries()) {
    const { condition, action, body } = item;
    const label = `incident:${condition}`;
    let res = await gh(ports, d, [
      "issue",
      "list",
      "-R",
      repo,
      "--label",
      label,
      "--state",
      "open",
      "--limit",
      "1",
      "--json",
      "number",
      "-q",
      ".[0].number // empty",
    ]);
    if (res.rc !== 0) {
      why = res.err || res.out || `gh issue list exited ${res.rc}`;
      rest = pending.slice(i);
      break;
    }
    const num = res.out ? (splitLines(res.out)[0] ?? "").trim() : "";
    let ref: string;
    if (action === "open" && !num) {
      for (const [name, color] of [
        ["incident", "d93f0b"],
        ["incident:production", "b60205"],
        [label, "fbca04"],
      ] as const) {
        await gh(ports, d, ["label", "create", name, "-R", repo, "--color", color, "--force"]);
      }
      res = await gh(
        ports,
        d,
        [
          "issue",
          "create",
          "-R",
          repo,
          "--title",
          item.title ?? "",
          "--label",
          "incident",
          "--label",
          "incident:production",
          "--label",
          label,
          "--body-file",
          "-",
        ],
        body,
      );
      if (res.rc !== 0) {
        why = res.err || res.out || `gh issue create exited ${res.rc}`;
        rest = pending.slice(i);
        break;
      }
      const outLines = splitLines(res.out);
      ref = res.out ? (outLines[outLines.length - 1] ?? "").trim() : condition;
    } else if (num) {
      res = await gh(ports, d, ["issue", "comment", num, "-R", repo, "--body-file", "-"], body);
      if (res.rc !== 0) {
        why = res.err || res.out || `gh issue comment exited ${res.rc}`;
        rest = pending.slice(i);
        break;
      }
      ref = `${repo}#${num} (${action})`;
    } else {
      ref = `${repo} (${condition}: already closed)`;
    }
    NodeFS.appendFileSync(
      NodePath.join(d, "issue.log"),
      `${localStamp(ports.nowMs())} ${ref}: ${item.title || (splitLines(body)[0] ?? "")}\n`,
    );
  }
  if (rest.length > 0) {
    writeAtomic(pendingPath, `${pyJson(rest, 1)}\n`);
    return { rc: 1, out: clip(why ?? "gh failed", 160) };
  }
  NodeFS.rmSync(pendingPath, { force: true });
  return { rc: 0, out: "" };
}

const nonEmpty = (path: string) => {
  try {
    return NodeFS.statSync(path).size > 0;
  } catch {
    return false;
  }
};

/** Sends the pending page and the pending incident notes, if there are any. */
export async function tryLiveNotices(
  d: string,
  config: LiveNotifyConfig,
  ports: LiveNotifyPorts,
): Promise<void> {
  const pending = NodePath.join(d, "pending");
  const stamp = () => `${Math.floor(ports.nowMs() / 1000)}\n`;
  if (nonEmpty(pending)) {
    NodeFS.writeFileSync(NodePath.join(d, "pending.tried"), stamp());
    const text = readText(pending) ?? "";
    const sent = await sendPage(text, config, ports);
    if (sent.ok) {
      NodeFS.appendFileSync(
        NodePath.join(d, "sent.log"),
        `${isoSeconds(ports.nowMs())} from ${sent.out}: ${(text.split("\n")[0] ?? "").replace(/\r$/, "")}\n`,
      );
      for (const f of ["pending", "pending.tried", "pending.why"]) {
        NodeFS.rmSync(NodePath.join(d, f), { force: true });
      }
    } else {
      // Said once per page in the daemon's log too; the report keeps the latest why.
      if (!NodeFS.existsSync(NodePath.join(d, "pending.why"))) {
        ports.log(
          `live: a page was not sent (${sent.out}); it is tried again every ${LIVE_RETRY_S}s`,
        );
      }
      NodeFS.writeFileSync(NodePath.join(d, "pending.why"), `${sent.out}\n`);
    }
  }
  if (nonEmpty(NodePath.join(d, "issue.pending"))) {
    NodeFS.writeFileSync(NodePath.join(d, "issue.tried"), stamp());
    const res = await sendIssueNotes(d, config.issueRepo, ports);
    if (res.rc === 0) {
      for (const f of ["issue.tried", "issue.why"])
        NodeFS.rmSync(NodePath.join(d, f), { force: true });
    } else {
      if (!NodeFS.existsSync(NodePath.join(d, "issue.why"))) {
        ports.log(
          `live: an incident issue note was not sent (${res.out}); it is tried again every ${LIVE_RETRY_S}s`,
        );
      }
      NodeFS.writeFileSync(NodePath.join(d, "issue.why"), `${res.out}\n`);
    }
  }
}

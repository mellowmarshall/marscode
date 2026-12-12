// oxlint-disable effecttsgo/node-builtin-import -- Where a submit's adversarial code review log comes from: a file, the body's section, or a T3 review thread.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

export const MAX_REVIEW_BYTES = 256 * 1024;

export const REVIEW_REFUSAL_HINT =
  'Run a review with `delegate_task` `role:"review"`, then pass it one of these ways: ' +
  "`ship-queue submit --review-thread <childThreadId> WORKTREE BRANCH TITLE BODY.md` " +
  "(a completed review that Review Stats records for this repo's worktree is found " +
  "without the flag), `--review <FILE>`, or a `## Adversarial Review` section in the PR body";

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^ {0,3}[`~]+[ \t]*$/;
const HEADING_RE = /^ {0,3}(#{1,2})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const REVIEW_HEADING_RE = /^adversarial(?:\s+code)?\s+review(?:\b|$)/i;
const ACTIVE_RUN_STATUSES = new Set(["running", "starting", "queued", "preparing", "waiting"]);

export type Found<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly why: string };

/** A non-empty regular file of at most MAX_REVIEW_BYTES, read as UTF-8. */
export function readReviewFile(path: string, label: string): Found<string> {
  let st: NodeFS.Stats;
  try {
    st = NodeFS.statSync(path);
  } catch (err) {
    return { ok: false, why: `${label} ${path}: cannot read (${errText(err)})` };
  }
  if (!st.isFile()) return { ok: false, why: `${label} ${path}: must be a regular file` };
  if (st.size === 0) {
    return { ok: false, why: `${label} ${path}: review log is empty. ${REVIEW_REFUSAL_HINT}` };
  }
  if (st.size > MAX_REVIEW_BYTES) {
    return {
      ok: false,
      why: `${label} ${path}: ${st.size.toLocaleString("en-US")} bytes exceeds the ${MAX_REVIEW_BYTES.toLocaleString("en-US")}-byte review log limit`,
    };
  }
  try {
    return { ok: true, value: NodeFS.readFileSync(path, "utf8") };
  } catch (err) {
    return { ok: false, why: `${label} ${path}: cannot read (${errText(err)})` };
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function stripHtmlComments(text: string): string {
  let out = "";
  let pos = 0;
  for (;;) {
    const start = text.indexOf("<!--", pos);
    if (start === -1) return out + text.slice(pos);
    out += text.slice(pos, start);
    const end = text.indexOf("-->", start + 4);
    if (end === -1) return out;
    pos = end + 3;
  }
}

/** The body's `## Adversarial Review` section (outside code fences), or null when it holds nothing. */
export function extractReviewSection(body: string): string | null {
  let fence = "";
  let capturing = false;
  const lines: string[] = [];
  const content: string[] = [];
  for (const line of body.split(/\r\n|\n|\r/)) {
    const fm = FENCE_OPEN_RE.exec(line);
    if (fm) {
      const marker = fm[1]!;
      if (!fence) fence = marker;
      else if (
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        FENCE_CLOSE_RE.test(line)
      ) {
        fence = "";
      }
      if (capturing) lines.push(line);
      continue;
    }
    if (fence) {
      if (capturing) {
        lines.push(line);
        content.push(line);
      }
      continue;
    }
    const hm = HEADING_RE.exec(line);
    if (hm) {
      capturing = hm[1]!.length === 2 && REVIEW_HEADING_RE.test(hm[2]!.trim());
      if (capturing) lines.push(line);
      continue;
    }
    if (capturing) {
      lines.push(line);
      content.push(line);
    }
  }
  if (!stripHtmlComments(content.join("\n")).trim()) return null;
  return `${lines.join("\n").trim()}\n`;
}

/** T3's state database: `$T3CODE_HOME` (default `~/.t3`), `userdata/statev2.sqlite` first. */
export function findT3StateDb(t3Home: string | undefined): string | null {
  const home = t3Home?.trim() || NodePath.join(NodeOS.homedir(), ".t3");
  for (const cand of [
    NodePath.join(home, "userdata", "statev2.sqlite"),
    NodePath.join(home, "statev2.sqlite"),
  ]) {
    try {
      if (NodeFS.statSync(cand).isFile()) return cand;
    } catch {
      // Not here.
    }
  }
  return null;
}

type Row = Record<string, unknown>;

function withDb<T>(dbPath: string, fn: (db: NodeSqlite.DatabaseSync) => T): T {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 1000 });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function payloadOf(raw: unknown): Row {
  const parsed: unknown = JSON.parse(typeof raw === "string" && raw ? raw : "{}");
  return parsed && typeof parsed === "object" ? (parsed as Row) : {};
}

function hasColumn(db: NodeSqlite.DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some((r) => r.name === column);
}

function tableExists(db: NodeSqlite.DatabaseSync, table: string): boolean {
  return (
    db
      .prepare("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
      .get(table) !== undefined
  );
}

export interface ThreadReview {
  readonly threadId: string;
  readonly log: string;
}

/** A completed review thread, as a delegated subagent or as a thread with an assistant's answer. */
export function lookupReviewThread(
  threadId: string,
  t3Home: string | undefined,
): Found<ThreadReview> {
  const dbPath = findT3StateDb(t3Home);
  if (!dbPath) {
    return {
      ok: false,
      why: `review thread \`${threadId}\` cannot be verified (T3 statev2.sqlite not found)`,
    };
  }
  try {
    return withDb(dbPath, (db): Found<ThreadReview> => {
      const sub = db
        .prepare(
          "SELECT child_thread_id, status, payload_json FROM orchestration_v2_projection_subagents " +
            "WHERE child_thread_id = ? OR subagent_id = ? ORDER BY updated_at DESC LIMIT 1",
        )
        .get(threadId, threadId) as Row | undefined;
      if (sub) {
        const cid = String(sub.child_thread_id || threadId);
        const status = String(sub.status || "");
        if (status !== "completed") {
          return {
            ok: false,
            why: `review thread \`${cid}\` has status \`${status || "unknown"}\` (must be completed)`,
          };
        }
        const payload = payloadOf(sub.payload_json);
        const prompt = String(payload.prompt ?? "").trimStart();
        if (prompt.startsWith("Act as the ") && !prompt.startsWith("Act as the review sub-agent")) {
          return { ok: false, why: `review thread \`${cid}\` is not a review subagent` };
        }
        const result = String(payload.result ?? "").trim();
        if (!result) return { ok: false, why: `review thread \`${cid}\` has no review output` };
        return { ok: true, value: { threadId: cid, log: `${result}\n` } };
      }
      const thread = db
        .prepare(
          "SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ? AND deleted_at IS NULL LIMIT 1",
        )
        .get(threadId);
      if (!thread) {
        return {
          ok: false,
          why: `review thread \`${threadId}\` was not found in T3 statev2.sqlite`,
        };
      }
      if (tableExists(db, "orchestration_v2_projection_runs")) {
        const run = db
          .prepare(
            "SELECT status FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY rowid DESC LIMIT 1",
          )
          .get(threadId) as Row | undefined;
        if (run && ACTIVE_RUN_STATUSES.has(String(run.status ?? "").toLowerCase())) {
          return {
            ok: false,
            why: `review thread \`${threadId}\` has status \`${String(run.status)}\` (must be completed)`,
          };
        }
      }
      const streamingCol = hasColumn(db, "orchestration_v2_projection_messages", "streaming")
        ? "streaming"
        : "0";
      const messages = db
        .prepare(
          `SELECT payload_json, ${streamingCol} AS streaming FROM orchestration_v2_projection_messages ` +
            "WHERE thread_id = ? ORDER BY rowid DESC LIMIT 10",
        )
        .all(threadId) as Row[];
      for (const m of messages) {
        const msg = payloadOf(m.payload_json);
        const role = String(msg.role || msg.createdBy || "").toLowerCase();
        if (role !== "assistant" && role !== "agent") continue;
        if (Boolean(m.streaming) || Boolean(msg.streaming)) {
          return {
            ok: false,
            why: `review thread \`${threadId}\` is still streaming (must be completed)`,
          };
        }
        const text = String(msg.text ?? "").trim();
        if (text) return { ok: true, value: { threadId, log: `${text}\n` } };
      }
      return { ok: false, why: `review thread \`${threadId}\` has no assistant review output` };
    });
  } catch (err) {
    return { ok: false, why: `cannot read T3 statev2.sqlite (${errText(err)})` };
  }
}

/** The latest completed delegated review child of the submitter's thread; null when none. */
export function latestChildReview(
  submitterThread: string,
  t3Home: string | undefined,
): Found<ThreadReview | null> {
  if (!submitterThread) return { ok: true, value: null };
  const dbPath = findT3StateDb(t3Home);
  if (!dbPath) return { ok: true, value: null };
  try {
    return withDb(dbPath, (db): Found<ThreadReview | null> => {
      const row = db
        .prepare(
          "SELECT child_thread_id, payload_json FROM orchestration_v2_projection_subagents " +
            "WHERE thread_id = ? AND status = 'completed' AND child_thread_id IS NOT NULL " +
            "AND child_thread_id != ? " +
            "AND json_extract(payload_json, '$.prompt') LIKE 'Act as the review sub-agent%' " +
            "ORDER BY completed_at DESC, updated_at DESC LIMIT 1",
        )
        .get(submitterThread, submitterThread) as Row | undefined;
      if (!row) return { ok: true, value: null };
      const cid = String(row.child_thread_id ?? "");
      const result = String(payloadOf(row.payload_json).result ?? "").trim();
      return { ok: true, value: cid && result ? { threadId: cid, log: `${result}\n` } : null };
    });
  } catch (err) {
    return { ok: false, why: `cannot read T3 statev2.sqlite (${errText(err)})` };
  }
}

// oxlint-disable effecttsgo/node-builtin-import -- Atomic 0600 notice & remote-hold ledger preventing duplicate spoke-side notifications and orphan holds across restarts.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { CommandId, MessageId } from "@t3tools/contracts/baseSchemas";
import { formatChallengeWaitLabel } from "@t3tools/ship-queue/challengeGate";
import * as Effect from "effect/Effect";

import {
  findNoticeThread,
  isSystemSentinelThread,
} from "../devtools/ServerApprovalThreadTarget.ts";
import type * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { SpokeShipQueueJobSnapshot } from "./PeerShipQueueSpokeReceiver.ts";

const MAX_PERSISTED_ENTRIES = 512;
const MAX_TRACKED_THREADS = 256;
const MAX_LEDGER_BYTES = 256 * 1024;
const MAX_SEND_ATTEMPTS = 3;
const NOTICE_LEDGER_FILENAME = "ship-queue-spoke-notices.json";

type EndState = "done" | "failed" | "cancelled";

export interface SpokeNoticeLedgerState {
  endSent: Record<string, EndState>;
  challengeSent: Record<string, string>;
  heldThreadIds: string[];
  pendingGuardThreadIds: string[];
}

function emptyLedger(): SpokeNoticeLedgerState {
  return { endSent: {}, challengeSent: {}, heldThreadIds: [], pendingGuardThreadIds: [] };
}

function trimRecord<T>(rec: Record<string, T>): Record<string, T> {
  const keys = Object.keys(rec);
  if (keys.length <= MAX_PERSISTED_ENTRIES) return rec;
  const keep = keys.slice(-MAX_PERSISTED_ENTRIES);
  const out: Record<string, T> = {};
  for (const k of keep) out[k] = rec[k]!;
  return out;
}

function normalizeThreadList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_TRACKED_THREADS) break;
  }
  return out;
}

function isSafeOwnedFile(filePath: string): boolean {
  try {
    const st = NodeFS.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_LEDGER_BYTES) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o022) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

function isSafeOwnedDir(dirPath: string): boolean {
  try {
    const st = NodeFS.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
    if ((st.mode & 0o022) !== 0) return false;
    return true;
  } catch {
    return false;
  }
}

function sameSortedIds(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export class SpokeNoticeLedger {
  private state: SpokeNoticeLedgerState;
  private readonly filePath: string | null;

  constructor(stateDir?: string | undefined) {
    this.filePath = stateDir?.trim()
      ? NodePath.join(NodePath.resolve(stateDir.trim()), NOTICE_LEDGER_FILENAME)
      : null;
    this.state = this.load();
  }

  private load(): SpokeNoticeLedgerState {
    if (!this.filePath || !isSafeOwnedFile(this.filePath)) return emptyLedger();
    if (!isSafeOwnedDir(NodePath.dirname(this.filePath))) return emptyLedger();
    try {
      const parsed = JSON.parse(NodeFS.readFileSync(this.filePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return emptyLedger();
      const rec = parsed as Record<string, unknown>;
      if (rec.version !== 1) return emptyLedger();
      const endSent: Record<string, EndState> = {};
      if (rec.endSent && typeof rec.endSent === "object" && !Array.isArray(rec.endSent)) {
        for (const [k, v] of Object.entries(rec.endSent as Record<string, unknown>)) {
          if (v === "done" || v === "failed" || v === "cancelled") endSent[k] = v;
        }
      }
      const challengeSent: Record<string, string> = {};
      if (
        rec.challengeSent &&
        typeof rec.challengeSent === "object" &&
        !Array.isArray(rec.challengeSent)
      ) {
        for (const [k, v] of Object.entries(rec.challengeSent as Record<string, unknown>)) {
          if (typeof v === "string" && v.trim()) challengeSent[k] = v.trim();
        }
      }
      return {
        endSent: trimRecord(endSent),
        challengeSent: trimRecord(challengeSent),
        heldThreadIds: normalizeThreadList(rec.heldThreadIds),
        pendingGuardThreadIds: normalizeThreadList(rec.pendingGuardThreadIds),
      };
    } catch {
      return emptyLedger();
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const dir = NodePath.dirname(this.filePath);
    let tmpPath: string | null = null;
    try {
      NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if (!isSafeOwnedDir(dir)) return;
      this.state.endSent = trimRecord(this.state.endSent);
      this.state.challengeSent = trimRecord(this.state.challengeSent);
      const payload = `${JSON.stringify(
        {
          version: 1,
          endSent: this.state.endSent,
          challengeSent: this.state.challengeSent,
          heldThreadIds: this.state.heldThreadIds,
          pendingGuardThreadIds: this.state.pendingGuardThreadIds,
        },
        null,
        2,
      )}\n`;
      tmpPath = `${this.filePath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
      const flags =
        NodeFS.constants.O_CREAT |
        NodeFS.constants.O_EXCL |
        NodeFS.constants.O_WRONLY |
        (NodeFS.constants.O_NOFOLLOW ?? 0);
      const fd = NodeFS.openSync(tmpPath, flags, 0o600);
      try {
        NodeFS.writeSync(fd, payload, undefined, "utf8");
        NodeFS.fchmodSync(fd, 0o600);
      } finally {
        NodeFS.closeSync(fd);
      }
      NodeFS.renameSync(tmpPath, this.filePath);
      tmpPath = null;
    } catch {
      if (tmpPath) {
        try {
          NodeFS.unlinkSync(tmpPath);
        } catch {
          // best-effort cleanup
        }
      }
    }
  }

  hasEndSent(jobId: string): boolean {
    return Object.hasOwn(this.state.endSent, jobId);
  }

  markEndSent(jobId: string, state: EndState): void {
    this.state.endSent[jobId] = state;
    this.state.endSent = trimRecord(this.state.endSent);
    this.persist();
  }

  getChallengeSent(jobId: string): string | undefined {
    return Object.hasOwn(this.state.challengeSent, jobId)
      ? this.state.challengeSent[jobId]
      : undefined;
  }

  markChallengeSent(jobId: string, key: string): void {
    this.state.challengeSent[jobId] = key;
    this.state.challengeSent = trimRecord(this.state.challengeSent);
    this.persist();
  }

  getEndSentCount(): number {
    return Object.keys(this.state.endSent).length;
  }

  getChallengeSentCount(): number {
    return Object.keys(this.state.challengeSent).length;
  }

  getHeldThreadIds(): ReadonlyArray<string> {
    return this.state.heldThreadIds;
  }

  setHeldThreadIds(ids: ReadonlyArray<string>): void {
    const next = normalizeThreadList(ids).toSorted();
    if (sameSortedIds(this.state.heldThreadIds, next)) return;
    this.state.heldThreadIds = next;
    this.persist();
  }

  getPendingGuardThreadIds(): ReadonlyArray<string> {
    return this.state.pendingGuardThreadIds;
  }

  setPendingGuardThreadIds(ids: ReadonlyArray<string>): void {
    const next = normalizeThreadList(ids).toSorted();
    if (sameSortedIds(this.state.pendingGuardThreadIds, next)) return;
    this.state.pendingGuardThreadIds = next;
    this.persist();
  }
}

export interface SpokeNoticeRetryTracker {
  readonly endAttempts: Map<string, number>;
  readonly challengeAttempts: Map<string, { readonly key: string; readonly tries: number }>;
}

export function createSpokeNoticeRetryTracker(): SpokeNoticeRetryTracker {
  return {
    endAttempts: new Map(),
    challengeAttempts: new Map(),
  };
}

function endStateOf(job: SpokeShipQueueJobSnapshot): EndState {
  return job.state === "done" ? "done" : job.reason === "cancelled" ? "cancelled" : "failed";
}

function challengeKeyOf(job: SpokeShipQueueJobSnapshot): string {
  return (job.waitingSince?.trim() || job.challengedTip?.trim() || "1").replace(
    /[^A-Za-z0-9._:-]+/g,
    "_",
  );
}

function spokeJobEndText(job: SpokeShipQueueJobSnapshot, state: EndState): string {
  const title = job.title.trim() ? ` (${job.title.trim()})` : "";
  if (state === "done") {
    const pr = job.pr ? ` PR #${job.pr} merged.` : "";
    return `Ship queue: job ${job.id}${title} is done.${pr}`;
  }
  if (state === "cancelled") return `Ship queue: job ${job.id}${title} was cancelled.`;
  return `Ship queue: job ${job.id}${title} failed: ${job.reason ?? "unknown"}. Its log: ship-queue status ${job.id}`;
}

function spokeChallengeText(job: SpokeShipQueueJobSnapshot): string {
  const title = job.title.trim() ? ` (${job.title.trim()})` : "";
  const header = `Ship queue: job ${job.id}${title} is CHALLENGED and on hold (${formatChallengeWaitLabel()} TTL).`;
  const body = job.challengeExcerpt ? `\n${job.challengeExcerpt}` : "";
  const actions = `\nEvaluate the findings: run \`ship-queue resume ${job.id} --reason "<why>"\` to continue, or \`ship-queue cancel ${job.id}\`, fix, and resubmit.`;
  return `${header}${body}${actions}`;
}

export const deliverSpokeJobNotices = Effect.fn("PeerShipQueueSpokeNotices.deliver")(
  function* (input: {
    readonly jobs: ReadonlyArray<SpokeShipQueueJobSnapshot>;
    readonly ledger: SpokeNoticeLedger;
    readonly threads: ThreadManagement.ThreadManagementService["Service"];
    readonly retryTracker?: SpokeNoticeRetryTracker | undefined;
  }) {
    const tracker = input.retryTracker ?? createSpokeNoticeRetryTracker();
    for (const job of input.jobs) {
      if (!job.threadId || isSystemSentinelThread(job.threadId)) continue;
      const ended = job.state === "done" || job.state === "failed";
      if (!ended) {
        if (
          job.state === "waiting" &&
          job.waitingFor === "challenge" &&
          !job.challengeActionPending
        ) {
          const key = challengeKeyOf(job);
          if (input.ledger.getChallengeSent(job.id) === key) continue;
          const shell = yield* findNoticeThread(input.threads, job.threadId);
          if (shell === null) {
            tracker.challengeAttempts.delete(job.id);
            input.ledger.markChallengeSent(job.id, key);
            continue;
          }
          const id = `ship-queue-challenged:${job.id}:${key}`;
          const text = spokeChallengeText(job);
          const ok = yield* input.threads
            .sendToThread({
              projectId: shell.projectId,
              commandId: CommandId.make(id),
              threadId: shell.id,
              messageId: MessageId.make(id),
              text,
              notification: {
                source: { kind: "system" },
                outcome: "updated",
                summary: "Ship queue: job challenged",
                detail: text,
              },
              attachments: [],
              mode: "queue",
              createdBy: "agent",
              creationSource: "server",
            })
            .pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("Spoke ship-queue challenge notice failed", {
                  jobId: job.id,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
          const prev = tracker.challengeAttempts.get(job.id);
          const tries = (prev && prev.key === key ? prev.tries : 0) + 1;
          if (!ok && tries < MAX_SEND_ATTEMPTS) {
            tracker.challengeAttempts.set(job.id, { key, tries });
            continue;
          }
          tracker.challengeAttempts.delete(job.id);
          input.ledger.markChallengeSent(job.id, key);
        }
        continue;
      }
      if (input.ledger.hasEndSent(job.id)) continue;
      const state = endStateOf(job);
      const shell = yield* findNoticeThread(input.threads, job.threadId);
      if (shell === null) {
        tracker.endAttempts.delete(job.id);
        tracker.challengeAttempts.delete(job.id);
        input.ledger.markEndSent(job.id, state);
        continue;
      }
      const id = `ship-queue-end:${job.id}:${state}`;
      const text = spokeJobEndText(job, state);
      const ok = yield* input.threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(id),
          threadId: shell.id,
          messageId: MessageId.make(id),
          text,
          notification: {
            source: { kind: "system" },
            outcome: state === "done" ? "completed" : state,
            summary:
              state === "done"
                ? "Ship queue: job done"
                : state === "cancelled"
                  ? "Ship queue: job cancelled"
                  : "Ship queue: job failed",
            detail: text,
          },
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("Spoke ship-queue job-end notice failed", {
              jobId: job.id,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
      const tries = (tracker.endAttempts.get(job.id) ?? 0) + 1;
      if (!ok && tries < MAX_SEND_ATTEMPTS) {
        tracker.endAttempts.set(job.id, tries);
        continue;
      }
      tracker.endAttempts.delete(job.id);
      tracker.challengeAttempts.delete(job.id);
      input.ledger.markEndSent(job.id, state);
    }
  },
);

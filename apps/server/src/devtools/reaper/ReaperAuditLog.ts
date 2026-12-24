// oxlint-disable effecttsgo/node-builtin-import -- intentional boundary outside Effect runtime
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReaperRulePrevious } from "@t3tools/contracts/reaperProposals";
import * as Effect from "effect/Effect";

export type ReaperRuleAuditAction = "created" | "updated" | "deleted";
export type ReaperRuleAuditSource = "agent-direct" | "agent-propose-auto" | "proposal-accepted";

export interface ReaperRuleAuditEntry {
  readonly timestamp: string;
  readonly action: ReaperRuleAuditAction;
  readonly source: ReaperRuleAuditSource;
  readonly host: string;
  readonly path: string;
  readonly maxAgeDays?: number;
  readonly keepLatest?: number;
  readonly enabled?: boolean;
  readonly previous?: ReaperRulePrevious;
  readonly deletes?: string;
  readonly safeBecause?: string;
  readonly threadId?: ThreadId;
}

export function reaperAuditLogPath(stateDir: string): string {
  return NodePath.join(stateDir, "reaper", "rule-audit.jsonl");
}

export function appendReaperAuditEntries(
  stateDir: string,
  entries: ReadonlyArray<ReaperRuleAuditEntry>,
): Effect.Effect<void> {
  if (entries.length === 0) return Effect.void;
  const auditPath = reaperAuditLogPath(stateDir);
  const payload = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  return Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(NodePath.dirname(auditPath), { recursive: true });
      await NodeFSP.appendFile(auditPath, payload, "utf8");
    },
    catch: (cause) => String(cause),
  }).pipe(
    Effect.andThen(
      Effect.forEach(
        entries,
        (entry) =>
          Effect.logInfo(
            `Reaper rule ${entry.action} (${entry.source}) on ${entry.host}: ${entry.path}`,
          ),
        { discard: true },
      ),
    ),
    Effect.catch((err) => Effect.logWarning(`Reaper audit log write failed: ${err}`)),
  );
}

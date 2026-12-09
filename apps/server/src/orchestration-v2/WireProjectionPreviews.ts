import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointFileTotals,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
} from "@t3tools/contracts";

const COMPACT_REASONING_THRESHOLD_CHARS = 240;
const COMPACT_REASONING_PREVIEW_CHARS = 200;
const COMPACT_SUBAGENT_PROMPT_PREVIEW_CHARS = 280;
const COMPACT_SUBAGENT_RESULT_PREVIEW_CHARS = 320;
// Same link shape clients strip from subagent card text.
const MARKDOWN_LINK = /!?\[([^\]]+)\]\((?:\\.|[^\\()]|\((?:\\.|[^\\()])*\))*\)/g;

function isSettledTurnItemStatus(status: OrchestrationV2TurnItemStatus): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "interrupted"
  );
}

const previewGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function cutPreviewGraphemes(text: string, limit: number): string {
  const boundaries = [0];
  for (const { index, segment } of previewGraphemes.segment(text)) {
    if (index + segment.length > limit) break;
    boundaries.push(index + segment.length);
  }
  // Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter; drop the letter too.
  let end = boundaries.pop() ?? 0;
  while (end > 0 && /^\p{M}/u.test(text.slice(end, end + 2))) end = boundaries.pop() ?? 0;
  return `${text.slice(0, end).trimEnd()}…`;
}

function compactSingleLinePreview(value: string, maxChars: number): string {
  let out = "";
  let pendingSpace = false;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index]!;
    if (/\s/u.test(ch)) {
      if (out.length > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += ch;
    if (out.length > maxChars) break;
  }
  return out.length <= maxChars ? out : cutPreviewGraphemes(out, Math.max(0, maxChars - 1));
}

// Preserve a leading `**Heading**\n` boundary so `liveThoughtLine` still extracts the heading.
function compactReasoningPreview(value: string, maxChars: number): string {
  const headingMatch = /^\s*(\*\*[^*\r\n]+\*\*)[ \t]*\r?\n/.exec(value);
  if (headingMatch === null) return compactSingleLinePreview(value, maxChars);
  const heading = headingMatch[1]!;
  if (heading.length > maxChars) return compactSingleLinePreview(value, maxChars);
  const rest = value.slice(headingMatch[0].length);
  const remaining = maxChars - heading.length - 1;
  if (remaining <= 1) {
    if (rest.trim().length === 0) return heading;
    return remaining === 1 ? `${heading}\n…` : heading;
  }
  const bodyPreview = compactSingleLinePreview(rest, remaining);
  return bodyPreview.length === 0 ? heading : `${heading}\n${bodyPreview}`;
}

export function computeCheckpointFilesTotal(
  files: OrchestrationV2Checkpoint["files"],
): OrchestrationV2CheckpointFileTotals {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { count: files.length, additions, deletions };
}

type CompactableSubagent = {
  readonly status: OrchestrationV2Subagent["status"];
  readonly title: string | null;
  readonly prompt: string;
  readonly progress?: string | undefined;
  readonly result: string | null;
  readonly promptOmitted?: true;
  readonly resultOmitted?: true;
};

function compactSettledSubagentBodies<T extends CompactableSubagent>(value: T): T {
  if (!isSettledTurnItemStatus(value.status)) return value;
  const hasTitle = Boolean(value.title?.trim());
  const hasFallbackText = Boolean(value.result?.trim() || value.progress?.trim());
  let nextPrompt = value.prompt;
  let nextPromptOmitted = value.promptOmitted;
  if (hasTitle && hasFallbackText) {
    if (value.prompt.length > 0) {
      nextPrompt = "";
      nextPromptOmitted = true;
    }
  } else if (value.prompt.length > COMPACT_SUBAGENT_PROMPT_PREVIEW_CHARS) {
    nextPrompt = compactSingleLinePreview(value.prompt, COMPACT_SUBAGENT_PROMPT_PREVIEW_CHARS);
    nextPromptOmitted = true;
  }

  let nextResult = value.result;
  let nextResultOmitted = value.resultOmitted;
  // Failed subagents carry error diagnostics in `result`, and `projection.subagents` has no fetch RPC.
  if (
    value.status !== "failed" &&
    value.result !== null &&
    value.result.length > COMPACT_SUBAGENT_RESULT_PREVIEW_CHARS
  ) {
    // A long link destination would otherwise fill the preview and cut the text after it.
    nextResult = compactSingleLinePreview(
      value.result.replace(MARKDOWN_LINK, "$1"),
      COMPACT_SUBAGENT_RESULT_PREVIEW_CHARS,
    );
    nextResultOmitted = true;
  }

  if (
    nextPrompt === value.prompt &&
    nextPromptOmitted === value.promptOmitted &&
    nextResult === value.result &&
    nextResultOmitted === value.resultOmitted
  ) {
    return value;
  }
  return {
    ...value,
    prompt: nextPrompt,
    result: nextResult,
    ...(nextPromptOmitted === true ? { promptOmitted: true as const } : {}),
    ...(nextResultOmitted === true ? { resultOmitted: true as const } : {}),
  };
}

export function compactSubagentRecordForWire(
  subagent: OrchestrationV2Subagent,
): OrchestrationV2Subagent {
  return compactSettledSubagentBodies(subagent);
}

function omitCheckpointRecordFiles(
  checkpoint: OrchestrationV2Checkpoint,
): OrchestrationV2Checkpoint {
  if (checkpoint.files.length === 0) return checkpoint;
  return {
    ...checkpoint,
    files: [],
    filesTotal: checkpoint.filesTotal ?? computeCheckpointFilesTotal(checkpoint.files),
  };
}

function omitCheckpointTurnItemFiles(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "checkpoint" || item.files.length === 0) return item;
  return {
    ...item,
    files: [],
    filesTotal: item.filesTotal ?? computeCheckpointFilesTotal(item.files),
    filesOmitted: true,
  };
}

export function compactTurnItemBodyForWire(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "reasoning": {
      if (
        item.streaming ||
        !isSettledTurnItemStatus(item.status) ||
        item.text.length <= COMPACT_REASONING_THRESHOLD_CHARS
      ) {
        return item;
      }
      const preview = compactReasoningPreview(item.text, COMPACT_REASONING_PREVIEW_CHARS);
      if (preview.length === 0) {
        return { ...item, text: "" };
      }
      return {
        ...item,
        text: preview,
        textOmitted: true,
      };
    }
    case "subagent":
      return compactSettledSubagentBodies(item);
    case "checkpoint":
      return omitCheckpointTurnItemFiles(item);
    default:
      return item;
  }
}

export function omitProjectionCheckpointFilesForWire(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  let checkpointsChanged = false;
  const checkpoints = projection.checkpoints.map((checkpoint) => {
    const next = omitCheckpointRecordFiles(checkpoint);
    if (next !== checkpoint) checkpointsChanged = true;
    return next;
  });

  const mapped = new Map<OrchestrationV2TurnItem, OrchestrationV2TurnItem>();
  let itemsChanged = false;
  const once = (item: OrchestrationV2TurnItem) => {
    let next = mapped.get(item);
    if (next === undefined) {
      next = omitCheckpointTurnItemFiles(item);
      mapped.set(item, next);
      if (next !== item) itemsChanged = true;
    }
    return next;
  };
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    const item = once(row.item);
    return item === row.item ? row : { ...row, item };
  });
  const turnItems = projection.turnItems.map(once);

  if (!checkpointsChanged && !itemsChanged) return projection;
  return {
    ...projection,
    ...(checkpointsChanged ? { checkpoints } : {}),
    ...(itemsChanged ? { turnItems, visibleTurnItems } : {}),
  };
}

/** Keeps shared `turnItems`/`visibleTurnItems` object identity so snapshot compaction still applies. */
export function compactProjectionItemBodiesForWire(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  let subagentsChanged = false;
  const subagents = projection.subagents.map((subagent) => {
    const next = compactSubagentRecordForWire(subagent);
    if (next !== subagent) subagentsChanged = true;
    return next;
  });

  const mapped = new Map<OrchestrationV2TurnItem, OrchestrationV2TurnItem>();
  let itemsChanged = false;
  const once = (item: OrchestrationV2TurnItem) => {
    let next = mapped.get(item);
    if (next === undefined) {
      next = compactTurnItemBodyForWire(item);
      mapped.set(item, next);
      if (next !== item) itemsChanged = true;
    }
    return next;
  };
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    const item = once(row.item);
    return item === row.item ? row : { ...row, item };
  });
  const turnItems = projection.turnItems.map(once);

  if (!subagentsChanged && !itemsChanged) return projection;
  return {
    ...projection,
    ...(subagentsChanged ? { subagents } : {}),
    ...(itemsChanged ? { turnItems, visibleTurnItems } : {}),
  };
}

export function compactHistoryPageForWire<
  T extends {
    readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
    readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
  },
>(page: T): T {
  let itemsChanged = false;
  const items = page.items.map((row) => {
    const item = compactTurnItemBodyForWire(row.item);
    if (item === row.item) return row;
    itemsChanged = true;
    return { ...row, item };
  });
  let subagentsChanged = false;
  const subagents = page.subagents?.map((subagent) => {
    const next = compactSubagentRecordForWire(subagent);
    if (next !== subagent) subagentsChanged = true;
    return next;
  });
  if (!itemsChanged && !subagentsChanged) return page;
  return {
    ...page,
    ...(itemsChanged ? { items } : {}),
    ...(subagentsChanged && subagents !== undefined ? { subagents } : {}),
  };
}

export function compactThreadStreamItemForWire(
  item: OrchestrationV2ThreadStreamItem,
): OrchestrationV2ThreadStreamItem {
  if (item.kind !== "event") return item;
  const { event } = item;
  switch (event.type) {
    case "turn-item.updated": {
      const payload = compactTurnItemBodyForWire(event.payload);
      return payload === event.payload ? item : { ...item, event: { ...event, payload } };
    }
    case "subagent.updated": {
      const payload = compactSubagentRecordForWire(event.payload);
      return payload === event.payload ? item : { ...item, event: { ...event, payload } };
    }
    default:
      return item;
  }
}

import type { OrchestrationMessageContext, ReviewCommentContextRecord } from "@t3tools/contracts";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { findDiffExcerpt } from "@t3tools/shared/reviewCommentFormat";

import { formatReviewSelectedDiff, formatReviewSelectedRangeLabel } from "./reviewCommentSelection";
import type { ReviewRenderableFile, ReviewRenderableLineRow } from "./reviewModel";

function relocateReviewCommentRecord(
  record: ReviewCommentContextRecord,
  lines: ReadonlyArray<ReviewRenderableLineRow>,
): ReviewCommentContextRecord | null {
  const found = findDiffExcerpt(lines, record.diff, record.startIndex);
  if (!found) return null;
  const target = {
    sectionId: record.sectionId,
    sectionTitle: record.sectionTitle,
    filePath: record.filePath,
    lines,
    ...found,
  };
  const diff = formatReviewSelectedDiff(target);
  if (diff === record.diff && found.startIndex === record.startIndex) return null;
  const rangeLabel = formatReviewSelectedRangeLabel(target);
  const suffix = ` ${record.rangeLabel}`;
  return {
    ...record,
    ...found,
    rangeLabel,
    diff,
    ...(record.label.endsWith(suffix)
      ? { label: `${record.label.slice(0, -suffix.length)} ${rangeLabel}` }
      : {}),
  };
}

/**
 * The draft with its queued comments on `sectionId` moved onto the lines they quote in `files`,
 * chips included, or null when none moved.
 */
export function relocateDraftReviewComments(
  text: string,
  context: OrchestrationMessageContext | undefined,
  sectionId: string,
  files: ReadonlyArray<ReviewRenderableFile>,
): { text: string; context: OrchestrationMessageContext } | null {
  if (!context) return null;
  const moved = new Map<string, ReviewCommentContextRecord>();
  const records = context.records.map((record) => {
    if (record.kind !== "review-comment" || "payload" in record || record.sectionId !== sectionId) {
      return record;
    }
    const file = files.find((candidate) => candidate.path === record.filePath);
    const lines = file?.rows.filter((row): row is ReviewRenderableLineRow => row.kind === "line");
    const relocated = lines && relocateReviewCommentRecord(record, lines);
    if (!relocated) return record;
    moved.set(record.contextId, relocated);
    return relocated;
  });
  if (moved.size === 0) return null;
  return {
    text: replaceComposerContextReferences(text, (reference) => {
      const record = moved.get(reference.contextId);
      return record ? formatComposerContextReference(record) : reference.source;
    }),
    context: { ...context, records },
  };
}

const PULL_REQUEST_GENERATED_ID_PREFIXES = [
  "pull-request-context",
  "pull-request-finding",
  "pull-request-guide-stop",
  "pr-comment",
  "pr-reference",
] as const;

const PULL_REQUEST_USER_SELECTION_ID_PREFIX = "pull-request-selection";

function hasProducerIdPrefix(id: string, prefix: string): boolean {
  return id.startsWith(`${prefix}:`) || id.startsWith(`${prefix}-`);
}

/**
 * Whether a review comment's text was typed by the user rather than generated from PR metadata,
 * a review guide stop, or an imported PR review comment.
 */
export function isUserAuthoredReviewComment(comment: {
  readonly id?: string | undefined;
  readonly contextId?: string | undefined;
  readonly sectionId: string;
  readonly diff: string;
  readonly pullRequest?: unknown;
}): boolean {
  if (comment.pullRequest !== undefined) return false;
  if (!comment.sectionId.startsWith("pull-request:")) return true;
  const rawId = comment.id ?? comment.contextId ?? "";
  const normalizedId = rawId.startsWith("review-comment_")
    ? rawId.slice("review-comment_".length)
    : rawId;
  if (
    PULL_REQUEST_GENERATED_ID_PREFIXES.some((prefix) => hasProducerIdPrefix(normalizedId, prefix))
  ) {
    return false;
  }
  if (hasProducerIdPrefix(normalizedId, PULL_REQUEST_USER_SELECTION_ID_PREFIX)) {
    return true;
  }
  return comment.diff.trim().length > 0;
}

interface DiffExcerptLine {
  readonly change: "context" | "add" | "delete";
  readonly content: string;
}

export function diffChangeMarker(change: DiffExcerptLine["change"]): string {
  if (change === "add") return "+";
  if (change === "delete") return "-";
  return " ";
}

/**
 * Finds the rows a formatted excerpt quotes, preferring `nearIndex` and then the copy nearest it,
 * so a comment can follow its code after a refresh. Null when the quoted rows are gone.
 */
export function findDiffExcerpt(
  lines: ReadonlyArray<DiffExcerptLine>,
  excerpt: string,
  nearIndex: number,
): { startIndex: number; endIndex: number } | null {
  const quoted = excerpt.split("\n").filter((line) => !line.startsWith("@@"));
  if (quoted.length === 0) return null;
  const matchesAt = (index: number) =>
    quoted.every((text, offset) => {
      const line = lines[index + offset];
      return line !== undefined && `${diffChangeMarker(line.change)}${line.content}` === text;
    });
  let match = nearIndex >= 0 && matchesAt(nearIndex) ? nearIndex : -1;
  for (let index = 0; match !== nearIndex && index + quoted.length <= lines.length; index += 1) {
    if (!matchesAt(index)) continue;
    if (match < 0 || Math.abs(index - nearIndex) < Math.abs(match - nearIndex)) match = index;
  }
  return match < 0 ? null : { startIndex: match, endIndex: match + quoted.length - 1 };
}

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

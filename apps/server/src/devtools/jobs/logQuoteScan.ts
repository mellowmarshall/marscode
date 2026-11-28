/**
 * Index of the quote that closes a quoted log value opened just before `from`, skipping
 * backslash-escaped characters; -1 when the value is not closed on this line.
 */
export function closingQuoteIndex(line: string, quote: string, from: number): number {
  for (let i = from; i < line.length; i += 1) {
    if (line[i] === "\\") i += 1;
    else if (line[i] === quote) return i;
  }
  return -1;
}

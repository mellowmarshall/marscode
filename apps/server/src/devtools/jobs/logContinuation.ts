// A logical line is joined from at most this many characters, so a run of continued lines stays
// bounded.
const MAX_CONTINUED_CHARS = 65_536;

/**
 * Joins shell `\`-newline continued lines into one logical line before redaction, as the shell
 * does (it removes the backslash and the line break only), so a value continued onto the next
 * line is redacted with the text that names it (`-b sid=\` then `value`). Returns the complete
 * logical line, or no line while it continues.
 */
export function joinContinuedLine(
  pending: string,
  line: string,
): { readonly line?: string; readonly pending: string } {
  let backslashes = 0;
  while (backslashes < line.length && line[line.length - 1 - backslashes] === "\\")
    backslashes += 1;
  if (backslashes % 2 === 0) return { line: pending + line, pending: "" };
  const joined = pending + line.slice(0, -1);
  return joined.length > MAX_CONTINUED_CHARS ? { line: joined, pending: "" } : { pending: joined };
}

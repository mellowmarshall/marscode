// What a run's own output says of its pass: `pass-record: complete`, and the report between its markers.

/** A job log's stage line prefix (`  + 12.345 | `), as the legacy queue's STAGE_LINE_SED drops it. */
const STAGE_LINE_RE = /^ {2}\+ *[0-9]+\.[0-9]{3} \| /;
const ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** The output with the runner's prefix, carriage returns and escape sequences gone. */
export function plainRunOutput(output: string): string {
  return output
    .split("\n")
    .map((line) => line.replace(STAGE_LINE_RE, "  "))
    .join("\n")
    .replaceAll("\r", "\n")
    .replace(ESCAPE_RE, "");
}

/**
 * The run's own word: a `pass-record: complete` line, and `pass-record: incomplete` nowhere, not
 * even inside a line (behind a prefix it still says the run was not whole).
 */
export function passAttested(output: string): boolean {
  const text = plainRunOutput(output);
  if (text.includes("pass-record: incomplete")) return false;
  return text.split("\n").some((line) => /^\s*pass-record: complete\s*$/.test(line));
}

/**
 * The step's report: the text between its last `pass-record-report: begin` and `end` lines, less
 * the indent the begin line had. Empty when it printed none.
 */
export function passReportOf(output: string): string {
  const lines = plainRunOutput(output).split("\n");
  if (lines.at(-1) === "") lines.pop();
  let on = false;
  let buf = "";
  let pad = "";
  let last: string | null = null;
  for (const raw of lines) {
    if (/^\s*pass-record-report: begin\s*$/.test(raw)) {
      on = true;
      buf = "";
      pad = raw.replace(/pass-record-report:.*/, "");
      continue;
    }
    if (/^\s*pass-record-report: end\s*$/.test(raw)) {
      if (on) last = buf;
      on = false;
      continue;
    }
    if (on) buf += `${pad !== "" && raw.startsWith(pad) ? raw.slice(pad.length) : raw}\n`;
  }
  return last ?? "";
}

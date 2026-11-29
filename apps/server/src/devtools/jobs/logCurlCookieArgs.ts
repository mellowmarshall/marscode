import { redactCookieString } from "./logCookieValue.ts";

/**
 * Redacts cookie data in curl commands by reading the line as shell words, the way the shell
 * does, so quoting cannot hide an option or a header name (`"--h""eader"`, `'Cooki''e: …'`,
 * `'-'b`). Each cookie value becomes `[REDACTED]`; cookie names and the rest of the line stay.
 */

interface ShellWord {
  /** The word after quote removal. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

type ShellToken = ShellWord | { readonly operator: true };

const CURL_WORD_RE = /(?:^|[/\\])curl(?:\.exe)?$/i;
// Shell quoting can hide a name only on a line with quotes or escapes; curl needs none to matter.
const SHELL_TEXT_RE = /curl|['"\\]/i;
// Short curl options that take an argument; the rest of the cluster (`-sb`, `-4HCookie:…`) is it.
const SHORT_ARG_OPTIONS = new Set("bcdeoruxyzACDEFHKPQTUXYmtw");
const COOKIE_HEADER_RE = /^(\s*[A-Za-z0-9_-]*?(set-?)?cookie2?\s*:)(.*)$/is;
const SAFE_SHELL_WORD_RE = /^[\w@%+=:,./[\]-]+$/;

/** Index of the quote that closes a span opened before `from`, honoring backslashes in `"`. */
function closeIndex(line: string, quote: string, from: number, escapes: boolean): number {
  for (let i = from; i < line.length; i += 1) {
    if (escapes && line[i] === "\\") i += 1;
    else if (line[i] === quote) return i;
  }
  return -1;
}

const ANSI_C_SIMPLE: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
};

/** Decodes the escapes of a `$'…'` word the way bash does (`\x43`, `\u0043`, `\103`, `\n`). */
function decodeAnsiC(inner: string): string {
  return inner.replace(
    /\\(x[0-9A-Fa-f]{1,2}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|[0-7]{1,3}|c.|.)/g,
    (_match, esc: string) => {
      const kind = esc[0]!;
      // `\x` with no digits is a literal `x` in bash, not a code point.
      if ((kind === "x" || kind === "u" || kind === "U") && esc.length > 1) {
        return String.fromCodePoint(Math.min(Number.parseInt(esc.slice(1), 16), 0x10ffff));
      }
      if (/[0-7]/.test(kind)) return String.fromCharCode(Number.parseInt(esc, 8) & 0xff);
      if (kind === "c" && esc.length > 1) return String.fromCharCode(esc.charCodeAt(1) & 0x1f);
      return ANSI_C_SIMPLE[kind] ?? kind;
    },
  );
}

/** Splits a line into shell words and operators. An unclosed quote is read as a plain char. */
function shellTokens(line: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let text = "";
  let start = -1;
  const flush = (end: number) => {
    if (start !== -1) tokens.push({ text, start, end });
    text = "";
    start = -1;
  };
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    // A bare line break ends a command; a `\`-newline continuation is only a word break.
    if (ch === "\n") {
      flush(i);
      tokens.push({ operator: true });
      continue;
    }
    // A `\`-newline continuation is removed by the shell; the word goes on after it.
    if (ch === "\\" && line[i + 1] === "\n") {
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      flush(i);
      continue;
    }
    if ("|;&()`".includes(ch)) {
      flush(i);
      tokens.push({ operator: true });
      continue;
    }
    if (start === -1) start = i;
    const ansi = ch === "$" && line[i + 1] === "'";
    const quote = ansi ? "'" : ch;
    if (quote === "'" || quote === '"') {
      const open = ansi ? i + 1 : i;
      const close = closeIndex(line, quote, open + 1, ansi || quote === '"');
      if (close !== -1) {
        const inner = line.slice(open + 1, close);
        text += ansi ? decodeAnsiC(inner) : quote === "'" ? inner : inner.replace(/\\(.)/g, "$1");
        i = close;
        continue;
      }
    }
    if (ch === "\\" && i + 1 < line.length) {
      text += line[i + 1];
      i += 1;
      continue;
    }
    text += ch;
  }
  flush(line.length);
  return tokens;
}

/** Writes a redacted word back in the quote style of the word it replaces. */
function requote(raw: string, text: string, value: string): string {
  if (raw === text) return value;
  const quote = /["']/.exec(raw)?.[0];
  if (quote === '"') return `"${value.replace(/["\\$`]/g, "\\$&")}"`;
  if (quote === "'" || !SAFE_SHELL_WORD_RE.test(value)) return `'${value.replace(/'/g, "'\\''")}'`;
  return value;
}

/** What a curl option word asks for: cookie data or a header, attached or in the next word. */
function readOption(
  text: string,
): { kind: "cookie" | "header"; flag: string; arg?: string } | null {
  if (text === "--cookie") return { kind: "cookie", flag: text };
  if (text.startsWith("--cookie="))
    return { kind: "cookie", flag: "--cookie=", arg: text.slice(9) };
  if (text === "--header") return { kind: "header", flag: text };
  if (text.startsWith("--header="))
    return { kind: "header", flag: "--header=", arg: text.slice(9) };
  if (!/^-[^-]/.test(text)) return null;
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (!SHORT_ARG_OPTIONS.has(ch)) continue;
    if (ch !== "b" && ch !== "H") return null;
    const kind = ch === "b" ? "cookie" : "header";
    const rest = text.slice(i + 1);
    return rest ? { kind, flag: text.slice(0, i + 1), arg: rest } : { kind, flag: text };
  }
  return null;
}

/** The redacted form of an option argument, or null when it holds no cookie value. */
function redactArg(kind: "cookie" | "header", arg: string): string | null {
  if (kind === "cookie") return arg.includes("=") ? redactCookieString(arg, false) : null;
  const header = COOKIE_HEADER_RE.exec(arg);
  if (!header) return null;
  return `${header[1]}${redactCookieString(header[3]!, header[2] !== undefined)}`;
}

/**
 * Replaces the cookie data of every curl `-b` / `--cookie` and Cookie / Set-Cookie `-H` /
 * `--header` argument, and every whole Cookie header word, with a redacted word in the same
 * quote style. Data without `=` names a cookie file.
 */
export function redactCurlCookieArgs(line: string): string {
  if (!SHELL_TEXT_RE.test(line)) return line;
  const tokens = shellTokens(line);
  const edits: { start: number; end: number; text: string }[] = [];
  let inCurl = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if ("operator" in token) {
      inCurl = false;
      continue;
    }
    if (CURL_WORD_RE.test(token.text)) inCurl = true;
    // A whole Cookie header word in any command (`'Cooki''e: a=1'`, httpie `Cookie:a=1`).
    const header = token.text.startsWith("-") ? null : redactArg("header", token.text);
    if (header !== null && header !== token.text) {
      const raw = line.slice(token.start, token.end);
      edits.push({ start: token.start, end: token.end, text: requote(raw, token.text, header) });
      continue;
    }
    const option = readOption(token.text);
    // Short `-b` clusters are curl's; `--cookie` and Cookie headers mean cookies anywhere.
    if (
      !option ||
      (!inCurl &&
        option.flag.startsWith("-") &&
        !option.flag.startsWith("--") &&
        option.kind === "cookie")
    ) {
      continue;
    }
    let word: ShellWord = token;
    let arg = option.arg;
    let flag = option.arg === undefined ? "" : option.flag;
    if (arg === undefined) {
      const next = tokens[i + 1];
      if (!next || "operator" in next) continue;
      word = next;
      arg = next.text;
      i += 1;
    }
    const redacted = redactArg(option.kind, arg);
    if (redacted !== null) {
      const raw = line.slice(word.start, word.end);
      const text =
        raw === word.text ? `${flag}${redacted}` : `${flag}${requote(raw, word.text, redacted)}`;
      edits.push({ start: word.start, end: word.end, text });
    }
  }
  let out = "";
  let last = 0;
  for (const edit of edits) {
    // A word that spans a `\`-newline keeps its line breaks, so line positions do not move.
    const breaks = "\n".repeat(line.slice(edit.start, edit.end).split("\n").length - 1);
    out += `${line.slice(last, edit.start)}${edit.text}${breaks}`;
    last = edit.end;
  }
  return out + line.slice(last);
}

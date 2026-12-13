/** Minimal POSIX-ish shell word splitting used to spot real program invocations in agent commands. */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

/** Reads the heredoc delimiter token after `<<` / `<<-`, returning the updated index or null. */
function readHeredocSpec(
  input: string,
  afterOp: number,
  stripTabs: boolean,
): { readonly spec: PendingHeredoc; readonly nextIndex: number } | null {
  let j = afterOp;
  while (j < input.length && (input[j] === " " || input[j] === "\t")) j += 1;
  let delimiter = "";
  let quote: '"' | "'" | null = null;
  while (j < input.length) {
    const c = input[j]!;
    if (quote !== null) {
      if (c === quote) quote = null;
      else delimiter += c;
      j += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      j += 1;
    } else if (c === "\\" && j + 1 < input.length) {
      delimiter += input[j + 1]!;
      j += 2;
    } else if (
      c === " " ||
      c === "\t" ||
      c === "\r" ||
      c === "\n" ||
      c === ";" ||
      c === "|" ||
      c === "&" ||
      c === ">" ||
      c === "<" ||
      c === "(" ||
      c === ")"
    ) {
      break;
    } else {
      delimiter += c;
      j += 1;
    }
  }
  return delimiter.length > 0 ? { spec: { delimiter, stripTabs }, nextIndex: j - 1 } : null;
}

/** Skips queued heredoc bodies starting after a newline, returning the index of the final skipped newline. */
function skipHeredocBodies(
  input: string,
  newlineIndex: number,
  heredocs: Array<PendingHeredoc>,
): number {
  let pos = newlineIndex + 1;
  while (heredocs.length > 0 && pos <= input.length) {
    const spec = heredocs.shift()!;
    while (pos <= input.length) {
      const nl = input.indexOf("\n", pos);
      const lineEnd = nl === -1 ? input.length : nl;
      let line = input.slice(pos, lineEnd).replace(/\r$/, "");
      if (spec.stripTabs) line = line.replace(/^\t+/, "");
      pos = nl === -1 ? input.length + 1 : nl + 1;
      if (line === spec.delimiter) break;
    }
  }
  return Math.min(input.length, pos) - 1;
}

/** Splits a shell line into simple commands of unquoted tokens, honoring quotes, escapes, and heredocs. */
export function splitShellCommands(input: string): Array<Array<string>> {
  const commands: Array<Array<string>> = [];
  const pendingHeredocs: Array<PendingHeredoc> = [];
  let tokens: Array<string> = [];
  let token = "";
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  let redirect = false;
  const endToken = () => {
    if (hasToken && !redirect) tokens.push(token);
    if (hasToken) redirect = false;
    token = "";
    hasToken = false;
  };
  const endCommand = () => {
    endToken();
    redirect = false;
    if (tokens.length > 0) commands.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < input.length) token += input[++i];
      else token += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
    } else if (ch === "\\" && i + 1 < input.length) {
      const next = input[++i]!;
      if (next !== "\n") {
        token += next;
        hasToken = true;
      }
    } else if (ch === "<" && input[i + 1] === "<" && input[i + 2] !== "<") {
      if (!/^\d*$/.test(token)) endToken();
      token = "";
      hasToken = false;
      redirect = false;
      const stripTabs = input[i + 2] === "-";
      const parsed = readHeredocSpec(input, i + (stripTabs ? 3 : 2), stripTabs);
      if (parsed) {
        pendingHeredocs.push(parsed.spec);
        i = parsed.nextIndex;
      } else {
        i += stripTabs ? 2 : 1;
      }
    } else if (ch === ">" || ch === "<") {
      if (!/^\d*$/.test(token)) endToken();
      token = "";
      hasToken = false;
      redirect = true;
      while (input[i + 1] === ">" || input[i + 1] === "<" || input[i + 1] === "&") i += 1;
    } else if (ch === "\n") {
      endCommand();
      if (pendingHeredocs.length > 0) {
        i = skipHeredocBodies(input, i, pendingHeredocs);
      }
    } else if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      endCommand();
    } else if (ch === " " || ch === "\t" || ch === "\r") {
      endToken();
    } else {
      token += ch;
      hasToken = true;
    }
  }
  endCommand();
  return commands;
}

export function shellBasename(token: string): string {
  return token.slice(token.lastIndexOf("/") + 1);
}

/** Drops wrappers (`env`, `nohup`, `timeout 1h`, `uv run`, `cerno watch … --`) ahead of the real program. */
export function stripShellWrappers(tokens: ReadonlyArray<string>): ReadonlyArray<string> {
  let rest = tokens;
  for (let guard = 0; guard < 8 && rest.length > 0; guard += 1) {
    const head = shellBasename(rest[0]!);
    if (ENV_ASSIGNMENT.test(rest[0]!)) rest = rest.slice(1);
    else if (head === "env" || head === "nohup" || head === "exec" || head === "time") {
      rest = rest.slice(1);
    } else if (head === "timeout") {
      let i = 1;
      while (i < rest.length && rest[i]!.startsWith("-")) i += 1;
      rest = rest.slice(i + 1);
    } else if ((head === "uv" || head === "poetry" || head === "pixi") && rest[1] === "run") {
      let i = 2;
      while (i < rest.length && rest[i]!.startsWith("-")) i += 1;
      rest = rest.slice(i);
    } else if (head === "cerno") {
      const sep = rest.indexOf("--");
      if (sep < 0) return [];
      rest = rest.slice(sep + 1);
    } else return rest;
  }
  return rest;
}

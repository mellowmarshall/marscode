// oxlint-disable effecttsgo/node-builtin-import -- PLAYBOOK §16 text guard: collects every text a forge CLI call would send, inline or from files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { GH_API_BUNDLED_BOOLS, GH_API_OTHER_VALUE_FLAGS, matchGhValueFlag } from "./ghArgParse.ts";

const HARDENED_ARCHIVE_PATH = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin";

const MAX_TEXT_BYTES = 1024 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

// Commands that read or address GitHub but post no text another person can read.
const READ_ONLY_COMMANDS = new Set(
  "alias attestation auth browse cache codespace completion config extension gpg-key help search secret ssh-key status version --version --help -h".split(
    " ",
  ),
);
const READ_ONLY_SUBS = new Set(
  "view list ls status diff checks clone checkout download watch".split(" "),
);
const TARGET_FLAGS = new Set(["-R", "--repo", "--hostname"]);
const BODY_FILE_COMMANDS = new Set(["issue", "pr", "release"]);

export interface PostedText {
  readonly source: string;
  readonly text: string;
  readonly surface?: "github-text" | "tree" | undefined;
}

/** Text a call would post, plus whatever the guard could not read and so must refuse. */
export interface CollectedText {
  readonly texts: PostedText[];
  readonly files: string[];
  readonly unreadable: string[];
  editor: boolean;
}

export interface TextReadOptions {
  /** Reads the command's stdin once; absent where stdin belongs to someone else (the hook). */
  readonly readStdin?: (() => string) | undefined;
}

const emptyCollected = (): CollectedText => ({
  texts: [],
  files: [],
  unreadable: [],
  editor: false,
});

/** Adds a referenced file (`-` for stdin); anything not a small regular file is unreadable. */
function addFile(
  out: CollectedText,
  source: string,
  ref: string,
  cwd: string,
  options: TextReadOptions,
): string | null {
  if (ref === "-") {
    if (!options.readStdin) {
      out.unreadable.push(`${source} (stdin)`);
      return null;
    }
    const text = options.readStdin();
    out.texts.push({ source, text });
    return text;
  }
  try {
    const stat = NodeFS.statSync(NodePath.resolve(cwd, ref));
    if (!stat.isFile() || stat.size > MAX_TEXT_BYTES) {
      out.unreadable.push(`${source} (not a regular file under ${MAX_TEXT_BYTES} bytes)`);
      return null;
    }
    const text = NodeFS.readFileSync(NodePath.resolve(cwd, ref), "utf8");
    out.texts.push({ source, text });
    return text;
  } catch {
    out.unreadable.push(`${source} (missing)`);
    return null;
  }
}

/** Any value of 16+ base64 characters that decodes to UTF-8 text is also scanned decoded. */
function addMaybeBase64(out: CollectedText, source: string, value: string): void {
  out.texts.push({ source, text: value });
  const compact = value.replace(/\s+/g, "");
  if (compact.length < 16 || !BASE64_RE.test(compact)) return;
  try {
    const text = UTF8.decode(Buffer.from(compact, "base64"));
    out.texts.push({ source: `${source}(base64)`, text });
  } catch {
    // Not UTF-8 text: binary data carries no prose to scan.
  }
}

function addJsonStrings(out: CollectedText, source: string, value: unknown): void {
  if (typeof value === "string") addMaybeBase64(out, source, value);
  else if (Array.isArray(value))
    value.forEach((item, i) => addJsonStrings(out, `${source}.${i}`, item));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) addJsonStrings(out, `${source}.${key}`, item);
  }
}

function addApiInput(out: CollectedText, raw: string | null): void {
  if (raw === null) return;
  try {
    addJsonStrings(out, "input", JSON.parse(raw) as unknown);
  } catch {
    // A raw (non-JSON) body is already scanned as the file text.
  }
}

/** Every `-f`/`-F` field value and every string in `--input` of a writing `gh api` call. */
export function collectApiTexts(
  args: ReadonlyArray<string>,
  apiIdx: number,
  cwd: string,
  options: TextReadOptions,
): CollectedText {
  const out = emptyCollected();
  const copy = [...args];
  for (let i = 0; i < copy.length; i += 1) {
    if (i === apiIdx) continue;
    const a = copy[i]!;
    if (a === "--") break;
    const otherMatch =
      matchGhValueFlag(copy, i, "-X", "--method", GH_API_BUNDLED_BOOLS) ??
      matchGhValueFlag(copy, i, "-H", "--header", GH_API_BUNDLED_BOOLS) ??
      matchGhValueFlag(copy, i, "-q", "--jq", GH_API_BUNDLED_BOOLS) ??
      matchGhValueFlag(copy, i, "-t", "--template", GH_API_BUNDLED_BOOLS) ??
      matchGhValueFlag(copy, i, "-p", "--preview", GH_API_BUNDLED_BOOLS);
    if (otherMatch) {
      i += otherMatch.step;
      continue;
    }
    const eq = a.startsWith("-") ? a.indexOf("=") : -1;
    if (GH_API_OTHER_VALUE_FLAGS.has(eq === -1 ? a : a.slice(0, eq))) {
      if (eq === -1) i += 1;
      continue;
    }
    const input = matchGhValueFlag(copy, i, null, "--input");
    if (input) {
      addApiInput(out, addFile(out, "input", input.value, cwd, options));
      i += input.step;
      continue;
    }
    const raw = matchGhValueFlag(copy, i, "-f", "--raw-field", GH_API_BUNDLED_BOOLS);
    const typed = raw ? null : matchGhValueFlag(copy, i, "-F", "--field", GH_API_BUNDLED_BOOLS);
    const field = raw ?? typed;
    if (!field) continue;
    i += field.step;
    const sep = field.value.indexOf("=");
    const key = sep === -1 ? field.value : field.value.slice(0, sep);
    const value = sep === -1 ? "" : field.value.slice(sep + 1);
    const source = `field.${key}`;
    out.texts.push({ source: `${source}.key`, text: key });
    if (typed && value.startsWith("@")) {
      const text = addFile(out, source, value.slice(1), cwd, options);
      if (text !== null) addMaybeBase64(out, `${source}.file`, text);
    } else addMaybeBase64(out, source, value);
  }
  return out;
}

function flagSource(flag: string): string {
  const name = flag.replace(/^-+/, "");
  const short: Readonly<Record<string, string>> = {
    t: "title",
    b: "body",
    n: "notes",
    d: "desc",
    F: "body-file",
  };
  return flag.startsWith("--") ? name : (short[name] ?? name);
}

/** The text-file reference a flag carries, if any. */
function fileRefFlag(cmd: string, flag: string, value: string): string | null {
  if (flag === "--input" || flag.endsWith("-file")) return value;
  if (cmd === "gist" && (flag === "-a" || flag === "--add")) return value;
  if (flag !== "-F" && flag !== "--field") return null;
  if (BODY_FILE_COMMANDS.has(cmd)) return value;
  const sep = value.indexOf("=");
  return sep !== -1 && value.slice(sep + 1).startsWith("@") ? value.slice(sep + 2) : null;
}

/** Flags that take no value, so the next argument is a positional (often a local file path). */
const VALUELESS_FLAGS = new Set([
  "--clobber",
  "--draft",
  "--fill",
  "--generate-notes",
  "--latest",
  "--merge",
  "--prerelease",
  "--private",
  "--public",
  "--rebase",
  "--squash",
  "--verify-tag",
  "--web",
]);

const isPlainFlag = (a: string) => /^-{1,2}[A-Za-z][A-Za-z0-9-]*$/.test(a);

const TAR_EXT_RE = /\.(?:tar|tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2)$/i;
const ZIP_EXT_RE = /\.(?:zip|apk|ipa|aab|jar|whl)$/i;
const MAX_ARCHIVE_STREAM_BYTES = 32 * 1024 * 1024;

function isExistingRegularFile(cwd: string, ref: string): boolean {
  try {
    return NodeFS.statSync(NodePath.resolve(cwd, ref)).isFile();
  } catch {
    return false;
  }
}

const PY_ZIP_LIST =
  'import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as z:\n print("\\n".join(z.namelist()))';
const PY_ZIP_STREAM = `import sys,zipfile
rem=${MAX_ARCHIVE_STREAM_BYTES}
with zipfile.ZipFile(sys.argv[1]) as z:
 for i in z.infolist():
  if i.is_dir(): continue
  with z.open(i) as f:
   chunk=f.read(rem+1)
   if len(chunk)>rem: sys.exit(2)
   sys.stdout.buffer.write(chunk)
   rem-=len(chunk)`;

function collectArchiveTexts(out: CollectedText, abs: string): boolean {
  const isTar = TAR_EXT_RE.test(abs);
  const isZip = !isTar && ZIP_EXT_RE.test(abs);
  if (!isTar && !isZip) return false;
  const name = NodePath.basename(abs);
  const archiveEnv = { ...process.env, PATH: HARDENED_ARCHIVE_PATH };
  let listRes = isTar
    ? NodeChildProcess.spawnSync("tar", ["-tf", abs], {
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
        env: archiveEnv,
      })
    : NodeChildProcess.spawnSync("unzip", ["-Z1", abs], {
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 8 * 1024 * 1024,
        env: archiveEnv,
      });
  let usePythonZip = false;
  if (isZip && listRes.error && (listRes.error as NodeJS.ErrnoException).code === "ENOENT") {
    usePythonZip = true;
    listRes = NodeChildProcess.spawnSync("python3", ["-c", PY_ZIP_LIST, abs], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      env: archiveEnv,
    });
  }
  if (
    listRes.error ||
    (listRes.status !== 0 && !(isZip && !usePythonZip && listRes.status === 1))
  ) {
    out.unreadable.push(`file (unreadable archive ${name})`);
    return true;
  }
  if (listRes.stdout.trim()) {
    out.texts.push({ source: "file(archive-entries)", text: listRes.stdout, surface: "tree" });
  }
  const streamRes = isTar
    ? NodeChildProcess.spawnSync("tar", ["-xOf", abs], {
        timeout: 60_000,
        maxBuffer: MAX_ARCHIVE_STREAM_BYTES,
        env: archiveEnv,
      })
    : usePythonZip
      ? NodeChildProcess.spawnSync("python3", ["-c", PY_ZIP_STREAM, abs], {
          timeout: 60_000,
          maxBuffer: MAX_ARCHIVE_STREAM_BYTES,
          env: archiveEnv,
        })
      : NodeChildProcess.spawnSync("unzip", ["-p", abs], {
          timeout: 60_000,
          maxBuffer: MAX_ARCHIVE_STREAM_BYTES,
          env: archiveEnv,
        });
  if (
    streamRes.error ||
    (streamRes.status !== 0 && !(isZip && !usePythonZip && streamRes.status === 1))
  ) {
    out.unreadable.push(`file (unreadable archive contents ${name})`);
    return true;
  }
  const buf = Buffer.isBuffer(streamRes.stdout)
    ? streamRes.stdout
    : Buffer.from(streamRes.stdout ?? "", "utf8");
  if (buf.length > 0) {
    const isBinary = buf.includes(0);
    const text = isBinary ? printableRuns(buf) : buf.toString("utf8");
    if (text.trim()) {
      out.texts.push({
        source: isBinary ? "file(strings)" : "file(archive)",
        text,
        surface: "tree",
      });
    }
  }
  return true;
}

function addPositional(
  out: CollectedText,
  source: string,
  arg: string,
  cwd: string,
  options: TextReadOptions,
  textOnly = false,
  allowAssetLabel = false,
): void {
  if (arg === "-") {
    addFile(out, source, arg, cwd, options);
    return;
  }
  let targetArg = arg;
  if (allowAssetLabel) {
    const hashIdx = arg.indexOf("#");
    if (hashIdx > 0) {
      const left = arg.slice(0, hashIdx);
      const label = arg.slice(hashIdx + 1);
      if (isExistingRegularFile(cwd, left)) {
        if (label.trim()) out.texts.push({ source: "asset-label", text: label });
        targetArg = left;
      }
    }
  }
  const abs = NodePath.resolve(cwd, targetArg);
  let stat: NodeFS.Stats | null = null;
  try {
    stat = NodeFS.statSync(abs);
  } catch {
    stat = null;
  }
  if (stat === null) {
    out.texts.push({ source, text: arg });
    return;
  }
  out.texts.push({ source: "file-name", text: NodePath.basename(abs) });
  if (stat.isDirectory()) return;
  if (!stat.isFile() || !isBinaryFile(abs)) {
    addFile(out, "file", abs, cwd, options);
    return;
  }
  if (textOnly || stat.size > MAX_BINARY_BYTES) {
    out.unreadable.push(
      `file (binary${textOnly ? " gist file" : ` over ${MAX_BINARY_BYTES} bytes`})`,
    );
    return;
  }
  out.files.push(abs);
  if (collectArchiveTexts(out, abs)) return;
  out.texts.push({
    source: "file(strings)",
    text: printableRuns(NodeFS.readFileSync(abs)),
    surface: "tree",
  });
}

const MAX_BINARY_BYTES = 512 * 1024 * 1024;

/** Printable ASCII runs of 6+ bytes, one per line: what a reader of the asset could extract. */
export function printableRuns(bytes: Buffer): string {
  const runs: string[] = [];
  let start = -1;
  for (let i = 0; i <= bytes.length; i += 1) {
    const b = i < bytes.length ? bytes[i]! : 0;
    const printable = (b >= 0x20 && b < 0x7f) || b === 0x09;
    if (printable && start === -1) start = i;
    else if (!printable && start !== -1) {
      if (i - start >= 6) runs.push(bytes.toString("latin1", start, i));
      start = -1;
    }
  }
  return runs.join("\n");
}

/** A NUL byte in the first 8 KiB marks a binary file (archive, image, AppImage). */
function isBinaryFile(abs: string): boolean {
  const fd = NodeFS.openSync(abs, "r");
  try {
    const head = Buffer.alloc(8192);
    const read = NodeFS.readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, read).includes(0);
  } finally {
    NodeFS.closeSync(fd);
  }
}

/**
 * Every argv value after the command words of a high-level forge call, plus every text file it
 * references. Target-only values (`-R`, `--hostname`) and bare flags or numbers are skipped.
 */
export function collectArgvTexts(
  args: ReadonlyArray<string>,
  words: ReadonlyArray<{ readonly index: number; readonly word: string }>,
  cwd: string,
  options: TextReadOptions,
): CollectedText | null {
  const cmd = words[0]?.word ?? "";
  const sub = words[1]?.word ?? "";
  if (READ_ONLY_COMMANDS.has(cmd) || READ_ONLY_SUBS.has(sub)) return null;
  const out = emptyCollected();
  const wordIdx = new Set(words.slice(0, 2).map((w) => w.index));
  const gistEdit = cmd === "gist" && sub === "edit";
  let gistEditText = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (wordIdx.has(i) || a === "--") continue;
    if (TARGET_FLAGS.has(a)) {
      i += 1;
      continue;
    }
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq === -1 ? a : a.slice(0, eq);
    if (TARGET_FLAGS.has(flag) || /^-R./.test(a)) continue;
    if (flag === "--editor" || (flag === "-e" && (cmd === "issue" || cmd === "pr"))) {
      out.editor = true;
      continue;
    }
    if (gistEdit && ["-a", "--add", "-d", "--desc"].includes(flag)) gistEditText = true;
    // `-bTEXT`: a short flag with its value attached.
    if (/^-[A-Za-z]./.test(a) && !a.startsWith("--")) {
      const attachedRef = fileRefFlag(cmd, a.slice(0, 2), a.slice(2).replace(/^=/, ""));
      if (attachedRef !== null) addFile(out, flagSource(a.slice(0, 2)), attachedRef, cwd, options);
      else out.texts.push({ source: flagSource(a.slice(0, 2)), text: a.slice(2) });
      continue;
    }
    const separate = eq === -1 && isPlainFlag(a) && i + 1 < args.length;
    const value = eq !== -1 ? a.slice(eq + 1) : separate ? args[i + 1]! : null;
    const fileRef = value === null ? null : fileRefFlag(cmd, flag, value);
    if (fileRef !== null) {
      addFile(out, flagSource(flag), fileRef, cwd, options);
      if (separate) i += 1;
    } else if (eq !== -1) {
      out.texts.push({ source: flagSource(flag), text: value! });
    } else if (!isPlainFlag(a) && (!/^\d+$/.test(a) || isExistingRegularFile(cwd, a))) {
      const prev = args[i - 1] ?? "";
      // After a flag this may be the flag's posted value, so its raw text is always scanned.
      if (isPlainFlag(prev) && !VALUELESS_FLAGS.has(prev)) {
        out.texts.push({ source: flagSource(prev), text: a });
      }
      addPositional(
        out,
        isPlainFlag(prev) ? flagSource(prev) : "arg",
        a,
        cwd,
        options,
        cmd === "gist",
        cmd === "release",
      );
    }
  }
  if (gistEdit && !gistEditText) out.editor = true;
  return out;
}

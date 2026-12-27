// Unified host prefix umask and StrictModes directory-trust policy, TOCTOU-safe probe/repair scripts, and drift parsing.
import { shellSingleQuote } from "@t3tools/ssh/command";

export const HOST_UMASK = "022";
export const HOST_PREFIX_POLICY_REPO = "host-prefix-policy";
/** Probe metadata keys excluded from pass-record `tools` claims (which enforce a 200-char value cap). */
export const NON_TOOL_PROBE_KEYS: ReadonlySet<string> = new Set([
  "__prefix_drift",
  "__umask",
  "__catalog_fp",
]);

/** Strips host-hygiene metadata keys before storing probe output in a pass-record claim. */
export function stripHostMetaProbeKeys(
  tools: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(tools)) {
    if (!NON_TOOL_PROBE_KEYS.has(key)) out[key] = value;
  }
  return out;
}

/**
 * User-owned prefix directories checked on every CI host (if present) for ownership and
 * `!(st_mode & 0022)` without following symlinks past `$HOME` (OpenSSH StrictModes parity).
 * `'.'` is `$HOME` itself (opened with `O_DIRECTORY`, allowing a symlinked home root).
 */
export const BASE_STRICT_PREFIX_DIRS: ReadonlyArray<string> = [
  ".",
  ".local",
  ".local/bin",
  ".local/lib",
  ".local/lib/marscode",
  ".local/lib/marscode-tools",
  ".local/share",
  ".local/share/ship-queue",
  ".local/share/ship-queue/live",
  ".local/share/ship-queue/versions",
  ".local/share/ship-queue-ci",
  ".config",
];

const PREFIX_POLICY_FIELDS = new Set(["strict_dirs_if_present"]);
const STRICT_REL_DIR_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export interface CiPrefixPolicy {
  readonly strict_dirs_if_present?: ReadonlyArray<string> | undefined;
}

export type PrefixDriftKind = "mode" | "symlink" | "owner" | "notdir" | "error";

export interface PrefixDriftItem {
  readonly kind: PrefixDriftKind;
  readonly path: string;
  readonly detail: string;
  readonly autoRepairable: boolean;
  readonly requiresRoot: boolean;
  readonly raw: string;
}

/** Validates the optional closed-schema `prefix_policy` section of `ci-hosts.json`. */
export function validatePrefixPolicy(raw: unknown): {
  readonly policy?: CiPrefixPolicy | undefined;
  readonly errors: ReadonlyArray<string>;
} {
  if (raw === undefined || raw === null) return { errors: [] };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { errors: ["prefix_policy is not an object"] };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];
  for (const key of Object.keys(obj)) {
    if (!PREFIX_POLICY_FIELDS.has(key)) {
      errors.push(
        `prefix_policy has unknown field ${JSON.stringify(key)} (allowed: ${[...PREFIX_POLICY_FIELDS].toSorted().join(", ")})`,
      );
    }
  }
  let strictDirs: string[] | undefined;
  if ("strict_dirs_if_present" in obj) {
    const val = obj.strict_dirs_if_present;
    if (!Array.isArray(val)) {
      errors.push("prefix_policy.strict_dirs_if_present must be a list of relative directories");
    } else {
      const seen = new Set<string>();
      strictDirs = [];
      for (const item of val) {
        if (typeof item !== "string" || !STRICT_REL_DIR_RE.test(item)) {
          errors.push(
            `prefix_policy.strict_dirs_if_present entry ${JSON.stringify(item)} is not a safe relative directory path`,
          );
          continue;
        }
        const segs = item.split("/");
        if (segs.includes(".") || segs.includes("..")) {
          errors.push(
            `prefix_policy.strict_dirs_if_present entry ${JSON.stringify(item)} must not contain '.' or '..' segments`,
          );
          continue;
        }
        if (seen.has(item)) {
          errors.push(
            `prefix_policy.strict_dirs_if_present entry ${JSON.stringify(item)} is duplicated`,
          );
          continue;
        }
        seen.add(item);
        strictDirs.push(item);
      }
    }
  }
  if (errors.length > 0) return { errors };
  return {
    policy: strictDirs ? { strict_dirs_if_present: strictDirs } : {},
    errors: [],
  };
}

/** Merges base trust-chain directories with optional catalog `strict_dirs_if_present`. */
export function resolveStrictPrefixDirs(policy?: CiPrefixPolicy): ReadonlyArray<string> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rel of [...BASE_STRICT_PREFIX_DIRS, ...(policy?.strict_dirs_if_present ?? [])]) {
    if (!seen.has(rel)) {
      seen.add(rel);
      out.push(rel);
    }
  }
  return out;
}

const PREFIX_WALK_PY = [
  "import errno, os, pwd, stat, sys",
  "mode = sys.argv[1]",
  "targets = sys.argv[2:]",
  "uid = os.geteuid()",
  "try:",
  "    home = os.environ.get('HOME') or pwd.getpwuid(uid).pw_dir",
  "except KeyError:",
  "    print('__prefix_drift\\terror:.:no_passwd' if mode == 'probe' else 'prefix-perms: unresolved=error:.:no_passwd')",
  "    raise SystemExit(0 if mode == 'probe' else 1)",
  "clo = getattr(os, 'O_CLOEXEC', 0)",
  "base_flags = os.O_RDONLY | os.O_DIRECTORY | clo",
  "issues = []",
  "repaired = []",
  "seen_issues = set()",
  "bad_prefixes = set()",
  "def record(entry, prefix=None):",
  "    if entry not in seen_issues:",
  "        seen_issues.add(entry)",
  "        issues.append(entry)",
  "    if prefix is not None:",
  "        bad_prefixes.add(prefix)",
  "def check_fd(fd, rel):",
  "    st = os.fstat(fd)",
  "    if st.st_uid != uid:",
  "        record(f'owner:{rel}:{st.st_uid}', rel)",
  "        return False",
  "    perm = stat.S_IMODE(st.st_mode)",
  "    if perm & 0o022:",
  "        if mode == 'repair':",
  "            try:",
  "                os.fchmod(fd, perm & ~0o022)",
  "                after = stat.S_IMODE(os.fstat(fd).st_mode)",
  "            except OSError as exc:",
  "                record(f'mode:{rel}:{perm:04o}')",
  '                sys.stderr.write(f\'prefix-perms: failed to chmod {("~/" + rel) if rel != "." else "~"}: {exc}\\n\')',
  "                return False",
  "            if after & 0o022:",
  "                record(f'mode:{rel}:{after:04o}')",
  "                return False",
  "            repaired.append(f'{rel}:{perm:04o}->{after:04o}')",
  "        else:",
  "            record(f'mode:{rel}:{perm:04o}')",
  "    return True",
  "def sanitise_err(exc):",
  "    code = errno.errorcode.get(exc.errno, str(exc.errno)) if exc.errno else exc.__class__.__name__",
  "    return str(code).replace(',', '_').replace(':', '_')",
  "try:",
  "    home_fd = os.open(home, base_flags)",
  "except FileNotFoundError:",
  "    if mode == 'probe':",
  "        print('__prefix_drift\\terror:.:missing')",
  "    else:",
  "        print('prefix-perms: unresolved=error:.:missing')",
  "    raise SystemExit(0 if mode == 'probe' else 1)",
  "except OSError as exc:",
  "    tag = f'error:.:{sanitise_err(exc)}'",
  "    if mode == 'probe':",
  "        print(f'__prefix_drift\\t{tag}')",
  "    else:",
  "        print(f'prefix-perms: unresolved={tag}')",
  "    raise SystemExit(0 if mode == 'probe' else 1)",
  "try:",
  "    check_fd(home_fd, '.')",
  "    if '.' not in bad_prefixes:",
  "        checked_inodes = set()",
  "        for rel in targets:",
  "            if rel == '.':",
  "                continue",
  "            segs = rel.split('/')",
  "            parent_fd = home_fd",
  "            owns_parent = False",
  "            partial = ''",
  "            for seg in segs:",
  "                partial = f'{partial}/{seg}' if partial else seg",
  "                if partial in bad_prefixes:",
  "                    break",
  "                try:",
  "                    next_fd = os.open(seg, base_flags | os.O_NOFOLLOW, dir_fd=parent_fd)",
  "                except FileNotFoundError:",
  "                    break",
  "                except OSError as exc:",
  "                    if exc.errno in (errno.ELOOP, errno.ENOTDIR):",
  "                        try:",
  "                            lst = os.lstat(seg, dir_fd=parent_fd)",
  "                            if stat.S_ISLNK(lst.st_mode):",
  "                                record(f'symlink:{partial}', partial)",
  "                            elif stat.S_ISDIR(lst.st_mode):",
  "                                record(f'error:{partial}:race', partial)",
  "                            else:",
  "                                record(f'notdir:{partial}', partial)",
  "                        except OSError as lst_exc:",
  "                            record(f'error:{partial}:{sanitise_err(lst_exc)}', partial)",
  "                    else:",
  "                        record(f'error:{partial}:{sanitise_err(exc)}', partial)",
  "                    break",
  "                if owns_parent:",
  "                    os.close(parent_fd)",
  "                parent_fd = next_fd",
  "                owns_parent = True",
  "                st_cur = os.fstat(parent_fd)",
  "                inode_key = (st_cur.st_dev, st_cur.st_ino)",
  "                if inode_key not in checked_inodes:",
  "                    checked_inodes.add(inode_key)",
  "                    check_fd(parent_fd, partial)",
  "                if partial in bad_prefixes:",
  "                    break",
  "            if owns_parent:",
  "                os.close(parent_fd)",
  "finally:",
  "    os.close(home_fd)",
  "issues.sort(key=lambda s: tuple(s.split(':')))",
  "if mode == 'probe':",
  "    print('__prefix_drift\\t' + (','.join(issues) if issues else 'ok'))",
  "else:",
  "    if repaired:",
  "        print('prefix-perms: repaired=' + ','.join(sorted(set(repaired))))",
  "    if issues:",
  "        print('prefix-perms: unresolved=' + ','.join(issues))",
  "    elif not repaired:",
  "        print('prefix-perms: ok')",
  "    if any(i.startswith('mode:') for i in issues):",
  "        raise SystemExit(1)",
].join("\n");

function buildPrefixWalkCommand(mode: "probe" | "repair", policy?: CiPrefixPolicy): string {
  const dirs = resolveStrictPrefixDirs(policy).map(shellSingleQuote).join(" ");
  return `python3 -c ${shellSingleQuote(PREFIX_WALK_PY)} ${mode} ${dirs}`;
}

/** Emits the probe snippet recording `__prefix_drift` without ever failing the outer host probe. */
export function buildHostPrefixProbeScript(policy?: CiPrefixPolicy): string {
  const cmd = buildPrefixWalkCommand("probe", policy);
  return `if command -v python3 >/dev/null 2>&1; then ${cmd} 2>/dev/null || printf "__prefix_drift\\tunknown\\n"; else printf "__prefix_drift\\tunknown\\n"; fi`;
}

/**
 * Emits the TOCTOU-safe prefix repair script: sets `umask 022` and strips `go-w` via
 * `openat(..., O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)` + `fstat` + `fchmod`, never widening `0700`
 * or following symlinks past `$HOME`. Exits non-zero only if a `mode:*` fix fails.
 */
export function buildHostPrefixRepairScript(policy?: CiPrefixPolicy): string {
  const cmd = buildPrefixWalkCommand("repair", policy);
  return `umask ${HOST_UMASK}\nif ! command -v python3 >/dev/null 2>&1; then echo "prefix-perms: python3 missing" >&2; exit 1; fi\n${cmd}`;
}

/** Parses `__prefix_drift` from a host probe. Absent or `"ok"` yields `[]`; `"unknown"` yields an error item. */
export function parsePrefixDrift(raw: string | undefined): ReadonlyArray<PrefixDriftItem> {
  if (raw === undefined || raw === "" || raw === "ok") return [];
  if (raw === "unknown") {
    return [
      {
        kind: "error",
        path: ".",
        detail: "probe_unavailable",
        autoRepairable: false,
        requiresRoot: false,
        raw: "error:.:probe_unavailable",
      },
    ];
  }
  const out: PrefixDriftItem[] = [];
  for (const token of raw.split(",")) {
    const entry = token.trim();
    if (!entry) continue;
    const parts = entry.split(":");
    const kindRaw = parts[0] ?? "";
    const path = parts[1] ?? ".";
    const detail = parts.slice(2).join(":");
    if (kindRaw === "mode") {
      out.push({
        kind: "mode",
        path,
        detail: detail || "0775",
        autoRepairable: true,
        requiresRoot: false,
        raw: entry,
      });
    } else if (kindRaw === "symlink") {
      out.push({
        kind: "symlink",
        path,
        detail: "symlink",
        autoRepairable: false,
        requiresRoot: false,
        raw: entry,
      });
    } else if (kindRaw === "owner") {
      out.push({
        kind: "owner",
        path,
        detail: detail || "unknown",
        autoRepairable: false,
        requiresRoot: true,
        raw: entry,
      });
    } else if (kindRaw === "notdir") {
      out.push({
        kind: "notdir",
        path,
        detail: "notdir",
        autoRepairable: false,
        requiresRoot: false,
        raw: entry,
      });
    } else {
      out.push({
        kind: "error",
        path,
        detail: detail || entry,
        autoRepairable: false,
        requiresRoot: false,
        raw: entry,
      });
    }
  }
  return out;
}

export function hasAutoRepairablePrefixDrift(items: ReadonlyArray<PrefixDriftItem>): boolean {
  return items.some((item) => item.autoRepairable);
}

function displayPrefixPath(relPath: string): string {
  return relPath === "." ? "~" : `~/${relPath}`;
}

export function formatPrefixDriftRow(
  item: PrefixDriftItem,
  hostName: string,
): { readonly state: "drift" | "needs-root" | "unknown"; readonly text: string } {
  const display = displayPrefixPath(item.path);
  if (item.kind === "mode") {
    return {
      state: "drift",
      text: `group/world-writable prefix dir ${display} (mode ${item.detail}): run ship-queue hosts provision ${hostName}`,
    };
  }
  if (item.kind === "symlink") {
    return {
      state: "drift",
      text: `symlinked prefix dir ${display} breaks StrictModes/trust checks; replace with a real directory`,
    };
  }
  if (item.kind === "owner") {
    return {
      state: "needs-root",
      text: `prefix dir ${display} is not owned by the CI user (uid ${item.detail})`,
    };
  }
  if (item.kind === "notdir") {
    return {
      state: "drift",
      text: `expected directory at ${display} for StrictModes/trust prefix`,
    };
  }
  return {
    state: "unknown",
    text: `could not inspect prefix dir ${display} (${item.detail})`,
  };
}

/** Runs `buildHostPrefixRepairScript` via `exec` and formats one `PROVISION ... prefix` status line. */
export async function runHostPrefixRepair(input: {
  readonly hostName: string;
  readonly setup: string;
  readonly policy?: CiPrefixPolicy | undefined;
  readonly exec: (
    script: string,
    options: { readonly timeoutMs: number },
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  readonly onProgress?: ((line: string) => void) | undefined;
}): Promise<{ readonly ok: boolean; readonly changed: boolean; readonly line: string }> {
  const res = await input.exec(`${input.setup}\n${buildHostPrefixRepairScript(input.policy)}`, {
    timeoutMs: 60_000,
  });
  const changed = /^prefix-perms: repaired=/m.test(res.stdout);
  const unresolvedMatch = /^prefix-perms: unresolved=(.+)$/m.exec(res.stdout);
  const line =
    res.exitCode !== 0
      ? `PROVISION host=${input.hostName} prefix result=failed: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`}`
      : unresolvedMatch
        ? `PROVISION host=${input.hostName} prefix result=unresolved: ${unresolvedMatch[1]}`
        : changed
          ? `PROVISION host=${input.hostName} prefix result=repaired`
          : `PROVISION host=${input.hostName} prefix result=ok`;
  input.onProgress?.(line);
  return { ok: res.exitCode === 0, changed, line };
}

/** Verifies `__prefix_drift` after repair; targeted reconcile blocks only on `mode:*` or `error:*`. */
export function verifyPrefixDriftAfterRepair(input: {
  readonly hostName: string;
  readonly rawPrefixDrift: string | undefined;
  readonly targeted: boolean;
  readonly onProgress?: ((line: string) => void) | undefined;
}): string | null {
  if (input.rawPrefixDrift === undefined) return null;
  const left = parsePrefixDrift(input.rawPrefixDrift);
  const blocking = input.targeted
    ? left.filter((item) => item.autoRepairable || item.kind === "error")
    : left;
  if (blocking.length === 0) return null;
  const msg = `PROVISION host=${input.hostName} prefix result=failed: unresolved prefix drift (${blocking.map((item) => item.raw).join(", ")})`;
  input.onProgress?.(msg);
  return msg;
}

/** Runs `runHostPrefixRepair` when `shouldRepair` is true, returning `{ failed, prefixRepaired, prefixNeedsVerify }`. */
export async function maybeRepairHostPrefix(input: {
  readonly shouldRepair: boolean;
  readonly hostName: string;
  readonly setup: string;
  readonly policy?: CiPrefixPolicy | undefined;
  readonly preProbePrefixDrift: string | undefined;
  readonly exec: (
    script: string,
    options: { readonly timeoutMs: number },
  ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  readonly onProgress?: ((line: string) => void) | undefined;
}): Promise<{
  readonly failed: string;
  readonly prefixRepaired: boolean;
  readonly prefixNeedsVerify: boolean;
}> {
  if (!input.shouldRepair) {
    return { failed: "", prefixRepaired: false, prefixNeedsVerify: false };
  }
  const repair = await runHostPrefixRepair({
    hostName: input.hostName,
    setup: input.setup,
    policy: input.policy,
    exec: input.exec,
    onProgress: input.onProgress,
  });
  if (!repair.ok) {
    return { failed: repair.line, prefixRepaired: false, prefixNeedsVerify: false };
  }
  return {
    failed: "",
    prefixRepaired: repair.changed,
    prefixNeedsVerify: repair.changed || parsePrefixDrift(input.preProbePrefixDrift).length > 0,
  };
}

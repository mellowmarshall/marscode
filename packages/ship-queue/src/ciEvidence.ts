// oxlint-disable effecttsgo/node-builtin-import -- A failed remote CI's evidence (`ship_ci_evidence=REL`): packed on the CI host with the legacy caps, brought back, and unpacked as untrusted into jobs/<id>/evidence/<host>/.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { shellSingleQuote } from "@t3tools/ssh/command";

import type { ProcessRunner } from "./types.ts";

/** At most this much in all (200 MiB) and per file (50 MiB), videos last: the legacy host caps. */
export const EVIDENCE_CAP = 209_715_200;
const EVIDENCE_ONE = 52_428_800;
const EVIDENCE_MAX_MEMBERS = 10_000;

/**
 * Bash for the CI host, run in the run's worktree after a failed step: packs the declared paths
 * (regular files; the biggest and videos dropped first past the caps) with a manifest naming what
 * was kept and dropped, and prints the tar as base64. Prints nothing when nothing matched.
 */
export function evidencePackScript(input: {
  readonly jobId: string;
  readonly exitCode: number;
  readonly paths: ReadonlyArray<string>;
}): string {
  const rel = input.paths.map((p) => shellSingleQuote(`./${p}`)).join(" ");
  // Every file of the pack's own (manifest, lists, tar) is in a private mktemp directory outside
  // the worktree: nothing is opened at a path the branch could have made a symlink.
  return `d=$(mktemp -d) || exit 0; trap 'rm -rf "$d"' EXIT; man="$d/.ship-queue-evidence.txt"; list="$d/list"; total=0
printf "job %s: exit %s on %s\\nkept (bytes path), at most %s bytes in all and %s per file, videos last:\\n" ${shellSingleQuote(input.jobId)} ${input.exitCode} "$(hostname)" ${EVIDENCE_CAP} ${EVIDENCE_ONE} > "$man"
find ${rel} -type f 2>/dev/null | while IFS= read -r p; do s=$(wc -c < "$p" | tr -d " "); case "$p" in *.webm|*.mp4) v=1 ;; *) v=0 ;; esac; printf "%s %s %s\\n" "$v" "$s" "$p"; done | sort -k1,1n -k2,2n > "$d/all"
: > "$list"
while IFS= read -r e; do size=$(echo "$e" | cut -d" " -f2); path=$(echo "$e" | cut -d" " -f3-)
  if [ "$size" -gt ${EVIDENCE_ONE} ] || [ $((total + size)) -gt ${EVIDENCE_CAP} ]; then echo "dropped $size $path" >> "$man"; continue; fi
  total=$((total + size)); echo "$size $path" >> "$man"; printf "%s\\n" "$path" >> "$list"
done < "$d/all"
if [ -s "$list" ]; then tar -cf "$d/pack.tar" -T "$list" -C "$d" .ship-queue-evidence.txt 2>/dev/null; [ $? -le 1 ] && base64 < "$d/pack.tar"; fi
exit 0`;
}

/** Unpacks a pack as untrusted: regular files only, no member outside DEST, bounded size and count. */
const EXTRACT_PY = `import sys, tarfile, os
src, dest, cap, most = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
with tarfile.open(src) as t:
    members = t.getmembers()
    if len(members) > most or sum(m.size for m in members) > cap:
        sys.exit("refused: more than the host's cap")
    root = os.path.realpath(dest); n = 0
    for m in members:
        if not m.isfile():
            continue
        target = os.path.realpath(os.path.join(root, m.name.lstrip("/")))
        if not target.startswith(root + os.sep):
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with t.extractfile(m) as r, open(target, "wb") as w:
            w.write(r.read(m.size))
        n += 1
    print(n)
`;

/** Writes the base64 pack under DEST; returns the files unpacked, or why none were. */
export async function unpackEvidence(input: {
  readonly run: ProcessRunner;
  readonly base64: string;
  readonly dest: string;
}): Promise<
  { readonly ok: true; readonly files: number } | { readonly ok: false; readonly why: string }
> {
  const text = input.base64.replace(/\s+/g, "");
  if (!text) return { ok: false, why: "the declared paths held nothing" };
  const bytes = Buffer.from(text, "base64");
  if (bytes.length > EVIDENCE_CAP + 20 * 1024 * 1024)
    return { ok: false, why: `over ${EVIDENCE_CAP} bytes` };
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ship-queue-evidence-"));
  try {
    const tar = NodePath.join(tmp, "pack.tar");
    NodeFS.writeFileSync(tar, bytes);
    NodeFS.mkdirSync(input.dest, { recursive: true });
    const res = await input.run({
      command: "python3",
      args: [
        "-I",
        "-c",
        EXTRACT_PY,
        tar,
        input.dest,
        String(EVIDENCE_CAP),
        String(EVIDENCE_MAX_MEMBERS),
      ],
      cwd: tmp,
    });
    const files = Number.parseInt(res.stdout.trim(), 10);
    if (res.exitCode !== 0 || !Number.isInteger(files)) {
      return {
        ok: false,
        why: `the pack could not be read (${res.stderr.trim().split("\n").at(-1) ?? ""})`,
      };
    }
    return { ok: true, files };
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Where a host's evidence lands: jobs/<id>/evidence/<host>/, the host name made safe. */
export function evidenceDir(queueRoot: string, jobId: string, host: string): string {
  const safe = host.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+$/, "_");
  return NodePath.join(queueRoot, "jobs", jobId, "evidence", safe);
}

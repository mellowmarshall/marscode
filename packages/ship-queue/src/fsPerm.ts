// oxlint-disable effecttsgo/node-builtin-import -- Restores owner rwx/rw permissions on trees before cleanup so chmod-000 test dirs cannot wedge CI slots or worktree removal.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export function makeTreeWritableSync(rootPath: string): void {
  const stack: string[] = [rootPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(current);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      try {
        NodeFS.chmodSync(current, (stat.mode & 0o7777) | 0o700);
      } catch {
        continue;
      }
      let entries: NodeFS.Dirent[];
      try {
        entries = NodeFS.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        stack.push(NodePath.join(current, entry.name));
      }
    } else if (stat.isFile()) {
      try {
        NodeFS.chmodSync(current, (stat.mode & 0o7777) | 0o600);
      } catch {
        continue;
      }
    }
  }
}

export function removeDirForceSync(dirPath: string): void {
  try {
    NodeFS.rmSync(dirPath, { recursive: true, force: true });
  } catch {
    makeTreeWritableSync(dirPath);
    NodeFS.rmSync(dirPath, { recursive: true, force: true });
  }
}

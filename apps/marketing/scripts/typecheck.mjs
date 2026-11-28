// Runs `astro check` on a copy of this app outside the checkout. Astro always writes its
// declarations to `<root>/.astro`, so checking in place would change the reviewed tree.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const marketingDir = NodePath.dirname(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
const repoRoot = NodePath.dirname(NodePath.dirname(marketingDir));
// Outputs and dependencies are not copied: `.astro` is what this keeps out of the checkout.
const skipped = new Set([".astro", "dist", "node_modules"]);

const scratch = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-marketing-check-")),
);
// Keep the app at the same depth so TypeScript finds the root's @types as it does in place.
const copy = NodePath.join(scratch, "apps", "marketing");
const cleanUp = () => NodeFS.rmSync(scratch, { recursive: true, force: true });

let child;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (child) child.kill(signal);
    else {
      cleanUp();
      process.exit(1);
    }
  });
}

let status = 1;
try {
  NodeFS.cpSync(marketingDir, copy, {
    recursive: true,
    filter: (source) =>
      !skipped.has(NodePath.relative(marketingDir, source).split(NodePath.sep)[0]),
  });
  NodeFS.symlinkSync(
    NodePath.join(marketingDir, "node_modules"),
    NodePath.join(copy, "node_modules"),
    "junction",
  );
  NodeFS.symlinkSync(
    NodePath.join(repoRoot, "node_modules"),
    NodePath.join(scratch, "node_modules"),
    "junction",
  );
  const astro = NodePath.join(marketingDir, "node_modules", "astro", "bin", "astro.mjs");
  child = NodeChildProcess.spawn(process.execPath, [astro, "check"], {
    cwd: copy,
    // Astro's and Vite's caches would land in the checkout's node_modules through the symlink.
    env: { ...process.env, T3_ASTRO_CACHE_DIR: NodePath.join(scratch, "cache") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  // Tools may print either separator on Windows.
  const toReal = (text) =>
    text
      .replaceAll(copy, marketingDir)
      .replaceAll(copy.replaceAll("\\", "/"), marketingDir.replaceAll("\\", "/"));
  // Report diagnostics against the real files, not the scratch copy. Whole lines only, so a
  // path split across two chunks is still rewritten.
  for (const [source, target] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ]) {
    let pending = "";
    source.setEncoding("utf8");
    source.on("data", (chunk) => {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) target.write(`${toReal(line)}\n`);
    });
    source.on("end", () => target.write(toReal(pending)));
  }
  status = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
} finally {
  cleanUp();
}
// Let piped output drain before the process ends.
process.exitCode = status;

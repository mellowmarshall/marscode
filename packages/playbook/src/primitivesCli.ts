// @effect-diagnostics nodeBuiltinImport:off - CLI handler for `playbook primitives`.
import * as NodeUtil from "node:util";

import type { CliIo } from "./cli.ts";
import { readPrimitivesIndex, verifyPrimitivesIndex } from "./primitivesIndex.ts";
import {
  formatPrimitivesIndex,
  PRIMITIVES_FILENAME,
  searchPrimitivesIndex,
} from "./primitivesSchema.ts";
import { EXIT_FAIL, EXIT_USAGE } from "./result.ts";

export function cmdPrimitives(root: string, args: ReadonlyArray<string>, io: CliIo): number {
  const { values, positionals } = NodeUtil.parseArgs({
    args: [...args],
    allowPositionals: true,
    options: {
      check: { type: "boolean", default: false },
      base: { type: "string" },
      json: { type: "boolean", default: false },
    },
  });

  if (values.check) {
    if (positionals.length > 0) {
      io.err("playbook primitives --check takes no positional search term");
      return EXIT_USAGE;
    }
    const result = verifyPrimitivesIndex(root, { baseRef: values.base });
    if (values.json) {
      io.out(JSON.stringify(result, null, 2));
    } else if (result.ok) {
      const changedNote =
        values.base !== undefined ? `, ${result.checkedChangedFiles} changed files clean` : "";
      io.out(
        `primitives: ok (${result.fileCount} modules, ${result.exportCount} exports verified${changedNote})`,
      );
    } else {
      for (const f of result.findings) {
        io.err(`primitives [${f.kind}] ${f.path}: ${f.detail}`);
      }
    }
    return result.ok ? 0 : EXIT_FAIL;
  }

  const index = readPrimitivesIndex(root);
  if (!index) {
    io.err(`playbook primitives: no valid ${PRIMITIVES_FILENAME} found`);
    return EXIT_USAGE;
  }
  const query = positionals.join(" ").trim();
  const matched = searchPrimitivesIndex(index, query || undefined);
  if (matched.length === 0) {
    io.err(`playbook primitives: no matches for ${JSON.stringify(query)}`);
    return EXIT_FAIL;
  }
  io.out(
    values.json ? JSON.stringify({ groups: matched }, null, 2) : formatPrimitivesIndex(matched),
  );
  return 0;
}

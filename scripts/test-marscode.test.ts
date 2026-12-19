// oxlint-disable effecttsgo/node-builtin-import -- checks manifest paths on disk synchronously
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { SEAM_GROUPS } from "./test-marscode-manifest.ts";
import { marscodeOnlyDeletions } from "./test-marscode.ts";

const ROOT = NodePath.dirname(import.meta.dirname);

describe("test:marscode", () => {
  it("lists only test files that exist", () => {
    const missing = SEAM_GROUPS.flatMap((group) =>
      group.files.map((file) => NodePath.join(group.cwd, file)),
    ).filter((file) => !NodeFS.existsSync(NodePath.join(ROOT, file)));
    expect(missing).toEqual([]);
  });

  it("reports files a merge deleted that upstream kept", () => {
    expect(
      marscodeOnlyDeletions(
        ["packages/ship-queue/src/worker.ts", "apps/web/src/old.ts", "apps/server/src/a.ts"],
        ["apps/web/src/old.ts"],
      ),
    ).toEqual(["apps/server/src/a.ts", "packages/ship-queue/src/worker.ts"]);
    expect(marscodeOnlyDeletions(["apps/web/src/old.ts"], ["apps/web/src/old.ts"])).toEqual([]);
  });
});

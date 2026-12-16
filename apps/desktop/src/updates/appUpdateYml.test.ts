import * as FileSystem from "effect/FileSystem";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";

import {
  genericFeedUrl,
  parseAppUpdateYmlEntries,
  readAppUpdateYml,
  unquoteYamlScalar,
} from "./appUpdateYml.ts";

describe("appUpdateYml", () => {
  it("strips matching quotes while preserving mixed-case provider values", () => {
    expect(unquoteYamlScalar("  'Generic'  ")).toBe("Generic");
    expect(unquoteYamlScalar('  "https://updates.example.test/mac" ')).toBe(
      "https://updates.example.test/mac",
    );
    expect(unquoteYamlScalar("'mismatched\"")).toBe("'mismatched\"");

    const parsed = parseAppUpdateYmlEntries(
      "  provider: 'Generic'\r\n  url: \"https://updates.example.test/desktop\"\r\n  channel: nightly\r\n",
    );
    expect(parsed).toEqual({
      provider: "Generic",
      url: "https://updates.example.test/desktop",
      channel: "nightly",
    });
  });

  it.effect(
    "reads quoted generic feed URLs case-insensitively and ignores non-generic providers",
    () =>
      Effect.gen(function* () {
        const files = new Map<string, string>([
          [
            "/app/generic.yml",
            "provider: 'Generic'\nurl: \"https://updates.example.test/releases\"\n",
          ],
          ["/app/github.yml", "provider: github\nowner: pingdotgg\nrepo: t3code\n"],
        ]);
        const fs = FileSystem.makeNoop({
          readFileString: (filePath) => {
            const content = files.get(filePath);
            return content !== undefined
              ? Effect.succeed(content)
              : Effect.fail({ _tag: "PlatformError" } as never);
          },
        });

        const genericConfig = yield* readAppUpdateYml("/app/generic.yml").pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        expect(Option.getOrUndefined(genericConfig)).toEqual({
          provider: "Generic",
          url: "https://updates.example.test/releases",
        });
        expect(genericFeedUrl(genericConfig)).toBe("https://updates.example.test/releases");

        const githubConfig = yield* readAppUpdateYml("/app/github.yml").pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        expect(Option.getOrUndefined(githubConfig)?.provider).toBe("github");
        expect(genericFeedUrl(githubConfig)).toBeUndefined();
      }),
  );
});

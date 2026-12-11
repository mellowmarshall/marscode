// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as HostProcess from "./HostProcess.ts";
import { RotatingFileSink, makeAsyncRotatingFileSink } from "./logging.ts";

const tempDirectories: string[] = [];

const makeTempDirectory = (): string => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-logging-"));
  tempDirectories.push(directory);
  return directory;
};

const captureError = (run: () => unknown): unknown => {
  try {
    run();
  } catch (cause) {
    return cause;
  }
  throw new Error("Expected operation to throw");
};

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

effectIt.layer(NodeServices.layer)("rotating file sinks", (it) => {
  it.effect.each(["synchronous", "asynchronous"] as const)(
    "%s startup prunes only canonical rotation suffixes",
    (mode) =>
      Effect.gen(function* () {
        const directory = makeTempDirectory();
        const filePath = NodePath.join(directory, "debug.log");
        const retained = ["1", "3", "04", "4.0", "4e0", "0x4", "+4", "notes"];
        for (const suffix of [...retained, "4", "50"]) {
          NodeFS.writeFileSync(`${filePath}.${suffix}`, suffix);
        }
        const options = { filePath, maxBytes: 100, maxFiles: 3 };

        const sink =
          mode === "synchronous"
            ? new RotatingFileSink(options)
            : yield* makeAsyncRotatingFileSink(options);
        if (sink instanceof RotatingFileSink) sink.write("current");
        else yield* sink.write("current");

        expect(NodeFS.readdirSync(directory).sort()).toEqual(
          ["debug.log", ...retained.map((suffix) => `debug.log.${suffix}`)].sort(),
        );
        expect(NodeFS.readFileSync(filePath, "utf8")).toBe("current");
        for (const suffix of retained) {
          expect(NodeFS.readFileSync(`${filePath}.${suffix}`, "utf8")).toBe(suffix);
        }
      }),
  );

  it.effect("serializes concurrent appends across rotation and resumes an existing file", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "async.log");
      NodeFS.writeFileSync(`${filePath}.50`, "obsolete");
      const lines = Array.from(
        { length: 100 },
        (_, index) => `${index.toString().padStart(3, "0")}\n`,
      );
      const sink = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 32, maxFiles: 20 });
      yield* Effect.forEach(lines, (line) => sink.write(line), {
        concurrency: "unbounded",
        discard: true,
      });
      const resumed = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 32, maxFiles: 20 });
      yield* resumed.write("100\n");
      expect(NodeFS.existsSync(`${filePath}.50`)).toBe(false);
      const backups = NodeFS.readdirSync(directory)
        .filter((name) => name.startsWith("async.log."))
        .sort((a, b) => Number(b.slice(10)) - Number(a.slice(10)));
      const contents = [...backups, "async.log"].map((name) =>
        NodeFS.readFileSync(NodePath.join(directory, name), "utf8"),
      );
      expect(contents.every((chunk) => Buffer.byteLength(chunk) <= 32)).toBe(true);
      expect(contents.join("")).toBe(lines.join("") + "100\n");
    }),
  );

  it.effect("reports a failed append and recovers its size before the next rotation", () =>
    Effect.gen(function* () {
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "recovery.log");
      NodeFS.writeFileSync(filePath, "old\n");
      const fs = yield* FileSystem.FileSystem;
      let attempts = 0;
      const sink = yield* makeAsyncRotatingFileSink({ filePath, maxBytes: 8, maxFiles: 2 }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, bytes, options) =>
            ++attempts === 1
              ? fs.writeFile(directory, bytes, options)
              : fs.writeFile(path, bytes, options),
        }),
      );
      const failed = yield* sink.write("new\n").pipe(Effect.result);
      expect(failed._tag).toBe("Failure");
      if (failed._tag === "Failure") expect(failed.failure.operation).toBe("write");
      yield* sink.write("new\n");
      yield* sink.write("end\n");
      expect(NodeFS.readFileSync(`${filePath}.1`, "utf8")).toBe("old\nnew\n");
      expect(NodeFS.readFileSync(filePath, "utf8")).toBe("end\n");
    }),
  );

  it.effect.each(["synchronous", "asynchronous"] as const)(
    "%s sink rotates past a directory in the oldest backup slot",
    (mode) =>
      Effect.gen(function* () {
        const directory = makeTempDirectory();
        const filePath = NodePath.join(directory, "provider.log");
        NodeFS.writeFileSync(filePath, "active");
        NodeFS.writeFileSync(`${filePath}.1`, "one");
        NodeFS.mkdirSync(`${filePath}.2`);
        NodeFS.writeFileSync(NodePath.join(`${filePath}.2`, "stray.txt"), "x");

        const options = { filePath, maxBytes: 4, maxFiles: 2 };
        const sink =
          mode === "synchronous"
            ? new RotatingFileSink(options)
            : yield* makeAsyncRotatingFileSink(options);
        if (sink instanceof RotatingFileSink) sink.write("next");
        else yield* sink.write("next");

        expect(NodeFS.readFileSync(filePath, "utf8")).toBe("next");
        expect(NodeFS.readFileSync(`${filePath}.1`, "utf8")).toBe("active");
        expect(NodeFS.readFileSync(`${filePath}.2`, "utf8")).toBe("one");
      }),
  );
});

describe("RotatingFileSink", () => {
  effectIt.effect("never reports a rotation failure after successfully appending a chunk", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32" || process.getuid?.() === 0) return;
      const directory = makeTempDirectory();
      const filePath = NodePath.join(directory, "log.ndjson");
      const sink = new RotatingFileSink({
        filePath,
        maxBytes: 1,
        maxFiles: 1,
        throwOnError: true,
      });

      sink.write("oversized");

      expect(NodeFS.readFileSync(filePath, "utf8")).toBe("oversized");
      NodeFS.chmodSync(directory, 0o555);
      try {
        const thrown = captureError(() => sink.write("next"));
        expect(thrown).toMatchObject({ operation: "rotate", filePath });
        expect(NodeFS.readFileSync(filePath, "utf8")).toBe("oversized");
      } finally {
        NodeFS.chmodSync(directory, 0o755);
      }
    }),
  );
});

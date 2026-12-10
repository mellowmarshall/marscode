import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

// agy reads only the first manifest present, and skips the plugin when that one does not parse.
export const ANTIGRAVITY_PLUGIN_MANIFEST_PATHS = [
  [".antigravity-plugin", "plugin.json"],
  [".gemini-plugin", "plugin.json"],
  ["plugin.json"],
] as const;

// agy ignores `skills` in an Agent Plugins manifest while its enable-agent-plugins-spec flag is on.
const AGENT_PLUGINS_SCHEMA_PREFIX = "https://agent-plugins.org/schemas/";

const decodePluginManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      $schema: Schema.optional(Schema.Unknown),
      disabled: Schema.optional(Schema.Boolean),
      skills: Schema.optional(
        Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
      ),
    }),
  ),
);

export const decodeAntigravityPluginPreferences = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      plugins: Schema.optional(
        Schema.Record(Schema.String, Schema.Struct({ enabled: Schema.optional(Schema.Boolean) })),
      ),
    }),
  ),
);

/** The skill paths a plugin's manifest adds to its skills/ folder, or undefined when agy skips the plugin. */
export const readAntigravityPluginSkillPaths = Effect.fn("readAntigravityPluginSkillPaths")(
  function* <E>(input: {
    readonly pluginDirectory: string;
    readonly enabled: boolean | undefined;
    readonly maxSkillBytes: number;
    readonly budget: { remainingBytes: number };
    readonly readIfPresent: <A, R>(
      effect: Effect.Effect<A, PlatformError.PlatformError, R>,
      path: string,
    ) => Effect.Effect<A | undefined, E, R>;
    readonly onBudgetExhausted: (manifestPath: string) => E;
  }): Effect.fn.Return<ReadonlyArray<string> | undefined, E, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    for (const segments of ANTIGRAVITY_PLUGIN_MANIFEST_PATHS) {
      const manifestPath = path.join(input.pluginDirectory, ...segments);
      const info = yield* input.readIfPresent(fileSystem.stat(manifestPath), manifestPath);
      if (info?.type !== "File") continue;
      if (info.size > BigInt(Math.min(input.maxSkillBytes, input.budget.remainingBytes))) {
        return yield* Effect.fail(input.onBudgetExhausted(manifestPath));
      }
      const raw = yield* input.readIfPresent(fileSystem.readFileString(manifestPath), manifestPath);
      if (raw === undefined) return undefined;
      input.budget.remainingBytes -= Buffer.byteLength(raw, "utf8");
      const manifest = decodePluginManifest(raw.replace(/^\uFEFF/, ""));
      if (manifest._tag === "None") return undefined;
      const { $schema, disabled, skills } = manifest.value;
      // agy skips a manifest-disabled plugin unless config.json enables it.
      if (disabled === true && input.enabled !== true) return undefined;
      if (typeof $schema === "string" && $schema.startsWith(AGENT_PLUGINS_SCHEMA_PREFIX)) return [];
      return (typeof skills === "string" ? [skills] : (skills ?? [])).map((entry) =>
        path.resolve(input.pluginDirectory, entry),
      );
    }
    return undefined;
  },
);

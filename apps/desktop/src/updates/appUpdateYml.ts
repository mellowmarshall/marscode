import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const AppUpdateYmlConfig = Schema.Record(Schema.String, Schema.String);
export type AppUpdateYmlConfig = typeof AppUpdateYmlConfig.Type;

const decodeAppUpdateYmlConfig = Schema.decodeUnknownEffect(AppUpdateYmlConfig);

export function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  const unquoted =
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
      ? trimmed.slice(1, -1)
      : trimmed;
  return unquoted.trim();
}

export function parseAppUpdateYmlEntries(raw: string): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*(\w+):\s*(.+?)\s*$/.exec(line);
    if (!match?.[1] || !match[2]) continue;
    const value = unquoteYamlScalar(match[2]);
    if (value.length > 0) {
      entries[match[1]] = value;
    }
  }
  return entries;
}

function parseAppUpdateYml(raw: string): Effect.Effect<Option.Option<AppUpdateYmlConfig>> {
  const entries = parseAppUpdateYmlEntries(raw);

  return decodeAppUpdateYmlConfig(entries).pipe(
    Effect.map((config) => (config.provider ? Option.some(config) : Option.none())),
    Effect.orElseSucceed(() => Option.none<AppUpdateYmlConfig>()),
  );
}

export const readAppUpdateYml = (appUpdateYmlPath: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fileSystem) => fileSystem.readFileString(appUpdateYmlPath, "utf-8")),
    Effect.option,
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<AppUpdateYmlConfig>()),
        onSome: parseAppUpdateYml,
      }),
    ),
  );

export const genericFeedUrl = (config: Option.Option<AppUpdateYmlConfig>): string | undefined =>
  Option.getOrUndefined(
    Option.flatMap(config, ({ provider, url }) => {
      if (provider?.toLowerCase() !== "generic" || !url) return Option.none();
      const unquoted = unquoteYamlScalar(url);
      return unquoted.length > 0 ? Option.some(unquoted) : Option.none();
    }),
  );

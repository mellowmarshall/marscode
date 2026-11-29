// Metro and Expo call a function config with Metro's default config before they bundle or
// serve. Other tools that load metro.config.js (knip, tests) pass their own options or nothing.
// metroConfigWrites.test.ts checks this against both tools' real defaults.
const isMetroDefaults = (value) =>
  typeof value?.transformerPath === "string" && Array.isArray(value?.resolver?.sourceExts);

module.exports = { isMetroDefaults };

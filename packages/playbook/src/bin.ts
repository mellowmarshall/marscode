#!/usr/bin/env node
import { migrateLegacyMarscodeConfig } from "@t3tools/guard-protocol/config-home";

import { runPlaybookCli } from "./cli.ts";

migrateLegacyMarscodeConfig();
const code = await runPlaybookCli(process.argv.slice(2), {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
  env: process.env,
  cwd: process.cwd(),
});
process.exitCode = code;

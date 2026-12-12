#!/usr/bin/env node
import { runHygieneCli } from "./cli.ts";

process.exitCode = runHygieneCli(process.argv.slice(2));

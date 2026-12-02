#!/usr/bin/env node
import module from "node:module";
import { main } from "./cli-run.js";
import { holdStdout } from "./cli-stdout.js";

module.enableCompileCache();
// The process ends after the run: output that arrives late, such as a worker thread's, still
// belongs on stderr.
holdStdout();
process.exitCode = await main(process.argv.slice(2), process.cwd(), { hostExtensions: true });

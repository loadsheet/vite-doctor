#!/usr/bin/env node
import module from "node:module";
import { runCli } from "./cli-run.js";
import { holdStdout } from "./cli-stdout.js";

// Must run before cli-main is imported so the Doctor graph and its parsers hit the cache.
// Node skips it when NODE_DISABLE_COMPILE_CACHE is set.
module.enableCompileCache();
// The process ends after the run: output that arrives late, such as a worker thread's, still
// belongs on stderr.
holdStdout();
process.exitCode = await runCli();

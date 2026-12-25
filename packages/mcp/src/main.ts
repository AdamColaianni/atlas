#!/usr/bin/env node
import { main } from './cli.js';

/** The `atlas-agent-tools` command. Everything said to a person goes to stderr. */
main(process.argv.slice(2), process.env, (line) => process.stderr.write(`${line}\n`))
  .then(({ code, running }) => {
    if (!running) process.exit(code);
    const stop = (): void => {
      void running.close().finally(() => process.exit(0));
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  })
  .catch((error: unknown) => {
    process.stderr.write(`atlas-agent-tools: unexpected failure: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });

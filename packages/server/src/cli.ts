#!/usr/bin/env node
import { runCli } from './cli-main.js';

const result = await runCli(process.argv.slice(2), process.env, {
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});

if ('code' in result) {
  process.exitCode = result.code;
} else {
  const stop = (): void => {
    result.server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

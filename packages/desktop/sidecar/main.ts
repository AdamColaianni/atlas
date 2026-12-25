/**
 * The sidecar's entry: what `dist/sidecar.mjs` is built from, and what the
 * shell runs with the system's `node`. See `run.ts` for what it says to the
 * shell and `sidecar.ts` for what it serves.
 */
import { run } from './run.ts';

// Whatever this process makes (the copy, its write-ahead files) is its owner's alone.
process.umask(0o077);

await run({
  env: process.env,
  nodeVersion: process.versions.node,
  stdin: process.stdin,
  say: (line) => void process.stdout.write(`${line}\n`),
  complain: (line) => void process.stderr.write(`${line}\n`),
  onSignal: (signal, listener) => void process.once(signal, listener),
  // The line on stdout is flushed before the process ends: a pipe is written synchronously.
  exit: (code) => process.exit(code),
});

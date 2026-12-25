import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { makeWarmUp } from '../scripts/warm-up.ts';
import { warmUp } from './warm.ts';

/** The app's own SQLite, with nothing around it, runs all that was recorded from core. */
test('everything that is run to make SQLite quick is SQL that it takes', async () => {
  const wasm = join(dirname(createRequire(import.meta.url).resolve('@sqlite.org/sqlite-wasm/package.json')), 'dist', 'sqlite3.wasm');
  const statements = makeWarmUp();
  expect(statements.schema.length).toBeGreaterThan(80);
  expect(statements.asked.length).toBeGreaterThan(20);
  expect(await warmUp({ module: await WebAssembly.compile(readFileSync(wasm)), statements })).toEqual([]);
});

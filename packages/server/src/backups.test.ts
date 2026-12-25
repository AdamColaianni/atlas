import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { migrations, openDatabase } from '@atlas/core';
import { runCli } from './cli-main.js';

/** The server on a database an older version left: a backup first, or no start. */

const latest = Math.max(...migrations.map(({ version }) => version));
let dir: string;
let file: string;
let out: string[];
let errors: string[];
const run = (...argv: string[]): ReturnType<typeof runCli> =>
  runCli(argv, { ATLAS_DB: file, ATLAS_PORT: '0', ATLAS_LOG_LEVEL: 'silent' }, { out: (line) => out.push(line), err: (line) => errors.push(line) });
const backups = (): string[] => readdirSync(dir).filter((name) => name.endsWith('.bak'));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'atlas-server-backups-'));
  file = join(dir, 'atlas.db');
  out = [];
  errors = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
    errors.push(String(line));
    return true;
  });
  const old = openDatabase(file, { migrations: migrations.filter(({ version }) => version < latest) });
  old.exec(`INSERT INTO thoughts (id, text, captured_at, source, status)
            VALUES ('01HZZZZZZZZZZZZZZZZZZZZZZZ', 'the zanzibar password', '2024-10-01T10:00:00.000Z', 'app', 'inbox')`);
  old.close();
});
afterEach(() => {
  vi.restoreAllMocks();
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

test('any atlas command that opens it makes the backup, and a scrub over HTTP removes it', async () => {
  expect(await run('device', 'add', 'laptop', '--kind', 'desktop')).toEqual({ code: 0 });
  const token = out.find((line) => line.startsWith('Token: '))?.slice('Token: '.length) ?? '';
  const [name] = backups();
  expect(name).toMatch(new RegExp(`^atlas\\.db\\.before-v${latest - 1}-`));
  expect(errors.join('')).toContain(join(dir, name ?? '-'));

  const result = await run('serve');
  if (!('server' in result)) throw new Error(`serve did not start: ${errors.join('\n')}`);
  try {
    expect(backups()).toEqual([name]);
    const answer = await fetch(`${result.server.url}/thoughts/01HZZZZZZZZZZZZZZZZZZZZZZZ/scrub`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(answer.status).toBe(200);
    expect(backups()).toEqual([]);
  } finally {
    await result.server.close();
  }
});

test.skipIf(process.getuid?.() === 0)('it does not start where it cannot write, says why, and changes nothing', async () => {
  const before = readFileSync(file);
  chmodSync(dir, 0o500);
  expect(await run('serve')).toEqual({ code: 1 });
  expect(errors.join('\n')).toMatch(/cannot be opened for writing[\s\S]*Nothing was changed[\s\S]*read-only/);
  chmodSync(dir, 0o700);
  errors = [];

  // The database can be opened, since the files of its log are there, but no file can be added.
  const other = new DatabaseSync(file);
  other.prepare('SELECT count(*) FROM thoughts').get();
  expect(existsSync(`${file}-wal`)).toBe(true);
  chmodSync(dir, 0o500);
  expect(await run('serve')).toEqual({ code: 1 });
  expect(errors.join('\n')).toMatch(/A backup is made beside it before it is changed, and that failed[\s\S]*Nothing was changed/);
  chmodSync(dir, 0o700);
  other.close();
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(backups()).toEqual([]);
});

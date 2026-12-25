import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import type { AtlasDb } from '@atlas/core/browser';
import { makeEmptyCopy } from '../scripts/empty-copy.ts';
import { lookAtCopy, openCopy } from './copy.ts';
import { FakeStorage } from './fake-opfs.ts';
import { sqlite } from './harness.ts';

const folder = mkdtempSync(join(tmpdir(), 'atlas-empty-'));
afterAll(() => rmSync(folder, { recursive: true }));

/** Everything in the file but what is this device's own (its id, and the times of the first rows). */
function shapeOf(db: AtlasDb): unknown {
  const tables = db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name`).all();
  const rows = tables.filter(({ type, name }) => type === 'table' && !String(name).startsWith('sqlite_')).map(({ name }) => [name, db.prepare(`SELECT count(*) AS n FROM "${String(name)}"`).get()]);
  return { version: db.prepare('PRAGMA user_version').get(), whole: db.prepare('PRAGMA integrity_check').get(), broken: db.prepare('PRAGMA foreign_key_check').all(), tables, rows };
}

test('a first start from the empty copy is the same as one that migrates, also when it was cut short', async () => {
  const file = join(folder, 'empty.bin');
  makeEmptyCopy(file);
  const empty = async (): Promise<Uint8Array> => new Uint8Array(readFileSync(file));
  const said: string[] = [];
  const complain = (line: string): void => void said.push(line);

  const migrated = new FakeStorage();
  migrated.install();
  const expected = shapeOf((await openCopy(await sqlite(), { waitMs: 0 })).db);

  const storage = new FakeStorage();
  storage.install();
  expect(shapeOf((await openCopy(await sqlite(), { waitMs: 0, empty, complain })).db)).toEqual(expected);
  expect(said).toEqual([]);

  // The power goes after so many flushes of a first start. The next one is a first start again, or finds a whole copy.
  for (const flushes of [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]) {
    const cut = new FakeStorage();
    cut.install();
    cut.cutAfter = flushes;
    // It was cut short, and does not pass for a copy that was made.
    await expect(openCopy(await sqlite(), { waitMs: 0, empty }), `cut after ${flushes} flushes`).rejects.toThrow();
    cut.end('power');
    expect(shapeOf((await openCopy(await sqlite(), { waitMs: 0, empty, complain })).db), `cut after ${flushes} flushes`).toEqual(expected);
  }
  expect(said).toEqual([]);
});

test('a start that changes nothing writes nothing, and makes no file', async () => {
  const file = join(folder, 'again.bin');
  makeEmptyCopy(file);
  const storage = new FakeStorage();
  storage.install();
  await openCopy(await sqlite(), { waitMs: 0, empty: async () => new Uint8Array(readFileSync(file)) });
  storage.end('killed');
  // Nothing can be flushed from here on.
  storage.cutAfter = 0;
  const before = [...storage.files].map(([path, { written }]) => [path, Buffer.from(written).toString('base64')]);
  const { fresh } = await openCopy(await sqlite(), { waitMs: 0, empty: () => Promise.reject(new Error('There is a copy.')), looked: lookAtCopy() });
  expect(fresh).toBe(false);
  expect(storage.cutAfter).toBe(0);
  expect([...storage.files].map(([path, { written }]) => [path, Buffer.from(written).toString('base64')])).toEqual(before);
});

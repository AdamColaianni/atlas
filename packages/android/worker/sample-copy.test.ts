import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { currentSchemaVersion, listPending, migrations } from '@atlas/core';
import { countSample, makeSampleCopy, writeSampleCopy } from '../scripts/sample-copy.ts';
import { openCopy } from './copy.ts';
import { FakeStorage } from './fake-opfs.ts';
import { sqlite } from './harness.ts';

const folder = mkdtempSync(join(tmpdir(), 'atlas-sample-'));
afterAll(() => rmSync(folder, { recursive: true }));

/** Mid-week, a Monday just after midnight, and the end of a month: the dates are counted from the build, whenever it is. */
test.each(['2026-12-24T22:10:00.000Z', '2027-03-01T05:02:00.000Z', '2027-07-31T16:00:00.000Z'])('the sample app starts with a full copy and nothing to send, built at %s', async (moment) => {
  const now = new Date(moment);
  const file = join(folder, 'sample.bin');
  writeSampleCopy(makeSampleCopy(now), file);
  new FakeStorage().install();
  const said: string[] = [];
  const { db } = await openCopy(await sqlite(), { waitMs: 0, empty: async () => new Uint8Array(readFileSync(file)), complain: (line) => said.push(line) });
  // It was taken as it is, and not given up for an empty one.
  expect(said).toEqual([]);
  expect(currentSchemaVersion(db)).toBe(Math.max(...migrations.map(({ version }) => version)));
  expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(listPending(db)).toEqual([]);

  const counts = countSample(db, now);
  const least: Record<string, number> = {
    areas: 8, 'areas: reference': 1, 'areas: archived': 1, 'areas: private': 1, 'areas: crowded': 1, topics: 50, 'topics: projects': 8, 'topics: archived': 1,
    items: 300, 'items: finished': 60, 'items: archived themselves': 3, 'items: merged away': 3, 'checklist lines': 30, 'routine log': 100,
    ...Object.fromEntries(['task', 'routine', 'fact', 'link', 'person', 'date', 'idea', 'keepsake', 'file', 'secret_pointer'].map((type) => [`items: ${type}`, 2])),
    'Do next': 6, 'Do next: over the limit': 1, 'Do next: pulled forward': 1, 'finished today': 4, 'windows open now': 5, 'often repeated': 3, 'came back': 20,
    slipped: 8, 'slipped three times or more': 4, 'slipped with a period': 2, overdue: 5, waiting: 6, 'windows ahead': 40,
    periods: 6, 'periods: archived': 1, 'periods: with a name twice': 1, lists: 10, 'lists: by hand': 4, 'lists: by rule': 4, 'lists: pinned': 3, 'lists: kept': 1, 'lists: archived': 1,
    Inbox: 15, 'Inbox: private': 1, 'thoughts: erased': 2, 'batches by an agent': 3, 'batches: undone': 1, 'offered as a routine': 1, Trash: 5,
  };
  for (const [what, n] of Object.entries(least)) expect.soft(counts[what], what).toBeGreaterThanOrEqual(n);
});

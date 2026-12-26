import { captureThought, closeDatabase, createArea, editThought, listVisibleBatches, openDatabase, startBatch, type AtlasDb } from '@atlas/core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runRead, type ReadContext, type ReadResult } from './reads.js';

/** The history reads past the most that one call of core's gives. */

const NOW = new Date('2027-03-10T15:00:00.000Z');
let db: AtlasDb;
let ctx: ReadContext;
beforeEach(() => {
  db = openDatabase(':memory:', { now: NOW, timeZone: 'UTC' });
  ctx = { db, viewer: 'user', now: NOW };
});
afterEach(() => closeDatabase(db));

test('`all` gives every event of a thought and of a batch, past the 5000 one page holds', () => {
  const { thought } = captureThought(db, { actor: 'user', now: NOW }, { text: 'wording 0', matchLimit: 0 });
  const batch = startBatch(db, 'user', 'Reworded a thought', NOW);
  for (let i = 1; i <= 5001; i++) editThought(db, { actor: 'user', now: NOW, batchId: batch.id }, { thoughtId: thought.id, text: `wording ${i}` });
  const ofThought = runRead(ctx, 'listVisibleEvents', { entity: 'thoughts', entityId: thought.id, all: true }) as ReadResult<'listVisibleEvents'>;
  expect(ofThought).toHaveLength(5002);
  expect(ofThought.at(-1)?.after).toMatchObject({ text: 'wording 5001' });
  expect(new Set(ofThought.map((event) => event.seq)).size).toBe(5002);
  // The start of the batch is an event of it too.
  const ofBatch = runRead(ctx, 'listVisibleEvents', { batchId: batch.id, all: true }) as ReadResult<'listVisibleEvents'>;
  expect(ofBatch).toHaveLength(5002);
  expect(ofBatch.at(-1)?.after).toMatchObject({ text: 'wording 5001' });
}, 60_000);

test('batches past the 1000 core lists at once are given, in the same order, and an agent gets only what it may read', () => {
  // Several in one millisecond: the order they were started in decides.
  const ids = Array.from({ length: 1005 }, (_, i) => startBatch(db, 'user', `Batch ${i}`, new Date(NOW.getTime() + Math.floor(i / 3))).id).reverse();
  createArea(db, { actor: 'user', now: NOW, batchId: ids.at(-1)! }, { title: 'Hidden', areaKind: 'area', privacy: 'none' });
  const list = (limit: number, viewer: 'user' | 'agent' = 'user') => runRead({ ...ctx, viewer }, 'listVisibleBatches', { limit }) as ReadResult<'listVisibleBatches'>;
  expect(list(2000).map((batch) => batch.id)).toEqual(ids);
  expect(list(1002).map((batch) => batch.id)).toEqual(ids.slice(0, 1002));
  expect(list(2000).slice(0, 1000)).toEqual(listVisibleBatches(db, { limit: 1000 }));
  expect(list(2000, 'agent').map((batch) => batch.id)).toEqual(ids.slice(0, -1));
}, 60_000);

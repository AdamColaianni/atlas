import { listDropped, listLists, listPeriods, ulid, type AtlasDb } from '@atlas/core';
import { afterEach, expect, test } from 'vitest';
import { differences, hubWorld, type HubDevice, type HubWorld } from './test/hub-world.js';

/** An archived period restored on one device, on both, and undone, against the real hub. */

let w: HubWorld;
afterEach(() => w.close());

async function pair(): Promise<{ laptop: HubDevice; phone: HubDevice; periodId: string }> {
  w = hubWorld();
  const laptop = w.device('laptop', 'desktop');
  const phone = w.device('phone', 'phone');
  for (const d of [laptop, phone]) d.engine.start();
  await w.converge([laptop, phone]);
  const periodId = laptop.engine.run('createPeriod', { title: 'Spring', startDate: '2026-03-01', endDate: '2026-05-31' }).id;
  laptop.engine.run('archivePeriod', { periodId });
  await w.converge([laptop, phone]);
  return { laptop, phone, periodId };
}

function archived(db: AtlasDb, periodId: string): { period: boolean; list: boolean } {
  return {
    period: listPeriods(db, { includeArchived: true }).find((period) => period.id === periodId)?.archivedAt !== null,
    list: listLists(db, { includeArchived: true }).find((list) => list.periodId === periodId)?.archivedAt !== null,
  };
}

test('restored on the phone, the period and its list come back everywhere, and the undo puts both away', async () => {
  const { laptop, phone, periodId } = await pair();
  for (const d of [laptop, phone]) expect(archived(d.db, periodId)).toEqual({ period: true, list: true });
  const opId = ulid();
  phone.engine.run('restorePeriod', { periodId }, { opId });
  await w.converge([laptop, phone]);
  expect(differences(w.server, laptop, phone)).toEqual([]);
  for (const db of [w.server, laptop.db]) expect(archived(db, periodId)).toEqual({ period: false, list: false });

  laptop.engine.run('undoOperation', { opId });
  await w.converge([laptop, phone]);
  expect(differences(w.server, laptop, phone)).toEqual([]);
  expect(archived(phone.db, periodId)).toEqual({ period: true, list: true });
});

test('restored on both devices at once, the second is dropped as already done and no device says a change was lost', async () => {
  const { laptop, phone, periodId } = await pair();
  laptop.engine.run('restorePeriod', { periodId });
  phone.engine.run('restorePeriod', { periodId });
  await w.converge([laptop, phone]);
  expect(differences(w.server, laptop, phone)).toEqual([]);
  expect(archived(w.server, periodId)).toEqual({ period: false, list: false });
  const outcomes = w.server.prepare(`SELECT outcome, code FROM sync_ops ORDER BY rowid DESC LIMIT 2`).all();
  expect(outcomes).toContainEqual({ outcome: 'dropped', code: 'not_archived' });
  for (const d of [laptop, phone]) expect(listDropped(d.db, { from: '2026-01-01', to: '2026-12-31' })).toEqual([]);
});

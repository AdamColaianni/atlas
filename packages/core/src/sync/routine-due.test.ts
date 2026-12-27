import { afterEach, describe, expect, test, vi } from 'vitest';
import { getNode } from '../queries.js';
import { ulid } from '../ids.js';
import { runLocalOperation } from './replica.js';
import { createWorld, local, onServer, settle, storedLog, syncedState, type SyncWorld, type TestDevice } from './testing.js';

/**
 * A routine logged on two devices while they are apart, and by an app from
 * before logging moved the date it is next due. Made-up data only.
 */

const app = vi.hoisted(() => ({ old: false }));
// An app on the earlier rule runs the same operation and never moves the date, as if no rhythm had a step.
vi.mock('../rhythm.js', async (original) => {
  const now = await original<typeof import('../rhythm.js')>();
  return { ...now, rhythmStepOf: (node: Parameters<typeof now.rhythmStepOf>[0]) => (app.old ? null : now.rhythmStepOf(node)) };
});

let world: SyncWorld;
afterEach(() => {
  app.old = false;
  world.close();
});

/** A weekly routine due on July 15, on the server and on both devices. */
function apart(): { a: TestDevice; b: TestDevice; id: string } {
  world = createWorld();
  onServer(world, 'createArea', { title: 'House', areaKind: 'area', starterTopics: true });
  const topicId = String(world.server.prepare(`SELECT id FROM nodes WHERE kind = 'topic' LIMIT 1`).get()?.['id']);
  onServer(world, 'createItem', { topicId, title: 'Watering', itemType: 'routine', fields: { rhythm: 'weekly' } });
  const id = String(world.server.prepare(`SELECT id FROM nodes WHERE item_type = 'routine'`).get()?.['id']);
  onServer(world, 'setDeadline', { nodeId: id, deadline: '2025-07-15' });
  const [a, b] = [world.device('laptop'), world.device('phone')];
  settle(world, a);
  settle(world, b);
  return { a, b, id };
}

const log = (device: TestDevice, itemId: string, day: string): string | null => local(world, device, 'logRoutine', { itemId, doneAt: `${day}T12:00:00.000Z` });
const read = (db: TestDevice['db'], id: string) => {
  const { node, routineLog } = getNode(db, id);
  return { due: node.deadline, done: routineLog.map((entry) => entry.doneAt.slice(0, 10)) };
};

function expectAllAlike(devices: readonly TestDevice[]): void {
  for (const device of devices) {
    expect(syncedState(device.db)).toEqual(syncedState(world.server));
    expect(storedLog(device.db)).toEqual(storedLog(world.server));
    expect(device.resnapshots).toEqual([]);
  }
  expect(world.server.prepare(`SELECT count(*) AS n FROM sync_ops WHERE outcome <> 'applied'`).get()?.['n']).toBe(0);
}

describe('a routine logged on two devices offline', () => {
  test.each([['the newer day first', 0], ['the older day first', 1]])('ends on one date, counted from the newest day: %s', (_name, first) => {
    const { a, b, id } = apart();
    expect(log(a, id, '2025-07-19')).toBeNull();
    expect(log(b, id, '2025-07-17')).toBeNull();
    expect([read(a.db, id).due, read(b.db, id).due]).toEqual(['2025-07-26', '2025-07-24']);
    for (const device of first === 0 ? [a, b] : [b, a]) settle(world, device);
    settle(world, a);
    settle(world, b);
    expect(read(world.server, id)).toEqual({ due: '2025-07-26', done: ['2025-07-19', '2025-07-17'] });
    expectAllAlike([a, b]);
  });

  test('a log made on its own day and sent late does not bring the date back before the one of a later day', () => {
    const { a, b, id } = apart();
    // The laptop logs July 18 on July 18, offline. The phone logs July 19, and the server has that first.
    runLocalOperation(a.db, { opId: ulid(), name: 'logRoutine', input: { itemId: id }, at: new Date('2025-07-18T15:00:00.000Z'), actor: 'user', deviceId: a.id });
    expect(read(a.db, id).due).toBe('2025-07-25');
    expect(log(b, id, '2025-07-19')).toBeNull();
    for (const device of [b, a, b]) settle(world, device);
    expect(read(world.server, id)).toEqual({ due: '2025-07-26', done: ['2025-07-19', '2025-07-18'] });
    expectAllAlike([a, b]);
  });

  test('a day to come, logged by an earlier version, is taken and moves nothing', () => {
    const { a, b, id } = apart();
    expect(log(a, id, '2052-07-19')).toBeNull();
    for (const device of [a, b]) settle(world, device);
    expect(read(world.server, id)).toEqual({ due: '2025-07-15', done: ['2052-07-19'] });
    expect(log(b, id, '2025-07-19')).toBeNull();
    for (const device of [b, a]) settle(world, device);
    expect(read(world.server, id).due).toBe('2025-07-26');
    expectAllAlike([a, b]);
  });

  test('a device on the earlier rule takes the date the server worked out, and loses nothing', () => {
    const { a, b, id } = apart();
    app.old = true;
    expect(log(a, id, '2025-07-19')).toBeNull();
    expect(read(a.db, id)).toEqual({ due: '2025-07-15', done: ['2025-07-19'] });
    app.old = false;
    expect(log(b, id, '2025-07-17')).toBeNull();
    settle(world, b);
    settle(world, a);
    settle(world, b);
    expect(read(world.server, id)).toEqual({ due: '2025-07-26', done: ['2025-07-19', '2025-07-17'] });
    expectAllAlike([a, b]);
  });

  test('a server that does not know the rhythm keeps the text and every log, and the date waits for a newer server', () => {
    const { a, b, id } = apart();
    expect(local(world, a, 'editNode', { nodeId: id, fields: { rhythm: 'every-six-months' } })).toBeNull();
    expect(log(a, id, '2025-07-19')).toBeNull();
    expect(read(a.db, id).due).toBe('2026-01-19');
    app.old = true;
    for (const device of [a, b]) settle(world, device);
    expect(read(world.server, id)).toEqual({ due: '2025-07-15', done: ['2025-07-19'] });
    expect(getNode(world.server, id).node.fields).toEqual({ rhythm: 'every-six-months' });
    expectAllAlike([a, b]);
    app.old = false;
    expect(log(b, id, '2025-07-18')).toBeNull();
    for (const device of [b, a]) settle(world, device);
    expect(read(world.server, id).due).toBe('2026-01-19');
    expectAllAlike([a, b]);
  });
});

import { afterEach, describe, expect, test } from 'vitest';
import { closeDatabase, openDatabase } from '../db.js';
import { createDevice } from '../devices.js';
import { listEvents, selectRow, selectRows, type AtlasDb } from '../events.js';
import { FIXTURE_NOW } from '../fixtures.js';
import { ulid } from '../ids.js';
import { listInbox } from '../queries.js';
import { PLACEHOLDER_DEVICE_NAME, pairDeviceCopy, prepareDeviceCopy, runLocalOperation } from './replica.js';
import { exportSnapshot, importSnapshot } from './snapshot.js';
import { SnapshotBehindError } from './errors.js';
import { getDeviceId, getLastSeq, listPending, markPendingSent, sentAs, snapshotWanted } from './state.js';
import { createWorld, local, onServer, settle, storedLog, syncedState, type SyncWorld, type TestDevice } from './testing.js';

/**
 * Giving a copy to the device a token names: a new copy, the same device
 * again, a copy made before there was a token, and a device whose token was
 * replaced. Made-up data only.
 */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function newWorld(): SyncWorld {
  const w = createWorld();
  cleanups.unshift(() => w.close());
  return w;
}

function emptyCopy(): AtlasDb {
  const db = openDatabase(':memory:', { now: FIXTURE_NOW, timeZone: 'UTC' });
  cleanups.unshift(() => closeDatabase(db));
  return db;
}

const snapshotOf = (db: AtlasDb): unknown[] => JSON.parse(JSON.stringify(exportSnapshot(db))) as unknown[];
/** A well-formed token no server issued, as an app makes for a copy it starts before it has a real one. */
const madeUpToken = (): string => `atlas_${ulid()}_${'m'.repeat(24)}`;
const names = (db: AtlasDb, id: string): number =>
  Number(selectRow(db, `SELECT (SELECT count(*) FROM events WHERE device_id = :id) + (SELECT count(*) FROM batches WHERE device_id = :id) + (SELECT count(*) FROM devices WHERE id = :id) AS n`, { id })?.['n']);

describe('pairDeviceCopy', () => {
  test('prepares an empty database, and leaves a copy of the same device alone', () => {
    const w = newWorld();
    const { device, token } = createDevice(w.server, { actor: 'system', now: w.tick() }, { name: 'laptop', kind: 'desktop' });
    const db = emptyCopy();
    expect(pairDeviceCopy(db, token, { kind: 'desktop' })).toEqual({ deviceId: device.id, was: 'new' });
    expect(selectRow(db, 'SELECT name, kind FROM devices WHERE id = :id', { id: device.id })).toEqual({ name: PLACEHOLDER_DEVICE_NAME, kind: 'desktop' });
    runLocalOperation(db, { opId: ulid(), name: 'captureThought', input: { text: 'a made-up thought', matchLimit: 0 }, at: w.tick(), actor: 'user', deviceId: device.id });
    const before = JSON.stringify(selectRows(db, 'SELECT * FROM sync_state ORDER BY key'));
    expect(pairDeviceCopy(db, token)).toEqual({ deviceId: device.id, was: 'same' });
    expect(JSON.stringify(selectRows(db, 'SELECT * FROM sync_state ORDER BY key'))).toBe(before);
    expect(listPending(db)).toHaveLength(1);
  });

  test('refuses a malformed token without repeating it, and changes nothing', () => {
    const db = emptyCopy();
    const { deviceId } = prepareDeviceCopy(db, madeUpToken());
    expect(() => pairDeviceCopy(db, 'atlas_not-a-token')).toThrow('That is not a device token.');
    try {
      pairDeviceCopy(db, `atlas_${ulid()}_secret-part-that-is-wrong!!!`);
      expect.unreachable();
    } catch (error) {
      expect(String(error)).not.toContain('secret-part');
    }
    expect(getDeviceId(db)).toBe(deviceId);
  });

  test('a copy made before there was a token takes the real device, keeps its changes, and sends them as that device', () => {
    const w = newWorld();
    onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
    const db = emptyCopy();
    const madeUp = prepareDeviceCopy(db, madeUpToken(), { kind: 'desktop' }).deviceId;
    for (const text of ['oil the made-up hinge', 'buy made-up seeds']) {
      runLocalOperation(db, { opId: ulid(), name: 'captureThought', input: { text, matchLimit: 0 }, at: w.tick(), actor: 'user', deviceId: madeUp });
    }
    expect(names(db, madeUp)).toBeGreaterThan(2); // its events, and its placeholder row

    const { device, token } = createDevice(w.server, { actor: 'system', now: w.tick() }, { name: 'laptop', kind: 'desktop' });
    expect(pairDeviceCopy(db, token, { kind: 'desktop' })).toEqual({ deviceId: device.id, was: 'moved' });
    // Nothing on the copy names the made-up device any more, and nothing was lost.
    expect(names(db, madeUp)).toBe(0);
    expect(getDeviceId(db)).toBe(device.id);
    expect(getLastSeq(db)).toBe(0);
    expect(listPending(db)).toHaveLength(2);
    expect(listInbox(db, { viewer: 'user' }).map((thought) => thought.text).sort()).toEqual(['buy made-up seeds', 'oil the made-up hinge']);
    expect(listEvents(db, { limit: 5000 }).every((event) => event.device?.id === device.id)).toBe(true);
    // It still takes changes, as the real device.
    runLocalOperation(db, { opId: ulid(), name: 'captureThought', input: { text: 'made after pairing', matchLimit: 0 }, at: w.tick(), actor: 'user', deviceId: device.id });

    // The first snapshot brings the server's rows and runs the queue again on top.
    importSnapshot(db, snapshotOf(w.server));
    expect(listPending(db)).toHaveLength(3);
    const copy: TestDevice = { db, id: device.id, sent: new Set<string>(), resnapshots: [] };
    settle(w, copy);
    expect(listPending(db)).toHaveLength(0);
    expect(syncedState(db)).toEqual(syncedState(w.server));
    expect(storedLog(db)).toEqual(storedLog(w.server));
    // On the server every one of them is the real device's, and no device was made up there.
    const thoughts = listEvents(w.server, { entity: 'thoughts', limit: 5000 });
    expect(thoughts).toHaveLength(3);
    expect(thoughts.every((event) => event.device?.id === device.id)).toBe(true);
    expect(selectRow(w.server, 'SELECT count(*) AS n FROM devices WHERE id = :id', { id: madeUp })?.['n']).toBe(0);
  });

  test('a synced copy whose token is replaced keeps its unsent changes and sends them as the new device', () => {
    const w = newWorld();
    const old = w.device('laptop');
    onServer(w, 'captureThought', { text: 'made on the server', matchLimit: 0 });
    settle(w, old);
    local(w, old, 'captureThought', { text: 'sent before the new token', matchLimit: 0 });
    settle(w, old);
    local(w, old, 'captureThought', { text: 'not sent yet', matchLimit: 0 });
    expect(listPending(old.db)).toHaveLength(1);

    const { device, token } = createDevice(w.server, { actor: 'system', now: w.tick() }, { name: 'laptop-again', kind: 'desktop' });
    const stood = getLastSeq(old.db);
    expect(pairDeviceCopy(old.db, token)).toEqual({ deviceId: device.id, was: 'moved' });
    // It keeps its place in the log, and asks for a snapshot; the import of one ends the asking.
    expect(getLastSeq(old.db)).toBe(stood);
    expect(stood).toBeGreaterThan(0);
    expect(snapshotWanted(old.db)).toBe(true);
    expect(listPending(old.db)).toHaveLength(1);
    // What the server confirmed stays under the device that sent it; only the unsent change moved.
    const here = listEvents(old.db, { entity: 'thoughts', limit: 5000 });
    expect(here.find((event) => event.after?.['text'] === 'sent before the new token')?.device?.id).toBe(old.id);
    expect(here.find((event) => event.after?.['text'] === 'not sent yet')?.device?.id).toBe(device.id);
    // The old device's own row is the server's, not a placeholder, and stays.
    expect(selectRow(old.db, 'SELECT count(*) AS n FROM devices WHERE id = :id', { id: old.id })?.['n']).toBe(1);

    importSnapshot(old.db, snapshotOf(w.server));
    expect(snapshotWanted(old.db)).toBe(false);
    const copy: TestDevice = { db: old.db, id: device.id, sent: new Set<string>(), resnapshots: [] };
    settle(w, copy);
    expect(listPending(old.db)).toHaveLength(0);
    expect(syncedState(old.db)).toEqual(syncedState(w.server));
    const there = listEvents(w.server, { entity: 'thoughts', limit: 5000 });
    expect(there.find((event) => event.after?.['text'] === 'sent before the new token')?.device?.id).toBe(old.id);
    expect(there.find((event) => event.after?.['text'] === 'not sent yet')?.device?.id).toBe(device.id);
    expect(listInbox(old.db, { viewer: 'user' })).toHaveLength(3);
  });

  test('what had gone out before the new token is remembered as sent by the device the copy was, and nothing else is', () => {
    const w = newWorld();
    const old = w.device('laptop');
    settle(w, old);
    local(w, old, 'captureThought', { text: 'sent, and the answer never heard', matchLimit: 0 });
    local(w, old, 'captureThought', { text: 'never sent', matchLimit: 0 });
    const [sent, unsent] = listPending(old.db);
    if (sent === undefined || unsent === undefined) throw new Error('two operations were queued');
    markPendingSent(old.db, sent.opId);
    expect(sentAs(old.db, sent.opId)).toEqual([]);

    const second = createDevice(w.server, { actor: 'system', now: w.tick() }, { name: 'laptop-again', kind: 'desktop' });
    pairDeviceCopy(old.db, second.token);
    expect(sentAs(old.db, sent.opId)).toEqual([old.id]);
    expect(sentAs(old.db, unsent.opId)).toEqual([]);
    // The same device again changes nothing.
    pairDeviceCopy(old.db, second.token);
    expect(sentAs(old.db, sent.opId)).toEqual([old.id]);

    // Given to a third device, with the second operation sent in between: each names every device it went out as.
    markPendingSent(old.db, unsent.opId);
    const third = createDevice(w.server, { actor: 'system', now: w.tick() }, { name: 'laptop-thrice', kind: 'desktop' });
    pairDeviceCopy(old.db, third.token);
    expect(sentAs(old.db, sent.opId)).toEqual([old.id, second.device.id]);
    expect(sentAs(old.db, unsent.opId)).toEqual([second.device.id]);
    // An operation made as the device the copy is now never carries a name.
    local(w, { ...old, id: third.device.id }, 'captureThought', { text: 'made after', matchLimit: 0 });
    const made = listPending(old.db).at(-1);
    expect(sentAs(old.db, String(made?.opId))).toEqual([]);
  });

  describe('a snapshot that does not hold what the copy took from the server is never imported', () => {
    const everything = (db: AtlasDb) => ({ state: syncedState(db), seq: getLastSeq(db), device: getDeviceId(db), queue: listPending(db).map((op) => op.opId), wanted: snapshotWanted(db) });
    /** A synced copy with two confirmed thoughts and one still waiting, and the server's snapshot from before the second. */
    function ahead() {
      const w = newWorld();
      const laptop = w.device('laptop');
      local(w, laptop, 'captureThought', { text: 'on disk at the server', matchLimit: 0 });
      settle(w, laptop);
      const earlier = snapshotOf(w.server);
      local(w, laptop, 'captureThought', { text: 'acknowledged, then lost by the server', matchLimit: 0 });
      settle(w, laptop);
      local(w, laptop, 'captureThought', { text: 'still waiting', matchLimit: 0 });
      return { w, laptop, earlier };
    }
    type Line = { type: string; table?: string; row?: Record<string, unknown> | undefined; rows?: number; seq?: number };

    test('one taken before the copy’s place', () => {
      const { laptop, earlier } = ahead();
      const before = everything(laptop.db);
      expect(() => importSnapshot(laptop.db, earlier)).toThrow(SnapshotBehindError);
      expect(everything(laptop.db)).toEqual(before);
      expect(listInbox(laptop.db, { viewer: 'user' }).map((thought) => thought.text).sort()).toEqual(['acknowledged, then lost by the server', 'on disk at the server', 'still waiting']);
    });

    test('one from a log that grew again: the same number, another event', () => {
      const { w, laptop } = ahead();
      const before = everything(laptop.db);
      // The server's log as it is, but its newest event is not the one the copy holds under that number.
      const lines = snapshotOf(w.server) as Line[];
      const newest = Math.max(...lines.filter((line) => line.table === 'events').map((line) => Number(line.row?.['seq'])));
      for (const line of lines) if (line.table === 'events' && line.row?.['seq'] === newest) line.row['id'] = ulid();
      expect(() => importSnapshot(laptop.db, lines)).toThrow(/is not the one this copy holds/);
      expect(everything(laptop.db)).toEqual(before);
    });

    test('one that holds none of the copy’s newest events', () => {
      const { w, laptop } = ahead();
      const stood = getLastSeq(laptop.db);
      onServer(w, 'captureThought', { text: 'made after, at the server', matchLimit: 0 });
      const before = everything(laptop.db);
      const whole = snapshotOf(w.server) as Line[];
      const lines = whole.filter((line) => !(line.table === 'events' && Number(line.row?.['seq']) <= stood));
      const end = lines.at(-1);
      if (end?.type === 'end') end.rows = lines.length - 2;
      expect(() => importSnapshot(laptop.db, lines)).toThrow(/holds none of this copy/);
      expect(everything(laptop.db)).toEqual(before);
    });

    test('whoever the copy has been given to since: a new token changes none of it', () => {
      const { w, laptop, earlier } = ahead();
      const again = createDevice(w.server, { actor: 'system', now: w.tick() }, { name: 'laptop-again', kind: 'desktop' });
      // The earlier snapshot does not know the new device at all; one that does, from before the copy's place, is refused for that.
      const stood = getLastSeq(laptop.db);
      pairDeviceCopy(laptop.db, again.token);
      expect(getLastSeq(laptop.db)).toBe(stood);
      const before = everything(laptop.db);
      expect(() => importSnapshot(laptop.db, earlier)).toThrow();
      const known = JSON.parse(JSON.stringify(earlier)) as Line[];
      const devices = (snapshotOf(w.server) as Line[]).filter((line) => line.table === 'devices' && line.row?.['id'] === again.device.id);
      known.splice(known.length - 1, 0, ...devices);
      const end = known.at(-1);
      if (end?.type === 'end') end.rows = known.length - 2;
      expect(() => importSnapshot(laptop.db, JSON.parse(JSON.stringify(known)) as unknown[])).toThrow(SnapshotBehindError);
      expect(everything(laptop.db)).toEqual(before);
    });

    test('a snapshot that does hold it is imported, with the queue kept', () => {
      const { w, laptop } = ahead();
      importSnapshot(laptop.db, snapshotOf(w.server));
      expect(listPending(laptop.db)).toHaveLength(1);
      expect(listInbox(laptop.db, { viewer: 'user' }).map((thought) => thought.text).sort()).toEqual(['acknowledged, then lost by the server', 'on disk at the server', 'still waiting']);
    });
  });
});

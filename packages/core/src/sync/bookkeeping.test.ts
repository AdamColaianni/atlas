import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test } from 'vitest';
import { closeDatabase, openDatabase } from '../db.js';
import { classifyDeviceToken, createDevice, revokeDevice } from '../devices.js';
import { RuleError } from '../errors.js';
import { PENDING_SEQ_BASE, insertRow, isPurgeOwed, listEvents, mutate, selectRow, withEventsUnlocked, type AtlasDb } from '../events.js';
import { FIXTURE_NOW } from '../fixtures.js';
import { ulid } from '../ids.js';
import { inputIdPaths, operationAccess, operations, runOperation } from '../operations.js';
import { scrubThought } from '../scrub.js';
import { ReplicaDivergedError } from './errors.js';
import { type WireEvent } from './protocol.js';
import { PLACEHOLDER_DEVICE_NAME, REPLICA_TOKEN_HASH, applyServerEvents, prepareDeviceCopy, rebase, runLocalOperation } from './replica.js';
import { exportSnapshot, importSnapshot } from './snapshot.js';
import {
  commitMessagesAfter,
  eventSeqBefore,
  findLogGaps,
  findSyncOp,
  getDeviceId,
  getLastSeq,
  getServerId,
  listPending,
  setServerId,
  recordSyncOp,
  wireEventsAfter,
} from './state.js';
import { addServerDevice, createWorld, deliver, local, onServer, settle, storedLog, syncedState, tablesHolding, type SyncWorld, type TestDevice } from './testing.js';

/** Sync's numbering, bookkeeping, and the guards around a device's copy. Made-up data only. */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function newWorld(path?: string): SyncWorld {
  const w = createWorld(path);
  cleanups.unshift(() => w.close());
  return w;
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-sync-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lastId(db: AtlasDb, entity: string): string {
  return listEvents(db, { entity, limit: 5000 }).at(-1)?.entityId ?? '';
}

function snapshotOf(db: AtlasDb): unknown[] {
  return JSON.parse(JSON.stringify(exportSnapshot(db))) as unknown[];
}

describe('commit numbering', () => {
  test('a commit is applied only when it follows on from what the copy has', () => {
    const w = newWorld();
    const phone = w.device('phone');
    onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
    onServer(w, 'createArea', { title: 'Shed', areaKind: 'area' });
    const last = getLastSeq(phone.db);
    const events = wireEventsAfter(w.server, last);
    const [first, second] = events as [WireEvent, WireEvent];
    // A gap: the commit follows an event this copy never applied.
    expect(() => applyServerEvents(phone.db, { after: first.seq, events: [second] })).toThrow(ReplicaDivergedError);
    // Out of order.
    expect(() => applyServerEvents(phone.db, { after: last, events: [second, first] })).toThrow(/no number skipped/);
    expect(getLastSeq(phone.db)).toBe(last);
    applyServerEvents(phone.db, { after: last, events: [first] });
    // An overlap is fine: the events it holds are skipped, the rest follow on.
    applyServerEvents(phone.db, { after: last, events: [first, second] });
    expect(getLastSeq(phone.db)).toBe(second.seq);
    // An overlap that ends before what the copy has, then jumps past it, leaves events out.
    const third = { ...second, seq: second.seq + 5, id: ulid() };
    expect(() => applyServerEvents(phone.db, { after: last, events: [first, third] })).toThrow(/no number skipped/);
    // A commit whose first event is not the one after `after` has lost one on the way.
    const fourth = { ...second, seq: second.seq + 2, id: ulid() };
    expect(() => applyServerEvents(phone.db, { after: second.seq, events: [fourth] })).toThrow(/no number skipped/);
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
    // Events must come with their commit's `after`.
    expect(() => rebase(phone.db, { events: [second] })).toThrow(/after/);
  });

  test("the server's log has no holes after an operation rolls back, and commits say what they follow", () => {
    const w = newWorld();
    onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
    const before = Number(selectRow(w.server, 'SELECT max(seq) AS seq FROM events')?.['seq']);
    expect(() =>
      mutate(w.server, { actor: 'user' }, 'test.fail', (tx) => {
        insertRow(tx, 'aliases', { term: 'zz', expansion: 'yy' });
        throw new RuleError('invalid_input', 'made to fail');
      }),
    ).toThrow(RuleError);
    onServer(w, 'createArea', { title: 'Shed', areaKind: 'area' });
    expect(Number(selectRow(w.server, 'SELECT min(seq) AS seq FROM events WHERE seq > :s', { s: before })?.['seq'])).toBe(before + 1);
    expect(findLogGaps(w.server)).toEqual([]);

    const [commit] = commitMessagesAfter(w.server, before - 1);
    expect(commit).toMatchObject({ type: 'commit', after: before - 1 });
    expect(commit?.events[0]?.seq).toBe(before);

    // With a hole made by hand, the helpers name it, and no commit is built across it.
    withEventsUnlockedTx(w.server, () => w.server.prepare('DELETE FROM events WHERE seq = ?').run(before));
    expect(findLogGaps(w.server)).toEqual([{ after: before - 1, next: before + 1 }]);
    expect(eventSeqBefore(w.server, before + 1)).toBe(before - 1);
    expect(() => commitMessagesAfter(w.server, before - 1)).toThrow(/consecutive/);
  });
});

function withEventsUnlockedTx(db: AtlasDb, fn: () => void): void {
  db.exec('BEGIN');
  withEventsUnlocked(db, fn);
  db.exec('COMMIT');
}

describe('a device copy', () => {
  test('refuses a plain operation, a batch, and undo outside the sync code, and opens again without seeding', () => {
    const dir = scratch();
    const w = newWorld();
    const path = join(dir, 'phone.db');
    const phone = w.device('phone', path);
    const plain = /device copy/;
    expect(() => mutate(phone.db, { actor: 'user' }, 'x', () => null)).toThrow(plain);
    expect(() => runOperation(phone.db, { actor: 'user' }, 'createArea', { title: 'Garden', areaKind: 'area' })).toThrow(plain);
    expect(() => runOperation(phone.db, { actor: 'user' }, 'startBatch', { summary: 'Tidy' })).toThrow(plain);
    expect(() => runOperation(phone.db, { actor: 'user' }, 'undoOperation', { opId: ulid() })).toThrow(plain);
    // Through the sync code it runs and is queued.
    expect(local(w, phone, 'createArea', { title: 'Garden', areaKind: 'area' })).toBeNull();
    const events = listEvents(phone.db, { limit: 5000 }).length;
    closeDatabase(phone.db);
    const again = openDatabase(path, { now: FIXTURE_NOW });
    cleanups.unshift(() => closeDatabase(again));
    expect(listEvents(again, { limit: 5000 })).toHaveLength(events);
    expect(listEvents(again, { limit: 5000 }).filter((event) => event.seq > PENDING_SEQ_BASE)).toHaveLength(1);
  });

  test('keeps no token hash from a devices event, even if one were sent', () => {
    const w = newWorld();
    const phone = w.device('phone');
    addServerDevice(w.server, 'tablet', w.tick());
    const after = getLastSeq(phone.db);
    const events = wireEventsAfter(w.server, after).map((event): WireEvent =>
      event.entity === 'devices' && event.kind === 'insert'
        ? { ...event, row: { ...event.row, token_hash: 'a'.repeat(64) }, after: { ...(event.after ?? {}), token_hash: 'a'.repeat(64) } }
        : event,
    );
    applyServerEvents(phone.db, { after, events });
    expect(tablesHolding(phone.db, 'a'.repeat(64))).toEqual([]);
    expect(selectRow(phone.db, `SELECT count(*) AS n FROM devices WHERE token_hash <> :h`, { h: REPLICA_TOKEN_HASH })?.['n']).toBe(0);
  });

  test('reports whether a commit rewrote history', () => {
    const w = newWorld();
    const phone = w.device('phone');
    onServer(w, 'captureThought', { text: 'plain', matchLimit: 0 });
    expect(deliver(w, phone).every((result) => !result.erased)).toBe(true);
    scrubThought(w.server, { actor: 'user' }, { thoughtId: lastId(w.server, 'thoughts') });
    expect(deliver(w, phone).some((result) => result.erased)).toBe(true);
  });

  test('a brand-new copy prepared from its token runs and queues operations offline, then takes its first snapshot', () => {
    const w = newWorld();
    const { device, token } = createDevice(w.server, { actor: 'system', now: w.tick() }, { name: 'newphone', kind: 'phone' });
    onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
    const db = openDatabase(':memory:', { now: FIXTURE_NOW, timeZone: 'UTC' });
    cleanups.unshift(() => closeDatabase(db));
    expect(() => prepareDeviceCopy(db, 'atlas_not-a-token')).toThrow('That is not a device token.');
    try {
      prepareDeviceCopy(db, `${token.slice(0, -3)}!!!`);
    } catch (error) {
      expect(String(error)).not.toContain(token.slice(-20, -3));
    }
    expect(prepareDeviceCopy(db, token)).toEqual({ deviceId: device.id });
    expect(getDeviceId(db)).toBe(device.id);
    expect(selectRow(db, 'SELECT name, token_hash FROM devices WHERE id = :id', { id: device.id })).toEqual({
      name: PLACEHOLDER_DEVICE_NAME,
      token_hash: REPLICA_TOKEN_HASH,
    });
    const secret = token.slice(token.lastIndexOf('_') + 1);
    expect(tablesHolding(db, secret)).toEqual([]);
    // Offline: an operation runs and is queued.
    runLocalOperation(db, { opId: ulid(), name: 'captureThought', input: { text: 'first thing', matchLimit: 0 }, at: w.tick(), actor: 'user', deviceId: device.id });
    expect(listPending(db)).toHaveLength(1);
    // The first snapshot replaces the placeholder and keeps the queue.
    const result = importSnapshot(db, snapshotOf(w.server));
    expect(result.failing).toEqual([]);
    expect(selectRow(db, 'SELECT name FROM devices WHERE id = :id', { id: device.id })?.['name']).toBe('newphone');
    const phone: TestDevice = { db, id: device.id, sent: new Set(), resnapshots: [] };
    settle(w, phone);
    expect(syncedState(db)).toEqual(syncedState(w.server));
    expect(storedLog(db)).toEqual(storedLog(w.server));
    // A server database, or another device's copy, is refused.
    expect(() => prepareDeviceCopy(w.server, token)).toThrow(/already holds a log/);
  });
});

describe('snapshots', () => {
  test('a snapshot is refused when its numbers, tables, columns, or version are not what it says', () => {
    const w = newWorld();
    const phone = w.device('phone');
    onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
    const good = snapshotOf(w.server) as { type: string; seq?: number; table?: string; row?: Record<string, unknown>; schemaVersion?: number }[];
    const edit = (change: (lines: typeof good) => void): unknown[] => {
      const lines = JSON.parse(JSON.stringify(good)) as typeof good;
      change(lines);
      return lines;
    };
    const before = syncedState(phone.db);
    expect(() => importSnapshot(phone.db, edit((l) => (l[0]!.seq = (l[0]!.seq ?? 0) + 1)))).toThrow(/newest event/);
    expect(() => importSnapshot(phone.db, edit((l) => (l[0]!.schemaVersion = 1)))).toThrow(/schema version/);
    expect(() =>
      importSnapshot(
        phone.db,
        edit((l) => {
          const event = l.filter((line) => line.table === 'events').at(-1)!;
          event.row!['seq'] = PENDING_SEQ_BASE + 1;
          l[0]!.seq = PENDING_SEQ_BASE + 1;
        }),
      ),
    ).toThrow();
    expect(() => importSnapshot(phone.db, edit((l) => (l.find((line) => line.table === 'nodes')!.row!['evil'] = 1)))).toThrow(/column/);
    expect(() => importSnapshot(phone.db, edit((l) => (l.find((line) => line.table === 'nodes')!.table = 'sync_state')))).toThrow();
    expect(syncedState(phone.db)).toEqual(before);
  });

  test('taking a snapshot drops answered operations and those it already holds, and runs the rest again', () => {
    const w = newWorld();
    const phone = w.device('phone');
    local(w, phone, 'createArea', { title: 'Sent and applied', areaKind: 'area' });
    local(w, phone, 'createArea', { title: 'Answered elsewhere', areaKind: 'area' });
    local(w, phone, 'createArea', { title: 'Still queued', areaKind: 'area' });
    const [applied, answered, kept] = listPending(phone.db);
    onServer(w, 'captureThought', { text: 'meanwhile', matchLimit: 0 });
    runOperation(w.server, { actor: 'user', deviceId: phone.id, opId: applied!.opId, now: new Date(applied!.at) }, 'createArea', {
      title: 'Sent and applied',
      areaKind: 'area',
    });
    const result = importSnapshot(phone.db, snapshotOf(w.server), { answered: [answered!.opId] });
    expect([...result.answered].sort()).toEqual([applied!.opId, answered!.opId].sort());
    expect(result.erased).toBe(true);
    expect(listPending(phone.db).map((op) => op.opId)).toEqual([kept!.opId]);
    expect(selectRow(phone.db, `SELECT count(*) AS n FROM nodes WHERE title = 'Sent and applied'`)?.['n']).toBe(1);
  });
});

describe('server bookkeeping', () => {
  test('recordSyncOp keeps who ran it, and the name and input only when given', () => {
    const w = newWorld();
    const opId = ulid();
    const deviceId = ulid();
    const at = w.tick().toISOString();
    expect(recordSyncOp(w.server, { opId, deviceId, actor: 'agent:claude', outcome: 'redirected', code: 'merged', at })).toEqual({
      opId,
      deviceId,
      actor: 'agent:claude',
      outcome: 'redirected',
      code: 'merged',
      at,
      name: null,
      input: null,
    });
    const kept = ulid();
    recordSyncOp(w.server, { opId: kept, deviceId, actor: 'user', outcome: 'dropped', at, name: 'renameNode', input: { title: 'x' } });
    expect(findSyncOp(w.server, kept)).toMatchObject({ name: 'renameNode', input: { title: 'x' }, code: null });
    expect(() => recordSyncOp(w.server, { opId: ulid(), deviceId, actor: 'nobody', outcome: 'applied', at })).toThrow();
  });

  test('classifyDeviceToken tells valid, revoked, and unknown apart; a copy knows no token', () => {
    const w = newWorld();
    const { token, device } = createDevice(w.server, { actor: 'system', now: w.tick() }, { name: 'tablet', kind: 'phone' });
    const { token: gone } = createDevice(w.server, { actor: 'system', now: w.tick() }, { name: 'oldphone', kind: 'phone' });
    revokeDevice(w.server, { actor: 'user', now: w.tick() }, { device: 'oldphone' });
    expect(classifyDeviceToken(w.server, token)).toMatchObject({ status: 'valid', device: { id: device.id } });
    expect(classifyDeviceToken(w.server, gone)).toMatchObject({ status: 'revoked' });
    expect(classifyDeviceToken(w.server, `${token.slice(0, -1)}x`)).toEqual({ status: 'unknown' });
    expect(classifyDeviceToken(w.server, 'nonsense')).toEqual({ status: 'unknown' });
    const phone = w.device('phone');
    expect(classifyDeviceToken(phone.db, token)).toEqual({ status: 'unknown' });
  });

  test('operationAccess lists every entry with its id paths and rules', () => {
    const access = operationAccess();
    expect(access.map((entry) => entry.name)).toEqual(Object.keys(operations));
    const scrub = access.find((entry) => entry.name === 'scrubThought');
    expect(scrub).toMatchObject({ userOnly: true, refs: { thoughts: ['thoughtId'] } });
    expect([...(scrub?.idPaths ?? [])].sort()).toEqual(['also.id', 'also.listId', 'also.nodeId', 'thoughtId']);
    expect(Object.keys(scrub?.unchecked ?? {}).sort()).toEqual(['also.id', 'also.listId', 'also.nodeId']);
    expect(inputIdPaths(operations.emptyTrash.input).sort()).toEqual(['nodeIds', 'stepIds', 'thoughtIds']);
    expect(access.find((entry) => entry.name === 'emptyTrash')).toMatchObject({ userOnly: true });
  });
});

describe('purging the write-ahead log', () => {
  test('a purge another connection blocks is owed, never waited for, and done at the next commit', () => {
    const dir = scratch();
    const path = join(dir, 'server.db');
    const w = newWorld(path);
    onServer(w, 'captureThought', { text: 'Wobblequintrel secret', matchLimit: 0 });
    const thoughtId = lastId(w.server, 'thoughts');
    // Another connection holds a read open, so the log cannot be truncated.
    const reader = new DatabaseSync(path);
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM events').get();
    const started = Date.now();
    scrubThought(w.server, { actor: 'user' }, { thoughtId });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(isPurgeOwed(w.server)).toBe(true);
    reader.exec('COMMIT');
    reader.close();
    onServer(w, 'captureThought', { text: 'later', matchLimit: 0 });
    expect(isPurgeOwed(w.server)).toBe(false);
  });
});

describe('found by the long random runs', () => {
  test('a queued operation that would break a foreign key is refused alone when a snapshot is loaded', () => {
    const w = newWorld();
    const phone = w.device('phone');
    onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
    const areaId = lastId(w.server, 'nodes');
    deliver(w, phone);
    const createOp = ulid();
    runLocalOperation(phone.db, { opId: createOp, name: 'createTopic', input: { areaId, title: 'Beds' }, at: w.tick(), actor: 'user', deviceId: phone.id });
    settle(w, phone);
    const topicId = lastId(w.server, 'nodes');
    // Queued on the device: undo the topic's creation. Meanwhile the server files an item under it.
    expect(local(w, phone, 'undoOperation', { opId: createOp })).toBeNull();
    onServer(w, 'createItem', { topicId, title: 'Mulch' });
    const result = importSnapshot(phone.db, snapshotOf(w.server));
    expect(result.failing).toMatchObject([{ name: 'undoOperation', code: 'undo_conflict' }]);
    expect(selectRow(phone.db, 'SELECT count(*) AS n FROM nodes WHERE id = :id', { id: topicId })?.['n']).toBe(1);
  });

  test('a device catching up after two links from one node were emptied with the trash inserts them without a collision', () => {
    const w = newWorld();
    const phone = w.device('phone');
    onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
    const nodeId = lastId(w.server, 'nodes');
    onServer(w, 'addLink', { fromNode: nodeId, toKind: 'url', toRef: 'https://example.com/a', label: 'one' });
    onServer(w, 'addLink', { fromNode: nodeId, toKind: 'url', toRef: 'https://example.com/b', label: 'two' });
    onServer(w, 'trashNode', { nodeId });
    onServer(w, 'emptyTrash', {});
    deliver(w, phone);
    expect(phone.resnapshots).toEqual([]);
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
  });

  test('a server event SQLite refuses on this copy is ReplicaDivergedError, and nothing changes', () => {
    const w = newWorld();
    const phone = w.device('phone');
    onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
    const nodeId = lastId(w.server, 'nodes');
    deliver(w, phone);
    onServer(w, 'addLink', { fromNode: nodeId, toKind: 'url', toRef: 'https://example.com/a' });
    const after = getLastSeq(phone.db);
    const events = wireEventsAfter(w.server, after);
    // A link to the same place sits in the copy under another id.
    phone.db
      .prepare(`INSERT INTO links (id, from_node, to_kind, to_ref) VALUES (?, ?, 'url', 'https://example.com/a')`)
      .run(ulid(), nodeId);
    const before = syncedState(phone.db);
    expect(() => applyServerEvents(phone.db, { after, events })).toThrow(ReplicaDivergedError);
    expect(syncedState(phone.db)).toEqual(before);
  });

  test("the server's identity is kept in sync_state", () => {
    const w = newWorld();
    const phone = w.device('phone');
    expect(getServerId(phone.db)).toBeNull();
    setServerId(phone.db, 'atlas.example');
    expect(getServerId(phone.db)).toBe('atlas.example');
    importSnapshot(phone.db, snapshotOf(w.server));
    expect(getServerId(phone.db)).toBe('atlas.example');
    expect(() => setServerId(phone.db, '')).toThrow();
  });
});

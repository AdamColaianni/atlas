import { afterEach, describe, expect, test } from 'vitest';
import { RuleError } from '../errors.js';
import { PENDING_SEQ_BASE, selectRow, selectRows, listEvents, type AtlasDb } from '../events.js';
import { ulid } from '../ids.js';
import { asMadeBefore } from '../made-before.js';
import { runOperation as runOperationOn } from '../operations.js';
import { listVisibleEvents } from '../privacy.js';
import { getList, getThought, listLists } from '../queries.js';
import { findScrubTargets, scrubTargetRef } from '../scrub.js';
import { ReplicaDivergedError } from './errors.js';
import { toWireEvent, type WireEvent } from './protocol.js';
import { applyServerEvents, rebase, runLocalOperation } from './replica.js';
import { exportSnapshot, importSnapshot } from './snapshot.js';
import { applyForSync } from '../sync-policy.js';
import { findLogGaps, getLastSeq, getServerTimeZone, listPending, recordSyncOp, wireEventsAfter } from './state.js';
import {
  createWorld,
  deliver,
  local,
  onServer,
  sendOne,
  settle,
  storedLog,
  syncedState,
  type SyncWorld,
  type TestDevice,
} from './testing.js';

let world: SyncWorld | undefined;
afterEach(() => {
  world?.close();
  world = undefined;
});

function newWorld(): SyncWorld {
  world = createWorld();
  return world;
}

function lastEntity(db: AtlasDb): string {
  return listEvents(db, { limit: 5000 }).at(-1)?.entityId ?? '';
}

/** An area, a topic, and an item made on the server and delivered to the device. */
function tree(w: SyncWorld, device: TestDevice): { areaId: string; topicId: string; itemId: string } {
  onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
  const areaId = lastEntity(w.server);
  onServer(w, 'createTopic', { areaId, title: 'Beds' });
  const topicId = lastEntity(w.server);
  onServer(w, 'createItem', { topicId, title: 'Mulch the beds' });
  const itemId = lastEntity(w.server);
  deliver(w, device);
  return { areaId, topicId, itemId };
}

function expectSame(device: TestDevice, server: AtlasDb): void {
  if (process.env['SYNC_DEBUG']) {
    const a = syncedState(device.db);
    const b = syncedState(server);
    for (const table of Object.keys(b)) {
      const onlyDevice = (a[table] ?? []).filter((row) => !(b[table] ?? []).includes(row));
      const onlyServer = (b[table] ?? []).filter((row) => !(a[table] ?? []).includes(row));
      if (onlyDevice.length || onlyServer.length) {
        const ids = new Set([...onlyDevice, ...onlyServer].map((row) => /entity_id","([^"]+)"/.exec(row)?.[1] ?? ''));
        for (const id of ids) {
          const show = (db: AtlasDb): string[] =>
            listEvents(db, { entityId: id, limit: 5000 }).map((e) => `${e.seq} ${e.op} ${e.opId.slice(-4)} ${e.device?.id.slice(-4)} ${JSON.stringify(e.before?.['text'])} -> ${JSON.stringify(e.after?.['text'])}`);
          console.log('DEVICE', id, show(device.db));
          console.log('SERVER', id, show(server));
        }
      }
    }
  }
  expect(syncedState(device.db)).toEqual(syncedState(server));
  expect(storedLog(device.db)).toEqual(storedLog(server));
}

/** Everything about a database, sync bookkeeping and search index included, to check that a call changed nothing. */
function everything(db: AtlasDb): string {
  const tables = selectRows(db, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
  const dump = (name: string): unknown =>
    db.prepare(`SELECT * FROM "${name}"`).all().map((row) =>
      Object.values(row).map((value) => (value instanceof Uint8Array ? Buffer.from(value).toString('hex') : String(value))),
    );
  return JSON.stringify(tables.map((t) => [t['name'], dump(String(t['name']))]));
}

describe('snapshot', () => {
  test('a snapshot followed by catch-up equals the server, table by table and event by event', () => {
    const w = newWorld();
    const phone = w.device('phone');
    expectSame(phone, w.server);
    expect(getServerTimeZone(phone.db)).toBe('America/Sao_Paulo');
    const { itemId } = tree(w, phone);
    onServer(w, 'addStep', { itemId, title: 'Buy mulch' });
    onServer(w, 'captureThought', { text: 'edge the lawn', matchLimit: 0 });
    deliver(w, phone);
    expectSame(phone, w.server);
    expect(getLastSeq(phone.db)).toBe(Number(selectRow(w.server, 'SELECT max(seq) AS s FROM events')?.['s']));
  });

  test('a snapshot keeps the device queue and identity and runs the queue again on top', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const { itemId } = tree(w, phone);
    expect(local(w, phone, 'renameNode', { nodeId: itemId, title: 'Mulch everything' })).toBeNull();
    onServer(w, 'editNode', { nodeId: itemId, body: 'Three bags' });
    const result = importSnapshot(phone.db, JSON.parse(JSON.stringify(exportSnapshot(w.server))) as unknown[]);
    expect(result.failing).toEqual([]);
    expect(listPending(phone.db)).toHaveLength(1);
    expect(selectRow(phone.db, 'SELECT title, body FROM nodes WHERE id = :id', { id: itemId })).toEqual({
      title: 'Mulch everything',
      body: 'Three bags',
    });
    settle(w, phone);
    expectSame(phone, w.server);
  });

  test('a snapshot holds no token hash and no sync bookkeeping, and an incomplete one is refused', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const lines = exportSnapshot(w.server);
    const text = JSON.stringify(lines);
    expect(text).not.toContain('token_hash');
    expect(lines.some((line) => line.type === 'row' && /^sync_/.test(line.table))).toBe(false);
    const before = everything(phone.db);
    expect(() => importSnapshot(phone.db, lines.slice(0, -2))).toThrow(/incomplete/);
    expect(everything(phone.db)).toBe(before);
    // A copy can show a device by name but can never authenticate one.
    expect(selectRow(phone.db, `SELECT token_hash FROM devices WHERE id = :id`, { id: phone.id })?.['token_hash']).toMatch(/^x{64}$/);
  });
});

describe('local operations and the queue', () => {
  test('a local operation is applied and queued in one step; a refused one is neither', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const { itemId } = tree(w, phone);
    const opId = ulid();
    const result = runLocalOperation(phone.db, {
      opId,
      name: 'renameNode',
      input: { nodeId: itemId, title: 'Mulch it' },
      at: w.tick(),
      actor: 'user',
      deviceId: phone.id,
    });
    expect(result.title).toBe('Mulch it');
    expect(listPending(phone.db).map((op) => op.opId)).toEqual([opId]);
    const before = everything(phone.db);
    expect(local(w, phone, 'renameNode', { nodeId: ulid(), title: 'x' })).toBe('not_found');
    expect(everything(phone.db)).toBe(before);
  });

  test('pending events sort after every confirmed event and never collide with a server seq', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const { itemId } = tree(w, phone);
    local(w, phone, 'renameNode', { nodeId: itemId, title: 'One' });
    local(w, phone, 'addStep', { itemId, title: 'Two' });
    const seqs = (db: AtlasDb): number[] => selectRows(db, 'SELECT seq FROM events ORDER BY seq').map((r) => Number(r['seq']));
    const confirmed = seqs(phone.db).filter((s) => s < PENDING_SEQ_BASE);
    const pending = seqs(phone.db).filter((s) => s > PENDING_SEQ_BASE);
    expect(pending).toHaveLength(2);
    expect(Math.min(...pending)).toBeGreaterThan(Math.max(...confirmed));
    // The server keeps writing; its numbers stay below the pending ones and the copy takes them all.
    for (let i = 0; i < 5; i++) onServer(w, 'captureThought', { text: `note ${i}`, matchLimit: 0 });
    deliver(w, phone);
    expect(seqs(phone.db).filter((s) => s > PENDING_SEQ_BASE)).toHaveLength(2);
    expect(Math.max(...seqs(w.server))).toBeLessThan(PENDING_SEQ_BASE);
    settle(w, phone);
    expect(seqs(phone.db).every((s) => s < PENDING_SEQ_BASE)).toBe(true);
    expectSame(phone, w.server);
  });

  test('the fast path renumbers the head of the queue and changes no row', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const { itemId } = tree(w, phone);
    local(w, phone, 'addStep', { itemId, title: 'Buy mulch' });
    const [op] = listPending(phone.db);
    if (!op) throw new Error('nothing queued');
    runOperation(w, phone, op);
    const events = wireEventsAfter(w.server, getLastSeq(phone.db));
    const rowsBefore = syncedState(phone.db);
    delete rowsBefore['events'];
    const result = applyServerEvents(phone.db, { after: getLastSeq(phone.db), events });
    expect(result).toMatchObject({ fastPath: true, answered: [op.opId], changed: [] });
    const rowsAfter = syncedState(phone.db);
    delete rowsAfter['events'];
    expect(rowsAfter).toEqual(rowsBefore);
    expect(listPending(phone.db)).toEqual([]);
    expectSame(phone, w.server);
  });

  test('rebase takes the queue out, applies the server, and runs the queue again', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const { itemId, topicId } = tree(w, phone);
    local(w, phone, 'addStep', { itemId, title: 'Buy mulch' });
    local(w, phone, 'renameNode', { nodeId: itemId, title: 'Mulch the front' });
    onServer(w, 'createItem', { topicId, title: 'Water' });
    const result = applyServerEvents(phone.db, pending(w, phone));
    expect(result.fastPath).toBe(false);
    expect(result.failing).toEqual([]);
    expect(listPending(phone.db)).toHaveLength(2);
    expect(result.changed.map((c) => c.entity).sort()).toEqual(['nodes', 'nodes', 'steps']);
    settle(w, phone);
    expectSame(phone, w.server);
  });

  test('a queued operation the server state now refuses stays queued and changes nothing here', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const { itemId } = tree(w, phone);
    local(w, phone, 'renameNode', { nodeId: itemId, title: 'Mulch the front' });
    onServer(w, 'trashNode', { nodeId: itemId });
    onServer(w, 'emptyTrash', {});
    const result = applyServerEvents(phone.db, pending(w, phone));
    expect(result.failing).toMatchObject([{ name: 'renameNode', code: 'not_found' }]);
    expect(listPending(phone.db)).toHaveLength(1);
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
    // The server drops it in turn, and the queue empties.
    settle(w, phone);
    expect(listPending(phone.db)).toEqual([]);
    expectSame(phone, w.server);
  });

  test('a diverged copy is detected and nothing is kept', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const { itemId } = tree(w, phone);
    onServer(w, 'renameNode', { nodeId: itemId, title: 'Mulch the front' });
    const [rename] = wireEventsAfter(w.server, getLastSeq(phone.db)) as [WireEvent];
    // A row the event updates is gone from the copy.
    phone.db.exec('PRAGMA foreign_keys = OFF');
    phone.db.prepare('DELETE FROM nodes WHERE id = ?').run(itemId);
    phone.db.exec('PRAGMA foreign_keys = ON');
    const before = everything(phone.db);
    expect(() => applyServerEvents(phone.db, { after: getLastSeq(phone.db), events: [rename] })).toThrow(ReplicaDivergedError);
    expect(everything(phone.db)).toBe(before);
  });

  test('an insert of a row the copy has, and a column already at its new value, are divergence', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const { itemId } = tree(w, phone);
    const insert = toWireEvent(listEvents(w.server, { entity: 'nodes', entityId: itemId })[0]!);
    expect(() => applyServerEvents(phone.db, { after: getLastSeq(phone.db), events: [{ ...insert, seq: getLastSeq(phone.db) + 1, id: ulid() }] })).toThrow(
      ReplicaDivergedError,
    );
    onServer(w, 'renameNode', { nodeId: itemId, title: 'Mulch the front' });
    const commit = pending(w, phone);
    phone.db.prepare(`UPDATE nodes SET title = 'Mulch the front' WHERE id = ?`).run(itemId);
    expect(() => applyServerEvents(phone.db, commit)).toThrow(/already holds/);
  });

  test('a fault while running a queued operation again is reported as replay_fault, and does not block later rebases', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const { topicId } = tree(w, phone);
    local(w, phone, 'createItem', { topicId, title: 'Boom' });
    const [boom] = listPending(phone.db);
    local(w, phone, 'createItem', { topicId, title: 'Fine' });
    onServer(w, 'captureThought', { text: 'unrelated', matchLimit: 0 });
    // A fault (not a refusal) in step 4: a trigger that fails the replay of that item.
    phone.db.exec(`CREATE TRIGGER boom BEFORE INSERT ON nodes WHEN NEW.title = 'Boom' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    const result = applyServerEvents(phone.db, pending(w, phone));
    expect(result.failing).toMatchObject([{ opId: boom?.opId, code: 'replay_fault' }]);
    // The operation after it ran; the faulty one changed nothing and stays queued.
    expect(phone.db.prepare(`SELECT count(*) AS n FROM nodes WHERE title = 'Fine'`).get()?.['n']).toBe(1);
    expect(phone.db.prepare(`SELECT count(*) AS n FROM nodes WHERE title = 'Boom'`).get()?.['n']).toBe(0);
    expect(listPending(phone.db)).toHaveLength(2);
    // A later commit still applies; the client drops the faulty operation by answering it.
    onServer(w, 'captureThought', { text: 'another', matchLimit: 0 });
    expect(applyServerEvents(phone.db, pending(w, phone)).failing).toMatchObject([{ code: 'replay_fault' }]);
    const dropped = rebase(phone.db, { events: [], answered: [boom?.opId ?? ''] });
    expect(dropped.answered).toEqual([boom?.opId]);
    phone.db.exec('DROP TRIGGER boom');
    settle(w, phone);
    expectSame(phone, w.server);
  });

  test('an event delivered twice is skipped', () => {
    const w = newWorld();
    const phone = w.device('phone');
    tree(w, phone);
    const events = wireEventsAfter(w.server, 0, 5000);
    const before = everything(phone.db);
    applyServerEvents(phone.db, { after: events.at(-3)?.seq ?? 0, events: events.slice(-2) });
    expect(everything(phone.db)).toBe(before);
  });
});

/** The server's events this device has not applied, as one commit. */
function pending(w: SyncWorld, device: TestDevice): { after: number; events: WireEvent[] } {
  const after = getLastSeq(device.db);
  return { after, events: wireEventsAfter(w.server, after, 5000) };
}

/** Sends one queued operation, as `sendOne` does, without delivering. */
function runOperation(w: SyncWorld, device: TestDevice, op: ReturnType<typeof listPending>[number]): void {
  device.sent.add(op.opId);
  try {
    onServerAs(w, device, op);
  } catch (error) {
    if (!(error instanceof RuleError)) throw error;
  }
}

function onServerAs(w: SyncWorld, device: TestDevice, op: ReturnType<typeof listPending>[number]): void {
  void asMadeBefore(() => runOperationOn(w.server, { actor: 'user', deviceId: device.id, opId: op.opId, now: new Date(op.at) }, op.name, op.input));
}

// ------------------------------------------------------------ the random test

/** A small seeded generator, so a failure can be run again. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ids(db: AtlasDb, sql: string): string[] {
  return selectRows(db, sql).map((row) => String(row['id']));
}

/** A random operation from the registry with an input built from what `db` holds. */
function randomOperation(db: AtlasDb, next: () => number, n: number): { name: string; input: unknown } {
  const pick = <T>(list: readonly T[]): T | undefined => list[Math.floor(next() * list.length)];
  const areas = ids(db, `SELECT id FROM nodes WHERE kind = 'area' ORDER BY id`);
  const topics = ids(db, `SELECT id FROM nodes WHERE kind = 'topic' ORDER BY id`);
  const items = ids(db, `SELECT id FROM nodes WHERE kind = 'item' ORDER BY id`);
  const nodes = [...areas, ...topics, ...items];
  const steps = ids(db, `SELECT id FROM steps ORDER BY id`);
  const inbox = ids(db, `SELECT id FROM thoughts WHERE status = 'inbox' ORDER BY id`);
  const thoughts = ids(db, `SELECT id FROM thoughts ORDER BY id`);
  const trashed = ids(db, `SELECT id FROM nodes WHERE trashed_at IS NOT NULL ORDER BY id`);
  const removedSteps = ids(db, `SELECT id FROM steps WHERE removed_at IS NOT NULL ORDER BY id`);
  const lists = ids(db, `SELECT id FROM lists WHERE kind = 'manual' ORDER BY id`);
  const word = `w${n}`;
  // Text that repeats, so a scrub finds copies of it elsewhere.
  const shared = `shared words ${Math.floor(next() * 4)} here`;
  const hex = Array.from({ length: 64 }, (_, i) => '0123456789abcdef'[(n * 7 + i) % 16]).join('');
  const choices: (() => { name: string; input: unknown } | null)[] = [
    () => ({ name: 'captureThought', input: { text: `thought ${word}`, matchLimit: 0 } }),
    () => ({ name: 'createArea', input: { title: `Area ${word}`, areaKind: 'area' } }),
    () => (areas.length ? { name: 'createTopic', input: { areaId: pick(areas), title: `Topic ${word}` } } : null),
    () => (topics.length ? { name: 'createItem', input: { topicId: pick(topics), title: `Item ${word}` } } : null),
    () => (topics.length ? { name: 'createItem', input: { topicId: pick(topics), title: `First ${word}`, place: 'start' } } : null),
    () => (nodes.length ? { name: 'renameNode', input: { nodeId: pick(nodes), title: `Renamed ${word}` } } : null),
    () => (nodes.length ? { name: 'editNode', input: { nodeId: pick(nodes), body: `Body ${word}` } } : null),
    () => (items.length && topics.length ? { name: 'moveNode', input: { nodeId: pick(items), parentId: pick(topics) } } : null),
    () => (nodes.length ? { name: 'trashNode', input: { nodeId: pick(nodes) } } : null),
    () => (trashed.length ? { name: 'restoreNode', input: { nodeId: pick(trashed) } } : null),
    () => (nodes.length ? { name: 'archiveNode', input: { nodeId: pick(nodes) } } : null),
    () => (items.length ? { name: 'addStep', input: { itemId: pick(items), title: `Step ${word}` } } : null),
    () => (steps.length ? { name: 'tickStep', input: { stepId: pick(steps) } } : null),
    () => (steps.length ? { name: 'removeStep', input: { stepId: pick(steps) } } : null),
    () => (items.length ? { name: 'markDone', input: { nodeId: pick(items) } } : null),
    () => (inbox.length && topics.length ? { name: 'resolveAsNew', input: { thoughtId: pick(inbox), as: { kind: 'item', topicId: pick(topics) } } } : null),
    () => (inbox.length && items.length ? { name: 'resolveAsPart', input: { thoughtId: pick(inbox), nodeId: pick(items), as: 'step' } } : null),
    () => (inbox.length && items.length ? { name: 'resolveAsSame', input: { thoughtId: pick(inbox), nodeId: pick(items) } } : null),
    () => (thoughts.length ? { name: 'editThought', input: { thoughtId: pick(thoughts), text: `edited ${word}` } } : null),
    () => (items.length >= 2 ? { name: 'mergeNodes', input: { loserId: pick(items), survivorId: pick(items) } } : null),
    () => ({ name: 'emptyTrash', input: next() < 0.5 ? {} : { nodeIds: trashed.slice(0, 1), stepIds: [] } }),
    () => ({ name: 'setSetting', input: { key: 'doNextLimit', value: 3 + Math.floor(next() * 5) } }),
    () => ({ name: 'addAlias', input: { term: `t${n % 5}`, expansion: `e${n % 3}` } }),
    () => (thoughts.length ? { name: 'scrubThought', input: { thoughtId: pick(thoughts) } } : null),
    () => ({ name: 'captureThought', input: { text: shared, matchLimit: 0 } }),
    () => (topics.length ? { name: 'createItem', input: { topicId: pick(topics), title: shared } } : null),
    () => (nodes.length ? { name: 'editNode', input: { nodeId: pick(nodes), body: `Before. ${shared} After.` } } : null),
    () => {
      const thoughtId = pick(thoughts);
      if (thoughtId === undefined) return null;
      // The places found on this copy, some of them chosen.
      const also = findScrubTargets(db, { thoughtId })
        .map(scrubTargetRef)
        .filter(() => next() < 0.7);
      return { name: 'scrubThought', input: { thoughtId, also } };
    },
    () => ({ name: 'createList', input: { title: `List ${word}`, nodeIds: items.slice(0, 1) } }),
    () => (lists.length && items.length ? { name: 'addListEntry', input: { listId: pick(lists), nodeId: pick(items), note: `${shared} note` } } : null),
    () =>
      nodes.length
        ? { name: 'addLink', input: { fromNode: pick(nodes), toKind: 'url', toRef: `https://example.com/${word}`, label: shared } }
        : null,
    () => (nodes.length >= 2 ? { name: 'linkRelated', input: { nodeId: pick(nodes), otherId: pick(nodes), label: `rel ${word}` } } : null),
    () =>
      thoughts.length
        ? { name: 'addAttachment', input: { thoughtId: pick(thoughts), filename: `${word}.txt`, mime: 'text/plain', sha256: hex, path: `files/${word}.txt` } }
        : null,
    () => (items.length ? { name: 'promoteItem', input: { itemId: pick(items) } } : null),
    () => (topics.length ? { name: 'demoteTopic', input: { topicId: pick(topics) } } : null),
    () => (topics.length ? { name: 'promoteTopic', input: { topicId: pick(topics) } } : null),
    () => (areas.length >= 2 ? { name: 'demoteArea', input: { areaId: pick(areas), intoAreaId: pick(areas) } } : null),
    () => ({ name: 'emptyTrash', input: { nodeIds: trashed.filter(() => next() < 0.5), stepIds: removedSteps.filter(() => next() < 0.5) } }),
    () => {
      const recent = selectRows(db, `SELECT DISTINCT op_id AS id FROM events ORDER BY seq DESC LIMIT 6`).map((r) => String(r['id']));
      return recent.length ? { name: 'undoOperation', input: { opId: pick(recent) } } : null;
    },
  ];
  for (;;) {
    const made = pick(choices)?.();
    if (made) return made;
  }
}

/** Steps per seed: `SYNC_STEPS` for a long run. */
const STEPS = Number(process.env['SYNC_STEPS'] ?? 400);

/** On a device: sometimes opens a batch, sometimes undoes the open one; returns the batch new operations join. */
function batchStep(w: SyncWorld, device: TestDevice, open: Map<TestDevice, string>, next: () => number, n: number): string | undefined {
  const current = open.get(device);
  const roll = next();
  if (current === undefined && roll < 0.04) {
    const opId = ulid();
    runLocalOperation(device.db, { opId, name: 'startBatch', input: { summary: `Batch w${n}` }, at: w.tick(), actor: 'user', deviceId: device.id });
    const id = selectRow(device.db, `SELECT entity_id AS id FROM events WHERE op_id = :op AND entity = 'batches'`, { op: opId })?.['id'];
    if (typeof id === 'string') open.set(device, id);
  } else if (current !== undefined && roll < 0.06) {
    open.delete(device);
    local(w, device, 'undoBatch', { batchId: current });
  } else if (current !== undefined && roll < 0.09) {
    open.delete(device);
  }
  const batchId = open.get(device);
  // A batch the device no longer has (emptied with the trash, or never confirmed) takes nothing more.
  if (batchId !== undefined && !selectRow(device.db, `SELECT 1 AS found FROM batches WHERE id = :id AND undone_at IS NULL`, { id: batchId })) {
    open.delete(device);
    return undefined;
  }
  return batchId;
}

describe('the random test', () => {
  test.each(
    process.env['SYNC_SEEDS'] ? Array.from({ length: Number(process.env['SYNC_SEEDS']) }, (_, i) => i + 1) : [1, 2, 3, 4, 5, 6],
  )('server and devices kept in step by these functions alone end identical (seed %i)', { timeout: 600_000 }, (seed) => {
    const w = newWorld();
    const phone = w.device('phone');
    const laptop = w.device('laptop');
    const next = random(seed);
    const open = new Map<TestDevice, string>();
    for (let n = 0; n < STEPS; n++) {
      const roll = next();
      if (roll < 0.35) {
        const batchId = batchStep(w, phone, open, next, n);
        const op = randomOperation(phone.db, next, n);
        local(w, phone, op.name, op.input, batchId);
      } else if (roll < 0.6) {
        const batchId = batchStep(w, laptop, open, next, n);
        const op = randomOperation(laptop.db, next, n);
        local(w, laptop, op.name, op.input, batchId);
      } else if (roll < 0.72) {
        const op = randomOperation(w.server, next, n);
        onServer(w, op.name, op.input);
      } else if (roll < 0.86) {
        sendOne(w, phone);
      } else if (roll < 0.95) {
        sendOne(w, laptop);
      } else {
        deliver(w, next() < 0.5 ? phone : laptop, 1 + Math.floor(next() * 5));
      }
    }
    settle(w, phone);
    settle(w, laptop);
    deliver(w, phone);
    expectSame(phone, w.server);
    expectSame(laptop, w.server);
    expect(listPending(phone.db)).toEqual([]);
    // A copy takes a snapshot only for the one cause that needs it: a queued
    // scrub the server answered differently (see `rebase`).
    for (const reason of [...phone.resnapshots, ...laptop.resnapshots]) expect(reason).toMatch(/scrub/);
    expect(findLogGaps(w.server)).toEqual([]);
  });

  test('rebase takes out exactly what it put in', () => {
    const w = newWorld();
    const phone = w.device('phone');
    const next = random(42);
    const confirmed = syncedState(phone.db);
    for (let n = 0; n < 40; n++) {
      const op = randomOperation(phone.db, next, n);
      // A scrub erases history on the copy for good, so taking it out cannot
      // return to the confirmed state; that case has its own tests.
      if (op.name !== 'scrubThought') local(w, phone, op.name, op.input);
    }
    expect(listPending(phone.db).length).toBeGreaterThan(10);
    // A rebase with nothing from the server and nothing answered leaves the copy as it is;
    // with every queued operation answered and no events, it returns to the confirmed state.
    const before = syncedState(phone.db);
    rebase(phone.db, { events: [], answered: [] });
    expect(syncedState(phone.db)).toEqual(before);
    rebase(phone.db, { events: [], answered: listPending(phone.db).map((op) => op.opId) });
    expect(syncedState(phone.db)).toEqual(confirmed);
    expect(listPending(phone.db)).toEqual([]);
  });
});

test('a thought made on the device keeps its id at the server', () => {
  const w = newWorld();
  const phone = w.device('phone');
  local(w, phone, 'captureThought', { text: 'bring the ladder back', matchLimit: 0 });
  const id = String(selectRow(phone.db, `SELECT id FROM thoughts WHERE text = 'bring the ladder back'`)?.['id']);
  settle(w, phone);
  expect(getThought(w.server, id).text).toBe('bring the ladder back');
});

describe('a list put away from a private area (lists.hidden_from_agents)', () => {
  const agentReads = (db: AtlasDb, list: string): string[] => {
    const parts: unknown[] = [listLists(db, { includeArchived: true, viewer: 'agent' }), listVisibleEvents(db, { limit: 5000 }, { viewer: 'agent' })];
    try {
      parts.push(getList(db, list, { viewer: 'agent' }));
    } catch {
      // Hidden reads as missing.
    }
    const text = JSON.stringify(parts);
    return ['SECRET', list].filter((piece) => text.includes(piece));
  };

  for (const way of ['demoteArea', 'emptyTrash'] as const) {
    test(`${way}: hidden on the server, on a device that took the change as events, and on one built from a snapshot afterwards; through undo and redo too`, () => {
      const w = newWorld();
      const phone = w.device('phone');
      onServer(w, 'createArea', { title: 'SECRET area', areaKind: 'asset', privacy: 'none' });
      const boat = lastEntity(w.server);
      const { areaId, itemId } = tree(w, phone);
      onServer(w, 'createList', { title: 'SECRET list', areaId: boat, nodeIds: [itemId] });
      const list = String(selectRow(w.server, `SELECT id FROM lists WHERE title = 'SECRET list'`)?.['id']);
      onServer(w, 'addListEntry', { listId: list, nodeId: areaId, note: 'SECRET note' });
      settle(w, phone);

      // The phone puts it away; the server and a second device take it.
      if (way === 'emptyTrash') {
        expect(local(w, phone, 'trashNode', { nodeId: boat })).toBeNull();
        expect(local(w, phone, 'emptyTrash', { nodeIds: [boat] })).toBeNull();
      } else {
        expect(local(w, phone, 'demoteArea', { areaId: boat, intoAreaId: areaId })).toBeNull();
      }
      const demoteOp = listPending(phone.db).at(-1)?.opId ?? '';
      settle(w, phone);
      const everywhere = (step: string, expected: Record<string, unknown>): void => {
        const tablet = w.device(`tablet-${step.replace(/[^a-z]+/g, '-')}`);
        settle(w, phone);
        for (const [name, db] of [['server', w.server], ['phone', phone.db], ['snapshot', tablet.db]] as const) {
          expect([step, name, selectRow(db, `SELECT area_id, hidden_from_agents FROM lists WHERE id = :id`, { id: list })]).toEqual([step, name, expected]);
          expect([step, name, agentReads(db, list)]).toEqual([step, name, []]);
        }
        expectSame(phone, w.server);
        expectSame(tablet, w.server);
      };
      everywhere('put away', { area_id: null, hidden_from_agents: 1 });

      if (way === 'demoteArea') {
        expect(local(w, phone, 'undoOperation', { opId: demoteOp })).toBeNull();
        const undoOp = listPending(phone.db).at(-1)?.opId ?? '';
        settle(w, phone);
        everywhere('demote undone', { area_id: boat, hidden_from_agents: 0 });
        expect(local(w, phone, 'undoOperation', { opId: undoOp })).toBeNull();
        settle(w, phone);
        everywhere('demote redone', { area_id: null, hidden_from_agents: 1 });
      }

      // Restored, renamed, and pinned to a private area with that pin undone: still hidden everywhere.
      onServer(w, 'createArea', { title: 'SECRET other', areaKind: 'asset', privacy: 'none' });
      const other = lastEntity(w.server);
      settle(w, phone);
      expect(local(w, phone, 'restoreList', { listId: list })).toBeNull();
      expect(local(w, phone, 'renameList', { listId: list, title: 'SECRET renamed' })).toBeNull();
      expect(local(w, phone, 'pinList', { listId: list, areaId: other })).toBeNull();
      const pinOp = listPending(phone.db).at(-1)?.opId ?? '';
      settle(w, phone);
      everywhere('pinned to a private area', { area_id: other, hidden_from_agents: 0 });
      expect(local(w, phone, 'undoOperation', { opId: pinOp })).toBeNull();
      settle(w, phone);
      everywhere('that pin undone', { area_id: null, hidden_from_agents: 1 });
    });
  }

  test('made global on a device that had not seen it put away: it stays hidden everywhere, and that device records the dropped change', () => {
    for (const title of [undefined, 'SECRET global']) {
      const w = newWorld();
      const phone = w.device('phone');
      const laptop = w.device('laptop');
      onServer(w, 'createArea', { title: 'SECRET area', areaKind: 'asset', privacy: 'none' });
      const boat = lastEntity(w.server);
      const { areaId, itemId } = tree(w, phone);
      onServer(w, 'createList', { title: 'SECRET list', areaId: boat, nodeIds: [itemId] });
      const list = String(selectRow(w.server, `SELECT id FROM lists WHERE title = 'SECRET list'`)?.['id']);
      settle(w, phone);
      settle(w, laptop);
      // Both offline: the phone demotes the area, the laptop makes the list global. The phone reaches the server first.
      expect(local(w, phone, 'demoteArea', { areaId: boat, intoAreaId: areaId })).toBeNull();
      expect(local(w, laptop, 'pinList', { listId: list, areaId: null, ...(title === undefined ? {} : { title }) })).toBeNull();
      expect(agentReads(laptop.db, list)).not.toEqual([]);
      settle(w, phone);
      // The laptop's turn, as the sync client takes it: the server's answer, then the rebase that is told of a drop.
      const sent = listPending(laptop.db)[0];
      if (sent === undefined) throw new Error('Nothing queued.');
      const answer = applyForSync(w.server, { actor: 'user', deviceId: laptop.id, opId: sent.opId, now: new Date(sent.at), baseSeq: sent.base }, sent.name, sent.input);
      expect([answer.outcome, answer.code]).toEqual([title === undefined ? 'dropped' : 'redirected', 'private']);
      recordSyncOp(w.server, { opId: sent.opId, deviceId: laptop.id, actor: 'user', outcome: answer.outcome, code: answer.code ?? null, at: sent.at });
      deliver(w, laptop);
      rebase(laptop.db, { events: [], answered: [sent.opId], dropped: answer.outcome === 'dropped' ? [{ opId: sent.opId, code: answer.code ?? '' }] : [] });
      settle(w, laptop);
      settle(w, phone);
      for (const db of [w.server, phone.db, laptop.db]) {
        expect(selectRow(db, `SELECT area_id, hidden_from_agents, title FROM lists WHERE id = :id`, { id: list })).toEqual({ area_id: null, hidden_from_agents: 1, title: 'SECRET list' });
        expect(agentReads(db, list)).toEqual([]);
      }
      expectSame(laptop, w.server);
      // Dropped with nothing typed, the device keeps a record for "what changed". With a name, the Inbox thought says it.
      expect(selectRows(laptop.db, `SELECT name, code, target_kind, target_id, agent_readable FROM sync_dropped`)).toEqual(
        title === undefined ? [{ name: 'pinList', code: 'private', target_kind: 'list', target_id: list, agent_readable: 0 }] : [],
      );
      // A name typed with it is kept, in a private Inbox thought.
      const kept = selectRows(w.server, `SELECT text, privacy, status FROM thoughts`);
      expect(kept).toEqual(title === undefined ? [] : [{ text: title, privacy: 'none', status: 'inbox' }]);
    }
  });
});

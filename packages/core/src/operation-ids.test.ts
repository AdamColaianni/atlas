import { describe, expect, test } from 'vitest';
import { captureThought, resolveAsRelated } from './capture.js';
import { listEvents, selectRow, startBatch, type AtlasDb } from './events.js';
import { FIXTURE_TIME_ZONE, createTestDatabase, ruleCode } from './fixtures.js';
import { createIdFactory, ulid } from './ids.js';
import { promoteTopic } from './levels.js';
import { createPeriod } from './time.js';
import { createArea, createItem, createTopic, renameNode } from './tree.js';
import type { OperationContext } from './types.js';
import { undoBatch, undoOperation } from './undo.js';

/**
 * An operation run with a device's operation id writes the same rows and
 * the same events wherever it runs, given the same state before it.
 */

const BUILT_AT = new Date('2025-07-21T08:00:00.000Z');
const NOW = new Date('2025-07-21T09:15:00.000Z');

/** Operation ids for building the starting state, the same for both copies. */
const SETUP_IDS = Array.from({ length: 10 }, () => ulid(BUILT_AT));

interface Start {
  readonly area: string;
  readonly topic: string;
  readonly item: string;
  readonly second: string;
  readonly thought: string;
}

/** A small starting state, built through operations with fixed ids, so two copies built this way are equal. */
function build(): { db: AtlasDb; start: Start } {
  const db = createTestDatabase(BUILT_AT, FIXTURE_TIME_ZONE);
  let next = 0;
  const ctx = (): OperationContext => ({ actor: 'user', now: BUILT_AT, opId: SETUP_IDS[next++] ?? ulid() });
  const area = createArea(db, ctx(), { title: 'Home', areaKind: 'area' }).id;
  const topic = createTopic(db, ctx(), { areaId: area, title: 'Kitchen', defaultType: 'task' }).id;
  const item = createItem(db, ctx(), { topicId: topic, title: 'Fix the dripping tap' }).id;
  const second = createItem(db, ctx(), { topicId: topic, title: 'Descale the kettle' }).id;
  const thought = captureThought(db, ctx(), { text: 'buy a new tap washer', matchLimit: 0 }).thought.id;
  return { db, start: { area, topic, item, second, thought } };
}

function plain(value: unknown): unknown {
  return value instanceof Uint8Array ? Buffer.from(value).toString('hex') : value;
}

/** Every row of every table but the event log, sorted, as text. */
function rowsOf(db: AtlasDb): Record<string, string[]> {
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'events' ORDER BY name`)
    .all()
    .map((row) => String(row['name']));
  return Object.fromEntries(
    tables.map((table) => [
      table,
      db
        .prepare(`SELECT * FROM "${table}"`)
        .all()
        .map((row) => JSON.stringify(Object.entries(row).map(([key, value]) => [key, plain(value)])))
        .sort(),
    ]),
  );
}

/** The event log without `seq`, which only says where in one log an event sits; the seed's event is each copy's own. */
function eventsOf(db: AtlasDb): Record<string, unknown>[] {
  return db
    .prepare(`SELECT * FROM events WHERE op <> 'seed' ORDER BY seq`)
    .all()
    .map(({ seq: _seq, ...rest }) => rest);
}

/** Runs the same step on two copies built the same way and expects them to end up equal. */
function onTwoCopies<T>(step: (db: AtlasDb, start: Start) => T): [T, T, AtlasDb] {
  const a = build();
  const b = build();
  const results: [T, T] = [step(a.db, a.start), step(b.db, b.start)];
  expect(rowsOf(b.db)).toEqual(rowsOf(a.db));
  expect(eventsOf(b.db)).toEqual(eventsOf(a.db));
  expect(eventsOf(a.db).length).toBeGreaterThan(0);
  return [...results, a.db];
}

const OP = ulid(NOW);
const user = (opId: string, extra: Partial<OperationContext> = {}): OperationContext => ({ actor: 'user', now: NOW, opId, ...extra });

describe('the same operation id and time give the same rows and events on two copies', () => {
  test('createItem', () => {
    const [a, b, db] = onTwoCopies((db, s) => createItem(db, user(OP), { topicId: s.topic, title: 'Replace the brush' }));
    expect(a.id).toBe(b.id);
    expect(a.id).toBe(createIdFactory(OP, 'rows')());
    expect(listEvents(db, { opId: OP }).map((event) => event.id)).toEqual([createIdFactory(OP, 'events')()]);
  });

  test('resolveAsRelated, which creates an item and two links', () => {
    const [a] = onTwoCopies((db, s) => resolveAsRelated(db, user(OP), { thoughtId: s.thought, relatedNodeId: s.item }));
    const rows = createIdFactory(OP, 'rows');
    expect(a.node.id).toBe(rows());
  });

  test('createArea with starter topics', () => {
    const [a, , db] = onTwoCopies((db) => createArea(db, user(OP), { title: 'Volunteering', areaKind: 'role', starterTopics: true }));
    const rows = createIdFactory(OP, 'rows');
    expect(a.id).toBe(rows());
    const topics = db.prepare(`SELECT id FROM nodes WHERE parent_id = ? ORDER BY position`).all(a.id).map((row) => row['id']);
    expect(topics).toEqual(Array.from({ length: 6 }, () => rows()));
  });

  test('createPeriod, which creates the period and its list', () => {
    const [a] = onTwoCopies((db) => createPeriod(db, user(OP), { title: 'August', startDate: '2025-08-01', endDate: '2025-08-31' }));
    expect(a.id).toBe(createIdFactory(OP, 'rows')());
  });

  test('promoteTopic, which creates the General topic', () => {
    const [a, b] = onTwoCopies((db, s) => promoteTopic(db, user(OP), { topicId: s.topic }));
    expect(a.generalTopic?.id).toBe(b.generalTopic?.id);
    expect(a.generalTopic?.id).toBe(createIdFactory(OP, 'rows')());
  });

  test('startBatch and a batch of two operations; undoing the batch too', () => {
    const batchOp = ulid(NOW);
    const [first, second] = [ulid(NOW), ulid(NOW)];
    const undo = ulid(NOW);
    const [a, b] = onTwoCopies((db, s) => {
      const batch = startBatch(db, { actor: 'user', summary: 'Tidy the kitchen', now: NOW, opId: batchOp });
      const made = createItem(db, user(first, { batchId: batch.id }), { topicId: s.topic, title: 'Clear the counter' });
      renameNode(db, user(second, { batchId: batch.id }), { nodeId: s.item, title: 'Fix the tap' });
      undoBatch(db, user(undo), batch.id);
      return { batch: batch.id, made: made.id };
    });
    expect(a).toEqual(b);
    expect(a.batch).toBe(createIdFactory(batchOp, 'rows')());
  });
});

describe('ids follow the operation id, not the time', () => {
  test('a server that runs the operation at its own time writes the same ids', () => {
    const device = build();
    const server = build();
    const later = new Date(NOW.getTime() + 60_000);
    const onDevice = createItem(device.db, user(OP), { topicId: device.start.topic, title: 'Replace the brush' });
    const onServer = createItem(server.db, user(OP, { now: later }), { topicId: server.start.topic, title: 'Replace the brush' });
    expect(onServer.id).toBe(onDevice.id);
    expect(listEvents(server.db, { opId: OP }).map((event) => event.id)).toEqual(
      listEvents(device.db, { opId: OP }).map((event) => event.id),
    );
  });
});

describe('an operation id is applied once', () => {
  test('a second run with the same id is refused, and writes nothing', () => {
    const { db, start } = build();
    createItem(db, user(OP), { topicId: start.topic, title: 'Replace the brush' });
    const events = listEvents(db).length;
    expect(ruleCode(() => createItem(db, user(OP), { topicId: start.topic, title: 'Replace the brush' }))).toBe(
      'duplicate_operation',
    );
    expect(ruleCode(() => renameNode(db, user(OP), { nodeId: start.item, title: 'Anything' }))).toBe('duplicate_operation');
    expect(ruleCode(() => startBatch(db, { actor: 'user', summary: 'Again', now: NOW, opId: OP }))).toBe('duplicate_operation');
    expect(ruleCode(() => undoOperation(db, user(OP), OP))).toBe('duplicate_operation');
    expect(listEvents(db)).toHaveLength(events);
  });

  test('without an operation id, the id is random and every run is its own', () => {
    const { db, start } = build();
    const a = createItem(db, { actor: 'user', now: NOW }, { topicId: start.topic, title: 'Replace the brush' });
    const b = createItem(db, { actor: 'user', now: NOW }, { topicId: start.topic, title: 'Replace the brush' });
    expect(a.id).not.toBe(b.id);
    const [opA, opB] = [a.id, b.id].map((id) => listEvents(db, { entityId: id })[0]?.opId);
    expect(opA).not.toBe(opB);
  });
});

describe('different operation ids in the same millisecond', () => {
  test('never hand out the same id', () => {
    const { db, start } = build();
    const made: string[] = [];
    for (let i = 0; i < 150; i++) {
      made.push(createItem(db, user(ulid(NOW)), { topicId: start.topic, title: `Shelf ${i}` }).id);
      const thought = captureThought(db, user(ulid(NOW)), { text: `idea ${i}`, matchLimit: 0 }).thought.id;
      made.push(thought, resolveAsRelated(db, user(ulid(NOW)), { thoughtId: thought, relatedNodeId: start.item }).node.id);
    }
    expect(new Set(made).size).toBe(made.length);
    const ids = selectRow(db, `SELECT count(*) AS n, count(DISTINCT id) AS d FROM events`);
    expect(ids?.['n']).toBe(ids?.['d']);
  });
});

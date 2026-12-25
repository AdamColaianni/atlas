import {
  currentSchemaVersion,
  exportSnapshot,
  findScrubTargets,
  getLastSeq,
  importSnapshot,
  listDropped,
  listInbox,
  listLists,
  search,
  listPending,
  PROTOCOL_VERSION,
  recordDroppedOperation,
  scrubTargetRef,
  ulid,
  type AtlasDb,
  type DroppedChange,
} from '@atlas/core';
import { afterEach, describe, expect, test } from 'vitest';
import { SyncClient } from './client.js';
import { FacadeClient } from './facade-client.js';
import { serveFacade } from './facade.js';
import { MemoryTransport } from './memory.js';
import { FakeTimers, closeAll, device, type TestDevice } from './test/harness.js';
import { TestServer, settle, syncedState } from './test/server.js';

/**
 * Dropped changes (U9): the row a device keeps when the server drops an
 * operation the device had already shown as made, and the user would notice.
 * Made-up data throughout.
 */

let server: TestServer;
let devices: TestDevice[] = [];
const extra: SyncClient[] = [];

afterEach(() => {
  for (const engine of extra.splice(0)) engine.stop();
  closeAll(server, devices);
});

/** The whole of March 2026, which holds every instant the test server's clock gives. */
const RANGE = { from: '2026-03-01', to: '2026-03-31' };

async function pair(): Promise<{ laptop: TestDevice; phone: TestDevice }> {
  server = new TestServer();
  const laptop = device(server, 'laptop', { kind: 'desktop' });
  const phone = device(server, 'phone');
  devices = [laptop, phone];
  for (const d of devices) {
    d.engine.start();
    await settle(d.transport);
    expect(d.engine.getState().status).toBe('live');
  }
  return { laptop, phone };
}

async function both(...order: TestDevice[]): Promise<void> {
  for (const d of order) await settle(d.transport);
  await settle(...order.map((d) => d.transport));
}

function dropped(d: TestDevice, options: Parameters<typeof listDropped>[2] = {}): DroppedChange[] {
  return listDropped(d.db, RANGE, { now: server.now(), ...options });
}

function selectRows(db: AtlasDb, sql: string, params: Record<string, string> = {}): Record<string, unknown>[] {
  return db.prepare(sql).all(params) as Record<string, unknown>[];
}

function stored(db: AtlasDb): number {
  return selectRows(db, `SELECT op_id FROM sync_dropped`).length;
}

function expectSame(a: AtlasDb, b: AtlasDb): void {
  const expected = syncedState(a);
  const actual = syncedState(b);
  for (const table of Object.keys(expected)) expect(actual[table], table).toEqual(expected[table]);
}

/** A boat area with two topics and one item in the first, known to both devices. */
async function boat(laptop: TestDevice, phone: TestDevice): Promise<{ area: string; todos: string; later: string; item: string }> {
  const area = laptop.engine.run('createArea', { title: 'Boat', areaKind: 'asset' }).id;
  const todos = laptop.engine.run('createTopic', { areaId: area, title: 'Upkeep' }).id;
  const later = laptop.engine.run('createTopic', { areaId: area, title: 'Later' }).id;
  const item = laptop.engine.run('createItem', { topicId: todos, title: 'Varnish refresh' }).id;
  await both(laptop, phone);
  return { area, todos, later, item };
}

describe('a move the server dropped', () => {
  test('the phone emptied the topic out of the trash first: the laptop keeps one row, naming the item and the phone', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    phone.engine.run('trashNode', { nodeId: c.later });
    phone.engine.run('emptyTrash', { nodeIds: [c.later] });
    const opId = ulid();
    laptop.engine.run('moveNode', { nodeId: c.item, parentId: c.later }, { opId });
    // The laptop shows the move as made, and nothing is recorded yet.
    expect(selectRows(laptop.db, `SELECT parent_id FROM nodes WHERE id = :id`, { id: c.item })[0]?.['parent_id']).toBe(c.later);
    expect(stored(laptop.db)).toBe(0);

    await both(phone, laptop);
    expect(laptop.pending()).toBe(0);
    expectSame(server.db, laptop.db);
    expectSame(server.db, phone.db);
    const rows = dropped(laptop);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      opId,
      operation: 'moveNode',
      code: 'not_found',
      actor: 'user',
      target: { kind: 'node', id: c.item },
      title: 'Varnish refresh',
      address: 'Boat › Upkeep › Varnish refresh',
      by: { device: { id: phone.id, name: 'phone' }, actor: 'user', thisDevice: false },
    });
    expect(rows[0]?.date).toBe('2026-03-02');
    expect(rows[0]!.madeAt <= rows[0]!.at).toBe(true);
    // The phone made no change that was dropped, and the server keeps no such rows at all.
    expect(stored(phone.db)).toBe(0);
    expect(stored(server.db)).toBe(0);
    // The change notice names the answered operation, which is how a screen knows to read again.
    expect(laptop.notices.some((notice) => notice.answered.includes(opId))).toBe(true);
    // Nothing went to the Inbox for it: a move carries no typed text.
    expect(listInbox(laptop.db)).toEqual([]);
    // Outside the range, nothing.
    expect(listDropped(laptop.db, { from: '2026-03-03', to: '2026-03-31' })).toEqual([]);
  });

  test('the other order of arrival: the laptop is first, its move stands, and nothing is recorded', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    phone.engine.run('trashNode', { nodeId: c.later });
    phone.engine.run('emptyTrash', { nodeIds: [c.later] });
    laptop.engine.run('moveNode', { nodeId: c.item, parentId: c.later });
    await both(laptop, phone);
    expect(laptop.pending()).toBe(0);
    expect(phone.pending()).toBe(0);
    expectSame(server.db, laptop.db);
    expectSame(server.db, phone.db);
    expect(stored(laptop.db)).toBe(0);
    // What the phone lost, if anything, is the phone's to record; the laptop's move was not dropped.
    for (const row of dropped(phone)) expect(row.operation).not.toBe('moveNode');
  });

  test('the row is still there after the app starts again', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    phone.engine.run('trashNode', { nodeId: c.later });
    phone.engine.run('emptyTrash', { nodeIds: [c.later] });
    laptop.engine.run('moveNode', { nodeId: c.item, parentId: c.later });
    await both(phone, laptop);
    laptop.restart().start();
    await settle(laptop.transport);
    expect(dropped(laptop).map((row) => row.operation)).toEqual(['moveNode']);
  });
});

describe('an undo the server refused', () => {
  test('the phone renamed it again first: the undo is recorded with the title the thing had', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const renameId = ulid();
    laptop.engine.run('renameNode', { nodeId: c.item, title: 'Varnish and brush' }, { opId: renameId });
    await both(laptop, phone);
    phone.engine.run('renameNode', { nodeId: c.item, title: 'Full service' });
    const undoId = ulid();
    laptop.engine.run('undoOperation', { opId: renameId }, { opId: undoId });
    await both(phone, laptop);
    expectSame(server.db, laptop.db);
    const rows = dropped(laptop);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      opId: undoId,
      operation: 'undoOperation',
      code: 'undo_conflict',
      target: { kind: 'operation', id: renameId },
      // The phone's rename reached the laptop before the answer did, so the row names the thing as the laptop shows it.
      title: 'Full service',
      address: null,
      by: { device: { id: phone.id, name: 'phone' }, actor: 'user' },
    });
  });

  test('the other order: the undo arrives first and stands, so nothing is recorded on the laptop', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const renameId = ulid();
    laptop.engine.run('renameNode', { nodeId: c.item, title: 'Varnish and brush' }, { opId: renameId });
    await both(laptop, phone);
    phone.engine.run('renameNode', { nodeId: c.item, title: 'Full service' });
    laptop.engine.run('undoOperation', { opId: renameId });
    await both(laptop, phone);
    expectSame(server.db, laptop.db);
    expectSame(server.db, phone.db);
    expect(stored(laptop.db)).toBe(0);
  });
});

describe('drops the user would not notice', () => {
  test('marked done on both devices: the second is dropped, the thing is done all the same, and nothing is recorded', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    phone.engine.run('markDone', { nodeId: c.item });
    const opId = ulid();
    laptop.engine.run('markDone', { nodeId: c.item }, { opId });
    await both(phone, laptop);
    expect(selectRows(server.db, `SELECT outcome, code FROM sync_ops WHERE op_id = :id`, { id: opId })[0]).toMatchObject({
      outcome: 'dropped',
    });
    expect(selectRows(laptop.db, `SELECT status FROM nodes WHERE id = :id`, { id: c.item })[0]?.['status']).toBe('done');
    expect(stored(laptop.db)).toBe(0);
    expect(stored(phone.db)).toBe(0);
  });

  test('trashed on both devices: nothing is recorded', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    phone.engine.run('trashNode', { nodeId: c.item });
    laptop.engine.run('trashNode', { nodeId: c.item });
    await both(phone, laptop);
    expectSame(server.db, laptop.db);
    expect(stored(laptop.db)).toBe(0);
  });
});

/**
 * What both devices asked for alike. Each is run on the phone first, so the
 * laptop's is the one the server drops, and nothing was lost by it.
 */
describe('the same thing asked for on both devices', () => {
  type Run = (d: TestDevice) => void;
  type Made = Awaited<ReturnType<typeof boat>> & { other: string; list: string; link: string; step: string };
  const CASES: Record<string, (made: Made) => Run | { there: Run; here: Run }> = {
    'a link with the same label': (m) => (d) =>
      void d.engine.run('addLink', { fromNode: m.item, toKind: 'url', toRef: 'https://shop.example.test', label: 'The shop' }),
    'a link with no label': (m) => (d) => void d.engine.run('addLink', { fromNode: m.item, toKind: 'node', toRef: m.other }),
    'related, with the same label': (m) => (d) => void d.engine.run('linkRelated', { nodeId: m.item, otherId: m.other, label: 'one trip' }),
    'put on Do next': (m) => (d) => void d.engine.run('addToDoNext', { nodeId: m.item }),
    'taken off a list': (m) => (d) => void d.engine.run('removeListEntry', { listId: m.list, nodeId: m.other }),
    'a link removed': (m) => (d) => void d.engine.run('removeLink', { linkId: m.link }),
    'a topic promoted': (m) => (d) => void d.engine.run('promoteTopic', { topicId: m.later }),
    'two things merged': (m) => (d) => void d.engine.run('mergeNodes', { loserId: m.other, survivorId: m.item }),
    'shorthand removed': () => (d) => void d.engine.run('removeAlias', { term: 'oc', expansion: 'varnish refresh' }),
    'trashed here, and already emptied out of the trash there': (m) => ({
      there: (d) => {
        d.engine.run('trashNode', { nodeId: m.item });
        d.engine.run('emptyTrash', { nodeIds: [m.item] });
      },
      here: (d) => void d.engine.run('trashNode', { nodeId: m.item }),
    }),
    'a step removed here, and its item already emptied out of the trash there': (m) => ({
      there: (d) => {
        d.engine.run('trashNode', { nodeId: m.item });
        d.engine.run('emptyTrash', { nodeIds: [m.item] });
      },
      here: (d) => void d.engine.run('removeStep', { stepId: m.step }),
    }),
  };

  async function made(): Promise<{ laptop: TestDevice; phone: TestDevice; m: Made }> {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const other = laptop.engine.run('createItem', { topicId: c.todos, title: 'Fender ropes' }).id;
    const list = laptop.engine.run('createList', { title: 'Errands', nodeIds: [other] }).id;
    const link = laptop.engine.run('addLink', { fromNode: other, toKind: 'url', toRef: 'https://parts.example.test' }).id;
    const step = laptop.engine.run('addStep', { itemId: c.item, title: 'Clean the scraper' }).id;
    laptop.engine.run('addAlias', { term: 'oc', expansion: 'varnish refresh' });
    await both(laptop, phone);
    return { laptop, phone, m: { ...c, other, list, link, step } };
  }

  for (const [what, build] of Object.entries(CASES)) {
    test(`${what}: dropped, and nothing is recorded`, async () => {
      const { laptop, phone, m } = await made();
      const run = build(m);
      const { there, here } = typeof run === 'function' ? { there: run, here: run } : run;
      there(phone);
      here(laptop);
      await both(phone, laptop);
      expect(laptop.pending()).toBe(0);
      expectSame(server.db, laptop.db);
      const answers = selectRows(server.db, `SELECT outcome FROM sync_ops WHERE outcome = 'dropped'`);
      expect(answers, 'the server did drop it').toHaveLength(1);
      expect(dropped(laptop)).toEqual([]);
      expect(stored(phone.db)).toBe(0);
    });
  }

  test('undone on both devices: a batch and a single change', async () => {
    const { laptop, phone, m } = await made();
    const batch = laptop.engine.run('startBatch', { summary: 'Tidy the boat' }).id;
    laptop.engine.run('renameNode', { nodeId: m.item, title: 'Full service' }, { batchId: batch });
    const opId = ulid();
    laptop.engine.run('renameNode', { nodeId: m.other, title: 'New fenders' }, { opId });
    await both(laptop, phone);
    for (const d of [phone, laptop]) {
      d.engine.run('undoBatch', { batchId: batch });
      d.engine.run('undoOperation', { opId });
    }
    await both(phone, laptop);
    expectSame(server.db, laptop.db);
    expect(selectRows(server.db, `SELECT outcome FROM sync_ops WHERE outcome = 'dropped'`)).toHaveLength(2);
    expect(dropped(laptop)).toEqual([]);
  });

  test('not the same thing after all: done on the phone, so it never went on Do next here, and that is recorded', async () => {
    const { laptop, phone, m } = await made();
    phone.engine.run('markDone', { nodeId: m.other });
    laptop.engine.run('addToDoNext', { nodeId: m.other });
    await both(phone, laptop);
    expect(dropped(laptop).map((row) => [row.operation, row.title])).toEqual([['addToDoNext', 'Fender ropes']]);
  });
});

describe('trashed here, and in the Inbox on the server', () => {
  test('a thing made and trashed here whose creation went to the Inbox is not gone, so its trash is recorded; a step the same', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    phone.engine.run('trashNode', { nodeId: c.later });
    phone.engine.run('emptyTrash', { nodeIds: [c.later] });
    phone.engine.run('trashNode', { nodeId: c.item });
    const madeItem = laptop.engine.run('createItem', { topicId: c.later, title: 'Sand the oars' }).id;
    const madeStep = laptop.engine.run('addStep', { itemId: c.item, title: 'Clean the scraper' }).id;
    laptop.engine.run('trashNode', { nodeId: madeItem });
    laptop.engine.run('removeStep', { stepId: madeStep });
    await both(phone, laptop);
    expectSame(server.db, laptop.db);
    // Both are still there to be dealt with, as thoughts under the ids they were made with.
    expect(listInbox(laptop.db).map((thought) => thought.id).sort()).toEqual([madeItem, madeStep].sort());
    expect(
      dropped(laptop)
        .map((row) => [row.operation, row.target?.id, row.title])
        .sort(),
    ).toEqual([
      ['removeStep', madeStep, null],
      ['trashNode', madeItem, null],
    ]);
  });
});

describe('a record names only what is there', () => {
  test('the thing and the place it was going to were both removed for good: nothing is stored', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    for (const nodeId of [c.item, c.later]) phone.engine.run('trashNode', { nodeId });
    phone.engine.run('emptyTrash', { nodeIds: [c.item, c.later] });
    laptop.engine.run('moveNode', { nodeId: c.item, parentId: c.later });
    laptop.engine.run('setDeadline', { nodeId: c.item, deadline: '2026-04-01' });
    await both(phone, laptop);
    expectSame(server.db, laptop.db);
    expect(stored(laptop.db)).toBe(0);
  });

  test('only the place is gone: the row is about the thing, and nothing in it names the place', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    phone.engine.run('trashNode', { nodeId: c.later });
    phone.engine.run('emptyTrash', { nodeIds: [c.later] });
    laptop.engine.run('moveNode', { nodeId: c.item, parentId: c.later });
    await both(phone, laptop);
    const rows = selectRows(laptop.db, `SELECT * FROM sync_dropped`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ target_id: c.item, title: 'Varnish refresh' });
    expect(JSON.stringify(rows)).not.toContain(c.later);
    // Who it lost to is still known: the phone, which emptied the place.
    expect(dropped(laptop)[0]?.by).toMatchObject({ device: { id: phone.id } });
  });

  test('a snapshot takes the ids of what it no longer holds off a row, and never opens the row to an agent by that', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const hidden = laptop.engine.run('createTopic', { areaId: c.area, title: 'Private', privacy: 'none' }).id;
    await both(laptop, phone);
    laptop.db
      .prepare(
        `INSERT INTO sync_dropped (op_id, name, code, at, made_at, actor, target_kind, target_id, title, refs, agent_readable)
         VALUES (:op_id, 'moveNode', 'not_found', :at, :at, 'agent:claude', 'node', :id, 'Varnish refresh', :refs, 1)`,
      )
      .run({ op_id: ulid(), at: '2026-03-02T15:10:00.000Z', id: c.item, refs: JSON.stringify({ refs: { nodes: [c.item, hidden] }, ids: [c.item, hidden] }) });
    laptop.engine.stop();
    phone.engine.run('trashNode', { nodeId: hidden });
    phone.engine.run('emptyTrash', { nodeIds: [hidden] });
    await settle(phone.transport);
    importSnapshot(laptop.db, JSON.parse(JSON.stringify(exportSnapshot(server.db))));
    const rows = selectRows(laptop.db, `SELECT target_id, title, refs, agent_readable FROM sync_dropped`);
    expect(rows).toEqual([{ target_id: c.item, title: 'Varnish refresh', refs: JSON.stringify({ refs: { nodes: [c.item] }, ids: [c.item] }), agent_readable: 0 }]);
    expect(dropped(laptop, { viewer: 'agent', actor: 'agent:claude' })).toEqual([]);
  });
});

describe("a record's title is the server's", () => {
  test('a rename still on its way is not in it: the title is the one the server holds', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const hand = byHand(laptop);
    const link = hand.live();
    const opId = ulid();
    hand.engine.run('renameNode', { nodeId: c.item, title: 'ZQTYPED the gate code is 4411' });
    hand.engine.run('moveNode', { nodeId: c.item, parentId: c.later }, { opId });
    link.sendToClient({ type: 'result', opId, outcome: 'dropped', code: 'not_found' });
    link.deliverToClient();
    expect(dropped(laptop)).toEqual([expect.objectContaining({ operation: 'moveNode', title: 'Varnish refresh' })]);
    expect(JSON.stringify(selectRows(laptop.db, `SELECT * FROM sync_dropped`))).not.toContain('ZQTYPED');
    // The rename itself is untouched: still shown, still queued.
    expect(selectRows(laptop.db, `SELECT title FROM nodes WHERE id = :id`, { id: c.item })[0]?.['title']).toContain('ZQTYPED');
    expect(listPending(laptop.db)).toHaveLength(1);
  });

  test('the same for an undo, and for a drop recorded while the queue is still on the copy', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const windowId = ulid();
    laptop.engine.run('setDeadline', { nodeId: c.item, deadline: '2026-04-01' }, { opId: windowId });
    await both(laptop, phone);
    const hand = byHand(laptop);
    const link = hand.live();
    const undoId = ulid();
    const moveId = ulid();
    const newId = ulid();
    hand.engine.run('renameNode', { nodeId: c.item, title: 'ZQTYPED new words' });
    hand.engine.run('moveNode', { nodeId: c.item, parentId: c.later }, { opId: moveId });
    const made = hand.engine.run('createItem', { topicId: c.todos, title: 'ZQTYPED brand new' }).id;
    hand.engine.run('setDeadline', { nodeId: made, deadline: '2026-04-02' }, { opId: newId });
    hand.engine.run('undoOperation', { opId: windowId }, { opId: undoId });
    // As the client does before a snapshot replaces the copy, with everything still queued.
    expect(recordDroppedOperation(laptop.db, { opId: moveId, code: 'not_found', at: server.now().toISOString() })).toBe(true);
    expect(recordDroppedOperation(laptop.db, { opId: newId, code: 'not_found', at: server.now().toISOString() })).toBe(true);
    link.sendToClient({ type: 'result', opId: undoId, outcome: 'dropped', code: 'undo_conflict' });
    link.deliverToClient();
    const rows = selectRows(laptop.db, `SELECT name, title FROM sync_dropped ORDER BY name, title`);
    expect(rows).toEqual([
      { name: 'moveNode', title: 'Varnish refresh' },
      // Made here and not yet known to the server: it has no title there.
      { name: 'setDeadline', title: null },
      { name: 'undoOperation', title: 'Varnish refresh' },
    ]);
  });

  test('a title scrubbed in the same message as the answer is not kept from before it', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const { thought } = laptop.engine.run('captureThought', { text: 'ZQSECRET the alarm code', matchLimit: 0 });
    const item = laptop.engine.run('resolveAsNew', { thoughtId: thought.id, as: { kind: 'item', topicId: c.todos } }).node.id;
    await both(laptop, phone);
    laptop.engine.stop();
    const again = laptop.restart();
    again.run('moveNode', { nodeId: item, parentId: c.later });
    phone.engine.run('scrubThought', { thoughtId: thought.id, also: findScrubTargets(phone.db, { thoughtId: thought.id }).map(scrubTargetRef) });
    phone.engine.run('trashNode', { nodeId: c.later });
    phone.engine.run('emptyTrash', { nodeIds: [c.later] });
    await settle(phone.transport);
    again.start();
    await both(laptop, phone);
    expect(selectRows(laptop.db, `SELECT name, title FROM sync_dropped`)).toEqual([{ name: 'moveNode', title: null }]);
    expect(JSON.stringify(selectRows(laptop.db, `SELECT * FROM sync_dropped`))).not.toContain('ZQSECRET');
  });
});

describe('a scrub of something else', () => {
  test('a short thought scrubbed on this device leaves the records of unrelated things', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const ids = [c.item, ...['Sand the oars', 'This is the fender order'].map((title) => laptop.engine.run('createItem', { topicId: c.todos, title }).id)];
    const thoughts = ['x1 e9', 'abcd ch 99', 'my pin is 12345'].map((text) => laptop.engine.run('captureThought', { text, matchLimit: 0 }).thought.id);
    await both(laptop, phone);
    phone.engine.run('trashNode', { nodeId: c.later });
    phone.engine.run('emptyTrash', { nodeIds: [c.later] });
    for (const nodeId of ids) laptop.engine.run('moveNode', { nodeId, parentId: c.later });
    await both(phone, laptop);
    expect(stored(laptop.db)).toBe(3);
    for (const thoughtId of thoughts) laptop.engine.run('scrubThought', { thoughtId });
    expect(stored(laptop.db)).toBe(3);
    await both(laptop, phone);
    expect(dropped(laptop).map((row) => row.title).sort()).toEqual(['Sand the oars', 'This is the fender order', 'Varnish refresh']);
  });
});

/** A device driven by hand: the test plays the server. */
function byHand(d: TestDevice): { engine: SyncClient; transport: MemoryTransport; live(): NonNullable<MemoryTransport['current']> } {
  d.engine.stop();
  const transport = new MemoryTransport();
  const engine = new SyncClient({
    db: d.db,
    transport,
    timers: new FakeTimers(),
    random: () => 0.5,
    clock: () => server.now(),
    fetchSnapshot: () => Promise.resolve(JSON.parse(JSON.stringify(exportSnapshot(server.db)))),
  });
  extra.push(engine);
  engine.start();
  return {
    engine,
    transport,
    live() {
      const link = transport.current;
      if (link === undefined) throw new Error('no link');
      link.open();
      link.sendToClient({
        type: 'welcome',
        protocol: PROTOCOL_VERSION,
        schemaVersion: currentSchemaVersion(d.db),
        deviceId: d.id,
        seq: getLastSeq(d.db),
        timeZone: 'UTC',
      });
      link.sendToClient({ type: 'caught-up', seq: getLastSeq(d.db) });
      link.deliverToClient();
      expect(engine.getState().status).toBe('live');
      return link;
    },
  };
}

describe('the answers themselves', () => {
  test('a repeat answered from the record as dropped is recorded once; the same answer again changes nothing', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const hand = byHand(laptop);
    const link = hand.live();
    const opId = ulid();
    hand.engine.run('moveNode', { nodeId: c.item, parentId: c.later }, { opId });
    link.sendToClient({ type: 'result', opId, outcome: 'duplicate', recorded: 'dropped', code: 'not_found' });
    link.deliverToClient();
    expect(listPending(laptop.db)).toEqual([]);
    const rows = dropped(laptop);
    expect(rows).toHaveLength(1);
    // The server's answer named no one and the log holds no other change: who it lost to is not known.
    expect(rows[0]).toMatchObject({ opId, operation: 'moveNode', code: 'not_found', title: 'Varnish refresh', by: null });
    link.sendToClient({ type: 'result', opId, outcome: 'dropped', code: 'not_found' });
    link.deliverToClient();
    expect(stored(laptop.db)).toBe(1);
  });

  test('a repeat the record says was applied, and a stale edit of a scrubbed place, are not recorded', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const hand = byHand(laptop);
    const link = hand.live();
    const first = ulid();
    hand.engine.run('renameNode', { nodeId: c.item, title: 'Varnish and brush' }, { opId: first });
    link.sendToClient({ type: 'result', opId: first, outcome: 'duplicate', recorded: 'applied' });
    link.deliverToClient();
    const second = ulid();
    hand.engine.run('renameNode', { nodeId: c.item, title: 'Full service' }, { opId: second });
    link.sendToClient({ type: 'result', opId: second, outcome: 'dropped', code: 'scrubbed' });
    link.deliverToClient();
    expect(stored(laptop.db)).toBe(0);
  });

  test('typed text is not kept: a dropped rename keeps the old title, never the new one', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const hand = byHand(laptop);
    const link = hand.live();
    const opId = ulid();
    hand.engine.run('renameNode', { nodeId: c.item, title: 'ZQTYPED new words' }, { opId });
    link.sendToClient({ type: 'result', opId, outcome: 'dropped', code: 'not_found' });
    link.deliverToClient();
    expect(dropped(laptop)[0]).toMatchObject({ operation: 'renameNode', title: 'Varnish refresh' });
    expect(JSON.stringify(selectRows(laptop.db, `SELECT * FROM sync_dropped`))).not.toContain('ZQTYPED');
  });
});

describe('a drop the copy cannot take in place', () => {
  test('a scrub the server dropped: the row is written before the snapshot replaces the copy, with no text in it', async () => {
    const { laptop, phone } = await pair();
    await boat(laptop, phone);
    const { thought } = laptop.engine.run('captureThought', { text: 'ZQWORDS the gate code', matchLimit: 0 });
    await both(laptop, phone);
    const hand = byHand(laptop);
    const link = hand.live();
    const opId = ulid();
    hand.engine.run('scrubThought', { thoughtId: thought.id }, { opId });
    link.sendToClient({ type: 'result', opId, outcome: 'dropped', code: 'not_found' });
    link.deliverToClient();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rows = selectRows(laptop.db, `SELECT * FROM sync_dropped`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ op_id: opId, name: 'scrubThought', code: 'not_found', target_kind: 'thought', target_id: thought.id, title: null });
    expect(JSON.stringify(rows)).not.toContain('ZQWORDS');
  });
});

describe('a scrub or an emptied trash removes the row', () => {
  async function withRow(): Promise<{ laptop: TestDevice; phone: TestDevice; c: Awaited<ReturnType<typeof boat>> }> {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    phone.engine.run('trashNode', { nodeId: c.later });
    phone.engine.run('emptyTrash', { nodeIds: [c.later] });
    laptop.engine.run('moveNode', { nodeId: c.item, parentId: c.later });
    await both(phone, laptop);
    expect(dropped(laptop).map((row) => row.title)).toEqual(['Varnish refresh']);
    return { laptop, phone, c };
  }

  test('the trash emptied on this device', async () => {
    const { laptop, phone, c } = await withRow();
    laptop.engine.run('trashNode', { nodeId: c.item });
    expect(stored(laptop.db)).toBe(1);
    laptop.engine.run('emptyTrash', { nodeIds: [c.item] });
    expect(stored(laptop.db)).toBe(0);
    await both(laptop, phone);
    expect(stored(laptop.db)).toBe(0);
    expectSame(server.db, laptop.db);
  });

  test('the trash emptied on the other device', async () => {
    const { laptop, phone, c } = await withRow();
    phone.engine.run('trashNode', { nodeId: c.item });
    phone.engine.run('emptyTrash', { nodeIds: [c.item] });
    await both(phone, laptop);
    expect(stored(laptop.db)).toBe(0);
    expectSame(server.db, laptop.db);
  });

  test('an emptied trash that takes the topic above it', async () => {
    const { laptop, phone, c } = await withRow();
    phone.engine.run('trashNode', { nodeId: c.todos });
    phone.engine.run('emptyTrash', { nodeIds: [c.todos] });
    await both(phone, laptop);
    expect(stored(laptop.db)).toBe(0);
  });

  test('a scrub on this device, and a scrub arriving from the other', async () => {
    for (const where of ['here', 'there'] as const) {
      const { laptop, phone } = await pair();
      const area = laptop.engine.run('createArea', { title: 'Boat', areaKind: 'asset' }).id;
      const todos = laptop.engine.run('createTopic', { areaId: area, title: 'Upkeep' }).id;
      const later = laptop.engine.run('createTopic', { areaId: area, title: 'Later' }).id;
      // The item's title is the thought's own words, so scrubbing the thought covers the item.
      const { thought } = laptop.engine.run('captureThought', { text: 'call the boatyard about the leak', matchLimit: 0 });
      const filed = laptop.engine.run('resolveAsNew', { thoughtId: thought.id, as: { kind: 'item', topicId: todos } });
      const item = filed.node.id;
      await both(laptop, phone);
      phone.engine.run('trashNode', { nodeId: later });
      phone.engine.run('emptyTrash', { nodeIds: [later] });
      laptop.engine.run('moveNode', { nodeId: item, parentId: later });
      await both(phone, laptop);
      expect(dropped(laptop).map((row) => row.title)).toEqual(['call the boatyard about the leak']);

      const scrubber = where === 'here' ? laptop : phone;
      // The scrub covers the item: the user picked it among the places found holding the words.
      const targets = findScrubTargets(scrubber.db, { thoughtId: thought.id });
      expect(targets.map((target) => ('id' in target ? target.id : null))).toContain(item);
      scrubber.engine.run('scrubThought', { thoughtId: thought.id, also: targets.map(scrubTargetRef) });
      if (where === 'here') expect(stored(laptop.db)).toBe(0);
      await both(scrubber, where === 'here' ? phone : laptop);
      expect(stored(laptop.db), where).toBe(0);
      expect(JSON.stringify(selectRows(laptop.db, `SELECT * FROM sync_dropped`))).not.toContain('rattle');
      closeAll(server, devices);
    }
  });

  test('a snapshot that replaces the copy: a row whose thing is gone goes, and a title the thing no longer has is removed', async () => {
    const { laptop, phone, c } = await withRow();
    const other = laptop.engine.run('createItem', { topicId: c.todos, title: 'Sand the oars' }).id;
    await both(laptop, phone);
    const insert = laptop.db.prepare(
      `INSERT INTO sync_dropped (op_id, name, code, at, made_at, actor, target_kind, target_id, title, refs)
       VALUES (:op_id, 'renameNode', 'not_found', :at, :at, 'user', 'node', :id, :title, :refs)`,
    );
    const at = '2026-03-02T15:10:00.000Z';
    insert.run({ op_id: ulid(), at, id: other, title: 'Sand the oars', refs: JSON.stringify({ refs: { nodes: [other] }, ids: [other] }) });
    expect(stored(laptop.db)).toBe(2);
    // While the laptop is away the phone retitles one thing and empties the other out of the trash.
    laptop.engine.stop();
    phone.engine.run('renameNode', { nodeId: other, title: 'Swap the oars' });
    phone.engine.run('trashNode', { nodeId: c.item });
    phone.engine.run('emptyTrash', { nodeIds: [c.item] });
    await settle(phone.transport);
    importSnapshot(laptop.db, JSON.parse(JSON.stringify(exportSnapshot(server.db))));
    const left = selectRows(laptop.db, `SELECT target_id, title FROM sync_dropped`);
    expect(left).toEqual([{ target_id: other, title: null }]);
  });
});

describe('what an agent reads', () => {
  /** A facade over the laptop, for the user's screens or for a named agent. */
  function facade(laptop: TestDevice, agent: string | null): FacadeClient {
    const listeners = new Set<(message: unknown) => void>();
    const host = serveFacade({
      db: laptop.db,
      engine: laptop.engine,
      clock: () => server.now(),
      ...(agent === null ? { viewer: 'user' as const } : { viewer: 'agent' as const, agent }),
      post: (message) => {
        const copy = JSON.parse(JSON.stringify(message)) as unknown;
        void Promise.resolve().then(() => {
          for (const listener of listeners) listener(copy);
        });
      },
    });
    return new FacadeClient({
      post: (request) => {
        void Promise.resolve().then(() => host.handle(JSON.parse(JSON.stringify(request)) as unknown));
      },
      onMessage: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
  }

  test('its own dropped change on a thing it can read, without who it lost to; never the user\'s, another agent\'s, or one on a hidden thing', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    const second = laptop.engine.run('createItem', { topicId: c.todos, title: 'Fender ropes' }).id;
    const third = laptop.engine.run('createItem', { topicId: c.todos, title: 'Oar pressure' }).id;
    await both(laptop, phone);
    phone.engine.run('trashNode', { nodeId: c.later });
    phone.engine.run('emptyTrash', { nodeIds: [c.later] });
    const mine = ulid();
    laptop.engine.run('moveNode', { nodeId: c.item, parentId: c.later }, { opId: mine, agent: 'claude' });
    laptop.engine.run('moveNode', { nodeId: second, parentId: c.later });
    laptop.engine.run('moveNode', { nodeId: third, parentId: c.later }, { agent: 'other' });
    await both(phone, laptop);
    expect(dropped(laptop).map((row) => row.actor).sort()).toEqual(['agent:claude', 'agent:other', 'user']);

    const agent = facade(laptop, 'claude');
    const seen = await agent.read('listDropped', RANGE);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ opId: mine, actor: 'agent:claude', title: 'Varnish refresh', address: 'Boat › Upkeep › Varnish refresh', by: null });
    // The user's screens get all three, with who each lost to.
    const user = await facade(laptop, null).read('listDropped', RANGE);
    expect(user).toHaveLength(3);
    expect(user.every((row) => row.by?.device?.name === 'phone')).toBe(true);
    // Core's own read gives an agent nothing when no agent is named.
    expect(dropped(laptop, { viewer: 'agent' })).toEqual([]);

    // The user hides the item: the agent's row about it is gone from the agent's read at once, and stays the user's.
    laptop.engine.run('editNode', { nodeId: c.item, privacy: 'none' });
    expect(await agent.read('listDropped', RANGE)).toEqual([]);
    expect(dropped(laptop)).toHaveLength(3);
    // Shown again, the agent reads it again.
    laptop.engine.run('editNode', { nodeId: c.item, privacy: 'any' });
    expect(await agent.read('listDropped', RANGE)).toHaveLength(1);
  });

  test('a change answered while the thing was hidden never shows to the agent, even after the thing is opened again', async () => {
    const { laptop, phone } = await pair();
    const c = await boat(laptop, phone);
    phone.engine.run('trashNode', { nodeId: c.later });
    phone.engine.run('emptyTrash', { nodeIds: [c.later] });
    laptop.engine.run('moveNode', { nodeId: c.item, parentId: c.later }, { agent: 'claude' });
    // The user hides the item before the server's answer comes back.
    laptop.engine.run('editNode', { nodeId: c.item, privacy: 'none' });
    await both(phone, laptop);
    expect(selectRows(laptop.db, `SELECT actor, agent_readable FROM sync_dropped`)).toEqual([{ actor: 'agent:claude', agent_readable: 0 }]);
    const agent = facade(laptop, 'claude');
    expect(await agent.read('listDropped', RANGE)).toEqual([]);
    laptop.engine.run('editNode', { nodeId: c.item, privacy: 'any' });
    expect(await agent.read('listDropped', RANGE)).toEqual([]);
    // The user reads it either way.
    expect(dropped(laptop)).toHaveLength(1);
  });
});

/**
 * The List settings form saves a new name and a new pin as one `pinList`, so
 * a name typed for a list going into a private area never lands on a list
 * agents can read when the other device changed that area first.
 */
describe('a new name saved with a pin to a private area the other device changed first', () => {
  const SECRET = 'SECRETNAME repairs';
  type Ids = { boat: string; house: string; list: string };
  const others: Record<string, { other: (phone: TestDevice, x: Ids) => void; pinned: 'boat' | 'house' | null; kept: boolean }> = {
    'area trashed': { other: (p, x) => void p.engine.run('trashNode', { nodeId: x.boat }), pinned: 'boat', kept: false },
    'area removed': {
      other: (p, x) => {
        p.engine.run('trashNode', { nodeId: x.boat });
        p.engine.run('emptyTrash', { nodeIds: [x.boat] });
      },
      pinned: null,
      kept: true,
    },
    'area made a topic in an open area': { other: (p, x) => void p.engine.run('demoteArea', { areaId: x.boat, intoAreaId: x.house }), pinned: null, kept: true },
    'area merged into another': { other: (p, x) => void p.engine.run('mergeNodes', { loserId: x.boat, survivorId: x.house }), pinned: 'house', kept: false },
    'area archived': { other: (p, x) => void p.engine.run('archiveNode', { nodeId: x.boat }), pinned: 'boat', kept: false },
  };

  for (const [name, { other, pinned, kept }] of Object.entries(others)) {
    test(name, async () => {
      const { laptop, phone } = await pair();
      const boat = laptop.engine.run('createArea', { title: 'Boat', areaKind: 'asset', privacy: 'none' }).id;
      const house = laptop.engine.run('createArea', { title: 'House', areaKind: 'area' }).id;
      const topic = laptop.engine.run('createTopic', { areaId: house, title: 'Around the house' }).id;
      const item = laptop.engine.run('createItem', { topicId: topic, title: 'Book the plumber' }).id;
      const list = laptop.engine.run('createList', { title: 'Errands', nodeIds: [item] }).id;
      await both(laptop, phone);
      other(phone, { boat, house, list });
      laptop.engine.run('pinList', { listId: list, areaId: boat, title: SECRET });
      await both(phone, laptop);

      expect(laptop.pending()).toBe(0);
      expectSame(server.db, laptop.db);
      expectSame(server.db, phone.db);
      const row = listLists(server.db, { includeArchived: true }).find((entry) => entry.id === list);
      // The name and the pin went together, or neither did.
      expect(row).toMatchObject(kept ? { title: 'Errands', areaId: null } : { title: SECRET, areaId: pinned === 'boat' ? boat : house });
      // An agent never reads the name: not on a list, not in the Inbox, not by searching.
      for (const db of [server.db, laptop.db, phone.db]) {
        expect(JSON.stringify(listLists(db, { includeArchived: true, viewer: 'agent' }))).not.toContain('SECRETNAME');
        expect(JSON.stringify(listInbox(db, { viewer: 'agent' }))).not.toContain('SECRETNAME');
        expect(search(db, { query: 'SECRETNAME' }, { viewer: 'agent' })).toEqual([]);
      }
      // Where it could not be applied, what was typed is in the Inbox on every copy, private, with a note.
      const inbox = listInbox(laptop.db).filter((thought) => thought.text === SECRET);
      expect(inbox.map((thought) => thought.privacy)).toEqual(kept ? ['none'] : []);
      if (kept) expect(inbox[0]?.note).toContain('A new name and place for the list');
    });
  }
});

import {
  RuleError,
  closeDatabase,
  fallbackTimeZone,
  findSyncOp,
  getDeviceId,
  getLastSeq,
  getServerTimeZone,
  listInbox,
  listPending,
  openDatabase,
  type AtlasDb,
} from '@atlas/core';
import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncClient, SyncClientError } from './client.js';
import { MemoryTransport } from './memory.js';
import { FakeTimers, closeAll, device, untilLive, type TestDevice } from './test/harness.js';
import { START, TestServer, pump, settle, syncedState } from './test/server.js';

let server: TestServer;
let devices: TestDevice[] = [];

function world(options: ConstructorParameters<typeof TestServer>[0] = {}): TestServer {
  server = new TestServer(options);
  devices = [];
  return server;
}

function add(name: string, options: Parameters<typeof device>[2] = {}): TestDevice {
  const made = device(server, name, options);
  devices.push(made);
  return made;
}

afterEach(() => {
  closeAll(server, devices);
});

function rowId(db: AtlasDb, sql: string): string {
  const row = db.prepare(sql).get();
  if (!row) throw new Error(`No row for ${sql}`);
  return String(row['id']);
}

/** Brings a device to live: the first sync by snapshot, then catch-up. */
async function connect(d: TestDevice): Promise<void> {
  d.engine.start();
  await settle(d.transport);
  expect(d.engine.getState().status).toBe('live');
}

function expectSame(...dbs: AtlasDb[]): void {
  const [first, ...rest] = dbs;
  if (first === undefined) return;
  const expected = syncedState(first);
  for (const db of rest) {
    const actual = syncedState(db);
    for (const table of Object.keys(expected)) expect(actual[table], table).toEqual(expected[table]);
  }
}

describe('first sync', () => {
  test('a copy that never synced takes a snapshot, then catches up and goes live', async () => {
    world();
    server.runDirect('createArea', { title: 'Garden', areaKind: 'area' });
    const phone = add('phone');
    expect(() => phone.engine.run('captureThought', { text: 'too early' })).toThrow(SyncClientError);
    await connect(phone);
    expect(phone.fetches).toBe(1);
    expect(getDeviceId(phone.db)).toBe(phone.id);
    expect(getServerTimeZone(phone.db)).toBe('America/Sao_Paulo');
    expect(getLastSeq(phone.db)).toBeGreaterThan(0);
    expectSame(server.db, phone.db);
    expect(phone.notices.some((n) => n.source === 'snapshot' && n.everything)).toBe(true);
  });

  test('hello carries no token: it travels in the opening request\'s header only', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    expect(phone.transport.links[0]?.headers).toEqual({ authorization: `Bearer ${phone.token}` });
    expect(Object.keys(phone.transport.links[0]?.sent[0] as object).sort()).toEqual(['lastSeq', 'protocol', 'schemaVersion', 'type']);
    expect(JSON.stringify(phone.transport.links.flatMap((link) => link.sent))).not.toContain(phone.token);
  });
});

describe('offline, then online', () => {
  test('an operation made offline goes out on connect, and both sides end equal', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    phone.engine.stop();
    const { thought } = phone.engine.run('captureThought', { text: 'buy seed potatoes', matchLimit: 0 });
    expect(thought.text).toBe('buy seed potatoes');
    expect(phone.engine.getState()).toMatchObject({ status: 'offline', pending: 1 });
    const local = phone.notices.at(-1);
    expect(local).toMatchObject({ source: 'local', changed: [{ entity: 'thoughts', entityId: thought.id }] });
    await connect(phone);
    expect(phone.engine.getState().pending).toBe(0);
    expect(listInbox(server.db).map((t) => t.text)).toContain('buy seed potatoes');
    expectSame(server.db, phone.db);
  });

  test.each([
    ['phone', 'laptop'],
    ['laptop', 'phone'],
  ] as const)('two devices with offline changes, %s connecting first, end identical to the server', async (...order) => {
    {
      world();
      const phone = add('phone');
      const laptop = add('laptop', { kind: 'desktop' });
      await connect(phone);
      await connect(laptop);
      phone.engine.stop();
      laptop.engine.stop();
      const area = phone.engine.run('createArea', { title: 'House', areaKind: 'area' });
      const topic = phone.engine.run('createTopic', { areaId: area.id, title: 'Repairs' });
      phone.engine.run('createItem', { topicId: topic.id, title: 'Fix the gate' });
      laptop.engine.run('captureThought', { text: 'call the plumber', matchLimit: 0 });
      laptop.engine.run('createArea', { title: 'Work', areaKind: 'area' });
      const first = order[0] === 'phone' ? phone : laptop;
      const second = order[0] === 'phone' ? laptop : phone;
      await connect(first);
      await connect(second);
      await settle(phone.transport, laptop.transport);
      expect(phone.pending() + laptop.pending()).toBe(0);
      expectSame(server.db, phone.db, laptop.db);
    }
  });
});

describe('live', () => {
  test('an edit on one device appears on the other while both are live', async () => {
    world();
    const phone = add('phone');
    const laptop = add('laptop', { kind: 'desktop' });
    await connect(phone);
    await connect(laptop);
    const area = laptop.engine.run('createArea', { title: 'Garden', areaKind: 'area' });
    laptop.notices.length = 0;
    phone.notices.length = 0;
    pump(phone.transport, laptop.transport);
    expect(phone.notices.some((n) => n.source === 'server' && n.changed.some((c) => c.entityId === area.id))).toBe(true);
    expect(rowId(phone.db, `SELECT id FROM nodes WHERE title = 'Garden'`)).toBe(area.id);
    expectSame(server.db, phone.db, laptop.db);
  });

  test('the fast path: the sender takes its own events by renumbering them', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    phone.notices.length = 0;
    phone.engine.run('captureThought', { text: 'oil the hinges', matchLimit: 0 });
    pump(phone.transport);
    const fromServer = phone.notices.filter((n) => n.source === 'server');
    expect(fromServer[0]).toMatchObject({ fastPath: true, changed: [] });
    expect(phone.engine.getState().pending).toBe(0);
    expectSame(server.db, phone.db);
  });

  test('an operation made during catch-up is sent once, after caught-up, in order', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    phone.engine.stop();
    phone.engine.run('captureThought', { text: 'first', matchLimit: 0 });
    for (let i = 0; i < 5; i++) server.runDirect('captureThought', { text: `server ${i}`, matchLimit: 0 });
    phone.engine.start();
    const link = phone.transport.current;
    if (!link) throw new Error('no link');
    link.open();
    link.deliverToServer();
    // welcome and one commit: catching up
    link.deliverToClient(2);
    expect(phone.engine.getState().status).toBe('catching-up');
    phone.engine.run('captureThought', { text: 'second', matchLimit: 0 });
    expect(link.sent.filter((m) => (m as { type: string }).type === 'op')).toHaveLength(0);
    pump(phone.transport);
    const ops = link.sent.filter((m) => (m as { type: string }).type === 'op') as { input: { text: string } }[];
    expect(ops.map((m) => m.input.text)).toEqual(['first', 'second']);
    expect(phone.pending()).toBe(0);
    expectSame(server.db, phone.db);
  });
});

describe('restart', () => {
  test('a new engine on a copy with a queue resumes and sends it', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    phone.engine.stop();
    phone.engine.run('captureThought', { text: 'one', matchLimit: 0 });
    phone.engine.run('captureThought', { text: 'two', matchLimit: 0 });
    const engine = phone.restart();
    expect(engine.getState()).toMatchObject({ status: 'offline', pending: 2 });
    await connect(phone);
    expect(phone.fetches).toBe(1);
    expect(listPending(phone.db)).toEqual([]);
    expectSame(server.db, phone.db);
  });

  test('a copy opened again from its file keeps its identity, its queue, and its time zone', async () => {
    world();
    const dir = mkdtempSync(join(tmpdir(), 'atlas-sync-'));
    try {
      const path = join(dir, 'copy.db');
      const { token } = server.addDevice('laptop', 'desktop');
      const transport = server.transport(token);
      const open = (): AtlasDb => openDatabase(path, { now: START, timeZone: 'UTC' });
      let db = open();
      const make = (handle: AtlasDb): SyncClient =>
        new SyncClient({ db: handle, transport, timers: new FakeTimers(), clock: () => server.now(), fetchSnapshot: async () => server.snapshot() });
      let engine = make(db);
      engine.start();
      await settle(transport);
      engine.stop();
      engine.run('captureThought', { text: 'written before the restart', matchLimit: 0 });
      closeDatabase(db);
      db = open();
      expect(fallbackTimeZone(db)).toBe('America/Sao_Paulo');
      engine = make(db);
      expect(engine.getState().pending).toBe(1);
      engine.start();
      await settle(transport);
      expect(engine.getState()).toMatchObject({ status: 'live', pending: 0 });
      expect(listInbox(server.db).map((t) => t.text)).toContain('written before the restart');
      expectSame(server.db, db);
      engine.stop();
      closeDatabase(db);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('conflicts', () => {
  test('a new item under a topic the other device trashed is redirected, and the device takes the server result', async () => {
    world();
    const phone = add('phone');
    const laptop = add('laptop', { kind: 'desktop' });
    await connect(phone);
    await connect(laptop);
    const area = laptop.engine.run('createArea', { title: 'Boat', areaKind: 'area' });
    const topic = laptop.engine.run('createTopic', { areaId: area.id, title: 'Oars' });
    await settle(phone.transport, laptop.transport);
    phone.engine.stop();
    phone.engine.run('createItem', { topicId: topic.id, title: 'Sand the oars' });
    laptop.engine.run('trashNode', { nodeId: topic.id });
    pump(laptop.transport);

    // Catch-up first: the trash arrives, and the queued item no longer fits here.
    phone.engine.start();
    const link = phone.transport.current;
    if (!link) throw new Error('no link');
    link.open();
    link.deliverToServer();
    phone.notices.length = 0;
    while (link.toClient.length > 1) link.deliverToClient(1);
    const failing = phone.notices.at(-1)?.failing ?? [];
    expect(failing.map((f) => f.name)).toEqual(['createItem']);
    expect(phone.db.prepare(`SELECT id FROM nodes WHERE title = 'Sand the oars'`).get()).toBeUndefined();

    await settle(phone.transport, laptop.transport);
    const opId = phone.notices.find((n) => n.failing.length > 0)?.failing[0]?.opId ?? '';
    expect(findSyncOp(server.db, opId)?.outcome).toBe('redirected');
    expect(phone.pending()).toBe(0);
    expect(phone.notices.at(-1)?.failing).toEqual([]);
    expect(listInbox(phone.db).some((t) => t.text.includes('Sand the oars'))).toBe(true);
    expectSame(server.db, phone.db, laptop.db);
  });

  test('a scrub queued offline that the server drops (the thought was emptied from the trash) ends equal, with the text gone', async () => {
    world();
    const phone = add('phone');
    const laptop = add('laptop', { kind: 'desktop' });
    await connect(phone);
    await connect(laptop);
    const area = laptop.engine.run('createArea', { title: 'Accounts', areaKind: 'area' });
    const topic = laptop.engine.run('createTopic', { areaId: area.id, title: 'Bank' });
    const item = laptop.engine.run('createItem', { topicId: topic.id, title: 'Card' });
    const { thought } = laptop.engine.run('captureThought', { text: 'pin is 4821', matchLimit: 0 });
    laptop.engine.run('resolveAsSame', { thoughtId: thought.id, nodeId: item.id });
    await settle(phone.transport, laptop.transport);
    phone.engine.stop();
    phone.engine.run('scrubThought', { thoughtId: thought.id });
    laptop.engine.run('trashNode', { nodeId: item.id });
    laptop.engine.run('emptyTrash', {});
    await settle(laptop.transport);
    // Core may answer this by rebuilding the copy from a snapshot, since a
    // dropped scrub's rewrite of the local log cannot be undone; either way
    // the device must end as the server is.
    phone.engine.start();
    await untilLive(phone);
    await settle(phone.transport, laptop.transport);
    expect(phone.engine.getState().status).toBe('live');
    expect(phone.pending()).toBe(0);
    expectSame(server.db, phone.db, laptop.db);
    const everywhere = phone.db.prepare(`SELECT count(*) AS n FROM events WHERE before LIKE '%4821%' OR after LIKE '%4821%'`).get();
    expect(everywhere?.['n']).toBe(0);
  });

  test('a refusal by core is thrown and nothing is queued', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    expect(() => phone.engine.run('renameNode', { nodeId: '01JA0000000000000000000000', title: 'x' })).toThrow(RuleError);
    expect(phone.pending()).toBe(0);
  });

  test('a desktop runs operations for an agent; a phone may not', async () => {
    world();
    const phone = add('phone');
    const laptop = add('laptop', { kind: 'desktop' });
    await connect(phone);
    await connect(laptop);
    laptop.engine.run('captureThought', { text: 'agent idea', matchLimit: 0 }, { agent: 'claude' });
    expect(laptop.transport.current?.sent.at(-1)).toMatchObject({ type: 'op', agent: 'claude' });
    await settle(phone.transport, laptop.transport);
    expect(listInbox(server.db).find((t) => t.text === 'agent idea')?.source).toBe('agent');
    expect(() => phone.engine.run('captureThought', { text: 'nope' }, { agent: 'claude' })).toThrow(/desktop/);
    expect(phone.pending()).toBe(0);
    // The two names the server refuses an agent are refused before anything is queued.
    for (const agent of ['user', 'system', 'User']) expect(() => laptop.engine.run('captureThought', { text: 'nope' }, { agent })).toThrow(/cannot be named/);
    expect(laptop.pending()).toBe(0);
    expectSame(server.db, phone.db, laptop.db);
  });
});

describe('dropped connections', () => {
  test('a drop in the middle of catch-up loses nothing and applies nothing twice', async () => {
    world({ commitBytes: 600 });
    const phone = add('phone');
    await connect(phone);
    phone.engine.stop();
    const mine = phone.engine.run('captureThought', { text: 'mine, made offline', matchLimit: 0 });
    for (let i = 0; i < 20; i++) server.runDirect('captureThought', { text: `from the server ${i}`, matchLimit: 0 });
    phone.engine.start();
    const first = phone.transport.current;
    if (!first) throw new Error('no link');
    first.open();
    first.deliverToServer();
    first.deliverToClient(4);
    expect(phone.engine.getState().status).toBe('catching-up');
    const partial = getLastSeq(phone.db);
    const during = phone.engine.run('captureThought', { text: 'made during catch-up', matchLimit: 0 });
    first.drop();
    expect(phone.engine.getState().status).toBe('offline');
    expect(getLastSeq(phone.db)).toBe(partial);
    phone.timers.runNext();
    await settle(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    // Neither went out on the dropped link (it never reached caught-up); each went once on the next.
    expect(first.sent.filter((m) => (m as { type: string }).type === 'op')).toHaveLength(0);
    expect(server.received).toHaveLength(2);
    expect(new Set(server.received.map((r) => r.opId)).size).toBe(2);
    expect(listInbox(server.db).filter((t) => t.id === mine.thought.id || t.id === during.thought.id)).toHaveLength(2);
    expectSame(server.db, phone.db);
  });

  test('a drop between op and result: the catch-up answers it and it is not sent again', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    phone.engine.run('captureThought', { text: 'sent, never answered', matchLimit: 0 });
    const link = phone.transport.current;
    if (!link) throw new Error('no link');
    link.deliverToServer();
    expect(server.received).toHaveLength(1);
    link.drop();
    expect(phone.pending()).toBe(1);
    phone.timers.runNext();
    await settle(phone.transport);
    expect(server.received).toHaveLength(1);
    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    expectSame(server.db, phone.db);
  });

  test('a drop after the commit and before the result', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    phone.engine.run('captureThought', { text: 'half answered', matchLimit: 0 });
    const link = phone.transport.current;
    if (!link) throw new Error('no link');
    link.deliverToServer();
    link.deliverToClient(1);
    link.drop();
    expect(phone.pending()).toBe(0);
    phone.timers.runNext();
    await settle(phone.transport);
    expect(server.received).toHaveLength(1);
    expectSame(server.db, phone.db);
  });

  test('an operation lost on the way is sent again on the next connection, and applied once', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    phone.engine.run('captureThought', { text: 'lost in flight', matchLimit: 0 });
    phone.transport.current?.drop();
    phone.timers.runNext();
    await settle(phone.transport);
    const sends = phone.transport.links.flatMap((l) => l.sent).filter((m) => (m as { type: string }).type === 'op');
    expect(sends).toHaveLength(2);
    expect(server.received).toHaveLength(1);
    expect(listInbox(server.db).filter((t) => t.text === 'lost in flight')).toHaveLength(1);
    expectSame(server.db, phone.db);
  });

  test('a duplicated result changes nothing', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    const { thought } = phone.engine.run('captureThought', { text: 'answered twice', matchLimit: 0 });
    pump(phone.transport);
    const opId = String(phone.db.prepare(`SELECT op_id FROM events WHERE entity_id = :id`).get({ id: thought.id })?.['op_id']);
    const link = phone.transport.current;
    link?.sendToClient({ type: 'result', opId, outcome: 'applied' });
    link?.sendToClient({ type: 'result', opId, outcome: 'duplicate', recorded: 'applied' });
    pump(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    expectSame(server.db, phone.db);
  });

  test('a message that fails its schema drops the connection and is never applied', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    const before = getLastSeq(phone.db);
    const link = phone.transport.current;
    link?.sendRawToClient(JSON.stringify({ type: 'commit', events: [{ seq: before + 1, bogus: true }] }));
    link?.deliverToClient();
    expect(link?.isEnded).toBe(true);
    expect(phone.engine.getState()).toMatchObject({ status: 'offline', lastError: { code: 'protocol' } });
    expect(getLastSeq(phone.db)).toBe(before);
    phone.timers.runNext();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
  });
});

describe('refusals', () => {
  test('upgrade-needed: stop trying, keep working offline, keep the queue', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    phone.engine.stop();
    phone.engine.run('captureThought', { text: 'waiting for the update', matchLimit: 0 });
    server.options.schemaVersion = 999;
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'needs-update', pending: 1, lastError: { code: 'upgrade-needed' } });
    // Only the slow retry, minutes away, is left.
    expect(phone.timers.pending()).toEqual([450_000]);
    phone.engine.online();
    expect(phone.transport.links.filter((l) => !l.isEnded)).toHaveLength(0);
    phone.engine.run('captureThought', { text: 'still works', matchLimit: 0 });
    expect(phone.pending()).toBe(2);
    delete server.options.schemaVersion;
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    expectSame(server.db, phone.db);
  });

  test('revoked: stop, keep the data and the queue, and say so', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    server.revoke(phone.id);
    pump(phone.transport);
    phone.engine.run('captureThought', { text: 'after the revoke', matchLimit: 0 });
    pump(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'signed-out', pending: 1, lastError: { code: 'revoked' } });
    expect(phone.timers.pending()).toEqual([]);
    expect(listInbox(phone.db).map((t) => t.text)).toContain('after the revoke');
    phone.engine.stop();
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('signed-out');
  });

  describe('a socket that fails to open (the server answers 401 and 429 before the upgrade)', () => {
    /** An engine whose sockets never open, and the answers its `checkAccess` gives, in order. */
    function failing(answers: ({ status: number; code?: string; retryAfterSeconds?: number } | Error)[], withCheck = true) {
      const transport = new MemoryTransport();
      const db = openDatabase(':memory:', { now: START, timeZone: 'UTC' });
      const timers = new FakeTimers();
      let asked = 0;
      const engine = new SyncClient({
        db,
        transport,
        timers,
        random: () => 1,
        fetchSnapshot: async () => [],
        ...(withCheck
          ? {
              checkAccess: () => {
                const answer = answers[Math.min(asked++, answers.length - 1)];
                return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer as { status: number; code?: string; retryAfterSeconds?: number });
              },
            }
          : {}),
      });
      /** The socket being opened fails, and whatever was asked is answered. */
      const fail = async (): Promise<void> => {
        transport.current?.drop();
        await new Promise((resolve) => setTimeout(resolve, 0));
      };
      return { engine, transport, timers, db, fail, asked: () => asked };
    }

    test('a 401 that is not Atlas\'s own (a proxy\'s page, a wrong address) is a failed connection like any other', async () => {
      const d = failing([{ status: 401 }, { status: 401, code: 'forbidden' }, { status: 403, code: 'unauthorized' }]);
      d.engine.start();
      for (const wait of [1000, 2000, 4000]) {
        await d.fail();
        expect(d.engine.getState().status).toBe('offline');
        expect(d.timers.pending()).toEqual([wait]);
        d.timers.advance(wait);
      }
      expect(d.transport.links).toHaveLength(4);
      d.engine.stop();
      closeDatabase(d.db);
    });

    test('401 from the server, with its code unauthorized: the engine stops as signed-out and tries no more', async () => {
      const d = failing([{ status: 401, code: 'unauthorized' }]);
      d.engine.start();
      await d.fail();
      expect(d.engine.getState()).toMatchObject({ status: 'signed-out', lastError: { code: 'unauthorized' } });
      expect(d.timers.pending()).toEqual([]);
      expect(d.transport.links).toHaveLength(1);
      // A new token from the host: `start` tries again.
      d.engine.start();
      expect(d.transport.links).toHaveLength(2);
      closeDatabase(d.db);
    });

    test('429 with Retry-After: the next try waits that long when it is longer than the backoff, and the backoff when it is not', async () => {
      const d = failing([{ status: 429, retryAfterSeconds: 60 }, { status: 429, retryAfterSeconds: 1 }, { status: 429, retryAfterSeconds: 86_400 }, { status: 429 }]);
      d.engine.start();
      await d.fail();
      // The first backoff is 1 second; the server asked for 60.
      expect(d.timers.pending()).toEqual([60_000]);
      expect(d.engine.getState().status).toBe('offline');
      d.timers.advance(59_999);
      expect(d.transport.links).toHaveLength(1);
      d.timers.advance(1);
      expect(d.transport.links).toHaveLength(2);
      await d.fail();
      // The second backoff is 2 seconds; the server asked for 1: the backoff is the floor.
      expect(d.timers.pending()).toEqual([2000]);
      d.timers.advance(2000);
      await d.fail();
      // A day is not believed: five minutes at most.
      expect(d.timers.pending()).toEqual([300_000]);
      d.timers.advance(300_000);
      await d.fail();
      // No Retry-After: the backoff alone.
      expect(d.timers.pending()).toEqual([8000]);
      d.engine.stop();
      closeDatabase(d.db);
    });

    test('any other answer, no answer, or no checkAccess at all leaves the usual backoff', async () => {
      const d = failing([{ status: 200 }, new Error('no network'), { status: 503, retryAfterSeconds: 600 }]);
      d.engine.start();
      for (const wait of [1000, 2000, 4000]) {
        await d.fail();
        expect(d.timers.pending()).toEqual([wait]);
        expect(d.engine.getState().status).toBe('offline');
        d.timers.advance(wait);
      }
      expect(d.asked()).toBe(3);
      d.engine.stop();
      closeDatabase(d.db);
      const plain = failing([{ status: 401, code: 'unauthorized' }], false);
      plain.engine.start();
      await plain.fail();
      expect(plain.timers.pending()).toEqual([1000]);
      expect(plain.asked()).toBe(0);
      plain.engine.stop();
      closeDatabase(plain.db);
    });

    test('a late 401 does not stop a connection that has opened since, and a socket that opened and then dropped asks nothing', async () => {
      world();
      let release: (answer: { status: number; code?: string }) => void = () => undefined;
      let asked = 0;
      const phone = add('phone', { engine: { checkAccess: () => (asked++, new Promise((resolve) => (release = resolve))) } });
      phone.engine.start();
      // The first socket fails before it opens; the question is still out when the next one opens and is welcomed.
      phone.transport.current?.drop();
      phone.timers.runNext();
      await untilLive(phone);
      release({ status: 401, code: 'unauthorized' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(phone.engine.getState().status).toBe('live');
      phone.transport.current?.drop();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(asked).toBe(1);
    });
  });

  test('an unknown token is unauthorized', async () => {
    world();
    const transport = server.transport('atl_nope');
    const db = openDatabase(':memory:', { now: START, timeZone: 'UTC' });
    const timers = new FakeTimers();
    const engine = new SyncClient({ db, transport, timers, fetchSnapshot: async () => server.snapshot() });
    engine.start();
    await settle(transport);
    expect(engine.getState()).toMatchObject({ status: 'signed-out', lastError: { code: 'unauthorized' } });
    expect(timers.pending()).toEqual([]);
    closeDatabase(db);
  });

  test('a copy that belongs to another device stops with an error', async () => {
    world();
    const phone = add('phone');
    await connect(phone);
    phone.engine.stop();
    const other = server.addDevice('tablet');
    const transport = server.transport(other.token);
    const engine = new SyncClient({ db: phone.db, transport, timers: new FakeTimers(), fetchSnapshot: async () => server.snapshot() });
    engine.start();
    await settle(transport);
    expect(engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'wrong_device' } });
    expect(getDeviceId(phone.db)).toBe(phone.id);
  });
});

describe('snapshots', () => {
  test('a diverged copy recovers through a snapshot and keeps its queue', async () => {
    world();
    const phone = add('phone');
    const area = server.runDirect('createArea', { title: 'Shed', areaKind: 'area' });
    expect(area).toBeNull();
    await connect(phone);
    const shed = rowId(phone.db, `SELECT id FROM nodes WHERE title = 'Shed'`);
    phone.engine.stop();
    phone.engine.run('captureThought', { text: 'kept through the snapshot', matchLimit: 0 });
    // Something outside core damaged the copy.
    phone.db.exec(`DELETE FROM nodes WHERE id = '${shed}'`);
    server.runDirect('renameNode', { nodeId: shed, title: 'Big shed' });
    phone.engine.start();
    await untilLive(phone);
    expect(phone.fetches).toBe(2);
    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    expect(phone.notices.filter((n) => n.source === 'snapshot')).toHaveLength(2);
    expect(listInbox(server.db).map((t) => t.text)).toContain('kept through the snapshot');
    expectSame(server.db, phone.db);
  });

  test('the loop guard: a server that always asks for a snapshot stops with an error', async () => {
    world({ alwaysResnapshot: true });
    const phone = add('phone');
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.fetches).toBe(1);
    expect(phone.engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'snapshot_loop' } });
    expect(phone.timers.pending()).toEqual([450_000]);
  });

  test('the loop guard: a fresh snapshot that diverges again at once stops with an error', async () => {
    world();
    server.runDirect('createArea', { title: 'Attic', areaKind: 'area' });
    const attic = rowId(server.db, `SELECT id FROM nodes WHERE title = 'Attic'`);
    const phone = add('phone', {
      fetchSnapshot: async (s) => {
        const lines = s.snapshot();
        s.runDirect('renameNode', { nodeId: attic, title: 'Loft' });
        // A broken snapshot: the row the next event updates is missing.
        const kept = lines.filter((line) => !(line.type === 'row' && line.table === 'nodes' && line.row['id'] === attic));
        const end = kept[kept.length - 1];
        if (end?.type === 'end') kept[kept.length - 1] = { type: 'end', rows: end.rows - 1 };
        return kept;
      },
    });
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.fetches).toBe(1);
    expect(phone.engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'snapshot_loop' } });
  });

  test('a snapshot that fails to arrive is tried again after the backoff', async () => {
    world();
    let fail = true;
    const phone = add('phone', {
      fetchSnapshot: async (s) => {
        if (fail) throw new Error('network down');
        return s.snapshot();
      },
    });
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'offline', lastError: { code: 'snapshot_failed' } });
    fail = false;
    phone.timers.runNext();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
    expectSame(server.db, phone.db);
  });

  test('a snapshot can arrive as a stream of text lines', async () => {
    world();
    const phone = add('phone', {
      fetchSnapshot: (s) =>
        (async function* () {
          for (const line of s.snapshot()) yield `${JSON.stringify(line)}\n`;
        })(),
    });
    await connect(phone);
    expectSame(server.db, phone.db);
  });
});

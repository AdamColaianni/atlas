import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ERASED_NOTICE,
  RuleError,
  closeDatabase,
  createDevice,
  exportSnapshot,
  findLogGaps,
  getLastSeq,
  latestEventSeq,
  listInbox,
  listPending,
  openDatabase,
  openRestore,
  pairDeviceCopy,
  recordSyncOp,
  restoreStatus,
  revokeDevice,
  runOperation,
  serverGate,
  ulid,
  type AtlasDb,
} from '@atlas/core';
import { SyncHub } from '@atlas/server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { SyncClient } from './client.js';
import { FakeTimers, seeded } from './test/harness.js';
import { HubTransport, placesHolding, quiet } from './test/hub-world.js';
import { randomOperation } from './test/operations.js';
import { START, syncedState } from './test/server.js';

/**
 * Restoring the server from a backup (docs/restore.md), end to end: the real
 * hub, real engines, and a server database in a file that is put back to an
 * earlier copy of itself.
 */

interface Device {
  readonly name: string;
  readonly id: string;
  readonly db: AtlasDb;
  readonly timers: FakeTimers;
  transport: HubTransport;
  engine: SyncClient;
  /** Every distinct "status code" the engine has been in, in order. */
  readonly said: string[];
  /** Starts a new engine on the same copy, as an app opened again does. */
  open(): void;
}

let dir: string;
let file: string;
let server: AtlasDb;
let hub: SyncHub;
let devices: Device[];
let time: number;
const now = (): Date => new Date((time += 1000));

function serve(): void {
  server = openDatabase(file, { now: START, timeZone: 'America/Sao_Paulo' });
  hub = new SyncHub(server, { now, commitBytes: 20_000 });
}

/** The server process goes away, with whatever it was in the middle of. */
function kill(): void {
  hub.close();
  closeDatabase(server);
}

function backup(): string {
  const to = join(dir, `backup-${ulid()}.db`);
  server.prepare(`VACUUM INTO :to`).run({ to });
  return to;
}

function putBack(from: string): void {
  kill();
  for (const end of ['-wal', '-shm']) rmSync(file + end, { force: true });
  copyFileSync(from, file);
  serve();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'atlas-restore-'));
  file = join(dir, 'server.db');
  time = START.getTime();
  devices = [];
  serve();
});

afterEach(() => {
  for (const d of devices) {
    d.engine.stop();
    closeDatabase(d.db);
  }
  kill();
  rmSync(dir, { recursive: true, force: true });
});

function connectTo(db: AtlasDb, token: string, timers: FakeTimers, said: string[]): { transport: HubTransport; engine: SyncClient } {
  const transport = new HubTransport({ attach: (...args: Parameters<SyncHub['attach']>) => hub.attach(...args) } as SyncHub, token);
  const engine = new SyncClient({
    db,
    transport,
    timers,
    clock: now,
    random: () => 0.5,
    fetchSnapshot: async () => {
      if (serverGate(server).phase !== 'open') throw new Error('503');
      return JSON.parse(JSON.stringify(exportSnapshot(server))) as unknown[];
    },
  });
  engine.subscribe((state) => {
    const line = state.status === 'error' ? `error ${state.lastError?.code}` : state.status;
    if (said.at(-1) !== line) said.push(line);
  });
  return { transport, engine };
}

function device(name: string, kind: 'desktop' | 'phone', token = createDevice(server, { actor: 'system', now: now() }, { name, kind }).token): Device {
  const db = openDatabase(':memory:', { now: START, timeZone: 'UTC' });
  const timers = new FakeTimers();
  const said: string[] = [];
  const made: Device = {
    name,
    id: token.split('_')[1] ?? '',
    db,
    timers,
    said,
    ...connectTo(db, token, timers, said),
    open() {
      made.engine.stop();
      Object.assign(made, connectTo(db, token, timers, said));
      made.engine.start();
    },
  };
  devices.push(made);
  return made;
}

/** Runs until every given device passes `test`, or fails the test. */
async function until(list: readonly Device[], test: (d: Device) => boolean): Promise<void> {
  for (let round = 0; round < 40; round++) {
    hub.tick();
    await quiet();
    if (list.every(test)) return;
    for (const d of list) if (d.engine.getState().status !== 'live') d.timers.runNext();
    await quiet();
  }
  throw new Error(`Never got there: ${JSON.stringify(list.map((d) => [d.name, d.engine.getState()]))} ${JSON.stringify(restoreStatus(server))}`);
}
const live = (d: Device): boolean => d.engine.getState().status === 'live' && d.engine.getState().pending === 0;
const stoppedWith = (code: string) => (d: Device): boolean => d.engine.getState().status === 'error' && d.engine.getState().lastError?.code === code;
const texts = (db: AtlasDb): string[] => listInbox(db, { viewer: 'user' }).map((thought) => thought.text);
const capture = (d: Device, text: string): void => void d.engine.run('captureThought', { text, matchLimit: 0 });

/** The same rows and the same record, table by table. */
function expectSame(actual: AtlasDb, expected: Record<string, string[]>): void {
  const state = syncedState(actual);
  for (const table of Object.keys(expected)) expect(state[table], table).toEqual(expected[table]);
}

describe('the random test, cut short', () => {
  const orders: [string, string[], string[]][] = [
    ['from the one that holds everything', ['laptop'], ['laptop', 'phone']],
    ['from both, the longer first', ['laptop', 'phone'], ['laptop', 'phone']],
    ['from both, the shorter first', ['phone', 'laptop'], ['phone', 'laptop']],
  ];
  test.each(orders.flatMap((order, i) => [1, 2].map((n) => ({ how: order[0], named: order[1], opened: order[2], seed: 10 * i + n }))))('$how (seed $seed)', async ({ named, opened, seed }) => {
    const next = seeded(seed);
    const phone = device('phone', 'phone');
    const laptop = device('laptop', 'desktop');
    const by = new Map([phone, laptop].map((d) => [d.name, d]));
    for (const d of [phone, laptop]) d.engine.start();
    await until([phone, laptop], live);

    let n = 0;
    const change = (d: Device | null, destructive: boolean): void => {
      const db = d?.db ?? server;
      const made = randomOperation(db, next, n++, destructive);
      try {
        if (d === null) runOperation(server, { actor: 'user', now: now() }, made.name, made.input);
        else d.engine.run(made.name, made.input);
      } catch (error) {
        if (!(error instanceof RuleError)) throw error;
      }
    };
    const run = async (steps: number, among: readonly (Device | null)[], destructive: boolean): Promise<void> => {
      for (let i = 0; i < steps; i++) {
        change(among[Math.floor(next() * among.length)] ?? null, destructive);
        if (next() < 0.05) among[Math.floor(next() * among.length)]?.transport.drop();
        if (next() < 0.2) {
          hub.flush();
          await quiet();
        }
      }
      await until(among.filter((d): d is Device => d !== null), live);
    };
    await run(120, [phone, laptop, null], true);
    const cut = backup();
    const cutSeq = latestEventSeq(server);
    await run(80, [phone, laptop, null], true);
    // The phone stops here; the laptop hears more.
    phone.engine.stop();
    const phoneSeq = getLastSeq(phone.db);
    await run(80, [laptop, null], true);
    laptop.engine.stop();
    const never = syncedState(server);
    const neverSeq = latestEventSeq(server);
    expect(cutSeq).toBeLessThan(phoneSeq);
    expect(phoneSeq).toBeLessThan(neverSeq);

    putBack(cut);
    expect(latestEventSeq(server)).toBe(cutSeq);
    openRestore(server, named, now());
    for (const name of opened) {
      by.get(name)?.open();
      await quiet();
    }
    // The laptop has no queue, so what the server holds now is the restored record and nothing else.
    await until([laptop, phone], live);
    expect(serverGate(server).phase).toBe('open');
    expectSame(server, never);
    expect(findLogGaps(server)).toEqual([]);
    for (const d of [phone, laptop]) expectSame(d.db, never);
    expect(Object.fromEntries(restoreStatus(server)?.devices.map((d) => [d.name, d.gave]) ?? [])['laptop']).toBeGreaterThan(0);
    // Every operation of a device in the record is known as answered.
    expect(
      server.prepare(`SELECT count(*) AS n FROM events WHERE device_id IS NOT NULL AND op_id NOT IN (SELECT op_id FROM sync_ops)`).get()?.['n'],
    ).toBe(0);

    // The same cut again, with both devices holding queues this time.
    phone.engine.stop();
    laptop.engine.stop();
    for (let i = 0; i < 30; i++) change(i % 2 === 0 ? phone : laptop, false);
    capture(phone, 'queued on the phone');
    capture(laptop, 'queued on the laptop');
    putBack(cut);
    openRestore(server, named, now());
    for (const name of opened) by.get(name)?.open();
    await until([laptop, phone], live);
    expect(texts(server)).toEqual(expect.arrayContaining(['queued on the phone', 'queued on the laptop']));
    const after = syncedState(server);
    for (const d of [phone, laptop]) expectSame(d.db, after);
    // The record goes on from the one that was never cut.
    const record = (db: AtlasDb): unknown[] => db.prepare(`SELECT seq, id, op FROM events WHERE seq <= :seq ORDER BY seq`).all({ seq: neverSeq });
    expect(record(server)).toEqual(record(laptop.db));
    expect(latestEventSeq(server)).toBeGreaterThan(neverSeq);
  }, 60_000);
});

describe('what was erased after the backup', () => {
  test('scrubbed text and an emptied trash are gone from the rows, the record, the search, and the file, and never travel', async () => {
    const laptop = device('laptop', 'desktop');
    const phone = device('phone', 'phone');
    laptop.engine.start();
    phone.engine.start();
    await until([laptop, phone], live);
    const secret = 'hunter2-kestrel';
    const binned = 'marmalade-ledger';
    const { thought } = laptop.engine.run('captureThought', { text: secret, matchLimit: 0 });
    const area = laptop.engine.run('createArea', { title: 'Garden', areaKind: 'area' });
    const topic = laptop.engine.run('createTopic', { areaId: area.id, title: 'Beds' });
    const item = laptop.engine.run('createItem', { topicId: topic.id, title: binned });
    laptop.engine.run('addAlias', { term: 'pw', expansion: secret });
    await until([laptop], live);
    // An operation the server could not run and kept, which holds the text too.
    recordSyncOp(server, { opId: ulid(), deviceId: laptop.id, actor: 'user', outcome: 'dropped', code: 'malformed', at: now().toISOString(), name: 'captureThought', input: { text: `about ${secret}` } });
    const cut = backup();
    // After the backup the shorthand is removed and added again, the item renamed, and then all of it erased.
    laptop.engine.run('removeAlias', { term: 'pw', expansion: secret });
    laptop.engine.run('addAlias', { term: 'pw', expansion: secret });
    laptop.engine.run('editThought', { thoughtId: thought.id, text: `${secret} again` });
    laptop.engine.run('renameNode', { nodeId: item.id, title: `${binned} two` });
    laptop.engine.run('trashNode', { nodeId: item.id });
    await until([laptop, phone], live);
    // The phone never hears of the scrub: it still holds the text, and is named all the same.
    phone.engine.stop();
    const told = phone.transport.sent.length;
    const alias = laptop.db.prepare(`SELECT id FROM events WHERE entity = 'aliases' ORDER BY seq LIMIT 1`).get()?.['id'];
    laptop.engine.run('scrubThought', { thoughtId: thought.id, also: [{ kind: 'alias', id: String(alias) }] } as never);
    laptop.engine.run('emptyTrash', {});
    await until([laptop], live);
    for (const text of [secret, binned]) expect(placesHolding(server, text)).toEqual([]);
    const never = syncedState(server);
    laptop.engine.stop();

    putBack(cut);
    expect(placesHolding(server, secret)).toEqual(expect.arrayContaining(['thoughts.text', 'events.after', 'aliases.expansion', 'sync_ops.input']));
    expect(placesHolding(server, binned)).toContain('nodes.title');
    openRestore(server, ['phone', 'laptop'], now());
    const first = phone.transport;
    phone.engine.start();
    laptop.open();
    await until([laptop, phone], live);
    expect(phone.transport).toBe(first);
    expectSame(server, never);
    for (const text of [secret, binned]) {
      expect(placesHolding(server, text)).toEqual([]);
      expect(laptop.transport.sent.join('\n')).not.toContain(text);
      expect(phone.transport.sent.slice(told).join('\n')).not.toContain(text);
    }
    kill();
    const bytes = readFileSync(file).toString('latin1');
    for (const text of [secret, binned]) expect(bytes).not.toContain(text);
    serve();
  });
});

describe('a scrub still in the queue of the device that gives its record', () => {
  test('a place whose wording the server never had is erased whole, the user is told, and it does not come back to the device', async () => {
    const laptop = device('laptop', 'desktop');
    laptop.engine.start();
    await until([laptop], live);
    const secret = 'hunter2-kestrel';
    const area = laptop.engine.run('createArea', { title: 'Garden', areaKind: 'area' });
    const topic = laptop.engine.run('createTopic', { areaId: area.id, title: 'Beds' });
    const item = laptop.engine.run('createItem', { topicId: topic.id, title: `call about ${secret} today` });
    await until([laptop], live);
    const cut = backup();
    // Only the laptop's record holds the thought, and it scrubs it while the server is away.
    const { thought } = laptop.engine.run('captureThought', { text: secret, matchLimit: 0 });
    await until([laptop], live);
    laptop.engine.stop();
    laptop.engine.run('scrubThought', { thoughtId: thought.id, also: [{ kind: 'node_title', id: item.id }] });
    expect(placesHolding(laptop.db, secret)).toEqual([]);

    putBack(cut);
    expect(placesHolding(server, secret)).toContain('nodes.title');
    openRestore(server, ['laptop'], now());
    laptop.open();
    await until([laptop], live);
    for (const db of [server, laptop.db]) {
      expect(placesHolding(db, secret)).toEqual([]);
      expect(db.prepare(`SELECT title FROM nodes WHERE id = :id`).get({ id: item.id })?.['title']).toBe('[scrubbed]');
      expect(db.prepare(`SELECT count(*) AS n FROM events WHERE entity = 'scrubs'`).get()?.['n']).toBe(1);
    }
    expect(server.prepare(`SELECT text, privacy, note_about FROM thoughts WHERE id <> :id`).all({ id: thought.id })).toEqual([{ text: ERASED_NOTICE.text, privacy: 'none', note_about: item.id }]);
    expectSame(laptop.db, syncedState(server));
    expect(laptop.said).not.toContain('error diverged');
  });
});

describe('a device added on the restored server', () => {
  /** Laptop and phone in step at the backup; then the laptop alone holds more. */
  async function lostOnTheLaptop(): Promise<{ laptop: Device; phone: Device; cut: string; lost: Record<string, string[]> }> {
    const [laptop, phone] = [device('laptop', 'desktop'), device('phone', 'phone')];
    for (const d of [laptop, phone]) d.engine.start();
    await until([laptop, phone], live);
    const cut = backup();
    phone.engine.stop();
    for (const text of ['lost one', 'lost two']) capture(laptop, text);
    await until([laptop], live);
    laptop.engine.stop();
    return { laptop, phone, cut, lost: syncedState(server) };
  }
  const addTablet = (): unknown => createDevice(server, { actor: 'system', now: now() }, { name: 'tablet', kind: 'phone' });

  test.each([
    ['the phone first', ['phone', 'laptop']],
    ['the laptop first', ['laptop', 'phone']],
  ])('before any device connects, then the command: %s, nothing is written until both have, and all is joined', async (_, order) => {
    const { laptop, phone, cut, lost } = await lostOnTheLaptop();
    putBack(cut);
    addTablet();
    openRestore(server, ['laptop', 'phone'], now());
    const from = latestEventSeq(server);
    const [first, second] = order[0] === 'phone' ? [phone, laptop] : [laptop, phone];
    first.open();
    for (let i = 0; i < 5; i++) {
      hub.tick();
      await quiet();
    }
    expect(latestEventSeq(server)).toBe(from);
    // One more device turned off meanwhile gives nobody an event either.
    revokeDevice(server, { actor: 'system', now: now() }, { device: 'tablet' });
    second.open();
    await until([laptop, phone], live);
    const state = syncedState(server);
    for (const event of lost['events'] ?? []) expect(state['events']).toContain(event);
    expect(findLogGaps(server)).toEqual([]);
    for (const d of [laptop, phone]) expectSame(d.db, state);
  });

  test('while a phone is connected, before the command: nothing is mixed, the server says what to do, and that gets everything back', async () => {
    const { laptop, phone, cut, lost } = await lostOnTheLaptop();
    putBack(cut);
    phone.open();
    await until([phone], live);
    addTablet();
    await until([phone], (d) => live(d) && getLastSeq(d.db) === latestEventSeq(server));
    laptop.open();
    await until([laptop], stoppedWith('ahead_of_server'));
    expect(serverGate(server)).toMatchObject({ phase: 'behind', grewApart: true });
    const before = syncedState(server);
    for (const named of [['laptop', 'phone'], ['laptop']]) {
      openRestore(server, named, now());
      laptop.open();
      await until([laptop], stoppedWith('server_disagrees'));
      expect(syncedState(server)).toEqual(before);
      expect(restoreStatus(server)?.devices.find((d) => d.name === 'laptop')).toMatchObject({ state: 'disagrees', gave: 0, differs: { with: null } });
    }
    putBack(cut);
    openRestore(server, ['laptop'], now());
    laptop.open();
    await until([laptop], live);
    expectSame(server, lost);
  });
});

describe('a kill in the middle', () => {
  test.each(['the server', 'the device'])('%s dies between two batches, and the second try finishes', async (who) => {
    const laptop = device('laptop', 'desktop');
    laptop.engine.start();
    await until([laptop], live);
    const cut = backup();
    for (let i = 0; i < 40; i++) capture(laptop, `long ${i} ${'x'.repeat(50_000)}`);
    await until([laptop], live);
    const never = syncedState(server);
    laptop.engine.stop();
    capture(laptop, 'queued before the restore');
    putBack(cut);
    openRestore(server, ['laptop'], now());
    const from = latestEventSeq(server);
    laptop.open();
    for (let i = 0; i < 2000 && latestEventSeq(server) === from; i++) await Promise.resolve();
    const reached = latestEventSeq(server);
    expect(reached).toBeGreaterThan(from);
    expect(reached).toBeLessThan(getLastSeq(laptop.db));
    expect(laptop.engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'giving_record' } });
    if (who === 'the server') {
      kill();
      serve();
    } else {
      laptop.transport.drop();
      laptop.engine.stop();
    }
    // Still being restored, and still taking nothing.
    expect(serverGate(server).phase).toBe('restoring');
    expect(() => runOperation(server, { actor: 'user' }, 'captureThought', { text: 'no' })).toThrow(/being restored/);
    laptop.open();
    await until([laptop], live);
    expect(texts(server)).toContain('queued before the restore');
    const now2 = syncedState(server);
    for (const event of never['events'] ?? []) expect(now2['events']).toContain(event);
    expect(texts(server)).toHaveLength(41);
    expectSame(laptop.db, now2);
  });
});

describe('what each device says', () => {
  /** Two devices in step, a backup, and one more change that both have. */
  async function pair(): Promise<{ laptop: Device; phone: Device; cut: string }> {
    const laptop = device('laptop', 'desktop');
    const phone = device('phone', 'phone');
    for (const d of [laptop, phone]) d.engine.start();
    await until([laptop, phone], live);
    capture(laptop, 'in the backup');
    await until([laptop, phone], live);
    const cut = backup();
    return { laptop, phone, cut };
  }

  test('no command yet: the server stops for everyone the moment a device shows it holds more, and the command starts it again', async () => {
    const { laptop, phone, cut } = await pair();
    phone.engine.stop();
    capture(laptop, 'lost by the server');
    await until([laptop], live);
    laptop.engine.stop();
    putBack(cut);
    phone.open();
    await until([phone], live);
    laptop.open();
    await until([laptop], stoppedWith('ahead_of_server'));
    // The phone holds nothing more, and is stopped too; what it is given now stays in its queue.
    capture(phone, 'typed on the phone meanwhile');
    await until([phone], stoppedWith('ahead_of_server'));
    expect(listPending(phone.db)).toHaveLength(1);
    expect(texts(server)).toEqual(['in the backup']);
    // It stays so across a restart of the server.
    kill();
    serve();
    expect(serverGate(server).phase).toBe('behind');

    // The command names the laptop. The phone is told and waits; the laptop gives.
    openRestore(server, ['laptop'], now());
    await until([phone], stoppedWith('server_restoring'));
    expect(texts(server)).toEqual(['in the backup']);
    laptop.said.length = 0;
    await until([laptop, phone], live);
    // Straight from one line to the other: never "Offline" in between.
    expect(laptop.said).toEqual(['error giving_record', 'catching-up', 'live']);
    expect(texts(server).sort()).toEqual(['in the backup', 'lost by the server', 'typed on the phone meanwhile']);
    expectSame(phone.db, syncedState(server));
  });

  test('records that disagree are not joined: the device stops with everything, and the server can go on without it', async () => {
    const { laptop, phone, cut } = await pair();
    phone.engine.stop();
    capture(laptop, 'lost by the server');
    await until([laptop], live);
    laptop.engine.stop();
    putBack(cut);
    // The phone connects first and the server takes its change: now the two records differ from there on.
    capture(phone, 'from the phone');
    phone.open();
    await until([phone], live);
    const kept = syncedState(laptop.db);
    laptop.open();
    await until([laptop], stoppedWith('ahead_of_server'));
    openRestore(server, ['laptop', 'phone'], now());
    await until([laptop], stoppedWith('server_disagrees'));
    await until([phone], stoppedWith('giving_record'));
    expect(texts(server).sort()).toEqual(['from the phone', 'in the backup']);
    expect(restoreStatus(server)?.devices).toMatchObject([{ name: 'laptop', state: 'disagrees', gave: 0 }, { name: 'phone', state: 'done' }]);

    // Run again without the laptop: the server takes changes again, and the laptop does not stop it a second time.
    openRestore(server, ['phone'], now());
    await until([phone], live);
    capture(phone, 'and on');
    await until([phone], live);
    laptop.open();
    capture(laptop, 'still typing here');
    await until([laptop], stoppedWith('server_disagrees'));
    // It asks again soon three times, and then every ten minutes.
    const waits: number[] = [];
    while (waits.length < 8) {
      const waited = laptop.timers.runNext();
      if (waited !== null) waits.push(waited);
      await quiet();
      await until([laptop], stoppedWith('server_disagrees'));
    }
    expect(waits.slice(0, 3).every((ms) => ms <= 30_000)).toBe(true);
    expect(waits.slice(3).every((ms) => ms >= 10 * 60_000)).toBe(true);
    expect(serverGate(server).phase).toBe('open');
    capture(phone, 'and on again');
    await until([phone], live);
    expect(texts(server)).toContain('and on again');
    expect(texts(laptop.db).sort()).toEqual(['in the backup', 'lost by the server', 'still typing here']);
    expect(syncedState(laptop.db)['settings']).toEqual(kept['settings']);
  });

  test('a device revoked after the backup has no part in the restore, and cannot connect once the server has the revocation back', async () => {
    const { laptop, phone, cut } = await pair();
    capture(phone, 'from the phone before it was lost');
    await until([laptop, phone], live);
    revokeDevice(server, { actor: 'system', now: now() }, { device: 'phone' });
    await until([phone], (d) => d.engine.getState().status === 'signed-out');
    await until([laptop], live);
    capture(laptop, 'after the phone was revoked');
    await until([laptop], live);
    const never = syncedState(server);
    phone.engine.stop();
    laptop.engine.stop();

    putBack(cut);
    openRestore(server, ['laptop'], now());
    phone.open();
    await until([phone], stoppedWith('server_restoring'));
    expect(phone.transport.sent.map((text) => (JSON.parse(text) as { type: string }).type)).toEqual(['hello']);
    laptop.open();
    await until([laptop], live);
    await until([phone], (d) => d.engine.getState().status === 'signed-out');
    expectSame(server, never);

    // Named, it gives what it holds, and the restore does not wait for it after the record has revoked it.
    putBack(cut);
    openRestore(server, ['phone', 'laptop'], now());
    phone.open();
    await until([phone], stoppedWith('giving_record'));
    laptop.open();
    await until([laptop], live);
    await until([phone], (d) => d.engine.getState().status === 'signed-out');
    expectSame(server, never);
  });

  test('a laptop added after the backup gets a new token first, keeps its queue, and gives the record back', async () => {
    const phone = device('phone', 'phone');
    phone.engine.start();
    await until([phone], live);
    const cut = backup();
    const laptop = device('laptop', 'desktop');
    laptop.engine.start();
    await until([laptop, phone], live);
    capture(laptop, 'on the laptop, then lost by the server');
    await until([laptop, phone], live);
    const lost = syncedState(server);
    phone.engine.stop();
    laptop.engine.stop();
    capture(laptop, 'queued as the old device');

    putBack(cut);
    // The same name, since this server knows no laptop. The event of it must not take the place of a lost one.
    const { token } = createDevice(server, { actor: 'system', now: now() }, { name: 'laptop', kind: 'desktop' });
    openRestore(server, ['laptop', 'phone'], now());
    pairDeviceCopy(laptop.db, token);
    laptop.engine.stop();
    Object.assign(laptop, connectTo(laptop.db, token, laptop.timers, laptop.said));
    laptop.engine.start();
    phone.open();
    await until([laptop, phone], live);
    const events = syncedState(server)['events'] ?? [];
    for (const event of lost['events'] ?? []) expect(events).toContain(event);
    expect(texts(server).sort()).toEqual(['on the laptop, then lost by the server', 'queued as the old device']);
    // The old laptop is back in the list, with no token that works; the new one gave way to its name.
    expect(server.prepare(`SELECT name FROM devices ORDER BY name`).all().map((row) => row['name'])).toEqual(['laptop', 'laptop-2', 'phone']);
    for (const d of [laptop, phone]) expectSame(d.db, syncedState(server));
  });
});

import {
  listEvents,
  latestEventSeq,
  pairDeviceCopy,
  snapshotWanted,
  ulid,
  PROTOCOL_VERSION,
  RuleError,
  currentSchemaVersion,
  findSyncOp,
  getLastSeq,
  getServerId,
  listInbox,
  listPending,
  prepareDeviceCopy,
  type AtlasDb,
} from '@atlas/core';
import { afterEach, describe, expect, test } from 'vitest';
import { CONFLICT_CONNECTIONS, HELD_CODES, SyncClient, SyncClientError, type SnapshotSignal, type SyncClientOptions } from './client.js';
import { MemoryTransport, type MemoryLink } from './memory.js';
import { FakeTimers, closeAll, device, untilLive, type TestDevice } from './test/harness.js';
import { TestServer, pump, settle, syncedState } from './test/server.js';
import type { Transport } from './transport.js';

/**
 * How the engine copes with a server, a host, or a network that misbehaves:
 * the answers it must not take as answers, faults that must not loop, and
 * the host's own listeners and hints.
 */

let server: TestServer;
let devices: TestDevice[] = [];
const extra: SyncClient[] = [];

afterEach(() => {
  for (const engine of extra.splice(0)) engine.stop();
  closeAll(server, devices);
});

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

const latestSeq = (): number => latestEventSeq(server.db);

function opsSent(link: MemoryLink | undefined): string[] {
  return (link?.sent ?? []).filter((m): m is { type: 'op'; opId: string } => (m as { type: string }).type === 'op').map((m) => m.opId);
}

function failingCodes(engine: SyncClient, d: TestDevice): Record<string, string> {
  void engine;
  const last = d.notices.at(-1);
  return Object.fromEntries((last?.failing ?? []).map((f) => [f.opId, f.code]));
}

/**
 * An engine on a synced device's database whose transport has no server
 * behind it: the test writes every server message by hand.
 */
interface Bare {
  readonly engine: SyncClient;
  readonly transport: MemoryTransport;
  readonly timers: FakeTimers;
  readonly notices: Parameters<Parameters<SyncClient['onChange']>[0]>[0][];
  fetches: number;
  /** Opens the newest link and answers its hello with a welcome at `seq`. */
  welcome(seq?: number): MemoryLink;
  /** Welcome, then caught-up at the copy's seq: the link is live. */
  live(): MemoryLink;
}

function bare(d: TestDevice, options: Partial<SyncClientOptions> = {}): Bare {
  d.engine.stop();
  const transport = new MemoryTransport();
  const timers = new FakeTimers();
  const out: Bare = {
    engine: undefined as unknown as SyncClient,
    transport,
    timers,
    notices: [],
    fetches: 0,
    welcome(seq = getLastSeq(d.db)) {
      const link = transport.current;
      if (link === undefined) throw new Error('no link');
      link.open();
      link.sendToClient({
        type: 'welcome',
        protocol: PROTOCOL_VERSION,
        schemaVersion: currentSchemaVersion(d.db),
        deviceId: d.id,
        seq,
        timeZone: 'UTC',
      });
      link.deliverToClient();
      return link;
    },
    live() {
      const link = out.welcome();
      link.sendToClient({ type: 'caught-up', seq: getLastSeq(d.db) });
      link.deliverToClient();
      expect(out.engine.getState().status).toBe('live');
      return link;
    },
  };
  const engine = new SyncClient({
    db: d.db,
    transport,
    timers,
    random: () => 0.5,
    clock: () => server.now(),
    fetchSnapshot: () => {
      out.fetches++;
      return Promise.resolve(server.snapshot());
    },
    ...options,
  });
  engine.onChange((notice) => out.notices.push(notice));
  extra.push(engine);
  (out as { engine: SyncClient }).engine = engine;
  return out;
}

async function synced(name = 'phone', options: Parameters<typeof device>[2] = {}): Promise<TestDevice> {
  const d = add(name, options);
  await connect(d);
  return d;
}

describe('results the engine must not take as answers', () => {
  test.each(['internal', 'malformed'])('dropped with %s: answered (the server kept what was typed), and said in lastError', async (code) => {
    world();
    const phone = await synced();
    const b = bare(phone);
    b.engine.start();
    const link = b.live();
    b.engine.run('captureThought', { text: 'kept on the server', matchLimit: 0 });
    const [opId] = opsSent(link);
    link.sendToClient({ type: 'result', opId, outcome: 'dropped', code });
    link.deliverToClient();
    expect(listPending(phone.db)).toHaveLength(0);
    expect(b.engine.getState()).toMatchObject({ status: 'live', pending: 0, lastError: { code: `dropped:${code}` } });
    expect(link.isEnded).toBe(false);
  });

  test('a rule code or a policy code is an answer', async () => {
    world();
    const phone = await synced();
    const b = bare(phone);
    b.engine.start();
    const link = b.live();
    b.engine.run('captureThought', { text: 'one', matchLimit: 0 });
    b.engine.run('captureThought', { text: 'two', matchLimit: 0 });
    const [first, second] = opsSent(link);
    link.sendToClient({ type: 'result', opId: first, outcome: 'dropped', code: 'not_found' });
    link.sendToClient({ type: 'result', opId: second, outcome: 'dropped', code: 'merged' });
    link.deliverToClient();
    expect(b.engine.getState()).toMatchObject({ status: 'live', pending: 0, lastError: null });
  });

  test('an unknown code keeps the operation, drops the connection with a growing wait, and holds it after three', async () => {
    world();
    const phone = await synced();
    const b = bare(phone);
    b.engine.start();
    let link = b.live();
    b.engine.run('captureThought', { text: 'not given up on', matchLimit: 0 });
    const [opId] = opsSent(link);
    const waits: number[] = [];
    for (let round = 0; round < 3; round++) {
      link.sendToClient({ type: 'result', opId, outcome: 'dropped', code: 'brand_new_code' });
      link.deliverToClient();
      expect(listPending(phone.db).map((op) => op.opId)).toEqual([opId]);
      expect(b.engine.getState().lastError?.code).toBe('unanswered');
      if (round === 2) break;
      expect(link.isEnded).toBe(true);
      expect(b.engine.getState().status).toBe('offline');
      const wait = b.timers.runNext();
      if (wait !== null) waits.push(wait);
      link = b.live();
      expect(opsSent(link)).toEqual([opId]);
    }
    expect(waits).toEqual([750, 1500]);
    // The third time it is held: kept, listed as failing, not sent again this run.
    expect(link.isEnded).toBe(false);
    expect(failingCodes(b.engine, { notices: b.notices } as unknown as TestDevice)[opId ?? '']).toBe(HELD_CODES.unanswered);
    link.drop();
    b.timers.runNext();
    expect(opsSent(b.live())).toEqual([]);
    // A new run tries it again.
    b.engine.stop();
    b.engine.start();
    expect(opsSent(b.live())).toEqual([opId]);
  });

  test('conflict_id on three connections holds the operation, across a restart, until retryHeld', async () => {
    world();
    const phone = await synced();
    const b = bare(phone);
    b.engine.start();
    let link = b.live();
    b.engine.run('captureThought', { text: 'id clash', matchLimit: 0 });
    const [opId] = opsSent(link);
    for (let round = 1; round <= CONFLICT_CONNECTIONS; round++) {
      link.sendToClient({ type: 'result', opId, outcome: 'dropped', code: 'conflict_id' });
      link.deliverToClient();
      expect(listPending(phone.db).map((op) => [op.opId, op.refusals])).toEqual([[opId, round]]);
      expect(b.engine.getState().lastError?.code).toBe('conflict_id');
      if (round === CONFLICT_CONNECTIONS) break;
      // Not held yet: it goes again on a new connection, after a wait.
      expect(b.engine.getState()).toMatchObject({ pending: 1, held: 0 });
      expect(link.isEnded).toBe(true);
      b.timers.runNext();
      link = b.live();
      expect(opsSent(link)).toEqual([opId]);
    }
    // Held: kept in the queue, listed as failing with the code, counted in the state, and not sent again.
    expect(link.isEnded).toBe(false);
    expect(b.engine.getState()).toMatchObject({ status: 'live', pending: 1, held: 1, lastError: { code: 'conflict_id' } });
    expect(b.notices.at(-1)?.failing.map((f) => [f.opId, f.code])).toEqual([[opId, HELD_CODES.conflictId]]);
    expect(listPending(phone.db).map((op) => op.held)).toEqual([HELD_CODES.conflictId]);
    link.drop();
    b.timers.runNext();
    expect(opsSent(b.live())).toEqual([]);
    // A new run does not send it either, and neither does a new engine on the same copy (a restart).
    b.engine.stop();
    b.engine.start();
    expect(opsSent(b.live())).toEqual([]);
    b.engine.stop();
    const again = bare(phone);
    expect(again.engine.getState()).toMatchObject({ pending: 1, held: 1 });
    again.engine.start();
    link = again.live();
    expect(opsSent(link)).toEqual([]);
    // Another operation still goes out past it.
    again.engine.run('captureThought', { text: 'after the clash', matchLimit: 0 });
    expect(opsSent(link)).toHaveLength(1);
    expect(opsSent(link)).not.toContain(opId);
    // The host asks to try again: it is sent, and its count starts over.
    expect(again.engine.retryHeld()).toBe(1);
    expect(opsSent(link)).toContain(opId);
    expect(again.engine.getState()).toMatchObject({ pending: 2, held: 0 });
    expect(listPending(phone.db).find((op) => op.opId === opId)).toMatchObject({ held: null, refusals: 0 });
    expect(again.engine.retryHeld()).toBe(0);
  });

  test('a 1011 close keeps the queue and tries again after the backoff', async () => {
    world();
    const phone = await synced();
    phone.engine.run('captureThought', { text: 'through a server fault', matchLimit: 0 });
    phone.transport.current?.closeFromServer(1011);
    expect(phone.engine.getState()).toMatchObject({ status: 'offline', pending: 1 });
    expect(phone.timers.pending()).toEqual([750]);
    phone.timers.runNext();
    await settle(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
  });
});

describe('a message too large', () => {
  test('a 1009 close twice with the same head holds that operation; the rest of the queue goes', async () => {
    world();
    const phone = await synced();
    const b = bare(phone);
    b.engine.start();
    let link = b.live();
    b.engine.run('captureThought', { text: 'the big one', matchLimit: 0 });
    b.engine.run('captureThought', { text: 'the small one', matchLimit: 0 });
    const [big, small] = opsSent(link);
    link.closeFromServer(1009);
    expect(b.engine.getState().lastError?.code).toBe('too_big');
    b.timers.runNext();
    link = b.live();
    expect(opsSent(link)).toEqual([big, small]);
    link.closeFromServer(1009);
    b.timers.runNext();
    link = b.live();
    expect(opsSent(link)).toEqual([small]);
    expect(b.notices.at(-1)?.failing.map((f) => [f.opId, f.code])).toEqual([[big, HELD_CODES.tooBig]]);
    expect(listPending(phone.db)).toHaveLength(2);
  });

  test('an operation larger than maxMessageBytes is held before it is sent', async () => {
    world();
    const phone = await synced();
    const b = bare(phone, { maxMessageBytes: 400 });
    b.engine.start();
    const link = b.live();
    b.engine.run('captureThought', { text: 'x'.repeat(500), matchLimit: 0 });
    b.engine.run('captureThought', { text: 'short', matchLimit: 0 });
    expect(opsSent(link)).toHaveLength(1);
    expect(b.notices.at(-1)?.failing.map((f) => f.code)).toEqual([HELD_CODES.tooBig]);
    expect(b.engine.getState().pending).toBe(2);
  });
});

describe('the snapshot guard', () => {
  /** Damages the device's copy of a node, then has the server change it: the commit cannot apply. */
  function diverge(phone: TestDevice, id: string, title: string): void {
    phone.db.exec(`DELETE FROM nodes WHERE id = '${id}'`);
    server.runDirect('renameNode', { nodeId: id, title });
  }

  async function shed(): Promise<{ phone: TestDevice; id: string }> {
    world();
    server.runDirect('createArea', { title: 'Shed', areaKind: 'area' });
    const phone = await synced();
    // Past the first sync's snapshot: the copy has been live and stable.
    phone.timers.advance(30_000);
    await settle(phone.transport);
    const id = String(phone.db.prepare(`SELECT id FROM nodes WHERE title = 'Shed'`).get()?.['id']);
    return { phone, id };
  }

  test('a divergence while live waits out the backoff, then one snapshot; a second before the copy is stable halts', async () => {
    const { phone, id } = await shed();
    const before = phone.fetches;
    diverge(phone, id, 'Big shed');
    pump(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'offline', lastError: { code: 'diverged' } });
    expect(phone.fetches).toBe(before);
    expect(phone.timers.pending()).toEqual([750]);
    await untilLive(phone);
    expect(phone.fetches).toBe(before + 1);
    expectSame(server.db, phone.db);
    diverge(phone, id, 'Bigger shed');
    pump(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'snapshot_loop' } });
    expect(phone.fetches).toBe(before + 1);
  });

  test('once the copy has been live and stable, a later divergence may take a snapshot again', async () => {
    const { phone, id } = await shed();
    diverge(phone, id, 'Big shed');
    await untilLive(phone);
    phone.timers.advance(30_000);
    await settle(phone.transport);
    diverge(phone, id, 'Bigger shed');
    await untilLive(phone);
    expect(phone.engine.getState()).toMatchObject({ status: 'live' });
    expectSame(server.db, phone.db);
  });

  test('a commit applied while live also counts as stable', async () => {
    const { phone, id } = await shed();
    diverge(phone, id, 'Big shed');
    await untilLive(phone);
    server.runDirect('captureThought', { text: 'a normal commit', matchLimit: 0 });
    await settle(phone.transport);
    diverge(phone, id, 'Bigger shed');
    await untilLive(phone);
    expect(phone.engine.getState().status).toBe('live');
  });

  test('operations a diverging commit answered leave the queue with the snapshot, and are not sent again', async () => {
    const { phone, id } = await shed();
    const { thought } = phone.engine.run('captureThought', { text: 'answered in the bad commit', matchLimit: 0 });
    const link = phone.transport.current;
    if (link === undefined) throw new Error('no link');
    link.deliverToServer();
    // The server's commit for it and a later commit the copy cannot take, delivered as one.
    const mine = link.toClient.splice(0).map((frame) => JSON.parse(frame) as { type: string; after?: number; events?: unknown[] });
    phone.db.exec(`DELETE FROM nodes WHERE id = '${id}'`);
    server.runDirect('renameNode', { nodeId: id, title: 'Big shed' });
    const later = link.toClient.splice(0).map((frame) => JSON.parse(frame) as { type: string; after?: number; events?: unknown[] });
    const commits = [...mine, ...later].filter((m) => m.type === 'commit');
    link.sendToClient({ type: 'commit', after: commits[0]?.after, events: commits.flatMap((m) => m.events ?? []) });
    link.deliverToClient();
    expect(phone.engine.getState().lastError?.code).toBe('diverged');
    await untilLive(phone);
    expect(phone.pending()).toBe(0);
    expect(server.received).toHaveLength(1);
    expect(listInbox(phone.db).filter((t) => t.id === thought.id)).toHaveLength(1);
    expectSame(server.db, phone.db);
  });
});

describe('faults that repeat', () => {
  test('three message faults in a row take one snapshot; three more halt with error', async () => {
    world();
    const phone = await synced();
    phone.timers.advance(30_000);
    await settle(phone.transport);
    const b = bare(phone);
    b.engine.start();
    const outOfTurn = (): void => {
      const link = b.live();
      link.sendToClient({ type: 'caught-up', seq: getLastSeq(phone.db) });
      link.deliverToClient();
    };
    outOfTurn();
    b.timers.runNext();
    outOfTurn();
    b.timers.runNext();
    expect(b.fetches).toBe(0);
    outOfTurn();
    expect(b.engine.getState().lastError?.code).toBe('protocol');
    b.timers.runNext();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(b.fetches).toBe(1);
    for (let i = 0; i < 3; i++) {
      outOfTurn();
      if (i < 2) b.timers.runNext();
    }
    expect(b.engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'protocol' } });
    expect(b.timers.pending()).toEqual([450_000]);
  });

  test('a snapshot that arrives and will not import: tried three times, then a halt', async () => {
    world();
    const phone = add('phone', {
      fetchSnapshot: async (s) => {
        const lines = s.snapshot();
        // Rows claimed in the end line that are not there.
        const end = lines[lines.length - 1];
        if (end?.type === 'end') lines[lines.length - 1] = { type: 'end', rows: end.rows + 1 };
        return lines;
      },
    });
    phone.engine.start();
    await settle(phone.transport);
    for (let i = 0; i < 2; i++) {
      expect(phone.engine.getState()).toMatchObject({ status: 'offline', lastError: { code: 'snapshot_failed' } });
      phone.timers.runNext();
      await settle(phone.transport);
    }
    expect(phone.fetches).toBe(3);
    expect(phone.engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'snapshot_failed' } });
  });
});

describe('snapshot fetches', () => {
  test('a fetch that never ends times out, is aborted, and is tried again after the backoff', async () => {
    world();
    const signals: SnapshotSignal[] = [];
    const phone = add('phone', {
      fetchSnapshot: (s, { signal }) => {
        signals.push(signal);
        return signals.length === 1 ? new Promise(() => undefined) : Promise.resolve(s.snapshot());
      },
    });
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('catching-up');
    phone.timers.advance(120_000);
    await settle(phone.transport);
    expect(signals[0]?.aborted).toBe(true);
    expect(phone.engine.getState()).toMatchObject({ status: 'offline', lastError: { code: 'snapshot_failed' } });
    expect(phone.timers.pending()).toEqual([750]);
    await untilLive(phone);
    expect(phone.fetches).toBe(2);
    expectSame(server.db, phone.db);
  });

  test('stop and start while a snapshot is on its way: the late one is thrown away', async () => {
    world();
    const gates: { signal: SnapshotSignal; open: () => void }[] = [];
    const phone = add('phone', {
      fetchSnapshot: (s, { signal }) =>
        new Promise((resolve) => {
          gates.push({ signal, open: () => resolve(s.snapshot()) });
        }),
    });
    phone.engine.start();
    await settle(phone.transport);
    expect(gates).toHaveLength(1);
    phone.engine.stop();
    expect(gates[0]?.signal.aborted).toBe(true);
    expect(phone.timers.pending()).toEqual([]);
    phone.engine.start();
    await settle(phone.transport);
    expect(gates).toHaveLength(2);
    gates[0]?.open();
    await settle(phone.transport);
    expect(getLastSeq(phone.db)).toBe(0);
    gates[1]?.open();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
    expectSame(server.db, phone.db);
  });

  test('text chunks that split a line are joined', async () => {
    world();
    server.runDirect('captureThought', { text: 'split across chunks, é and 😀', matchLimit: 0 });
    const phone = add('phone', {
      fetchSnapshot: (s) =>
        (async function* () {
          const body = s.snapshot().map((line) => JSON.stringify(line)).join('\n') + '\n';
          for (let i = 0; i < body.length; i += 7) yield body.slice(i, i + 7);
        })(),
    });
    await connect(phone);
    expectSame(server.db, phone.db);
  });

  test('changes made while a snapshot downloads stay queued and reach the server', async () => {
    world();
    let gate: (() => void) | null = null;
    const phone = add('phone', {
      fetchSnapshot: (s) =>
        phone.fetches === 1
          ? Promise.resolve(s.snapshot())
          : new Promise((resolve) => {
              gate = () => resolve(s.snapshot());
            }),
    });
    await connect(phone);
    phone.timers.advance(30_000);
    await settle(phone.transport);
    server.askResnapshot();
    pump(phone.transport);
    phone.timers.runNext();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('catching-up');
    expect(gate).not.toBeNull();
    const { thought } = phone.engine.run('captureThought', { text: 'typed during the download', matchLimit: 0 });
    server.runDirect('captureThought', { text: 'made on the server meanwhile', matchLimit: 0 });
    (gate as (() => void) | null)?.();
    await settle(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    expect(listInbox(server.db).some((t) => t.id === thought.id)).toBe(true);
    expectSame(server.db, phone.db);
  });
});

describe('the host and its listeners', () => {
  test('a listener that throws never reaches the caller of run; lastError says so', async () => {
    world();
    const phone = await synced();
    phone.engine.onChange(() => {
      throw new Error('a screen broke');
    });
    expect(() => phone.engine.run('captureThought', { text: 'still stored', matchLimit: 0 })).not.toThrow();
    expect(phone.engine.getState().lastError).toMatchObject({ code: 'listener' });
    await settle(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
  });

  test('with onError, a listener error goes there instead', async () => {
    world();
    const errors: unknown[] = [];
    const phone = await synced('phone', { engine: { onError: (error) => errors.push(error) } });
    phone.engine.subscribe(() => {
      throw new Error('a badge broke');
    });
    phone.engine.run('captureThought', { text: 'fine', matchLimit: 0 });
    await settle(phone.transport);
    expect(errors.length).toBeGreaterThan(0);
    expect(phone.engine.getState().lastError).toBeNull();
  });

  test('a listener that runs an operation when the copy goes live: it goes after the queue, once', async () => {
    world();
    const phone = await synced();
    phone.engine.stop();
    const queued = phone.engine.run('captureThought', { text: 'queued first', matchLimit: 0 });
    let fired = false;
    let made = '';
    phone.engine.subscribe((state) => {
      if (state.status !== 'live' || fired) return;
      fired = true;
      made = phone.engine.run('captureThought', { text: 'made by the listener', matchLimit: 0 }).thought.id;
    });
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    const order = server.received.map((r) => findSyncOp(server.db, r.opId)?.opId);
    expect(order).toHaveLength(2);
    const texts = listInbox(server.db).map((t) => t.id);
    expect(texts).toContain(queued.thought.id);
    expect(texts).toContain(made);
    const queuedOp = String(phone.db.prepare(`SELECT op_id FROM events WHERE entity_id = :id`).get({ id: queued.thought.id })?.['op_id']);
    expect(server.received[0]?.opId).toBe(queuedOp);
  });

  test('a send that throws after the operation is stored: run returns, the link is made again, the operation goes', async () => {
    world();
    const phone = await synced();
    phone.engine.stop();
    let broken = false;
    const transport: Transport = {
      connect(handlers) {
        const inner = phone.transport.connect(handlers);
        return {
          send(message) {
            if (broken) throw new Error('the socket is closing');
            inner.send(message);
          },
          close: (code) => inner.close(code),
        };
      },
    };
    const engine = new SyncClient({ db: phone.db, transport, timers: phone.timers, random: () => 0.5, fetchSnapshot: async () => server.snapshot() });
    extra.push(engine);
    engine.start();
    await settle(phone.transport);
    expect(engine.getState().status).toBe('live');
    broken = true;
    expect(() => engine.run('captureThought', { text: 'typed once', matchLimit: 0 })).not.toThrow();
    expect(engine.getState()).toMatchObject({ status: 'offline', pending: 1, lastError: { code: 'transport' } });
    broken = false;
    phone.timers.runNext();
    await settle(phone.transport);
    expect(engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    expect(listInbox(server.db).filter((t) => t.text === 'typed once')).toHaveLength(1);
  });

  test('a transport that opens inside connect still gets hello', () => {
    world();
    const phone = add('phone');
    const sent: unknown[] = [];
    const engine = new SyncClient({
      db: phone.db,
      timers: new FakeTimers(),
      fetchSnapshot: async () => [],
      transport: {
        connect(handlers) {
          handlers.open();
          return { send: (message) => sent.push(message), close: () => undefined };
        },
      },
    });
    extra.push(engine);
    engine.start();
    expect(sent).toMatchObject([{ type: 'hello' }]);
    expect(engine.getState().status).toBe('connecting');
  });

  test('a caller opId that was already used is refused as duplicate_operation', async () => {
    world();
    const phone = await synced();
    const opId = '01JB0000000000000000000001';
    phone.engine.run('captureThought', { text: 'once', matchLimit: 0 }, { opId });
    expect(() => phone.engine.run('captureThought', { text: 'twice', matchLimit: 0 }, { opId })).toThrow(SyncClientError);
    await settle(phone.transport);
    expect(() => phone.engine.run('captureThought', { text: 'thrice', matchLimit: 0 }, { opId })).toThrow(/already run/);
    expect(listInbox(server.db).filter((t) => t.text === 'once')).toHaveLength(1);
  });
});

describe('halts and hints', () => {
  test('needs-update tries again on its own after minutes, and at once on start', async () => {
    world({ schemaVersion: 999 });
    const phone = add('phone');
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('needs-update');
    expect(phone.timers.pending()).toEqual([450_000]);
    phone.timers.advance(449_999);
    expect(phone.transport.links).toHaveLength(1);
    phone.timers.advance(1);
    await settle(phone.transport);
    expect(phone.transport.links).toHaveLength(2);
    expect(phone.engine.getState().status).toBe('needs-update');
    delete server.options.schemaVersion;
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
  });

  test('signed-out waits for the host: no timer', async () => {
    world();
    const phone = await synced();
    server.revoke(phone.id);
    phone.engine.run('captureThought', { text: 'after the revoke', matchLimit: 0 });
    pump(phone.transport);
    expect(phone.engine.getState().status).toBe('signed-out');
    expect(phone.timers.pending()).toEqual([]);
  });

  test('online() replaces a connection that has been silent too long, and keeps a fresh one', async () => {
    world();
    const phone = await synced();
    const first = phone.transport.current;
    phone.timers.advance(1_000);
    phone.engine.online();
    expect(phone.transport.current).toBe(first);
    phone.timers.advance(10_000);
    phone.engine.online();
    expect(first?.isEnded).toBe(true);
    expect(phone.transport.current).not.toBe(first);
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
  });

  test('a caught-up seq that is not the copy\'s drops the connection', async () => {
    world();
    const phone = await synced();
    const b = bare(phone);
    b.engine.start();
    const link = b.welcome();
    link.sendToClient({ type: 'caught-up', seq: getLastSeq(phone.db) + 5 });
    link.deliverToClient();
    expect(link.isEnded).toBe(true);
    expect(b.engine.getState()).toMatchObject({ status: 'offline', lastError: { code: 'protocol' } });
    expect(b.timers.pending()).toEqual([750]);
  });

  test('a welcome below the copy\'s seq: sync stops, no snapshot is taken, and the copy keeps what the server lost', async () => {
    world();
    const phone = await synced();
    const before = { seq: getLastSeq(phone.db), events: listEvents(phone.db, { limit: 1000 }).length };
    const b = bare(phone);
    b.engine.start();
    const link = b.welcome(before.seq - 1);
    expect(link.isEnded).toBe(true);
    expect(b.engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'ahead_of_server' } });
    // Only the long retry is waiting. However often it fires, nothing is fetched and nothing is removed.
    expect(b.timers.pending()).toHaveLength(1);
    for (let round = 0; round < 3; round++) {
      b.timers.runNext();
      await new Promise<void>((resolve) => setImmediate(resolve));
      b.welcome(before.seq - 1);
      expect(b.engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'ahead_of_server' } });
    }
    expect(b.fetches).toBe(0);
    expect(getLastSeq(phone.db)).toBe(before.seq);
    expect(listEvents(phone.db, { limit: 1000 })).toHaveLength(before.events);
    // It still takes changes, and keeps them.
    expect(b.engine.run('captureThought', { text: 'typed while the server is behind', matchLimit: 0 })).toMatchObject({ thought: { text: 'typed while the server is behind' } });
    expect(b.engine.getState().pending).toBe(1);
  });

  test('a welcome that says the log does not hold what the copy has stops sync the same way, whatever its seq', async () => {
    world();
    const phone = await synced();
    const b = bare(phone);
    b.engine.start();
    const link = b.transport.current;
    link?.open();
    // What the copy said it holds: the newest event of the server's log it has.
    expect(link?.sent[0]).toMatchObject({ type: 'hello', lastSeq: getLastSeq(phone.db), last: { seq: getLastSeq(phone.db), id: expect.any(String) } });
    link?.sendToClient({ type: 'welcome', protocol: PROTOCOL_VERSION, schemaVersion: currentSchemaVersion(phone.db), deviceId: phone.id, seq: getLastSeq(phone.db) + 40, timeZone: 'UTC', ahead: true });
    link?.deliverToClient();
    expect(link?.isEnded).toBe(true);
    expect(b.engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'ahead_of_server' } });
    expect(b.fetches).toBe(0);
  });

  test('when the server has its log back, the copy carries on by itself', async () => {
    world();
    const phone = await synced();
    const b = bare(phone);
    b.engine.start();
    b.welcome(getLastSeq(phone.db) - 1);
    expect(b.engine.getState().status).toBe('error');
    b.timers.runNext();
    await new Promise<void>((resolve) => setImmediate(resolve));
    b.live();
    expect(b.fetches).toBe(0);
  });

  describe('nothing replaces a copy that stands past the server', () => {
    const kept = (db: AtlasDb) => ({ seq: getLastSeq(db), events: listEvents(db, { limit: 5000 }).map((event) => event.id), inbox: listInbox(db, { viewer: 'user' }).map((thought) => thought.text) });
    const stopped = { status: 'error', lastError: { code: 'ahead_of_server' } };
    /** Opens the newest link and answers its hello with a welcome written by hand. */
    function welcomed(b: Bare, deviceId: string, seq: number, ahead = false): MemoryLink {
      const link = b.transport.current;
      if (link === undefined) throw new Error('no link');
      link.open();
      link.sendToClient({ type: 'welcome', protocol: PROTOCOL_VERSION, schemaVersion: currentSchemaVersion(server.db), deviceId, seq, timeZone: 'UTC', ...(ahead ? { ahead: true as const } : {}) });
      link.deliverToClient();
      return link;
    }
    const flush = async (): Promise<void> => {
      await Promise.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
    };

    test('a new token: the copy keeps its place, says so in hello, and stops before any snapshot when the server is behind it', async () => {
      world();
      const phone = await synced();
      phone.engine.run('captureThought', { text: 'acknowledged, then lost by the server', matchLimit: 0 });
      await settle(phone.transport);
      const before = kept(phone.db);
      const again = server.addDevice('phone-again', 'phone');
      expect(pairDeviceCopy(phone.db, again.token)).toMatchObject({ was: 'moved' });
      // Given to the new device, it still stands where it stood, and wants a snapshot.
      expect(getLastSeq(phone.db)).toBe(before.seq);
      expect(snapshotWanted(phone.db)).toBe(true);

      for (const [seq, ahead] of [[before.seq - 1, false], [before.seq + 40, true]] as const) {
        const b = bare(phone);
        b.engine.start();
        const link = b.transport.current;
        link?.open();
        expect(link?.sent[0]).toMatchObject({ type: 'hello', lastSeq: before.seq, last: { seq: before.seq, id: expect.any(String) } });
        welcomed(b, again.id, seq, ahead);
        expect(b.engine.getState()).toMatchObject(stopped);
        await flush();
        expect(b.fetches).toBe(0);
        expect(kept(phone.db)).toEqual(before);
        b.engine.stop();
      }
      // Still wanted: it is taken when the server holds what the copy does, and not before.
      expect(snapshotWanted(phone.db)).toBe(true);
    });

    test('a new token on a copy the server is level with: the snapshot is taken, and nothing confirmed is lost by it', async () => {
      world();
      const phone = await synced();
      phone.engine.run('captureThought', { text: 'acknowledged and still at the server', matchLimit: 0 });
      await settle(phone.transport);
      const again = server.addDevice('phone-again', 'phone');
      pairDeviceCopy(phone.db, again.token);
      const b = bare(phone);
      b.engine.start();
      welcomed(b, again.id, latestSeq());
      await flush();
      expect(b.fetches).toBe(1);
      expect(snapshotWanted(phone.db)).toBe(false);
      expect(getLastSeq(phone.db)).toBe(latestSeq());
      expect(listInbox(phone.db, { viewer: 'user' }).map((thought) => thought.text)).toContain('acknowledged and still at the server');
    });

    test('a copy whose number was reset while it holds confirmed events is still found to stand past the server', async () => {
      // What a copy re-paired by an earlier build looks like: last applied 0, the events all there.
      world();
      const phone = await synced();
      const before = kept(phone.db);
      phone.db.prepare(`UPDATE sync_state SET value = '0' WHERE key = 'last_seq'`).run();
      const b = bare(phone);
      b.engine.start();
      const link = b.transport.current;
      link?.open();
      expect(link?.sent[0]).toMatchObject({ type: 'hello', lastSeq: 0, last: { seq: before.seq } });
      welcomed(b, phone.id, before.seq - 1);
      expect(b.engine.getState()).toMatchObject(stopped);
      await flush();
      expect(b.fetches).toBe(0);
      expect(kept(phone.db)).toEqual({ ...before, seq: 0 });
    });

    test.each(['the server asks for a snapshot', 'the copy has diverged', 'a new token'] as const)('%s, and the snapshot that comes is from before the copy’s place: nothing is imported', async (path) => {
      world();
      const phone = await synced();
      const old = server.snapshot();
      phone.engine.run('captureThought', { text: 'acknowledged, then lost by the server', matchLimit: 0 });
      await settle(phone.transport);
      phone.engine.run('captureThought', { text: 'still waiting', matchLimit: 0 });
      const again = path === 'a new token' ? server.addDevice('phone-again', 'phone') : null;
      if (again !== null) pairDeviceCopy(phone.db, again.token);
      const before = { ...kept(phone.db), pending: listPending(phone.db).length };
      // A server that says nothing of being behind, and hands out the old snapshot all the same.
      const b = bare(phone, { fetchSnapshot: () => (b.fetches++, Promise.resolve(old)) });
      b.engine.start();
      if (path === 'a new token') {
        welcomed(b, again?.id ?? '', before.seq + 3);
      } else {
        const link = b.live();
        if (path === 'the server asks for a snapshot') {
          link.sendToClient({ type: 'resnapshot' });
        } else {
          // An event that cannot be applied here: it changes a row this copy does not have.
          const missing = ulid();
          link.sendToClient({
            type: 'commit',
            after: before.seq,
            events: [{ seq: before.seq + 1, id: ulid(), at: new Date().toISOString(), actor: 'user', deviceId: null, batchId: null, opId: ulid(), op: 'node.rename', entity: 'nodes', entityId: missing, kind: 'update', key: { id: missing }, set: { title: 'not here' } }],
          });
        }
        link.deliverToClient();
        // The fetch waits out the backoff.
        b.timers.runNext();
      }
      await flush();
      await flush();
      expect(b.fetches).toBe(1);
      expect(b.engine.getState()).toMatchObject(stopped);
      expect({ ...kept(phone.db), pending: listPending(phone.db).length }).toEqual(before);
      // The long retry is all that waits. It asks again and stops again; the old snapshot is never taken.
      b.timers.runNext();
      await flush();
      expect({ ...kept(phone.db), pending: listPending(phone.db).length }).toEqual(before);
    });

    test('an engine made again on that copy, as after a restart, stops the same way', async () => {
      world();
      const phone = await synced();
      const before = kept(phone.db);
      const again = server.addDevice('phone-again', 'phone');
      pairDeviceCopy(phone.db, again.token);
      for (let restart = 0; restart < 3; restart++) {
        const b = bare(phone);
        b.engine.start();
        welcomed(b, again.id, before.seq - 1);
        expect(b.engine.getState()).toMatchObject(stopped);
        await flush();
        expect(b.fetches).toBe(0);
        b.engine.stop();
      }
      expect(kept(phone.db)).toEqual(before);
    });
  });

  test('stop() while opening: the late open sends nothing', () => {
    world();
    const phone = add('phone');
    phone.engine.start();
    const link = phone.transport.current;
    phone.engine.stop();
    expect(phone.timers.pending()).toEqual([]);
    link?.open();
    expect(link?.sent).toEqual([]);
    expect(phone.engine.getState().status).toBe('offline');
  });

  test('stop() during catch-up: nothing more applies; start() finishes it', async () => {
    world({ commitBytes: 600 });
    const phone = await synced();
    phone.engine.stop();
    for (let i = 0; i < 20; i++) server.runDirect('captureThought', { text: `while away ${i}`, matchLimit: 0 });
    phone.engine.start();
    const link = phone.transport.current;
    link?.open();
    link?.deliverToServer();
    link?.deliverToClient(3);
    expect(phone.engine.getState().status).toBe('catching-up');
    const partial = getLastSeq(phone.db);
    phone.engine.stop();
    expect(phone.timers.pending()).toEqual([]);
    link?.deliverToClient();
    expect(getLastSeq(phone.db)).toBe(partial);
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
    expectSame(server.db, phone.db);
  });

  test('a copy pointed at another server stops with wrong_server', async () => {
    world();
    const phone = await synced('phone', { engine: { serverId: 'https://atlas.example.test' } });
    expect(getServerId(phone.db)).toBe('https://atlas.example.test');
    phone.engine.stop();
    const engine = new SyncClient({
      db: phone.db,
      transport: phone.transport,
      timers: new FakeTimers(),
      serverId: 'https://other.example.test',
      fetchSnapshot: async () => server.snapshot(),
    });
    extra.push(engine);
    engine.start();
    await settle(phone.transport);
    expect(engine.getState()).toMatchObject({ status: 'error', lastError: { code: 'wrong_server' } });
    expect(getServerId(phone.db)).toBe('https://atlas.example.test');
  });
});

describe('notices', () => {
  test('a scrub, here or from the server, tells the screens to read everything', async () => {
    world();
    const phone = await synced();
    const laptop = await synced('laptop', { kind: 'desktop' });
    const { thought } = laptop.engine.run('captureThought', { text: 'my secret', matchLimit: 0 });
    await settle(phone.transport, laptop.transport);
    phone.notices.length = 0;
    laptop.notices.length = 0;
    laptop.engine.run('scrubThought', { thoughtId: thought.id });
    expect(laptop.notices.find((n) => n.source === 'local')?.everything).toBe(true);
    await settle(phone.transport, laptop.transport);
    expect(phone.notices.find((n) => n.source === 'server')?.everything).toBe(true);
  });
});

describe('first run offline', () => {
  test('agent operations stay refused until the first sync, even on a desktop', async () => {
    world();
    const laptop = add('laptop', { kind: 'desktop' });
    prepare(laptop, 'desktop');
    expect(() => laptop.engine.run('captureThought', { text: 'agent', matchLimit: 0 }, { agent: 'claude' })).toThrow(RuleError);
    expect(laptop.pending()).toBe(0);
    await connect(laptop);
    laptop.engine.run('captureThought', { text: 'agent, after', matchLimit: 0 }, { agent: 'claude' });
    await settle(laptop.transport);
    expect(listInbox(server.db).find((t) => t.text === 'agent, after')?.source).toBe('agent');
  });

  test('a prepared copy runs operations before it ever connects, and they survive the first snapshot', async () => {
    world();
    server.runDirect('createArea', { title: 'Server area', areaKind: 'area' });
    const phone = add('phone');
    prepare(phone, 'phone');
    const area = phone.engine.run('createArea', { title: 'Plane area', areaKind: 'area' });
    phone.engine.run('captureThought', { text: 'typed on a plane', matchLimit: 0 });
    phone.engine.run('createTopic', { areaId: area.id, title: 'Plane topic' });
    expect(phone.pending()).toBe(3);
    phone.restart();
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    expect(listInbox(server.db).some((t) => t.text === 'typed on a plane')).toBe(true);
    expect(server.db.prepare(`SELECT title FROM nodes WHERE title IN ('Plane area', 'Plane topic', 'Server area') ORDER BY title`).all()).toHaveLength(3);
    expectSame(server.db, phone.db);
  });

  test('an unprepared copy still refuses with not_synced', () => {
    world();
    const phone = add('phone');
    expect(() => phone.engine.run('captureThought', { text: 'too early' })).toThrow(expect.objectContaining({ code: 'not_synced' }) as Error);
  });
});

/** Prepares a copy for its device as the app does at pairing, from the token. */
function prepare(d: TestDevice, kind: 'desktop' | 'phone'): void {
  prepareDeviceCopy(d.db, d.token, { kind, now: server.now() });
}

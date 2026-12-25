import {
  RuleError,
  closeDatabase,
  createDevice,
  exportSnapshot,
  listInbox,
  openDatabase,
  runOperation,
  type AtlasDb,
} from '@atlas/core';
import { SyncHub } from '@atlas/server';
import { afterEach, describe, expect, test } from 'vitest';
import { SyncClient } from './client.js';
import { ProtocolError, parseServerFrame, type Connection, type ConnectionHandlers, type Transport } from './transport.js';
import { FakeTimers, seeded } from './test/harness.js';
import { START, syncedState } from './test/server.js';

/**
 * The engine against the real server hub (`packages/server`, `SyncHub`),
 * with no socket between them: each direction is delivered later, as a
 * network would, never inside the other side's call. The truest end-to-end
 * test short of a real WebSocket; the hub is only a test dependency.
 */

/** A transport straight into the hub. `drop()` loses every open connection, as a network failure would. */
class HubTransport implements Transport {
  private readonly drops = new Set<() => void>();
  constructor(
    private readonly hub: SyncHub,
    private readonly token: string,
  ) {}

  connect(handlers: ConnectionHandlers): Connection {
    let open = true;
    const end = (tellClient: boolean): void => {
      if (!open) return;
      open = false;
      this.drops.delete(drop);
      hubSide.closed();
      if (tellClient) handlers.close({ code: 1006 });
    };
    const drop = (): void => end(true);
    this.drops.add(drop);
    const hubSide = this.hub.attach(
      {
        send: (text) => {
          queueMicrotask(() => {
            if (!open) return;
            const parsed = parseServerFrame(text);
            if (parsed instanceof ProtocolError) handlers.invalid(parsed);
            else handlers.message(parsed);
          });
        },
        close: (code) => {
          queueMicrotask(() => {
            if (open) end(true);
            void code;
          });
        },
      },
      { authorization: `Bearer ${this.token}` },
    );
    queueMicrotask(() => {
      if (open) handlers.open();
    });
    return {
      send: (message) => {
        const text = JSON.stringify(message);
        queueMicrotask(() => {
          if (open) hubSide.receive(text);
        });
      },
      close: () => end(false),
    };
  }

  drop(): void {
    for (const drop of [...this.drops]) drop();
  }
}

let opened: AtlasDb[] = [];
let hubs: SyncHub[] = [];
let engines: SyncClient[] = [];

afterEach(() => {
  for (const engine of engines) engine.stop();
  for (const hub of hubs) hub.close();
  for (const db of opened) if (db.isOpen !== false) closeDatabase(db);
  opened = [];
  hubs = [];
  engines = [];
});

async function quiet(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

function setup(): {
  server: AtlasDb;
  hub: SyncHub;
  device(name: string, kind: 'desktop' | 'phone'): { db: AtlasDb; engine: SyncClient; transport: HubTransport; timers: FakeTimers };
} {
  let time = START.getTime();
  const now = (): Date => new Date((time += 1000));
  const server = openDatabase(':memory:', { now: START, timeZone: 'America/Sao_Paulo' });
  opened.push(server);
  const hub = new SyncHub(server, { now });
  hubs.push(hub);
  return {
    server,
    hub,
    device(name, kind) {
      const { token } = createDevice(server, { actor: 'system', now: now() }, { name, kind });
      const db = openDatabase(':memory:', { now: START, timeZone: 'UTC' });
      opened.push(db);
      const transport = new HubTransport(hub, token);
      const timers = new FakeTimers();
      const engine = new SyncClient({
        db,
        transport,
        timers,
        clock: now,
        random: () => 0.5,
        fetchSnapshot: async () => JSON.parse(JSON.stringify(exportSnapshot(server))) as unknown[],
      });
      engines.push(engine);
      return { db, engine, transport, timers };
    },
  };
}

function expectSame(server: AtlasDb, ...copies: AtlasDb[]): void {
  const expected = syncedState(server);
  for (const copy of copies) {
    const actual = syncedState(copy);
    for (const table of Object.keys(expected)) expect(actual[table], table).toEqual(expected[table]);
  }
}

describe('against the real hub', () => {
  test('first sync, offline changes on both, a live edit, and a redirected conflict end identical', async () => {
    const { server, hub, device } = setup();
    const phone = device('phone', 'phone');
    const laptop = device('laptop', 'desktop');
    phone.engine.start();
    laptop.engine.start();
    await quiet();
    expect(phone.engine.getState().status).toBe('live');
    expect(laptop.engine.getState().status).toBe('live');

    const area = laptop.engine.run('createArea', { title: 'Boat', areaKind: 'area' });
    const topic = laptop.engine.run('createTopic', { areaId: area.id, title: 'Oars' });
    await quiet();
    expect(phone.db.prepare(`SELECT title FROM nodes WHERE id = :id`).get({ id: topic.id })?.['title']).toBe('Oars');

    phone.engine.stop();
    phone.engine.run('createItem', { topicId: topic.id, title: 'Sand the oars' });
    phone.engine.run('captureThought', { text: 'check the spare', matchLimit: 0 });
    laptop.engine.run('trashNode', { nodeId: topic.id });
    laptop.engine.run('captureThought', { text: 'agent note', matchLimit: 0 }, { agent: 'claude' });
    await quiet();
    phone.engine.start();
    await quiet();
    hub.flush();
    await quiet();

    expect(phone.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    expect(laptop.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    const inbox = listInbox(server).map((t) => t.text);
    expect(inbox.some((text) => text.includes('Sand the oars'))).toBe(true);
    expect(inbox).toContain('check the spare');
    expectSame(server, phone.db, laptop.db);
  });

  test('random operations with dropped connections end identical', async () => {
    const { server, hub, device } = setup();
    const phone = device('phone', 'phone');
    const laptop = device('laptop', 'desktop');
    phone.engine.start();
    laptop.engine.start();
    await quiet();
    const next = seeded(7);
    const both = [phone, laptop];
    for (let n = 0; n < 300; n++) {
      const d = both[Math.floor(next() * 2)] ?? phone;
      const roll = next();
      try {
        if (roll < 0.5) {
          d.engine.run('captureThought', { text: `thought zq${n}q`, matchLimit: 0 });
        } else if (roll < 0.7) {
          const ids = d.db.prepare(`SELECT id FROM thoughts ORDER BY id`).all().map((row) => String(row['id']));
          const id = ids[Math.floor(next() * ids.length)];
          if (id !== undefined) d.engine.run('editThought', { thoughtId: id, text: `edited zq${n}q` });
        } else if (roll < 0.8) {
          runOperation(server, { actor: 'user' }, 'captureThought', { text: `server zq${n}q`, matchLimit: 0 });
          hub.flush();
        } else if (roll < 0.88) {
          d.transport.drop();
        } else if (roll < 0.95) {
          d.engine.online();
        } else {
          await quiet();
        }
      } catch (error) {
        if (!(error instanceof RuleError)) throw error;
      }
    }
    for (let round = 0; round < 10; round++) {
      for (const d of both) d.engine.online();
      hub.flush();
      await quiet();
      if (both.every((d) => d.engine.getState().status === 'live' && d.engine.getState().pending === 0)) break;
    }
    for (const d of both) expect(d.engine.getState()).toMatchObject({ status: 'live', pending: 0 });
    expectSame(server, phone.db, laptop.db);
  });
});

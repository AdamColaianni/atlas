import { closeDatabase, createDevice, exportSnapshot, openDatabase, type AtlasDb } from '@atlas/core';
import { SyncHub, type SyncHubOptions } from '@atlas/server';
import { SyncClient } from '../client.js';
import { ProtocolError, parseServerFrame, type Connection, type ConnectionHandlers, type Transport } from '../transport.js';
import { FakeTimers, asEarlierVersion } from './harness.js';
import { START, syncedState } from './server.js';

/**
 * Devices against the real server hub (`packages/server`, `SyncHub`), with
 * no socket between them: each direction is delivered later, as a network
 * would, never inside the other side's call. For tests of what two devices
 * and the server end up holding.
 */

/** A transport straight into the hub. It keeps the text of every message the device sent. */
export class HubTransport implements Transport {
  private readonly drops = new Set<() => void>();
  readonly sent: string[] = [];
  constructor(
    private readonly hub: SyncHub,
    private readonly token: string,
  ) {}

  connect(handlers: ConnectionHandlers): Connection {
    let open = true;
    const end = (tellClient: boolean, code = 1006): void => {
      if (!open) return;
      open = false;
      this.drops.delete(drop);
      hubSide.closed();
      if (tellClient) handlers.close({ code });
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
            if (open) end(true, code);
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
        this.sent.push(text);
        queueMicrotask(() => {
          if (open) hubSide.receive(text);
        });
      },
      close: () => end(false),
    };
  }

  /** Loses every open connection, as a network failure would. */
  drop(): void {
    for (const drop of [...this.drops]) drop();
  }
}

export async function quiet(): Promise<void> {
  for (let i = 0; i < 80; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

export interface HubDevice {
  readonly id: string;
  readonly db: AtlasDb;
  readonly engine: SyncClient;
  readonly transport: HubTransport;
  readonly timers: FakeTimers;
  /** Snapshots this device has fetched. */
  fetches: number;
}

export interface HubWorld {
  readonly server: AtlasDb;
  readonly hub: SyncHub;
  /** The server's clock: each call is a second later. */
  now(): Date;
  /** A new device with an empty copy. `clock` is the device's own clock, when it is not the server's. */
  device(name: string, kind: 'desktop' | 'phone', clock?: () => Date): HubDevice;
  /** Runs until every given device is live with an empty queue, or the rounds run out. */
  converge(devices: readonly HubDevice[], rounds?: number): Promise<void>;
  close(): void;
}

export function hubWorld(options: SyncHubOptions = {}): HubWorld {
  let time = START.getTime();
  const now = (): Date => new Date((time += 1000));
  const server = openDatabase(':memory:', { now: START, timeZone: 'America/Sao_Paulo' });
  const hub = new SyncHub(server, { now, ...options });
  const devices: HubDevice[] = [];
  return {
    server,
    hub,
    now,
    device(name, kind, clock) {
      const { token, device } = createDevice(server, { actor: 'system', now: now() }, { name, kind });
      const db = openDatabase(':memory:', { now: START, timeZone: 'UTC' });
      const transport = new HubTransport(hub, token);
      const timers = new FakeTimers();
      const made: HubDevice = {
        id: device.id,
        db,
        transport,
        timers,
        fetches: 0,
        engine: asEarlierVersion(new SyncClient({
          db,
          transport,
          timers,
          clock: clock ?? now,
          random: () => 0.5,
          fetchSnapshot: async () => {
            made.fetches++;
            return JSON.parse(JSON.stringify(exportSnapshot(server))) as unknown[];
          },
        })),
      };
      devices.push(made);
      return made;
    },
    async converge(list, rounds = 12) {
      for (let round = 0; round < rounds; round++) {
        hub.flush();
        await quiet();
        if (list.every((d) => d.engine.getState().status === 'live' && d.engine.getState().pending === 0)) return;
        for (const d of list) d.timers.runNext();
        await quiet();
      }
    },
    close() {
      for (const d of devices) {
        d.engine.stop();
        closeDatabase(d.db);
      }
      hub.close();
      closeDatabase(server);
    },
  };
}

/**
 * Every place a piece of text sits in a database, in any letter case: every
 * table, the search index's own tables and the sync bookkeeping included.
 */
export function placesHolding(db: AtlasDb, needle: string): string[] {
  const wanted = needle.toLowerCase();
  const hits: string[] = [];
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all()
    .map((row) => String(row['name']));
  for (const table of tables) {
    let rows: Record<string, unknown>[];
    try {
      rows = db.prepare(`SELECT * FROM "${table}"`).all();
    } catch {
      continue;
    }
    for (const row of rows) {
      for (const [column, value] of Object.entries(row)) {
        const text = typeof value === 'string' ? value : value instanceof Uint8Array ? Buffer.from(value).toString('latin1') : '';
        if (text.toLowerCase().includes(wanted)) hits.push(`${table}.${column}`);
      }
    }
  }
  return [...new Set(hits)];
}

/** Whether each copy holds exactly what the server holds, table by table. Returns the tables that differ, by device. */
export function differences(server: AtlasDb, ...copies: readonly HubDevice[]): string[] {
  const expected = syncedState(server);
  const out: string[] = [];
  for (const copy of copies) {
    const actual = syncedState(copy.db);
    for (const table of Object.keys(expected)) {
      if (JSON.stringify(actual[table]) !== JSON.stringify(expected[table])) out.push(`${copy.id}: ${table}`);
    }
  }
  return out;
}

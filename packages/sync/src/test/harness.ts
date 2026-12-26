import { closeDatabase, listPending, openDatabase, type AtlasDb } from '@atlas/core';
import { asMadeBefore } from '@atlas/core/fixtures';
import { SyncClient, type ChangeNotice, type RunOptions, type SnapshotFetcher, type SyncClientOptions, type SyncState } from '../client.js';
import type { MemoryTransport } from '../memory.js';
import type { TimerHandle, Timers } from '../timers.js';
import { START, TestServer, settle } from './server.js';

/** Timers the test moves by hand. */
export class FakeTimers implements Timers {
  now = 0;
  private nextId = 1;
  private readonly tasks = new Map<number, { at: number; ms: number; fn: () => void }>();

  set(fn: () => void, ms: number): TimerHandle {
    const id = this.nextId++;
    this.tasks.set(id, { at: this.now + ms, ms, fn });
    return id;
  }

  clear(handle: TimerHandle): void {
    this.tasks.delete(handle as number);
  }

  time(): number {
    return this.now;
  }

  /** The waits of the timers still set, as they were asked for. */
  pending(): number[] {
    return [...this.tasks.values()].map((task) => task.ms);
  }

  /** Runs every timer due within `ms`, in order, and moves the clock on. */
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of this.tasks) if (entry[1].at <= target && (next === undefined || entry[1].at < next[1].at)) next = entry;
      if (next === undefined) break;
      this.tasks.delete(next[0]);
      this.now = next[1].at;
      next[1].fn();
    }
    this.now = target;
  }

  /** Runs the next timer, whenever it is due. Returns its wait, or null when none is set. */
  runNext(): number | null {
    let next: [number, { at: number; ms: number; fn: () => void }] | undefined;
    for (const entry of this.tasks) if (next === undefined || entry[1].at < next[1].at) next = entry;
    if (next === undefined) return null;
    this.tasks.delete(next[0]);
    this.now = next[1].at;
    next[1].fn();
    return next[1].ms;
  }
}

export interface TestDevice {
  readonly name: string;
  readonly id: string;
  readonly token: string;
  readonly db: AtlasDb;
  readonly transport: MemoryTransport;
  readonly timers: FakeTimers;
  engine: SyncClient;
  readonly notices: ChangeNotice[];
  readonly states: SyncState[];
  /** How many times the device fetched a snapshot. */
  fetches: number;
  /** Makes a new engine on the same database, as an app restart does. */
  restart(): SyncClient;
  pending(): number;
}

export interface DeviceOptions {
  readonly kind?: 'desktop' | 'phone';
  /** Replaces the snapshot fetcher. */
  readonly fetchSnapshot?: (server: TestServer, context: Parameters<SnapshotFetcher>[0]) => ReturnType<SnapshotFetcher>;
  readonly engine?: Partial<SyncClientOptions>;
}

/**
 * The engine as an app of an earlier version ran it: it takes checklist steps
 * and attachments from its user, which are refused now. Queues and other
 * devices still hold those, so sync has to go on carrying them.
 */
export function asEarlierVersion(engine: SyncClient): SyncClient {
  const run = engine.run.bind(engine) as (name: string, input: unknown, options?: RunOptions) => unknown;
  engine.run = ((name: string, input: unknown, options?: RunOptions) => asMadeBefore(() => run(name, input, options))) as SyncClient['run'];
  return engine;
}

export function device(server: TestServer, name: string, options: DeviceOptions = {}): TestDevice {
  const { id, token } = server.addDevice(name, options.kind ?? 'phone');
  const db = openDatabase(':memory:', { now: START, timeZone: 'UTC' });
  const transport = server.transport(token);
  const timers = new FakeTimers();
  const made: TestDevice = {
    name,
    id,
    token,
    db,
    transport,
    timers,
    engine: undefined as unknown as SyncClient,
    notices: [],
    states: [],
    fetches: 0,
    restart() {
      made.engine.stop();
      made.engine = build();
      return made.engine;
    },
    pending() {
      return listPending(db).length;
    },
  };
  const build = (): SyncClient => {
    const engine = new SyncClient({
      db,
      transport,
      timers,
      clock: () => server.now(),
      random: () => 0.5,
      fetchSnapshot: (context) => {
        made.fetches++;
        return options.fetchSnapshot ? options.fetchSnapshot(server, context) : Promise.resolve(server.snapshot());
      },
      ...options.engine,
    });
    engine.onChange((notice) => made.notices.push(notice));
    engine.subscribe((state) => made.states.push(state));
    return asEarlierVersion(engine);
  };
  made.engine = build();
  return made;
}

/**
 * Delivers messages and runs the next timer, again and again, until the
 * device is live: for paths that wait out a backoff (a snapshot after a
 * divergence). Gives up after `rounds` timers.
 */
export async function untilLive(d: TestDevice, rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await settle(d.transport);
    if (d.engine.getState().status === 'live') return;
    if (d.timers.runNext() === null) break;
  }
  await settle(d.transport);
}

export function closeAll(server: TestServer, devices: readonly TestDevice[]): void {
  for (const d of devices) {
    d.engine.stop();
    if (d.db.isOpen !== false) closeDatabase(d.db);
  }
  if (server.db.isOpen !== false) server.close();
}

/** A small seeded generator, so a failure can be run again. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

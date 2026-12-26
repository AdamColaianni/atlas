import { closeDatabase, openDatabase, prepareDeviceCopy, type AtlasDb, type OperationInput, type OperationName, type OperationResult } from '@atlas/core';
import { asMadeBefore } from '@atlas/core/fixtures';
import { MemoryTransport, SyncClient, serveFacade, type FacadeHost, type FacadeHostOptions } from '@atlas/sync';
import { closeAll, device, untilLive, type TestDevice } from '../../../sync/src/test/harness.js';
import { TestServer, settle as settleTransport } from '../../../sync/src/test/server.js';
import { seed, type SeedIds } from '../../dev/seed.ts';
import { forgetDevicePreferences } from '../data/device.js';
import { AtlasRuntime, type RunOutcome } from '../data/runtime.js';
import { createFacadeClient, type Facade } from '../facade/client.js';
import { createMemoryChannel, type MemoryChannel } from '../facade/memory-channel.js';
import { createWebSocketChannel, REFUSED_CLOSE_CODE, type SocketEventLike, type SocketLike } from '../facade/websocket-channel.js';

/**
 * A whole device for a test: a real core database prepared as a device's
 * copy, the real sync engine on it (never connected, as a device offline
 * is), the real `serveFacade`, and the screens' client over the in-memory
 * channel. Nothing is faked between a view model and the rules.
 */

/** An operation's result, for a test that needs it: throws unless it was applied and its answer arrived. */
export function made<N extends OperationName>(outcome: RunOutcome<N>): NonNullable<OperationResult<N>> {
  if (!outcome.ok) throw new Error(`${outcome.error.code}: ${outcome.error.message}`);
  if (outcome.value === null || outcome.value === undefined) throw new Error('The operation was applied, and its answer did not arrive.');
  return outcome.value as NonNullable<OperationResult<N>>;
}

/** A checklist step an earlier version made on this copy. Nothing makes one now; the screens must still say nothing of it. */
export function earlierStep(world: Pick<World, 'engine'>, itemId: string, title: string): string {
  return asMadeBefore(() => world.engine.run('addStep', { itemId, title })).id;
}

/** A Wednesday. */
export const NOW = new Date('2027-03-10T15:00:00.000Z');
export const TODAY = '2027-03-10';

/** A well-formed device token that names no real device. */
const TOKEN = 'atlas_01HZZZZZZZZZZZZZZZZZZZZZZZ_abcdefghijklmnopqrstuvwx';

export interface World {
  readonly db: AtlasDb;
  readonly engine: SyncClient;
  readonly host: FacadeHost;
  readonly channel: MemoryChannel;
  readonly facade: Facade;
  readonly runtime: AtlasRuntime;
  readonly ids: SeedIds;
  /** The clock every operation and read uses. Tests may move it. */
  now: Date;
  /** Resolves when every message in flight has arrived and been handled. */
  settle(): Promise<void>;
  close(): void;
}

export interface WorldOptions {
  /** Leave the copy empty. */
  readonly empty?: boolean;
  readonly now?: Date;
  /** Answers the facade's host calls, as an app's host does. Left out, they are refused as `unsupported`. */
  readonly hostCalls?: FacadeHostOptions['hostCalls'];
}

export function createWorld(options: WorldOptions = {}): World {
  // Another device: nothing an earlier test chose or typed is on it. (Its storage, where a test gives it one, is the test's own.)
  forgetDevicePreferences();
  const start = options.now ?? NOW;
  const db = openDatabase(':memory:', { now: start, timeZone: 'UTC' });
  prepareDeviceCopy(db, TOKEN, { kind: 'desktop', now: start });
  const world = { now: start } as { now: Date };
  const engine = new SyncClient({
    db,
    transport: new MemoryTransport(),
    fetchSnapshot: () => Promise.reject(new Error('This copy is offline.')),
    clock: () => world.now,
  });
  const ids = options.empty === true ? emptyIds() : seed((name, input) => engine.run(name, input), start.toISOString().slice(0, 10));
  const channel = createMemoryChannel();
  const host = serveFacade({ engine, db, viewer: 'user', post: channel.deliver, clock: () => world.now, ...(options.hostCalls !== undefined ? { hostCalls: options.hostCalls } : {}) });
  channel.serve((request) => host.handle(request));
  const facade = createFacadeClient(channel);
  const runtime = new AtlasRuntime({ facade, channel });
  runtime.start();
  return Object.assign(world, {
    db,
    engine,
    host,
    channel,
    facade,
    runtime,
    ids,
    settle: () => channel.settled(),
    close(): void {
      if (db.isOpen === false) return;
      runtime.stop();
      facade.close();
      host.close();
      engine.stop();
      closeDatabase(db);
    },
  });
}

function emptyIds(): SeedIds {
  const none = new Proxy({}, { get: () => '' }) as Record<string, string>;
  return { areas: none, topics: none, items: none, periods: none, lists: none, thoughts: none } as SeedIds;
}

// ------------------------------------------------------------ synced world

export interface SyncedWorld {
  readonly server: TestServer;
  readonly laptop: TestDevice;
  readonly facade: Facade;
  readonly runtime: AtlasRuntime;
  readonly channel: MemoryChannel;
  /** Runs operations as an agent would through its own host, in one batch. Returns the batch id. */
  agentBatch(summary: string, work: (run: <N extends OperationName>(name: N, input: OperationInput<N>) => OperationResult<N>) => void): string;
  settle(): Promise<void>;
  close(): void;
}

/**
 * A desktop that has synced with a server (sync's own test server, built
 * from core's functions): what an agent's changes need, since only a synced
 * desktop runs operations for an agent.
 */
export async function createSyncedWorld(): Promise<SyncedWorld> {
  const server = new TestServer();
  const laptop = device(server, 'laptop', { kind: 'desktop' });
  laptop.engine.start();
  await untilLive(laptop);
  const channel = createMemoryChannel();
  const host = serveFacade({ engine: laptop.engine, db: laptop.db, viewer: 'user', post: channel.deliver, clock: () => server.now() });
  channel.serve((request) => host.handle(request));
  const facade = createFacadeClient(channel);
  const runtime = new AtlasRuntime({ facade, channel });
  runtime.start();
  const settle = async (): Promise<void> => {
    await settleTransport(laptop.transport);
    await channel.settled();
  };
  let closed = false;
  return {
    server,
    laptop,
    facade,
    runtime,
    channel,
    agentBatch(summary, work) {
      const batch = laptop.engine.run('startBatch', { summary }, { agent: 'claude' });
      work((name, input) => laptop.engine.run(name, input, { agent: 'claude', batchId: batch.id }));
      return batch.id;
    },
    settle,
    close(): void {
      if (closed) return;
      closed = true;
      runtime.stop();
      facade.close();
      host.close();
      closeAll(server, [laptop]);
    },
  };
}

// ------------------------------------------------------------- flaky world

/** A socket a test opens and drops by hand, in front of a real facade host. */
class HandSocket implements SocketLike {
  readyState = 0;
  private readonly handlers = new Map<string, ((event: SocketEventLike) => void)[]>();
  constructor(private readonly onSend: (message: unknown) => void) {}
  addEventListener(type: string, listener: (event: SocketEventLike) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), listener]);
  }
  send(data: string): void {
    this.onSend(JSON.parse(data));
  }
  close(): void {
    this.readyState = 3;
  }
  fire(type: string, event: SocketEventLike = {}): void {
    for (const handler of this.handlers.get(type) ?? []) handler(event);
  }
}

export interface FlakyWorld {
  readonly world: World;
  /** A runtime of its own, over the page's real WebSocket channel and a socket the test drives. */
  readonly runtime: AtlasRuntime;
  /** From now on the page hears nothing the copy says: the socket is dying, and the copy still acts on what it gets. */
  loseAnswers(): void;
  /** The socket closes. */
  drop(): void;
  /** The page's next socket opens. With `forgot`, the copy's host no longer remembers this page (it was restarted, or the session expired). */
  comeBack(options?: { readonly forgot?: boolean }): void;
  /** The page's next socket is refused: the host's secret changed. */
  refuseNext(): void;
  /** Lets everything in flight arrive. */
  settle(): Promise<void>;
  close(): void;
}

/**
 * A device whose page reaches the copy over the WebSocket channel, with a
 * socket that can lose answers, drop, come back to a host that forgot it, or
 * be refused: what a real page meets when its host restarts.
 */
export async function createFlakyWorld(options: WorldOptions = {}): Promise<FlakyWorld> {
  const world = createWorld(options);
  let current: HandSocket | null = null;
  let deaf = false;
  const toPage = (message: unknown): void => {
    const socket = current;
    if (socket === null || deaf || socket.readyState !== 1) return;
    const data = JSON.stringify(message);
    queueMicrotask(() => {
      if (current === socket && !deaf && socket.readyState === 1) socket.fire('message', { data });
    });
  };
  let host = serveFacade({ engine: world.engine, db: world.db, viewer: 'user', post: toPage, clock: () => world.now });
  const sockets: HandSocket[] = [];
  let reconnect: (() => void) | null = null;
  const channel = createWebSocketChannel({
    url: 'ws://127.0.0.1:1',
    secret: 'a-test-secret',
    create: () => {
      const socket = new HandSocket((message) => {
        if ((message as { kind?: unknown }).kind !== 'hello') host.handle(message);
      });
      sockets.push(socket);
      return socket;
    },
    timers: {
      // Reconnects wait for the test; the bounds on a request never fire here.
      set: (fn, ms) => {
        if (ms < 1000) reconnect = fn;
        return fn;
      },
      clear: (handle) => {
        if (reconnect === handle) reconnect = null;
      },
    },
  });
  const facade = createFacadeClient(channel);
  const runtime = new AtlasRuntime({ facade, channel, timeoutMs: 0, reads: { timeoutMs: 0 } });
  const up = (): void => {
    const socket = sockets.at(-1) as HandSocket;
    current = socket;
    deaf = false;
    socket.readyState = 1;
    socket.fire('open');
    socket.fire('message', { data: JSON.stringify({ kind: 'ready' }) });
  };
  const next = (): void => {
    const fn = reconnect;
    reconnect = null;
    if (fn === null) throw new Error('The channel is not waiting to reconnect.');
    fn();
  };
  const settle = async (): Promise<void> => {
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  up();
  runtime.start();
  await settle();
  return {
    world,
    runtime,
    loseAnswers: () => {
      deaf = true;
    },
    drop: () => {
      const socket = current;
      if (socket === null) return;
      socket.readyState = 3;
      socket.fire('close', { code: 1006 });
    },
    comeBack: ({ forgot = false } = {}) => {
      if (forgot) {
        host.close();
        host = serveFacade({ engine: world.engine, db: world.db, viewer: 'user', post: toPage, clock: () => world.now });
      }
      next();
      up();
    },
    refuseNext: () => {
      next();
      const socket = sockets.at(-1) as HandSocket;
      socket.readyState = 3;
      socket.fire('close', { code: REFUSED_CLOSE_CODE });
    },
    settle,
    close: () => {
      runtime.stop();
      facade.close();
      channel.close?.();
      host.close();
      world.close();
    },
  };
}

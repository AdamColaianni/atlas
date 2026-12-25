import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isUlid } from '@atlas/core';
import { serveFacade } from '@atlas/sync';
import { FacadeClient } from '@atlas/sync/client';
import { operationNames, ulid, type OperationName } from '@atlas/core';
import { createFacadeClient } from '../facade/client.js';
import { createMemoryChannel } from '../facade/memory-channel.js';
import { createWebSocketChannel } from '../facade/websocket-channel.js';
import { createFlakyWorld, createWorld, type FlakyWorld, type World } from '../test/world.js';
import { AtlasRuntime, NEVER_OFFERED, syncMarkOf } from './runtime.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => world.close());

describe('run', () => {
  it('returns the operation result, typed, with the operation id it made', async () => {
    const outcome = await world.runtime.run('renameNode', { nodeId: world.ids.items.rearTire, title: 'Replace the back tire' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value?.title).toBe('Replace the back tire');
    expect(isUlid(outcome.opId)).toBe(true);
    // The id is the one the copy recorded: history knows the operation by it.
    const events = await world.facade.read('listVisibleEventsForNode', { nodeId: world.ids.items.rearTire });
    expect(events.some((event) => event.opId === outcome.opId)).toBe(true);
  });

  it('makes a new operation id for every call', async () => {
    const a = await world.runtime.run('markDone', { nodeId: world.ids.items.rearTire });
    const b = await world.runtime.run('reopen', { nodeId: world.ids.items.rearTire });
    expect(a.opId).not.toBe(b.opId);
  });

  it('resolves with the refusal and its rule code, and never rejects', async () => {
    const missing = await world.runtime.run('markDone', { nodeId: '01HZZZZZZZZZZZZZZZZZZZZZZZ' });
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    expect(missing.error.code).toBe('not_found');
    expect(missing.error.name).toBe('FacadeError');

    const invalid = await world.runtime.run('setSetting', { key: 'do_next_limit', value: 999 });
    expect(invalid.ok === false && invalid.error.code).toBe('invalid_input');

    // A fact is not a thing to do: core's rule, reported with core's code.
    const wrong = await world.runtime.run('markDone', { nodeId: world.ids.items.shears });
    expect(wrong.ok).toBe(false);
    expect(wrong.ok === false && typeof wrong.error.code).toBe('string');
  });

  it('counts operations on their way', async () => {
    const seen: number[] = [];
    world.runtime.running.subscribe(() => seen.push(world.runtime.running.get()));
    await world.runtime.run('markDone', { nodeId: world.ids.items.rearTire });
    expect(seen).toEqual([1, 0]);
  });
});

describe('undo', () => {
  it('offers the last operation and takes it back', async () => {
    const { runtime, ids } = world;
    const done = await runtime.run('markDone', { nodeId: ids.items.rearTire });
    expect(runtime.undoable.get()).toEqual({ kind: 'operation', opId: done.opId, name: 'markDone' });
    const undone = await runtime.undoLast();
    expect(undone?.ok).toBe(true);
    expect(runtime.undoable.get()).toBeNull();
    expect((await world.facade.read('getNode', { nodeId: ids.items.rearTire })).node.status).toBe('open');
    expect(await runtime.undoLast()).toBeNull();
  });

  it('does not offer a refused operation, a quiet one, or one that cannot be undone', async () => {
    const { runtime, ids } = world;
    await runtime.run('markDone', { nodeId: '01HZZZZZZZZZZZZZZZZZZZZZZZ' });
    expect(runtime.undoable.get()).toBeNull();
    await runtime.run('captureThought', { text: 'quiet', matchLimit: 0 }, { quiet: true });
    expect(runtime.undoable.get()).toBeNull();
    const emptied = await runtime.run('emptyTrash', { nodeIds: [ids.items.seedCatalog] });
    expect(emptied.ok).toBe(true);
    expect(runtime.undoable.get()).toBeNull();
  });

  it('never offers an older change once a later one was made that is not offered', async () => {
    const { runtime, ids } = world;
    const title = async (): Promise<string> => (await world.facade.read('getNode', { nodeId: ids.items.brake })).node.title;
    const before = await title();

    // A change that cannot be undone came after: undo must not reach past it.
    await runtime.run('renameNode', { nodeId: ids.items.brake, title: 'Renamed once' });
    await runtime.run('emptyTrash', {});
    expect(runtime.undoable.get()).toBeNull();
    expect(await runtime.undoLast()).toBeNull();
    expect(await title()).toBe('Renamed once');

    // A quiet change came after.
    await runtime.run('renameNode', { nodeId: ids.items.brake, title: 'Renamed twice' });
    await runtime.run('captureThought', { text: 'quiet', matchLimit: 0 }, { quiet: true });
    expect(runtime.undoable.get()).toBeNull();

    // A rule's refusal changed nothing, so the change before it is still the last one.
    const renamed = await runtime.run('renameNode', { nodeId: ids.items.brake, title: 'Renamed three times' });
    const refused = await runtime.run('markDone', { nodeId: '01HZZZZZZZZZZZZZZZZZZZZZZZ' });
    expect(refused.ok === false && refused.uncertain).toBe(false);
    expect(runtime.undoable.get()).toMatchObject({ opId: renamed.opId });
    expect(before).not.toBe('Renamed three times');
  });

  it('stops offering the older change when it is not known whether a later one was applied', async () => {
    const channel = createMemoryChannel();
    const host = serveFacade({ engine: world.engine, db: world.db, viewer: 'user', post: channel.deliver });
    channel.serve((request) => host.handle(request));
    const runtime = new AtlasRuntime({ facade: createFacadeClient(channel), channel, timeoutMs: 20 });
    const renamed = await runtime.run('renameNode', { nodeId: world.ids.items.brake, title: 'Renamed' });
    expect(runtime.undoable.get()).toMatchObject({ opId: renamed.opId });
    // The request goes out and nothing comes back.
    channel.serve(() => undefined);
    const lost = await runtime.run('markDone', { nodeId: world.ids.items.brake });
    expect(lost).toMatchObject({ ok: false, uncertain: true, error: { code: 'timeout' } });
    expect(runtime.undoable.get()).toBeNull();
    host.close();
  });

  it('undoes once when asked twice in one tick', async () => {
    const { runtime, ids } = world;
    const before = (await world.facade.read('getNode', { nodeId: ids.items.rearTire })).node.title;
    await runtime.run('renameNode', { nodeId: ids.items.rearTire, title: 'x1' });
    const [first, second] = await Promise.all([runtime.undoLast(), runtime.undoLast()]);
    expect(first?.ok).toBe(true);
    expect(second).toBeNull();
    expect((await world.facade.read('getNode', { nodeId: ids.items.rearTire })).node.title).toBe(before);
  });

  it('an operation that wrote nothing takes no undo slot', async () => {
    const { runtime, ids } = world;
    const renamed = await runtime.run('renameNode', { nodeId: ids.items.brake, title: 'Renamed' });
    const events = (): number => Number(world.db.prepare('SELECT count(*) AS n FROM events').get()?.['n']);
    // Put where it already is: core accepts it and writes no row.
    await world.facade.run('reorderNode', { nodeId: ids.items.tomatoSeeds, place: 'end' });
    await world.settle();
    const count = events();
    const same = await runtime.run('reorderNode', { nodeId: ids.items.tomatoSeeds, place: 'end' });
    await world.settle();
    expect(same.ok ? 'ok' : same.error.message).toBe('ok');
    expect(events()).toBe(count);
    expect(runtime.undoable.get()).toMatchObject({ opId: renamed.opId });
  });

  it('never offers what core refuses to undo, and offers everything else', async () => {
    const { runtime, ids } = world;
    // Each never-offered operation that can be run here is refused by core when undone.
    const emptied = await runtime.run('emptyTrash', { nodeIds: [ids.items.seedCatalog] });
    expect(emptied.ok).toBe(true);
    expect(await runtime.run('undoOperation', { opId: emptied.opId })).toMatchObject({ ok: false });
    const scrubbed = await runtime.run('scrubThought', { thoughtId: ids.thoughts.bikeBell });
    expect(scrubbed.ok).toBe(true);
    expect(await runtime.run('undoOperation', { opId: scrubbed.opId })).toMatchObject({ ok: false });
    for (const name of NEVER_OFFERED) expect(operationNames, name).toContain(name);
    // The set is exactly these; an operation core adds is offered unless it is added here on purpose.
    expect([...NEVER_OFFERED].sort()).toEqual(['emptyTrash', 'scrubThought', 'startBatch', 'undoBatch', 'undoOperation'] satisfies OperationName[]);
  });

  it('runs several operations as one batch and undoes them with one action', async () => {
    const { runtime, ids, facade } = world;
    const batch = await runtime.runBatch('Archive 2 items', [
      { name: 'archiveNode', input: { nodeId: ids.items.brake } },
      { name: 'archiveNode', input: { nodeId: ids.items.frontWheel } },
    ]);
    expect(batch.ok && batch.refused).toBe(0);
    if (!batch.ok) return;
    expect(runtime.undoable.get()).toEqual({ kind: 'batch', batchId: batch.batchId, summary: 'Archive 2 items' });
    expect((await facade.read('getBatch', { batchId: batch.batchId })).summary).toBe('Archive 2 items');
    expect((await facade.read('getNode', { nodeId: ids.items.brake })).node.archivedAt).not.toBeNull();

    const undone = await runtime.undoLast();
    expect(undone?.ok).toBe(true);
    expect((await facade.read('getNode', { nodeId: ids.items.brake })).node.archivedAt).toBeNull();
    expect((await facade.read('getNode', { nodeId: ids.items.frontWheel })).node.archivedAt).toBeNull();
    expect((await facade.read('getBatch', { batchId: batch.batchId })).undoneAt).not.toBeNull();
  });

  it('tries every call of a batch and counts the refused ones', async () => {
    const { runtime, ids } = world;
    const batch = await runtime.runBatch('Mixed', [
      { name: 'archiveNode', input: { nodeId: '01HZZZZZZZZZZZZZZZZZZZZZZZ' } },
      { name: 'archiveNode', input: { nodeId: ids.items.brake } },
    ]);
    expect(batch.ok && batch.refused).toBe(1);
    expect(batch.ok && batch.outcomes.map((outcome) => outcome.ok)).toEqual([false, true]);
    expect(runtime.undoable.get()?.kind).toBe('batch');
  });

  it('stops offering an undo the copy refuses', async () => {
    const { runtime, ids } = world;
    const done = await runtime.run('markDone', { nodeId: ids.items.rearTire });
    // Taken back another way first, so the offered undo is refused.
    await world.facade.run('undoOperation', { opId: done.opId });
    const again = await runtime.undoLast();
    expect(again?.ok).toBe(false);
    expect(runtime.undoable.get()).toBeNull();
  });
});

describe('sync mark', () => {
  it('reduces the engine state to the one mark the screens may show', () => {
    expect(syncMarkOf('live')).toBe('connected');
    expect(syncMarkOf('catching-up')).toBe('connected');
    expect(syncMarkOf('offline')).toBe('offline');
    expect(syncMarkOf('connecting')).toBe('offline');
    expect(syncMarkOf('error')).toBe('offline');
    expect(syncMarkOf('needs-update')).toBe('needs-update');
    expect(syncMarkOf('signed-out')).toBe('signed-out');
  });

  it('tells the stops that have words of their own from any other stop, by the error’s code', () => {
    expect(syncMarkOf('error', 'ahead_of_server')).toBe('server-behind');
    expect(syncMarkOf('error', 'giving_record')).toBe('giving-record');
    expect(syncMarkOf('error', 'server_restoring')).toBe('server-restoring');
    expect(syncMarkOf('error', 'server_disagrees')).toBe('server-disagrees');
    expect(syncMarkOf('error', 'wrong_server')).toBe('wrong-server');
    // Any other stop, and a stop with no code, is plain offline.
    for (const code of ['wrong_device', 'snapshot_loop', 'internal', '', null]) expect(syncMarkOf('error', code)).toBe('offline');
    // The code alone decides nothing: an old error kept beside a later state changes no mark.
    expect(syncMarkOf('live', 'ahead_of_server')).toBe('connected');
    expect(syncMarkOf('offline', 'wrong_server')).toBe('offline');
    expect(syncMarkOf('connecting', 'ahead_of_server')).toBe('offline');
    expect(syncMarkOf('signed-out', 'wrong_server')).toBe('signed-out');
  });

  it('reads the mark from the copy: a copy that never connected is offline', async () => {
    await world.settle();
    expect(world.runtime.syncMark.get()).toBe('offline');
  });

  it('says nothing about sync before the copy has, and nothing it cannot know', async () => {
    const channel = createMemoryChannel();
    const host = serveFacade({ engine: world.engine, db: world.db, viewer: 'user', post: channel.deliver });
    channel.serve((request) => host.handle(request));
    const runtime = new AtlasRuntime({ facade: createFacadeClient(channel), channel });
    expect(runtime.syncMark.get()).toBe('unknown');
    expect(runtime.link.get()).toBe('unknown');
    const stop = runtime.start();
    await channel.settled();
    expect(runtime.syncMark.get()).toBe('offline');
    expect(runtime.link.get()).toBe('reachable');
    channel.setLink(false);
    expect(runtime.link.get()).toBe('unreachable');
    expect(runtime.syncMark.get()).toBe('unknown');
    channel.setLink(true);
    await channel.settled();
    expect(runtime.syncMark.get()).toBe('offline');
    stop();
    host.close();
  });

  it('a state that is not one changes no mark', async () => {
    await world.settle();
    world.channel.deliver({ kind: 'state', state: { status: 'live' } });
    world.channel.deliver({ kind: 'state', state: { status: 'splendid', pending: 0, held: 0, lastError: null } });
    await world.settle();
    expect(world.runtime.syncMark.get()).toBe('offline');
  });

  /**
   * Sync stays invisible: nothing a component can reach from `useAtlas()`
   * is the facade client, its state, its listeners, or its queue. This walks
   * every object reachable from the runtime by any property, its own or
   * inherited, enumerable or not, and looks at each name and each value.
   */
  it('hands a component nothing of the sync engine', async () => {
    // `useAtlas()` returns this very object (`hooks.test.tsx` checks that).
    await world.runtime.reads.load('listAreas');
    const result = { current: world.runtime };
    const FORBIDDEN = ['facade', 'channel', 'state', 'onState', 'onChange', 'retryHeld', 'pending', 'held', 'failing', 'lastError', 'engine', 'post', 'onMessage'];
    const seen = new Set<unknown>();
    const found: string[] = [];
    const walk = (value: unknown, path: string, depth: number): void => {
      if ((typeof value !== 'object' && typeof value !== 'function') || value === null || seen.has(value) || depth > 8) return;
      seen.add(value);
      if (value instanceof FacadeClient) found.push(`${path} is the facade client`);
      for (let holder: object | null = value; holder !== null && holder !== Object.prototype && holder !== Function.prototype; holder = Object.getPrototypeOf(holder) as object | null) {
        for (const key of Reflect.ownKeys(holder)) {
          const name = String(key);
          if (FORBIDDEN.includes(name)) found.push(`${path}.${name}`);
          const described = Object.getOwnPropertyDescriptor(holder, key);
          if (described !== undefined && 'value' in described) walk(described.value, `${path}.${name}`, depth + 1);
        }
      }
      if (value instanceof Map) for (const [key, one] of value) walk(one, `${path}<${String(key)}>`, depth + 1);
      if (value instanceof Set) for (const one of value) walk(one, `${path}<>`, depth + 1);
    };
    walk(result.current, 'runtime', 0);
    expect(seen.size).toBeGreaterThan(20);
    expect(found).toEqual([]);
    // The walk does find such a thing when there is one.
    const leaky = Object.assign(Object.create(null) as object, { inner: { facade: world.facade } });
    seen.clear();
    walk(leaky, 'leaky', 0);
    expect(found).toContain('leaky.inner.facade is the facade client');
    expect(found).toContain('leaky.inner.facade.retryHeld');
    expect(found).toContain('leaky.inner.facade.onState');
  });
});

describe('the copy and the channel', () => {
  let flaky: FlakyWorld | undefined;
  afterEach(() => {
    flaky?.close();
    flaky = undefined;
  });
  const rows = (text: string): number => Number(flaky?.world.db.prepare('SELECT count(*) AS n FROM thoughts WHERE text = ?').get(text)?.['n']);

  it('a run the host forgot is reported as applied, never as refused, and is the change undo takes back', async () => {
    flaky = await createFlakyWorld();
    const { runtime } = flaky;
    await runtime.run('renameNode', { nodeId: flaky.world.ids.items.brake, title: 'An older change' });
    flaky.loseAnswers();
    const run = runtime.run('captureThought', { text: 'typed once, host forgot', matchLimit: 0 });
    await flaky.settle();
    flaky.drop();
    flaky.comeBack({ forgot: true });
    const outcome = await run;
    expect(outcome).toEqual({ ok: true, value: null, opId: outcome.opId });
    expect(rows('typed once, host forgot')).toBe(1);
    expect(await runtime.rowsWrittenBy(outcome.opId, 'thoughts')).toHaveLength(1);
    // The slot names this change, not the rename before it.
    expect(runtime.undoable.get()).toEqual({ kind: 'operation', opId: outcome.opId, name: 'captureThought' });
  });

  it('a run answered from the host\'s memory after a reconnect comes back whole', async () => {
    flaky = await createFlakyWorld();
    flaky.loseAnswers();
    const run = flaky.runtime.run('captureThought', { text: 'typed once, link dropped', matchLimit: 0 });
    await flaky.settle();
    flaky.drop();
    flaky.comeBack();
    const outcome = await run;
    expect(outcome.ok && outcome.value?.thought.text).toBe('typed once, link dropped');
    expect(rows('typed once, link dropped')).toBe(1);
  });

  it('a run cut off by a refused page is uncertain, and a batch whose start was lost still gets its id', async () => {
    flaky = await createFlakyWorld();
    const { runtime } = flaky;
    flaky.loseAnswers();
    const batch = runtime.runBatch('Two renames', [{ name: 'renameNode', input: { nodeId: flaky.world.ids.items.brake, title: 'In a batch' } }]);
    await flaky.settle();
    flaky.drop();
    flaky.comeBack({ forgot: true });
    const done = await batch;
    expect(done.ok && done.refused).toBe(0);
    expect(done.ok && runtime.undoable.get()).toEqual({ kind: 'batch', batchId: done.ok ? done.batchId : '', summary: 'Two renames' });

    flaky.loseAnswers();
    const run = runtime.run('captureThought', { text: 'typed once, secret changed', matchLimit: 0 });
    await flaky.settle();
    flaky.drop();
    flaky.refuseNext();
    const outcome = await run;
    expect(outcome).toMatchObject({ ok: false, uncertain: true, error: { code: 'refused' } });
    expect(rows('typed once, secret changed')).toBe(1);
    expect(runtime.link.get()).toBe('unreachable');
    // Not known to have been applied, so nothing older is offered either.
    expect(runtime.undoable.get()).toBeNull();
  });

  it('a copy that was never reached is not called reachable, and nothing waits for ever', async () => {
    let fire: (() => void)[] = [];
    const sockets: { emit(type: string, event?: { code?: number }): void }[] = [];
    const channel = createWebSocketChannel({
      url: 'ws://127.0.0.1:1',
      secret: 's',
      waitMs: 8000,
      create: () => {
        const handlers = new Map<string, ((event: { code?: number }) => void)[]>();
        sockets.push({ emit: (type, event = {}) => handlers.get(type)?.forEach((handler) => handler(event)) });
        return { readyState: 0, send: () => undefined, close: () => undefined, addEventListener: (type, listener) => void handlers.set(type, [...(handlers.get(type) ?? []), listener]) };
      },
      timers: { set: (fn, ms) => (ms === 8000 ? fire.push(fn) : 0), clear: () => undefined },
    });
    const runtime = new AtlasRuntime({ facade: createFacadeClient(channel), channel, timeoutMs: 0, reads: { timeoutMs: 0, retry: { initialMs: 1e9, maxMs: 1e9, factor: 1 } } });
    const stop = runtime.start();
    expect(runtime.link.get()).toBe('unknown');
    expect(runtime.syncMark.get()).toBe('unknown');
    const stopRead = runtime.reads.subscribe('listAreas', undefined, () => undefined);
    const renamed = runtime.run('renameNode', { nodeId: ulid(), title: 'never sent' });
    sockets[0]?.emit('close', { code: 1006 });
    expect(runtime.link.get()).toBe('unreachable');
    expect(runtime.syncMark.get()).toBe('unknown');
    // The bound on waiting to be sent.
    const due = fire;
    fire = [];
    for (const fn of due) fn();
    const outcome = await renamed;
    expect(outcome).toMatchObject({ ok: false, uncertain: false, error: { code: 'unreachable' } });
    expect(runtime.running.get()).toBe(0);
    await Promise.resolve();
    expect(runtime.reads.snapshot('listAreas', undefined)).toMatchObject({ status: 'error', error: { code: 'unreachable' } });
    stopRead();
    stop();
    channel.close?.();
  });

  it('reads everything again when a provider stops and starts', async () => {
    const { runtime, facade } = world;
    runtime.stop();
    const stop = runtime.start();
    const stopRead = runtime.reads.subscribe('listInbox', undefined, () => undefined);
    const before = (await runtime.reads.load('listInbox')).length;
    stop();
    // A change made while nobody listened.
    await facade.run('captureThought', { text: 'made while stopped', matchLimit: 0 });
    await world.settle();
    expect(runtime.reads.snapshot('listInbox', undefined).data).toHaveLength(before);
    const again = runtime.start();
    await world.settle();
    expect(runtime.reads.snapshot('listInbox', undefined).data).toHaveLength(before + 1);
    // Two starters: it keeps listening until the last one stops.
    const second = runtime.start();
    again();
    await facade.run('captureThought', { text: 'heard by the second', matchLimit: 0 });
    await world.settle();
    expect(runtime.reads.snapshot('listInbox', undefined).data).toHaveLength(before + 2);
    second();
    stopRead();
  });
});

describe('day rollover', () => {
  it('reads everything again when the date changes', async () => {
    const { runtime, reads } = { runtime: world.runtime, reads: world.runtime.reads };
    await runtime.checkToday();
    await reads.load('getDoNext', undefined);
    const before = reads.fetches;
    await runtime.checkToday();
    await world.settle();
    expect(reads.fetches).toBe(before);
    world.now = new Date(world.now.getTime() + 24 * 3600_000);
    const stop = reads.subscribe('getDoNext', undefined, () => undefined);
    await runtime.checkToday();
    await world.settle();
    expect(reads.fetches).toBeGreaterThan(before);
    stop();
  });
});

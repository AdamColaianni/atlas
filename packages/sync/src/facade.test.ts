import type { Thought } from '@atlas/core';
import { afterEach, describe, expect, test } from 'vitest';
import type { ChangeNotice, SyncClient } from './client.js';
import { FacadeClient, FacadeError, HostCallError, serveFacade, type FacadeState, type FacadeChannel, type FacadeHost, type FacadeHostOptions } from './facade.js';
import { readNames } from './reads.js';
import { closeAll, device, type TestDevice } from './test/harness.js';
import { TestServer, settle } from './test/server.js';

let server: TestServer;
let devices: TestDevice[] = [];

afterEach(() => closeAll(server, devices));

/**
 * Screens and copy joined as `postMessage` joins a page and a Worker: every
 * message is copied (here as JSON) and arrives later, never during the call
 * that sent it.
 */
function pair(options: Omit<FacadeHostOptions, 'post'>): { client: FacadeClient; host: FacadeHost; raw: (request: unknown) => Promise<unknown[]> } {
  const toScreens = new Set<(message: unknown) => void>();
  const later = (fn: () => void): void => {
    void Promise.resolve().then(fn);
  };
  const host = serveFacade({
    ...options,
    post: (message) => {
      const copy = JSON.parse(JSON.stringify(message)) as unknown;
      later(() => {
        for (const listener of toScreens) listener(copy);
      });
    },
  });
  const channel: FacadeChannel = {
    post: (request) => {
      const copy = JSON.parse(JSON.stringify(request)) as unknown;
      later(() => host.handle(copy));
    },
    onMessage: (listener) => {
      toScreens.add(listener);
      return () => toScreens.delete(listener);
    },
  };
  const raw = async (request: unknown): Promise<unknown[]> => {
    const heard: unknown[] = [];
    const listen = (message: unknown): void => {
      heard.push(message);
    };
    toScreens.add(listen);
    host.handle(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    toScreens.delete(listen);
    return heard;
  };
  return { client: new FacadeClient(channel), host, raw };
}

async function liveDevice(kind: 'desktop' | 'phone' = 'desktop'): Promise<TestDevice> {
  server = new TestServer();
  const d = device(server, 'laptop', { kind });
  devices = [d];
  d.engine.start();
  await settle(d.transport);
  return d;
}

function hostFor(d: TestDevice, engine: SyncClient = d.engine): Omit<FacadeHostOptions, 'post'> {
  return { engine, db: d.db, viewer: 'user', clock: () => server.now() };
}

describe('the facade', () => {
  test('run, read, state, and change notices make the round trip', async () => {
    const laptop = await liveDevice();
    const { client, host } = pair(hostFor(laptop));
    const states: FacadeState[] = [];
    const notices: ChangeNotice[] = [];
    client.onState((state) => states.push(state));
    client.onChange((notice) => notices.push(notice));

    const { thought } = await client.run('captureThought', { text: 'water the ferns', matchLimit: 0 });
    expect(thought.text).toBe('water the ferns');
    const inbox = await client.read('listInbox');
    expect(inbox.map((t: Thought) => t.text)).toEqual(['water the ferns']);
    expect(await client.state()).toMatchObject({ status: 'live', pending: 1 });
    expect(notices.at(-1)).toMatchObject({ source: 'local', changed: [{ entity: 'thoughts', entityId: thought.id }] });
    await settle(laptop.transport);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(states.at(-1)).toMatchObject({ status: 'live', pending: 0 });
    expect(notices.at(-1)).toMatchObject({ source: 'server', fastPath: true });
    host.close();
    client.close();
  });

  test('a refusal comes back as a FacadeError with its code', async () => {
    const laptop = await liveDevice();
    const { client } = pair(hostFor(laptop));
    const refused = await client.run('renameNode', { nodeId: '01JA0000000000000000000000', title: 'x' }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(FacadeError);
    expect(refused).toMatchObject({ code: 'not_found' });
    await expect(client.read('getNode', { nodeId: 'not an id' })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(client.read('openDatabase' as 'listAreas')).rejects.toMatchObject({ code: 'invalid_input' });
  });

  test('an agent host reads as the agent, whatever the request says', async () => {
    const laptop = await liveDevice();
    laptop.engine.run('captureThought', { text: 'shared idea', matchLimit: 0 });
    laptop.engine.run('captureThought', { text: 'private idea', matchLimit: 0, privacy: 'none' });
    const { client, raw } = pair({ ...hostFor(laptop), viewer: 'agent', agent: 'claude' });
    const seen = await client.read('listInbox', undefined);
    expect(seen.map((t: Thought) => t.text)).toEqual(['shared idea']);
    // A viewer slipped into the input is not one of the query's fields, so it is stripped.
    const slipped = (await raw({ kind: 'read', id: 7, name: 'listInbox', input: { viewer: 'user' } })) as { value: Thought[] }[];
    expect(slipped[0]?.value.map((t) => t.text)).toEqual(['shared idea']);
    // A viewer beside the request is refused outright.
    const beside = await raw({ kind: 'read', id: 8, name: 'listInbox', viewer: 'user' });
    expect(beside).toEqual([{ kind: 'reply', id: 8, ok: false, error: expect.objectContaining({ code: 'invalid_request' }) }]);
    // And what it runs, it runs as the agent.
    const { thought } = await client.run('captureThought', { text: 'from the agent', matchLimit: 0 });
    expect(thought.source).toBe('agent');
    await expect(client.read('findScrubTargets', { thoughtId: thought.id })).rejects.toMatchObject({ code: 'forbidden' });
  });

  test('every read in the table answers for the user on a fresh copy', async () => {
    const laptop = await liveDevice();
    const { client } = pair(hostFor(laptop));
    const area = laptop.engine.run('createArea', { title: 'Home', areaKind: 'area' });
    const { thought } = laptop.engine.run('captureThought', { text: 'fix the step', matchLimit: 0 });
    const batch = laptop.engine.run('startBatch', { summary: 'tidy up' });
    const inputs: Record<string, unknown> = {
      getAreaTree: { areaId: area.id },
      getNode: { nodeId: area.id },
      getNodes: { ids: [area.id] },
      listByType: { itemType: 'task' },
      search: { query: 'step' },
      searchPage: { query: 'step', offset: 0 },
      getThought: { thoughtId: thought.id },
      findMatches: { text: 'step' },
      findInboxMatches: { limit: 10 },
      findScrubTargets: { thoughtId: thought.id },
      getTimeline: { from: '2026-03-01', to: '2026-03-31' },
      timelineFlags: { from: '2026-03-01', to: '2026-03-31' },
      getList: { listId: '0000000000000000000000D0NX' },
      listVisibleEvents: {},
      listVisibleEventsForNode: { nodeId: area.id },
      getBatch: { batchId: batch.id },
      listChangesBetween: { from: '2026-03-01', to: '2026-03-07' },
      listDropped: { from: '2026-03-01', to: '2026-03-07' },
    };
    for (const name of readNames) {
      await expect(client.read(name, inputs[name] as never), name).resolves.toBeDefined();
    }
  });

  test('a host is told who it serves once, and an agent host must name its agent', async () => {
    const laptop = await liveDevice();
    expect(() => serveFacade({ ...hostFor(laptop), viewer: 'agent', post: () => undefined })).toThrow(/name its agent/);
    expect(() => serveFacade({ ...hostFor(laptop), agent: 'claude', post: () => undefined })).toThrow(/no agent/);
  });

  test('an agent host hears no ids, no error text, and only its own failing operations', async () => {
    server = new TestServer();
    const laptop = device(server, 'laptop', { kind: 'desktop', engine: { maxMessageBytes: 600 } });
    devices = [laptop];
    laptop.engine.start();
    await settle(laptop.transport);
    const { client } = pair({ ...hostFor(laptop), viewer: 'agent', agent: 'claude' });
    const notices: ChangeNotice[] = [];
    const states: FacadeState[] = [];
    client.onChange((notice) => notices.push(notice));
    client.onState((state) => states.push(state));
    // The user's change, too large to send: held, and failing, but not the agent's business.
    laptop.engine.run('captureThought', { text: `private ${'x'.repeat(700)}`, matchLimit: 0, privacy: 'none' });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(notices.length).toBeGreaterThan(0);
    for (const notice of notices) expect(notice).toMatchObject({ changed: [], everything: true, failing: [], answered: [] });
    expect(states.some((state) => state.lastError !== null)).toBe(true);
    for (const state of states) if (state.lastError !== null) expect(state.lastError).toEqual({ code: state.lastError.code });
    // The agent's own failing operation is listed for it.
    notices.length = 0;
    await client.run('captureThought', { text: `agent ${'y'.repeat(700)}`, matchLimit: 0 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const mine = notices.at(-1)?.failing ?? [];
    expect(mine).toHaveLength(1);
    expect(laptop.engine.actorOf(mine[0]?.opId ?? '')).toBe('agent:claude');
  });

  test('an agent host cannot run a user-only operation', async () => {
    const laptop = await liveDevice();
    const { thought } = laptop.engine.run('captureThought', { text: 'shared idea', matchLimit: 0 });
    const { client } = pair({ ...hostFor(laptop), viewer: 'agent', agent: 'claude' });
    await expect(client.run('scrubThought', { thoughtId: thought.id })).rejects.toMatchObject({ code: 'forbidden' });
    expect(laptop.pending()).toBe(1);
  });

  test('a run repeated with the same opId answers as the first did, and runs once', async () => {
    const laptop = await liveDevice();
    const { client } = pair(hostFor(laptop));
    const opId = '01JB0000000000000000000002';
    const first = await client.run('captureThought', { text: 'once only', matchLimit: 0 }, { opId });
    const again = await client.run('captureThought', { text: 'once only', matchLimit: 0 }, { opId });
    expect(again).toEqual(first);
    expect(laptop.pending()).toBe(1);
    // A host that no longer remembers it (a restart) refuses it plainly.
    const { client: fresh } = pair(hostFor(laptop));
    await expect(fresh.run('captureThought', { text: 'once only', matchLimit: 0 }, { opId })).rejects.toMatchObject({ code: 'duplicate_operation' });
    expect(laptop.pending()).toBe(1);
  });

  test('a run whose commit failed runs when it is repeated with the same opId', async () => {
    const laptop = await liveDevice();
    const { client } = pair(hostFor(laptop));
    const exec = laptop.db.exec.bind(laptop.db);
    let full = true;
    laptop.db.exec = (sql) => {
      if (full && sql === 'COMMIT') throw new Error('database or disk is full');
      exec(sql);
    };
    const opId = '01JB0000000000000000000004';
    const run = (): Promise<unknown> => client.run('captureThought', { text: 'once there is room', matchLimit: 0 }, { opId });
    await expect(run()).rejects.toMatchObject({ code: 'internal' });
    expect(laptop.pending()).toBe(0);
    full = false;
    expect(await run()).toMatchObject({ thought: { text: 'once there is room' } });
    // From here on a repeat is answered as the one that ran.
    expect(await run()).toMatchObject({ thought: { text: 'once there is room' } });
    expect((await client.read('listInbox')).map((t: Thought) => t.text)).toEqual(['once there is room']);
    expect(laptop.pending()).toBe(1);
  });

  test('an agent host refuses a request that chooses its own operation id, and runs nothing', async () => {
    const laptop = await liveDevice();
    const { client } = pair({ ...hostFor(laptop), viewer: 'agent', agent: 'claude' });
    const opId = '01JB0000000000000000000003';
    await expect(client.run('captureThought', { text: 'with a chosen id', matchLimit: 0 }, { opId })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(laptop.pending()).toBe(0);
    // Without one it runs under an id the host makes.
    await client.run('captureThought', { text: 'with no id', matchLimit: 0 });
    expect(laptop.pending()).toBe(1);
  });

  test('held operations are counted in the state, and only the user may ask for another try', async () => {
    const laptop = await liveDevice();
    const { client } = pair(hostFor(laptop));
    expect(await client.state()).toMatchObject({ held: 0 });
    expect(await client.retryHeld()).toEqual({ released: 0 });
    const { client: agent } = pair({ ...hostFor(laptop), viewer: 'agent', agent: 'claude' });
    await expect(agent.retryHeld()).rejects.toMatchObject({ code: 'forbidden' });
  });

  test('requests after close() are refused', async () => {
    const laptop = await liveDevice();
    const { client } = pair(hostFor(laptop));
    client.close();
    await expect(client.state()).rejects.toMatchObject({ code: 'closed' });
    await expect(client.run('captureThought', { text: 'late', matchLimit: 0 })).rejects.toBeInstanceOf(FacadeError);
    expect(laptop.pending()).toBe(0);
  });
});

describe('typed and untyped calls, and the newer reads', () => {
  test('`run` and `read` are typed by name; `runByName` and `readByName` take a plain string and are checked by the copy', async () => {
    const laptop = await liveDevice();
    const { client } = pair(hostFor(laptop));
    const area = await client.run('createArea', { title: 'Boat', areaKind: 'asset' });
    // The typed path refuses these at compile time.
    // @ts-expect-error no operation has this name
    void client.run('createAera', { title: 'Boat' }).catch(() => undefined);
    // @ts-expect-error the input is the operation's own
    void client.run('createArea', { name: 'Boat' }).catch(() => undefined);
    // @ts-expect-error no read has this name
    void client.read('listEverything').catch(() => undefined);
    // @ts-expect-error this read needs its input
    void client.read('getAreaTree').catch(() => undefined);
    // @ts-expect-error the result is the read's own
    const wrong: string = await client.read('listAreas');
    void wrong;

    const name: string = 'createTopic';
    const topic = (await client.runByName(name, { areaId: area.id, title: 'Upkeep' })) as { id: string; title: string };
    expect(topic.title).toBe('Upkeep');
    const areas = (await client.readByName('listAreas')) as { area: { id: string }; counts: { scheduled: number } }[];
    expect(areas.map((entry) => [entry.area.id, entry.counts.scheduled])).toEqual([[area.id, 0]]);
    await expect(client.readByName('listEverything')).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(client.runByName('createAera', {})).rejects.toBeInstanceOf(FacadeError);
    await expect(client.readByName('listChangesBetween', { from: '2026-03-01' })).rejects.toMatchObject({ code: 'invalid_input' });
  });

  test('what changed, projects, removed steps, the trash with counts, dropped changes, and devices, through the facade', async () => {
    const laptop = await liveDevice();
    const { client } = pair(hostFor(laptop));
    const area = await client.run('createArea', { title: 'Boat', areaKind: 'asset' });
    const topic = await client.run('createTopic', { areaId: area.id, title: 'Winter prep', isProject: true });
    const item = await client.run('createItem', { topicId: topic.id, title: 'Swap the oars' });
    const step = await client.run('addStep', { itemId: item.id, title: 'Find the trolley' });
    await client.run('removeStep', { stepId: step.id });
    await client.run('markDone', { nodeId: item.id });
    const range = { from: '2026-03-01', to: '2026-03-31' };

    const changes = await client.read('listChangesBetween', range);
    expect(changes.added.map((row) => row.node.title).sort()).toEqual(['Boat', 'Swap the oars', 'Winter prep']);
    expect(changes.added.every((row) => row.thisDevice && row.device?.id === laptop.id)).toBe(true);
    expect(changes.finished.map((row) => [row.node.address, row.date])).toEqual([['Boat › Winter prep › Swap the oars', '2026-03-02']]);
    expect((await client.read('listProjects')).map((entry) => [entry.topic.title, entry.tasks])).toEqual([['Winter prep', { open: 0, done: 1 }]]);
    expect((await client.read('listRemovedSteps')).map((entry) => [entry.step.title, entry.item.title])).toEqual([['Find the trolley', 'Swap the oars']]);
    await client.run('trashNode', { nodeId: topic.id });
    expect((await client.read('listTrash')).map((node) => [node.title, node.under])).toEqual([['Winter prep', { topics: 0, items: 1, steps: 1 }]]);
    expect(await client.read('listDropped', range)).toEqual([]);
    const listed = await client.read('listDevices');
    expect(listed).toEqual([expect.objectContaining({ id: laptop.id, name: 'laptop', kind: 'desktop', thisDevice: true, revokedAt: null })]);
    expect(Object.keys(listed[0] ?? {}).sort()).toEqual(['createdAt', 'id', 'kind', 'lastSeenAt', 'name', 'revokedAt', 'thisDevice']);
    await expect(client.readByName('listDevices', { viewer: 'agent' })).rejects.toMatchObject({ code: 'invalid_input' });
  });

  test('an agent host: the agent reads the device it acts through and only its own dropped changes', async () => {
    const laptop = await liveDevice();
    server.addDevice('phone');
    await settle(laptop.transport);
    const user = pair(hostFor(laptop)).client;
    const agent = pair({ ...hostFor(laptop), viewer: 'agent', agent: 'claude' }).client;
    expect((await user.read('listDevices')).map((device) => device.name).sort()).toEqual(['laptop', 'phone']);
    expect((await agent.read('listDevices')).map((device) => [device.name, device.thisDevice])).toEqual([['laptop', true]]);
    expect(await agent.read('listDropped', { from: '2026-03-01', to: '2026-03-31' })).toEqual([]);
  });
});

describe('a reply over a JSON channel', () => {
  test('an operation that returns nothing still answers: JSON drops an undefined value', async () => {
    const listeners: ((message: unknown) => void)[] = [];
    const channel: FacadeChannel = {
      post(request) {
        // What JSON.stringify leaves of { kind, id, ok: true, value: undefined }.
        const reply = JSON.parse(JSON.stringify({ kind: 'reply', id: request.id, ok: true, value: undefined })) as unknown;
        queueMicrotask(() => listeners.forEach((listener) => listener(reply)));
      },
      onMessage(listener) {
        listeners.push(listener);
        return () => undefined;
      },
    };
    const client = new FacadeClient(channel);
    await expect(client.state()).resolves.toBeUndefined();
    client.close();
  });
});

describe('host calls', () => {
  const TOKEN = 'atlas_01JB0000000000000000000009_made-up-secret-made-up-secret';

  test('a host that holds no connection settings refuses them, and so does an agent host', async () => {
    const laptop = await liveDevice();
    const { client } = pair(hostFor(laptop));
    await expect(client.host('getConnection')).rejects.toMatchObject({ code: 'unsupported' });
    let asked = 0;
    const { client: agent } = pair({ ...hostFor(laptop), viewer: 'agent', agent: 'claude', hostCalls: () => (asked++, { serverUrl: null, tokenSet: false }) });
    await expect(agent.host('getConnection')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(agent.host('replaceDeviceToken', { token: TOKEN })).rejects.toMatchObject({ code: 'forbidden' });
    expect(asked).toBe(0);
  });

  test('reach the host with a checked input, at once or later, and a refusal keeps its code', async () => {
    const laptop = await liveDevice();
    const calls: [string, unknown][] = [];
    const { client, raw } = pair({
      ...hostFor(laptop),
      hostCalls: (name, input) => {
        calls.push([name, input]);
        if (name === 'setServerUrl' && (input as { url: string | null }).url === 'ftp://example.com') throw new HostCallError('invalid_server_url', 'Not an address Atlas can sync with.');
        if (name === 'replaceDeviceToken') return new Promise((resolve) => setTimeout(() => resolve({ serverUrl: 'https://atlas.example.com', tokenSet: true }), 5));
        return { serverUrl: 'https://atlas.example.com', tokenSet: false };
      },
    });
    expect(await client.host('getConnection')).toEqual({ serverUrl: 'https://atlas.example.com', tokenSet: false });
    expect(await client.host('setServerUrl', { url: 'https://atlas.example.com' })).toEqual({ serverUrl: 'https://atlas.example.com', tokenSet: false });
    expect(await client.host('replaceDeviceToken', { token: TOKEN })).toEqual({ serverUrl: 'https://atlas.example.com', tokenSet: true });
    await expect(client.host('setServerUrl', { url: 'ftp://example.com' })).rejects.toMatchObject({ code: 'invalid_server_url', message: 'Not an address Atlas can sync with.' });
    expect(calls.map(([name]) => name)).toEqual(['getConnection', 'setServerUrl', 'replaceDeviceToken', 'setServerUrl']);

    // A name the facade does not know, and an input that is not the call's, never reach the host.
    calls.length = 0;
    expect(await raw({ kind: 'host', id: 1, name: 'readDeviceToken' })).toEqual([{ kind: 'reply', id: 1, ok: false, error: { code: 'invalid_request', message: 'There is no such host call.' } }]);
    expect(await raw({ kind: 'host', id: 2, name: 'constructor' })).toMatchObject([{ ok: false, error: { code: 'invalid_request' } }]);
    const bad = await raw({ kind: 'host', id: 3, name: 'replaceDeviceToken', input: { token: TOKEN, also: 'this' } });
    expect(bad).toMatchObject([{ ok: false, error: { code: 'invalid_input' } }]);
    // A refused input is not repeated: it may hold a token.
    expect(JSON.stringify(bad)).not.toContain('made-up-secret');
    expect(await raw({ kind: 'host', id: 4, name: 'setServerUrl', input: { url: 7 } })).toMatchObject([{ ok: false, error: { code: 'invalid_input' } }]);
    expect(calls).toEqual([]);
  });

  test("the agent tools' answers never hold the local secret, whatever the host returned", async () => {
    const laptop = await liveDevice();
    const secret = 'a-made-up-local-secret';
    const { raw } = pair({ ...hostFor(laptop), hostCalls: (name) => (name === 'getAgentTools' ? { running: true, port: 4318, secret } : { copied: true, secret }) });
    expect(await raw({ kind: 'host', id: 1, name: 'getAgentTools' })).toEqual([{ kind: 'reply', id: 1, ok: true, value: { running: true, port: 4318 } }]);
    expect(await raw({ kind: 'host', id: 2, name: 'copyAgentToolsSecret' })).toEqual([{ kind: 'reply', id: 2, ok: true, value: { copied: true } }]);
  });

  test('an answer is cut down to the address and whether a token is set, whatever the host returned', async () => {
    const laptop = await liveDevice();
    const { raw } = pair({ ...hostFor(laptop), hostCalls: () => ({ serverUrl: null, tokenSet: true, token: TOKEN, config: { token: TOKEN } }) });
    const heard: unknown[] = [];
    for (const [id, name, input] of [[1, 'getConnection', undefined], [2, 'replaceDeviceToken', { token: TOKEN }]] as const) {
      heard.push(...(await raw({ kind: 'host', id, name, ...(input !== undefined ? { input } : {}) })));
    }
    expect(heard).toEqual([
      { kind: 'reply', id: 1, ok: true, value: { serverUrl: null, tokenSet: true } },
      { kind: 'reply', id: 2, ok: true, value: { serverUrl: null, tokenSet: true } },
    ]);
    // A host that answers with something else is an error, not a leak.
    const { raw: wrong } = pair({ ...hostFor(laptop), hostCalls: () => TOKEN });
    const refused = await wrong({ kind: 'host', id: 5, name: 'getConnection' });
    expect(refused).toMatchObject([{ ok: false, error: { code: 'internal' } }]);
    expect(JSON.stringify(refused)).not.toContain('made-up-secret');
  });
});

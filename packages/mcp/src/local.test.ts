import { listPending, type Batch } from '@atlas/core';
import { buildHiddenWorld, type HiddenWorld } from '@atlas/core/fixtures';
import { routes } from '@atlas/server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { localAtlas, localRoutes } from './local.js';
import { Call, Session } from './session.js';
import { AtlasError, type AtlasApi, type Me } from './atlas.js';
import { connectAgent, onCopy, setup, type LocalSetup, type Setup } from './test/harness.js';

/** What an agent may do on the desktop's own copy: no more than the server lets it. The reads are in `hidden.test.ts`. */

let s: Setup;
let copy: LocalSetup;
beforeEach(async () => {
  s = await setup();
  copy = await onCopy(s.atlas);
});
afterEach(async () => {
  await copy.close();
  await s.close();
});

const queued = (): string[] => listPending(copy.db).map((op) => `${op.actor} ${op.name}`);

describe('an agent on the copy', () => {
  test('changes what it can see, at once, queued under its own name', async () => {
    const { f } = s.atlas;
    const begun = await copy.agent.ok('batch', { action: 'begin', summary: 'Tidy up' });
    await copy.agent.ok('edit', { nodeId: f.items.plumber, title: 'Plumber, new valve' });
    await copy.agent.ok('capture', { thoughts: [{ text: 'a made-up errand' }] });
    expect((await copy.agent.ok('get_node', { id: f.items.plumber })).node.title).toBe('Plumber, new valve');
    expect(queued()).toEqual(['agent:claude-code startBatch', 'agent:claude-code renameNode', 'agent:claude-code captureThought']);
    expect(listPending(copy.db).at(-1)?.input).toMatchObject({ device: 'laptop', source: 'agent' });
    expect(await copy.agent.ok('batch', { action: 'end' })).toMatchObject({ batchId: begun.batchId, actor: 'agent:claude-code', device: 'laptop', operations: 2 });
    expect(await copy.agent.ok('batch', { action: 'undo', batchId: begun.batchId })).toMatchObject({ undone: true });
    expect((await copy.agent.ok('get_node', { id: f.items.plumber })).node.title).toBe('Book the plumber');
  });

  test('is told that a hidden thing does not exist, whatever it tries on it, and nothing is queued but its empty batches', async () => {
    const w: HiddenWorld = buildHiddenWorld(s.atlas.f, (await s.atlas.user<{ today: string }>('GET', '/settings')).today);
    await copy.close();
    copy = await onCopy(s.atlas);
    const [open] = w.visible.items;
    const [topic] = w.visible.topics;
    const tries: [string, Record<string, unknown>][] = [];
    for (const id of [...w.hidden.items, ...w.hidden.topics, ...w.hidden.areas]) {
      tries.push(
        ['edit', { nodeId: id, title: 'x' }],
        ['move', { moves: [{ nodeId: id, parentId: topic }] }],
        ['archive', { nodeIds: [id] }],
        ['archive', { nodeIds: [id], restore: true }],
        ['schedule', { nodeIds: [id], deadline: null }],
        ['status', { action: 'done', nodeIds: [id] }],
        ['do_next', { action: 'add', nodeId: id }],
        ['reshape', { action: 'merge', nodeId: id, targetId: open }],
        ['reshape', { action: 'merge', nodeId: open, targetId: id }],
        ['link', { action: 'related', nodeId: open, to: id }],
        ['link', { action: 'add', nodeId: open, kind: 'node', to: id }],
        ['create', { kind: 'item', title: 'x', parentId: id }],
        ['capture', { thoughts: [{ text: 'x', place: { how: 'same', nodeId: id } }] }],
      );
    }
    for (const id of w.hidden.thoughts) tries.push(['place', { placements: [{ thoughtId: id, how: 'trash' }] }]);
    for (const id of w.hidden.links) tries.push(['link', { action: 'remove', linkId: id }]);
    for (const id of w.hidden.lists) tries.push(['list_edit', { action: 'rename', listId: id, title: 'x' }]);
    for (const id of w.hidden.batches) tries.push(['batch', { action: 'undo', batchId: id }]);
    const problems: string[] = [];
    for (const [tool, args] of tries) {
      const { code, text } = await copy.agent.call(tool, args);
      if (code !== 'not_found') problems.push(`${tool} ${JSON.stringify(args)}: ${code ?? 'ok'}`);
      if (text.includes(w.marker)) problems.push(`${tool} ${JSON.stringify(args)}: shows the marker`);
    }
    expect(tries.length).toBeGreaterThan(50);
    expect(problems).toEqual([]);
    // The captures themselves were good; only their placing was refused.
    expect([...new Set(queued())].sort()).toEqual(['agent:claude-code captureThought', 'agent:claude-code startBatch']);
  });

  test('cannot trash, empty the trash, set privacy, scrub, or change another setting, even past the tools', async () => {
    const atlas = localAtlas({ db: copy.db, engine: () => copy.engine });
    const { f } = s.atlas;
    const as = { agent: 'claude-code' };
    for (const [method, route, body] of [
      ['POST', `/nodes/${f.items.plumber}/trash`, {}],
      ['POST', '/trash/empty', {}],
      ['GET', '/trash', undefined],
      ['PUT', '/settings/do_next_limit', { value: 9 }],
      ['PUT', `/thoughts/${f.items.plumber}/privacy`, { privacy: null }],
      ['POST', `/thoughts/${f.items.plumber}/scrub`, {}],
      ['POST', `/items/${f.items.plumber}/steps`, { title: 'x' }],
      ['POST', `/steps/${f.items.plumber}/tick`, { done: true }],
      ['DELETE', `/steps/${f.items.plumber}`, undefined],
      ['POST', '/attachments', { nodeId: f.items.plumber }],
    ] as const) {
      await expect(atlas.request(method, route, { ...as, body }), route).rejects.toMatchObject({ code: 'no_route' });
    }
    await expect(atlas.request('PATCH', `/nodes/${f.items.plumber}`, { ...as, body: { privacy: 'any' } })).rejects.toMatchObject({ code: 'forbidden' });
    // A body cannot take the place of the thing the route names, or of the one setting.
    await atlas.request('PUT', '/settings/timezone', { ...as, body: { key: 'do_next_limit', value: 'Europe/Berlin' } });
    expect(await atlas.request('GET', '/settings', as)).toMatchObject({ timezone: 'Europe/Berlin' });
    // Without a name it is no agent, and nobody else is served here.
    await expect(atlas.request('GET', '/areas')).rejects.toMatchObject({ code: 'forbidden' });
    expect(queued()).toEqual(['agent:claude-code setSetting']);
  });

  test('is refused on a copy that belongs to a phone, and once the app is closing', async () => {
    const phone = await onCopy(s.atlas, s.atlas.phone);
    try {
      expect((await phone.agent.call('overview')).code).toBe('forbidden');
      expect((await phone.agent.call('capture', { thoughts: [{ text: 'x' }] })).code).toBe('forbidden');
    } finally {
      await phone.close();
    }
    const closing = localAtlas({ db: copy.db, engine: () => null });
    await expect(closing.request('GET', '/areas', { agent: 'claude' })).rejects.toMatchObject({ code: 'unreachable' });
  });

  test("undoes no batch but its own: not the owner's, not another agent's", async () => {
    const { f } = s.atlas;
    const { id: users } = copy.engine.run('startBatch', { summary: 'Their own work' }) as Batch;
    copy.engine.run('renameNode', { nodeId: f.items.plumber, title: 'Their title' }, { batchId: users });
    const { id: others } = copy.engine.run('startBatch', { summary: 'Another agent' }, { agent: 'other' }) as Batch;
    copy.engine.run('renameNode', { nodeId: f.items.watering, title: 'Its title' }, { batchId: others, agent: 'other' });
    for (const batchId of [users, others]) expect((await copy.agent.call('batch', { action: 'undo', batchId })).code).toBe('forbidden');
    expect((await copy.agent.ok('batch', { action: 'list' })).batches).toEqual([]);
  });
});

describe('a reserved name', () => {
  test('is made safe for a client that has it, and refused outright past the tools', async () => {
    const named = await connectAgent(copy.tools, 'User');
    try {
      await named.ok('capture', { thoughts: [{ text: 'a made-up note' }] });
      expect(queued()).toEqual(['agent:agent-user startBatch', 'agent:agent-user captureThought']);
    } finally {
      await named.close();
    }
    const atlas = localAtlas({ db: copy.db, engine: () => copy.engine });
    for (const agent of ['user', 'System']) {
      await expect(atlas.request('POST', '/thoughts', { agent, body: { text: 'x' } })).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect(queued()).toHaveLength(2);
  });
});

describe('a batch lost while it is open', () => {
  test('to a hidden thing: the next change goes into a new one, and the agent is told', async () => {
    const { f } = s.atlas;
    const hide = (id: string): unknown => copy.engine.run('editNode', { nodeId: id, privacy: 'none' });
    const begun = await copy.agent.ok('batch', { action: 'begin', summary: 'Tidy up' });
    await copy.agent.ok('edit', { nodeId: f.items.plumber, title: 'Plumber, new valve' });
    // A change that fails for a reason of its own leaves the batch as it is.
    expect((await copy.agent.call('edit', { nodeId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ', title: 'x' })).code).toBe('not_found');
    expect((await copy.agent.ok('edit', { nodeId: f.items.watering, title: 'Watering, weekly' })).batchId).toBe(begun.batchId);
    hide(f.items.plumber);
    const next = await copy.agent.ok('edit', { nodeId: f.items.watering, title: 'Watering, Sundays' });
    expect(next.batchId).not.toBe(begun.batchId);
    expect(next.batchNote).toContain(`Batch ${begun.batchId} is no longer available to you`);
    const after = await copy.agent.ok('edit', { nodeId: f.items.watering, title: 'Watering' });
    expect([after.batchId, after.batchNote]).toEqual([next.batchId, undefined]);
  });

  test('to a replaced token: the change is made once more, in a batch of the new device', async () => {
    let device: Me = { id: 'old', name: 'laptop', kind: 'desktop' };
    const asked: string[] = [];
    let replaceDuringChange = true;
    const client: AtlasApi = {
      me: () => Promise.resolve(device),
      request: <T>(_method: string, route: string, options: { batch?: string } = {}): Promise<T> => {
        asked.push(`${route} ${options.batch ?? ''}`.trim());
        if (route === '/batches') return Promise.resolve({ id: `of-${device.id}`, summary: '', device: { id: device.id } } as T);
        if (replaceDuringChange) device = { ...device, id: 'new' };
        if (options.batch !== `of-${device.id}` || !replaceDuringChange) return Promise.reject(new AtlasError('forbidden', 'This batch was started by someone else.', 403));
        return Promise.resolve({ ok: true } as T);
      },
    };
    const session = new Session({ client, clientName: () => 'Claude Code' });
    const call = new Call(session, 'edit');
    await call.write('POST', '/thoughts', {});
    expect(asked).toEqual(['/batches', '/thoughts of-old', '/batches', '/thoughts of-new']);
    expect(call.note).toContain('token was replaced');
    // On the same device a refusal is a refusal, and is not tried again.
    replaceDuringChange = false;
    await expect(new Call(session, 'edit').write('POST', '/thoughts', {})).rejects.toMatchObject({ code: 'forbidden' });
    expect(asked.slice(4)).toEqual(['/thoughts of-new']);
  });
});

describe('the routes', () => {
  test("each means what the server's route of that name means", () => {
    const shape = (path: string): string => path.replace(/:[A-Za-z]+/g, ':');
    const known = new Map(routes.map((route) => [`${route.method} ${shape(route.path)}`, route]));
    for (const local of localRoutes) {
      const path = `/${local.parts.join('/')}`;
      const key = local.fixed === undefined ? path : path.replace(/[^/]+$/, ':');
      const there = known.get(`${local.method} ${shape(key)}`);
      expect([path, there?.op], path).toEqual([path, local.name]);
      expect(there?.userOnly ?? false, path).toBe(false);
      // The same path parameter fills the same input key.
      const names = [...(there?.path ?? '').matchAll(/:([A-Za-z]+)/g)].map(([, name]) => there?.params?.[name ?? '']);
      if (local.fixed === undefined) expect(local.parts.filter((part) => part.startsWith(':')).map((part) => part.slice(1)), path).toEqual(names);
    }
  });
});

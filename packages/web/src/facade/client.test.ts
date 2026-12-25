import { FacadeClient, type FacadeChannel } from '@atlas/sync/client';
import { afterEach, describe, expect, test } from 'vitest';
import { createWorld, TODAY, type World } from '../test/world.js';
import { createFacadeClient, FacadeError, type Facade } from './client.js';
import { isUlid, ulid } from '@atlas/core';
import { FacadeClient as ClientEntry, FacadeError as ErrorEntry } from '@atlas/sync/client';
import { parseChangeNotice, parseFacadeState, READ_EVERYTHING } from './validate.js';

let world: World;
afterEach(() => world?.close());

describe('the screens\' client against the real facade host', () => {
  test('reads, runs, and hears the change', async () => {
    world = createWorld();
    const notices: unknown[] = [];
    world.facade.onChange((notice) => notices.push(notice));

    const areas = await world.facade.read('listAreas');
    expect(areas.map((entry) => entry.area.title)).toContain('Garden');
    const settings = await world.facade.read('getSettings');
    expect(settings.today).toBe(TODAY);

    const made = await world.facade.run('createItem', { topicId: world.ids.topics.toBuy, title: 'Buy twine' }, { opId: ulid() });
    expect(made.title).toBe('Buy twine');
    expect(made.address).toBe('Garden › To buy › Buy twine');
    await world.settle();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ source: 'local', everything: false });
  });

  test('a refusal arrives as a FacadeError with the rule\'s code and details', async () => {
    world = createWorld();
    const refused = world.facade.run('markDone', { nodeId: world.ids.items.compost });
    await expect(refused).rejects.toBeInstanceOf(FacadeError);
    await expect(refused).rejects.toMatchObject({ code: 'already_done' });
    await expect(world.facade.read('getNode', { nodeId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' })).rejects.toMatchObject({ code: 'not_found' });
  });

  test('a run sent twice with the same opId runs once and gets the same answer', async () => {
    world = createWorld();
    const opId = ulid();
    const first = await world.facade.run('captureThought', { text: 'water the ferns' }, { opId });
    const second = await world.facade.run('captureThought', { text: 'water the ferns' }, { opId });
    expect(second.thought.id).toBe(first.thought.id);
    const inbox = await world.facade.read('listInbox');
    expect(inbox.filter((thought) => thought.text === 'water the ferns')).toHaveLength(1);
  });

  test('state arrives, and after close every request is refused', async () => {
    world = createWorld();
    expect((await world.facade.state()).status).toBe('offline');
    world.facade.close();
    await expect(world.facade.read('listAreas')).rejects.toMatchObject({ code: 'closed' });
  });

  test('ignores messages that are not the facade\'s', async () => {
    world = createWorld();
    const heard: unknown[] = [];
    world.facade.onState((state) => heard.push(state));
    world.channel.deliver({ kind: 'state' });
    world.channel.deliver('nonsense');
    world.channel.deliver({ kind: 'reply', id: 'x', ok: true });
    await world.settle();
    expect(heard).toEqual([]);
  });

  test('sync\'s own FacadeClient fits wherever this client does', () => {
    const channel: FacadeChannel = { post: () => undefined, onMessage: () => () => undefined };
    const theirs: Facade = new FacadeClient(channel);
    const ours: Facade = createFacadeClient(channel);
    expect(typeof theirs.run).toBe(typeof ours.run);
  });
});

describe('an operation that returns nothing', () => {
  test('ends, across a channel that carries JSON', async () => {
    world = createWorld();
    // The memory channel copies every message as JSON, as the WebSocket does.
    await world.facade.run('addToDoNext', { nodeId: world.ids.items.tomatoSeeds });
    const outcome = await Promise.race([
      world.facade.run('removeFromDoNext', { nodeId: world.ids.items.tomatoSeeds }).then(() => 'answered'),
      new Promise((resolve) => setTimeout(() => resolve('never answered'), 500)),
    ]);
    expect(outcome).toBe('answered');
  });
});

describe('one client, not a twin', () => {
  test('the client and its error are sync\'s own classes', () => {
    world = createWorld();
    expect(world.facade).toBeInstanceOf(ClientEntry);
    expect(FacadeError).toBe(ErrorEntry);
    expect(isUlid(ulid())).toBe(true);
  });
});

describe('what the page takes from the channel is checked first', () => {
  test('a state that is not one is dropped, a real one arrives', async () => {
    world = createWorld();
    const heard: unknown[] = [];
    world.facade.onState((state) => heard.push(state));
    world.channel.deliver({ kind: 'state', state: { status: 'excellent', pending: 'many' } });
    world.channel.deliver({ kind: 'state', state: {} });
    world.channel.deliver({ kind: 'state', state: null });
    await world.settle();
    expect(heard).toEqual([]);
    const real = await world.facade.state();
    world.channel.deliver({ kind: 'state', state: real });
    await world.settle();
    expect(heard).toEqual([real]);
  });

  test('a change notice that cannot be read means: read everything again', async () => {
    world = createWorld();
    const heard: unknown[] = [];
    world.facade.onChange((notice) => heard.push(notice));
    world.channel.deliver({ kind: 'change', notice: { source: 'somewhere', changed: 'yes' } });
    world.channel.deliver({ kind: 'change', notice: { source: 'local', everything: false, changed: [{ entity: 'nodes', ids: [7] }], answered: [] } });
    await world.settle();
    expect(heard).toEqual([READ_EVERYTHING, READ_EVERYTHING]);
  });

  test('the parsers on their own', async () => {
    world = createWorld();
    const state = await world.facade.state();
    expect(parseFacadeState(state)).toEqual(state);
    expect(parseFacadeState({ ...state, status: 'excellent' })).toBeNull();
    expect(parseFacadeState('offline')).toBeNull();
    expect(parseChangeNotice(READ_EVERYTHING)).toEqual(READ_EVERYTHING);
    expect(parseChangeNotice(undefined)).toBeNull();
    const seen = { source: 'server', everything: false, changed: [], failing: [], answered: [], fastPath: false, lastSeen: true };
    expect(parseChangeNotice(seen)).toEqual(seen);
    expect(parseChangeNotice({ ...seen, lastSeen: 'yes' })).toBeNull();
    expect(parseChangeNotice({ source: 'local', everything: false, changed: [{ entity: 'nodes', entityId: 'a' }], failing: [], answered: [], fastPath: true })).toMatchObject({ source: 'local' });
    expect(parseChangeNotice({ source: 'local', everything: false, changed: [{ entity: 'nodes', ids: ['a'] }], failing: [], answered: [], fastPath: true })).toBeNull();
  });
});

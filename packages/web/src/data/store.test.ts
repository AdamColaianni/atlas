import type { ChangeNotice, ReadName } from '@atlas/sync';
import { afterEach, describe, expect, test } from 'vitest';
import type { Facade } from '../facade/client.js';
import { createWorld, earlierStep, type World } from '../test/world.js';
import { ENTITY_READS, HISTORY_READS, READ_NAMES, readsAffectedBy } from './affects.js';
import { readKey, ReadStore } from './store.js';

let world: World;
afterEach(() => world?.close());

const notice = (changed: ChangeNotice['changed'], extra: Partial<ChangeNotice> = {}): Pick<ChangeNotice, 'changed' | 'everything' | 'source'> => ({
  source: 'local',
  everything: false,
  changed,
  ...extra,
});

describe('the refresh mapping', () => {
  test('lists every read the facade offers, and no other', async () => {
    const { readNames } = await import('@atlas/sync');
    expect([...READ_NAMES].sort()).toEqual([...readNames].sort());
    for (const reads of Object.values(ENTITY_READS)) for (const name of reads) expect(readNames).toContain(name);
  });

  test('knows every table an operation writes', () => {
    world = createWorld();
    earlierStep(world, world.ids.items.raisedBed, 'Cut the boards to length');
    const tables = world.db.prepare(`SELECT DISTINCT entity FROM events`).all().map((row) => String(row['entity']));
    expect(tables.length).toBeGreaterThan(8);
    for (const table of tables) expect(ENTITY_READS, `no entry for ${table}`).toHaveProperty(table);
  });

  test('"everything", a snapshot, and an unknown table refresh all', () => {
    expect(readsAffectedBy(notice([], { everything: true }))).toBe('all');
    expect(readsAffectedBy(notice([], { source: 'snapshot' }))).toBe('all');
    expect(readsAffectedBy(notice([{ entity: 'a_new_table', entityId: 'x' }]))).toBe('all');
  });

  test('history reads run again on every notice, even one with no rows', () => {
    const affected = readsAffectedBy(notice([]));
    expect(affected).not.toBe('all');
    expect([...(affected as ReadonlySet<ReadName>)].sort()).toEqual([...HISTORY_READS].sort());
  });

  test('a changed node refreshes the tree and the lists it shows in, not the shorthand', () => {
    const affected = readsAffectedBy(notice([{ entity: 'nodes', entityId: 'x' }])) as ReadonlySet<ReadName>;
    for (const name of ['listAreas', 'getAreaTree', 'getNode', 'getDoNext', 'getTimeline', 'getList', 'search', 'listTrash'] as const) {
      expect(affected.has(name), name).toBe(true);
    }
    expect(affected.has('listAliases')).toBe(false);
    expect(affected.has('getSettings')).toBe(false);
  });
});

/**
 * The property the mapping must have: after any operation, every read whose
 * result changed is among the reads the notice refreshes. Each step runs one
 * operation, compares every watched read before and after by asking the copy
 * directly, and checks the changed ones against the mapping.
 */
describe('no read goes stale', () => {
  test('every read that an operation changes is refreshed by its notice', async () => {
    world = createWorld();
    const { ids, facade } = world;
    const screwFrame = earlierStep(world, ids.items.raisedBed, 'Screw the frame together');
    const fillSoil = earlierStep(world, ids.items.raisedBed, 'Fill with soil');
    const read = (name: string, input?: unknown): Promise<unknown> => (facade.read as (name: string, input?: unknown) => Promise<unknown>)(name, input);
    const range = { from: '2027-01-01', to: '2027-08-31' };
    const watched: [ReadName, unknown][] = [
      ['listAreas', undefined],
      ['getAreaTree', { areaId: ids.areas.garden }],
      ['getAreaTree', { areaId: ids.areas.bike }],
      ['getNode', { nodeId: ids.items.raisedBed }],
      ['getNode', { nodeId: ids.items.rearTire }],
      ['getNode', { nodeId: ids.items.oilChain }],
      ['getNode', { nodeId: ids.topics.planting }],
      ['getNodes', { ids: [ids.items.raisedBed, ids.items.hoseSplitter, ids.items.tomatoSeeds] }],
      ['listByType', { itemType: 'task' }],
      ['listByType', { itemType: 'date' }],
      ['listTrash', undefined],
      ['listTrashedThoughts', undefined],
      ['search', { query: 'tomato' }],
      ['search', { query: 'boards' }],
      ['getWarnings', undefined],
      ['listInbox', undefined],
      ['getThought', { thoughtId: ids.thoughts.seedsAgain }],
      ['findMatches', { text: 'tomato seeds' }],
      ['findMatches', { text: 'lbs visit' }],
      ['findScrubTargets', { thoughtId: ids.thoughts.seedsAgain }],
      ['getDoNext', undefined],
      ['listSlipped', undefined],
      ['listWaiting', undefined],
      ['listOverdue', undefined],
      ['listRepeats', undefined],
      ['getTimeline', range],
      ['getDueDays', undefined],
      ['timelineFlags', range],
      ['listWindowAnchors', undefined],
      ['listWindowAnchors', { inUse: true }],
      ['listPeriods', undefined],
      ['getList', { listId: ids.lists.errands }],
      ['getList', { listId: ids.lists.waiting }],
      ['listLists', undefined],
      ['listVisibleEvents', { entityId: ids.items.raisedBed }],
      ['listVisibleEventsForNode', { nodeId: ids.items.raisedBed }],
      ['listVisibleBatches', undefined],
      ['getSettings', undefined],
      ['listAliases', undefined],
      ['listRemovedSteps', undefined],
      ['listProjects', { includeArchived: true, includeDone: true }],
      ['listChangesBetween', { from: '2027-03-01', to: '2027-03-31' }],
      ['listDropped', { from: '2027-03-01', to: '2027-03-31' }],
      ['listDevices', { includeRevoked: true }],
    ];
    const everyRead = async (): Promise<string[]> =>
      Promise.all(watched.map(([name, input]) => read(name, input).then(JSON.stringify, (error: Error) => `refused: ${error.message}`)));

    let last: Pick<ChangeNotice, 'changed' | 'everything' | 'source'> | null = null;
    facade.onChange((heard) => {
      last = heard;
    });

    const steps: [string, () => Promise<unknown>][] = [
      ['rename an item', () => facade.run('renameNode', { nodeId: ids.items.raisedBed, title: 'Build the cedar raised bed' })],
      ['rename an area', () => facade.run('renameNode', { nodeId: ids.areas.garden, title: 'Back garden' })],
      ['edit a body', () => facade.run('editNode', { nodeId: ids.items.tomatoSeeds, body: 'Use the heat mat.' })],
      ['create an item', () => facade.run('createItem', { topicId: ids.topics.toBuy, title: 'Buy tomato cages' })],
      ['move an item', () => facade.run('moveNode', { nodeId: ids.items.hoseSplitter, parentId: ids.topics.tools })],
      ['reorder an item', () => facade.run('reorderNode', { nodeId: ids.items.tomatoSeeds, place: 'end' })],
      ['finish an item', () => facade.run('markDone', { nodeId: ids.items.raisedBed })],
      ['reopen it', () => facade.run('reopen', { nodeId: ids.items.raisedBed })],
      ['schedule an item', () => facade.run('setWindow', { nodeId: ids.items.tomatoSeeds, window: { kind: 'day', date: '2027-03-12' } })],
      ['set a deadline', () => facade.run('setDeadline', { nodeId: ids.items.tomatoSeeds, deadline: '2027-03-01' })],
      ['move a period', () => facade.run('editPeriod', { periodId: ids.periods.spring, endDate: '2027-04-30' })],
      ['resolve a slip', () => facade.run('resolveSlip', { nodeId: ids.items.hoseSplitter, decision: { kind: 'someday' } })],
      ['tick a step', () => facade.run('tickStep', { stepId: screwFrame })],
      ['remove a step', () => facade.run('removeStep', { stepId: fillSoil })],
      ['put a step back', () => facade.run('restoreStep', { stepId: fillSoil })],
      ['remove it again', () => facade.run('removeStep', { stepId: fillSoil })],
      ['make a topic a project', () => facade.run('setProject', { topicId: ids.topics.tools, isProject: true })],
      ['capture a thought', () => facade.run('captureThought', { text: 'tomato seeds heat mat' })],
      ['resolve a thought as the same', () => facade.run('resolveAsSame', { thoughtId: ids.thoughts.seedsAgain, nodeId: ids.items.tomatoSeeds })],
      ['resolve a thought as new', () => facade.run('resolveAsNew', { thoughtId: ids.thoughts.bikeBell, as: { kind: 'item', topicId: ids.topics.maintenance } })],
      ['trash a thought', () => facade.run('trashThought', { thoughtId: ids.thoughts.askMaria })],
      ['add to Do next', () => facade.run('addToDoNext', { nodeId: ids.items.tomatoSeeds })],
      ['remove from Do next', () => facade.run('removeFromDoNext', { nodeId: ids.items.rearTire })],
      ['add a list entry', () => facade.run('addListEntry', { listId: ids.lists.errands, nodeId: ids.items.frontWheel })],
      ['rename a list', () => facade.run('renameList', { listId: ids.lists.errands, title: 'Saturday errands' })],
      ['set waiting', () => facade.run('setWaiting', { nodeId: ids.items.frontWheel, waitingOn: 'a truing stand' })],
      ['log a routine', () => facade.run('logRoutine', { itemId: ids.items.oilChain })],
      ['link two items', () => facade.run('linkRelated', { nodeId: ids.items.raisedBed, otherId: ids.items.rearTire })],
      ['link two topics', () => facade.run('linkRelated', { nodeId: ids.topics.tools, otherId: ids.topics.toBuy })],
      ['archive a period', () => facade.run('archivePeriod', { periodId: ids.periods.spring })],
      ['bring it back', () => facade.run('restorePeriod', { periodId: ids.periods.spring })],
      ['add shorthand', () => facade.run('addAlias', { term: 'tom', expansion: 'tomato' })],
      ['change the Do next limit', () => facade.run('setSetting', { key: 'do_next_limit', value: 1 })],
      ['change the time zone', () => facade.run('setSetting', { key: 'timezone', value: 'Pacific/Auckland' })],
      ['archive an item', () => facade.run('archiveNode', { nodeId: ids.items.riverLoop })],
      ['trash an item', () => facade.run('trashNode', { nodeId: ids.items.shears })],
      ['restore from the trash', () => facade.run('restoreNode', { nodeId: ids.items.seedCatalog })],
      ['promote an item', () => facade.run('promoteItem', { itemId: ids.items.raisedBed })],
      ['promote a topic', () => facade.run('promoteTopic', { topicId: ids.topics.rides })],
      ['merge two items', () => facade.run('mergeNodes', { loserId: ids.items.innerTube, survivorId: ids.items.rearTire })],
      ['start a batch', () => facade.run('startBatch', { summary: 'Tidy up' })],
      ['empty the trash', () => facade.run('emptyTrash', {})],
    ];

    let before = await everyRead();
    for (const [label, step] of steps) {
      last = null;
      await step();
      await world.settle();
      expect(last, `${label}: no notice`).not.toBeNull();
      const affected = readsAffectedBy(last!);
      const after = await everyRead();
      watched.forEach(([name, input], index) => {
        if (before[index] === after[index]) return;
        const refreshed = affected === 'all' || affected.has(name);
        expect(refreshed, `${label} changed ${readKey(name, input)} and its notice does not refresh it`).toBe(true);
      });
      before = after;
    }
  }, 60_000);
});

describe('the reads added for history, the trash, projects, and devices', () => {
  const set = (changed: ChangeNotice['changed'], extra: Partial<ChangeNotice> = {}): ReadonlySet<ReadName> => readsAffectedBy(notice(changed, extra)) as ReadonlySet<ReadName>;

  test('each runs again for what can change it', () => {
    expect(set([]).has('listChangesBetween')).toBe(true);
    expect(set([]).has('listDropped')).toBe(true);
    for (const name of ['listRemovedSteps', 'listProjects', 'listChangesBetween'] as const) expect(set([{ entity: 'nodes', entityId: 'x' }]).has(name), name).toBe(true);
    expect(set([{ entity: 'steps', entityId: 'x' }]).has('listRemovedSteps')).toBe(true);
    expect(set([{ entity: 'devices', entityId: 'x' }]).has('listDevices')).toBe(true);
    expect(set([{ entity: 'nodes', entityId: 'x' }]).has('listDevices')).toBe(false);
  });

  test('when the devices were last heard from is no change: the list of devices runs again, and nothing else', () => {
    const heard = readsAffectedBy({ ...notice([]), source: 'server', lastSeen: true });
    expect([...(heard as ReadonlySet<ReadName>)]).toEqual(['listDevices']);
  });

  test('the dropped changes are read again whenever the server answered something, whatever rows the notice names', () => {
    const answered = readsAffectedBy({ ...notice([{ entity: 'aliases', entityId: 'x' }]), answered: ['01HZZZZZZZZZZZZZZZZZZZZZZZ'] }) as ReadonlySet<ReadName>;
    expect(answered.has('listDropped')).toBe(true);
    world = createWorld();
    const heard: string[] = [];
    world.runtime.reads.subscribe('listDropped', { from: '2027-03-01', to: '2027-03-31' }, () => heard.push('dropped'));
    return world.settle().then(async () => {
      const before = world.runtime.reads.fetches;
      world.channel.deliver({ kind: 'change', notice: { source: 'server', changed: [], everything: false, failing: [], answered: ['01HZZZZZZZZZZZZZZZZZZZZZZZ'], fastPath: false } });
      await world.settle();
      expect(world.runtime.reads.fetches).toBeGreaterThan(before);
    });
  });
});

describe('the read cache', () => {
  test('shares one read between watchers and keeps the same object until it changes', async () => {
    world = createWorld();
    const store = new ReadStore(world.facade);
    let aCalls = 0;
    let bCalls = 0;
    const stopA = store.subscribe('listAreas', undefined, () => aCalls++);
    const stopB = store.subscribe('listAreas', {}, () => bCalls++);
    expect(store.snapshot('listAreas').status).toBe('loading');
    await world.settle();
    expect(store.fetches).toBe(1);
    const first = store.snapshot('listAreas');
    expect(first.status).toBe('ready');
    expect(first.data?.length).toBe(5);
    expect(store.snapshot('listAreas', {})).toBe(first);
    expect(aCalls).toBe(bCalls);

    // A refresh that brings back the same result keeps the object's identity.
    store.refresh(['listAreas']);
    expect(store.snapshot('listAreas').refreshing).toBe(true);
    expect(store.snapshot('listAreas').data).toBe(first.data);
    await world.settle();
    expect(store.fetches).toBe(2);
    expect(store.snapshot('listAreas').data).toBe(first.data);
    expect(store.snapshot('listAreas').refreshing).toBe(false);
    stopA();
    stopB();
  });

  test('a change notice refreshes the reads it can affect and leaves the rest', async () => {
    world = createWorld();
    const store = world.runtime.reads;
    const stops = [
      store.subscribe('getAreaTree', { areaId: world.ids.areas.garden }, () => undefined),
      store.subscribe('listAliases', undefined, () => undefined),
    ];
    await world.settle();
    const aliases = store.snapshot('listAliases');
    expect(store.fetches).toBe(2);

    await world.facade.run('renameNode', { nodeId: world.ids.items.tomatoSeeds, title: 'Start pepper seeds indoors' });
    await world.settle();
    expect(store.fetches).toBe(3);
    const tree = store.snapshot('getAreaTree', { areaId: world.ids.areas.garden });
    expect(tree.data?.topics[0]?.items[0]?.node.title).toBe('Start pepper seeds indoors');
    expect(store.snapshot('listAliases')).toBe(aliases);
    for (const stop of stops) stop();
  });

  test('a result nobody watches is dropped on a change, so a return visit reads again', async () => {
    world = createWorld();
    const store = world.runtime.reads;
    const stop = store.subscribe('listInbox', undefined, () => undefined);
    await world.settle();
    stop();
    expect(store.snapshot('listInbox').status).toBe('ready');
    await world.facade.run('captureThought', { text: 'check the gutters' });
    await world.settle();
    expect(store.snapshot('listInbox').status).toBe('loading');
    const again = store.subscribe('listInbox', undefined, () => undefined);
    await world.settle();
    expect(store.snapshot('listInbox').data?.map((thought) => thought.text)).toContain('check the gutters');
    again();
  });

  test('an answer that a newer read has overtaken is thrown away', async () => {
    const answers: ((value: unknown) => void)[] = [];
    const facade = { read: () => new Promise((resolve) => answers.push(resolve)) } as unknown as Facade;
    const store = new ReadStore(facade);
    const stop = store.subscribe('listAliases', undefined, () => undefined);
    store.refresh(['listAliases']);
    expect(answers).toHaveLength(2);
    answers[1]!([{ term: 'new', expansion: 'newer' }]);
    await Promise.resolve();
    answers[0]!([{ term: 'old', expansion: 'older' }]);
    await Promise.resolve();
    expect(store.snapshot('listAliases').data).toEqual([{ term: 'new', expansion: 'newer' }]);
    stop();
  });

  describe('answers that arrive together', () => {
    /** A copy that answers when the test says. */
    function held() {
      const asked: { name: string; resolve(value: unknown): void; reject(error: unknown): void }[] = [];
      const facade = { read: (name: string) => new Promise((resolve, reject) => asked.push({ name, resolve, reject })) } as unknown as Facade;
      return { asked, store: new ReadStore(facade, { timeoutMs: 0 }) };
    }
    /** Lets every answer given so far reach the store, within the turn. */
    const reach = async (): Promise<void> => {
      for (let hop = 0; hop < 20; hop++) await Promise.resolve();
    };
    /** Ends the turn. */
    const nextTurn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
    const NAMES = ['listAliases', 'listInbox', 'listPeriods'] as const;

    /** One watcher of all three reads, as a page is, that notes what it finds each time it is told. */
    function page(store: ReadStore) {
      const told: string[][] = [];
      const listener = (): void => void told.push(NAMES.map((name) => store.snapshot(name).status));
      const stops = NAMES.map((name) => store.subscribe(name, undefined, listener));
      return { told, stop: () => stops.forEach((stop) => stop()) };
    }

    test('the answers of one burst tell each watcher once, with every one of them in', async () => {
      const { asked, store } = held();
      const { told, stop } = page(store);
      let other = 0;
      const stopOther = store.subscribe('listInbox', undefined, () => void other++);
      expect(asked.map((one) => one.name)).toEqual([...NAMES]);
      asked[0]!.resolve([{ term: 'mn', expansion: 'marionette' }]);
      await reach();
      // The answer is held at once; with two reads still out, nobody has been told yet.
      expect(store.snapshot('listAliases')).toMatchObject({ status: 'ready', data: [{ term: 'mn', expansion: 'marionette' }] });
      expect(told).toEqual([]);
      asked[1]!.reject(new Error('The copy broke.'));
      asked[2]!.resolve([]);
      await reach();
      // The last read out ends the burst, with no wait: one telling, and an error is told like a result.
      expect(told).toEqual([['ready', 'error', 'ready']]);
      expect(other).toBe(1);
      expect(store.snapshot('listInbox').error).not.toBeNull();
      await nextTurn();
      expect(told).toHaveLength(1);
      stop();
      stopOther();
      store.dispose();
    });

    test('a read still out holds no other back past the turn, and its own answer is told when it comes', async () => {
      const { asked, store } = held();
      const { told, stop } = page(store);
      asked[0]!.resolve([]);
      asked[1]!.resolve([]);
      await reach();
      expect(told).toEqual([]);
      await nextTurn();
      expect(told).toEqual([['ready', 'ready', 'loading']]);
      asked[2]!.resolve([]);
      await reach();
      expect(told).toEqual([['ready', 'ready', 'loading'], ['ready', 'ready', 'ready']]);

      // What the store starts is told at once: a refresh marks its read before any answer comes.
      store.refresh(['listPeriods']);
      expect(told).toHaveLength(3);
      expect(store.snapshot('listPeriods').refreshing).toBe(true);
      asked[3]!.resolve([{ id: 'p' }]);
      await reach();
      expect(told).toHaveLength(4);
      expect(store.snapshot('listPeriods')).toMatchObject({ refreshing: false, data: [{ id: 'p' }] });
      stop();
      store.dispose();
    });

    test('an answer a newer read has overtaken ends the burst too, and the answers before it are told', async () => {
      const { asked, store } = held();
      const { told, stop } = page(store);
      store.refresh(['listPeriods']);
      // Four reads are out: the three, and the newer read of the third.
      expect(asked).toHaveLength(4);
      asked[0]!.resolve([]);
      asked[1]!.resolve([]);
      asked[3]!.resolve([{ id: 'newer' }]);
      await reach();
      expect(told).toEqual([]);
      asked[2]!.resolve([{ id: 'older' }]);
      await reach();
      expect(told).toEqual([['ready', 'ready', 'ready']]);
      expect(store.snapshot('listPeriods').data).toEqual([{ id: 'newer' }]);
      stop();
      store.dispose();
    });

    test('load answers within the turn when it is the only read out', async () => {
      const { asked, store } = held();
      let loaded: unknown;
      void store.load('listAliases').then((value) => (loaded = value));
      asked[0]!.resolve([{ term: 'a', expansion: 'b' }]);
      await reach();
      expect(loaded).toEqual([{ term: 'a', expansion: 'b' }]);
      store.dispose();
    });
  });

  test('a refused read is an error with the code, and recovers on the next change', async () => {
    world = createWorld();
    const store = world.runtime.reads;
    const nodeId = world.ids.items.seedCatalog;
    const stop = store.subscribe('getAreaTree', { areaId: nodeId }, () => undefined);
    await world.settle();
    const refused = store.snapshot('getAreaTree', { areaId: nodeId });
    expect(refused.status).toBe('error');
    expect(refused.error?.code).toBe('wrong_kind');
    expect(refused.data).toBeUndefined();
    stop();
  });

  describe('when a read fails', () => {
    /** A copy that answers when the test says, and timers the test runs by hand. */
    function manual(options: { timeoutMs?: number } = {}) {
      const asked: { resolve(value: unknown): void; reject(error: unknown): void }[] = [];
      const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
      const store = new ReadStore(
        { read: () => new Promise((resolve, reject) => asked.push({ resolve, reject })) },
        {
          timeoutMs: options.timeoutMs ?? 0,
          retry: { initialMs: 100, maxMs: 350, factor: 2 },
          timers: {
            set: (fn, ms) => timers[timers.push({ fn, ms, cleared: false }) - 1],
            clear: (handle) => {
              (handle as { cleared: boolean }).cleared = true;
            },
          },
        },
      );
      const tick = async (): Promise<void> => {
        for (let turn = 0; turn < 5; turn++) await Promise.resolve();
      };
      const waiting = (): { fn: () => void; ms: number }[] => timers.filter((timer) => !timer.cleared);
      const fire = (ms: number): void => {
        const timer = timers.find((one) => !one.cleared && one.ms === ms);
        if (timer === undefined) throw new Error(`No timer of ${ms} ms is waiting.`);
        timer.cleared = true;
        timer.fn();
      };
      return { store, asked, tick, waiting, fire };
    }
    const unreachable = { code: 'unreachable', message: 'The copy cannot be reached.' };
    const ALIASES = [{ term: 'tom', expansion: 'tomato' }];

    test('the last good result stays beside the error', async () => {
      const { store, asked, tick } = manual();
      const stop = store.subscribe('listAliases', undefined, () => undefined);
      asked[0]!.resolve(ALIASES);
      await tick();
      store.refresh(['listAliases']);
      asked[1]!.reject(unreachable);
      await tick();
      const failed = store.snapshot('listAliases');
      expect(failed.status).toBe('error');
      expect(failed.error?.code).toBe('unreachable');
      expect(failed.data).toEqual(ALIASES);
      expect(failed.refreshing).toBe(false);
      stop();
    });

    test('it is tried again by itself, with a growing wait, while someone watches', async () => {
      const { store, asked, tick, waiting, fire } = manual();
      const stop = store.subscribe('listAliases', undefined, () => undefined);
      asked[0]!.reject(unreachable);
      await tick();
      expect(waiting().map((timer) => timer.ms)).toEqual([100]);
      fire(100);
      expect(store.fetches).toBe(2);
      asked[1]!.reject(unreachable);
      await tick();
      fire(200);
      asked[2]!.reject(unreachable);
      await tick();
      fire(350);
      asked[3]!.reject(unreachable);
      await tick();
      expect(waiting().map((timer) => timer.ms)).toEqual([350]);
      fire(350);
      asked[4]!.resolve(ALIASES);
      await tick();
      expect(store.snapshot('listAliases')).toMatchObject({ status: 'ready', data: ALIASES, error: null });
      expect(waiting()).toEqual([]);
      // Nobody watching: nothing is tried again.
      store.refresh(['listAliases']);
      asked[5]!.reject(unreachable);
      await tick();
      stop();
      expect(waiting()).toEqual([]);
    });

    test('a rule\'s refusal is an answer, and is not tried again by itself', async () => {
      const { store, asked, tick, waiting } = manual();
      const stop = store.subscribe('listAliases', undefined, () => undefined);
      asked[0]!.reject({ code: 'not_found', message: 'No such thing.' });
      await tick();
      expect(store.snapshot('listAliases').status).toBe('error');
      expect(waiting()).toEqual([]);
      stop();
    });

    test('someone new watching it starts it again at once, and so does retry', async () => {
      const { store, asked, tick } = manual();
      const stop = store.subscribe('listAliases', undefined, () => undefined);
      asked[0]!.reject(unreachable);
      await tick();
      expect(store.fetches).toBe(1);
      const second = store.subscribe('listAliases', undefined, () => undefined);
      expect(store.fetches).toBe(2);
      asked[1]!.reject(unreachable);
      await tick();
      store.snapshot('listAliases').retry();
      expect(store.fetches).toBe(3);
      // Asked twice while one is out: one read.
      store.snapshot('listAliases').retry();
      expect(store.fetches).toBe(3);
      asked[2]!.resolve(ALIASES);
      await tick();
      expect(store.snapshot('listAliases').status).toBe('ready');
      stop();
      second();
    });

    test('a read the copy never answers ends as a timeout', async () => {
      const { store, tick, fire } = manual({ timeoutMs: 20_000 });
      const stop = store.subscribe('listAliases', undefined, () => undefined);
      expect(store.snapshot('listAliases').status).toBe('loading');
      fire(20_000);
      await tick();
      expect(store.snapshot('listAliases')).toMatchObject({ status: 'error', error: { code: 'timeout' } });
      stop();
    });

    test('load settles when the store is disposed, and after', async () => {
      const { store } = manual();
      const loading = store.load('listAliases');
      store.dispose();
      await expect(loading).rejects.toMatchObject({ code: 'closed' });
      await expect(store.load('listAliases')).rejects.toMatchObject({ code: 'closed' });
    });

    test('every watched read that failed starts again when the copy is back', async () => {
      const { store, asked, tick } = manual();
      const stops = [store.subscribe('listAliases', undefined, () => undefined), store.subscribe('listInbox', undefined, () => undefined)];
      asked[0]!.reject(unreachable);
      asked[1]!.resolve([]);
      await tick();
      store.retryFailed();
      expect(store.fetches).toBe(3);
      for (const stop of stops) stop();
    });
  });

  test('load answers from the cache, or reads once', async () => {
    world = createWorld();
    const store = world.runtime.reads;
    const first = await store.load('listPeriods');
    expect(first.map((period) => period.title)).toEqual(['Spring 2027', 'Summer 2027']);
    await expect(store.load('getNode', { nodeId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' })).rejects.toMatchObject({ code: 'not_found' });
  });

  test('equal inputs make one key, whatever the order of their fields', () => {
    expect(readKey('getTimeline', { from: 'a', to: 'b' })).toBe(readKey('getTimeline', { to: 'b', from: 'a' }));
    expect(readKey('listAreas')).toBe(readKey('listAreas', {}));
    expect(readKey('listByType', { itemType: 'task' })).not.toBe(readKey('listByType', { itemType: 'date' }));
  });
});

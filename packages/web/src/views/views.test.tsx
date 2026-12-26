// @vitest-environment jsdom
import { serveFacade } from '@atlas/sync';
import { act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DO_NEXT_LIST_ID } from '../core-values.js';
import { AtlasRuntime } from '../data/runtime.js';
import { createFacadeClient } from '../facade/client.js';
import { createMemoryChannel } from '../facade/memory-channel.js';
import { providers, renderView } from '../test/render.js';
import { createWorld, earlierStep, TODAY, type World } from '../test/world.js';
import { useAreaPage, useAreasView } from './areas.js';
import { useByTypeView } from './by-type.js';
import { useDetailView, windowChoices } from './detail.js';
import { useDoNextView } from './do-next.js';
import { useFrame } from './frame.js';
import { useListsView } from './lists.js';
import { useSearchView } from './search.js';
import { useSettingsView } from './settings.js';
import { useInboxView, useScrubView } from './thoughts.js';
import { rangeAround, useTimelineView } from './timeline.js';
import { useTrashView } from './trash.js';
import { useTreeView } from './tree.js';

/**
 * Every view model against a real core database: the hook, the read cache,
 * the client, the in-memory channel, `serveFacade`, the sync engine, and
 * core, with nothing replaced.
 */

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});

const titles = (rows: readonly { readonly title: string }[]): string[] => rows.map((row) => row.title);

describe('the frame', () => {
  it('lists the screens with their counts, and the areas in three groups', async () => {
    const { data } = await renderView(world.runtime, () => useFrame());
    expect(data.nav.map((entry) => entry.label)).toEqual(['Do next', 'Timeline', 'What changed', 'Inbox', 'Lists', 'By type', 'All areas', 'Tree', 'Trash', 'Settings']);
    const nav = Object.fromEntries(data.nav.map((entry) => [entry.name, entry]));
    expect(nav['next']).toMatchObject({ count: 2, of: 5, attention: false });
    expect(nav['inbox']).toMatchObject({ count: 3, attention: true });
    expect(nav['areas']?.count).toBe(4);
    expect(titles(data.areas.current)).toEqual(['Garden', 'Bike', 'Community choir']);
    expect(titles(data.areas.reference)).toEqual(['Recipes']);
    expect(titles(data.areas.archived)).toEqual(['Old flat']);
    expect(data.areas.current[0]).toMatchObject({ slipped: 1, route: { name: 'area', areaId: world.ids.areas.garden } });
    expect(data.today.date).toBe(TODAY);
    // Only the mark: nothing about how much is waiting to sync.
    expect(data.sync).toBe('offline');
    expect(JSON.stringify(data)).not.toMatch(/pending|held/);
  });
});

describe('a view whose reads fail after it had data', () => {
  it('keeps what it showed, says what went wrong, and reads again when asked', async () => {
    const channel = createMemoryChannel();
    const host = serveFacade({ engine: world.engine, db: world.db, viewer: 'user', post: channel.deliver, clock: () => world.now });
    let answering = true;
    channel.serve((request) => (answering ? host.handle(request) : undefined));
    // No retry by itself in this test: the view's own `retry` is what is tried.
    const runtime = new AtlasRuntime({ facade: createFacadeClient(channel), channel, reads: { timeoutMs: 30, retry: { initialMs: 1e9, maxMs: 1e9, factor: 1 } } });
    const view = await renderView(runtime, () => useAreasView());
    const shown = titles(view.data.current);
    expect(view.view.error).toBeNull();

    answering = false;
    act(() => runtime.reads.refreshAll());
    await waitFor(() => expect(view.rendered.result.current.error?.code).toBe('timeout'));
    // Still ready, with the last good data beside the error.
    expect(view.rendered.result.current.status).toBe('ready');
    expect(titles(view.data.current)).toEqual(shown);
    expect(view.rendered.result.current.refreshing).toBe(false);

    answering = true;
    world.engine.run('createArea', { title: 'Made while unreachable', areaKind: 'area' });
    act(() => view.rendered.result.current.retry());
    await waitFor(() => expect(view.rendered.result.current.error).toBeNull());
    await waitFor(() => expect(titles(view.data.current)).toContain('Made while unreachable'));
    host.close();
  });

  it('is an error with a way to try again when it never had data', async () => {
    const channel = createMemoryChannel();
    const host = serveFacade({ engine: world.engine, db: world.db, viewer: 'user', post: channel.deliver, clock: () => world.now });
    let answering = false;
    channel.serve((request) => (answering ? host.handle(request) : undefined));
    const runtime = new AtlasRuntime({ facade: createFacadeClient(channel), channel, reads: { timeoutMs: 30, retry: { initialMs: 1e9, maxMs: 1e9, factor: 1 } } });
    const { renderHook } = await import('@testing-library/react');
    const hook = renderHook(() => useAreasView(), { wrapper: providers(runtime) });
    await waitFor(() => expect(hook.result.current.status).toBe('error'));
    expect(hook.result.current.error?.code).toBe('timeout');
    answering = true;
    act(() => hook.result.current.retry());
    await waitFor(() => expect(hook.result.current.status).toBe('ready'));
    host.close();
  });
});

describe('all areas', () => {
  it('groups the areas and counts what is in them', async () => {
    const view = await renderView(world.runtime, () => useAreasView());
    expect(titles(view.data.current)).toEqual(['Garden', 'Bike', 'Community choir']);
    const garden = view.data.current[0];
    expect(garden).toMatchObject({ kind: 'area', state: 'current', summary: 'The back yard beds and what grows in them.', archived: false });
    expect(garden?.counts).toMatchObject({ topics: 3, slipped: 1 });
    // Core's counts, as core gives them: nothing is counted again here.
    const core = (await world.facade.read('listAreas')).find((entry) => entry.area.id === world.ids.areas.garden);
    expect(garden?.counts).toEqual(core?.counts);
    expect(garden?.scheduled).toBe(core?.counts.scheduled);
    expect(typeof garden?.scheduled).toBe('number');
    expect(view.data.order).toHaveLength(5);
  });

  it('creates, renames, and archives an area, and the view follows', async () => {
    const view = await renderView(world.runtime, () => useAreasView());
    const made = await view.act((actions) => actions.createArea({ title: 'Car', areaKind: 'asset' }));
    expect(made.ok).toBe(true);
    expect(titles(view.data.current)).toContain('Car');
    if (!made.ok) return;
    await view.act((actions) => actions.rename(made.value!.id, 'The car'));
    await view.act((actions) => actions.setAreaState(made.value!.id, 'reference'));
    expect(titles(view.data.reference)).toContain('The car');
    await view.act((actions) => actions.archive(made.value!.id));
    expect(titles(view.data.archived)).toContain('The car');
    // Archived is a flag: restored, it returns to the group it had.
    await view.act((actions) => actions.restore(made.value!.id));
    expect(titles(view.data.reference)).toContain('The car');
  });
});

describe('one area', () => {
  it('lays the area out as topics with their items', async () => {
    const { ids } = world;
    earlierStep(world, ids.items.raisedBed, 'Cut the boards to length');
    const view = await renderView(world.runtime, () => useAreaPage(ids.areas.garden));
    expect(view.data.area.title).toBe('Garden');
    expect(titles(view.data.topics)).toEqual(['Spring planting', 'Tools', 'To buy']);
    const planting = view.data.topics[0];
    expect(planting).toMatchObject({ isProject: true, prose: 'Everything that has to be in the ground before the last frost.' });
    expect(titles(planting?.items ?? [])).toEqual(['Start tomato seeds indoors', 'Build the raised bed', 'Order compost']);
    expect(titles(planting?.archivedItems ?? [])).toEqual(['Winter mulch plan']);
    expect(planting?.counts).toEqual({ items: 3, open: 2, done: 1 });
    const bed = planting?.items[1];
    // The item has a checklist in core, from before; the screens show none of it.
    expect(bed).not.toHaveProperty('steps');
    expect(bed?.window).toMatchObject({ kind: 'week', label: 'Week of Mar 8', range: 'Mar 8 – 14', open: true });
    expect(bed?.flags).toMatchObject({ onDoNext: true, pulledForward: false });
    expect(bed?.address.map((part) => part.title)).toEqual(['Garden', 'Spring planting', 'Build the raised bed']);
    // An item with no window of its own takes its project topic's.
    expect(planting?.items[0]?.window).toMatchObject({ kind: 'inherited', fromTopicId: ids.topics.planting });
    const splitter = view.data.topics[2]?.items[0];
    expect(splitter).toMatchObject({ state: 'slipped', repeatCount: 4 });
    expect(view.data.order).toContain(ids.items.raisedBed);
    // The trashed item is nowhere.
    expect(JSON.stringify(titles(view.data.topics.flatMap((topic) => [...topic.items, ...topic.archivedItems])))).not.toContain('Old seed catalog order');
  });

  it('adds, finishes, and trashes an item', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useAreaPage(ids.areas.bike));
    const made = await view.act((actions) => actions.createItem(ids.topics.maintenance, 'Tighten the headset'));
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    const find = (): (typeof view.data.topics)[number]['items'][number] | undefined => view.data.topics[0]?.items.find((item) => item.id === made.value!.id);
    // The topic's default type made it a task.
    expect(find()).toMatchObject({ itemType: 'task', state: 'unscheduled', done: false });
    await view.act((actions) => actions.toggleDone({ id: made.value!.id, done: false }));
    expect(find()).toMatchObject({ done: true, state: 'done' });
    await view.act((actions) => actions.trash(made.value!.id));
    expect(find()).toBeUndefined();
  });

  it('reports a refusal with the rule\'s code and leaves the view as it was', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useAreaPage(ids.areas.garden));
    const before = view.data;
    const outcome = await view.act((actions) => actions.finish(ids.items.shears));
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.error.code.length).toBeGreaterThan(0);
    expect(titles(view.data.topics)).toEqual(titles(before.topics));
  });

  it('counts a topic\'s things to do as core counts the area\'s: waiting is still to do, and a note is not', async () => {
    const { ids, runtime, facade } = world;
    await runtime.run('setWaiting', { nodeId: ids.items.tomatoSeeds, waitingOn: 'the seed order' });
    for (const areaId of [ids.areas.garden, ids.areas.bike]) {
      const view = await renderView(runtime, () => useAreaPage(areaId));
      const core = (await facade.read('listAreas')).find((entry) => entry.area.id === areaId)?.counts;
      if (core === undefined) throw new Error('no area');
      const sum = (pick: (counts: { open: number; done: number }) => number): number => view.data.topics.reduce((total, topic) => total + pick(topic.counts), 0);
      // Core's area count takes in a project topic's own status as well as the items'.
      const projects = (status: readonly string[]): number => view.data.topics.filter((topic) => status.includes(topic.row.node.status ?? '')).length;
      expect(sum((counts) => counts.open) + projects(['open', 'waiting'])).toBe(core.open);
      expect(sum((counts) => counts.done) + projects(['done'])).toBe(core.done);
      if (areaId === ids.areas.garden) expect(core.waiting).toBeGreaterThan(0);
      // A fact is neither open nor done, so a topic of facts has nothing open.
      for (const topic of view.data.topics) expect(topic.counts.open + topic.counts.done).toBe(topic.items.filter((item) => item.node.status !== null).length);
      // The area's own numbers on its page are core's, untouched.
      expect(view.data.area.counts).toEqual(core);
      view.rendered.unmount();
    }
  });

  it('is an error, not a blank, for an area that does not exist', async () => {
    const rendered = await renderView(world.runtime, () => useAreasView());
    rendered.rendered.unmount();
    const { renderHook, waitFor } = await import('@testing-library/react');
    const hook = renderHook(() => useAreaPage('01HZZZZZZZZZZZZZZZZZZZZZZZ'), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(hook.result.current.status).toBe('error'));
    expect(hook.result.current.error?.code).toBe('not_found');
  });
});

describe('the tree', () => {
  it('says so when the address names an area or a topic that is not there', async () => {
    const { ids } = world;
    const { renderHook, waitFor } = await import('@testing-library/react');
    const gone = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
    const topic = renderHook(() => useTreeView({ areaId: ids.areas.bike, topicId: gone }), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(topic.result.current.status).toBe('error'));
    expect(topic.result.current.error).toMatchObject({ code: 'not_found', details: { topicId: gone } });
    topic.unmount();
    // A topic of another area is not in this one either.
    const elsewhere = renderHook(() => useTreeView({ areaId: ids.areas.bike, topicId: ids.topics.planting }), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(elsewhere.result.current.status).toBe('error'));
    elsewhere.unmount();
    const area = renderHook(() => useTreeView({ areaId: gone }), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(area.result.current.status).toBe('error'));
    expect(area.result.current.error?.code).toBe('not_found');
  });

  it('a drop that moves nothing runs nothing: no change in the log, and the undo slot is left alone', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useTreeView({ areaId: ids.areas.bike, topicId: ids.topics.rides }));
    const renamed = await runtime.run('renameNode', { nodeId: ids.items.brake, title: 'An earlier change' });
    const events = (): number => Number(world.db.prepare('SELECT count(*) AS n FROM events').get()?.['n']);
    const before = events();
    const [first, second, third] = view.data.items;
    if (first === undefined || second === undefined || third === undefined) throw new Error('no rows');
    for (const target of [
      { at: 'after', node: first.node },
      { at: 'before', node: third.node },
    ] as const) {
      expect(view.actions.planDrop([second.node], target)).toEqual({ ok: false, reason: 'same_place' });
      expect(await view.act((actions) => actions.drop([second.node], target))).toEqual({ status: 'not_offered', reason: 'same_place' });
    }
    expect(events()).toBe(before);
    expect(runtime.undoable.get()).toMatchObject({ opId: renamed.opId });
  });

  it('a drag that began before the row was moved elsewhere goes by where the row is now', async () => {
    const { ids, runtime, facade } = world;
    const view = await renderView(runtime, () => useTreeView({ areaId: ids.areas.bike, topicId: ids.topics.rides }));
    const [loop, ride] = view.data.items;
    if (loop === undefined || ride === undefined) throw new Error('no rows');
    // The row being held still says it is in Rides.
    const held = ride.node;
    expect(held.parentId).toBe(ids.topics.rides);
    await view.act(() => runtime.run('moveNode', { nodeId: held.id, parentId: ids.topics.maintenance }));
    // Dropped beside its old neighbour: a move back to Rides, not a reorder among siblings it no longer has.
    const plan = view.actions.planDrop([held], { at: 'after', node: loop.node });
    expect(plan.ok && plan.calls.map((call) => call.name)).toEqual(['moveNode']);
    const dropped = await view.act((actions) => actions.drop([held], { at: 'after', node: loop.node }));
    expect(dropped.status).toBe('done');
    expect((await facade.read('getNode', { nodeId: held.id })).node.parentId).toBe(ids.topics.rides);
    expect(titles(view.data.items).slice(0, 2)).toEqual(['River loop with Ines', 'Charity ride']);
  });

  it('shows three columns for the address', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useTreeView({ areaId: ids.areas.bike, topicId: ids.topics.rides }));
    expect(view.data.area?.title).toBe('Bike');
    expect(titles(view.data.topics)).toEqual(['Maintenance', 'Rides']);
    expect(view.data.topic?.title).toBe('Rides');
    expect(titles(view.data.items)).toEqual(['River loop with Ines', 'Charity ride', 'Train for the charity ride']);
    expect(view.data.depth).toBe(2);
    expect(view.data.topics[0]?.choose).toEqual({ name: 'tree', areaId: ids.areas.bike, topicId: ids.topics.maintenance });
  });

  it('opens on the first area and its first topic', async () => {
    const view = await renderView(world.runtime, () => useTreeView({}));
    expect(view.data.area?.title).toBe('Garden');
    expect(view.data.topic?.title).toBe('Spring planting');
    expect(view.data.depth).toBe(0);
  });

  it('reorders with the keyboard and moves by drop', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useTreeView({ areaId: ids.areas.bike, topicId: ids.topics.rides }));
    const ride = view.data.items[1];
    if (ride === undefined) throw new Error('no item');
    const stepped = await view.act((actions) => actions.step(ride.node, 'up'));
    expect(stepped.status).toBe('done');
    expect(titles(view.data.items)).toEqual(['Charity ride', 'River loop with Ines', 'Train for the charity ride']);

    const top = await view.act((actions) => actions.step(ride.node, 'up'));
    expect(top).toEqual({ status: 'not_offered', reason: 'same_place' });

    const maintenance = view.data.topics[0];
    if (maintenance === undefined) throw new Error('no topic');
    const moved = await view.act((actions) => actions.drop([ride.node], { at: 'inside', node: maintenance.row.node }));
    expect(moved.status).toBe('done');
    expect(titles(view.data.items)).toEqual(['River loop with Ines', 'Train for the charity ride']);

    const loop = view.data.items[0];
    if (loop === undefined) throw new Error('no item');
    const back = await view.act((actions) => actions.reparent(loop.node, 'previous'));
    expect(back.status).toBe('done');
    expect(titles(view.data.items)).toEqual(['Train for the charity ride']);

    // An item let go on an area needs a topic: the view is told which area, and nothing runs.
    const bike = view.data.area;
    const train = view.data.items[0];
    if (bike === null || train === undefined) throw new Error('no rows');
    expect(view.actions.planDrop([train.node], { at: 'inside', node: bike.node })).toEqual({ ok: false, reason: 'needs_topic', areaId: ids.areas.bike });
  });

  it('moves several rows as one batch, undone with one action', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useTreeView({ areaId: ids.areas.bike, topicId: ids.topics.rides }));
    const [a, b] = view.data.items;
    const maintenance = view.data.topics[0];
    if (a === undefined || b === undefined || maintenance === undefined) throw new Error('no rows');
    await view.act((actions) => actions.drop([a.node, b.node], { at: 'inside', node: maintenance.row.node }));
    expect(view.data.items).toHaveLength(1);
    expect(runtime.undoable.get()).toMatchObject({ kind: 'batch', summary: 'Move 2 things' });
    await view.act(() => runtime.undoLast());
    expect(view.data.items).toHaveLength(3);
  });
});

describe('Do next', () => {
  it('shows today\'s entries and the three kinds of candidates', async () => {
    const view = await renderView(world.runtime, () => useDoNextView());
    expect(view.data).toMatchObject({ listId: DO_NEXT_LIST_ID, limit: 5, room: 3, over: 0 });
    expect(view.data.slots).toEqual([true, true, false, false, false]);
    expect(titles(view.data.entries)).toEqual(['Build the raised bed', 'Replace the rear tire']);
    expect(titles(view.data.candidates.slipped)).toEqual(['Buy a hose splitter']);
    expect(view.data.candidates.slipped[0]?.slips).toEqual({ times: 1, ask: false });
    expect(titles(view.data.candidates.oftenRepeated)).toEqual(['Sharpen the mower blade']);
    expect(view.data.entries[1]?.deadline).toMatchObject({ date: '2027-03-16', overdue: false, fromToday: 6 });
    expect(view.data.today.date).toBe(TODAY);
  });

  it('adds, reorders, finishes, and resolves a slip', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useDoNextView());
    await view.act((actions) => actions.addAt(ids.items.mowerBlade, 'start'));
    expect(titles(view.data.entries)).toEqual(['Sharpen the mower blade', 'Build the raised bed', 'Replace the rear tire']);
    // It has no window, or one not yet open: on Do next it is pulled forward.
    expect(view.data.room).toBe(2);
    await view.act((actions) => actions.step(ids.items.rearTire, 'first'));
    expect(view.data.order[0]).toBe(ids.items.rearTire);
    await view.act((actions) => actions.drop(ids.items.rearTire, { at: 'after', nodeId: ids.items.raisedBed }));
    expect(view.data.order).toEqual([ids.items.mowerBlade, ids.items.raisedBed, ids.items.rearTire]);
    await view.act((actions) => actions.removeFromDoNext(ids.items.mowerBlade));
    expect(view.data.order).toEqual([ids.items.raisedBed, ids.items.rearTire]);

    const slip = await view.act((actions) => actions.resolveSlip(ids.items.hoseSplitter, { kind: 'do_now' }));
    expect(slip.ok && slip.value!.addedToDoNext).toBe(true);
    expect(view.data.candidates.slipped).toEqual([]);
    expect(view.data.order).toContain(ids.items.hoseSplitter);
  });

  it('marks an entry whose window has not opened as pulled forward', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useDoNextView());
    await view.act(() => runtime.run('setWindow', { nodeId: ids.items.mowerBlade, window: { kind: 'day', date: '2027-06-01' } }));
    await view.act((actions) => actions.addToDoNext(ids.items.mowerBlade));
    expect(view.data.entries.map((row) => row.flags.pulledForward)).toEqual([false, false, true]);
  });

  it('asks about something from its third slip on, the open one counted', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useDoNextView());
    for (const [decided, times, ask] of [[1, 2, false], [2, 3, true]] as const) {
      world.db.prepare('UPDATE nodes SET slip_count = :decided WHERE id = :id').run({ decided, id: ids.items.hoseSplitter });
      await view.act(async () => runtime.reads.refreshAll());
      expect(view.data.candidates.slipped.map((row) => row.slips)).toEqual([{ times, ask }]);
    }
  });

  it('says when the list is over its limit, and blocks nothing', async () => {
    const view = await renderView(world.runtime, () => useDoNextView());
    await view.act(() => world.runtime.run('setSetting', { key: 'do_next_limit', value: 1 }));
    expect(view.data).toMatchObject({ limit: 1, over: 1, room: 0 });
    expect(view.data.entries).toHaveLength(2);
  });
});

describe('the timeline', () => {
  const range = rangeAround(TODAY);

  it('gives what is planned, finished, and due, by area, with no geometry', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useTimelineView(range));
    expect(view.data.range).toEqual({ from: '2027-01-01', to: '2027-11-30' });
    expect(view.data.months).toHaveLength(11);
    expect(view.data.months[2]).toEqual({ month: '2027-03', label: 'March 2027', start: '2027-03-01', end: '2027-03-31' });
    expect(view.data.todayInRange).toBe(true);
    expect(view.data.periods.map((period) => [period.title, period.current])).toEqual([
      ['Spring 2027', true],
      ['Summer 2027', false],
    ]);
    expect(view.data.groups.map((group) => group.area.title)).toEqual(['Garden', 'Bike']);
    const garden = view.data.groups[0];
    const bed = garden?.spans.find((span) => span.row.id === ids.items.raisedBed);
    expect(bed).toMatchObject({ start: '2027-03-08', end: '2027-03-14', kind: 'week', movable: true, slipped: false });
    const planting = garden?.spans.find((span) => span.row.id === ids.topics.planting);
    expect(planting).toMatchObject({ kind: 'period', periodId: ids.periods.spring, movable: false });
    expect(garden?.byPeriod[0]?.title).toBe('Spring 2027');
    const seeds = garden?.spans.find((span) => span.row.id === ids.items.tomatoSeeds);
    expect(seeds).toMatchObject({ kind: 'inherited', insideTopicId: ids.topics.planting, movable: false });
    expect(garden?.finished.map((done) => done.row.title)).toEqual(['Order compost']);
    const bike = view.data.groups[1];
    expect(bike?.deadlines.map((due) => [due.row.title, due.date.date])).toEqual([['Replace the rear tire', '2027-03-16']]);
    const train = bike?.spans.find((span) => span.row.id === ids.items.trainForRide);
    expect(train).toMatchObject({ kind: 'relative', movable: false });
    expect(view.data.flags.map((flag) => `${flag.kind}:${flag.title}`).sort()).toEqual(['date:Charity ride', 'date:Spring concert', 'deadline:Replace the rear tire']);
    expect(titles(view.data.slipped)).toEqual(['Buy a hose splitter']);
    expect(view.data.unscheduled).toBeGreaterThan(0);
    // Dates and labels only: nothing in pixels or columns.
    expect(JSON.stringify(view.data)).not.toMatch(/"(x|y|left|top|width|height|column|px)"/);
  });

  it('schedules by drop, and moves a bar from the pointer and the keyboard', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useTimelineView(range));
    const span = (id: string) => view.data.groups.flatMap((group) => group.spans).find((one) => one.row.id === id);
    const unscheduled = view.data.unscheduled;
    await view.act((actions) => actions.drop([ids.items.brake], { onto: 'month', date: '2027-05-20' }));
    expect(span(ids.items.brake)).toMatchObject({ start: '2027-05-01', end: '2027-05-31', kind: 'month' });
    expect(view.data.unscheduled).toBe(unscheduled - 1);

    const bed = span(ids.items.raisedBed);
    if (bed === undefined) throw new Error('no span');
    await view.act((actions) => actions.shift(bed.row.node, 7));
    expect(span(ids.items.raisedBed)).toMatchObject({ start: '2027-03-15', end: '2027-03-21' });
    const later = span(ids.items.raisedBed);
    if (later === undefined) throw new Error('no span');
    await view.act((actions) => actions.step(later.row.node, 'earlier'));
    expect(span(ids.items.raisedBed)?.start).toBe('2027-03-08');

    const planting = span(ids.topics.planting);
    if (planting === undefined) throw new Error('no span');
    expect(await view.act((actions) => actions.shift(planting.row.node, 3))).toEqual({ status: 'not_offered', reason: 'follows_period' });

    await view.act((actions) => actions.drop([ids.items.raisedBed, ids.items.brake], { onto: 'unscheduled' }));
    expect(span(ids.items.brake)).toBeUndefined();
    expect(world.runtime.undoable.get()).toMatchObject({ kind: 'batch', summary: 'Schedule 2 things' });
  });
});

describe('lists', () => {
  it('shows every list with its entries in three buckets', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useListsView());
    const byTitle = Object.fromEntries(view.data.lists.map((list) => [list.title, list]));
    expect(Object.keys(byTitle)).toEqual(expect.arrayContaining(['Weekend errands', 'Everything waiting']));
    // Do next has its own screen.
    expect(view.data.lists.some((list) => list.id === DO_NEXT_LIST_ID)).toBe(false);
    const errands = byTitle['Weekend errands'];
    expect(errands).toMatchObject({ kind: 'manual', computed: false, to: { name: 'lists', listId: ids.lists.errands } });
    expect(titles(errands?.left ?? [])).toEqual(['Buy a hose splitter', 'Replace the rear tire']);
    const waiting = byTitle['Everything waiting'];
    expect(waiting).toMatchObject({ kind: 'rule', computed: true, rule: { status: 'waiting' } });
    expect(titles(waiting?.left ?? [])).toEqual(['Fix the squeaky brake']);
    expect(waiting?.left[0]?.waitingOn).toBe('the shop to call back');
    expect(view.data.chosen).toBeNull();
  });

  it('follows a finished entry into its bucket, and reorders, adds, and removes', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useListsView(ids.lists.errands));
    expect(view.data.chosen?.title).toBe('Weekend errands');
    await view.act((actions) => actions.finish(ids.items.rearTire));
    expect(titles(view.data.chosen?.finished ?? [])).toEqual(['Replace the rear tire']);
    expect(titles(view.data.chosen?.left ?? [])).toEqual(['Buy a hose splitter']);
    await view.act((actions) => actions.reopen(ids.items.rearTire));

    const chosen = view.data.chosen;
    if (chosen === null) throw new Error('no list');
    await view.act((actions) => actions.step(chosen, ids.items.rearTire, 'up'));
    expect(view.data.chosen?.order).toEqual([ids.items.rearTire, ids.items.hoseSplitter]);
    await view.act((actions) => actions.addEntry(ids.lists.errands, ids.items.maria));
    expect(view.data.chosen?.left.find((row) => row.id === ids.items.maria)).toMatchObject({ bucket: 'left', doable: false });
    await view.act((actions) => actions.removeEntry(ids.lists.errands, ids.items.maria));
    expect(view.data.chosen?.order).toEqual([ids.items.rearTire, ids.items.hoseSplitter]);

    // A rule list's entries are worked out: core refuses a hand-made entry.
    const refused = await view.act((actions) => actions.addEntry(ids.lists.waiting, ids.items.maria));
    expect(refused.ok).toBe(false);
  });

  it('creates, renames, archives, and restores a list', async () => {
    const view = await renderView(world.runtime, () => useListsView());
    const made = await view.act((actions) => actions.create('Before the trip', { nodeIds: [world.ids.items.oilChain] }));
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    const id = made.value!.id;
    expect(titles(view.data.lists.find((list) => list.id === id)?.left ?? [])).toEqual(['Oil the chain']);
    await view.act((actions) => actions.renameList(id, 'Before the ride'));
    await view.act((actions) => actions.archiveList(id));
    expect(titles(view.data.archivedLists)).toContain('Before the ride');
    await view.act((actions) => actions.restoreList(id));
    expect(titles(view.data.lists)).toContain('Before the ride');
  });
});

describe('by type', () => {
  it('lists one type across every area, with a count on each tab', async () => {
    const view = await renderView(world.runtime, () => useByTypeView('person'));
    expect(titles(view.data.rows)).toEqual(['Maria (alto section lead)']);
    expect(view.data.rows[0]?.homeLabel).toBe('Community choir › People');
    const tabs = Object.fromEntries(view.data.tabs.map((tab) => [tab.type, tab]));
    expect(tabs['person']).toMatchObject({ count: 1, chosen: true, route: { name: 'types', type: 'person' } });
    expect(tabs['date']?.count).toBe(2);
    expect(tabs['project']?.count).toBe(1);
    expect(view.data.tabs[0]?.type).toBe('task');
  });

  it('lists project topics with their progress', async () => {
    const view = await renderView(world.runtime, () => useByTypeView('project'));
    expect(view.data.rows).toEqual([]);
    expect(view.data.projects.map((row) => [row.title, row.tasks])).toEqual([['Spring planting', { open: 2, done: 1 }]]);
    // The numbers and the items are core's (`listProjects`), not counted again here.
    const core = await world.facade.read('listProjects', { includeArchived: false, includeDone: true });
    expect(view.data.projects.map((row) => row.tasks)).toEqual(core.map((project) => project.tasks));
    expect(view.data.projects[0]?.items.map((item) => item.id)).toEqual(core[0]?.items.map((item) => item.id));
    expect(view.data.projects[0]?.items.length).toBeGreaterThan(0);
    await view.act((actions) => actions.finish(world.ids.items.tomatoSeeds));
    expect(view.data.projects[0]?.tasks).toEqual({ open: 1, done: 2 });
  });

  it('leaves archived items out unless asked', async () => {
    const without = await renderView(world.runtime, () => useByTypeView('task'));
    expect(titles(without.data.rows)).not.toContain('Winter mulch plan');
    expect(titles(without.data.rows)).not.toContain('Old seed catalog order');
    without.rendered.unmount();
    const withArchived = await renderView(world.runtime, () => useByTypeView('task', { archived: true }));
    expect(titles(withArchived.data.rows)).toContain('Winter mulch plan');
    expect(withArchived.data.showing.archived).toBe(true);
  });
});

describe('the Inbox', () => {
  it('shows unsorted thoughts, oldest first, each with the place it most likely belongs', async () => {
    const view = await renderView(world.runtime, () => useInboxView());
    expect(view.data.count).toBe(3);
    expect(view.data.thoughts.map((thought) => thought.text)).toEqual(['start the tomato seeds indoors', 'ask Maria about the concert folders', 'new bell for the bike']);
    const first = view.data.thoughts[0];
    expect(first?.closest?.row.addressLabel).toBe('Garden › Spring planting › Start tomato seeds indoors');
    expect(first?.closest?.reasonLabel.length).toBeGreaterThan(0);
    expect(first).toMatchObject({ fromAgent: false, private: false, note: null, status: 'inbox' });
    expect(first?.capturedAt.day.date).toBe(TODAY);
  });

  it('trashes, rewords, hides, and brings back a thought', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useInboxView());
    await view.act((actions) => actions.edit(ids.thoughts.bikeBell, 'a louder bell for the bike'));
    expect(view.data.thoughts[2]?.text).toBe('a louder bell for the bike');
    await view.act((actions) => actions.setPrivate(ids.thoughts.bikeBell, true));
    expect(view.data.thoughts[2]?.private).toBe(true);
    await view.act((actions) => actions.trash(ids.thoughts.bikeBell));
    expect(view.data.count).toBe(2);
    await view.act((actions) => actions.returnToInbox(ids.thoughts.bikeBell));
    expect(view.data.count).toBe(3);
  });

  it('shows what a scrub would reach, and scrubs', async () => {
    const { ids, runtime, facade } = world;
    // The thought becomes an item, so its text is copied to the item's title.
    const placed = await runtime.run('resolveAsNew', { thoughtId: ids.thoughts.bikeBell, as: { kind: 'item', topicId: ids.topics.maintenance } });
    expect(placed.ok).toBe(true);
    const view = await renderView(runtime, () => useScrubView(ids.thoughts.bikeBell));
    expect(view.data.thought.text).toBe('new bell for the bike');
    expect(view.data.places.length).toBeGreaterThan(0);
    const title = view.data.places.find((place) => place.text === 'new bell for the bike');
    expect(title).toMatchObject({ match: 'exact', held: 'current' });
    const scrubbed = await view.act((actions) => actions.scrub(ids.thoughts.bikeBell, view.data.places.map((place) => place.ref)));
    expect(scrubbed.ok).toBe(true);
    expect((await facade.read('getThought', { thoughtId: ids.thoughts.bikeBell })).text).toBe('[scrubbed]');
    // A scrub cannot be undone, so no undo is offered for it.
    expect(runtime.undoable.get()?.kind === 'operation' && runtime.undoable.get()).not.toMatchObject({ name: 'scrubThought' });
  });
});

describe('search', () => {
  it('finds nodes and thoughts, with the match marked', async () => {
    const view = await renderView(world.runtime, () => useSearchView('  tire '));
    expect(view.data.query).toBe('tire');
    const node = view.data.hits.find((hit) => hit.kind === 'node');
    expect(node?.row?.title).toBe('Replace the rear tire');
    expect(node?.snippet.some((part) => part.match && part.text.toLowerCase() === 'tire')).toBe(true);
    expect(node?.snippet.map((part) => part.text).join('')).toContain('rear');
    expect(view.data.counts.items).toBeGreaterThan(0);
    expect(view.data.order).toContain(world.ids.items.rearTire);
  });

  it('finds finished and archived things, and thoughts by their own words', async () => {
    const done = await renderView(world.runtime, () => useSearchView('compost'));
    expect(done.data.hits.some((hit) => hit.kind === 'node' && hit.row.done)).toBe(true);
    done.rendered.unmount();
    const thought = await renderView(world.runtime, () => useSearchView('folders'));
    const hit = thought.data.hits.find((one) => one.kind === 'thought');
    expect(hit?.kind === 'thought' && hit.thought.text).toBe('ask Maria about the concert folders');
    expect(hit?.row).toBeNull();
  });

  it('asks for nothing when the query is empty', async () => {
    const view = await renderView(world.runtime, () => useSearchView('   '));
    expect(view.data).toMatchObject({ empty: true, hits: [], query: '' });
  });
});

describe('the trash', () => {
  it('lists what was trashed and restores it', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useTrashView());
    expect(view.data.count).toBe(1);
    expect(view.data.nodes[0]).toMatchObject({ title: 'Old seed catalog order', homeLabel: 'Garden › To buy' });
    expect(view.data.nodes[0]?.trashedAt?.day.date).toBe(TODAY);
    expect(view.data.nodes[0]).toMatchObject({ kindLabel: 'Item', where: 'Garden › To buy' });
    expect(view.data.nodes[0]?.under).toEqual({ topics: 0, items: 0 });
    expect(view.data.emptyLabel).toBe('The listed entry');
    await view.act((actions) => actions.restore(ids.items.seedCatalog));
    expect(view.data.count).toBe(0);
  });

  it('says how much sits under a trashed topic, from core', async () => {
    const { ids, runtime, facade } = world;
    await runtime.run('trashNode', { nodeId: ids.topics.planting });
    const view = await renderView(runtime, () => useTrashView());
    const row = view.data.nodes.find((one) => one.id === ids.topics.planting);
    const core = (await facade.read('listTrash')).find((one) => one.id === ids.topics.planting);
    expect(row?.under).toEqual({ topics: core?.under.topics, items: core?.under.items });
    expect(row?.under.items).toBeGreaterThan(0);
    expect(row).toMatchObject({ kindLabel: 'Topic', where: 'Garden' });
  });

  it('shows no removed checklist step, and emptying takes none along', async () => {
    const { ids, runtime, facade } = world;
    // Core keeps the steps made before; the screens never show or empty them.
    const fillSoil = earlierStep(world, ids.items.raisedBed, 'Fill with soil');
    await runtime.run('removeStep', { stepId: fillSoil });
    const view = await renderView(runtime, () => useTrashView());
    expect(view.data).not.toHaveProperty('removedSteps');
    expect(view.actions).not.toHaveProperty('restoreStep');
    expect(view.data.count).toBe(1);
    await view.act((actions) => actions.empty({ nodeIds: view.data.nodes.map((row) => row.id), thoughtIds: [] }));
    expect(view.data.count).toBe(0);
    expect((await facade.read('listRemovedSteps')).map(({ step }) => step.id)).toEqual([fillSoil]);
  });

  it('empties only what is shown, for good', async () => {
    const { ids, runtime, facade } = world;
    const view = await renderView(runtime, () => useTrashView());
    const shown = view.data.nodes.map((row) => row.id);
    // Trashed a moment later, by another view or device: not among what was seen.
    await view.act(() => runtime.run('trashNode', { nodeId: ids.items.brake }));
    const emptied = await view.act((actions) => actions.empty({ nodeIds: shown, thoughtIds: [] }));
    expect(emptied.ok).toBe(true);
    expect(titles(view.data.nodes)).toEqual(['Fix the squeaky brake']);
    await expect(facade.read('getNode', { nodeId: ids.items.seedCatalog })).rejects.toMatchObject({ code: 'not_found' });
    // Emptying cannot be undone, and it came after the trashing: nothing older is offered.
    expect(runtime.undoable.get()).toBeNull();
  });

  it('lists trashed thoughts with when they were trashed, restores one, and empties only those shown', async () => {
    const { ids, runtime, facade } = world;
    const { askMaria, bikeBell, seedsAgain } = ids.thoughts;
    await runtime.run('setThoughtPrivacy', { thoughtId: askMaria, privacy: 'none' });
    for (const thoughtId of [askMaria, bikeBell]) await runtime.run('trashThought', { thoughtId });
    const view = await renderView(runtime, () => useTrashView());
    expect(view.data).toMatchObject({ count: 3, emptyLabel: 'All 3 listed entries' });
    const maria = view.data.thoughts.find((one) => one.id === askMaria);
    expect(maria).toMatchObject({ text: 'ask Maria about the concert folders', private: true, status: 'trashed' });
    expect(maria?.trashedAt.day.date).toBe(TODAY);
    await view.act((actions) => actions.restoreThought(bikeBell));
    expect(view.data.thoughts.map((one) => one.id)).toEqual([askMaria]);
    const shown = view.data.thoughts.map((one) => one.id);
    await view.act(() => runtime.run('trashThought', { thoughtId: seedsAgain }));
    await view.act((actions) => actions.empty({ nodeIds: [], thoughtIds: shown }));
    expect(view.data.thoughts.map((one) => one.id)).toEqual([seedsAgain]);
    await expect(facade.read('getThought', { thoughtId: askMaria })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('restores several as one batch', async () => {
    const { ids, runtime } = world;
    await runtime.run('trashNode', { nodeId: ids.items.brake });
    const view = await renderView(runtime, () => useTrashView());
    const outcome = await view.act((actions) => actions.restoreMany(view.data.nodes.map((row) => row.id)));
    expect(outcome.ok && outcome.refused).toBe(0);
    expect(view.data.count).toBe(0);
  });
});

describe('settings', () => {
  it('shows the settings core reads, and the shorthand', async () => {
    const view = await renderView(world.runtime, () => useSettingsView());
    expect(view.data).toMatchObject({ doNextLimit: 5, timelineOpens: 'today', timeZone: { value: 'UTC', source: 'default' } });
    expect(view.data.today.date).toBe(TODAY);
    expect(view.data.shorthand.map((alias) => [alias.term, alias.expansion])).toEqual([['lbs', 'local bike shop']]);
    expect(view.data.timelineOpensChoices).toEqual(['last', 'today']);
    // The user's devices, from core's `listDevices`: this one, and never a token.
    expect(view.data.devices).toHaveLength(1);
    expect(view.data.devices[0]).toMatchObject({ kind: 'desktop', thisDevice: true, revoked: false, revokedAt: null });
    expect(view.data.devices[0]?.addedAt.day.date).toBe(TODAY);
    expect(JSON.stringify(view.data.devices)).not.toMatch(/atlas_|token/i);
  });

  it('changes a shorthand entry as one change to undo, and leaves it when the change is refused', async () => {
    const { runtime } = world;
    const view = await renderView(runtime, () => useSettingsView());
    const lbs = { term: 'lbs', expansion: 'local bike shop' };
    expect(await view.act((actions) => actions.addShorthand('GC', 'Garden club'))).toEqual({ ok: true, batchId: null });
    const both = [{ term: 'gc', expansion: 'garden club' }, lbs];
    expect(view.data.shorthand).toEqual(both);

    const refusals = [
      ['', 'x', 'Enter the shorthand.'],
      ['x', ' ', 'Enter what the shorthand stands for.'],
      ['two words', 'x', 'Shorthand is one word of letters and digits.'],
      ['x', 'y'.repeat(201), 'What it stands for can be at most 200 characters.'],
      ['Gc', 'garden centre', '“gc” already stands for “garden club”.'],
    ] as const;
    for (const [term, expansion, message] of refusals) {
      expect(await view.act((actions) => actions.changeShorthand(lbs, term, expansion))).toMatchObject({ ok: false, error: { message } });
      expect(await view.act((actions) => actions.addShorthand(term, expansion))).toMatchObject({ ok: false, error: { message } });
    }
    expect(view.data.shorthand).toEqual(both);

    // Both parts at once, then one Undo.
    expect(await view.act((actions) => actions.changeShorthand(lbs, 'bw', 'Bike workshop'))).toMatchObject({ ok: true });
    expect(view.data.shorthand).toEqual([{ term: 'bw', expansion: 'bike workshop' }, both[0]]);
    await view.act(() => runtime.undoLast());
    expect(view.data.shorthand).toEqual(both);
    // Its term kept, only what it stands for changes.
    expect(await view.act((actions) => actions.changeShorthand(lbs, 'lbs', 'local bakery'))).toMatchObject({ ok: true });
    expect(view.data.shorthand).toEqual([both[0], { term: 'lbs', expansion: 'local bakery' }]);
    // One that went meanwhile is not made again.
    expect(await view.act((actions) => actions.changeShorthand(lbs, 'zz', 'zebra'))).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(view.data.shorthand).toHaveLength(2);
  });

  it('leaves the old shorthand entry when core refuses the new one', async () => {
    const { runtime } = world;
    const view = await renderView(runtime, () => useSettingsView());
    const lbs = { term: 'lbs', expansion: 'local bike shop' };
    await view.act((actions) => actions.addShorthand('gc', 'garden club'));
    // The entry came between the check and the change: the check reads the entries as they were.
    vi.spyOn(runtime.reads, 'load').mockResolvedValueOnce([lbs] as never);
    expect(await view.act((actions) => actions.changeShorthand(lbs, 'gc', 'garden club'))).toMatchObject({ ok: false, error: { code: 'duplicate' } });
    expect(view.data.shorthand).toEqual([{ term: 'gc', expansion: 'garden club' }, lbs]);
  });

  it('sets a setting, lets core refuse a bad value, and puts one back to its default', async () => {
    const view = await renderView(world.runtime, () => useSettingsView());
    await view.act((actions) => actions.set('do_next_limit', 7));
    expect(view.data.doNextLimit).toBe(7);
    const refused = await view.act((actions) => actions.set('do_next_limit', 0));
    expect(refused.ok === false && refused.error.code).toBe('invalid_input');
    expect(view.data.doNextLimit).toBe(7);
    await view.act((actions) => actions.set('do_next_limit', null));
    expect(view.data.doNextLimit).toBe(5);
    await view.act((actions) => actions.set('timeline_opens', 'last'));
    expect(view.data.timelineOpens).toBe('last');
  });

  it('formats every date in the time zone that is set', async () => {
    const view = await renderView(world.runtime, () => useSettingsView());
    // 15:00 UTC on the 10th is already the 11th in Kiritimati.
    await view.act((actions) => actions.set('timezone', 'Pacific/Kiritimati'));
    expect(view.data.timeZone).toMatchObject({ value: 'Pacific/Kiritimati', source: 'setting' });
    expect(view.data.today.date).toBe('2027-03-11');
    const refused = await view.act((actions) => actions.set('timezone', 'Nowhere/Nothing'));
    expect(refused.ok).toBe(false);
  });

  it('adds and removes shorthand', async () => {
    const view = await renderView(world.runtime, () => useSettingsView());
    await view.act((actions) => actions.addShorthand('ch', 'choir'));
    expect(view.data.shorthand).toHaveLength(2);
    await view.act((actions) => actions.removeShorthand('ch', 'choir'));
    expect(view.data.shorthand).toHaveLength(1);
  });
});

describe('item detail', () => {
  it('shows everything that hangs off an item', async () => {
    const { ids } = world;
    earlierStep(world, ids.items.raisedBed, 'Cut the boards to length');
    const view = await renderView(world.runtime, () => useDetailView(ids.items.raisedBed));
    const { data } = view;
    expect(data.row).toMatchObject({ title: 'Build the raised bed', itemType: 'task', state: 'scheduled' });
    // The item has a checklist in core, from before; the panel shows none of it and offers nothing for it.
    expect(data).not.toHaveProperty('steps');
    expect(data).not.toHaveProperty('stepOrder');
    for (const gone of ['addStep', 'tickStep', 'editStep', 'removeStep', 'restoreStep', 'dropStep', 'stepStep']) expect(view.actions).not.toHaveProperty(gone);
    expect(data.lists.map((list) => [list.title.length > 0, list.isDoNext, list.to])).toEqual([[true, true, { name: 'next' }]]);
    expect(data.history.length).toBeGreaterThan(0);
    expect(data.history[data.history.length - 1]).toMatchObject({ op: 'node.create', actor: { kind: 'user', label: 'You' } });
    expect(data.history[0]?.at.day.date).toBe(TODAY);
    // Newest first.
    const times = data.history.map((entry) => entry.changes[0]?.seq ?? 0);
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    const thisWeek = data.windowChoices.find((choice) => choice.key === 'week:2027-03-08');
    expect(thisWeek).toMatchObject({ label: 'This week', current: true, window: { kind: 'week', start: '2027-03-08' } });
    // This week, next week, the coming months, the periods, and Someday. A single date and Clear are separate.
    expect(data.windowChoices.map((choice) => choice.label)).toEqual(['This week', 'Next week', 'April 2027', 'May 2027', 'June 2027', 'July 2027', 'Spring 2027', 'Summer 2027', 'Someday']);
    expect(data.scheduling).toMatchObject({ singleDate: null, canClear: true, deadline: null });
    expect(data.scheduling?.choices).toEqual(data.windowChoices);
    expect(data.typeChoices).toContain('routine');
  });

  it('shows the thoughts an item came from, its links, its anchor, and a routine\'s log', async () => {
    const { ids } = world;
    const splitter = await renderView(world.runtime, () => useDetailView(ids.items.hoseSplitter));
    expect(splitter.data.cameBack.times).toBe(4);
    expect(splitter.data.thoughts.map((thought) => thought.text)).toEqual(['hose splitter', 'hose splitter', 'hose splitter', 'hose splitter']);
    expect(splitter.data.row.flags.slipped).toBe(true);
    splitter.rendered.unmount();

    const tire = await renderView(world.runtime, () => useDetailView(ids.items.rearTire));
    expect(tire.data.links.outgoing.map((link) => link.node?.title)).toEqual(['Charity ride']);
    tire.rendered.unmount();

    const maria = await renderView(world.runtime, () => useDetailView(ids.items.maria));
    expect(maria.data.links.outgoing[0]).toMatchObject({ kind: 'url', ref: 'https://example.com/choir-roster', label: 'roster', node: null });
    expect(maria.data.links.outgoing[0]).toMatchObject({ text: 'roster', open: { kind: 'url', href: 'https://example.com/choir-roster' } });
    expect(maria.data.fields).toEqual([{ name: 'knownFrom', label: 'How you know them', input: 'text', value: 'choir', text: 'choir', display: 'choir' }]);
    // Edit details offers every field of the type, set or not.
    expect(maria.data.editable.fields.map((field) => [field.name, field.text])).toEqual([
      ['birthday', ''],
      ['contact', ''],
      ['knownFrom', 'choir'],
    ]);
    // The panel asks "when will you get to it?" of anything that is not finished.
    expect(maria.data.windowChoices.length).toBeGreaterThan(0);
    expect(maria.data.stateLabel).toBe('Kept');
    maria.rendered.unmount();

    const train = await renderView(world.runtime, () => useDetailView(ids.items.trainForRide));
    expect(train.data.anchor?.title).toBe('Charity ride');
    expect(train.data.row.window).toMatchObject({ kind: 'relative', relative: { days: 21, anchorId: ids.items.charityRide } });
    train.rendered.unmount();

    const chain = await renderView(world.runtime, () => useDetailView(ids.items.oilChain));
    expect(chain.data.routineLog.map((entry) => entry.day.date)).toEqual([TODAY]);
    chain.rendered.unmount();

    const topic = await renderView(world.runtime, () => useDetailView(ids.topics.planting));
    expect(titles(topic.data.children)).toContain('Build the raised bed');
    expect(topic.data.row).toMatchObject({ kind: 'topic', isProject: true, doable: true });
  });

  it('changes the item through its actions', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useDetailView(ids.items.brake));
    expect(view.data.row).toMatchObject({ state: 'waiting', waitingOn: 'the shop to call back' });
    await view.act((actions) => actions.rename(ids.items.brake, 'Fix the squealing brake'));
    await view.act((actions) => actions.edit({ nodeId: ids.items.brake, body: 'Front pads, probably.' }));
    expect(view.data).toMatchObject({ body: 'Front pads, probably.', row: { title: 'Fix the squealing brake' } });

    const next = view.data.windowChoices.find((choice) => choice.label === 'Next week');
    if (next === undefined) throw new Error('no choice');
    await view.act((actions) => actions.setWindow(ids.items.brake, next.window));
    expect(view.data.row.window).toMatchObject({ kind: 'week', range: 'Mar 15 – 21' });
    expect(view.data.windowChoices.find((choice) => choice.current)?.label).toBe('Next week');
    await view.act((actions) => actions.setDeadline(ids.items.brake, '2027-03-01'));
    expect(view.data.row.deadline).toMatchObject({ date: '2027-03-01', overdue: true });
    await view.act((actions) => actions.setDeadline(ids.items.brake, null));
    expect(view.data.row.deadline).toBeNull();

    // A single date replaces the window, and Clear removes it.
    await view.act((actions) => actions.setSingleDate(ids.items.brake, '2027-03-20'));
    expect(view.data.scheduling).toMatchObject({ singleDate: '2027-03-20', canClear: true });
    expect(view.data.windowChoices.some((choice) => choice.current)).toBe(false);
    await view.act((actions) => actions.clearWindow(ids.items.brake));
    expect(view.data.scheduling).toMatchObject({ singleDate: null, canClear: false });

    await view.act((actions) => actions.addLink(ids.items.brake, 'url', 'https://example.com/pads'));
    const link = view.data.links.outgoing[0];
    expect(link).toMatchObject({ kind: 'url', ref: 'https://example.com/pads' });
    await view.act((actions) => actions.removeLink(link?.id ?? ''));
    expect(view.data.links.outgoing).toEqual([]);

    await view.act((actions) => actions.changeType(ids.items.brake, 'idea'));
    expect(view.data.row).toMatchObject({ itemType: 'idea', doable: false });
    expect(view.data.history[0]?.label.length).toBeGreaterThan(0);
  });

  it('follows a merged item to the one it became', async () => {
    const { ids, runtime } = world;
    await runtime.run('mergeNodes', { loserId: ids.items.innerTube, survivorId: ids.items.rearTire });
    const view = await renderView(runtime, () => useDetailView(ids.items.innerTube));
    expect(view.data.row.id).toBe(ids.items.rearTire);
    expect(view.data.redirectedFrom).toBe(ids.items.innerTube);
  });

  it('offers the windows that rotate by themselves', () => {
    const format = { today: '2027-12-30', month: (month: string) => ({ label: month }) };
    const context = { format, periods: new Map(), doNext: new Map() } as unknown as Parameters<typeof windowChoices>[3];
    const choices = windowChoices('2027-12-30', [], null, context);
    expect(choices.map((choice) => choice.key)).toEqual(['week:2027-12-27', 'week:2028-01-03', 'month:2028-01', 'month:2028-02', 'month:2028-03', 'month:2028-04', 'someday']);
  });
});

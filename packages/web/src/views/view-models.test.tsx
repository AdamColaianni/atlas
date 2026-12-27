// @vitest-environment jsdom
import { captureThought } from '@atlas/core';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { forgetDevicePreferences, readDevicePreference } from '../data/device.js';
import { useUndo } from '../data/hooks.js';
import { facadeError } from '../facade/client.js';
import { addDays } from '../format/dates.js';
import { providers, renderView } from '../test/render.js';
import { createSyncedWorld, createWorld, made, TODAY, type World } from '../test/world.js';
import { actionResult, ITEMS_MUST_MOVE } from './actions.js';
import { NEW_AREA_FORM, useAreaPage, useAreasView } from './areas.js';
import { useByTypeView } from './by-type.js';
import { useChangesWeek, weekRange } from './changes.js';
import { useDetailView } from './detail.js';
import { useDoNextView } from './do-next.js';
import { areaInitials, connectionOf, useFrame } from './frame.js';
import { useLevelChange } from './levels.js';
import { useListsView } from './lists.js';
import { usePeopleView } from './people.js';
import { periodFormProblem, usePeriodPage, usePeriodsView } from './periods.js';
import { filterPicks, levelDestinations, linkCandidates, listCandidates, mergeCandidates, moveDestinations, moveTargets, useNodePicker } from './pickers.js';
import { refusalText } from './refusals.js';
import { useSearchView } from './search.js';
import { useSettingsView } from './settings.js';
import { maskSecret, useInboxView, usePanelKind, useScrubView, useThoughtView } from './thoughts.js';
import { rangeAround, useTimelineView } from './timeline.js';

/**
 * What the screens ask of the view models, point by point, against a real
 * core database through the in-memory channel: nothing between a
 * hook and the rules is replaced.
 */

/** The device's storage, stood in for: the test runtime offers none of its own. */
const stored = new Map<string, string>();
const storage = {
  getItem: (key: string): string | null => stored.get(key) ?? null,
  setItem: (key: string, value: string): void => void stored.set(key, value),
  removeItem: (key: string): void => void stored.delete(key),
};
const hadStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

let world: World;
beforeEach(() => {
  stored.clear();
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  forgetDevicePreferences();
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
  if (hadStorage !== undefined) Object.defineProperty(globalThis, 'localStorage', hadStorage);
});

const titles = (rows: readonly { readonly title: string }[]): string[] => rows.map((row) => row.title);
const node = async (nodeId: string) => (await world.facade.read('getNode', { nodeId })).node;

// ----------------------------------------------- windows before a date, moves

describe('a window before another thing\'s date', () => {
  const windowOf = async (nodeId: string) => {
    const { windowKind, relativeTo, relativeDays, effectiveStart, effectiveEnd, periodId } = await node(nodeId);
    return { windowKind, relativeTo, relativeDays, effectiveStart, effectiveEnd, periodId };
  };

  it('is the one the operation gives, and the form names what it counts back from', async () => {
    const { ids, runtime } = world;
    // A birthday is no anchor, a yearly date only by the date stored, and what has passed is none.
    made(await runtime.run('editNode', { nodeId: ids.items.maria, fields: { birthday: '1990-04-02' } }));
    const passed = made(await runtime.run('createItem', { topicId: ids.topics.schedule, title: 'Founding day', itemType: 'date', fields: { date: addDays(TODAY, -40), repeats: 'yearly' } }));
    const view = await renderView(runtime, () => useDetailView(ids.items.brake));
    await view.until((data) => data.scheduling?.relative.anchors != null);
    const anchors = view.data.scheduling!.relative.anchors!;
    expect(anchors.map((one) => [one.title, one.kind])).toEqual([['Replace the rear tire', 'deadline'], ['Charity ride', 'date'], ['Spring concert', 'date']]);
    expect(anchors.map((one) => one.id)).not.toContain(passed.id);

    await view.act((actions) => actions.scheduleBefore(ids.items.brake, ids.items.charityRide, 5));
    made(await runtime.run('setWindow', { nodeId: ids.items.mowerBlade, window: { kind: 'relative', nodeId: ids.items.charityRide, days: 5 } }));
    expect(await windowOf(ids.items.brake)).toEqual(await windowOf(ids.items.mowerBlade));
    expect((await windowOf(ids.items.brake)).windowKind).toBe('relative');
    expect(view.data.scheduling).toMatchObject({ canClear: true, relative: { current: { days: 5, anchorId: ids.items.charityRide, label: '5 days before Charity ride', anchor: { title: 'Charity ride', date: { date: addDays(TODAY, 30) } } } } });
    // Any row says the same, whatever screen it is on.
    expect(view.data.row.window).toMatchObject({ label: '5 days before Charity ride', relative: { days: 5, title: 'Charity ride', date: { date: addDays(TODAY, 30) } } });

    await view.act((actions) => actions.clearWindow(ids.items.brake));
    expect(view.data.scheduling).toMatchObject({ canClear: false, relative: { current: null } });
  });
});

describe('moving a topic to another area', () => {
  it('keeps its items, their windows, and its privacy', async () => {
    const { ids, runtime } = world;
    made(await runtime.run('editNode', { nodeId: ids.topics.planting, privacy: 'none' }));
    const kept = async () => {
      const { topics } = await world.facade.read('getAreaTree', { areaId: (await node(ids.topics.planting)).areaId });
      const { topic, items, archivedItems } = topics.find((one) => one.topic.id === ids.topics.planting)!;
      return [topic, ...[...items, ...archivedItems].map((one) => one.node)].map((one) => [one.id, one.status, one.windowKind, one.effectiveStart, one.effectiveEnd, one.inheritedWindow, one.deadline, one.privacy, one.effectivePrivacy, one.archivedAt]);
    };
    const before = await kept();
    expect(before.length).toBeGreaterThan(3);
    const view = await renderView(runtime, () => useDetailView(ids.topics.planting));
    expect(await view.act((actions) => actions.move(ids.topics.planting, ids.areas.choir))).toMatchObject({ ok: true });
    expect((await node(ids.topics.planting)).areaId).toBe(ids.areas.choir);
    expect(await kept()).toEqual(before);
    // A topic is moved into an area and nothing else.
    expect(await view.act((actions) => actions.move(ids.topics.planting, ids.topics.rides))).toMatchObject({ ok: false, error: { code: 'bad_parent' } });
  });
});

describe('a project whose tasks are all done', () => {
  it('is asked about once', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useAreaPage(ids.areas.garden));
    const offer = () => view.data.topics.find((topic) => topic.id === ids.topics.planting)?.finishOffer;
    expect(offer()).toBe(false);
    await view.act((actions) => actions.finish(ids.items.tomatoSeeds));
    await view.act((actions) => actions.finish(ids.items.raisedBed));
    expect(offer()).toBe(true);
    await view.act((actions) => actions.keepProjectOpen(ids.topics.planting));
    expect(offer()).toBe(false);
  });
});

// ------------------------------------------------------------ 1. no steps

describe('changing level without making checklist steps', () => {
  it('does not make a topic that still has items into an item, and does not ask core', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useLevelChange(ids.topics.maintenance));
    expect(view.data.down).toMatchObject({ to: 'item', destination: 'topic', label: 'Make item…', question: 'Make “Maintenance” an item?' });
    expect(view.data.down?.blocked).toMatchObject({ message: '“Replace the rear tire” needs a topic. Move it out first.', item: { id: ids.items.rearTire } });
    const fetched = (await world.facade.read('listVisibleEvents', { limit: 5000 })).length;
    const outcome = await view.act((actions) => actions.demote(ids.topics.rides));
    expect(outcome).toMatchObject({ ok: false, uncertain: false, error: { code: ITEMS_MUST_MOVE } });
    // Nothing was written, and nothing became a step.
    expect((await world.facade.read('listVisibleEvents', { limit: 5000 })).length).toBe(fetched);
    expect((await node(ids.topics.maintenance)).kind).toBe('topic');
  });

  it('counts an item in the trash as still held by its topic', async () => {
    const { ids, runtime } = world;
    const topic = made(await runtime.run('createTopic', { areaId: ids.areas.bike, title: 'Spares' }));
    const item = made(await runtime.run('createItem', { topicId: topic.id, title: 'Old tube' }));
    await runtime.run('trashNode', { nodeId: item.id });
    const view = await renderView(runtime, () => useLevelChange(topic.id));
    expect(view.data.down?.blocked?.item.id).toBe(item.id);
    expect(await view.act((actions) => actions.demote(ids.topics.rides))).toMatchObject({ ok: false, error: { code: ITEMS_MUST_MOVE } });
  });

  it('makes an empty topic an item of the topic chosen, and describes each way up', async () => {
    const { ids, runtime } = world;
    const empty = made(await runtime.run('createTopic', { areaId: ids.areas.bike, title: 'Upgrades' }));
    const view = await renderView(runtime, () => useLevelChange(empty.id));
    expect(view.data.down?.blocked).toBeNull();
    expect(view.data.up).toMatchObject({ to: 'area', description: 'The new area starts with no topics.', submit: 'Make area', note: 'History, links and list entries follow it.' });
    const outcome = await view.act((actions) => actions.demote(ids.topics.rides));
    expect(outcome?.ok).toBe(true);
    expect(await node(empty.id)).toMatchObject({ kind: 'item', parentId: ids.topics.rides });

    const full = await renderView(runtime, () => useLevelChange(ids.topics.maintenance));
    expect(full.data.up?.description).toBe('All 5 items move unchanged into one topic called General.');
    full.rendered.unmount();
    const item = await renderView(runtime, () => useLevelChange(ids.items.rearTire));
    expect(item.data).toMatchObject({ down: null, up: { to: 'topic', label: 'Make this a topic', description: 'It stays in Bike. Its window follows it.' } });
    item.rendered.unmount();
    const routine = await renderView(runtime, () => useLevelChange(ids.items.oilChain));
    expect(routine.data).toMatchObject({ up: null, upUnavailable: 'A routine cannot become a topic. Change its type first.' });
  });

  it('folds an area with one topic into a topic, and holds back one whose topics hold items', async () => {
    const { ids, runtime } = world;
    const blocked = await renderView(runtime, () => useLevelChange(ids.areas.bike));
    expect(blocked.data.down).toMatchObject({ to: 'topic', destination: 'area', description: 'Each topic becomes an item. Choose the destination area.' });
    expect(blocked.data.down?.blocked?.message).toBe('“Replace the rear tire” needs a topic. Move it out first.');
    expect(await blocked.act((actions) => actions.demote(ids.areas.garden))).toMatchObject({ ok: false, error: { code: ITEMS_MUST_MOVE } });
    expect((await node(ids.areas.bike)).kind).toBe('area');
    blocked.rendered.unmount();

    // Recipes has one topic, Bread: it folds, and its items stay items.
    const single = await renderView(runtime, () => useLevelChange(ids.areas.recipes));
    expect(single.data.down?.blocked).toBeNull();
    expect(single.data.down?.description).toBe('“Bread” folds into the new topic. Its items stay intact and the old topic name goes away. Choose the destination area.');
    const outcome = await single.act((actions) => actions.demote(ids.areas.garden));
    expect(outcome?.ok).toBe(true);
    expect(await node(ids.areas.recipes)).toMatchObject({ kind: 'topic', parentId: ids.areas.garden });
    expect(await node(ids.items.loaf)).toMatchObject({ kind: 'item', parentId: ids.areas.recipes });
  });
});

// -------------------------------------------------------------- 2. periods

describe('periods', () => {
  it('lists the user\'s periods by where they stand, with their dates and counts', async () => {
    const { ids, runtime } = world;
    const fall = made(await runtime.run('createPeriod', { title: 'Fall 2026', startDate: '2026-09-01', endDate: '2026-12-12' }));
    const old = made(await runtime.run('createPeriod', { title: 'Summer 2026', startDate: '2026-06-01', endDate: '2026-08-31' }));
    await runtime.run('archivePeriod', { periodId: old.id });
    const view = await renderView(runtime, () => usePeriodsView());
    expect(titles(view.data.current)).toEqual(['Spring 2027']);
    expect(titles(view.data.upcoming)).toEqual(['Summer 2027']);
    expect(titles(view.data.past)).toEqual(['Fall 2026']);
    expect(titles(view.data.archived)).toEqual(['Summer 2026']);
    expect(view.data.order).toEqual([ids.periods.spring, ids.periods.summer, fall.id, old.id]);
    // The project topic and its three items: four scheduled, the open ones left.
    const spring = view.data.current[0];
    const list = await world.facade.read('getList', { listId: spring?.listId ?? '' });
    const counted = list.entries.filter((entry) => entry.bucket !== 'archived');
    expect(spring).toMatchObject({ status: 'current', statusLabel: 'Current', range: 'Feb 18 – May 9', scheduled: counted.length, to: { name: 'periods', periodId: ids.periods.spring } });
    expect(spring?.left).toBe(counted.filter((entry) => entry.bucket === 'left' && entry.node.status !== null).length);
    expect(spring?.scheduled).toBeGreaterThan(spring?.left ?? 0);
    expect(spring?.countsLabel).toBe(`${spring?.scheduled} scheduled · ${spring?.left} left`);
    expect(spring?.moveNote).toBe(`Changing the dates moves ${spring?.scheduled} scheduled entries.`);
    expect(view.data.upcoming[0]).toMatchObject({ scheduled: 0, countsLabel: '0 scheduled', moveNote: 'Nothing is scheduled for this period.' });
    // Only what the user made: no week or month is a period.
    expect([...view.data.current, ...view.data.upcoming, ...view.data.past, ...view.data.archived]).toHaveLength((await world.facade.read('listPeriods', { includeArchived: true })).length);
  });

  it('creates, edits, and archives a period', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => usePeriodsView());
    const created = await view.act((actions) => actions.create({ title: 'Autumn 2027', startDate: '2027-09-01', endDate: '2027-11-30' }));
    expect(created.ok).toBe(true);
    await view.until((data) => data.upcoming.length === 2);
    expect(titles(view.data.upcoming)).toEqual(['Summer 2027', 'Autumn 2027']);

    // Moving the dates moves what is scheduled to it: the project topic follows.
    const edited = await view.act((actions) => actions.edit(ids.periods.spring, { title: 'Spring term', endDate: '2027-06-30' }));
    expect(edited.ok).toBe(true);
    await view.until((data) => data.current[0]?.title === 'Spring term');
    expect(view.data.current[0]?.end.date).toBe('2027-06-30');
    expect((await node(ids.topics.planting)).effectiveEnd).toBe('2027-06-30');
    const backwards = await view.act((actions) => actions.edit(ids.periods.spring, { endDate: '2020-01-01' }));
    expect(backwards).toMatchObject({ ok: false, error: { code: 'invalid_input' } });

    await view.act((actions) => actions.archive(ids.periods.summer));
    await view.until((data) => data.archived.length === 1);
    expect(view.data.archived[0]).toMatchObject({ title: 'Summer 2027', archived: true, status: 'archived' });
    // An archived period is no longer a window choice.
    const detail = await renderView(world.runtime, () => useDetailView(ids.items.brake));
    expect(detail.data.windowChoices.map((choice) => choice.label)).not.toContain('Summer 2027');
  });

  it('"create and select" makes the period and schedules to it in one step, undone as one', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => usePeriodsView());
    const outcome = await view.act((actions) => actions.createAndSelect(ids.items.brake, { title: 'Brake week', startDate: '2027-03-15', endDate: '2027-03-21' }));
    expect(outcome).toMatchObject({ ok: true });
    await view.until((data) => data.upcoming.some((card) => card.title === 'Brake week'));
    const brakeWeek = view.data.upcoming.find((card) => card.title === 'Brake week');
    expect(await node(ids.items.brake)).toMatchObject({ windowKind: 'period', periodId: brakeWeek?.id });
    expect(brakeWeek).toMatchObject({ scheduled: 1 });
    // One undo takes back the scheduling and the period.
    expect(runtime.undoable.get()).toMatchObject({ kind: 'batch', summary: 'Make a period and schedule to it' });
    await act(async () => {
      await runtime.undoLast();
    });
    await view.until((data) => !data.upcoming.some((card) => card.title === 'Brake week'));
    expect((await node(ids.items.brake)).windowKind).toBeNull();
  });

  it('checks the form before it is sent, in words for the field', () => {
    const form = { title: 'Winter', startDate: '2027-12-01', endDate: '2028-02-28' };
    expect(periodFormProblem(form, TODAY)).toBeNull();
    expect(periodFormProblem({ ...form, title: '  ' }, TODAY)).toMatchObject({ field: 'title' });
    expect(periodFormProblem({ ...form, startDate: '' }, TODAY)).toMatchObject({ field: 'startDate' });
    expect(periodFormProblem({ ...form, endDate: '2027-11-30' }, TODAY)).toEqual({ field: 'endDate', message: 'End date must be on or after the start date.' });
    const ended = { title: 'Past', startDate: '2026-01-01', endDate: '2026-02-01' };
    expect(periodFormProblem(ended, TODAY)).toBeNull();
    expect(periodFormProblem(ended, TODAY, true)).toEqual({ field: 'endDate', message: 'Choose a period that ends today or later.' });
  });

  it('shows one period as what is left to do and what is finished', async () => {
    const { ids, runtime } = world;
    await runtime.run('setWindow', { nodeId: ids.items.shears, window: { kind: 'period', periodId: ids.periods.spring } });
    const view = await renderView(runtime, () => usePeriodPage(ids.periods.spring));
    expect(view.data.period).toMatchObject({ title: 'Spring 2027', status: 'current' });
    // The project, and the item that takes the period from it. The raised bed has a week of its own, so it is not in this period.
    expect(titles(view.data.left)).toEqual(['Spring planting', 'Start tomato seeds indoors']);
    expect(titles(view.data.finished)).toEqual(['Order compost']);
    // A fact scheduled to the period is kept, not left to do.
    expect(titles(view.data.kept)).toEqual(['Pruning shears are in the shed drawer']);
    expect(view.data.left.every((row) => row.doable && !row.done)).toBe(true);
    await view.act((actions) => actions.finish(ids.items.tomatoSeeds));
    await view.until((data) => data.finished.length === 2);
    expect(titles(view.data.left)).not.toContain('Start tomato seeds indoors');
    // The period's own actions are there too.
    await view.act((actions) => actions.period.edit(ids.periods.spring, { title: 'Spring' }));
    await view.until((data) => data.period.title === 'Spring');

    const missing = renderHook(() => usePeriodPage(ids.items.brake), { wrapper: providers(runtime) });
    await waitFor(() => expect(missing.result.current.status).toBe('error'));
    expect(missing.result.current.error?.code).toBe('not_found');
  });
});

// ------------------------------------------------------------ 3. carry all

describe('carry all', () => {
  async function slippedFall(): Promise<{ fall: string; three: string[] }> {
    const { ids, runtime } = world;
    const fall = made(await runtime.run('createPeriod', { title: 'Fall 2026', startDate: '2026-09-01', endDate: '2026-12-12' })).id;
    const three = [ids.items.frontWheel, ids.items.trainForRide, ids.items.mowerBlade];
    for (const nodeId of three) await runtime.run('setWindow', { nodeId, window: { kind: 'period', periodId: fall } });
    return { fall, three };
  }

  it('offers one group for two or more slipped things of the same ended period', async () => {
    const { ids } = world;
    const before = await renderView(world.runtime, () => useDoNextView());
    // One slipped thing with a date of its own: nothing to carry together.
    expect(titles(before.data.candidates.slipped)).toEqual(['Buy a hose splitter']);
    expect(before.data.carry).toEqual([]);
    before.rendered.unmount();

    const { fall, three } = await slippedFall();
    const view = await renderView(world.runtime, () => useDoNextView());
    expect(view.data.carry).toHaveLength(1);
    const group = view.data.carry[0];
    expect(group).toMatchObject({ period: { id: fall, title: 'Fall 2026', range: 'Sep 1 – Dec 12, 2026' }, count: 3, label: 'Carry 3 from Fall 2026 to…' });
    expect(group?.rows.map((row) => row.id).sort()).toEqual([...three].sort());
    // The separately dated thing stays in Slipped and is in no group.
    expect(view.data.candidates.slipped).toHaveLength(4);
    expect(group?.rows.map((row) => row.id)).not.toContain(ids.items.hoseSplitter);
    // The choices are the window choices, without the period they come from.
    expect(group?.choices.map((choice) => choice.label)).toEqual(['This week', 'Next week', 'April 2027', 'May 2027', 'June 2027', 'July 2027', 'Spring 2027', 'Summer 2027', 'Someday']);
  });

  it('carries the group to another period with core\'s own operation, undone as one', async () => {
    const { ids, runtime } = world;
    const { fall, three } = await slippedFall();
    const view = await renderView(runtime, () => useDoNextView());
    const outcome = await view.act((actions) => actions.carryAll(fall, { kind: 'period', periodId: ids.periods.summer }));
    expect(outcome).toEqual({ ok: true, batchId: null });
    for (const id of three) expect(await node(id)).toMatchObject({ periodId: ids.periods.summer, slipped: false, slipCount: 1 });
    await view.until((data) => data.carry.length === 0);
    expect(titles(view.data.candidates.slipped)).toEqual(['Buy a hose splitter']);
    // One operation: one undo puts all three back.
    expect(runtime.undoable.get()).toMatchObject({ kind: 'operation', name: 'carryPeriod' });
    await act(async () => {
      await runtime.undoLast();
    });
    for (const id of three) expect(await node(id)).toMatchObject({ periodId: fall, slipCount: 0 });
  });

  it('carries the group to a week as one batch, undone as one', async () => {
    const { runtime } = world;
    const { fall, three } = await slippedFall();
    const view = await renderView(runtime, () => useDoNextView());
    const next = view.data.carry[0]?.choices.find((choice) => choice.label === 'Next week');
    if (next === undefined) throw new Error('no choice');
    const outcome = await view.act((actions) => actions.carryAll(fall, next.window));
    expect(outcome.ok).toBe(true);
    for (const id of three) expect(await node(id)).toMatchObject({ windowKind: 'week', windowStart: '2027-03-15', slipCount: 1 });
    expect(runtime.undoable.get()).toMatchObject({ kind: 'batch', summary: 'Carry 3 from Fall 2026' });
    await act(async () => {
      await runtime.undoLast();
    });
    for (const id of three) expect(await node(id)).toMatchObject({ windowKind: 'period', periodId: fall, slipCount: 0 });
    await view.until((data) => data.carry.length === 1);

    // Someday is a slip decision too; a period that is not among the groups carries nothing.
    expect((await view.act((actions) => actions.carryAll(fall, { kind: 'someday' }))).ok).toBe(true);
    for (const id of three) expect((await node(id)).windowKind).toBe('someday');
    expect(await view.act((actions) => actions.carryAll(fall, { kind: 'someday' }))).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });
});

// -------------------------------------------------------- 4. item settings

describe('item settings', () => {
  it('edits the name, the notes, and the type\'s fields together, as one undoable change', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useDetailView(ids.items.maria));
    expect(view.data.editable).toMatchObject({ title: 'Maria (alto section lead)', notes: '' });
    const outcome = await view.act((actions) => actions.editDetails({ nodeId: ids.items.maria, title: 'Maria Alvarez', notes: 'Brings the folders.', fields: { birthday: '1990-04-02', knownFrom: null } }));
    expect(outcome).toMatchObject({ ok: true });
    await view.until((data) => data.row.title === 'Maria Alvarez');
    expect(view.data.body).toBe('Brings the folders.');
    expect(view.data.fields).toEqual([{ name: 'birthday', label: 'Birthday', input: 'date', value: '1990-04-02', text: '1990-04-02', display: 'Mon, Apr 2, 1990' }]);
    expect(runtime.undoable.get()).toMatchObject({ kind: 'batch', summary: 'Edit details' });
    await act(async () => {
      await runtime.undoLast();
    });
    await view.until((data) => data.row.title === 'Maria (alto section lead)');
    expect(view.data.body).toBeNull();
    // Notes alone are one operation, not a batch.
    expect(await view.act((actions) => actions.editDetails({ nodeId: ids.items.maria, notes: 'Alto.' }))).toEqual({ ok: true, batchId: null });
    expect(runtime.undoable.get()).toMatchObject({ kind: 'operation', name: 'editNode' });
    // A refusal comes back as one.
    expect(await view.act((actions) => actions.editDetails({ nodeId: ids.items.maria, title: '   ' }))).toMatchObject({ ok: false, uncertain: false });
  });

  it('offers a topic\'s and an area\'s kept fields for editing, and saves and clears them', async () => {
    const { ids, runtime } = world;
    const link = made(await runtime.run('createItem', { topicId: ids.topics.planting, title: 'Seed catalog', itemType: 'link', fields: { url: 'https://example.com/seeds', purpose: 'ordering' } }));
    made(await runtime.run('promoteItem', { itemId: link.id }));
    const view = await renderView(runtime, () => useDetailView(link.id));
    const url = { name: 'url', label: 'URL', input: 'url', text: 'https://example.com/seeds' };
    expect(view.data.row.kind).toBe('topic');
    expect(view.data.editable.fields).toMatchObject([url, { name: 'purpose', label: 'What it’s for', input: 'text', text: 'ordering' }]);

    expect(await view.act((actions) => actions.editDetails({ nodeId: link.id, fields: { url: 'https://example.com/new', purpose: null } }))).toMatchObject({ ok: true });
    expect(view.data.editable.fields).toMatchObject([{ ...url, text: 'https://example.com/new' }]);
    expect(view.data.fields).toEqual(view.data.editable.fields);

    made(await runtime.run('promoteTopic', { topicId: link.id }));
    await view.until((data) => data.row.kind === 'area');
    expect(view.data.editable.fields).toMatchObject([{ ...url, text: 'https://example.com/new' }]);
    // The last one cleared: nothing is left to edit, and the rest of the page stands.
    expect(await view.act((actions) => actions.editDetails({ nodeId: link.id, fields: { url: null } }))).toMatchObject({ ok: true });
    expect(view.data).toMatchObject({ fields: [], editable: { title: 'Seed catalog', fields: [] } });
    // What core keeps to put it back where it was is untouched.
    expect(view.data.row.node.fields).toMatchObject({ promotedFromType: 'link' });
  });

  it('marks waiting with whom or what, offers the people by name, and clears it', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useDetailView(ids.items.rearTire));
    expect(view.data.waiting).toMatchObject({ isWaiting: false, on: null, canMark: true, suggestions: ['Maria (alto section lead)'] });
    await view.act((actions) => actions.setWaiting(ids.items.rearTire, 'the bike shop'));
    expect(view.data.waiting).toMatchObject({ isWaiting: true, on: 'the bike shop', canMark: false });
    expect(view.data.stateLabel).toBe('Waiting · the bike shop');
    expect(view.data.canDoNext).toBe(false);
    await view.act((actions) => actions.clearWaiting(ids.items.rearTire));
    expect(view.data.waiting).toMatchObject({ isWaiting: false, on: null, canMark: true });
    expect(view.data.stateLabel).toBe('Scheduled');
    expect(view.data.canDoNext).toBe(true);
  });

  it('has one agent-read switch, held off and named when a parent is private', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useDetailView(ids.items.rearTire));
    expect(view.data.privacy).toEqual({ agentsCanRead: true, ownPrivate: false, through: null, canChange: true, label: 'Visible to agents.' });
    await view.act((actions) => actions.setPrivate(ids.items.rearTire, true));
    expect(view.data.privacy).toMatchObject({ agentsCanRead: false, ownPrivate: true, through: null, canChange: true, label: 'Private · only you' });
    expect(view.data.row.flags.private).toBe(true);
    // The area goes private: the switch is held off and the area is named. The item's own setting is kept.
    await view.act((actions) => actions.setPrivate(ids.areas.bike, true));
    await view.until((data) => data.privacy.through !== null);
    expect(view.data.privacy).toMatchObject({ agentsCanRead: false, ownPrivate: true, canChange: false, through: { id: ids.areas.bike, kind: 'area', title: 'Bike' }, label: 'Private through Bike' });
    await view.act((actions) => actions.setPrivate(ids.areas.bike, false));
    await view.until((data) => data.privacy.through === null);
    expect(view.data.privacy).toMatchObject({ ownPrivate: true, canChange: true });
    await view.act((actions) => actions.setPrivate(ids.items.rearTire, false));
    expect(view.data.privacy.agentsCanRead).toBe(true);
  });

  it('adds a folder, a URL, and a related item, and removes a related link both ways', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useDetailView(ids.items.brake));
    await view.act((actions) => actions.addUrl(ids.items.brake, 'https://example.com/pads', 'pads'));
    await view.act((actions) => actions.addFolder(ids.items.brake, '/srv/someone/bike/manuals'));
    await view.act((actions) => actions.addLink(ids.items.brake, 'url', 'javascript:alert(1)'));
    await view.act((actions) => actions.linkRelated(ids.items.brake, ids.items.frontWheel));
    expect(view.data.links.outgoing.map((link) => [link.kind, link.text, link.open])).toEqual([
      ['url', 'pads', { kind: 'url', href: 'https://example.com/pads' }],
      ['folder', '/srv/someone/bike/manuals', { kind: 'folder', path: '/srv/someone/bike/manuals' }],
      // Shown, never made a link.
      ['url', 'javascript:alert(1)', { kind: 'url', href: null }],
      ['node', 'True the front wheel', { kind: 'node', to: { route: { name: 'area', areaId: ids.areas.bike }, selected: ids.items.frontWheel } }],
    ]);
    expect(view.data.links.incoming.map((link) => link.node?.id)).toEqual([ids.items.frontWheel]);

    const related = view.data.links.outgoing[3];
    const removed = await view.act((actions) => actions.unlink(related?.id ?? ''));
    expect(removed.ok).toBe(true);
    expect(view.data.links.incoming).toEqual([]);
    expect((await world.facade.read('getNode', { nodeId: ids.items.frontWheel })).links.outgoing).toEqual([]);
    // Both directions went as one batch.
    expect(runtime.undoable.get()).toMatchObject({ kind: 'batch', summary: 'Remove a link' });
    const url = view.data.links.outgoing[0];
    expect(await view.act((actions) => actions.unlink(url?.id ?? ''))).toEqual({ ok: true, batchId: null });
    expect(view.data.links.outgoing).toHaveLength(2);
  });

  it('rewords an original thought, and offers the originals to choose among when erasing', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useDetailView(ids.items.hoseSplitter));
    expect(view.data.thoughts).toHaveLength(4);
    // Several originals: the confirm step lists them, and none is chosen.
    expect(view.data.erase).toMatchObject({ available: true, only: null });
    expect(view.data.erase.choices.map((choice) => [choice.number, choice.thought.text])).toEqual([
      [1, 'hose splitter'],
      [2, 'hose splitter'],
      [3, 'hose splitter'],
      [4, 'hose splitter'],
    ]);
    const second = view.data.thoughts[1];
    if (second === undefined) throw new Error('no thought');
    await view.act((actions) => actions.thought.edit(second.id, 'hose splitter, brass'));
    expect(view.data.thoughts[1]?.text).toBe('hose splitter, brass');
    // The earlier wording stays in history.
    const events = await world.facade.read('listVisibleEvents', { entity: 'thoughts', entityId: second.id });
    expect(events.at(-1)).toMatchObject({ op: 'thought.edit', before: { text: 'hose splitter' }, after: { text: 'hose splitter, brass' } });

    await view.act((actions) => actions.thought.scrub(second.id));
    expect(view.data.thoughts[1]).toMatchObject({ scrubbed: true });
    expect(view.data.erase.choices.map((choice) => choice.number)).toEqual([1, 3, 4]);

    // One original: the confirm step goes straight to it.
    await runtime.run('resolveAsSame', { thoughtId: ids.thoughts.bikeBell, nodeId: ids.items.brake });
    const one = await renderView(runtime, () => useDetailView(ids.items.brake));
    expect(one.data.erase).toMatchObject({ available: true, only: ids.thoughts.bikeBell });
    await one.act((actions) => actions.thought.scrub(ids.thoughts.bikeBell));
    expect(one.data.erase).toEqual({ available: false, choices: [], only: null });
  });

  it('moves, makes a topic, merges, archives, restores, and deletes from the panel', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useDetailView(ids.items.frontWheel));
    await view.act((actions) => actions.move(ids.items.frontWheel, ids.topics.rides));
    expect(view.data.row.homeLabel).toBe('Bike › Rides');
    await view.act((actions) => actions.archive(ids.items.frontWheel));
    expect(view.data.row.flags).toMatchObject({ archived: true, archivedItself: true });
    expect(view.data.archivedThrough).toBeNull();
    await view.act((actions) => actions.restore(ids.items.frontWheel));
    expect(view.data.row.flags.archived).toBe(false);
    // Merge: the one chosen as survivor keeps its name and place, and the other's id leads to it.
    await view.act((actions) => actions.merge(ids.items.frontWheel, ids.items.rearTire));
    await view.until((data) => data.redirectedFrom === ids.items.frontWheel);
    expect(view.data.row).toMatchObject({ id: ids.items.rearTire, title: 'Replace the rear tire' });
    view.rendered.unmount();

    const idea = await renderView(runtime, () => useDetailView(ids.items.riverLoop));
    const promoted = await idea.act((actions) => actions.promote(idea.data.row));
    expect(promoted?.ok).toBe(true);
    expect(idea.data.row).toMatchObject({ kind: 'topic', homeLabel: 'Bike' });
    await idea.act((actions) => actions.trash(ids.items.riverLoop));
    expect((await world.facade.read('listTrash')).map((one) => one.id)).toContain(ids.items.riverLoop);

    // Archived through its topic, not by itself.
    await runtime.run('archiveNode', { nodeId: ids.topics.tools });
    const through = await renderView(runtime, () => useDetailView(ids.items.shears));
    expect(through.data.row.flags).toMatchObject({ archived: true, archivedItself: false });
    expect(through.data.archivedThrough).toEqual({ id: ids.topics.tools, title: 'Tools' });
  });
});

// ----------------------------------------------------- 5. areas and topics

describe('areas and topics', () => {
  it('creates an area with a name, a state, and a kind, and previews the kind\'s topics', async () => {
    const view = await renderView(world.runtime, () => useAreasView());
    expect(view.data.newArea).toBe(NEW_AREA_FORM);
    expect(view.data.newArea.states).toEqual(['current', 'reference']);
    expect(view.data.newArea.kinds.find((kind) => kind.kind === 'role')).toEqual({
      kind: 'role',
      starters: ['People', 'Schedule', 'Admin links', 'Money', 'Ideas', 'To-dos'],
      preview: 'Starts with People, Schedule, Admin links, Money, Ideas, To-dos.',
    });
    const created = await view.act((actions) => actions.newArea({ title: 'Book club', state: 'reference', kind: 'role' }));
    const area = made(created);
    await view.until((data) => data.reference.some((card) => card.id === area.id));
    expect(view.data.reference.find((card) => card.id === area.id)).toMatchObject({ title: 'Book club', kind: 'role', state: 'reference' });
    const tree = await world.facade.read('getAreaTree', { areaId: area.id });
    expect(tree.topics.map((topic) => topic.topic.title)).toEqual(['People', 'Schedule', 'Admin links', 'Money', 'Ideas', 'To-dos']);
    await view.act((actions) => actions.setAreaKind(area.id, 'area'));
    await view.until((data) => data.reference.find((card) => card.id === area.id)?.kind === 'area');
  });

  it('gives each topic its switches, and a project its window choices and deadline', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useAreaPage(ids.areas.garden));
    const [planting, tools] = view.data.topics;
    expect(planting).toMatchObject({ isProject: true, privacy: { agentsCanRead: true, canChange: true }, waiting: { isWaiting: false, canMark: true } });
    expect(planting?.scheduling?.choices.find((choice) => choice.current)?.label).toBe('Spring 2027');
    expect(planting?.scheduling).toMatchObject({ singleDate: null, canClear: true, deadline: null });
    expect(tools).toMatchObject({ isProject: false, scheduling: null, waiting: null });

    await view.act((actions) => actions.setDeadline(ids.topics.planting, '2027-05-01'));
    expect(view.data.topics[0]?.scheduling?.deadline).toMatchObject({ date: '2027-05-01', overdue: false });
    // Switching Project off keeps its dates, and switching it on shows them again.
    await view.act((actions) => actions.setProject(ids.topics.planting, false));
    expect(view.data.topics[0]).toMatchObject({ isProject: false, scheduling: null });
    await view.act((actions) => actions.setProject(ids.topics.planting, true));
    expect(view.data.topics[0]?.scheduling).toMatchObject({ canClear: true, deadline: { date: '2027-05-01' } });
    await view.act((actions) => actions.setSingleDate(ids.topics.tools, '2027-04-01'));
    expect(view.data.topics[1]?.row.window).toMatchObject({ kind: 'day' });

    // A private area holds every topic's switch off, and is named.
    await view.act((actions) => actions.setPrivate(ids.areas.garden, true));
    expect(view.data.area.privacy).toMatchObject({ agentsCanRead: false, ownPrivate: true, canChange: true });
    expect(view.data.topics[0]?.privacy).toMatchObject({ agentsCanRead: false, ownPrivate: false, canChange: false, label: 'Private through Garden' });
    await view.act((actions) => actions.setAreaState(ids.areas.garden, 'reference'));
    expect(view.data.area.state).toBe('reference');
  });

  it('keeps archived rows folded in place, restores them, and gathers routines and pinned lists', async () => {
    const { ids, runtime } = world;
    await runtime.run('createList', { title: 'Tune-up', areaId: ids.areas.bike, nodeIds: [ids.items.brake] });
    const view = await renderView(runtime, () => useAreaPage(ids.areas.bike));
    expect(view.data.pinnedLists.map((list) => [list.title, list.to.name])).toEqual([['Tune-up', 'lists']]);
    // The routine is in the area's Routines section, and not in its topic's listed rows.
    await view.until((data) => data.routines[0]?.routine !== null);
    expect(view.data.routines.map((item) => [item.title, item.rhythm?.label, item.routine?.doneToday, item.routine?.lastDone?.day.date])).toEqual([['Oil the chain', 'No rhythm set', true, TODAY]]);
    const maintenance = view.data.topics[0];
    expect(titles(maintenance?.items ?? [])).toContain('Oil the chain');
    expect(titles(maintenance?.listed ?? [])).not.toContain('Oil the chain');

    await view.act((actions) => actions.archive(ids.items.brake));
    expect(titles(view.data.topics[0]?.archivedItems ?? [])).toEqual(['Fix the squeaky brake']);
    await view.act((actions) => actions.archive(ids.topics.rides));
    expect(titles(view.data.archivedTopics)).toEqual(['Rides']);
    expect(view.data.topicOrder).toEqual([ids.topics.maintenance]);
    await view.act((actions) => actions.restore(ids.topics.rides));
    await view.act((actions) => actions.restore(ids.items.brake));
    expect(view.data.archivedTopics).toEqual([]);
    expect(titles(view.data.topics)).toEqual(['Maintenance', 'Rides']);
  });

  it('reorders topics and items by drag and by the keyboard, and a drop in place runs nothing', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useAreaPage(ids.areas.garden));
    const topic = (id: string) => ({ id, kind: 'topic' as const, parentId: ids.areas.garden });
    const item = (id: string, parentId: string) => ({ id, kind: 'item' as const, parentId });
    expect(view.data.topicOrder).toEqual([ids.topics.planting, ids.topics.tools, ids.topics.toBuy]);

    await view.act((actions) => actions.step(topic(ids.topics.toBuy), 'up'));
    expect(view.data.topicOrder).toEqual([ids.topics.planting, ids.topics.toBuy, ids.topics.tools]);
    await view.act((actions) => actions.drop([topic(ids.topics.tools)], { at: 'before', node: topic(ids.topics.planting) }));
    expect(view.data.topicOrder).toEqual([ids.topics.tools, ids.topics.planting, ids.topics.toBuy]);
    expect(await view.act((actions) => actions.step(topic(ids.topics.tools), 'up'))).toMatchObject({ status: 'not_offered', reason: 'same_place' });

    const planting = (): string[] => (view.data.topics.find((one) => one.id === ids.topics.planting)?.items ?? []).map((row) => row.id);
    expect(planting()).toEqual([ids.items.tomatoSeeds, ids.items.raisedBed, ids.items.compost]);
    await view.act((actions) => actions.step(item(ids.items.compost, ids.topics.planting), 'first'));
    expect(planting()).toEqual([ids.items.compost, ids.items.tomatoSeeds, ids.items.raisedBed]);
    await view.act((actions) => actions.drop([item(ids.items.compost, ids.topics.planting)], { at: 'after', node: item(ids.items.raisedBed, ids.topics.planting) }));
    expect(planting()).toEqual([ids.items.tomatoSeeds, ids.items.raisedBed, ids.items.compost]);
    const before = (await world.facade.read('listVisibleEvents', { limit: 5000 })).length;
    expect(await view.act((actions) => actions.drop([item(ids.items.compost, ids.topics.planting)], { at: 'after', node: item(ids.items.raisedBed, ids.topics.planting) }))).toMatchObject({ status: 'not_offered' });
    expect((await world.facade.read('listVisibleEvents', { limit: 5000 })).length).toBe(before);
    // Dragged onto another topic of the area, it moves there.
    await view.act((actions) => actions.drop([item(ids.items.compost, ids.topics.planting)], { at: 'inside', node: topic(ids.topics.toBuy) }));
    expect((await node(ids.items.compost)).parentId).toBe(ids.topics.toBuy);
  });
});

// ------------------------------------------------- 6. selection, 4. pickers

describe('acting on a selection', () => {
  it('schedules, moves, archives, and deletes several at once, each undone with one action', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useAreaPage(ids.areas.bike));
    const two = [ids.items.brake, ids.items.frontWheel];
    const undo = async (): Promise<void> => {
      await act(async () => {
        await runtime.undoLast();
      });
    };

    await view.act((actions) => actions.scheduleMany(two, { kind: 'week', start: '2027-03-15' }));
    for (const id of two) expect((await node(id)).windowStart).toBe('2027-03-15');
    expect(runtime.undoable.get()).toMatchObject({ kind: 'batch' });
    await undo();
    expect((await node(ids.items.brake)).windowKind).toBeNull();
    expect((await node(ids.items.frontWheel)).windowKind).toBe('someday');

    await view.act((actions) => actions.moveMany(two, ids.topics.rides));
    for (const id of two) expect((await node(id)).parentId).toBe(ids.topics.rides);
    await undo();
    for (const id of two) expect((await node(id)).parentId).toBe(ids.topics.maintenance);

    await view.act((actions) => actions.archiveMany(two));
    for (const id of two) expect((await node(id)).archivedAt).not.toBeNull();
    await undo();
    await view.act((actions) => actions.trashMany(two));
    for (const id of two) expect((await node(id)).isTrashed).toBe(true);
    await undo();
    for (const id of two) expect(await node(id)).toMatchObject({ isTrashed: false, archivedAt: null });

    // "Make list" is one operation, pinned to the area when asked.
    const list = made(await view.act((actions) => actions.makeList('Brakes and wheels', two, ids.areas.bike)));
    expect(list).toMatchObject({ title: 'Brakes and wheels', kind: 'manual', areaId: ids.areas.bike });
    expect((await world.facade.read('getList', { listId: list.id })).entries.map((entry) => entry.node.id)).toEqual(two);
    await undo();
    expect((await world.facade.read('listLists')).map((one) => one.title)).not.toContain('Brakes and wheels');
  });

  it('says how many of several went on Do next when it filled up, and which', async () => {
    const { ids, runtime } = world;
    const several = [ids.items.brake, ids.items.shears, ids.items.mowerBlade, ids.items.tomatoSeeds];
    const { entries } = await runtime.read('getDoNext');
    const view = await renderView(runtime, () => useDoNextView());
    const limit = (value: number) => view.act(() => runtime.run('setSetting', { key: 'do_next_limit', value }));
    await limit(entries.length + 1);
    const one = await view.act((actions) => actions.addManyToDoNext(several));
    expect(one).toMatchObject({ added: several.slice(0, 1), notAdded: several.slice(1), refused: 3 });
    const said = (outcome: typeof one): string => {
      const result = actionResult(outcome);
      return result.ok ? '' : refusalText(result.error);
    };
    expect(said(one)).toBe('Do next is full. Finish or remove one first. The other 1 was changed.');
    expect((await runtime.read('getDoNext')).entries.map((entry) => entry.node.id)).toContain(several[0]);
    const none = await view.act((actions) => actions.addManyToDoNext(several.slice(1)));
    expect(none).toMatchObject({ added: [], notAdded: several.slice(1) });
    expect(said(none)).toBe('Do next is full. Finish or remove one first.');
    await limit(20);
    expect(await view.act((actions) => actions.addManyToDoNext(several.slice(1)))).toMatchObject({ ok: true, refused: 0, added: several.slice(1), notAdded: [] });
  });

  it('says why a date item cannot change its type, and keeps the fields of one that does', async () => {
    const { ids, runtime } = world;
    const on = made(await runtime.run('createItem', { topicId: ids.topics.maintenance, title: 'Spring tour', itemType: 'date', fields: { date: '2027-05-01' } }));
    made(await runtime.run('setWindow', { nodeId: ids.items.brake, window: { kind: 'relative', nodeId: on.id, days: 5 } }));
    const view = await renderView(runtime, () => useDetailView(on.id));
    const refused = await view.act((actions) => actions.changeType(on.id, 'task'));
    expect(refused.ok ? '' : refusalText(refused.error)).toBe('The window of "Fix the squeaky brake" counts back from the date of "Spring tour". Give it another window first.');
    await view.act((actions) => actions.clearWindow(ids.items.brake));
    await view.act((actions) => actions.changeType(on.id, 'task'));
    expect(view.data.fields).toMatchObject([{ name: 'date', label: 'Date', input: 'date', text: '2027-05-01' }]);
    expect(view.data.editable.fields).toHaveLength(1);
  });

  it('says which moves would let agents read what they cannot now', async () => {
    const { ids, runtime } = world;
    made(await runtime.run('editNode', { nodeId: ids.areas.bike, privacy: 'none' }));
    const view = await renderView(runtime, () => useNodePicker());
    const row = (id: string) => view.data.all.find((one) => one.id === id)!.row;
    const exposing = (id: string) => titles(moveTargets(view.data, [row(id)]).filter((target) => target.exposes));
    expect(moveTargets(view.data, [row(ids.topics.rides)]).map((target) => target.kind)).not.toContain('topic');
    expect(exposing(ids.topics.rides)).toEqual(['Garden', 'Community choir', 'Recipes']);
    // Within the private area nothing is exposed, and out of it everything is.
    expect(exposing(ids.items.brake)).toEqual(titles(view.data.topics.filter((topic) => topic.parentId !== ids.areas.bike)));
    expect(exposing(ids.items.shears)).toEqual([]);
    // Its own privacy goes with it.
    await view.act(() => runtime.run('editNode', { nodeId: ids.topics.rides, privacy: 'none' }));
    expect(exposing(ids.topics.rides)).toEqual([]);
  });

  it('offers the rows a picker chooses among, cut to each use and filtered by name or address', async () => {
    const { ids } = world;
    const off = renderHook(() => useNodePicker(false), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(off.result.current.status).toBe('ready'));
    expect(off.result.current.data?.all).toEqual([]);
    off.unmount();

    const view = await renderView(world.runtime, () => useNodePicker());
    const { data } = view;
    // Current areas only: the archived one is not a place to put things.
    expect(titles(data.areas)).toEqual(['Garden', 'Bike', 'Community choir', 'Recipes']);
    expect(data.topics.find((row) => row.id === ids.topics.rides)).toMatchObject({ kindLabel: 'Topic', address: 'Bike', fullAddress: 'Bike › Rides', parentId: ids.areas.bike, private: false });
    expect(data.items.find((row) => row.id === ids.items.brake)).toMatchObject({ kindLabel: 'Item', address: 'Bike › Maintenance', fullAddress: 'Bike › Maintenance › Fix the squeaky brake' });
    expect(titles(data.items)).not.toContain('Winter mulch plan');

    // Move: every topic but the one the item is in.
    const destinations = moveDestinations(data, [{ parentId: ids.topics.maintenance }]);
    expect(titles(destinations)).not.toContain('Maintenance');
    expect(destinations).toHaveLength(data.topics.length - 1);
    expect(titles(filterPicks(destinations, 'bike'))).toEqual(['Rides']);
    expect(titles(filterPicks(destinations, '  SCHED '))).toEqual(['Schedule']);
    expect(filterPicks(destinations, 'no such place')).toEqual([]);
    expect(filterPicks(destinations, '')).toHaveLength(destinations.length);
    // Merge: peers of its own kind, never itself.
    expect(mergeCandidates(data, { id: ids.topics.rides, kind: 'topic' }).every((row) => row.kind === 'topic' && row.id !== ids.topics.rides)).toBe(true);
    expect(titles(mergeCandidates(data, { id: ids.areas.bike, kind: 'area' }))).toEqual(['Garden', 'Community choir', 'Recipes']);
    expect(linkCandidates(data, ids.items.brake).map((row) => row.id)).not.toContain(ids.items.brake);
    expect(titles(levelDestinations(data, { id: ids.areas.bike, kind: 'area' }))).toEqual(['Garden', 'Community choir', 'Recipes']);
    expect(levelDestinations(data, { id: ids.topics.rides, kind: 'topic' }).map((row) => row.id)).not.toContain(ids.topics.rides);
    expect(listCandidates(data, [ids.items.brake]).map((row) => row.id)).not.toContain(ids.items.brake);
  });
});

// ---------------------------------------------------------------- 7. lists

describe('lists', () => {
  it('makes a list by hand, from a selection, and by a rule', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useListsView());
    expect(view.data.ruleChoices.people.map((person) => [person.title, person.rule])).toEqual([['Maria (alto section lead)', { linkedTo: ids.items.maria }]]);
    expect(view.data.ruleChoices.types.map((choice) => choice.type)).toContain('routine');
    expect(view.data.ruleChoices.states.map((choice) => [choice.label, choice.rule])).toEqual([
      ['Open', { status: 'open' }],
      ['Waiting', { status: 'waiting' }],
      ['Finished', { status: 'done' }],
      ['Kept', { kept: true }],
    ]);
    // A period can be a rule, and has its own page.
    expect(view.data.ruleChoices.periods.map((period) => [period.title, period.to, period.rule])).toEqual([
      ['Spring 2027', { name: 'periods', periodId: ids.periods.spring }, { periodId: ids.periods.spring }],
      ['Summer 2027', { name: 'periods', periodId: ids.periods.summer }, { periodId: ids.periods.summer }],
    ]);
    expect(view.data.pinChoices.map((area) => area.title)).toEqual(['Garden', 'Bike', 'Community choir', 'Recipes']);

    const byHand = made(await view.act((actions) => actions.create('Before the ride', { areaId: ids.areas.bike })));
    const selection = made(await view.act((actions) => actions.create('Two things', { nodeIds: [ids.items.brake, ids.items.rearTire] })));
    await view.act(() => world.runtime.run('addLink', { fromNode: ids.items.brake, toKind: 'person', toRef: ids.items.maria }));
    const person = made(await view.act((actions) => actions.createRule('With Maria', { linkedTo: ids.items.maria })));
    const type = made(await view.act((actions) => actions.createRule('Every routine', { itemType: 'routine' })));
    const state = made(await view.act((actions) => actions.createRule('Done', { status: 'done' })));
    const period = made(await view.act((actions) => actions.createRule('Spring jobs', { periodId: ids.periods.spring })));
    const kept = made(await view.act((actions) => actions.createRule('Things I keep', { kept: true })));
    await view.until((data) => data.own.length === 9);
    const byId = new Map(view.data.own.map((list) => [list.id, list]));
    expect(byId.get(byHand.id)).toMatchObject({ ruleLabel: 'By hand', placeLabel: 'Pinned to Bike', entryCount: 0, computed: false });
    expect(byId.get(selection.id)).toMatchObject({ ruleLabel: 'By hand', placeLabel: 'Global', entryCount: 2 });
    expect(byId.get(person.id)).toMatchObject({ ruleLabel: 'Person · Maria (alto section lead)', computed: true });
    expect(titles(byId.get(person.id)?.left ?? [])).toEqual(['Fix the squeaky brake']);
    expect(byId.get(type.id)).toMatchObject({ ruleLabel: 'Type · routine' });
    expect(titles(byId.get(type.id)?.left ?? [])).toEqual(['Oil the chain']);
    expect(byId.get(state.id)?.ruleLabel).toBe('State · finished');
    expect(titles(byId.get(state.id)?.finished ?? []).sort()).toEqual(['Order compost', 'Patch the inner tube']);
    // A list by a period rule holds what the period's own list holds, and is one of the user's own lists.
    const spring = view.data.periodLists.find((list) => list.title === 'Spring 2027');
    expect(byId.get(kept.id)).toMatchObject({ ruleLabel: 'State · kept', computed: true });
    expect(byId.get(kept.id)?.left.every((row) => row.state === 'kept')).toBe(true);
    expect(byId.get(kept.id)?.left.map((row) => row.id)).toContain(ids.items.maria);
    expect(byId.get(period.id)).toMatchObject({ ruleLabel: 'Period · Spring 2027', placeLabel: 'Global', computed: true, kind: 'rule' });
    expect(byId.get(period.id)?.order).toEqual(spring?.order);
    expect(byId.get(period.id)?.entryCount).toBeGreaterThan(0);
    // The period lists are their own section.
    expect(view.data.periodLists.map((list) => [list.title, list.ruleLabel])).toEqual([
      ['Spring 2027', 'Period · Spring 2027'],
      ['Summer 2027', 'Period · Summer 2027'],
    ]);
  });

  it('pins a list that exists, moves it, and makes it global; a new name and a new pin together are one operation', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useListsView(ids.lists.errands));
    expect((await view.act((actions) => actions.pin(ids.lists.errands, ids.areas.bike))).ok).toBe(true);
    await view.until((data) => data.chosen?.placeLabel === 'Pinned to Bike');
    expect(view.data.chosen?.pinnedTo).toMatchObject({ id: ids.areas.bike, title: 'Bike' });
    await view.act((actions) => actions.pin(ids.lists.errands, null));
    await view.until((data) => data.chosen?.placeLabel === 'Global');
    expect(view.data.chosen?.pinnedTo).toBeNull();
    expect(view.data.chosen?.entryCount).toBe(2);

    expect(await view.act((actions) => actions.changeList(ids.lists.errands, {}))).toEqual({ ok: true, batchId: null });
    await view.act((actions) => actions.changeList(ids.lists.errands, { areaId: ids.areas.garden }));
    await view.until((data) => data.chosen?.placeLabel === 'Pinned to Garden');
    const both = await view.act((actions) => actions.changeList(ids.lists.errands, { title: 'Saturday errands', areaId: ids.areas.bike }));
    expect(both.ok).toBe(true);
    expect(runtime.undoable.get()).toMatchObject({ kind: 'operation', name: 'pinList' });
    await view.until((data) => data.chosen?.title === 'Saturday errands' && data.chosen.placeLabel === 'Pinned to Bike');
  });

  it('renames, adds several entries at once, reorders, removes, archives, and restores', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useListsView(ids.lists.errands));
    expect(view.data.chosen).toMatchObject({ title: 'Weekend errands', entryCount: 2, archived: false });
    await view.act((actions) => actions.renameList(ids.lists.errands, 'Saturday errands'));
    const added = await view.act((actions) => actions.addEntries(ids.lists.errands, [ids.items.brake, ids.items.frontWheel]));
    expect(added.ok).toBe(true);
    expect(runtime.undoable.get()).toMatchObject({ kind: 'batch', summary: 'Add 2 entries to a list' });
    await view.until((data) => data.chosen?.entryCount === 4);
    expect(view.data.chosen?.order).toEqual([ids.items.hoseSplitter, ids.items.rearTire, ids.items.brake, ids.items.frontWheel]);
    await view.act((actions) => actions.step({ id: ids.lists.errands, order: view.data.chosen?.order ?? [] }, ids.items.frontWheel, 'first'));
    await view.act((actions) => actions.removeEntry(ids.lists.errands, ids.items.hoseSplitter));
    await view.until((data) => data.chosen?.entryCount === 3);
    expect(view.data.chosen?.order).toEqual([ids.items.frontWheel, ids.items.rearTire, ids.items.brake]);

    // An archived list leaves the lists and still opens, with Restore.
    await view.act((actions) => actions.archiveList(ids.lists.errands));
    await view.until((data) => data.chosen?.archived === true);
    expect(titles(view.data.lists)).not.toContain('Saturday errands');
    expect(titles(view.data.archivedLists)).toEqual(['Saturday errands']);
    expect(view.data.chosen).toMatchObject({ title: 'Saturday errands', entryCount: 3 });
    await view.act((actions) => actions.restoreList(ids.lists.errands));
    await view.until((data) => data.chosen?.archived === false);
    expect(titles(view.data.own)).toContain('Saturday errands');
  });
});

// --------------------------------------------------------------- 8. search

describe('search', () => {
  it('says what each result is, where it lives, and whether it is archived', async () => {
    const { ids, runtime } = world;
    await runtime.run('editNode', { nodeId: ids.items.brake, body: 'Ask about zephyr pads.' });
    await runtime.run('trashThought', { thoughtId: ids.thoughts.askMaria });
    const find = async (query: string) => {
      const view = await renderView(runtime, () => useSearchView(query));
      const hits = view.data.hits.map((hit) => ({ kind: hit.kind, label: hit.kindLabel, where: hit.where, archived: hit.archived, to: hit.to, openId: hit.openId }));
      view.rendered.unmount();
      return hits;
    };
    const inBike = { route: { name: 'area', areaId: ids.areas.bike }, selected: ids.items.brake };
    // An item, by its name: where it lives is the address above it.
    expect(await find('squeaky')).toEqual([{ kind: 'node', label: 'Item · task', where: 'Bike › Maintenance', archived: false, to: inBike, openId: ids.items.brake }]);
    // Its notes: found in the thing itself.
    expect(await find('zephyr')).toEqual([{ kind: 'node', label: 'Notes', where: 'Bike › Maintenance › Fix the squeaky brake', archived: false, to: inBike, openId: ids.items.brake }]);
    // A topic and an area.
    expect((await find('maintenance')).find((hit) => hit.label === 'Topic')).toMatchObject({ where: 'Bike', archived: false });
    expect((await find('choir')).find((hit) => hit.label === 'Area')).toMatchObject({ where: 'All areas' });
    // An archived item, and an archived area.
    expect(await find('mulch')).toEqual([expect.objectContaining({ label: 'Item · task', where: 'Garden › Spring planting', archived: true })]);
    expect((await find('flat')).find((hit) => hit.label === 'Area')).toMatchObject({ archived: true });
    // An original thought filed under an item, and a thought in the Inbox. One in the trash is not found.
    expect((await find('splitter')).filter((hit) => hit.kind === 'thought')[0]).toMatchObject({ label: 'Original thought', where: 'Garden › To buy › Buy a hose splitter', archived: false, openId: ids.items.hoseSplitter });
    expect(await find('bell')).toEqual([{ kind: 'thought', label: 'Thought', where: 'Inbox', archived: false, to: { route: { name: 'inbox' }, selected: ids.thoughts.bikeBell }, openId: ids.thoughts.bikeBell }]);
    expect(await find('folders')).toEqual([]);

    const view = await renderView(runtime, () => useSearchView('tire'));
    expect(view.data.keys).toEqual(view.data.hits.map((hit) => hit.key));
    expect(view.data).toMatchObject({ total: view.data.hits.length, hasMore: false });
  });

  it('reaches every result, a page at a time, below the ones listed, and starts again for other words', async () => {
    const { ids, runtime } = world;
    for (let i = 1; i <= 70; i++) await runtime.run('createItem', { topicId: ids.topics.schedule, title: `Zebra ${i}` });
    const seen: (readonly string[] | null)[] = [];
    let query = 'zebra';
    const view = await renderView(runtime, () => {
      const now = useSearchView(query);
      seen.push(now.data?.keys ?? null);
      return now;
    });
    const first = view.data.keys;
    expect(first).toHaveLength(30);
    expect(view.data).toMatchObject({ total: 70, hasMore: true });

    seen.length = 0;
    // A page that cannot be read leaves what is listed, and is read when asked for again.
    const read = world.facade.readByName.bind(world.facade);
    let failing = true;
    world.facade.readByName = (name, input) => (failing && name === 'searchPage' ? Promise.reject(facadeError('internal', 'No.')) : read(name, input));
    await view.act((actions) => actions.loadMore());
    expect(view.view.error?.code).toBe('internal');
    expect(view.data.keys).toEqual(first);
    failing = false;
    // Pressed twice in one tick, it is one page.
    await view.act((actions) => {
      actions.loadMore();
      actions.loadMore();
    });
    await view.until((data) => data.hits.length > 30);
    expect(view.view.error).toBeNull();
    expect(view.data.hits).toHaveLength(60);
    const second = view.data.keys;
    await view.act((actions) => actions.loadMore());
    await view.until((data) => !data.hasMore);
    expect(new Set(view.data.keys).size).toBe(70);
    // At no moment did what was listed go away or change its order.
    for (const keys of seen) expect(keys?.slice(0, 30)).toEqual(first);
    expect(view.data.keys.slice(0, 60)).toEqual(second);

    query = 'tire';
    view.rendered.rerender();
    await waitFor(() => expect(view.data.query).toBe('tire'));
    query = 'zebra';
    view.rendered.rerender();
    await waitFor(() => expect(view.data.query).toBe('zebra'));
    expect(view.data.keys).toEqual(first);
  }, 30_000);
});

// --------------------------------------------------------------- 9. people

describe('people', () => {
  it('lists the people, and everything open that involves the one picked', async () => {
    const { ids, runtime } = world;
    const none = await renderView(runtime, () => usePeopleView(null));
    expect(none.data.people.map((person) => [person.title, person.open])).toEqual([['Maria (alto section lead)', { name: 'people', personId: ids.items.maria }]]);
    expect(none.data).toMatchObject({ person: null, open: [] });
    none.rendered.unmount();

    await runtime.run('addLink', { fromNode: ids.items.concert, toKind: 'person', toRef: ids.items.maria });
    await runtime.run('setWaiting', { nodeId: ids.items.rearTire, waitingOn: 'Maria to lend the pump' });
    const email = made(await runtime.run('createItem', { topicId: ids.topics.schedule, title: 'Email Maria the set list', itemType: 'task' }));
    const finished = made(await runtime.run('createItem', { topicId: ids.topics.schedule, title: 'Thank Maria', itemType: 'task' }));
    await runtime.run('markDone', { nodeId: finished.id });
    await runtime.run('editNode', { nodeId: ids.items.loaf, body: 'Maria asked for this recipe.' });

    const view = await renderView(runtime, () => usePeopleView(ids.items.maria));
    expect(view.data).toMatchObject({ person: { id: ids.items.maria }, name: 'Maria' });
    // Linked first, then waiting, then mentions. The person herself and finished things are left out.
    expect(view.data.open.map((row) => [row.title, row.by])).toEqual([
      ['Spring concert', ['link']],
      ['Replace the rear tire', ['waiting']],
      ['Email Maria the set list', ['mention']],
      ['No-knead loaf', ['mention']],
    ]);
    expect(view.data.order).toEqual([ids.items.concert, ids.items.rearTire, email.id, ids.items.loaf]);
    await view.act((actions) => actions.finish(email.id));
    await view.until((data) => data.open.length === 3);

    const notPerson = renderHook(() => usePeopleView(ids.items.brake), { wrapper: providers(runtime) });
    await waitFor(() => expect(notPerson.result.current.status).toBe('error'));
  });

  it('lists everything that only names the person, however much there is, and all of it at once', async () => {
    const { ids, runtime } = world;
    for (let i = 1; i <= 205; i++) await runtime.run('createItem', { topicId: ids.topics.schedule, title: `Ask Maria ${i}`, itemType: 'task' });
    const lengths = new Set<number>();
    const view = await renderView(runtime, () => {
      const now = usePeopleView(ids.items.maria);
      if (now.data !== null) lengths.add(now.data.open.length);
      return now;
    });
    expect(view.data.open.filter((row) => row.title.startsWith('Ask Maria'))).toHaveLength(205);
    // Never a part of the list first, which the rest would then move.
    expect(lengths.size).toBe(1);
  }, 30_000);
});

// ----------------------------------------------------------------- 10. undo

describe('undo', () => {
  it('offers the user\'s own last change until the next change, and leaves an agent\'s batch its own undo', async () => {
    const synced = await createSyncedWorld();
    try {
      const { runtime } = synced;
      const area = made(await runtime.run('createArea', { title: 'Shed', areaKind: 'area' }));
      const topic = made(await runtime.run('createTopic', { areaId: area.id, title: 'Shelves' }));
      const hook = renderHook(() => useUndo(), { wrapper: providers(runtime) });
      await waitFor(() => expect(hook.result.current.last).toMatchObject({ kind: 'operation', name: 'createTopic' }));

      // An agent's batch arrives: the user's undo still names the user's own change, and the batch has its undo in history.
      const batchId = synced.agentBatch('Tidy the shed', (run) => {
        run('createItem', { topicId: topic.id, title: 'Sort the screws' });
      });
      await synced.settle();
      expect(hook.result.current.last).toMatchObject({ kind: 'operation', name: 'createTopic' });
      expect((await synced.facade.read('getBatch', { batchId })).undoneAt).toBeNull();

      // The next change replaces what is offered: never the older one.
      await act(async () => {
        await runtime.run('renameNode', { nodeId: area.id, title: 'Garden shed' });
      });
      expect(hook.result.current.last).toMatchObject({ kind: 'operation', name: 'renameNode' });
      await act(async () => {
        await hook.result.current.undo();
      });
      expect(hook.result.current.last).toBeNull();
      expect((await synced.facade.read('getNode', { nodeId: area.id })).node.title).toBe('Shed');
      // The agent's batch is untouched by the user's undo.
      expect((await synced.facade.read('getBatch', { batchId })).undoneAt).toBeNull();
      await act(async () => {
        await runtime.run('undoBatch', { batchId });
      });
      expect((await synced.facade.read('getBatch', { batchId })).undoneAt).not.toBeNull();
    } finally {
      cleanup();
      synced.close();
    }
  });
});

// ---------------------------------------------------------------- 11. frame

describe('the frame', () => {
  it('lays the navigation out in its groups, with the Inbox count, private marks, and initials', async () => {
    const { ids, runtime } = world;
    await runtime.run('editNode', { nodeId: ids.areas.choir, privacy: 'none' });
    const view = await renderView(runtime, () => useFrame());
    expect(view.data.groups.main.map((entry) => entry.label)).toEqual(['Do next', 'Timeline', 'What changed', 'Inbox', 'Lists', 'By type']);
    expect(view.data.groups.structure.map((entry) => entry.label)).toEqual(['All areas', 'Tree']);
    expect(view.data.groups.foot.map((entry) => entry.label)).toEqual(['Trash', 'Settings']);
    expect(view.data.groups.dock.map((entry) => entry.label)).toEqual(['Do next', 'Timeline', 'Inbox', 'Tree']);
    expect(view.data.groups.main.find((entry) => entry.name === 'inbox')).toMatchObject({ count: 3, attention: true });
    expect(view.data.areas.current.map((area) => [area.title, area.initials, area.private])).toEqual([
      ['Garden', 'GD', false],
      ['Bike', 'BK', false],
      ['Community choir', 'CC', true],
    ]);
    expect(titles(view.data.areas.reference)).toEqual(['Recipes']);
    expect(titles(view.data.areas.archived)).toEqual(['Old flat']);
    expect(areaInitials('House and garden')).toBe('HG');
    expect(areaInitials('The People')).toBe('PP');
    expect(areaInitials('Car')).toBe('CA');
    expect(areaInitials('')).toBe('');
  });

  it('remembers on the device whether the navigation is collapsed', async () => {
    const view = await renderView(world.runtime, () => useFrame());
    expect(view.data.navigationCollapsed).toBe(false);
    act(() => view.actions.toggleNavigation());
    await view.until((data) => data.navigationCollapsed);
    expect(stored.get('atlas.nav')).toBe('collapsed');
    view.rendered.unmount();
    // A new page reads what was stored.
    forgetDevicePreferences();
    const again = await renderView(world.runtime, () => useFrame());
    expect(again.data.navigationCollapsed).toBe(true);
    act(() => again.actions.setNavigationCollapsed(false));
    await again.until((data) => !data.navigationCollapsed);
    expect(readDevicePreference('nav')).toBe('wide');
  });

  it('shows nothing while connected, and one of eight states otherwise', async () => {
    expect(connectionOf('connected')).toMatchObject({ state: 'connected', shown: false, message: null, settings: null });
    expect(connectionOf('unknown')).toMatchObject({ shown: false, message: null });
    expect(connectionOf('offline')).toMatchObject({ state: 'offline', shown: true, message: 'Offline · Saved here. Changes sync automatically when online.', settings: null });
    expect(connectionOf('needs-update')).toMatchObject({ state: 'update', shown: true, message: 'Update Atlas to sync again.', settings: null });
    expect(connectionOf('signed-out')).toMatchObject({ state: 'token', shown: true, settings: { name: 'settings' } });
    // Sync stopped because the server lost what this copy holds: its own words, in the header and in Settings, and no link (nothing is done about it in Settings).
    expect(connectionOf('server-behind')).toEqual({ state: 'behind', shown: true, message: 'Server is behind this device · Sync stopped', label: 'Server is behind this device', settings: null });
    // A server being restored from a backup: the words of docs/restore.md, and no link.
    expect(connectionOf('giving-record')).toMatchObject({ shown: true, message: 'Bringing the server up to date', settings: null });
    expect(connectionOf('server-restoring')).toMatchObject({ shown: true, message: 'The server is being restored', settings: null });
    expect(connectionOf('server-disagrees')).toMatchObject({ shown: true, message: 'Server and this device disagree · Sync stopped', settings: null });
    // Sync stopped because the address names another server: Settings is where the address is, so the mark leads there.
    expect(connectionOf('wrong-server')).toEqual({ state: 'other-server', shown: true, message: 'This copy belongs to another server · Open Settings', label: 'This copy belongs to another server', settings: { name: 'settings' } });
    // Only a rejected token and another server's address lead to Settings.
    for (const mark of ['connected', 'unknown', 'offline', 'needs-update', 'server-behind'] as const) expect(connectionOf(mark).settings).toBeNull();
    const view = await renderView(world.runtime, () => useFrame());
    expect(view.data.connection).toEqual(connectionOf(view.data.sync));
    expect(view.data.connection.state).toBe('offline');
  });

  it('keeps the theme in Settings, on the device', async () => {
    const view = await renderView(world.runtime, () => useSettingsView());
    expect(view.data.theme).toEqual({ value: 'light', chosen: false, choices: ['light', 'dark'] });
    act(() => view.actions.setTheme('dark'));
    await view.until((data) => data.theme.value === 'dark');
    expect(view.data.theme.chosen).toBe(true);
    expect(stored.get('atlas.theme')).toBe('dark');
    act(() => view.actions.setTheme(null));
    await view.until((data) => !data.theme.chosen);
    expect(view.data.connection).toMatchObject({ label: 'Offline' });
    expect(view.data.timelineOpensLabels).toEqual({ today: 'Around today', last: 'Where I left it' });
    // What a host of the copy does not offer is said, not invented.
    for (const stub of [view.data.server, view.data.deviceToken, view.data.agentTools]) expect(stub).toMatchObject({ missing: true, need: expect.any(String) });
  });
});

// ------------------------------------------------------------- 12. timeline

describe('the timeline', () => {
  it('returns what the screen draws: the period row, the dated lane, bars, marks, and the jumps', async () => {
    const { ids, runtime } = world;
    await runtime.run('setWindow', { nodeId: ids.items.hoseSplitter, window: { kind: 'period', periodId: ids.periods.spring } });
    await runtime.run('setWindow', { nodeId: ids.items.mowerBlade, window: { kind: 'period', periodId: ids.periods.spring } });
    await runtime.run('setWindow', { nodeId: ids.items.oilChain, window: { kind: 'week', start: '2027-03-08' } });
    await runtime.run('setDeadline', { nodeId: ids.items.brake, deadline: '2027-03-01' });
    await runtime.run('reopen', { nodeId: ids.items.brake });
    const view = await renderView(runtime, () => useTimelineView(rangeAround(TODAY)));
    const { data } = view;

    expect(data.periods.map((period) => [period.label, period.status, period.current, period.range, period.to])).toEqual([
      ['Spring 2027', 'current', true, 'Feb 18 – May 9', { name: 'periods', periodId: ids.periods.spring }],
      ['Summer 2027', 'upcoming', false, 'May 10 – Aug 7', { name: 'periods', periodId: ids.periods.summer }],
    ]);
    expect(data.managePeriods).toEqual({ name: 'periods' });
    // The dated-items lane holds date items only; deadlines stay with their areas.
    expect(data.datedItems.map((flag) => [flag.title, flag.date.date, flag.to.selected])).toEqual([
      ['Charity ride', addDays(TODAY, 30), ids.items.charityRide],
      ['Spring concert', addDays(TODAY, 45), ids.items.concert],
    ]);
    expect(data.flags.some((flag) => flag.kind === 'deadline')).toBe(true);

    const garden = data.groups.find((group) => group.area.id === ids.areas.garden);
    // The project is its own bar; the two items scheduled to the period are drawn as one.
    expect(garden?.bars.map((bar) => [bar.kind, bar.title])).toEqual(
      expect.arrayContaining([
        ['single', 'Spring planting'],
        ['period-group', '2 items · Spring 2027'],
        ['single', 'Build the raised bed'],
      ]),
    );
    const grouped = garden?.bars.find((bar) => bar.kind === 'period-group');
    expect(grouped).toMatchObject({ periodId: ids.periods.spring, count: 2, start: '2027-02-18', end: '2027-05-09', slipped: false, to: { route: { name: 'area', areaId: ids.areas.garden }, selected: null } });
    // Items that take their window from the project are inside its bar, not bars of their own.
    expect(garden?.bars.map((bar) => bar.title)).not.toContain('Start tomato seeds indoors');
    expect(garden?.spans.some((span) => span.kind === 'inherited')).toBe(true);
    expect(garden?.label).toBe(`${garden?.bars.reduce((count, bar) => count + (bar.kind === 'single' ? 1 : bar.count), 0)} scheduled · ${garden?.finished.length} done`);
    expect([...(garden?.bars ?? [])].map((bar) => bar.start)).toEqual([...(garden?.bars ?? [])].map((bar) => bar.start).sort());

    const bike = data.groups.find((group) => group.area.id === ids.areas.bike);
    // A routine stays off the timeline, though it has a window.
    expect(bike?.spans.map((span) => span.row.title)).not.toContain('Oil the chain');
    expect(bike?.deadlines.map((mark) => [mark.row.title, mark.overdue])).toEqual(expect.arrayContaining([['Fix the squeaky brake', true]]));
    expect(bike?.finished.map((mark) => mark.row.title)).toEqual(['Patch the inner tube']);

    // Nothing is slipped now that the hose splitter follows a running period; the overdue one has its shortcut.
    expect(data.slippedJump).toEqual({ count: 0, first: null });
    expect(data.overdue).toMatchObject({ count: 1, first: { id: ids.items.brake } });
    const withoutWindow = (await world.facade.read('listByType', { itemType: 'task', includeDone: false })).filter((one) => one.windowKind === null && one.inheritedWindow === null).length;
    expect(data).toMatchObject({ unscheduled: withoutWindow, unscheduledLabel: `${withoutWindow} ${withoutWindow === 1 ? 'task' : 'tasks'} without a window` });

    // The phone's month list starts at this month: what is running now is under it.
    expect(data.agenda[0]?.month.month).toBe('2027-03');
    expect(data.agenda[0]?.periods.map((period) => period.title)).toEqual(['Spring 2027']);
    expect(titles(data.agenda[0]?.rows ?? [])).toEqual(expect.arrayContaining(['Spring planting', 'Build the raised bed']));
    const april = data.agenda.find((month) => month.month.month === '2027-04');
    expect(april?.events.map((event) => [event.kind, event.title])).toEqual(expect.arrayContaining([['date', 'Charity ride']]));
    expect(titles(data.finishedRecently)).toEqual(expect.arrayContaining(['Order compost', 'Patch the inner tube']));
  });

  it('marks a birthday and a yearly date on the day they fall on, with the date stored and the next one', async () => {
    const { ids, runtime } = world;
    await runtime.run('editNode', { nodeId: ids.items.maria, fields: { birthday: '1990-04-02' } });
    await runtime.run('editNode', { nodeId: ids.items.charityRide, fields: { date: '2024-03-01' } });
    const view = await renderView(runtime, () => useDetailView(ids.items.charityRide));
    expect(view.data.row.dated).toMatchObject({ stored: { date: '2024-03-01' }, yearly: false, next: null });
    await view.act((actions) => actions.setYearly(ids.items.charityRide, true));
    expect(view.data.row.dated).toMatchObject({ stored: { date: '2024-03-01' }, yearly: true, next: { date: '2028-03-01' } });
    // It has its own control, and is not among the plain fields.
    expect(view.data.fields.map((field) => field.name)).toEqual(['date']);

    await runtime.run('editNode', { nodeId: ids.items.maria, privacy: 'none' });
    const timeline = await renderView(runtime, () => useTimelineView(rangeAround(TODAY)));
    expect(timeline.data.datedItems.map((flag) => flag.privateLabel !== null)).toEqual([false, true, false]);
    expect(timeline.data.datedItems.map((flag) => [flag.nodeId, flag.date.date, flag.yearly, flag.row?.itemType])).toEqual([
      [ids.items.charityRide, '2027-03-01', true, 'date'],
      [ids.items.maria, '2027-04-02', true, 'person'],
      [ids.items.concert, addDays(TODAY, 45), false, 'date'],
    ]);
    await view.act((actions) => actions.setYearly(ids.items.charityRide, false));
    expect(view.data.row.dated).toMatchObject({ yearly: false, next: null });
  });

  it('sets and clears the date of a date item, and leaves its yearly repeat alone', async () => {
    const id = world.ids.items.charityRide;
    const view = await renderView(world.runtime, () => useDetailView(id));
    await view.act((actions) => actions.setYearly(id, true));
    await view.act((actions) => actions.setDate(id, null));
    expect(view.data.row.dated).toBeNull();
    expect(view.data.row.node.fields).toMatchObject({ repeats: 'yearly' });
    await view.act((actions) => actions.setDate(id, '2028-03-01'));
    expect(view.data.row.dated).toMatchObject({ stored: { date: '2028-03-01' }, yearly: true });
    for (const wrong of ['soon-ish', '2027-02-31', ''])
      expect(await view.act((actions) => actions.setDate(id, wrong))).toMatchObject({ ok: false, error: { code: 'invalid_input' } });
    expect(view.data.row.node.fields['date']).toBe('2028-03-01');
  });

  it('counts what is slipped and names the first to jump to', async () => {
    const view = await renderView(world.runtime, () => useTimelineView(rangeAround(TODAY)));
    expect(view.data.slippedJump).toMatchObject({ count: 1, first: { id: world.ids.items.hoseSplitter } });
    expect(view.data.overdue).toEqual({ count: 0, first: null });
  });
});

// ------------------------------------- 13. changes, inbox, scrub, routines

describe('what changed, by the week', () => {
  it('opens on the week today is in, Monday to Sunday, and steps a week at a time', async () => {
    expect(weekRange('2027-03-10')).toEqual({ from: '2027-03-08', to: '2027-03-14' });
    expect(weekRange('2027-03-14', 1)).toEqual({ from: '2027-03-01', to: '2027-03-07' });
    expect(weekRange('2027-03-08', 0).from).toBe('2027-03-08');
    const hook = renderHook(() => useChangesWeek(), { wrapper: providers(world.runtime) });
    await waitFor(() => expect(hook.result.current.range).not.toBeNull());
    expect(hook.result.current).toMatchObject({ range: { from: '2027-03-08', to: '2027-03-14' }, weeksBack: 0, label: 'Mar 8 – 14', canGoLater: false });
    act(() => hook.result.current.later());
    expect(hook.result.current.weeksBack).toBe(0);
    act(() => hook.result.current.earlier());
    expect(hook.result.current).toMatchObject({ range: { from: '2027-03-01', to: '2027-03-07' }, weeksBack: 1, canGoLater: true });
    act(() => hook.result.current.thisWeek());
    expect(hook.result.current.weeksBack).toBe(0);
  });
});

describe('the inbox and a thought\'s panel', () => {
  it('opens the whole entry as a panel on the Inbox, and placing stays where it is', async () => {
    const { ids } = world;
    const view = await renderView(world.runtime, () => useInboxView());
    const bell = view.data.thoughts.find((thought) => thought.id === ids.thoughts.bikeBell);
    expect(bell).toMatchObject({ to: { route: { name: 'inbox' }, selected: ids.thoughts.bikeBell }, canPlace: true, scrubbed: false });
    await view.act((actions) => actions.scrub(ids.thoughts.bikeBell));
    await view.until((data) => data.thoughts.find((thought) => thought.id === ids.thoughts.bikeBell)?.scrubbed === true);
    expect(view.data.thoughts.find((thought) => thought.id === ids.thoughts.bikeBell)).toMatchObject({ canPlace: false });
  });

  it('shows one thought with its switch, its erase line, and its history', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useThoughtView(ids.thoughts.bikeBell));
    expect(view.data).toMatchObject({ heading: 'Inbox thought', thought: { text: 'new bell for the bike' }, filedUnder: null, agentsCanRead: true, canEdit: true, canErase: true });
    expect(view.data.history.map((entry) => entry.label)).toEqual(['Captured a thought']);
    await view.act((actions) => actions.edit(ids.thoughts.bikeBell, 'new brass bell for the bike'));
    await view.act((actions) => actions.setPrivate(ids.thoughts.bikeBell, true));
    expect(view.data).toMatchObject({ thought: { text: 'new brass bell for the bike', private: true }, agentsCanRead: false });
    expect(view.data.history.map((entry) => entry.label)).toEqual(['Changed a thought\'s privacy', 'Edited a thought', 'Captured a thought']);
    await view.act((actions) => actions.trash(ids.thoughts.bikeBell));
    expect(view.data.heading).toBe('Trashed thought');
    await view.act((actions) => actions.scrub(ids.thoughts.bikeBell));
    expect(view.data).toMatchObject({ canEdit: false, canErase: false, thought: { scrubbed: true } });

    // A thought filed under an item says where.
    await runtime.run('resolveAsSame', { thoughtId: ids.thoughts.seedsAgain, nodeId: ids.items.tomatoSeeds });
    const filed = await renderView(runtime, () => useThoughtView(ids.thoughts.seedsAgain));
    expect(filed.data).toMatchObject({ heading: 'Original thought', filedUnder: { id: ids.items.tomatoSeeds } });
  });

  it('gives all of a long history, the newest edit first and the capture last', async () => {
    const synced = await createSyncedWorld();
    try {
      const { runtime, server } = synced;
      // Made on another device, and sent here by the server: that many changes waiting to be sent from here would only slow the test.
      const { id } = captureThought(server.db, { actor: 'user', now: server.now() }, { text: 'wording 0', matchLimit: 0 }).thought;
      for (let i = 1; i <= 510; i++) server.runDirect('editThought', { thoughtId: id, text: `wording ${i}` });
      await synced.settle();
      const view = await renderView(runtime, () => useThoughtView(id));
      expect(view.data.history).toHaveLength(511);
      expect(view.data.history[0]?.wording).toMatchObject([{ before: 'wording 509', after: 'wording 510' }]);
      expect(view.data.history.at(-1)?.label).toBe('Captured a thought');
      // When it was erased is among its newest events, here and in the Inbox.
      await view.act((actions) => actions.scrub(id));
      expect(view.data.thought).toMatchObject({ scrubbed: true });
      expect(view.data.thought.scrubbedAt).not.toBeNull();
      const inbox = await renderView(runtime, () => useInboxView());
      await inbox.until((data) => data.thoughts[0]?.scrubbedAt != null);
    } finally {
      synced.close();
    }
  });

  it('tells a selected node from a selected thought', async () => {
    const { ids } = world;
    const kind = (selected: string | null) => renderHook(() => usePanelKind(selected), { wrapper: providers(world.runtime) });
    expect(kind(null).result.current).toBe('none');
    const item = kind(ids.items.brake);
    await waitFor(() => expect(item.result.current).toBe('node'));
    const thought = kind(ids.thoughts.bikeBell);
    await waitFor(() => expect(thought.result.current).toBe('thought'));
    const nothing = kind('01HZZZZZZZZZZZZZZZZZZZZZZZ');
    await waitFor(() => expect(nothing.result.current).toBe('missing'));
  });

  it('gives the confirm step each place by what it is, with the secret masked in its name', async () => {
    const { ids, runtime } = world;
    const { thought } = made(await runtime.run('captureThought', { text: 'correct-horse-battery', matchLimit: 0 }));
    const item = made(await runtime.run('resolveAsNew', { thoughtId: thought.id, as: { kind: 'item', topicId: ids.topics.tools, title: 'Shed lock code correct-horse-battery' } })).node;
    await runtime.run('editNode', { nodeId: item.id, body: 'The code is correct-horse-battery for now.' });
    const view = await renderView(runtime, () => useScrubView(thought.id));
    expect(view.data.canErase).toBe(true);
    expect(view.data.places.map((place) => [place.kind, place.label, place.maskedWhere])).toEqual(
      expect.arrayContaining([
        ['node_title', 'Title', 'Shed lock code •••'],
        ['node_body', 'Notes', 'Shed lock code •••'],
      ]),
    );
    // Nothing shown beside a choice repeats the secret.
    expect(view.data.places.every((place) => place.maskedWhere === null || !place.maskedWhere.includes('correct-horse-battery'))).toBe(true);
    await view.act((actions) => actions.scrub(thought.id, view.data.places.map((place) => place.ref)));
    await view.until((data) => !data.canErase);
    expect(maskSecret('a b a', 'a')).toBe('••• b •••');
    expect(maskSecret(null, 'a')).toBeNull();
    expect(maskSecret('kept', '')).toBe('kept');
  });
});

describe('routines, deadlines, and overdue', () => {
  it('shows a routine\'s rhythm and last completion, logs today once, and backdates', async () => {
    const { ids, runtime } = world;
    const logged = made(await runtime.run('createItem', { topicId: ids.topics.maintenance, title: 'Check tire pressure', itemType: 'routine' }));
    const view = await renderView(runtime, () => useDetailView(logged.id));
    expect(view.data.routine).toMatchObject({ rhythm: { value: null, label: 'No rhythm set' }, lastDone: null, doneToday: false });
    expect(view.data.routine?.rhythmChoices.map((choice) => choice.label)).toEqual(['Daily', 'Weekly', 'Every two weeks', 'Monthly', 'Every six months', 'Yearly']);
    expect(view.data.stateLabel).toBe('Open');
    await view.act((actions) => actions.setRhythm(logged.id, 'every-two-weeks'));
    expect(view.data.routine?.rhythm).toEqual({ value: 'every-two-weeks', label: 'Every two weeks' });
    expect(view.data.routine?.rhythmChoices.find((choice) => choice.current)?.value).toBe('every-two-weeks');
    // The rhythm has its own control: it is not among the plain fields.
    expect(view.data.fields).toEqual([]);

    await view.act((actions) => actions.logRoutine(logged.id, '2027-03-03'));
    expect(view.data.routine).toMatchObject({ doneToday: false, lastDone: { day: { date: '2027-03-03' } }, latestLogDay: TODAY });
    const early = await view.act((actions) => actions.logRoutine(logged.id, addDays(TODAY, 1)));
    expect(early.ok ? '' : refusalText(early.error)).toBe('That day hasn’t come yet. Choose today or an earlier one.');
    await view.act((actions) => actions.logRoutine(logged.id));
    expect(view.data.routine).toMatchObject({ doneToday: true, lastDone: { day: { date: TODAY } } });
    // It stays open: a routine is never finished.
    expect(view.data.row).toMatchObject({ done: false, doable: true });

    const byType = await renderView(runtime, () => useByTypeView('routine'));
    await byType.until((data) => data.rows.every((row) => row.routine !== null));
    expect(byType.data.rows.map((row) => [row.title, row.rhythm?.label, row.routine?.doneToday])).toEqual(
      expect.arrayContaining([
        ['Check tire pressure', 'Every two weeks', true],
        ['Oil the chain', 'No rhythm set', true],
      ]),
    );
  });

  it('says when a routine is next due, moves it on when it is logged, and marks it on the timeline', async () => {
    const { ids, runtime } = world;
    const view = await renderView(runtime, () => useDetailView(ids.items.oilChain));
    expect(view.data.routine?.nextDue).toEqual({ date: null, overdue: false, step: null });
    await view.act((actions) => actions.setRhythm(ids.items.oilChain, 'weekly'));
    await view.act((actions) => actions.setDeadline(ids.items.oilChain, '2027-03-05'));
    expect(view.data.routine?.nextDue).toMatchObject({ date: { date: '2027-03-05' }, overdue: true, step: { unit: 'day', count: 7 } });
    const timeline = await renderView(runtime, () => useTimelineView(rangeAround(TODAY)));
    const bike = timeline.data.groups.find((group) => group.area.id === ids.areas.bike);
    expect(bike?.deadlines.map((mark) => [mark.row.id, mark.date.date, mark.overdue])).toContainEqual([ids.items.oilChain, '2027-03-05', true]);
    await view.act((actions) => actions.logRoutine(ids.items.oilChain));
    await view.until((data) => data.routine?.nextDue.overdue === false);
    expect(view.data.routine?.nextDue.date?.date).toBe(addDays(TODAY, 7));
    expect(view.data.row.nextDue).toEqual(view.data.routine?.nextDue);
    await view.act((actions) => actions.setDeadline(ids.items.oilChain, null));
    expect(view.data.row.nextDue).toMatchObject({ date: null, overdue: false });
    // Nothing else has one.
    expect((await renderView(runtime, () => useDetailView(ids.items.brake))).data.row.nextDue).toBeNull();
  });

  it('lists the routines on Do next, the soonest due first and those without a date last, to be logged there', async () => {
    const { ids, runtime } = world;
    const make = async (title: string, deadline: string | null): Promise<string> => {
      const { id } = made(await runtime.run('createItem', { topicId: ids.topics.maintenance, title, itemType: 'routine', fields: { rhythm: 'weekly' } }));
      if (deadline !== null) await runtime.run('setDeadline', { nodeId: id, deadline });
      return id;
    };
    await make('Air the shed', '2027-04-01');
    const sweep = await make('Sweep the path', '2027-03-05');
    await runtime.run('archiveNode', { nodeId: await make('Wind the clock', '2027-03-01') });
    await runtime.run('trashNode', { nodeId: await make('Feed the birds', '2027-03-01') });
    const view = await renderView(runtime, () => useDoNextView());
    expect(titles(view.data.routines)).toEqual(['Sweep the path', 'Air the shed', 'Oil the chain']);
    expect(view.data.routines[0]).toMatchObject({ rhythm: { label: 'Weekly' }, nextDue: { date: { date: '2027-03-05' }, overdue: true }, routine: { lastDone: null, doneToday: false } });
    await view.act((actions) => actions.logRoutine(sweep));
    await view.until((data) => data.routines.some((row) => row.id === sweep && row.routine?.doneToday === true));
    expect(view.data.routines.find((row) => row.id === sweep)?.nextDue?.date?.date).toBe(addDays(TODAY, 7));
  });

  it('offers a routine once something was done again three times, and makes it one or keeps the task', async () => {
    const { ids, runtime } = world;
    let last = ids.items.compost;
    for (let round = 0; round < 3; round++) {
      // Each occurrence is made a minute after the one before, so core can tell which is the newest.
      world.now = new Date(world.now.getTime() + 60_000);
      const again = made(await runtime.run('doAgain', { nodeId: last }));
      last = again.node.id;
      if (round < 2) await runtime.run('markDone', { nodeId: last });
    }
    await runtime.run('markDone', { nodeId: last, doneAt: '2027-03-09T10:00:00.000Z' });
    const next = await renderView(runtime, () => useDoNextView());
    expect(next.data.routineOffers.map((offer) => [offer.row.id, offer.times])).toEqual([[last, 3]]);

    const view = await renderView(runtime, () => useDetailView(last));
    expect(view.data.routineOffer).toEqual({ times: 3 });
    // "Keep as task" is remembered on this device, for this item.
    act(() => view.actions.keepAsTask(last));
    await view.until((data) => data.routineOffer === null);
    await next.until((data) => data.routineOffers.length === 0);
    expect(JSON.parse(stored.get('atlas.routine.declined') ?? '[]')).toEqual([last]);

    // "Make routine": a weekly routine whose first log entry is the finish it had. One undo.
    const becameRoutine = await view.act((actions) => actions.makeRoutine(last));
    expect(becameRoutine.ok).toBe(true);
    expect(view.data.row).toMatchObject({ itemType: 'routine', done: false });
    expect(view.data.routine).toMatchObject({ rhythm: { value: 'weekly', label: 'Weekly' }, lastDone: { day: { date: '2027-03-09' } }, doneToday: false });
    expect(runtime.undoable.get()).toMatchObject({ kind: 'batch', summary: 'Make a routine' });
    await act(async () => {
      await runtime.undoLast();
    });
    await view.until((data) => data.row.itemType === 'task');
    expect(view.data.row.done).toBe(true);
  });

  it('lists what is past its deadline apart from what slipped', async () => {
    const { ids, runtime } = world;
    await runtime.run('setDeadline', { nodeId: ids.items.trainForRide, deadline: '2027-03-01' });
    const view = await renderView(runtime, () => useDoNextView());
    expect(view.data.overdue.map((row) => [row.title, row.deadline?.overdue, row.flags.overdue])).toEqual([['Train for the charity ride', true, true]]);
    expect(titles(view.data.candidates.slipped)).toEqual(['Buy a hose splitter']);
    // A deadline can stand alone, and clearing it empties the section.
    await view.act((actions) => actions.setDeadline(ids.items.trainForRide, null));
    await view.until((data) => data.overdue.length === 0);
  });
});

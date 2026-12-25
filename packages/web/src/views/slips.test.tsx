// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { providers, renderView } from '../test/render.js';
import { createWorld, type World } from '../test/world.js';
import { linkAddressProblem, useDetailView } from './detail.js';
import { usePeriodActions } from './periods.js';
import { useDoNextView } from './do-next.js';
import { rangeAround, useTimelineView } from './timeline.js';
import { useInboxView, useThoughtView } from './thoughts.js';

let world: World;
beforeEach(() => {
  world = createWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});
const node = async (nodeId: string) => (await world.facade.read('getNode', { nodeId })).node;

describe('every way of scheduling a slipped thing counts its slip', () => {
  const detail = () => renderView(world.runtime, () => useDetailView(world.ids.items.hoseSplitter));

  it('a window, a single date, someday, and clear', async () => {
    const id = world.ids.items.hoseSplitter;
    for (const [window, after] of [
      [{ kind: 'week', start: '2027-03-15' }, { windowKind: 'week', windowStart: '2027-03-15' }],
      [{ kind: 'day', date: '2027-03-22' }, { windowKind: 'day', windowStart: '2027-03-22' }],
      [{ kind: 'someday' }, { windowKind: 'someday' }],
      [null, { windowKind: null }],
    ] as const) {
      const view = await detail();
      expect((await view.act((actions) => actions.schedule(id, window))).ok).toBe(true);
      expect(await node(id)).toMatchObject({ ...after, slipped: false, slipCount: 1 });
      // One undo takes back the window and the count together, also when it took two operations.
      await view.act(() => world.runtime.undoLast());
      expect(await node(id)).toMatchObject({ windowKind: 'day', slipped: true, slipCount: 0 });
      view.rendered.unmount();
    }
  });

  it('the shorthands, a new period, a selection, and a drag on the timeline', async () => {
    const id = world.ids.items.hoseSplitter;
    const view = await detail();
    const back = () => view.act(() => world.runtime.undoLast());
    await view.act((actions) => actions.setSingleDate(id, '2027-03-22'));
    expect(await node(id)).toMatchObject({ windowStart: '2027-03-22', slipCount: 1 });
    await back();
    await view.act((actions) => actions.clearWindow(id));
    expect(await node(id)).toMatchObject({ windowKind: null, slipCount: 1 });
    await back();
    const periods = renderHook(() => usePeriodActions(), { wrapper: providers(world.runtime) }).result.current;
    await view.act(() => periods.createAndSelect(id, { title: 'Day off', startDate: '2027-04-01', endDate: '2027-04-02' }));
    expect(await node(id)).toMatchObject({ windowKind: 'period', slipCount: 1 });
    await back();
    await view.act((actions) => actions.scheduleMany([id, world.ids.items.mowerBlade], { kind: 'week', start: '2027-03-15' }));
    expect(await node(id)).toMatchObject({ windowKind: 'week', slipCount: 1 });
    expect(await node(world.ids.items.mowerBlade)).toMatchObject({ windowKind: 'week', slipCount: 0 });
    await back();
    const range = rangeAround('2027-03-10');
    const timeline = await renderView(world.runtime, () => useTimelineView(range));
    await timeline.act((actions) => actions.drop([id], { onto: 'day', date: '2027-03-22' }));
    expect(await node(id)).toMatchObject({ windowStart: '2027-03-22', slipCount: 1 });
  });

  it('counts nothing for a thing that has not slipped', async () => {
    const id = world.ids.items.raisedBed;
    const view = await renderView(world.runtime, () => useDetailView(id));
    await view.act((actions) => actions.schedule(id, { kind: 'week', start: '2027-03-15' }));
    await view.act((actions) => actions.schedule(id, null));
    expect(await node(id)).toMatchObject({ windowKind: null, slipCount: 0 });
  });
});

it('says what is wrong with a link’s address', () => {
  expect(linkAddressProblem('url', 'https://example.com/a')).toBeNull();
  expect(linkAddressProblem('folder', '/srv/someone/bike')).toBeNull();
  for (const address of ['', 'https://', 'ftp://example.com', 'javascript:alert(1)']) expect(linkAddressProblem('url', address)).toMatch(/http/);
  for (const address of ['', '/', 'bike/photos']) expect(linkAddressProblem('folder', address)).toMatch(/full path/);
});

it('names what a row is private through, outermost first', async () => {
  const { ids, runtime } = world;
  const label = async () => {
    const view = await renderView(runtime, () => useDoNextView());
    await view.until((data) => data.entries.length > 0);
    const entry = view.data.entries.find((one) => one.id === ids.items.raisedBed)!;
    view.rendered.unmount();
    return entry.privateLabel;
  };
  expect(await label()).toBeNull();
  await runtime.run('editNode', { nodeId: ids.items.raisedBed, privacy: 'none' });
  expect(await label()).toBe('Private');
  await runtime.run('editNode', { nodeId: ids.items.raisedBed, privacy: null });
  await runtime.run('editNode', { nodeId: ids.topics.planting, privacy: 'none' });
  expect(await label()).toBe('Private through Spring planting');
  await runtime.run('editNode', { nodeId: ids.areas.garden, privacy: 'none' });
  expect(await label()).toBe('Private through Garden');
});

it('says when a thought’s text was erased, on its item, on its own panel, and in the Inbox', async () => {
  const { ids, runtime } = world;
  const [first] = (await world.facade.read('getNode', { nodeId: ids.items.hoseSplitter })).thoughts;
  await runtime.run('scrubThought', { thoughtId: first!.id, also: [] });
  await runtime.run('scrubThought', { thoughtId: ids.thoughts.bikeBell, also: [] });
  const item = await renderView(runtime, () => useDetailView(ids.items.hoseSplitter));
  expect(item.data.thoughts[0]).toMatchObject({ scrubbed: true, scrubbedAt: { at: world.now.toISOString() } });
  expect(item.data.thoughts[1]).toMatchObject({ scrubbed: false, scrubbedAt: null });
  const own = await renderView(runtime, () => useThoughtView(ids.thoughts.bikeBell));
  expect(own.data.thought.scrubbedAt?.at).toBe(world.now.toISOString());
  const inbox = await renderView(runtime, () => useInboxView());
  const erased = await inbox.until((data) => data.thoughts.some((one) => one.scrubbedAt !== null));
  expect(erased.thoughts.filter((one) => one.scrubbedAt !== null).map((one) => one.id)).toEqual([ids.thoughts.bikeBell]);
});

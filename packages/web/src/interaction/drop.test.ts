import type { NodeView } from '@atlas/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, TODAY, type World } from '../test/world.js';
import {
  planListDrop,
  planListStep,
  planTimelineDrop,
  planTreeDrop,
  planTreeReparent,
  planTreeStep,
  planWindowShift,
  planWindowStep,
  type DropPlan,
  type TreeNodeRef,
  type WindowRef,
} from './drop.js';

const item = (id: string, parentId: string): TreeNodeRef => ({ id, kind: 'item', parentId });
const topic = (id: string, parentId: string): TreeNodeRef => ({ id, kind: 'topic', parentId });
const area = (id: string): TreeNodeRef => ({ id, kind: 'area', parentId: null });
const calls = (plan: DropPlan): unknown => (plan.ok ? plan.calls : plan.reason);

describe('a drop in the tree', () => {
  it('reorders among siblings', () => {
    expect(calls(planTreeDrop([item('a', 't1')], { at: 'before', node: item('b', 't1') }))).toEqual([{ name: 'reorderNode', input: { nodeId: 'a', place: { before: 'b' } } }]);
    expect(calls(planTreeDrop([item('a', 't1')], { at: 'after', node: item('b', 't1') }))).toEqual([{ name: 'reorderNode', input: { nodeId: 'a', place: { after: 'b' } } }]);
  });

  it('moves to another topic when dropped beside a row there', () => {
    expect(calls(planTreeDrop([item('a', 't1')], { at: 'after', node: item('z', 't2') }))).toEqual([
      { name: 'moveNode', input: { nodeId: 'a', parentId: 't2', place: { after: 'z' } } },
    ]);
  });

  it('moves an item into a topic and a topic into an area', () => {
    expect(calls(planTreeDrop([item('a', 't1')], { at: 'inside', node: topic('t2', 'A') }))).toEqual([{ name: 'moveNode', input: { nodeId: 'a', parentId: 't2', place: 'end' } }]);
    expect(calls(planTreeDrop([topic('t1', 'A')], { at: 'inside', node: area('B'), end: 'start' }))).toEqual([{ name: 'moveNode', input: { nodeId: 't1', parentId: 'B', place: 'start' } }]);
  });

  it('keeps several dragged rows in their order', () => {
    const dragged = [item('a', 't1'), item('b', 't1'), item('c', 't1')];
    expect(calls(planTreeDrop(dragged, { at: 'after', node: item('z', 't1') }))).toEqual([
      { name: 'reorderNode', input: { nodeId: 'a', place: { after: 'z' } } },
      { name: 'reorderNode', input: { nodeId: 'b', place: { after: 'a' } } },
      { name: 'reorderNode', input: { nodeId: 'c', place: { after: 'b' } } },
    ]);
    expect(calls(planTreeDrop(dragged, { at: 'inside', node: topic('t2', 'A'), end: 'start' }))).toEqual([
      { name: 'moveNode', input: { nodeId: 'c', parentId: 't2', place: 'start' } },
      { name: 'moveNode', input: { nodeId: 'b', parentId: 't2', place: 'start' } },
      { name: 'moveNode', input: { nodeId: 'a', parentId: 't2', place: 'start' } },
    ]);
  });

  it('offers nothing where the level is wrong, and says an item on an area needs a topic', () => {
    expect(planTreeDrop([], { at: 'inside', node: area('A') })).toEqual({ ok: false, reason: 'nothing_dragged' });
    expect(planTreeDrop([item('a', 't1'), topic('t2', 'A')], { at: 'inside', node: area('A') })).toEqual({ ok: false, reason: 'mixed_levels' });
    expect(planTreeDrop([item('a', 't1')], { at: 'inside', node: area('A') })).toEqual({ ok: false, reason: 'needs_topic', areaId: 'A' });
    expect(calls(planTreeDrop([topic('t1', 'A')], { at: 'inside', node: topic('t2', 'A') }))).toBe('wrong_level');
    expect(calls(planTreeDrop([area('A')], { at: 'inside', node: area('B') }))).toBe('wrong_level');
    expect(calls(planTreeDrop([item('a', 't1')], { at: 'before', node: topic('t2', 'A') }))).toBe('wrong_level');
    expect(calls(planTreeDrop([item('a', 't1')], { at: 'before', node: item('a', 't1') }))).toBe('same_place');
    expect(calls(planTreeDrop([item('a', 't1')], { at: 'inside', node: topic('t1', 'A') }))).toBe('same_place');
  });

  it('the keyboard steps a row one place, or to an end', () => {
    const order = ['a', 'b', 'c'];
    expect(calls(planTreeStep(item('b', 't'), order, 'up'))).toEqual([{ name: 'reorderNode', input: { nodeId: 'b', place: { before: 'a' } } }]);
    expect(calls(planTreeStep(item('b', 't'), order, 'down'))).toEqual([{ name: 'reorderNode', input: { nodeId: 'b', place: { after: 'c' } } }]);
    expect(calls(planTreeStep(item('c', 't'), order, 'first'))).toEqual([{ name: 'reorderNode', input: { nodeId: 'c', place: 'start' } }]);
    expect(calls(planTreeStep(item('a', 't'), order, 'up'))).toBe('same_place');
    expect(calls(planTreeStep(item('c', 't'), order, 'last'))).toBe('same_place');
  });

  it('the keyboard moves a row to the parent before or after its own', () => {
    const parents = ['t1', 't2', 't3'];
    expect(calls(planTreeReparent(item('a', 't2'), parents, 'next'))).toEqual([{ name: 'moveNode', input: { nodeId: 'a', parentId: 't3', place: 'start' } }]);
    expect(calls(planTreeReparent(item('a', 't2'), parents, 'previous'))).toEqual([{ name: 'moveNode', input: { nodeId: 'a', parentId: 't1', place: 'end' } }]);
    expect(calls(planTreeReparent(item('a', 't3'), parents, 'next'))).toBe('same_place');
    expect(calls(planTreeReparent(area('A'), parents, 'next'))).toBe('wrong_level');
  });
});

describe('a drop that moves nothing', () => {
  it('is no drop in the tree: no operation, so no empty change and no undo slot taken', () => {
    const order = ['a', 'b', 'c', 'd'];
    // After the row above it, before the row below it.
    expect(calls(planTreeDrop([item('b', 't1')], { at: 'after', node: item('a', 't1') }, order))).toBe('same_place');
    expect(calls(planTreeDrop([item('b', 't1')], { at: 'before', node: item('c', 't1') }, order))).toBe('same_place');
    // Two neighbours dragged together to where they are.
    expect(calls(planTreeDrop([item('b', 't1'), item('c', 't1')], { at: 'after', node: item('a', 't1') }, order))).toBe('same_place');
    expect(calls(planTreeDrop([item('b', 't1'), item('c', 't1')], { at: 'before', node: item('d', 't1') }, order))).toBe('same_place');
    // A real move is still planned.
    expect(calls(planTreeDrop([item('b', 't1')], { at: 'after', node: item('c', 't1') }, order))).toEqual([{ name: 'reorderNode', input: { nodeId: 'b', place: { after: 'c' } } }]);
    // Two rows that are not neighbours do move: they come together.
    expect(calls(planTreeDrop([item('a', 't1'), item('c', 't1')], { at: 'before', node: item('d', 't1') }, order))).not.toBe('same_place');
    // From another parent, the same target is a move.
    expect(calls(planTreeDrop([item('x', 't2')], { at: 'after', node: item('a', 't1') }, order))).not.toBe('same_place');
  });

  it('is no drop in a list', () => {
    expect(calls(planListDrop('L', 'b', { at: 'after', nodeId: 'a' }, ['a', 'b', 'c']))).toBe('same_place');
    expect(calls(planListDrop('L', 'b', { at: 'before', nodeId: 'c' }, ['a', 'b', 'c']))).toBe('same_place');
    expect(calls(planListDrop('L', 'c', { at: 'before', nodeId: 'b' }, ['a', 'b', 'c']))).not.toBe('same_place');
  });
});

describe('a drop in a list', () => {
  it('reorders an entry', () => {
    expect(calls(planListDrop('L', 'a', { at: 'before', nodeId: 'b' }))).toEqual([{ name: 'reorderListEntry', input: { listId: 'L', nodeId: 'a', place: { before: 'b' } } }]);
    expect(calls(planListDrop('L', 'a', { at: 'after', nodeId: 'a' }))).toBe('same_place');
    expect(calls(planListStep('L', 'a', ['a', 'b'], 'down'))).toEqual([{ name: 'reorderListEntry', input: { listId: 'L', nodeId: 'a', place: { after: 'b' } } }]);
  });

  it('offers no plan for a checklist: the screens show and change no steps', async () => {
    const offered = Object.keys(await import('./drop.js'));
    expect(offered.filter((name) => /step/i.test(name) && !/^plan(Tree|List|Window)Step$/.test(name))).toEqual([]);
  });
});

describe('a drop on the timeline', () => {
  it('gives the window the place means', () => {
    // 2027-03-10 is a Wednesday.
    expect(calls(planTimelineDrop(['a'], { onto: 'day', date: '2027-03-10' }))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'day', date: '2027-03-10' } } }]);
    expect(calls(planTimelineDrop(['a'], { onto: 'week', date: '2027-03-10' }))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'week', start: '2027-03-08' } } }]);
    expect(calls(planTimelineDrop(['a'], { onto: 'week', date: '2027-03-10', startsOn: 0 }))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'week', start: '2027-03-07' } } }]);
    expect(calls(planTimelineDrop(['a'], { onto: 'month', date: '2027-03-31' }))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'month', month: '2027-03' } } }]);
    expect(calls(planTimelineDrop(['a'], { onto: 'period', periodId: 'P' }))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'period', periodId: 'P' } } }]);
    expect(calls(planTimelineDrop(['a'], { onto: 'someday' }))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'someday' } } }]);
    expect(calls(planTimelineDrop(['a'], { onto: 'unscheduled' }))).toEqual([{ name: 'clearWindow', input: { nodeId: 'a' } }]);
    expect(calls(planTimelineDrop(['a'], { onto: 'deadline', date: null }))).toEqual([{ name: 'setDeadline', input: { nodeId: 'a', deadline: null } }]);
    expect(calls(planTimelineDrop([], { onto: 'someday' }))).toBe('nothing_dragged');
  });

  it('schedules several at once', () => {
    const plan = planTimelineDrop(['a', 'b'], { onto: 'someday' });
    expect(plan.ok && plan.calls).toHaveLength(2);
  });

  const ref = (windowKind: NodeView['windowKind'], windowStart: string | null, inherited = false): WindowRef => ({
    id: 'a',
    windowKind,
    windowStart,
    inheritedWindow: inherited ? ({} as NonNullable<NodeView['inheritedWindow']>) : null,
  });

  it('moves a bar and keeps its kind', () => {
    expect(calls(planWindowShift(ref('day', '2027-03-10'), 3))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'day', date: '2027-03-13' } } }]);
    expect(calls(planWindowShift(ref('week', '2027-03-08'), -7))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'week', start: '2027-03-01' } } }]);
    expect(calls(planWindowShift(ref('month', '2027-03-01'), 40))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'month', month: '2027-04' } } }]);
    expect(calls(planWindowShift(ref('month', '2027-03-01'), 10))).toBe('same_place');
    expect(calls(planWindowShift(ref('day', '2027-03-10'), 0))).toBe('same_place');
  });

  it('steps a window by its own unit', () => {
    expect(calls(planWindowStep(ref('day', '2027-03-10'), 'later'))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'day', date: '2027-03-11' } } }]);
    expect(calls(planWindowStep(ref('week', '2027-03-08'), 'earlier'))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'week', start: '2027-03-01' } } }]);
    expect(calls(planWindowStep(ref('month', '2027-12-01'), 'later'))).toEqual([{ name: 'setWindow', input: { nodeId: 'a', window: { kind: 'month', month: '2028-01' } } }]);
  });

  it('says why a window cannot be dragged', () => {
    expect(calls(planWindowShift(ref('period', '2027-03-01'), 1))).toBe('follows_period');
    expect(calls(planWindowShift(ref('relative', '2027-03-01'), 1))).toBe('follows_date');
    expect(calls(planWindowShift(ref('someday', null), 1))).toBe('no_window');
    expect(calls(planWindowShift(ref(null, null), 1))).toBe('no_window');
    expect(calls(planWindowStep(ref(null, null, true), 'later'))).toBe('inherited');
  });
});

describe('the plans, run on a real copy', () => {
  let world: World;
  beforeEach(() => {
    world = createWorld();
  });
  afterEach(() => world.close());

  const node = async (nodeId: string): Promise<NodeView> => (await world.facade.read('getNode', { nodeId })).node;
  const runPlan = async (plan: DropPlan): Promise<void> => {
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    for (const call of plan.calls) {
      const outcome = await world.runtime.runCall(call);
      expect(outcome.ok, outcome.ok ? '' : outcome.error.message).toBe(true);
    }
  };
  const itemsOf = async (areaId: string, topicId: string): Promise<string[]> =>
    (await world.facade.read('getAreaTree', { areaId })).topics.find((entry) => entry.topic.id === topicId)?.items.map((entry) => entry.node.id) ?? [];

  it('reorders three rows dragged together', async () => {
    const { ids } = world;
    const before = await itemsOf(ids.areas.bike, ids.topics.maintenance);
    expect(before.slice(0, 3)).toEqual([ids.items.rearTire, ids.items.oilChain, ids.items.brake]);
    const last = await node(before[before.length - 1] ?? '');
    await runPlan(planTreeDrop([await node(ids.items.rearTire), await node(ids.items.oilChain)], { at: 'after', node: last }));
    const after = await itemsOf(ids.areas.bike, ids.topics.maintenance);
    expect(after.slice(-2)).toEqual([ids.items.rearTire, ids.items.oilChain]);
    expect([...after].sort()).toEqual([...before].sort());
  });

  it('moves an item to another topic beside a row, and a topic to another area', async () => {
    const { ids } = world;
    await runPlan(planTreeDrop([await node(ids.items.hoseSplitter)], { at: 'before', node: await node(ids.items.riverLoop) }));
    expect((await itemsOf(ids.areas.bike, ids.topics.rides))[0]).toBe(ids.items.hoseSplitter);
    await runPlan(planTreeDrop([await node(ids.topics.tools)], { at: 'inside', node: await node(ids.areas.bike) }));
    expect((await node(ids.topics.tools)).parentId).toBe(ids.areas.bike);
    expect((await node(ids.items.shears)).areaId).toBe(ids.areas.bike);
  });

  it('schedules by drop, and moves the bar', async () => {
    const { ids } = world;
    await runPlan(planTimelineDrop([ids.items.brake], { onto: 'week', date: TODAY }));
    const scheduled = await node(ids.items.brake);
    expect([scheduled.windowKind, scheduled.windowStart]).toEqual(['week', '2027-03-08']);
    await runPlan(planWindowStep(scheduled, 'later'));
    expect((await node(ids.items.brake)).windowStart).toBe('2027-03-15');
    await runPlan(planWindowShift(await node(ids.items.brake), 14));
    expect((await node(ids.items.brake)).windowStart).toBe('2027-03-29');
    await runPlan(planTimelineDrop([ids.items.brake], { onto: 'period', periodId: ids.periods.summer }));
    expect(planWindowShift(await node(ids.items.brake), 1)).toEqual({ ok: false, reason: 'follows_period' });
    // An item with no window of its own inside a project topic takes the topic's.
    expect(planWindowStep(await node(ids.items.tomatoSeeds), 'later')).toEqual({ ok: false, reason: 'inherited' });
    await runPlan(planTimelineDrop([ids.items.brake], { onto: 'unscheduled' }));
    expect((await node(ids.items.brake)).windowKind).toBeNull();
  });

  it('reorders Do next', async () => {
    const { ids, facade } = world;
    const doNext = await facade.read('getDoNext');
    const order = doNext.entries.map((entry) => entry.node.id);
    expect(order).toEqual([ids.items.raisedBed, ids.items.rearTire]);
    await runPlan(planListStep(doNext.list.id, ids.items.rearTire, order, 'up'));
    expect((await facade.read('getDoNext')).entries.map((entry) => entry.node.id)).toEqual([ids.items.rearTire, ids.items.raisedBed]);
  });
});

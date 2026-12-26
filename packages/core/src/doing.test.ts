import { describe, expect, test } from 'vitest';
import { logRoutine, markDone, reopen, setWaiting } from './doing.js';
import { listEvents } from './events.js';
import { buildFixture, ruleCode, UNKNOWN_ID } from './fixtures.js';
import { addLink, linkRelated, removeLink } from './links.js';
import { addToDoNext } from './lists.js';
import { addStep } from './made-before.js';
import { getAreaTree, getDoNext, getNode, getNodes, listByType } from './queries.js';
import { editStep, removeStep, reorderStep, restoreStep, tickStep } from './steps.js';
import { createItem, editNode } from './tree.js';
import { undoOperation } from './undo.js';

describe('steps', () => {
  test('add, edit, tick, untick, reorder, remove, restore', () => {
    const f = buildFixture();
    const id = f.items.refreshVarnish;
    const a = addStep(f.db, f.ctx, { itemId: id, title: 'Buy varnish' });
    const b = addStep(f.db, f.ctx, { itemId: id, title: 'Strip' });
    const c = addStep(f.db, f.ctx, { itemId: id, title: 'Refill', place: 'start' });
    const order = (): string[] => getNode(f.db, id).steps.map((step) => step.title);
    expect(order()).toEqual(['Refill', 'Buy varnish', 'Strip']);
    reorderStep(f.db, f.ctx, { stepId: c.id, place: { after: b.id } });
    expect(order()).toEqual(['Buy varnish', 'Strip', 'Refill']);
    expect(editStep(f.db, f.ctx, { stepId: a.id, title: 'Buy varnish and a brush' }).title).toBe('Buy varnish and a brush');
    expect(tickStep(f.db, f.ctx, { stepId: a.id }).doneAt).toBe('2025-07-19T15:00:00.000Z');
    expect(tickStep(f.db, f.ctx, { stepId: a.id, done: false }).doneAt).toBeNull();
    expect(removeStep(f.db, f.ctx, { stepId: b.id }).removedAt).not.toBeNull();
    expect(order()).toEqual(['Buy varnish and a brush', 'Refill']);
    expect(ruleCode(() => tickStep(f.db, f.ctx, { stepId: b.id }))).toBe('is_trashed');
    restoreStep(f.db, f.ctx, { stepId: b.id });
    expect(order()).toEqual(['Buy varnish and a brush', 'Strip', 'Refill']);
  });

  test('a step belongs to an item, never to a topic: no fourth level', () => {
    const f = buildFixture();
    expect(ruleCode(() => addStep(f.db, f.ctx, { itemId: f.topics.boatUpkeep, title: 'x' }))).toBe('wrong_kind');
    expect(ruleCode(() => editStep(f.db, f.ctx, { stepId: UNKNOWN_ID, title: 'x' }))).toBe('not_found');
  });
});

describe('done, reopen, waiting', () => {
  test('marking done sets the time and takes the item off Do next', () => {
    const f = buildFixture();
    addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    const { node } = markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(node).toMatchObject({ status: 'done', doneAt: '2025-07-19T15:00:00.000Z' });
    expect(getDoNext(f.db).entries).toEqual([]);
    expect(ruleCode(() => markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish }))).toBe('already_done');
  });

  test('reopen goes back to open', () => {
    const f = buildFixture();
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(reopen(f.db, f.ctx, { nodeId: f.items.refreshVarnish })).toMatchObject({ status: 'open', doneAt: null });
    expect(ruleCode(() => reopen(f.db, f.ctx, { nodeId: f.items.refreshVarnish }))).toBe('not_done');
  });

  test('waiting records who or what on, and reopen clears it', () => {
    const f = buildFixture();
    const waiting = setWaiting(f.db, f.ctx, { nodeId: f.items.plumber, waitingOn: 'the office to call back' });
    expect(waiting).toMatchObject({ status: 'waiting', fields: { waitingOn: 'the office to call back' } });
    expect(reopen(f.db, f.ctx, { nodeId: f.items.plumber })).toMatchObject({ status: 'open', fields: {} });
    markDone(f.db, f.ctx, { nodeId: f.items.plumber });
    expect(ruleCode(() => setWaiting(f.db, f.ctx, { nodeId: f.items.plumber }))).toBe('already_done');
  });

  test('something that is only kept cannot be done, reopened, or waiting', () => {
    const f = buildFixture();
    expect(ruleCode(() => markDone(f.db, f.ctx, { nodeId: f.items.prompterNotes }))).toBe('not_doable');
    expect(ruleCode(() => reopen(f.db, f.ctx, { nodeId: f.topics.boatUpkeep }))).toBe('not_doable');
    expect(ruleCode(() => setWaiting(f.db, f.ctx, { nodeId: f.areas.boat }))).toBe('not_doable');
  });

  test('finishing the last task of a project asks whether the project is finished', () => {
    const f = buildFixture();
    const second = createItem(f.db, f.ctx, { topicId: f.topics.stageBuild, title: 'Label the cables' });
    expect(markDone(f.db, f.ctx, { nodeId: f.items.hangCurtain }).projectMayBeFinished).toBeNull();
    expect(markDone(f.db, f.ctx, { nodeId: second.id }).projectMayBeFinished).toBe(f.topics.stageBuild);
    expect(getNode(f.db, f.topics.stageBuild).node.status).toBe('open');
    expect(markDone(f.db, f.ctx, { nodeId: f.topics.stageBuild }).node.status).toBe('done');
    expect(markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish }).projectMayBeFinished).toBeNull();
  });
});

describe('routines', () => {
  test('a routine is logged many times and stays open', () => {
    const f = buildFixture();
    addToDoNext(f.db, f.ctx, { nodeId: f.items.watering });
    logRoutine(f.db, f.ctx, { itemId: f.items.watering });
    logRoutine(f.db, f.at('2025-07-26T10:00:00Z'), { itemId: f.items.watering });
    const detail = getNode(f.db, f.items.watering);
    expect(detail.node.status).toBe('open');
    expect(detail.routineLog.map((entry) => entry.doneAt)).toEqual(['2025-07-26T10:00:00.000Z', '2025-07-19T15:00:00.000Z']);
    expect(getDoNext(f.db).entries).toEqual([]);
  });

  test("a routine's node carries when it was last done, in every read that returns it, and hides with the node", () => {
    const f = buildFixture();
    const inTree = (viewer?: 'agent') =>
      getAreaTree(f.db, f.areas.house, viewer ? { viewer } : {})
        .topics.flatMap((topic) => topic.items)
        .find((item) => item.node.id === f.items.watering)?.node;
    expect(getNode(f.db, f.items.watering).node.lastDoneAt).toBeNull();
    expect(inTree()?.lastDoneAt).toBeNull();

    logRoutine(f.db, f.ctx, { itemId: f.items.watering });
    expect(inTree()?.lastDoneAt).toBe('2025-07-19T15:00:00.000Z');
    // The newest by its date, whatever order the entries were written in.
    logRoutine(f.db, f.at('2025-07-26T10:00:00Z'), { itemId: f.items.watering });
    logRoutine(f.db, f.at('2025-07-27T10:00:00Z'), { itemId: f.items.watering, doneAt: '2025-07-21T08:00:00.000Z' });
    const detail = getNode(f.db, f.items.watering);
    expect(detail.node.lastDoneAt).toBe('2025-07-26T10:00:00.000Z');
    expect(detail.node.lastDoneAt).toBe(detail.routineLog[0]?.doneAt);
    expect(inTree()?.lastDoneAt).toBe('2025-07-26T10:00:00.000Z');
    expect(listByType(f.db, { itemType: 'routine' }).map((node) => [node.id, node.lastDoneAt])).toEqual([[f.items.watering, '2025-07-26T10:00:00.000Z']]);
    expect(getNodes(f.db, { ids: [f.items.watering] })[f.items.watering]?.lastDoneAt).toBe('2025-07-26T10:00:00.000Z');
    // An agent reads it while it may read the routine.
    expect(inTree('agent')?.lastDoneAt).toBe('2025-07-26T10:00:00.000Z');
    // Only a routine has one.
    expect(getNode(f.db, f.items.plumber).node.lastDoneAt).toBeNull();
    expect(getNode(f.db, f.areas.house).node.lastDoneAt).toBeNull();

    // Undoing the newest entry brings back the one before it.
    const newest = listEvents(f.db, { entity: 'routine_log' }).find((event) => (event.after as { done_at?: string } | null)?.done_at === '2025-07-26T10:00:00.000Z');
    undoOperation(f.db, f.ctx, newest!.opId);
    expect(getNode(f.db, f.items.watering).node.lastDoneAt).toBe('2025-07-21T08:00:00.000Z');

    // Hidden with the node: an agent gets neither the routine nor its date.
    editNode(f.db, f.ctx, { nodeId: f.items.watering, privacy: 'none' });
    expect(inTree('agent')).toBeUndefined();
    expect(ruleCode(() => getNode(f.db, f.items.watering, { viewer: 'agent' }))).toBe('not_found');
    expect(JSON.stringify(listByType(f.db, { itemType: 'routine' }, { viewer: 'agent' }))).not.toContain('2025-07-21');
    expect(getNodes(f.db, { ids: [f.items.watering] }, { viewer: 'agent' })).toEqual({});
    expect(inTree()?.lastDoneAt).toBe('2025-07-21T08:00:00.000Z');
  });

  test('a routine cannot be marked done, and a task cannot be logged', () => {
    const f = buildFixture();
    expect(ruleCode(() => markDone(f.db, f.ctx, { nodeId: f.items.watering }))).toBe('use_routine_log');
    expect(ruleCode(() => logRoutine(f.db, f.ctx, { itemId: f.items.refreshVarnish }))).toBe('wrong_type');
  });
});

describe('links', () => {
  test('add and remove a link to a URL, a thread, and a person', () => {
    const f = buildFixture();
    const person = createItem(f.db, f.ctx, { topicId: f.topics.stagecraft, title: 'Dana Okafor', itemType: 'person' });
    const url = addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://example.test/shop', label: 'The shop' });
    addLink(f.db, f.ctx, { fromNode: f.items.mendMarionette, toKind: 'thread', toRef: 'thread-42' });
    addLink(f.db, f.ctx, { fromNode: f.items.mendMarionette, toKind: 'person', toRef: person.id });
    expect(getNode(f.db, f.items.mendMarionette).links.outgoing.map((entry) => entry.link.toKind).sort()).toEqual(['person', 'thread']);
    expect(getNode(f.db, person.id).links.incoming.map((entry) => entry.source.id)).toEqual([f.items.mendMarionette]);
    removeLink(f.db, f.ctx, { linkId: url.id });
    expect(getNode(f.db, f.items.refreshVarnish).links.outgoing).toEqual([]);
    expect(ruleCode(() => removeLink(f.db, f.ctx, { linkId: url.id }))).toBe('not_found');
  });

  test('related is a node link in both directions', () => {
    const f = buildFixture();
    const [there, back] = linkRelated(f.db, f.ctx, { nodeId: f.items.refreshVarnish, otherId: f.items.fenderRopes });
    expect(there).toMatchObject({ fromNode: f.items.refreshVarnish, toKind: 'node', toRef: f.items.fenderRopes });
    expect(back).toMatchObject({ fromNode: f.items.fenderRopes, toKind: 'node', toRef: f.items.refreshVarnish });
  });

  test('refuses duplicates, self-links, missing targets, and a person link to a non-person', () => {
    const f = buildFixture();
    addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'node', toRef: f.items.fenderRopes });
    expect(ruleCode(() => addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'node', toRef: f.items.fenderRopes }))).toBe('duplicate');
    expect(ruleCode(() => addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'node', toRef: f.items.refreshVarnish }))).toBe('invalid_input');
    expect(ruleCode(() => addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'node', toRef: 'missing' }))).toBe('not_found');
    expect(ruleCode(() => addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'marker' as 'url', toRef: 'missing' }))).toBe('invalid_input');
    expect(ruleCode(() => addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'person', toRef: f.items.plumber }))).toBe('wrong_type');
  });
});

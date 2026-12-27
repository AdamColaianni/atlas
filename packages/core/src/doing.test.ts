import { describe, expect, test } from 'vitest';
import { logRoutine, markDone, reopen, setWaiting } from './doing.js';
import { listEvents, startBatch } from './events.js';
import { buildFixture, ruleCode, UNKNOWN_ID, type Fixture } from './fixtures.js';
import { addLink, linkRelated, removeLink } from './links.js';
import { addToDoNext } from './lists.js';
import { dateInTimeZone } from './dates.js';
import { addStep, asMadeBefore } from './made-before.js';
import { listVisibleEvents } from './privacy.js';
import { getAreaTree, getDoNext, getNode, getNodes, getTimeline, listByType, listOverdue } from './queries.js';
import { setSetting } from './settings.js';
import { editStep, removeStep, reorderStep, restoreStep, tickStep } from './steps.js';
import { setDeadline, setWindow } from './time.js';
import { changeItemType, createItem, editNode } from './tree.js';
import { undoBatch, undoOperation } from './undo.js';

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

describe("a routine's next due date", () => {
  /** The routine with a rhythm and a date, and what its date is after it is logged as done at each time given, in order. */
  function due(rhythm: string | null, deadline: string | null, ...doneAt: string[]): string | null {
    const f = buildFixture();
    if (rhythm !== null) editNode(f.db, f.ctx, { nodeId: f.items.watering, fields: { rhythm } });
    setDeadline(f.db, f.ctx, { nodeId: f.items.watering, deadline });
    for (const at of doneAt) logRoutine(f.db, f.ctx, { itemId: f.items.watering, doneAt: at });
    const { node, routineLog } = getNode(f.db, f.items.watering);
    expect(routineLog).toHaveLength(doneAt.length);
    return node.deadline;
  }

  /** The same routine, weekly unless said, to log by the day. */
  function routine(deadline: string, rhythm = 'weekly', timeZone = 'UTC'): Fixture {
    const f = buildFixture();
    setSetting(f.db, f.ctx, { key: 'timezone', value: timeZone });
    editNode(f.db, f.ctx, { nodeId: f.items.watering, fields: { rhythm } });
    setDeadline(f.db, f.ctx, { nodeId: f.items.watering, deadline });
    return f;
  }
  /** Its date after a log on the day `on`, for that day or an earlier one. */
  function dueAfter(f: Fixture, on: string, doneOn: string = on): string | null {
    logRoutine(f.db, f.at(`${on}T12:00:00.000Z`), { itemId: f.items.watering, doneAt: `${doneOn}T12:00:00.000Z` });
    return getNode(f.db, f.items.watering).node.deadline;
  }
  const opOf = (f: Fixture, id: string): string => listEvents(f.db, { entity: 'routine_log', entityId: id })[0]!.opId;

  test('a log for an earlier day never moves a date set by hand to an earlier one, and a log for today sets it', () => {
    const monthly = routine('2025-08-15', 'monthly');
    expect(dueAfter(monthly, '2025-07-19', '2025-06-10')).toBe('2025-08-15');

    const weekly = routine('2025-06-05');
    expect(dueAfter(weekly, '2025-06-01')).toBe('2025-06-08');
    setDeadline(weekly.db, weekly.ctx, { nodeId: weekly.items.watering, deadline: '2025-08-30' });
    expect(dueAfter(weekly, '2025-07-19', '2025-06-20')).toBe('2025-08-30');
    // Today counts, whatever the date was.
    expect(dueAfter(weekly, '2025-07-19')).toBe('2025-07-26');
    // Logged today already, and set by hand since: an earlier day still does not bring it back.
    setDeadline(weekly.db, weekly.ctx, { nodeId: weekly.items.watering, deadline: '2025-08-30' });
    expect(dueAfter(weekly, '2025-07-19', '2025-07-10')).toBe('2025-08-30');
    // A date that is behind the log catches up with it.
    setDeadline(weekly.db, weekly.ctx, { nodeId: weekly.items.watering, deadline: '2025-07-01' });
    expect(dueAfter(weekly, '2025-07-19', '2025-07-11')).toBe('2025-07-26');
  });

  test('a day that has not come is refused, in the time zone of the settings', () => {
    const f = routine('2025-07-15', 'weekly', 'America/Sao_Paulo');
    const itemId = f.items.watering;
    expect(ruleCode(() => logRoutine(f.db, f.ctx, { itemId, doneAt: '2052-07-19T12:00:00.000Z' }))).toBe('invalid_input');
    expect(ruleCode(() => logRoutine(f.db, f.ctx, { itemId, doneOn: '2025-07-20' }))).toBe('invalid_input');
    // Two in the morning of July 20 in UTC is still July 19 there.
    expect(ruleCode(() => logRoutine(f.db, f.ctx, { itemId, doneAt: '2025-07-20T04:00:00.000Z' }))).toBe('invalid_input');
    expect(getNode(f.db, itemId).routineLog).toEqual([]);
    logRoutine(f.db, f.ctx, { itemId, doneAt: '2025-07-20T02:00:00.000Z' });
    expect(getNode(f.db, itemId).node.deadline).toBe('2025-07-26');
  });

  test('an entry for a day to come, stored by an earlier version, decides nothing until that day', () => {
    const f = routine('2025-07-15');
    const id = f.items.watering;
    const now = { now: f.ctx.now };
    asMadeBefore(() => logRoutine(f.db, f.ctx, { itemId: id, doneAt: '2052-07-19T12:00:00.000Z' }));
    expect(getNode(f.db, id, now).routineLog).toHaveLength(1);
    expect(getNode(f.db, id, now).node).toMatchObject({ deadline: '2025-07-15', lastDoneAt: null });
    logRoutine(f.db, f.ctx, { itemId: id, doneOn: '2025-07-17' });
    expect(getNode(f.db, id, now).node).toMatchObject({ deadline: '2025-07-24', lastDoneAt: '2025-07-17T12:00:00.000Z' });
    expect(dueAfter(f, '2025-07-19')).toBe('2025-07-26');
    expect(listByType(f.db, { itemType: 'routine' }, now).map((node) => node.lastDoneAt)).toEqual(['2025-07-19T12:00:00.000Z']);
  });

  test.each([
    ['UTC', '2025-07-10T12:00:00.000Z'],
    ['Pacific/Auckland', '2025-07-10T00:00:00.000Z'],
    ['Pacific/Kiritimati', '2025-07-09T22:00:00.000Z'],
    ['Pacific/Pago_Pago', '2025-07-10T23:00:00.000Z'],
    ['Asia/Kathmandu', '2025-07-10T06:15:00.000Z'],
  ])('a day given alone is that day in %s, and is stored as its noon', (timeZone, stored) => {
    const f = routine('2025-07-01', 'weekly', timeZone);
    const id = f.items.watering;
    // An older server reads `doneAt`; here the day counts.
    const entry = logRoutine(f.db, f.ctx, { itemId: id, doneOn: '2025-07-10', doneAt: '2025-07-10T12:00:00.000Z' });
    expect(entry.doneAt).toBe(stored);
    const { node } = getNode(f.db, id);
    expect(node).toMatchObject({ deadline: '2025-07-17', lastDoneAt: stored });
    expect(dateInTimeZone(new Date(node.lastDoneAt!), timeZone)).toBe('2025-07-10');
    // Today given as a day is now, not a noon that may be still to come.
    const today = dateInTimeZone(f.ctx.now!, timeZone);
    expect(logRoutine(f.db, f.ctx, { itemId: id, doneOn: today }).doneAt).toBe('2025-07-19T15:00:00.000Z');
  });

  test('of two logs on one day the first is not undone before the second, and a batch undoes both', () => {
    const f = routine('2025-07-15');
    const itemId = f.items.watering;
    const [first, second] = [0, 1].map(() => logRoutine(f.db, f.ctx, { itemId }));
    expect(ruleCode(() => undoOperation(f.db, f.ctx, opOf(f, first!.id)))).toBe('undo_conflict');
    expect(getNode(f.db, itemId).node.deadline).toBe('2025-07-26');
    expect(getNode(f.db, itemId).routineLog).toHaveLength(2);
    undoOperation(f.db, f.ctx, opOf(f, second!.id));
    expect(getNode(f.db, itemId).node.deadline).toBe('2025-07-26');
    undoOperation(f.db, f.ctx, opOf(f, first!.id));
    expect(getNode(f.db, itemId).node.deadline).toBe('2025-07-15');

    const batch = startBatch(f.db, 'user', 'Twice', f.ctx.now);
    for (let n = 0; n < 2; n++) logRoutine(f.db, { ...f.ctx, batchId: batch.id }, { itemId });
    undoBatch(f.db, f.ctx, batch.id);
    expect(getNode(f.db, itemId)).toMatchObject({ node: { deadline: '2025-07-15' }, routineLog: [] });
  });

  test('logging moves it to the day it was done plus one step, for each rhythm', () => {
    const done = '2025-07-19T15:00:00.000Z';
    expect(due('daily', '2025-07-15', done)).toBe('2025-07-20');
    expect(due('weekly', '2025-07-15', done)).toBe('2025-07-26');
    expect(due('every-two-weeks', '2025-07-15', done)).toBe('2025-08-02');
    expect(due('monthly', '2025-07-15', done)).toBe('2025-08-19');
    expect(due('every-six-months', '2025-07-15', done)).toBe('2026-01-19');
    expect(due('yearly', '2025-07-15', done)).toBe('2026-07-19');
  });

  test('a month from a day the next month does not have is its last day', () => {
    expect(due('monthly', '2025-01-31', '2025-01-31T12:00:00.000Z')).toBe('2025-02-28');
    expect(due('monthly', '2024-01-31', '2024-01-30T12:00:00.000Z')).toBe('2024-02-29');
    expect(due('monthly', '2025-05-31', '2025-05-31T12:00:00.000Z')).toBe('2025-06-30');
    expect(due('monthly', '2024-12-31', '2024-12-31T12:00:00.000Z')).toBe('2025-01-31');
    expect(due('every-six-months', '2024-08-31', '2024-08-31T12:00:00.000Z')).toBe('2025-02-28');
    expect(due('every-six-months', '2023-08-31', '2023-08-31T12:00:00.000Z')).toBe('2024-02-29');
    expect(due('every-six-months', '2025-03-31', '2025-03-31T12:00:00.000Z')).toBe('2025-09-30');
    expect(due('yearly', '2024-02-29', '2024-02-29T12:00:00.000Z')).toBe('2025-02-28');
    // It follows the day it was done, so it does not come back to the 31st.
    const f = routine('2025-01-31', 'monthly');
    expect(dueAfter(f, '2025-01-31')).toBe('2025-02-28');
    expect(dueAfter(f, '2025-02-28')).toBe('2025-03-28');
  });

  test('the day it was done is the day in the time zone of the settings', () => {
    const f = buildFixture();
    setSetting(f.db, f.ctx, { key: 'timezone', value: 'America/Sao_Paulo' });
    editNode(f.db, f.ctx, { nodeId: f.items.watering, fields: { rhythm: 'weekly' } });
    setDeadline(f.db, f.ctx, { nodeId: f.items.watering, deadline: '2025-07-19' });
    // Half past ten in the evening of July 19 there, and July 20 already in UTC.
    logRoutine(f.db, f.at('2025-07-20T01:30:00.000Z'), { itemId: f.items.watering });
    expect(getNode(f.db, f.items.watering).node.deadline).toBe('2025-07-26');
  });

  test('no date stays no date, and a rhythm with no step leaves the date', () => {
    const done = '2025-07-19T15:00:00.000Z';
    expect(due('weekly', null, done)).toBeNull();
    expect(due('when it rains', '2025-07-15', done)).toBe('2025-07-15');
    expect(due('constructor', '2025-07-15', done)).toBe('2025-07-15');
    expect(due(null, '2025-07-15', done)).toBe('2025-07-15');
  });

  test('an entry for an earlier day never moves it back, whatever order the entries come in', () => {
    const [early, late] = ['2025-07-12T12:00:00.000Z', '2025-07-19T12:00:00.000Z'];
    expect(due('weekly', '2025-07-15', late, early)).toBe('2025-07-26');
    expect(due('weekly', '2025-07-15', early, late)).toBe('2025-07-26');

    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.items.watering, fields: { rhythm: 'weekly' } });
    logRoutine(f.db, f.ctx, { itemId: f.items.watering, doneAt: late });
    // A later date set by hand since stays, and one the newest entry should have moved is counted from that entry.
    setDeadline(f.db, f.ctx, { nodeId: f.items.watering, deadline: '2025-08-20' });
    logRoutine(f.db, f.ctx, { itemId: f.items.watering, doneAt: early });
    expect(getNode(f.db, f.items.watering).node.deadline).toBe('2025-08-20');
    setDeadline(f.db, f.ctx, { nodeId: f.items.watering, deadline: '2025-07-15' });
    logRoutine(f.db, f.ctx, { itemId: f.items.watering, doneAt: early });
    expect(getNode(f.db, f.items.watering).node.deadline).toBe('2025-07-26');
  });

  test('undoing the log takes back the entry and the date together', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.items.watering, fields: { rhythm: 'weekly' } });
    setDeadline(f.db, f.ctx, { nodeId: f.items.watering, deadline: '2025-07-15' });
    addToDoNext(f.db, f.ctx, { nodeId: f.items.watering });
    const entry = logRoutine(f.db, f.ctx, { itemId: f.items.watering });
    const opId = listEvents(f.db, { entity: 'routine_log', entityId: entry.id })[0]!.opId;
    // One operation holds all of it, so history shows one line.
    expect(listEvents(f.db, { opId }).map((event) => [event.op, event.entity]).sort()).toEqual([
      ['routine.log', 'list_entries'],
      ['routine.log', 'nodes'],
      ['routine.log', 'routine_log'],
    ]);
    undoOperation(f.db, f.ctx, opId);
    const detail = getNode(f.db, f.items.watering);
    expect(detail.node.deadline).toBe('2025-07-15');
    expect(detail.routineLog).toEqual([]);
    expect(getDoNext(f.db).entries.map((one) => one.node.id)).toEqual([f.items.watering]);
  });

  test('it is on the timeline that day, overdue after it, and stays when the type changes', () => {
    const f = buildFixture();
    const id = f.items.watering;
    setDeadline(f.db, f.ctx, { nodeId: id, deadline: '2025-07-19' });
    const range = { from: '2025-07-19', to: '2025-07-19' };
    expect(getTimeline(f.db, range).deadlines.map((node) => node.id)).toEqual([id]);
    expect(getTimeline(f.db, range).flags.map((flag) => [flag.kind, flag.nodeId, flag.date])).toEqual([['deadline', id, '2025-07-19']]);
    const onTheDay = { now: f.ctx.now };
    const dayAfter = { now: new Date('2025-07-20T10:00:00.000Z') };
    expect(getNode(f.db, id, onTheDay).node.overdue).toBe(false);
    expect(listOverdue(f.db, onTheDay)).toEqual([]);
    expect(getNode(f.db, id, dayAfter).node.overdue).toBe(true);
    expect(listOverdue(f.db, dayAfter).map((node) => node.id)).toEqual([id]);
    changeItemType(f.db, f.ctx, { itemId: id, itemType: 'task' });
    expect(getNode(f.db, id).node).toMatchObject({ deadline: '2025-07-19', rhythmStep: null });
    changeItemType(f.db, f.ctx, { itemId: id, itemType: 'routine', fields: { rhythm: 'monthly' } });
    expect(getNode(f.db, id).node).toMatchObject({ deadline: '2025-07-19', rhythmStep: { unit: 'month', count: 1 } });
  });

  test("an agent never sees a private routine's date, and cannot move what a hidden thing counts back from", () => {
    const f = buildFixture();
    const id = f.items.watering;
    const agent = { ...f.ctx, actor: 'agent:claude' };
    editNode(f.db, f.ctx, { nodeId: id, fields: { rhythm: 'weekly' } });
    setDeadline(f.db, f.ctx, { nodeId: id, deadline: '2025-07-15' });
    logRoutine(f.db, agent, { itemId: id });
    expect(getNode(f.db, id, { viewer: 'agent' }).node.deadline).toBe('2025-07-26');

    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'relative', nodeId: id, days: 3 } });
    editNode(f.db, f.ctx, { nodeId: f.items.plumber, privacy: 'none' });
    const later = { ...agent, now: new Date('2025-07-26T10:00:00.000Z') };
    expect(ruleCode(() => logRoutine(f.db, later, { itemId: id }))).toBe('private');
    expect(getNode(f.db, id).node.deadline).toBe('2025-07-26');

    editNode(f.db, f.ctx, { nodeId: id, privacy: 'none' });
    expect(ruleCode(() => logRoutine(f.db, later, { itemId: id }))).toBe('not_found');
    const range = { from: '2025-07-01', to: '2025-08-31' };
    const options = { viewer: 'agent' as const, now: new Date('2025-08-10T10:00:00.000Z') };
    const seen = JSON.stringify([getTimeline(f.db, range, options), listOverdue(f.db, options), listByType(f.db, { itemType: 'routine' }, options), listVisibleEvents(f.db, {}, options)]);
    expect(seen).not.toContain(id);
    expect(seen).not.toContain('2025-07-26');
  });
});

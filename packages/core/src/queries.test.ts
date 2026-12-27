import { describe, expect, test } from 'vitest';
import { captureThought, editThought, resolveAsSame, trashThought } from './capture.js';
import { logRoutine, markDone, setWaiting } from './doing.js';
import { buildFixture, ruleCode, UNKNOWN_ID } from './fixtures.js';
import { addLink, linkRelated } from './links.js';
import { addToDoNext } from './lists.js';
import { addStep } from './made-before.js';
import {
  getAreaTree,
  getDoNext,
  getDueDays,
  getNode,
  getNodes,
  getTimeline,
  listAreas,
  listByType,
  listInbox,
  listOverdue,
  listProjects,
  listRemovedSteps,
  listRepeats,
  listTrash,
  listWaiting,
  search,
  searchPage,
} from './queries.js';
import { getSettings, setSetting } from './settings.js';
import { findMatches } from './matching.js';
import { removeStep, restoreStep, tickStep } from './steps.js';
import { setDeadline, setWindow } from './time.js';
import { archiveNode, changeItemType, createArea, createItem, createTopic, editNode, emptyTrash, mergeNodes, setProject, trashNode } from './tree.js';
import { SCRUBBED_MARK, scrubThought } from './scrub.js';
import { undoOperation } from './undo.js';

const NOW = { now: new Date('2025-07-19T15:00:00Z') };

function repeat(f: ReturnType<typeof buildFixture>, nodeId: string, times: number): void {
  for (let i = 0; i < times; i++) {
    const { thought } = captureThought(f.db, f.ctx, { text: `again ${i}`, matchLimit: 0 });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId });
  }
}

describe('area list', () => {
  test('areas in order with counts that leave out archived and trashed things', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'day', date: '2025-07-01' } });
    const extra = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Wash it' });
    const gone = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Old idea' });
    markDone(f.db, f.ctx, { nodeId: extra.id });
    trashNode(f.db, f.ctx, { nodeId: gone.id });
    setWaiting(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    const areas = listAreas(f.db, NOW);
    expect(areas.map((entry) => entry.area.title)).toEqual(['Puppet theater', 'Boat', 'House', 'Cookbook']);
    expect(areas[1]?.counts).toEqual({ topics: 2, items: 3, open: 2, waiting: 1, done: 1, slipped: 1, scheduled: 1 });
    // The project topic counts as something open; prompter's notes do not.
    expect(areas[0]?.counts).toEqual({ topics: 4, items: 5, open: 4, waiting: 0, done: 0, slipped: 0, scheduled: 0 });

    archiveNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    expect(listAreas(f.db, NOW)[1]?.counts).toEqual({ topics: 1, items: 1, open: 1, waiting: 1, done: 0, slipped: 0, scheduled: 0 });
    trashNode(f.db, f.ctx, { nodeId: f.areas.house });
    expect(listAreas(f.db, NOW).map((entry) => entry.area.title)).not.toContain('House');
  });
});

describe('area tree', () => {
  test('topics and items in order, with step counts', () => {
    const f = buildFixture();
    const step = addStep(f.db, f.ctx, { itemId: f.items.mendMarionette, title: 'Read the guide' });
    addStep(f.db, f.ctx, { itemId: f.items.mendMarionette, title: 'Rehearse' });
    tickStep(f.db, f.ctx, { stepId: step.id });
    const tree = getAreaTree(f.db, f.areas.theater);
    expect(tree.area.title).toBe('Puppet theater');
    expect(tree.topics.map((entry) => [entry.topic.title, entry.items.map((item) => item.node.title)])).toEqual([
      ['On the workbench', ['Mend the marionette for Lampfest', 'Read the Sea Witch cue list']],
      ['Stagecraft', ["Prompter's notes on tangled strings"]],
      ['Folding stage build', ['Hang the new curtain']],
      ['Performances', ['Lampfest']],
    ]);
    expect(tree.topics[0]?.items[0]?.steps).toEqual({ done: 1, total: 2 });
    expect(ruleCode(() => getAreaTree(f.db, f.topics.boatUpkeep))).toBe('wrong_kind');
    expect(ruleCode(() => getAreaTree(f.db, UNKNOWN_ID))).toBe('not_found');
  });
});

describe('node detail', () => {
  test('a node with its thoughts, steps, links, lists, and history', () => {
    const f = buildFixture();
    repeat(f, f.items.refreshVarnish, 2);
    addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Buy varnish' });
    addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'period', periodId: f.periods.summerTour } });
    const detail = getNode(f.db, f.items.refreshVarnish, NOW);
    expect(detail.node).toMatchObject({ address: 'Boat › Upkeep › Varnish refresh', repeatCount: 2, areaTitle: 'Boat', topicTitle: 'Upkeep' });
    expect(detail.thoughts.map((thought) => thought.text)).toEqual(['again 0', 'again 1']);
    expect(detail.steps.map((step) => step.title)).toEqual(['Buy varnish']);
    expect(detail.lists.map((entry) => entry.list.title)).toEqual(['Do next']);
    expect(detail.period?.title).toBe('Summer tour 2025');
    expect(detail.history.map((event) => event.op)).toContain('node.window.set');
    expect(getNode(f.db, f.topics.boatUpkeep).children.map((child) => child.title)).toEqual(['Varnish refresh']);
  });
});

describe('Inbox', () => {
  test('unresolved thoughts, oldest first', () => {
    const f = buildFixture();
    captureThought(f.db, f.at('2025-07-19T16:00:00Z'), { text: 'second' });
    captureThought(f.db, f.at('2025-07-19T17:00:00Z'), { text: 'written earlier', capturedAt: '2025-06-01T08:00:00Z' });
    const { thought } = captureThought(f.db, f.at('2025-07-19T18:00:00Z'), { text: 'varnish refresh' });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.refreshVarnish });
    expect(listInbox(f.db).map((entry) => entry.text)).toEqual(['written earlier', 'second']);
  });
});

describe('Do next candidates', () => {
  test('open windows, slipped, and often repeated, without what is already on the list', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'week', start: '2025-07-14' } }); // open today
    setWindow(f.db, f.ctx, { nodeId: f.items.hangCurtain, window: { kind: 'period', periodId: f.periods.summerTour } }); // open today
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'day', date: '2025-07-10' } }); // slipped
    setWindow(f.db, f.ctx, { nodeId: f.items.mendMarionette, window: { kind: 'month', month: '2025-09' } }); // not open yet
    repeat(f, f.items.fenderRopes, 3);
    repeat(f, f.items.readCues, 2); // below the threshold
    repeat(f, f.items.mendMarionette, 5); // scheduled, so not a repeat candidate
    const view = getDoNext(f.db, NOW);
    expect(view.candidates.openWindows.map((node) => node.title).sort()).toEqual(['Hang the new curtain', 'Varnish refresh']);
    expect(view.candidates.slipped.map((node) => node.title)).toEqual(['Book the plumber']);
    expect(view.candidates.oftenRepeated.map((node) => node.title)).toEqual(['Fender ropes']);

    addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    archiveNode(f.db, f.ctx, { nodeId: f.items.plumber });
    markDone(f.db, f.ctx, { nodeId: f.items.hangCurtain });
    setWaiting(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    const after = getDoNext(f.db, NOW);
    expect(after.entries.map((entry) => entry.node.title)).toEqual(['Varnish refresh']);
    expect(after.room).toBe(4);
    expect(after.candidates).toEqual({ openWindows: [], slipped: [], oftenRepeated: [] });
  });

  test('tasks in a reference area are candidates only when scheduled', () => {
    const f = buildFixture();
    const task = createItem(f.db, f.ctx, { topicId: f.topics.untriedRecipes, title: 'Renew the park pass', itemType: 'task' });
    repeat(f, task.id, 4);
    expect(getDoNext(f.db, NOW).candidates.oftenRepeated).toEqual([]);
    expect(listRepeats(f.db, { minimum: 3 }).map((node) => node.id)).toEqual([task.id]);
    setWindow(f.db, f.ctx, { nodeId: task.id, window: { kind: 'day', date: '2025-07-19' } });
    expect(getDoNext(f.db, NOW).candidates.openWindows.map((node) => node.id)).toEqual([task.id]);
  });
});

describe('timeline', () => {
  test('planned work, finished work, periods, flags, and deadlines for a range', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'week', start: '2025-07-21' } });
    setWindow(f.db, f.ctx, { nodeId: f.items.mendMarionette, window: { kind: 'relative', nodeId: f.items.lampfest, days: 21 } });
    setWindow(f.db, f.ctx, { nodeId: f.items.walnutLoaf, window: { kind: 'someday' } });
    setDeadline(f.db, f.ctx, { nodeId: f.items.plumber, deadline: '2025-07-30' });
    markDone(f.db, f.at('2025-07-18T12:00:00Z'), { nodeId: f.items.fenderRopes });
    logRoutine(f.db, f.ctx, { itemId: f.items.watering });

    const july = getTimeline(f.db, { from: '2025-07-14', to: '2025-07-31' }, NOW);
    expect(july.today).toBe('2025-07-19');
    expect(july.periods.map((period) => period.title)).toEqual(['Summer tour 2025']);
    expect(july.flags).toEqual([
      { kind: 'deadline', date: '2025-07-30', repeats: null, itemType: 'task', nodeId: f.items.plumber, title: 'Book the plumber', address: 'House › Around the house › Book the plumber', private: false },
    ]);
    expect(july.planned.map((node) => node.title)).toEqual(['Varnish refresh']);
    expect(july.finished.map((node) => node.title)).toEqual(['Fender ropes']);
    expect(july.deadlines.map((node) => node.title)).toEqual(['Book the plumber']);

    const september = getTimeline(f.db, { from: '2025-09-01', to: '2025-09-30' }, NOW);
    expect(september.planned.map((node) => node.title)).toEqual(['Mend the marionette for Lampfest']);
    expect(september.flags).toEqual([
      { kind: 'date', date: '2025-09-20', repeats: null, itemType: 'date', nodeId: f.items.lampfest, title: 'Lampfest', address: 'Puppet theater › Performances › Lampfest', private: false },
    ]);
    expect(september.periods.map((period) => period.title)).toEqual(['Autumn 2025']);
    expect(ruleCode(() => getTimeline(f.db, { from: '2025-09-01', to: '2025-08-01' }))).toBe('invalid_input');
  });

  test('archived things leave the future side and stay on the past side', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'week', start: '2025-07-21' } });
    markDone(f.db, f.at('2025-07-18T12:00:00Z'), { nodeId: f.items.fenderRopes });
    archiveNode(f.db, f.ctx, { nodeId: f.areas.boat });
    const view = getTimeline(f.db, { from: '2025-07-14', to: '2025-07-31' }, NOW);
    expect(view.planned).toEqual([]);
    expect(view.finished.map((node) => node.title)).toEqual(['Fender ropes']);
  });
});

describe('timeline flags', () => {
  test('leave out hidden, archived, and trashed things, and date items without a valid date', () => {
    const f = buildFixture();
    const range = { from: '2025-09-01', to: '2025-09-30' };
    const broken = createItem(f.db, f.ctx, { topicId: f.topics.performances, title: 'Season party', itemType: 'fact', fields: { date: 'soon' } });
    changeItemType(f.db, f.ctx, { itemId: broken.id, itemType: 'date' });
    setDeadline(f.db, f.ctx, { nodeId: f.items.hangCurtain, deadline: '2025-09-10' });
    expect(getTimeline(f.db, range, NOW).flags.map((flag) => [flag.kind, flag.title])).toEqual([
      ['deadline', 'Hang the new curtain'],
      ['date', 'Lampfest'],
    ]);
    expect(getTimeline(f.db, range, NOW).flags.map((flag) => flag.nodeId)).not.toContain(broken.id);

    editNode(f.db, f.ctx, { nodeId: f.topics.performances, privacy: 'none' });
    expect(getTimeline(f.db, range, { ...NOW, viewer: 'agent' }).flags.map((flag) => flag.title)).toEqual(['Hang the new curtain']);
    expect(getTimeline(f.db, range, { ...NOW, viewer: 'user' }).flags).toHaveLength(2);

    archiveNode(f.db, f.ctx, { nodeId: f.topics.stageBuild });
    trashNode(f.db, f.ctx, { nodeId: f.items.lampfest });
    expect(getTimeline(f.db, range, NOW).flags).toEqual([]);
  });
});

describe('due by day', () => {
  test('each way a thing falls on a day, and nothing done, archived, or trashed', () => {
    const f = buildFixture();
    const { items } = f;
    const today = '2025-07-19';
    setDeadline(f.db, f.ctx, { nodeId: items.plumber, deadline: today });
    setDeadline(f.db, f.ctx, { nodeId: items.watering, deadline: today });
    setDeadline(f.db, f.ctx, { nodeId: f.topics.stageBuild, deadline: '2025-08-18' });
    setDeadline(f.db, f.ctx, { nodeId: items.lampfest, deadline: today }); // nothing to do: only its own date counts
    createItem(f.db, f.ctx, { topicId: f.topics.performances, title: 'Matinee', itemType: 'date', fields: { date: today } });
    const someDay = createItem(f.db, f.ctx, { topicId: f.topics.performances, title: 'Some day', itemType: 'fact', fields: { date: 'soon' } });
    changeItemType(f.db, f.ctx, { itemId: someDay.id, itemType: 'date' });
    setWindow(f.db, f.ctx, { nodeId: items.refreshVarnish, window: { kind: 'week', start: '2025-07-13' } });
    setWindow(f.db, f.ctx, { nodeId: items.hangCurtain, window: { kind: 'week', start: '2025-07-20' } });
    setDeadline(f.db, f.ctx, { nodeId: items.fenderRopes, deadline: '2025-07-10' });
    setWindow(f.db, f.ctx, { nodeId: items.readCues, window: { kind: 'day', date: '2025-07-01' } });
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    for (const [end, title] of [[markDone, 'Done'], [archiveNode, 'Archived'], [trashNode, 'Trashed']] as const) {
      const { id } = createItem(f.db, f.ctx, { topicId: f.topics.houseJobs, title });
      setDeadline(f.db, f.ctx, { nodeId: id, deadline: today });
      setWindow(f.db, f.ctx, { nodeId: id, window: { kind: 'day', date: today } });
      end(f.db, f.ctx, { nodeId: id });
    }

    const due = getDueDays(f.db, {}, NOW);
    expect(due).toMatchObject({ timeZone: 'UTC', today, from: '2025-07-18', to: '2025-08-18' });
    const said = (entries: readonly { kind: string; title: string; private: boolean }[]) => entries.map((one) => [one.kind, one.title, one.private]);
    expect(due.days.map((day) => [day.date, said(day.entries)])).toEqual([
      [today, [['deadline', 'Book the plumber', false], ['routine', 'Watering', false], ['date', 'Matinee', false], ['window_end', 'Varnish refresh', true]]],
      ['2025-07-20', [['window_start', 'Hang the new curtain', false]]],
      ['2025-07-26', [['window_end', 'Hang the new curtain', false]]],
      ['2025-08-18', [['deadline', 'Folding stage build', false]]],
    ]);
    expect(due.days[0]?.entries[0]).toEqual({ id: items.plumber, kind: 'deadline', itemType: 'task', title: 'Book the plumber', areaTitle: getNode(f.db, f.areas.house).node.title, topicTitle: 'Around the house', private: false, status: 'open' });
    // A topic lives in its area.
    expect(due.days.at(-1)?.entries[0]).toMatchObject({ title: 'Folding stage build', topicTitle: null });
    expect(said(due.overdue)).toEqual([['overdue', 'Fender ropes', true]]);
    expect(said(due.slipped)).toEqual([['slipped', 'Read the Sea Witch cue list', false]]);
    // A birthday is a date of a person.
    createItem(f.db, f.ctx, { topicId: f.topics.houseJobs, title: 'Pim', itemType: 'person', fields: { birthday: '1990-07-19' } });
    const dates = getDueDays(f.db, {}, NOW).days[0]?.entries.filter((one) => one.kind === 'date');
    expect(dates?.map((one) => [one.title, one.itemType])).toEqual([['Matinee', 'date'], ['Pim', 'person']]);
    // An agent is told of none that is hidden from it.
    expect(JSON.stringify(getDueDays(f.db, {}, { ...NOW, viewer: 'agent' }))).not.toMatch(/Varnish|Fender/);

    // The days are counted in the zone of the setting: here it is the 20th already.
    setSetting(f.db, f.ctx, { key: 'timezone', value: 'Pacific/Kiritimati' });
    const east = getDueDays(f.db, { days: 1 }, NOW);
    expect(east).toMatchObject({ timeZone: 'Pacific/Kiritimati', today: '2025-07-20', from: today, to: '2025-07-21' });
    expect(east.days[0]?.date).toBe(today);
  });
});

describe('several nodes by id', () => {
  test('follows merges and leaves out missing, hidden, and trashed ids', () => {
    const f = buildFixture();
    mergeNodes(f.db, f.ctx, { survivorId: f.items.readCues, loserId: f.items.mendMarionette });
    trashNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    editNode(f.db, f.ctx, { nodeId: f.areas.house, privacy: 'none' });
    const ids = [f.items.refreshVarnish, f.items.mendMarionette, f.items.fenderRopes, f.items.plumber, UNKNOWN_ID];

    const user = getNodes(f.db, { ids });
    expect(Object.keys(user).sort()).toEqual([f.items.plumber, f.items.refreshVarnish, f.items.mendMarionette].sort());
    expect(user[f.items.mendMarionette]?.id).toBe(f.items.readCues);

    const agent = getNodes(f.db, { ids, includeTrashed: true }, { viewer: 'agent' });
    expect(Object.keys(agent).sort()).toEqual([f.items.refreshVarnish, f.items.mendMarionette, f.items.fenderRopes].sort());
  });
});

describe('matching a stored thought', () => {
  test('uses the thought text for a visible thought and refuses a hidden one', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'varnish refresh', matchLimit: 0 });
    expect(findMatches(f.db, { thoughtId: thought.id }, { viewer: 'agent' })[0]?.node.id).toBe(f.items.refreshVarnish);
    const hidden = captureThought(f.db, f.ctx, { text: 'varnish refresh again', matchLimit: 0, privacy: 'none' }).thought;
    expect(ruleCode(() => findMatches(f.db, { thoughtId: hidden.id }, { viewer: 'agent' }))).toBe('not_found');
    expect(ruleCode(() => findMatches(f.db, { text: 'varnish', thoughtId: thought.id }))).toBe('invalid_input');
  });
});

describe('by type', () => {
  test('cuts across the tree', () => {
    const f = buildFixture();
    markDone(f.db, f.ctx, { nodeId: f.items.plumber });
    archiveNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    const open = listByType(f.db, { itemType: 'task', includeDone: false });
    expect(open.map((node) => node.title)).toEqual(['Varnish refresh', 'Hang the new curtain', 'Mend the marionette for Lampfest', 'Read the Sea Witch cue list']);
    expect(listByType(f.db, { itemType: 'task' })).toHaveLength(5);
    expect(listByType(f.db, { itemType: 'task', includeArchived: true })).toHaveLength(6);
    expect(listByType(f.db, { itemType: 'routine' }).map((node) => node.title)).toEqual(['Watering']);
    expect(listByType(f.db, { itemType: 'person' })).toEqual([]);
  });
});

describe('search', () => {
  test('finds titles, bodies, and thought text, with prefixes, including done and archived', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.items.plumber, body: 'Ask about the water meter.' });
    const { thought } = captureThought(f.db, f.ctx, { text: 'the zebra crossing idea' });
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    archiveNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    const nodeTitles = (query: string): string[] =>
      search(f.db, { query }).flatMap((hit) => (hit.kind === 'node' ? [hit.node.title] : []));
    expect(nodeTitles('marionette')).toEqual(['Mend the marionette for Lampfest']);
    expect(nodeTitles('water meter')).toEqual(['Book the plumber']);
    expect(nodeTitles('mario')).toEqual(['Mend the marionette for Lampfest']);
    expect(nodeTitles('varnish')).toEqual(['Varnish refresh']);
    expect(nodeTitles('fender')).toEqual(['Fender ropes']);
    expect(nodeTitles('sea cue')).toEqual(['Read the Sea Witch cue list']);
    const zebra = search(f.db, { query: 'zebra' });
    expect(zebra).toHaveLength(1);
    expect(zebra[0]).toMatchObject({ kind: 'thought', node: null, thought: { id: thought.id } });
    expect(zebra[0]?.snippet).toContain('[zebra]');
    expect(search(f.db, { query: '' })).toEqual([]);
    expect(search(f.db, { query: '"AND" (* NEAR' })).toEqual([]);
  });

  test('any number of trashed thoughts that match do not push a live match out', () => {
    const f = buildFixture();
    const capture = (text: string): string => captureThought(f.db, f.ctx, { text, matchLimit: 0 }).thought.id;
    for (let n = 0; n < 100; n++) trashThought(f.db, f.ctx, { thoughtId: capture('zebra') });
    // Longer, so it ranks below every one of them.
    const live = capture('the one about the zebra crossing by the harbor, which is still in the Inbox');
    for (const options of [NOW, AGENT]) {
      expect(search(f.db, { query: 'zebra' }, options).map((hit) => (hit.kind === 'thought' ? hit.thought.id : hit.node.id))).toEqual([live]);
      expect(search(f.db, { query: 'zebra', includeTrashed: true }, options)).toHaveLength(30);
    }
  });

  test('any number of trashed or hidden matches push no visible one out, and an agent is told of none', () => {
    const f = buildFixture();
    const make = (title: string, privacy?: 'none'): string =>
      createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title, ...(privacy !== undefined ? { privacy } : {}) }).id;
    for (let n = 0; n < 100; n++) {
      trashNode(f.db, f.ctx, { nodeId: make('zebra') });
      make('zebra', 'none');
      captureThought(f.db, f.ctx, { text: 'zebra', matchLimit: 0, privacy: 'none' });
    }
    // Under something trashed, and a thought filed there: out of view with it.
    const gone = createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Old jobs' });
    const under = createItem(f.db, f.ctx, { topicId: gone.id, title: 'zebra' });
    const filed = captureThought(f.db, f.ctx, { text: 'zebra', matchLimit: 0 }).thought.id;
    resolveAsSame(f.db, f.ctx, { thoughtId: filed, nodeId: under.id });
    trashNode(f.db, f.ctx, { nodeId: gone.id });
    // Longer, so it ranks below every one of them.
    const live = make('The one about the zebra crossing by the harbor, which anyone may read');
    const ids = (hits: ReturnType<typeof search>): string[] => hits.map((hit) => (hit.kind === 'thought' ? hit.thought.id : hit.node.id));

    expect(ids(search(f.db, { query: 'zebra' }, AGENT))).toEqual([live]);
    expect(searchPage(f.db, { query: 'zebra', limit: 1 }, AGENT)).toMatchObject({ total: 1, hasMore: false });
    expect(searchPage(f.db, { query: 'zebra', offset: 1 }, AGENT)).toEqual({ hits: [], total: 1, hasMore: false });
    // In the trash, an agent finds what it could read before: the hundred, the item, its thought, and the live one.
    expect(searchPage(f.db, { query: 'zebra', includeTrashed: true }, AGENT).total).toBe(103);
    expect(searchPage(f.db, { query: 'zebra' }, NOW)).toMatchObject({ total: 201, hasMore: true });
    expect(searchPage(f.db, { query: 'zebra', includeTrashed: true }, NOW).total).toBe(303);
    expect(searchPage(f.db, { query: ' ' }, NOW)).toEqual({ hits: [], total: 0, hasMore: false });

    // Every hit is on one page and no other, and the last page says it is the last.
    const seen: string[] = [];
    for (let offset = 0; ; offset += 90) {
      const page = searchPage(f.db, { query: 'zebra', limit: 90, offset }, NOW);
      seen.push(...ids(page.hits));
      if (!page.hasMore) break;
    }
    expect(seen).toHaveLength(201);
    expect(new Set(seen).size).toBe(201);
    expect(seen.at(-1)).toBe(live);
  });
});

describe('privacy', () => {
  test('is inherited downward, and the strictest along the path wins', () => {
    const f = buildFixture();
    const area = createArea(f.db, f.ctx, { title: 'Newsletter', areaKind: 'work', privacy: 'none' });
    const topic = createTopic(f.db, f.ctx, { areaId: area.id, title: 'Unannounced plan' });
    const item = createItem(f.db, f.ctx, { topicId: topic.id, title: 'Write the letter' });
    const open = createTopic(f.db, f.ctx, { areaId: area.id, title: 'Public shows', privacy: 'any' });
    const talk = createItem(f.db, f.ctx, { topicId: open.id, title: 'Send the program' });
    const draft = createItem(f.db, f.ctx, { topicId: open.id, title: 'Draft slides', privacy: 'none' });
    expect(getNode(f.db, topic.id).node).toMatchObject({ privacy: null, effectivePrivacy: 'none' });
    expect(getNode(f.db, item.id).node).toMatchObject({ privacy: null, effectivePrivacy: 'none' });
    // An open topic or item under a private area is still private: the parent's setting is stricter.
    expect(getNode(f.db, open.id).node).toMatchObject({ privacy: 'any', effectivePrivacy: 'none' });
    expect(getNode(f.db, talk.id).node.effectivePrivacy).toBe('none');
    expect(getNode(f.db, draft.id).node.effectivePrivacy).toBe('none');
    expect(getNode(f.db, f.items.refreshVarnish).node.effectivePrivacy).toBe('any');

    editNode(f.db, f.ctx, { nodeId: area.id, privacy: null });
    expect(getNode(f.db, item.id).node.effectivePrivacy).toBe('any');
    expect(getNode(f.db, talk.id).node.effectivePrivacy).toBe('any');
    // An item's own 'none' still hides it under an open topic.
    expect(getNode(f.db, draft.id).node.effectivePrivacy).toBe('none');
  });

  test('agents see only what privacy allows; the user sees everything', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.topics.workbench, privacy: 'none' });
    setWindow(f.db, f.ctx, { nodeId: f.items.mendMarionette, window: { kind: 'day', date: '2025-07-19' } });
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'day', date: '2025-07-19' } });

    const titles = (viewer: 'user' | 'agent'): string[] =>
      getDoNext(f.db, { ...NOW, viewer }).candidates.openWindows.map((node) => node.title).sort();
    expect(titles('user')).toEqual(['Book the plumber', 'Mend the marionette for Lampfest']);
    expect(titles('agent')).toEqual(['Book the plumber']);
    editNode(f.db, f.ctx, { nodeId: f.areas.house, privacy: 'none' });
    expect(titles('agent')).toEqual([]);

    expect(listAreas(f.db, { viewer: 'agent' }).map((entry) => entry.area.title)).not.toContain('House');
    expect(ruleCode(() => getNode(f.db, f.items.mendMarionette, { viewer: 'agent' }))).toBe('not_found');
    expect(ruleCode(() => getAreaTree(f.db, f.areas.house, { viewer: 'agent' }))).toBe('not_found');
    expect(getAreaTree(f.db, f.areas.theater, { viewer: 'agent' }).topics.map((entry) => entry.topic.title)).not.toContain('On the workbench');
    expect(search(f.db, { query: 'marionette' }, { viewer: 'agent' })).toEqual([]);
    expect(search(f.db, { query: 'marionette' }, { viewer: 'user' })).toHaveLength(1);
    expect(listByType(f.db, { itemType: 'routine' }, { viewer: 'agent' })).toEqual([]);
  });
});

describe('waiting and overdue', () => {
  test('waiting: current and visible only, longest waiting first', () => {
    const f = buildFixture();
    setWaiting(f.db, f.at('2025-07-10T10:00:00Z'), { nodeId: f.items.fenderRopes, waitingOn: 'the parts store' });
    setWaiting(f.db, f.at('2025-07-12T10:00:00Z'), { nodeId: f.items.plumber });
    setWaiting(f.db, f.at('2025-07-13T10:00:00Z'), { nodeId: f.items.refreshVarnish });
    setWaiting(f.db, f.at('2025-07-14T10:00:00Z'), { nodeId: f.items.mendMarionette });
    archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    trashNode(f.db, f.ctx, { nodeId: f.topics.workbench });
    expect(listWaiting(f.db, NOW).map((node) => node.title)).toEqual(['Fender ropes', 'Book the plumber']);
    editNode(f.db, f.ctx, { nodeId: f.areas.house, privacy: 'none' });
    expect(listWaiting(f.db, { ...NOW, viewer: 'agent' }).map((node) => node.title)).toEqual(['Fender ropes']);
    expect(listWaiting(f.db, NOW)).toHaveLength(2);
  });

  test('overdue: a deadline before today on something to do that is not done', () => {
    const f = buildFixture();
    setDeadline(f.db, f.ctx, { nodeId: f.items.plumber, deadline: '2025-07-01' });
    setDeadline(f.db, f.ctx, { nodeId: f.items.fenderRopes, deadline: '2025-07-18' });
    setWaiting(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    setDeadline(f.db, f.ctx, { nodeId: f.items.refreshVarnish, deadline: '2025-07-19' }); // today: not overdue
    setDeadline(f.db, f.ctx, { nodeId: f.items.mendMarionette, deadline: '2025-07-02' });
    markDone(f.db, f.ctx, { nodeId: f.items.mendMarionette });
    setDeadline(f.db, f.ctx, { nodeId: f.items.prompterNotes, deadline: '2025-07-02' }); // a fact: nothing to do
    setDeadline(f.db, f.ctx, { nodeId: f.items.readCues, deadline: '2025-07-03' });
    archiveNode(f.db, f.ctx, { nodeId: f.items.readCues });
    const overdue = listOverdue(f.db, NOW);
    expect(overdue.map((node) => node.title)).toEqual(['Book the plumber', 'Fender ropes']);
    expect(overdue.every((node) => node.overdue)).toBe(true);
    expect(listOverdue(f.db, { now: new Date('2025-07-20T15:00:00Z') }).map((node) => node.title)).toEqual([
      'Book the plumber',
      'Fender ropes',
      'Varnish refresh',
    ]);
    editNode(f.db, f.ctx, { nodeId: f.items.plumber, privacy: 'none' });
    expect(listOverdue(f.db, { ...NOW, viewer: 'agent' }).map((node) => node.title)).toEqual(['Fender ropes']);
  });
});

describe('settings report today', () => {
  test('today and where the zone came from, in the zone in effect', () => {
    const f = buildFixture();
    const late = { now: new Date('2025-07-19T23:30:00Z') };
    expect(getSettings(f.db, late)).toMatchObject({ timezone: 'UTC', timezoneSource: 'default', today: '2025-07-19' });
    setSetting(f.db, f.ctx, { key: 'timezone', value: 'Pacific/Auckland' });
    expect(getSettings(f.db, late)).toMatchObject({ timezone: 'Pacific/Auckland', timezoneSource: 'setting', today: '2025-07-20' });
    expect(ruleCode(() => setSetting(f.db, f.ctx, { key: 'today', value: '2025-08-01' }))).toBe('invalid_input');
    expect(ruleCode(() => setSetting(f.db, f.ctx, { key: 'timezoneSource', value: 'setting' }))).toBe('invalid_input');
  });
});

describe('scheduled count on each area', () => {
  test('open and waiting things with a window of their own or one they take from their project; not someday, done, or archived', () => {
    const f = buildFixture();
    const boat = (): number | undefined => listAreas(f.db, NOW)[1]?.counts.scheduled;
    const theater = (): number | undefined => listAreas(f.db, NOW)[0]?.counts.scheduled;
    expect([theater(), boat()]).toEqual([0, 0]);
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'day', date: '2025-08-05' } });
    setWindow(f.db, f.ctx, { nodeId: f.items.fenderRopes, window: { kind: 'period', periodId: f.periods.autumn } });
    expect(boat()).toBe(2);
    setWaiting(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    expect(boat()).toBe(2);
    // A window already past still counts as scheduled; `slipped` counts it too.
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'day', date: '2025-07-01' } });
    expect(listAreas(f.db, NOW)[1]?.counts).toMatchObject({ scheduled: 2, slipped: 1 });
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'someday' } });
    expect(boat()).toBe(1);
    markDone(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    expect(boat()).toBe(0);
    // A project's window: the project topic counts, and so does the item that takes the window from it.
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-08' } });
    expect(theater()).toBe(2);
    archiveNode(f.db, f.ctx, { nodeId: f.items.hangCurtain });
    expect(theater()).toBe(1);
    // A deadline alone is not a window.
    setDeadline(f.db, f.ctx, { nodeId: f.items.mendMarionette, deadline: '2025-08-15' });
    expect(theater()).toBe(1);
  });

  test('an agent is not told of hidden scheduled things', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'day', date: '2025-08-05' } });
    const hidden = createItem(f.db, f.ctx, { topicId: f.topics.houseJobs, title: 'Valuation visit', privacy: 'none' });
    setWindow(f.db, f.ctx, { nodeId: hidden.id, window: { kind: 'day', date: '2025-08-06' } });
    const house = (viewer: 'user' | 'agent'): number | undefined =>
      listAreas(f.db, { ...NOW, viewer }).find((entry) => entry.area.id === f.areas.house)?.counts.scheduled;
    expect([house('user'), house('agent')]).toEqual([2, 1]);
  });
});

describe('projects', () => {
  test('every project topic across the areas, with its items and how many are open and done', () => {
    const f = buildFixture();
    setProject(f.db, f.ctx, { topicId: f.topics.boatUpkeep, isProject: true });
    const wash = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Wash it' });
    markDone(f.db, f.ctx, { nodeId: wash.id });
    createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'The hull is 4.2 m long', itemType: 'fact' });
    const gone = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Old idea' });
    trashNode(f.db, f.ctx, { nodeId: gone.id });
    const projects = listProjects(f.db, {}, NOW);
    expect(projects.map((entry) => [entry.topic.address, entry.items.map((item) => item.title), entry.tasks])).toEqual([
      ['Boat › Upkeep', ['Varnish refresh', 'Wash it', 'The hull is 4.2 m long'], { open: 1, done: 1 }],
      ['Puppet theater › Folding stage build', ['Hang the new curtain'], { open: 1, done: 0 }],
    ]);
    // Done and archived projects on request.
    markDone(f.db, f.ctx, { nodeId: f.topics.stageBuild });
    expect(listProjects(f.db, {}, NOW)).toHaveLength(2);
    expect(listProjects(f.db, { includeDone: false }, NOW).map((entry) => entry.topic.title)).toEqual(['Upkeep']);
    archiveNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    expect(listProjects(f.db, {}, NOW).map((entry) => entry.topic.title)).toEqual(['Folding stage build']);
    expect(listProjects(f.db, { includeArchived: true }, NOW)).toHaveLength(2);
    trashNode(f.db, f.ctx, { nodeId: f.topics.stageBuild });
    expect(listProjects(f.db, { includeArchived: true }, NOW).map((entry) => entry.topic.title)).toEqual(['Upkeep']);
    expect(ruleCode(() => listProjects(f.db, { includeDone: 'yes' } as never))).toBe('invalid_input');
  });

  test('an agent gets no hidden project, and no hidden item or count of one under a project it can read', () => {
    const f = buildFixture();
    createItem(f.db, f.ctx, { topicId: f.topics.stageBuild, title: 'ZQHIDDEN budget', privacy: 'none' });
    const secret = createTopic(f.db, f.ctx, { areaId: f.areas.theater, title: 'ZQHIDDEN project', isProject: true, privacy: 'none' });
    createItem(f.db, f.ctx, { topicId: secret.id, title: 'ZQHIDDEN step' });
    expect(listProjects(f.db, {}, NOW).map((entry) => entry.tasks.open)).toEqual([2, 1]);
    const agent = listProjects(f.db, {}, { ...NOW, viewer: 'agent' });
    expect(agent.map((entry) => [entry.topic.title, entry.items.map((item) => item.title), entry.tasks])).toEqual([
      ['Folding stage build', ['Hang the new curtain'], { open: 1, done: 0 }],
    ]);
    expect(JSON.stringify(agent)).not.toContain('ZQHIDDEN');
  });
});

describe('removed steps', () => {
  test('removed steps of live items, newest removed first, each with its item; gone once restored or emptied', () => {
    const f = buildFixture();
    const filter = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Buy a brush' });
    const drain = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Strip the old varnish' });
    addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Still on the list' });
    const call = addStep(f.db, f.ctx, { itemId: f.items.plumber, title: 'Find the number' });
    removeStep(f.db, f.at('2025-07-19T16:00:00Z'), { stepId: filter.id });
    removeStep(f.db, f.at('2025-07-19T17:00:00Z'), { stepId: call.id });
    removeStep(f.db, f.at('2025-07-19T18:00:00Z'), { stepId: drain.id });
    const removed = listRemovedSteps(f.db, NOW);
    expect(removed.map((entry) => [entry.step.title, entry.item.address])).toEqual([
      ['Strip the old varnish', 'Boat › Upkeep › Varnish refresh'],
      ['Find the number', 'House › Around the house › Book the plumber'],
      ['Buy a brush', 'Boat › Upkeep › Varnish refresh'],
    ]);
    expect(removed[0]?.step).toMatchObject({ id: drain.id, itemId: f.items.refreshVarnish, removedAt: '2025-07-19T18:00:00.000Z' });
    restoreStep(f.db, f.ctx, { stepId: drain.id });
    emptyTrash(f.db, f.ctx, { stepIds: [filter.id] });
    expect(listRemovedSteps(f.db, NOW).map((entry) => entry.step.title)).toEqual(['Find the number']);
    // The removed steps of a trashed item go and come back with the item; the trash counts them.
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    expect(listRemovedSteps(f.db, NOW)).toEqual([]);
    expect(listTrash(f.db, NOW)[0]?.under).toEqual({ topics: 0, items: 0, steps: 1 });
  });

  test('an agent gets only the removed steps of items it may read', () => {
    const f = buildFixture();
    const shown = addStep(f.db, f.ctx, { itemId: f.items.plumber, title: 'Find the number' });
    const hidden = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'ZQHIDDEN buy a brush' });
    removeStep(f.db, f.ctx, { stepId: shown.id });
    removeStep(f.db, f.ctx, { stepId: hidden.id });
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    expect(listRemovedSteps(f.db, NOW)).toHaveLength(2);
    const agent = listRemovedSteps(f.db, { ...NOW, viewer: 'agent' });
    expect(agent.map((entry) => entry.step.title)).toEqual(['Find the number']);
    expect(JSON.stringify(agent)).not.toContain(hidden.id);
  });
});

describe('what sits under a trashed thing', () => {
  test('a trashed topic and a trashed area carry counts of what goes with them', () => {
    const f = buildFixture();
    addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Buy a brush' });
    const drain = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Strip the old varnish' });
    removeStep(f.db, f.ctx, { stepId: drain.id });
    createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Wash it' });
    trashNode(f.db, f.at('2025-07-19T16:00:00Z'), { nodeId: f.items.plumber });
    trashNode(f.db, f.at('2025-07-19T17:00:00Z'), { nodeId: f.topics.boatUpkeep });
    expect(listTrash(f.db, NOW).map((node) => [node.title, node.under])).toEqual([
      ['Upkeep', { topics: 0, items: 2, steps: 2 }],
      ['Book the plumber', { topics: 0, items: 0, steps: 0 }],
    ]);
    trashNode(f.db, f.at('2025-07-19T18:00:00Z'), { nodeId: f.areas.boat });
    const trash = listTrash(f.db, NOW);
    // Things trashed themselves are listed, not what sits under them; the area counts the topic trashed before it too.
    expect(trash.map((node) => node.title)).toEqual(['Boat', 'Upkeep', 'Book the plumber']);
    expect(trash[0]?.under).toEqual({ topics: 2, items: 3, steps: 2 });
  });

  test('the counts hold only what the reader may see', () => {
    const f = buildFixture();
    createItem(f.db, f.ctx, { topicId: f.topics.houseJobs, title: 'ZQHIDDEN valuation visit', privacy: 'none' });
    const step = addStep(f.db, f.ctx, { itemId: f.items.plumber, title: 'Find the number' });
    void step;
    trashNode(f.db, f.ctx, { nodeId: f.topics.houseJobs });
    expect(listTrash(f.db, NOW)[0]?.under).toEqual({ topics: 0, items: 3, steps: 1 });
    const agent = listTrash(f.db, { ...NOW, viewer: 'agent' });
    expect(agent[0]?.under).toEqual({ topics: 0, items: 2, steps: 1 });
    expect(JSON.stringify(agent)).not.toContain('ZQHIDDEN');
    // A hidden trashed topic is not listed for an agent at all.
    editNode(f.db, f.ctx, { nodeId: f.areas.house, privacy: 'none' });
    expect(listTrash(f.db, { ...NOW, viewer: 'agent' })).toEqual([]);
  });
});

/** What an agent reads beside what the user does. */
const AGENT = { ...NOW, viewer: 'agent' } as const;

describe('what was merged into a node', () => {
  test('each one comes with what it had, through a chain, and leaves with the undo', () => {
    const f = buildFixture();
    const survivorId = f.items.refreshVarnish;
    setDeadline(f.db, f.ctx, { nodeId: survivorId, deadline: '2025-09-01' });
    editNode(f.db, f.ctx, { nodeId: f.items.fenderRopes, body: 'Eight metres', fields: { shop: 'the chandler' } });
    setDeadline(f.db, f.ctx, { nodeId: f.items.fenderRopes, deadline: '2025-08-01' });
    mergeNodes(f.db, f.at('2025-07-19T16:00:00Z'), { loserId: f.items.fenderRopes, survivorId: f.items.plumber });
    mergeNodes(f.db, { ...f.at('2025-07-19T17:00:00Z'), opId: UNKNOWN_ID }, { loserId: f.items.plumber, survivorId });
    const merged = getNode(f.db, survivorId, NOW).mergedFrom;
    expect(merged.map((entry) => [entry.node.title, entry.node.mergedInto, entry.mergedAt])).toEqual([
      ['Book the plumber', survivorId, '2025-07-19T17:00:00.000Z'],
      ['Fender ropes', f.items.plumber, '2025-07-19T16:00:00.000Z'],
    ]);
    // The deadline the survivor did not take, and the fields, are still to be read.
    expect(merged[1]?.node).toMatchObject({ deadline: '2025-08-01', body: 'Eight metres', fields: { shop: 'the chandler' }, itemType: 'task' });
    undoOperation(f.db, f.ctx, UNKNOWN_ID);
    expect(getNode(f.db, survivorId, NOW).mergedFrom).toEqual([]);
    expect(getNode(f.db, f.items.plumber, NOW).mergedFrom).toHaveLength(1);
  });

  test('an agent does not see one that is hidden, nor what came in through it', () => {
    const f = buildFixture();
    const { houseJobs } = f.topics;
    const make = (title: string, extra: { privacy?: 'none' } = {}): string => createItem(f.db, f.ctx, { topicId: houseJobs, title, ...extra }).id;
    const [first, hidden, open, survivorId] = [make('First'), make('ZQHIDDEN between', { privacy: 'none' }), make('Open'), make('Survivor')];
    mergeNodes(f.db, f.ctx, { loserId: first, survivorId: hidden });
    mergeNodes(f.db, f.ctx, { loserId: hidden, survivorId });
    mergeNodes(f.db, f.ctx, { loserId: open, survivorId });
    // The merge made the survivor private; the user opened it again.
    editNode(f.db, f.ctx, { nodeId: survivorId, privacy: 'any' });
    expect(getNode(f.db, survivorId, NOW).mergedFrom.map((entry) => entry.node.id).sort()).toEqual([first, hidden, open].sort());
    const seen = getNode(f.db, survivorId, AGENT).mergedFrom;
    expect(seen.map((entry) => entry.node.id)).toEqual([open]);
    expect(JSON.stringify(seen)).not.toContain(hidden);
  });
});

describe('links both ways', () => {
  test('on an area, a topic, and an item, without those that lead to something hidden', () => {
    const f = buildFixture();
    const hidden = createItem(f.db, f.ctx, { topicId: f.topics.houseJobs, title: 'ZQHIDDEN visit', privacy: 'none' }).id;
    for (const nodeId of [f.areas.boat, f.topics.boatUpkeep, f.items.refreshVarnish]) {
      addLink(f.db, f.ctx, { fromNode: nodeId, toKind: 'node', toRef: f.items.lampfest });
      addLink(f.db, f.ctx, { fromNode: f.items.plumber, toKind: 'node', toRef: nodeId });
      linkRelated(f.db, f.ctx, { nodeId, otherId: hidden });
      const both = (links: ReturnType<typeof getNode>['links']) => [links.outgoing.map((entry) => entry.target?.id), links.incoming.map((entry) => entry.source.id)];
      expect(both(getNode(f.db, nodeId, NOW).links)).toEqual([[f.items.lampfest, hidden], [f.items.plumber, hidden]]);
      expect(both(getNode(f.db, nodeId, AGENT).links)).toEqual([[f.items.lampfest], [f.items.plumber]]);
    }
    const user = getAreaTree(f.db, f.areas.boat, NOW);
    expect(user.links).toEqual(getNode(f.db, f.areas.boat, NOW).links);
    expect(user.topics.find((entry) => entry.topic.id === f.topics.boatUpkeep)?.links).toEqual(getNode(f.db, f.topics.boatUpkeep, NOW).links);
    const agent = getAreaTree(f.db, f.areas.boat, AGENT);
    expect(agent.links.outgoing).toHaveLength(1);
    expect(JSON.stringify(agent)).not.toContain('ZQHIDDEN');
    expect(JSON.stringify(agent)).not.toContain(hidden);
  });
});

describe('the log and the wording of a node are whole', () => {
  test('every time a routine was done is there, also when the item is no routine any more', () => {
    const f = buildFixture();
    for (let i = 0; i < 130; i++) logRoutine(f.db, f.ctx, { itemId: f.items.watering, doneAt: new Date(Date.UTC(2025, 0, 1 + i, 9)).toISOString() });
    changeItemType(f.db, f.ctx, { itemId: f.items.watering, itemType: 'task' });
    const log = getNode(f.db, f.items.watering, NOW).routineLog;
    expect(log).toHaveLength(130);
    expect([log[0]?.doneAt, log[129]?.doneAt]).toEqual(['2025-05-10T09:00:00.000Z', '2025-01-01T09:00:00.000Z']);
  });

  test('a wording a thought had before it was filed is in the history of its node: not for an agent when the thought is hidden, and not after a scrub', () => {
    const f = buildFixture();
    const nodeId = f.items.refreshVarnish;
    const reworded = (options: typeof NOW | typeof AGENT) =>
      getNode(f.db, nodeId, options)
        .history.filter((event) => event.op === 'thought.edit')
        .map((event) => [event.before?.['text'], event.after?.['text']]);
    const filed = (privacy?: 'none'): string => {
      const { id } = captureThought(f.db, f.ctx, { text: 'first wording', matchLimit: 0, ...(privacy ? { privacy } : {}) }).thought;
      editThought(f.db, f.ctx, { thoughtId: id, text: 'second wording' });
      resolveAsSame(f.db, f.ctx, { thoughtId: id, nodeId });
      return id;
    };
    const open = filed();
    expect(reworded(NOW)).toEqual([['first wording', 'second wording']]);
    expect(reworded(AGENT)).toEqual([['first wording', 'second wording']]);
    filed('none');
    expect(reworded(NOW)).toHaveLength(2);
    expect(reworded(AGENT)).toHaveLength(1);
    scrubThought(f.db, f.ctx, { thoughtId: open });
    expect(reworded(AGENT).flat().filter((text) => text !== SCRUBBED_MARK)).toEqual([]);
  });
});

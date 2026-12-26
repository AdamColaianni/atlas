import { describe, expect, test } from 'vitest';
import { captureThought } from './capture.js';
import { DO_NEXT_LIST_ID } from './db.js';
import { markDone } from './doing.js';
import { listEvents, startBatch } from './events.js';
import { demoteArea, demoteTopic } from './made-before.js';
import { listVisibleBatches, listVisibleEvents } from './privacy.js';
import { buildFixture, ruleCode, UNKNOWN_ID } from './fixtures.js';
import {
  PULLED_FORWARD,
  addListEntry,
  addToDoNext,
  archiveList,
  createList,
  pinList,
  removeFromDoNext,
  removeListEntry,
  renameList,
  reorderListEntry,
  restoreList,
} from './lists.js';
import { getDoNext, getList, getNode, listLists, listPeriods } from './queries.js';
import { scrubThought } from './scrub.js';
import { getSetting, getSettings, setSetting } from './settings.js';
import { agentFinds, agentReadable } from './sync-sweep-cases.js';
import { archivePeriod, createPeriod, setWindow } from './time.js';
import { undoBatch, undoOperation } from './undo.js';
import { archiveNode, changeItemType, createItem, editNode, emptyTrash, mergeNodes, moveNode, promoteItem, renameNode, trashNode } from './tree.js';

describe('lists', () => {
  test('create from a selection, rename, archive, restore', () => {
    const f = buildFixture();
    const list = createList(f.db, f.ctx, { title: 'Before the season', areaId: f.areas.theater, nodeIds: [f.items.mendMarionette, f.topics.stageBuild, f.areas.boat] });
    expect(list).toMatchObject({ kind: 'manual', areaId: f.areas.theater });
    expect(getList(f.db, list.id).entries.map((entry) => entry.node.kind)).toEqual(['item', 'topic', 'area']);
    expect(renameList(f.db, f.ctx, { listId: list.id, title: 'Before autumn' }).title).toBe('Before autumn');
    archiveList(f.db, f.ctx, { listId: list.id });
    expect(listLists(f.db).map((entry) => entry.id)).not.toContain(list.id);
    expect(listLists(f.db, { includeArchived: true }).map((entry) => entry.id)).toContain(list.id);
    expect(ruleCode(() => archiveList(f.db, f.ctx, { listId: list.id }))).toBe('is_archived');
    restoreList(f.db, f.ctx, { listId: list.id });
    expect(listLists(f.db)[0]?.id).toBe(DO_NEXT_LIST_ID);
  });

  test('add, remove, and reorder entries', () => {
    const f = buildFixture();
    const list = createList(f.db, f.ctx, { title: 'Errands' });
    addListEntry(f.db, f.ctx, { listId: list.id, nodeId: f.items.refreshVarnish });
    addListEntry(f.db, f.ctx, { listId: list.id, nodeId: f.items.plumber, note: 'morning' });
    addListEntry(f.db, f.ctx, { listId: list.id, nodeId: f.items.fenderRopes, place: 'start' });
    const order = (): string[] => getList(f.db, list.id).entries.map((entry) => entry.node.title);
    expect(order()).toEqual(['Fender ropes', 'Varnish refresh', 'Book the plumber']);
    const before = listEvents(f.db, { limit: 5000 }).length;
    reorderListEntry(f.db, f.ctx, { listId: list.id, nodeId: f.items.plumber, place: { before: f.items.refreshVarnish } });
    expect(listEvents(f.db, { limit: 5000 })).toHaveLength(before + 1);
    expect(order()).toEqual(['Fender ropes', 'Book the plumber', 'Varnish refresh']);
    expect(getList(f.db, list.id).entries[1]?.note).toBe('morning');
    removeListEntry(f.db, f.ctx, { listId: list.id, nodeId: f.items.fenderRopes });
    expect(order()).toEqual(['Book the plumber', 'Varnish refresh']);
    expect(getNode(f.db, f.items.fenderRopes).node.title).toBe('Fender ropes');
    expect(ruleCode(() => addListEntry(f.db, f.ctx, { listId: list.id, nodeId: f.items.refreshVarnish }))).toBe('already_listed');
    expect(ruleCode(() => removeListEntry(f.db, f.ctx, { listId: list.id, nodeId: f.items.fenderRopes }))).toBe('not_listed');
    expect(ruleCode(() => addListEntry(f.db, f.ctx, { listId: UNKNOWN_ID, nodeId: f.items.refreshVarnish }))).toBe('not_found');
  });

  test('entries are pointers that survive move, rename, and promote', () => {
    const f = buildFixture();
    const list = createList(f.db, f.ctx, { title: 'Errands', nodeIds: [f.items.fenderRopes] });
    addToDoNext(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    moveNode(f.db, f.ctx, { nodeId: f.items.fenderRopes, parentId: f.topics.boatUpkeep });
    renameNode(f.db, f.ctx, { nodeId: f.items.fenderRopes, title: 'Winter fender ropes' });
    const entry = (): { title: string; address: string; kind: string } | undefined => {
      const node = getList(f.db, list.id).entries[0]?.node;
      return node && { title: node.title, address: node.address, kind: node.kind };
    };
    expect(entry()).toEqual({ title: 'Winter fender ropes', address: 'Boat › Upkeep › Winter fender ropes', kind: 'item' });
    promoteItem(f.db, f.ctx, { itemId: f.items.fenderRopes });
    expect(entry()).toEqual({ title: 'Winter fender ropes', address: 'Boat › Winter fender ropes', kind: 'topic' });
    expect(getDoNext(f.db).entries.map((e) => e.node.address)).toEqual(['Boat › Winter fender ropes']);
    // No list entry row was rewritten by any of that.
    expect(listEvents(f.db, { entity: 'list_entries', limit: 5000 })).toHaveLength(2);
  });

  test('an entry for a topic shows its progress; an archived target moves to the history bucket', () => {
    const f = buildFixture();
    createItem(f.db, f.ctx, { topicId: f.topics.stageBuild, title: 'Label the cables' });
    markDone(f.db, f.ctx, { nodeId: f.items.hangCurtain });
    const list = createList(f.db, f.ctx, { title: 'Now', nodeIds: [f.topics.stageBuild, f.items.refreshVarnish, f.items.plumber, f.items.fenderRopes] });
    markDone(f.db, f.ctx, { nodeId: f.items.plumber });
    archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    trashNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    expect(getList(f.db, list.id).entries.map((entry) => [entry.node.title, entry.bucket, entry.progress])).toEqual([
      ['Folding stage build', 'left', { done: 1, total: 2 }],
      ['Varnish refresh', 'archived', null],
      ['Book the plumber', 'finished', null],
    ]);
  });

  test('a rule list is computed and cannot be edited by hand', () => {
    const f = buildFixture();
    const list = createList(f.db, f.ctx, { title: 'Open boat tasks', kind: 'rule', rule: { itemType: 'task', status: 'open', areaId: f.areas.boat } });
    expect(getList(f.db, list.id).entries.map((entry) => entry.node.title).sort()).toEqual(['Fender ropes', 'Varnish refresh']);
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(getList(f.db, list.id).entries.map((entry) => entry.node.title)).toEqual(['Fender ropes']);
    expect(ruleCode(() => addListEntry(f.db, f.ctx, { listId: list.id, nodeId: f.items.plumber }))).toBe('computed_list');
    expect(ruleCode(() => createList(f.db, f.ctx, { title: 'No rule', kind: 'rule' }))).toBe('invalid_input');
    expect(ruleCode(() => createList(f.db, f.ctx, { title: 'Bad rule', kind: 'rule', rule: { colour: 'red' } as never }))).toBe('invalid_input');
  });

  test('a rule for the state Kept holds the items that are not things to do', () => {
    const f = buildFixture();
    const make = (rule: Parameters<typeof createList>[2]['rule']) => createList(f.db, f.ctx, { title: 'Kept', kind: 'rule', rule });
    const titles = (listId: string, viewer: 'user' | 'agent' = 'user') => getList(f.db, listId, { viewer }).entries.map((entry) => entry.node.title).sort();
    const kept = make({ kept: true });
    expect(kept.rule).toEqual({ kept: true });
    // No task, no routine (it has a status), and no topic, project or not.
    expect(titles(kept.id)).toEqual(['Bake the walnut loaf', 'Lampfest', "Prompter's notes on tangled strings"]);
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(titles(kept.id)).not.toContain('Varnish refresh');
    // It follows an item's type, both ways.
    changeItemType(f.db, f.ctx, { itemId: f.items.fenderRopes, itemType: 'fact' });
    changeItemType(f.db, f.ctx, { itemId: f.items.walnutLoaf, itemType: 'task' });
    expect(titles(kept.id)).toEqual(['Fender ropes', 'Lampfest', "Prompter's notes on tangled strings"]);
    // The rule's other tests narrow it, and an agent reads only what it may see.
    expect(titles(make({ kept: true, areaId: f.areas.boat }).id)).toEqual(['Fender ropes']);
    expect(titles(make({ kept: true, itemType: 'date' }).id)).toEqual(['Lampfest']);
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    expect(titles(kept.id, 'agent')).toEqual(['Lampfest', "Prompter's notes on tangled strings"]);
    // An archived one stays as the list's history; a trashed one goes.
    archiveNode(f.db, f.ctx, { nodeId: f.items.prompterNotes });
    trashNode(f.db, f.ctx, { nodeId: f.items.lampfest });
    expect(getList(f.db, kept.id).entries.map((entry) => [entry.node.title, entry.bucket]).sort()).toEqual([
      ['Fender ropes', 'left'],
      ["Prompter's notes on tangled strings", 'archived'],
    ]);
    expect(ruleCode(() => make({ kept: true, status: 'open' }))).toBe('invalid_input');
    expect(ruleCode(() => make({ kept: false } as never))).toBe('invalid_input');
  });

  test('a period list cannot be renamed or edited by hand', () => {
    const f = buildFixture();
    const list = listLists(f.db).find((entry) => entry.periodId === f.periods.autumn);
    expect(ruleCode(() => renameList(f.db, f.ctx, { listId: list?.id ?? '', title: 'x' }))).toBe('computed_list');
    expect(ruleCode(() => addListEntry(f.db, f.ctx, { listId: list?.id ?? '', nodeId: f.items.plumber }))).toBe('computed_list');
  });
});

describe('a list made by a period rule', () => {
  const inPeriod = (f: ReturnType<typeof buildFixture>, nodeId: string, periodId = f.periods.summerTour): void =>
    void setWindow(f.db, f.ctx, { nodeId, window: { kind: 'period', periodId } });
  const shape = (f: ReturnType<typeof buildFixture>, listId: string, viewer?: 'agent') =>
    getList(f.db, listId, viewer ? { viewer } : {}).entries.map((entry) => [entry.node.id, entry.inherited, entry.inheritedFrom, entry.bucket]);
  const periodList = (f: ReturnType<typeof buildFixture>, periodId = f.periods.summerTour): string =>
    listLists(f.db, { includeArchived: true }).find((entry) => entry.periodId === periodId)?.id ?? '';

  test('holds what the period\'s own list holds: scheduled things, and the items that inherit from a project topic', () => {
    const f = buildFixture();
    const rule = createList(f.db, f.ctx, { title: 'Tour jobs', kind: 'rule', rule: { periodId: f.periods.summerTour } });
    expect(rule).toMatchObject({ kind: 'rule', rule: { periodId: f.periods.summerTour }, periodId: null });
    expect(shape(f, rule.id)).toEqual([]);
    inPeriod(f, f.items.refreshVarnish);
    inPeriod(f, f.items.plumber);
    inPeriod(f, f.topics.stageBuild);
    inPeriod(f, f.items.fenderRopes, f.periods.autumn);
    markDone(f.db, f.ctx, { nodeId: f.items.plumber });
    const own = shape(f, periodList(f));
    expect(shape(f, rule.id)).toEqual(own);
    // A scheduled topic is in it, with the item that takes the period from it right after.
    expect(own).toContainEqual([f.topics.stageBuild, false, null, 'left']);
    expect(own).toContainEqual([f.items.hangCurtain, true, f.topics.stageBuild, 'left']);
    expect(own).toContainEqual([f.items.plumber, false, null, 'finished']);
    expect(own.map(([id]) => id)).not.toContain(f.items.fenderRopes);
    // It follows the period as things come and go, and is still computed.
    inPeriod(f, f.items.fenderRopes);
    expect(shape(f, rule.id)).toEqual(shape(f, periodList(f)));
    expect(shape(f, rule.id).map(([id]) => id)).toContain(f.items.fenderRopes);
    expect(ruleCode(() => addListEntry(f.db, f.ctx, { listId: rule.id, nodeId: f.items.watering }))).toBe('computed_list');
  });

  test('the rule\'s other tests narrow the period, keeping its order', () => {
    const f = buildFixture();
    for (const id of [f.items.refreshVarnish, f.items.plumber, f.topics.stageBuild]) inPeriod(f, id);
    markDone(f.db, f.ctx, { nodeId: f.items.plumber });
    const titles = (rule: Parameters<typeof createList>[2]['rule']): string[] =>
      getList(f.db, createList(f.db, f.ctx, { title: 'Narrowed', kind: 'rule', rule }).id).entries.map((entry) => entry.node.title);
    expect(titles({ periodId: f.periods.summerTour, status: 'open' })).toEqual(['Varnish refresh', 'Folding stage build', 'Hang the new curtain']);
    expect(titles({ periodId: f.periods.summerTour, status: 'done' })).toEqual(['Book the plumber']);
    expect(titles({ periodId: f.periods.summerTour, areaId: f.areas.theater })).toEqual(['Folding stage build', 'Hang the new curtain']);
    expect(titles({ periodId: f.periods.autumn })).toEqual([]);
    // Kept in a period: its items with no status, and not a topic that is no project.
    for (const id of [f.items.lampfest, f.topics.stagecraft]) inPeriod(f, id);
    expect(titles({ periodId: f.periods.summerTour })).toContain('Stagecraft');
    expect(titles({ periodId: f.periods.summerTour, kept: true })).toEqual(['Lampfest']);
  });

  test('the period must exist; an archived one is allowed', () => {
    const f = buildFixture();
    expect(ruleCode(() => createList(f.db, f.ctx, { title: 'No period', kind: 'rule', rule: { periodId: UNKNOWN_ID } }))).toBe('not_found');
    expect(ruleCode(() => createList(f.db, f.ctx, { title: 'Bad id', kind: 'rule', rule: { periodId: 'spring' } }))).toBe('invalid_input');
    expect(listLists(f.db).map((list) => list.title)).not.toContain('No period');
    inPeriod(f, f.items.refreshVarnish);
    archivePeriod(f.db, f.ctx, { periodId: f.periods.summerTour });
    const rule = createList(f.db, f.ctx, { title: 'After the tour', kind: 'rule', rule: { periodId: f.periods.summerTour } });
    // The period's own list was archived with it; the rule list is a list of its own.
    expect(rule.archivedAt).toBeNull();
    expect(shape(f, rule.id)).toEqual(shape(f, periodList(f)));
    expect(shape(f, rule.id).map(([id]) => id)).toEqual([f.items.refreshVarnish]);
  });

  test('a period whose creation is undone leaves the rule list in place and empty', () => {
    const f = buildFixture();
    const opId = '01HZZZZZZZZZZZZZZZZZZZZPR1';
    const period = createPeriod(f.db, { ...f.ctx, opId }, { title: 'Winter 2026', startDate: '2026-01-01', endDate: '2026-03-31' }).id;
    const rule = createList(f.db, f.ctx, { title: 'Winter jobs', kind: 'rule', rule: { periodId: period } });
    undoOperation(f.db, f.ctx, opId);
    expect(listPeriods(f.db, { includeArchived: true }).map((entry) => entry.id)).not.toContain(period);
    expect(getList(f.db, rule.id)).toMatchObject({ list: { title: 'Winter jobs', rule: { periodId: period } }, entries: [] });
    expect(getList(f.db, rule.id, { viewer: 'agent' }).entries).toEqual([]);
    expect(listLists(f.db).map((list) => list.id)).toContain(rule.id);
    // It can still be renamed, pinned, and archived; a new list cannot name the period.
    expect(renameList(f.db, f.ctx, { listId: rule.id, title: 'Summer' }).title).toBe('Summer');
    expect(pinList(f.db, f.ctx, { listId: rule.id, areaId: f.areas.boat }).areaId).toBe(f.areas.boat);
    expect(archiveList(f.db, f.ctx, { listId: rule.id }).archivedAt).not.toBeNull();
    expect(ruleCode(() => createList(f.db, f.ctx, { title: 'Again', kind: 'rule', rule: { periodId: period } }))).toBe('not_found');
  });

  test('an agent makes one, and reads in it only what it may see, as in the period\'s own list', () => {
    const f = buildFixture();
    const agent = { actor: 'agent:claude', now: f.ctx.now };
    for (const id of [f.items.refreshVarnish, f.items.plumber]) inPeriod(f, id);
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    const rule = createList(f.db, agent, { title: 'Tour jobs', kind: 'rule', rule: { periodId: f.periods.summerTour } });
    expect(shape(f, rule.id, 'agent')).toEqual(shape(f, periodList(f), 'agent'));
    expect(shape(f, rule.id, 'agent').map(([id]) => id)).toEqual([f.items.plumber]);
    expect(shape(f, rule.id).map(([id]) => id).sort()).toEqual([f.items.refreshVarnish, f.items.plumber].sort());
    expect(listLists(f.db, { viewer: 'agent' }).map((list) => list.id)).toContain(rule.id);
  });
});

describe('changing a list\'s pin', () => {
  test('pins a list to an area, moves it, and makes it global, with one event each', () => {
    const f = buildFixture();
    const list = createList(f.db, f.ctx, { title: 'Errands', nodeIds: [f.items.refreshVarnish] });
    const before = listEvents(f.db, { limit: 5000 }).length;
    expect(pinList(f.db, f.ctx, { listId: list.id, areaId: f.areas.boat })).toMatchObject({ id: list.id, areaId: f.areas.boat, title: 'Errands' });
    const events = listEvents(f.db, { limit: 5000 });
    expect(events).toHaveLength(before + 1);
    expect(listEvents(f.db, { entity: 'lists', entityId: list.id, limit: 10 }).map((event) => event.op)).toContain('list.pin');
    expect(pinList(f.db, f.ctx, { listId: list.id, areaId: f.areas.house }).areaId).toBe(f.areas.house);
    expect(pinList(f.db, f.ctx, { listId: list.id, areaId: null }).areaId).toBeNull();
    // Its entries are untouched.
    expect(getList(f.db, list.id).entries.map((entry) => entry.node.id)).toEqual([f.items.refreshVarnish]);
  });

  test('a rule list and an archived list can be pinned; an archived area takes a pin, as it does for a new list', () => {
    const f = buildFixture();
    const rule = createList(f.db, f.ctx, { title: 'Open tasks', kind: 'rule', rule: { status: 'open' } });
    expect(pinList(f.db, f.ctx, { listId: rule.id, areaId: f.areas.theater }).areaId).toBe(f.areas.theater);
    archiveList(f.db, f.ctx, { listId: rule.id });
    expect(pinList(f.db, f.ctx, { listId: rule.id, areaId: f.areas.boat })).toMatchObject({ areaId: f.areas.boat });
    expect(listLists(f.db).map((list) => list.id)).not.toContain(rule.id);
    archiveNode(f.db, f.ctx, { nodeId: f.areas.cookbook });
    expect(pinList(f.db, f.ctx, { listId: rule.id, areaId: f.areas.cookbook }).areaId).toBe(f.areas.cookbook);
    expect(createList(f.db, f.ctx, { title: 'Packing', areaId: f.areas.cookbook }).areaId).toBe(f.areas.cookbook);
  });

  test('a new name can be saved with the pin: both apply, or neither does', () => {
    const f = buildFixture();
    const list = createList(f.db, f.ctx, { title: 'Errands' });
    const row = () => listLists(f.db, { includeArchived: true }).find((entry) => entry.id === list.id);
    const opId = '01HZZZZZZZZZZZZZZZZZZZZPN2';
    const before = listEvents(f.db, { limit: 5000 }).length;
    expect(pinList(f.db, { ...f.ctx, opId }, { listId: list.id, areaId: f.areas.boat, title: 'Repairs' })).toMatchObject({ areaId: f.areas.boat, title: 'Repairs' });
    expect(listEvents(f.db, { limit: 5000 })).toHaveLength(before + 1);
    // A refused pin leaves the name as it was.
    trashNode(f.db, f.ctx, { nodeId: f.areas.cookbook });
    expect(ruleCode(() => pinList(f.db, f.ctx, { listId: list.id, areaId: f.areas.cookbook, title: 'Packing' }))).toBe('is_trashed');
    expect(ruleCode(() => pinList(f.db, f.ctx, { listId: list.id, areaId: f.topics.boatUpkeep, title: 'Packing' }))).toBe('wrong_kind');
    expect(ruleCode(() => pinList(f.db, f.ctx, { listId: list.id, areaId: null, title: ' ' }))).toBe('invalid_input');
    expect(row()).toMatchObject({ areaId: f.areas.boat, title: 'Repairs' });
    // One undo takes both back.
    undoOperation(f.db, f.ctx, opId);
    expect(row()).toMatchObject({ areaId: null, title: 'Errands' });
  });

  test('undo of a pin puts the list back in an area only: it follows a merge, and is refused when the area is gone or no longer an area', () => {
    const pinnedThenMoved = (other: (f: ReturnType<typeof buildFixture>) => void, batch = false) => {
      const f = buildFixture();
      const list = createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.cookbook }).id;
      const opId = '01HZZZZZZZZZZZZZZZZZZZZPN3';
      const batchId = batch ? startBatch(f.db, { actor: 'user', summary: 'Change a list', now: f.ctx.now ?? new Date() }).id : undefined;
      pinList(f.db, { ...f.ctx, opId, ...(batchId === undefined ? {} : { batchId }) }, { listId: list, areaId: f.areas.boat });
      other(f);
      const code = ruleCode(() => (batchId === undefined ? undoOperation(f.db, f.ctx, opId) : undoBatch(f.db, f.ctx, batchId)));
      return { f, code, areaId: listLists(f.db).find((entry) => entry.id === list)?.areaId };
    };
    for (const batch of [false, true]) {
      const plain = pinnedThenMoved(() => undefined, batch);
      expect([plain.code, plain.areaId]).toEqual([null, plain.f.areas.cookbook]);
      // A trashed area still holds its lists, so the pin goes back to it.
      const trashed = pinnedThenMoved((f) => void trashNode(f.db, f.ctx, { nodeId: f.areas.cookbook }), batch);
      expect([trashed.code, trashed.areaId]).toEqual([null, trashed.f.areas.cookbook]);
      const merged = pinnedThenMoved((f) => void mergeNodes(f.db, f.ctx, { loserId: f.areas.cookbook, survivorId: f.areas.house }), batch);
      expect([merged.code, merged.areaId]).toEqual([null, merged.f.areas.house]);
      const demoted = pinnedThenMoved((f) => void demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house }), batch);
      expect([demoted.code, demoted.areaId]).toEqual(['undo_conflict', demoted.f.areas.boat]);
      // The list was never left pinned to a topic, so the topic can still change level.
      expect(() => ruleCode(() => demoteTopic(demoted.f.db, demoted.f.ctx, { topicId: demoted.f.areas.cookbook, intoTopicId: demoted.f.topics.houseJobs }))).not.toThrow();
      const removed = pinnedThenMoved((f) => {
        trashNode(f.db, f.ctx, { nodeId: f.areas.cookbook });
        emptyTrash(f.db, f.ctx);
      }, batch);
      expect([removed.code, removed.areaId]).toEqual(['undo_conflict', removed.f.areas.boat]);
    }
  });

  test('undoing the undo of a new list pins it again only to an area', () => {
    const f = buildFixture();
    const opId = '01HZZZZZZZZZZZZZZZZZZZZPN4';
    const list = createList(f.db, { ...f.ctx, opId }, { title: 'Packing', areaId: f.areas.cookbook }).id;
    const undo = undoOperation(f.db, f.ctx, opId);
    demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house });
    expect(ruleCode(() => undoOperation(f.db, f.ctx, undo.opId))).toBe('undo_conflict');
    expect(listLists(f.db, { includeArchived: true }).map((entry) => entry.id)).not.toContain(list);
  });

  test('undo puts the pin back', () => {
    const f = buildFixture();
    const list = createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.boat });
    const opId = '01HZZZZZZZZZZZZZZZZZZZZPN1';
    pinList(f.db, { ...f.ctx, opId }, { listId: list.id, areaId: null });
    expect(listLists(f.db).find((entry) => entry.id === list.id)?.areaId).toBeNull();
    undoOperation(f.db, f.ctx, opId);
    expect(listLists(f.db).find((entry) => entry.id === list.id)?.areaId).toBe(f.areas.boat);
  });

  test('refuses Do next, a period list, and anything a new list could not be pinned to', () => {
    const f = buildFixture();
    const list = createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.boat });
    const pinned = (): string | null | undefined => listLists(f.db, { includeArchived: true }).find((entry) => entry.id === list.id)?.areaId;
    expect(ruleCode(() => pinList(f.db, f.ctx, { listId: DO_NEXT_LIST_ID, areaId: f.areas.boat }))).toBe('system_list');
    expect(ruleCode(() => pinList(f.db, f.ctx, { listId: DO_NEXT_LIST_ID, areaId: null }))).toBe('system_list');
    const ofPeriod = listLists(f.db).find((entry) => entry.periodId === f.periods.autumn)?.id ?? '';
    expect(ruleCode(() => pinList(f.db, f.ctx, { listId: ofPeriod, areaId: f.areas.boat }))).toBe('computed_list');
    // The same refusals `createList` gives for the area it pins to.
    const both = (areaId: string): (string | null)[] => [
      ruleCode(() => pinList(f.db, f.ctx, { listId: list.id, areaId })),
      ruleCode(() => createList(f.db, f.ctx, { title: 'Another', areaId })),
    ];
    expect(both(f.topics.boatUpkeep)).toEqual(['wrong_kind', 'wrong_kind']);
    expect(both(f.items.plumber)).toEqual(['wrong_kind', 'wrong_kind']);
    expect(both(UNKNOWN_ID)).toEqual(['not_found', 'not_found']);
    trashNode(f.db, f.ctx, { nodeId: f.areas.cookbook });
    expect(both(f.areas.cookbook)).toEqual(['is_trashed', 'is_trashed']);
    expect(ruleCode(() => pinList(f.db, f.ctx, { listId: UNKNOWN_ID, areaId: f.areas.house }))).toBe('not_found');
    expect(ruleCode(() => pinList(f.db, f.ctx, { listId: list.id } as never))).toBe('invalid_input');
    expect(ruleCode(() => pinList(f.db, f.ctx, { listId: list.id, areaId: 'boat' }))).toBe('invalid_input');
    expect(pinned()).toBe(f.areas.boat);
  });

  test('a pin follows a merged area to its survivor, and a demoted area to the area it went into', () => {
    const f = buildFixture();
    const list = createList(f.db, f.ctx, { title: 'Errands' });
    pinList(f.db, f.ctx, { listId: list.id, areaId: f.areas.cookbook });
    demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house });
    expect(listLists(f.db).find((entry) => entry.id === list.id)?.areaId).toBe(f.areas.house);
    expect(ruleCode(() => pinList(f.db, f.ctx, { listId: list.id, areaId: f.areas.cookbook }))).toBe('wrong_kind');
  });
});

describe('a list\'s pin as an agent sees it', () => {
  const agent = { actor: 'agent:claude', now: new Date('2025-07-19T15:00:00.000Z') };
  const agentLists = (f: ReturnType<typeof buildFixture>): string[] => listLists(f.db, { includeArchived: true, viewer: 'agent' }).map((list) => list.id);

  test('an agent pins a list among what it can see', () => {
    const f = buildFixture();
    const list = createList(f.db, f.ctx, { title: 'Errands' });
    expect(pinList(f.db, agent, { listId: list.id, areaId: f.areas.house }).areaId).toBe(f.areas.house);
    expect(pinList(f.db, agent, { listId: list.id, areaId: null }).areaId).toBeNull();
  });

  test('a private area is refused to an agent in the words of a missing one, and the list stays where it was', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    const list = createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.house });
    const message = (areaId: string): string => {
      try {
        pinList(f.db, agent, { listId: list.id, areaId });
        return 'pinned';
      } catch (error) {
        return (error as Error).message.replace(areaId, 'ID');
      }
    };
    expect(ruleCode(() => pinList(f.db, agent, { listId: list.id, areaId: f.areas.boat }))).toBe('not_found');
    expect(message(f.areas.boat)).toBe(message(UNKNOWN_ID));
    expect(ruleCode(() => createList(f.db, agent, { title: 'Another', areaId: f.areas.boat }))).toBe('not_found');
    expect(listLists(f.db).find((entry) => entry.id === list.id)?.areaId).toBe(f.areas.house);
  });

  test('a list the user pins to a private area leaves the agent\'s sight, with the event that pinned it', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    const list = createList(f.db, f.ctx, { title: 'Errands', nodeIds: [f.items.plumber] });
    expect(agentLists(f)).toContain(list.id);
    pinList(f.db, f.ctx, { listId: list.id, areaId: f.areas.boat });
    expect(agentLists(f)).not.toContain(list.id);
    expect(ruleCode(() => getList(f.db, list.id, { viewer: 'agent' }))).toBe('not_found');
    // The agent cannot move it, unpin it, or read where it went.
    expect(ruleCode(() => pinList(f.db, agent, { listId: list.id, areaId: null }))).toBe('not_found');
    expect(ruleCode(() => pinList(f.db, agent, { listId: list.id, areaId: f.areas.house }))).toBe('not_found');
    expect(ruleCode(() => renameList(f.db, agent, { listId: list.id, title: 'x' }))).toBe('not_found');
    const seen = JSON.stringify(listVisibleEvents(f.db, { limit: 5000 }, { viewer: 'agent' }));
    expect(seen).not.toContain(f.areas.boat);
    expect(listVisibleEvents(f.db, { entityId: list.id, limit: 100 }, { viewer: 'agent' }).map((event) => event.op)).not.toContain('list.pin');
    // Unpinned by the user, it is open again; the events that hold the private area's id stay hidden.
    pinList(f.db, f.ctx, { listId: list.id, areaId: null });
    expect(agentLists(f)).toContain(list.id);
    expect(JSON.stringify(listVisibleEvents(f.db, { limit: 5000 }, { viewer: 'agent' }))).not.toContain(f.areas.boat);
  });
});

describe('Do next', () => {
  test('is the one system list and cannot be renamed or archived', () => {
    const f = buildFixture();
    expect(getDoNext(f.db)).toMatchObject({ limit: 5, room: 5, list: { id: DO_NEXT_LIST_ID, kind: 'system' } });
    expect(ruleCode(() => renameList(f.db, f.ctx, { listId: DO_NEXT_LIST_ID, title: 'Today' }))).toBe('system_list');
    expect(ruleCode(() => archiveList(f.db, f.ctx, { listId: DO_NEXT_LIST_ID }))).toBe('system_list');
  });

  test('refuses to exceed its limit of five, by either way in', () => {
    const f = buildFixture();
    const made = Array.from({ length: 6 }, (_, i) => createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: `Task ${i}` }).id);
    for (const nodeId of made.slice(0, 5)) addToDoNext(f.db, f.ctx, { nodeId });
    expect(ruleCode(() => addToDoNext(f.db, f.ctx, { nodeId: made[5] ?? '' }))).toBe('do_next_full');
    expect(ruleCode(() => addListEntry(f.db, f.ctx, { listId: DO_NEXT_LIST_ID, nodeId: made[5] ?? '' }))).toBe('do_next_full');
    expect(getDoNext(f.db)).toMatchObject({ room: 0 });
    removeFromDoNext(f.db, f.ctx, { nodeId: made[0] ?? '' });
    expect(addToDoNext(f.db, f.ctx, { nodeId: made[5] ?? '' }).nodeId).toBe(made[5]);
    expect(ruleCode(() => removeFromDoNext(f.db, f.ctx, { nodeId: made[0] ?? '' }))).toBe('not_listed');
  });

  test('the limit comes from settings', () => {
    const f = buildFixture();
    setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 2 });
    expect(getSetting(f.db, 'do_next_limit')).toBe(2);
    addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    addToDoNext(f.db, f.ctx, { nodeId: f.items.plumber });
    expect(ruleCode(() => addToDoNext(f.db, f.ctx, { nodeId: f.items.fenderRopes }))).toBe('do_next_full');
    expect(ruleCode(() => setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 0 }))).toBe('invalid_input');
    setSetting(f.db, f.ctx, { key: 'do_next_limit', value: null });
    expect(getSettings(f.db)).toMatchObject({ do_next_limit: 5, timezone: 'UTC', timeline_opens: 'today' });
    setSetting(f.db, f.ctx, { key: 'sidebar_width', value: 280 });
    expect(getSettings(f.db)['sidebar_width']).toBe(280);
  });

  test('an item whose window has not opened is allowed, noted as pulled forward, and keeps its window', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.mendMarionette, window: { kind: 'month', month: '2025-09' } });
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'week', start: '2025-07-14' } });
    expect(addToDoNext(f.db, f.ctx, { nodeId: f.items.mendMarionette }).note).toBe(PULLED_FORWARD);
    expect(addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish }).note).toBeNull();
    expect(addToDoNext(f.db, f.ctx, { nodeId: f.items.plumber }).note).toBeNull();
    expect(getNode(f.db, f.items.mendMarionette).node).toMatchObject({ windowKind: 'month', windowStart: '2025-09-01' });
  });

  test('finishing, archiving, or trashing takes an item off; done and archived things cannot go on', () => {
    const f = buildFixture();
    for (const nodeId of [f.items.refreshVarnish, f.items.plumber, f.items.fenderRopes]) addToDoNext(f.db, f.ctx, { nodeId });
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    archiveNode(f.db, f.ctx, { nodeId: f.items.plumber });
    trashNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    expect(getDoNext(f.db).entries).toEqual([]);
    expect(ruleCode(() => addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish }))).toBe('already_done');
    expect(ruleCode(() => addToDoNext(f.db, f.ctx, { nodeId: f.items.plumber }))).toBe('is_archived');
    expect(ruleCode(() => addToDoNext(f.db, f.ctx, { nodeId: f.items.fenderRopes }))).toBe('is_trashed');
  });

  test('a project topic can be on Do next, and finishing it there is a separate act', () => {
    const f = buildFixture();
    addToDoNext(f.db, f.ctx, { nodeId: f.topics.stageBuild });
    expect(getDoNext(f.db).entries[0]?.node).toMatchObject({ kind: 'topic', status: 'open' });
  });
});

describe('Do next as an agent sees it', () => {
  test('room counts only visible entries; the real limit still holds, and the refusal does not count hidden ones', () => {
    const f = buildFixture();
    setSetting(f.db, f.ctx, { key: 'do_next_limit', value: 3 });
    addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    addToDoNext(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    const agent = { actor: 'agent:claude', now: f.ctx.now };

    expect(getDoNext(f.db)).toMatchObject({ limit: 3, room: 1 });
    expect(getDoNext(f.db, { viewer: 'agent' })).toMatchObject({ limit: 3, room: 3, entries: [] });
    addToDoNext(f.db, agent, { nodeId: f.items.plumber });
    expect(getDoNext(f.db, { viewer: 'agent' })).toMatchObject({ room: 2 });

    let details: unknown;
    try {
      addToDoNext(f.db, agent, { nodeId: f.items.mendMarionette });
    } catch (error) {
      expect((error as { code: string }).code).toBe('do_next_full');
      details = (error as { details: unknown }).details;
    }
    expect(details).toEqual({ limit: 3 });
    expect(ruleCode(() => addToDoNext(f.db, f.ctx, { nodeId: f.items.mendMarionette }))).toBe('do_next_full');
  });
});


/**
 * A list has no privacy of its own: it is hidden because its area is. When
 * the area stops being one (removed with the trash, or made a topic of an
 * area agents can read), the list is unpinned and archived, and agents still
 * cannot read it.
 */
describe('a list put away when its private area goes', () => {
  const agent = { actor: 'agent:claude', now: new Date('2025-07-19T15:00:00.000Z') };
  type F = ReturnType<typeof buildFixture>;
  const WAYS: Record<string, (f: F, ctx?: F['ctx']) => void> = {
    emptyTrash: (f) => {
      trashNode(f.db, f.ctx, { nodeId: f.areas.boat });
      emptyTrash(f.db, f.ctx);
    },
    demoteArea: (f, ctx = f.ctx) => void demoteArea(f.db, ctx, { areaId: f.areas.boat, intoAreaId: f.areas.house }),
  };
  /** A list pinned to the private Boat area, with a note on an entry whose node agents can read. */
  function secretList(f: F): string {
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    const list = createList(f.db, f.ctx, { title: 'SECRETLIST', areaId: f.areas.boat, nodeIds: [f.items.plumber] }).id;
    addListEntry(f.db, f.ctx, { listId: list, nodeId: f.items.watering, note: 'SECRETNOTE' });
    return list;
  }
  /** Everything an agent can do to find the list or what was typed on it. */
  function expectHidden(f: F, list: string): void {
    expect(listLists(f.db, { includeArchived: true, viewer: 'agent' }).map((entry) => entry.id)).not.toContain(list);
    expect(ruleCode(() => getList(f.db, list, { viewer: 'agent' }))).toBe('not_found');
    expect(getNode(f.db, f.items.watering, { viewer: 'agent' }).lists.map((entry) => entry.list.id)).not.toContain(list);
    const readable = agentReadable(f.db);
    expect(['SECRETLIST', 'SECRETNOTE', list].filter((text) => agentFinds(f.db, text, readable))).toEqual([]);
    for (const act of [
      () => renameList(f.db, agent, { listId: list, title: 'x' }),
      () => restoreList(f.db, agent, { listId: list }),
      () => pinList(f.db, agent, { listId: list, areaId: f.areas.house }),
      () => addListEntry(f.db, agent, { listId: list, nodeId: f.items.walnutLoaf }),
      () => removeListEntry(f.db, agent, { listId: list, nodeId: f.items.watering }),
    ]) {
      expect(ruleCode(act)).toBe('not_found');
    }
  }

  for (const [way, go] of Object.entries(WAYS)) {
    test(`${way}: the list is unpinned and archived in the same operation, and an agent still cannot read it`, () => {
      const f = buildFixture();
      const list = secretList(f);
      expectHidden(f, list);
      go(f);
      // The user still has it, whole, among the archived lists.
      const mine = getList(f.db, list);
      expect(mine.list).toMatchObject({ title: 'SECRETLIST', areaId: null });
      expect(mine.list.archivedAt).not.toBeNull();
      expect(mine.entries.map((entry) => entry.note)).toEqual([null, 'SECRETNOTE']);
      const event = listEvents(f.db, { entityId: list, limit: 100 }).at(-1);
      expect(event).toMatchObject({ op: way === 'emptyTrash' ? 'trash.empty' : 'area.demote', entity: 'lists' });
      expect(event?.before).toMatchObject({ area_id: f.areas.boat, hidden_from_agents: 0 });
      expect(event?.after).toMatchObject({ area_id: null, archived_at: mine.list.archivedAt, hidden_from_agents: 1 });
      expectHidden(f, list);
    });

    test(`${way}: restoring it, renaming it, and adding to it leave it hidden; pinning it decides again`, () => {
      const f = buildFixture();
      const list = secretList(f);
      go(f);
      expect(restoreList(f.db, f.ctx, { listId: list }).archivedAt).toBeNull();
      renameList(f.db, f.ctx, { listId: list, title: 'SECRETLIST two' });
      addListEntry(f.db, f.ctx, { listId: list, nodeId: f.items.walnutLoaf, note: 'SECRETNOTE two' });
      archiveList(f.db, f.ctx, { listId: list });
      restoreList(f.db, f.ctx, { listId: list });
      // Saving "global" again changes nothing, so it does not show the list either.
      pinList(f.db, f.ctx, { listId: list, areaId: null, title: 'SECRETLIST three' });
      expectHidden(f, list);
      // Pinned to another private area, it is hidden as any list there is.
      editNode(f.db, f.ctx, { nodeId: f.areas.cookbook, privacy: 'none' });
      pinList(f.db, f.ctx, { listId: list, areaId: f.areas.cookbook });
      expectHidden(f, list);
      // Pinned by the user to an area agents read, it is theirs to read, and stays so when unpinned.
      pinList(f.db, f.ctx, { listId: list, areaId: f.areas.house });
      expect(getList(f.db, list, { viewer: 'agent' }).list.title).toBe('SECRETLIST three');
      pinList(f.db, f.ctx, { listId: list, areaId: null });
      expect(listLists(f.db, { viewer: 'agent' }).map((entry) => entry.id)).toContain(list);
    });

    test(`${way}: a list that was archived already keeps the time it was archived`, () => {
      const f = buildFixture();
      const list = secretList(f);
      const archivedAt = archiveList(f.db, { ...f.ctx, now: new Date('2025-07-01T09:00:00.000Z') }, { listId: list }).archivedAt;
      go(f);
      expect(getList(f.db, list).list).toMatchObject({ areaId: null, archivedAt });
      expectHidden(f, list);
    });

    test(`${way}: a list in an area agents can read is unpinned or moved, and is not archived`, () => {
      const f = buildFixture();
      const list = createList(f.db, f.ctx, { title: 'Boat things', areaId: f.areas.boat, nodeIds: [f.items.plumber] }).id;
      go(f);
      expect(getList(f.db, list, { viewer: 'agent' }).list).toMatchObject({ areaId: way === 'emptyTrash' ? null : f.areas.house, archivedAt: null });
    });
  }

  test('demoteArea into another private area moves the pin there', () => {
    const f = buildFixture();
    const list = secretList(f);
    editNode(f.db, f.ctx, { nodeId: f.areas.house, privacy: 'none' });
    const result = demoteArea(f.db, f.ctx, { areaId: f.areas.boat, intoAreaId: f.areas.house });
    expect([result.listsRepinned, result.listsArchived]).toEqual([1, 0]);
    expect(getList(f.db, list).list).toMatchObject({ areaId: f.areas.house, archivedAt: null });
    expect(ruleCode(() => getList(f.db, list, { viewer: 'agent' }))).toBe('not_found');
  });

  test('demoteArea says how many lists it archived, and undo puts each back exactly: alone, and in a batch', () => {
    for (const batch of [false, true]) {
      const f = buildFixture();
      const list = secretList(f);
      const archived = createList(f.db, f.ctx, { title: 'SECRETOLD', areaId: f.areas.boat }).id;
      archiveList(f.db, { ...f.ctx, now: new Date('2025-07-01T09:00:00.000Z') }, { listId: archived });
      const rows = (): unknown => f.db.prepare(`SELECT * FROM lists ORDER BY id`).all();
      const before = rows();
      const opId = '01HZZZZZZZZZZZZZZZZZZZZPA1';
      const batchId = batch ? startBatch(f.db, { actor: 'user', summary: 'Tidy areas', now: f.ctx.now ?? new Date() }).id : undefined;
      const result = demoteArea(f.db, { ...f.ctx, opId, ...(batchId === undefined ? {} : { batchId }) }, { areaId: f.areas.boat, intoAreaId: f.areas.house });
      expect([result.listsRepinned, result.listsArchived]).toEqual([0, 2]);
      expectHidden(f, list);
      if (batchId === undefined) undoOperation(f.db, f.ctx, opId);
      else undoBatch(f.db, f.ctx, batchId);
      expect(rows()).toEqual(before);
      expect(getNode(f.db, f.areas.boat).node.kind).toBe('area');
      // Pinned to the private area again, it is hidden as it was before.
      expectHidden(f, list);
      expect(getList(f.db, list).list).toMatchObject({ areaId: f.areas.boat, archivedAt: null });
    }
  });

  test('an earlier pin or archive cannot be undone past it into the open', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    const list = createList(f.db, f.ctx, { title: 'SECRETLIST', areaId: f.areas.house }).id;
    const pinned = '01HZZZZZZZZZZZZZZZZZZZZPA2';
    pinList(f.db, { ...f.ctx, opId: pinned }, { listId: list, areaId: f.areas.boat });
    const archived = '01HZZZZZZZZZZZZZZZZZZZZPA3';
    archiveList(f.db, { ...f.ctx, opId: archived }, { listId: list });
    WAYS['demoteArea']?.(f);
    // The pin it would restore was changed since.
    expect(ruleCode(() => undoOperation(f.db, f.ctx, pinned))).toBe('undo_conflict');
    // Undoing the archive is a restore: the list stays unpinned and hidden.
    undoOperation(f.db, f.ctx, archived);
    expect(getList(f.db, list).list).toMatchObject({ areaId: null, archivedAt: null });
    expect(listLists(f.db, { includeArchived: true, viewer: 'agent' }).map((entry) => entry.id)).not.toContain(list);
  });

  test('nothing that happens later to the topic the area became, or to the area around it, shows the list', () => {
    type Later = (f: F) => void;
    const later: Record<string, Later> = {
      'the topic is trashed and removed': (f) => {
        trashNode(f.db, f.ctx, { nodeId: f.areas.boat });
        emptyTrash(f.db, f.ctx);
      },
      'the topic is moved to another open area': (f) => void moveNode(f.db, f.ctx, { nodeId: f.areas.boat, parentId: f.areas.theater }),
      'the topic is merged into an open topic': (f) => void mergeNodes(f.db, f.ctx, { loserId: f.areas.boat, survivorId: f.topics.houseJobs }),
      'the area around it is removed': (f) => {
        trashNode(f.db, f.ctx, { nodeId: f.areas.house });
        emptyTrash(f.db, f.ctx);
      },
      // The list no longer follows the topic: only a pin shows it.
      "the topic's privacy is switched off": (f) => void editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'any' }),
    };
    for (const [name, act] of Object.entries(later)) {
      const f = buildFixture();
      const list = secretList(f);
      WAYS['demoteArea']?.(f);
      // The topic can still change level: no list is left pinned to it.
      expect(f.db.prepare(`SELECT count(*) AS n FROM lists WHERE area_id = ?`).get(f.areas.boat)).toEqual({ n: 0 });
      act(f);
      expect([name, listLists(f.db, { includeArchived: true, viewer: 'agent' }).map((entry) => entry.id).includes(list)]).toEqual([name, false]);
      expect(ruleCode(() => getList(f.db, list, { viewer: 'agent' }))).toBe('not_found');
    }
  });

  test('undoing the demote and undoing that undo (redo) leave it hidden, alone and in a batch', () => {
    for (const batch of [false, true]) {
      const f = buildFixture();
      const list = secretList(f);
      const opId = '01HZZZZZZZZZZZZZZZZZZZZPA4';
      const batchId = batch ? startBatch(f.db, { actor: 'user', summary: 'Tidy areas', now: f.ctx.now ?? new Date() }).id : undefined;
      demoteArea(f.db, { ...f.ctx, opId, ...(batchId === undefined ? {} : { batchId }) }, { areaId: f.areas.boat, intoAreaId: f.areas.house });
      const row = (): unknown => f.db.prepare(`SELECT area_id, archived_at IS NOT NULL AS archived, hidden_from_agents FROM lists WHERE id = ?`).get(list);
      const putAway = row();
      expect(putAway).toEqual({ area_id: null, archived: 1, hidden_from_agents: 1 });
      let undo = batchId === undefined ? undoOperation(f.db, f.ctx, opId) : undoBatch(f.db, f.ctx, batchId);
      expect(row()).toEqual({ area_id: f.areas.boat, archived: 0, hidden_from_agents: 0 });
      expectHidden(f, list);
      // Redo, undo, redo: each is the undo of the one before.
      for (const expected of [putAway, { area_id: f.areas.boat, archived: 0, hidden_from_agents: 0 }, putAway]) {
        undo = undoOperation(f.db, f.ctx, undo.opId);
        expect(row()).toEqual(expected);
        expectHidden(f, list);
      }
    }
  });

  for (const [way, go] of Object.entries(WAYS)) {
    test(`${way}: a later pin undone puts the list back as it was put away, hidden; so does the undo of a restore or a rename`, () => {
      const f = buildFixture();
      const list = secretList(f);
      go(f);
      editNode(f.db, f.ctx, { nodeId: f.areas.cookbook, privacy: 'none' });
      const row = (): unknown => f.db.prepare(`SELECT area_id, hidden_from_agents FROM lists WHERE id = ?`).get(list);
      for (const areaId of [f.areas.cookbook, f.areas.house]) {
        const opId = areaId === f.areas.cookbook ? '01HZZZZZZZZZZZZZZZZZZZZPA5' : '01HZZZZZZZZZZZZZZZZZZZZPA6';
        pinList(f.db, { ...f.ctx, opId }, { listId: list, areaId, title: 'SECRETLIST pinned' });
        expect(row()).toEqual({ area_id: areaId, hidden_from_agents: 0 });
        const undo = undoOperation(f.db, f.ctx, opId);
        expect(row()).toEqual({ area_id: null, hidden_from_agents: 1 });
        expectHidden(f, list);
        // And the pin made again by undoing the undo is a pin: the area decides.
        const redo = undoOperation(f.db, f.ctx, undo.opId);
        expect(row()).toEqual({ area_id: areaId, hidden_from_agents: 0 });
        undoOperation(f.db, f.ctx, redo.opId);
        expect(row()).toEqual({ area_id: null, hidden_from_agents: 1 });
        expectHidden(f, list);
      }
      const acts: [string, (ctx: F['ctx']) => void][] = [
        ['01HZZZZZZZZZZZZZZZZZZZZPA7', (ctx) => void restoreList(f.db, ctx, { listId: list })],
        ['01HZZZZZZZZZZZZZZZZZZZZPA8', (ctx) => void renameList(f.db, ctx, { listId: list, title: 'SECRETLIST again' })],
        ['01HZZZZZZZZZZZZZZZZZZZZPA9', (ctx) => void addListEntry(f.db, ctx, { listId: list, nodeId: f.items.walnutLoaf, note: 'SECRETNOTE more' })],
      ];
      for (const [opId, act] of acts) {
        act({ ...f.ctx, opId });
        expectHidden(f, list);
        const undo = undoOperation(f.db, f.ctx, opId);
        expectHidden(f, list);
        undoOperation(f.db, f.ctx, undo.opId);
        expectHidden(f, list);
      }
    });

    test(`${way}: a scrub that names its title, and a second emptying of the trash, leave it hidden`, () => {
      const f = buildFixture();
      const list = secretList(f);
      go(f);
      const copy = captureThought(f.db, f.ctx, { text: 'SECRETLIST', privacy: 'none' }).thought.id;
      scrubThought(f.db, f.ctx, { thoughtId: copy });
      expectHidden(f, list);
      trashNode(f.db, f.ctx, { nodeId: f.items.walnutLoaf });
      trashNode(f.db, f.ctx, { nodeId: f.items.watering });
      emptyTrash(f.db, f.ctx);
      expect(f.db.prepare(`SELECT area_id, hidden_from_agents FROM lists WHERE id = ?`).get(list)).toEqual({ area_id: null, hidden_from_agents: 1 });
      expect(listLists(f.db, { includeArchived: true, viewer: 'agent' }).map((entry) => entry.id)).not.toContain(list);
      expect(agentFinds(f.db, 'SECRETLIST')).toBe(false);
    });

    test(`${way}: what the list was called while it was put away stays out of an agent's history after the user pins it to an open area`, () => {
      const f = buildFixture();
      editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
      const list = createList(f.db, f.ctx, { title: 'SECRETLIST one', areaId: f.areas.boat, nodeIds: [f.items.plumber] }).id;
      renameList(f.db, f.ctx, { listId: list, title: 'SECRETLIST two' });
      go(f);
      renameList(f.db, f.ctx, { listId: list, title: 'SECRETLIST three' });
      restoreList(f.db, f.ctx, { listId: list });
      const batchId = startBatch(f.db, { actor: 'user', summary: 'Show the list', now: f.ctx.now ?? new Date() }).id;
      pinList(f.db, { ...f.ctx, batchId }, { listId: list, areaId: f.areas.theater, title: 'Public name' });
      expect(getList(f.db, list, { viewer: 'agent' }).list.title).toBe('Public name');
      const readable = agentReadable(f.db);
      expect(agentFinds(f.db, 'SECRETLIST', readable)).toBe(false);
      // The pin that showed it holds the old name, so it and its batch are not an agent's to read.
      expect(listVisibleEvents(f.db, { entityId: list, limit: 100 }, { viewer: 'agent' }).map((event) => event.op)).toEqual([]);
      expect(listVisibleBatches(f.db, {}, { viewer: 'agent' }).map((entry) => entry.id)).not.toContain(batchId);
      // What happens to it from now on is history an agent reads.
      renameList(f.db, f.ctx, { listId: list, title: 'Public again' });
      expect(listVisibleEvents(f.db, { entityId: list, limit: 100 }, { viewer: 'agent' }).map((event) => event.op)).toEqual(['list.rename']);
    });
  }

  test('the mark is only ever on a list with no pin, and an agent cannot set or clear it', () => {
    const f = buildFixture();
    const list = secretList(f);
    WAYS['demoteArea']?.(f);
    expect(() => f.db.exec(`UPDATE lists SET area_id = '${f.areas.house}' WHERE id = '${list}'`)).toThrow();
    expect(() => f.db.exec(`UPDATE lists SET hidden_from_agents = 2 WHERE id = '${list}'`)).toThrow();
    expect(ruleCode(() => pinList(f.db, agent, { listId: list, areaId: f.areas.house }))).toBe('not_found');
    // A new list, and one pinned and unpinned by hand, never carry it.
    const other = createList(f.db, f.ctx, { title: 'Errands', areaId: f.areas.cookbook }).id;
    pinList(f.db, f.ctx, { listId: other, areaId: null });
    expect(f.db.prepare(`SELECT hidden_from_agents FROM lists WHERE id = ?`).get(other)).toEqual({ hidden_from_agents: 0 });
  });

  test('a list the user unpinned from a private area is open, whatever happens to the area later', () => {
    const f = buildFixture();
    const list = secretList(f);
    pinList(f.db, f.ctx, { listId: list, areaId: null });
    WAYS['emptyTrash']?.(f);
    expect(getList(f.db, list, { viewer: 'agent' }).list).toMatchObject({ areaId: null, archivedAt: null });
  });
});

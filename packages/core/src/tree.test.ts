import { describe, expect, test } from 'vitest';
import { captureThought, resolveAsNew, resolveAsSame } from './capture.js';
import { markDone, setWaiting } from './doing.js';
import { listEvents, selectRow, selectRows } from './events.js';
import { buildFixture, ruleCode, UNKNOWN_ID } from './fixtures.js';
import { addLink, linkRelated } from './links.js';
import { addListEntry, addToDoNext, createList } from './lists.js';
import { addStep, demoteTopic, resolveAsPart } from './made-before.js';
import { getAreaTree, getDoNext, getList, getNode, getThought, listAreas, listTrash, search } from './queries.js';
import { removeStep, tickStep } from './steps.js';
import { setDeadline, setWindow } from './time.js';
import {
  archiveNode,
  changeItemType,
  createArea,
  createItem,
  createTopic,
  editNode,
  emptyTrash,
  mergeNodes,
  moveNode,
  promoteItem,
  renameNode,
  reorderNode,
  restoreNode,
  setAreaState,
  setProject,
  trashNode,
} from './tree.js';

const titles = (nodes: { node: { title: string } }[]): string[] => nodes.map((entry) => entry.node.title);

describe('creating', () => {
  test('an area, a topic in it, and an item in that, each with the columns of its kind', () => {
    const f = buildFixture();
    const area = createArea(f.db, f.ctx, { title: 'Money', areaKind: 'area' });
    const topic = createTopic(f.db, f.ctx, { areaId: area.id, title: 'Subscriptions', defaultType: 'fact' });
    const item = createItem(f.db, f.ctx, { topicId: topic.id, title: 'Music plan is 11 a month' });
    expect(area).toMatchObject({ kind: 'area', parentId: null, areaState: 'current', itemType: null, isProject: null, status: null });
    expect(topic).toMatchObject({ kind: 'topic', parentId: area.id, isProject: false, defaultType: 'fact', areaKind: null, status: null });
    expect(item).toMatchObject({ kind: 'item', itemType: 'fact', status: null, areaState: null, isProject: null });
    expect(item.address).toBe('Money › Subscriptions › Music plan is 11 a month');
    expect(item.areaId).toBe(area.id);
  });

  test('a task gets an open status; a project topic too', () => {
    const f = buildFixture();
    expect(createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Wash it' }).status).toBe('open');
    expect(createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Repaint', isProject: true }).status).toBe('open');
  });

  test('an area can start with the topics of its kind', () => {
    const f = buildFixture();
    const area = createArea(f.db, f.ctx, { title: 'Bike', areaKind: 'asset', starterTopics: true });
    expect(getAreaTree(f.db, area.id).topics.map((t) => t.topic.title)).toEqual(['Schedule', 'History', 'To buy', 'To-dos']);
  });

  test('refuses a fourth level and a skipped level', () => {
    const f = buildFixture();
    expect(ruleCode(() => createItem(f.db, f.ctx, { topicId: f.items.refreshVarnish, title: 'Deeper' }))).toBe('bad_parent');
    expect(ruleCode(() => createItem(f.db, f.ctx, { topicId: f.areas.boat, title: 'Flat pile' }))).toBe('bad_parent');
    expect(ruleCode(() => createTopic(f.db, f.ctx, { areaId: f.topics.boatUpkeep, title: 'Subtopic' }))).toBe('bad_parent');
    expect(ruleCode(() => createTopic(f.db, f.ctx, { areaId: UNKNOWN_ID, title: 'x' }))).toBe('not_found');
    expect(ruleCode(() => createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: '   ' }))).toBe('invalid_input');
  });
});

describe('editing', () => {
  test('rename, body, fields, default type', () => {
    const f = buildFixture();
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: 'Book the plumber for August' });
    const edited = editNode(f.db, f.ctx, { nodeId: f.items.plumber, body: 'Ask about the mooring.', fields: { phone: '555-0100' } });
    expect(edited).toMatchObject({ title: 'Book the plumber for August', body: 'Ask about the mooring.', fields: { phone: '555-0100' } });
    expect(editNode(f.db, f.ctx, { nodeId: f.topics.boatChandlery, defaultType: 'link' }).defaultType).toBe('link');
    expect(ruleCode(() => editNode(f.db, f.ctx, { nodeId: f.items.plumber, defaultType: 'task' }))).toBe('wrong_kind');
    expect(ruleCode(() => editNode(f.db, f.ctx, { nodeId: f.items.plumber, areaKind: 'role' }))).toBe('wrong_kind');
  });

  test('a topic becomes a project and back; an area changes state', () => {
    const f = buildFixture();
    expect(setProject(f.db, f.ctx, { topicId: f.topics.boatUpkeep, isProject: true })).toMatchObject({ isProject: true, status: 'open' });
    expect(setProject(f.db, f.ctx, { topicId: f.topics.boatUpkeep, isProject: false })).toMatchObject({ isProject: false, status: null });
    expect(setAreaState(f.db, f.ctx, { areaId: f.areas.boat, areaState: 'reference' }).areaState).toBe('reference');
    expect(ruleCode(() => setAreaState(f.db, f.ctx, { areaId: f.topics.boatUpkeep, areaState: 'current' }))).toBe('wrong_kind');
  });
});

describe('moving and reordering', () => {
  test('move changes the address and history records the old one', () => {
    const f = buildFixture();
    const moved = moveNode(f.db, f.ctx, { nodeId: f.items.fenderRopes, parentId: f.topics.boatUpkeep, place: 'start' });
    expect(moved.address).toBe('Boat › Upkeep › Fender ropes');
    expect(titles(getAreaTree(f.db, f.areas.boat).topics[0]?.items ?? [])).toEqual(['Fender ropes', 'Varnish refresh']);
    const event = listEvents(f.db, { entity: 'nodes', entityId: f.items.fenderRopes }).at(-1);
    expect(event?.op).toBe('node.move');
    expect(event?.before?.['parent_id']).toBe(f.topics.boatChandlery);
  });

  test('a topic moves to another area with its items', () => {
    const f = buildFixture();
    moveNode(f.db, f.ctx, { nodeId: f.topics.boatChandlery, parentId: f.areas.house });
    expect(getNode(f.db, f.items.fenderRopes).node.address).toBe('House › Chandlery › Fender ropes');
  });

  test('refuses a move that breaks the three levels', () => {
    const f = buildFixture();
    expect(ruleCode(() => moveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, parentId: f.areas.house }))).toBe('bad_parent');
    expect(ruleCode(() => moveNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep, parentId: f.topics.boatChandlery }))).toBe('bad_parent');
    expect(ruleCode(() => moveNode(f.db, f.ctx, { nodeId: f.areas.boat, parentId: f.areas.house }))).toBe('bad_parent');
    expect(ruleCode(() => moveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, parentId: f.items.plumber }))).toBe('bad_parent');
  });

  test('reorder writes exactly one row', () => {
    const f = buildFixture();
    const a = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'A' });
    const b = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'B' });
    const before = listEvents(f.db, { limit: 5000 }).length;
    reorderNode(f.db, f.ctx, { nodeId: b.id, place: { before: f.items.refreshVarnish } });
    expect(listEvents(f.db, { limit: 5000 })).toHaveLength(before + 1);
    const order = (): string[] => titles(getAreaTree(f.db, f.areas.boat).topics[0]?.items ?? []);
    expect(order()).toEqual(['B', 'Varnish refresh', 'A']);
    reorderNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, place: 'end' });
    expect(order()).toEqual(['B', 'A', 'Varnish refresh']);
    reorderNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, place: { after: b.id } });
    expect(order()).toEqual(['B', 'Varnish refresh', 'A']);
    reorderNode(f.db, f.ctx, { nodeId: a.id, place: 'start' });
    expect(order()).toEqual(['A', 'B', 'Varnish refresh']);
    expect(ruleCode(() => reorderNode(f.db, f.ctx, { nodeId: a.id, place: { before: f.items.plumber } }))).toBe('not_found');
  });

  test('areas reorder among themselves', () => {
    const f = buildFixture();
    reorderNode(f.db, f.ctx, { nodeId: f.areas.house, place: 'start' });
    expect(listAreas(f.db).map((entry) => entry.area.title)).toEqual(['House', 'Puppet theater', 'Boat', 'Cookbook']);
  });
});

describe('changing type', () => {
  test('an idea becomes a task and gains a status; a task becoming a fact loses it', () => {
    const f = buildFixture();
    expect(getNode(f.db, f.items.walnutLoaf).node).toMatchObject({ itemType: 'idea', status: null });
    expect(changeItemType(f.db, f.ctx, { itemId: f.items.walnutLoaf, itemType: 'task' })).toMatchObject({ itemType: 'task', status: 'open' });
    markDone(f.db, f.ctx, { nodeId: f.items.walnutLoaf });
    expect(changeItemType(f.db, f.ctx, { itemId: f.items.walnutLoaf, itemType: 'fact' })).toMatchObject({ itemType: 'fact', status: null, doneAt: null });
  });

  test('the fields of the old type are kept, and changing back restores them', () => {
    const f = buildFixture();
    const { id } = createItem(f.db, f.ctx, { topicId: f.topics.boatChandlery, title: 'Rope shop', itemType: 'link', fields: { url: 'https://rope.example' } });
    expect(changeItemType(f.db, f.ctx, { itemId: id, itemType: 'task' }).fields).toEqual({ url: 'https://rope.example' });
    expect(changeItemType(f.db, f.ctx, { itemId: id, itemType: 'routine', fields: { rhythm: 'weekly' } }).fields).toEqual({ url: 'https://rope.example', rhythm: 'weekly' });
    expect(changeItemType(f.db, f.ctx, { itemId: id, itemType: 'link', fields: { rhythm: null } })).toMatchObject({ itemType: 'link', fields: { url: 'https://rope.example' } });
  });

  test('what it waits on stays while it is waiting, and goes with the waiting', () => {
    const f = buildFixture();
    setWaiting(f.db, f.ctx, { nodeId: f.items.plumber, waitingOn: 'the shop to call back' });
    expect(changeItemType(f.db, f.ctx, { itemId: f.items.plumber, itemType: 'routine' })).toMatchObject({ status: 'waiting', fields: { waitingOn: 'the shop to call back' } });
    expect(changeItemType(f.db, f.ctx, { itemId: f.items.plumber, itemType: 'task', fields: { rhythm: 'weekly' } })).toMatchObject({ status: 'waiting', fields: { waitingOn: 'the shop to call back' } });
    expect(changeItemType(f.db, f.ctx, { itemId: f.items.plumber, itemType: 'fact' })).toMatchObject({ status: null, fields: { rhythm: 'weekly' } });
    expect(getNode(f.db, f.items.plumber).node.fields).not.toHaveProperty('waitingOn');
  });

  test('a date item keeps its type while a window counts back from its date', () => {
    const f = buildFixture();
    const change = (ctx = f.ctx) => changeItemType(f.db, ctx, { itemId: f.items.lampfest, itemType: 'task' });
    setWindow(f.db, f.ctx, { nodeId: f.items.mendMarionette, window: { kind: 'relative', nodeId: f.items.lampfest, days: 14 } });
    expect(change).toThrow('The window of "Mend the marionette for Lampfest" counts back from the date of "Lampfest".');
    expect(ruleCode(change)).toBe('wrong_type');
    expect(getNode(f.db, f.items.mendMarionette).node.effectiveEnd).toBe('2025-09-19');
    // One an agent may not see is not named to it.
    editNode(f.db, f.ctx, { nodeId: f.items.mendMarionette, privacy: 'none' });
    expect(ruleCode(() => change({ actor: 'agent:claude', now: f.ctx.now }))).toBe('private');

    // Finished, it has no window to lose; and with a deadline, that is what windows count back from.
    markDone(f.db, f.ctx, { nodeId: f.items.mendMarionette });
    expect(change()).toMatchObject({ itemType: 'task', fields: { date: '2025-09-20' } });
    changeItemType(f.db, f.ctx, { itemId: f.items.lampfest, itemType: 'date' });
    setWindow(f.db, f.ctx, { nodeId: f.items.readCues, window: { kind: 'relative', nodeId: f.items.lampfest, days: 3 } });
    setDeadline(f.db, f.ctx, { nodeId: f.items.lampfest, deadline: '2025-09-18' });
    change();
    expect(getNode(f.db, f.items.readCues).node.effectiveEnd).toBe('2025-09-17');
  });

  test('only items have a type', () => {
    const f = buildFixture();
    expect(ruleCode(() => changeItemType(f.db, f.ctx, { itemId: f.topics.boatUpkeep, itemType: 'task' }))).toBe('wrong_kind');
  });
});

describe('promote and demote (rule 3)', () => {
  test('an item private through its topic stays private as a topic beside it', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep, privacy: 'none' });
    expect(promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish })).toMatchObject({ kind: 'topic', privacy: 'none', effectivePrivacy: 'none' });
    // Under a private area it goes on inheriting, and an open one gets nothing of its own.
    editNode(f.db, f.ctx, { nodeId: f.areas.house, privacy: 'none' });
    expect(promoteItem(f.db, f.ctx, { itemId: f.items.plumber })).toMatchObject({ privacy: null, effectivePrivacy: 'none' });
    expect(promoteItem(f.db, f.ctx, { itemId: f.items.readCues })).toMatchObject({ privacy: null, effectivePrivacy: 'any' });
  });

  function promoted() {
    const f = buildFixture();
    const id = f.items.mendMarionette;
    const first = addStep(f.db, f.ctx, { itemId: id, title: 'Read the admin guide' });
    const second = addStep(f.db, f.ctx, { itemId: id, title: 'Set up a rehearsal stand' });
    tickStep(f.db, f.ctx, { stepId: first.id });
    const { thought } = captureThought(f.db, f.ctx, { text: 'marionette: try the ash handle' });
    const part = resolveAsPart(f.db, f.ctx, { thoughtId: thought.id, nodeId: id });
    const original = captureThought(f.db, f.ctx, { text: 'mend the marionette' }).thought;
    resolveAsSame(f.db, f.ctx, { thoughtId: original.id, nodeId: id });
    setWindow(f.db, f.ctx, { nodeId: id, window: { kind: 'month', month: '2025-09' } });
    setDeadline(f.db, f.ctx, { nodeId: id, deadline: '2025-09-19' });
    addLink(f.db, f.ctx, { fromNode: id, toKind: 'url', toRef: 'https://example.test/guide' });
    addToDoNext(f.db, f.ctx, { nodeId: id });
    const list = createList(f.db, f.ctx, { title: 'Mending list', nodeIds: [id] });
    const topic = promoteItem(f.db, f.ctx, { itemId: id });
    return { f, id, first, second, partStep: part.step, partThought: thought, original, list, topic };
  }

  test('promoting creates a topic in the same area, right after the old topic', () => {
    const { f, id, topic } = promoted();
    expect(topic).toMatchObject({ id, kind: 'topic', parentId: f.areas.theater, isProject: true, status: 'open', itemType: null });
    expect(getAreaTree(f.db, f.areas.theater).topics.map((t) => t.topic.title)).toEqual([
      'On the workbench',
      'Mend the marionette for Lampfest',
      'Stagecraft',
      'Folding stage build',
      'Performances',
    ]);
  });

  test('its steps become items, in order, done ones done', () => {
    const { f, id, first, second } = promoted();
    const children = getNode(f.db, id).children;
    expect(children.map((c) => [c.title, c.status])).toEqual([
      ['Read the admin guide', 'done'],
      ['Set up a rehearsal stand', 'open'],
      ['marionette: try the ash handle', 'open'],
    ]);
    expect(children.map((c) => c.id).slice(0, 2)).toEqual([first.id, second.id]);
    expect(selectRows(f.db, `SELECT id FROM steps WHERE item_id = :id`, { id })).toEqual([]);
  });

  test('it carries its window, deadline, links, list entries, thoughts, and history', () => {
    const { f, id, list, original, partThought, partStep } = promoted();
    const detail = getNode(f.db, id);
    expect(detail.node).toMatchObject({ windowKind: 'month', windowStart: '2025-09-01', deadline: '2025-09-19', repeatCount: 1 });
    expect(detail.links.outgoing.map((entry) => entry.link.toRef)).toEqual(['https://example.test/guide']);
    expect(detail.lists.map((entry) => entry.list.title).sort()).toEqual(['Do next', 'Mending list']);
    expect(getList(f.db, list.id).entries[0]?.node.kind).toBe('topic');
    expect(detail.thoughts.map((thought) => thought.id)).toEqual([original.id]);
    // The thought that became a step now belongs to the item that step became.
    expect(getThought(f.db, partThought.id).nodeId).toBe(partStep?.id);
    const ops = detail.history.map((event) => event.op);
    expect(ops[0]).toBe('node.create');
    expect(ops).toContain('node.promote');
  });

  test('demoting reverses it', () => {
    const { f, id, first, partThought, partStep } = promoted();
    const item = demoteTopic(f.db, f.ctx, { topicId: id });
    expect(item).toMatchObject({ id, kind: 'item', itemType: 'task', parentId: f.topics.workbench, status: 'open', isProject: null });
    expect(item.fields).toEqual({});
    const detail = getNode(f.db, id);
    expect(detail.steps.map((step) => [step.title, step.doneAt !== null])).toEqual([
      ['Read the admin guide', true],
      ['Set up a rehearsal stand', false],
      ['marionette: try the ash handle', false],
    ]);
    expect(detail.steps[0]?.id).toBe(first.id);
    expect(detail.node).toMatchObject({ windowKind: 'month', deadline: '2025-09-19' });
    expect(detail.lists).toHaveLength(2);
    expect(getThought(f.db, partThought.id)).toMatchObject({ nodeId: id, stepId: partStep?.id, resolution: 'part' });
    expect(selectRows(f.db, `SELECT id FROM nodes WHERE parent_id = :id`, { id })).toEqual([]);
  });

  test('demoting is refused when the topic holds items that are not simple', () => {
    const f = buildFixture();
    // A fact is not a task.
    expect(ruleCode(() => demoteTopic(f.db, f.ctx, { topicId: f.topics.stagecraft, intoTopicId: f.topics.workbench }))).toBe('not_simple');
    // A task with a window would lose it.
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'someday' } });
    expect(ruleCode(() => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery }))).toBe('not_simple');
    // A task with steps would need a fourth level.
    addStep(f.db, f.ctx, { itemId: f.items.fenderRopes, title: 'Measure the old ones' });
    expect(ruleCode(() => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatChandlery, intoTopicId: f.topics.boatUpkeep }))).toBe('not_simple');
  });

  test('demoting a topic of simple tasks works and needs a destination', () => {
    const f = buildFixture();
    expect(ruleCode(() => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatChandlery }))).toBe('cannot_demote');
    expect(ruleCode(() => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatChandlery, intoTopicId: f.topics.boatChandlery }))).toBe('cannot_demote');
    const item = demoteTopic(f.db, f.ctx, { topicId: f.topics.boatChandlery, intoTopicId: f.topics.boatUpkeep });
    expect(item).toMatchObject({ kind: 'item', itemType: 'idea', status: null, address: 'Boat › Upkeep › Chandlery' });
    expect(getNode(f.db, item.id).steps.map((step) => step.title)).toEqual(['Fender ropes']);
  });

  test('a removed step becomes a trashed item and comes back as a removed step', () => {
    const f = buildFixture();
    const step = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Old idea' });
    removeStep(f.db, f.ctx, { stepId: step.id });
    promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish });
    expect(listTrash(f.db).map((node) => node.id)).toEqual([step.id]);
    demoteTopic(f.db, f.ctx, { topicId: f.items.refreshVarnish });
    expect(selectRow(f.db, `SELECT removed_at FROM steps WHERE id = :id`, { id: step.id })?.['removed_at']).not.toBeNull();
  });

  test('a routine cannot be promoted, and only items can', () => {
    const f = buildFixture();
    expect(ruleCode(() => promoteItem(f.db, f.ctx, { itemId: f.items.watering }))).toBe('cannot_promote');
    expect(ruleCode(() => promoteItem(f.db, f.ctx, { itemId: f.topics.boatUpkeep }))).toBe('wrong_kind');
  });

  test('something that is only kept becomes a plain topic', () => {
    const f = buildFixture();
    const topic = promoteItem(f.db, f.ctx, { itemId: f.items.prompterNotes });
    expect(topic).toMatchObject({ kind: 'topic', isProject: false, status: null });
    expect(demoteTopic(f.db, f.ctx, { topicId: topic.id })).toMatchObject({ itemType: 'fact', status: null });
  });
});

describe('merge', () => {
  function merged() {
    const f = buildFixture();
    const dupe = createItem(f.db, f.ctx, { topicId: f.topics.boatChandlery, title: 'Get the varnish refreshed' });
    const repeat = (nodeId: string, text: string): string => {
      const { thought } = captureThought(f.db, f.ctx, { text });
      resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId });
      return thought.id;
    };
    const t1 = repeat(f.items.refreshVarnish, 'varnish refresh');
    const t2 = repeat(dupe.id, 'get varnish refreshed');
    const t3 = repeat(dupe.id, 'varnish!!');
    const list = createList(f.db, f.ctx, { title: 'Errands', nodeIds: [dupe.id] });
    const both = createList(f.db, f.ctx, { title: 'This month', nodeIds: [dupe.id, f.items.refreshVarnish] });
    addToDoNext(f.db, f.ctx, { nodeId: dupe.id });
    addLink(f.db, f.ctx, { fromNode: dupe.id, toKind: 'url', toRef: 'https://example.test/shop' });
    addLink(f.db, f.ctx, { fromNode: f.items.fenderRopes, toKind: 'node', toRef: dupe.id });
    linkRelated(f.db, f.ctx, { nodeId: dupe.id, otherId: f.items.refreshVarnish });
    addStep(f.db, f.ctx, { itemId: dupe.id, title: 'Call the shop' });
    editNode(f.db, f.ctx, { nodeId: dupe.id, body: 'Satin, 2 tins.' });
    setDeadline(f.db, f.ctx, { nodeId: dupe.id, deadline: '2025-08-15' });
    const survivor = mergeNodes(f.db, f.ctx, { loserId: dupe.id, survivorId: f.items.refreshVarnish });
    return { f, dupe, survivor, thoughts: [t1, t2, t3], list, both };
  }

  test('the survivor keeps both sets of thoughts and the summed repeat count', () => {
    const { f, survivor, thoughts } = merged();
    expect(survivor.repeatCount).toBe(3);
    expect(getNode(f.db, survivor.id).thoughts.map((thought) => thought.id).sort()).toEqual([...thoughts].sort());
  });

  test('list entries and links move to the survivor, without duplicates or self-links', () => {
    const { f, survivor, list, both } = merged();
    const detail = getNode(f.db, survivor.id);
    expect(detail.lists.map((entry) => entry.list.title).sort()).toEqual(['Do next', 'Errands', 'This month']);
    expect(getList(f.db, list.id).entries.map((entry) => entry.node.id)).toEqual([survivor.id]);
    expect(getList(f.db, both.id).entries.map((entry) => entry.node.id)).toEqual([survivor.id]);
    expect(detail.links.outgoing.map((entry) => entry.link.toRef)).toEqual(['https://example.test/shop']);
    expect(detail.links.incoming.map((entry) => entry.source.id)).toEqual([f.items.fenderRopes]);
  });

  test('steps, notes, and a deadline the survivor lacked come along', () => {
    const { f, survivor } = merged();
    const detail = getNode(f.db, survivor.id);
    expect(detail.steps.map((step) => step.title)).toEqual(['Call the shop']);
    expect(detail.node).toMatchObject({ body: 'Satin, 2 tins.', deadline: '2025-08-15' });
  });

  test('the loser sets merged_into, lookups follow it, and it leaves every view', () => {
    const { f, dupe, survivor } = merged();
    expect(selectRow(f.db, `SELECT merged_into FROM nodes WHERE id = :id`, { id: dupe.id })?.['merged_into']).toBe(survivor.id);
    const viaOldId = getNode(f.db, dupe.id);
    expect(viaOldId.node.id).toBe(survivor.id);
    expect(viaOldId.redirectedFrom).toBe(dupe.id);
    expect(getAreaTree(f.db, f.areas.boat).topics.flatMap((topic) => titles(topic.items))).toEqual(['Varnish refresh', 'Fender ropes']);
    expect(search(f.db, { query: 'get the varnish refreshed' }).filter((hit) => hit.kind === 'node')).toEqual([]);
    // An operation given the old id acts on the survivor.
    expect(renameNode(f.db, f.ctx, { nodeId: dupe.id, title: 'Varnish refresh (satin)' }).id).toBe(survivor.id);
  });

  test('merging topics moves the items across', () => {
    const f = buildFixture();
    mergeNodes(f.db, f.ctx, { loserId: f.topics.boatChandlery, survivorId: f.topics.boatUpkeep });
    expect(titles(getAreaTree(f.db, f.areas.boat).topics[0]?.items ?? [])).toEqual(['Varnish refresh', 'Fender ropes']);
    expect(getAreaTree(f.db, f.areas.boat).topics).toHaveLength(1);
    expect(getNode(f.db, f.items.fenderRopes).node.address).toBe('Boat › Upkeep › Fender ropes');
  });

  test('refuses merging into itself or across kinds', () => {
    const f = buildFixture();
    expect(ruleCode(() => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.refreshVarnish }))).toBe('cannot_merge');
    expect(ruleCode(() => mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.topics.boatUpkeep }))).toBe('cannot_merge');
  });
});

describe('archive, restore, trash', () => {
  test('an archived item stays in place and folds at the bottom of its topic', () => {
    const f = buildFixture();
    const archived = archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(archived).toMatchObject({ parentId: f.topics.boatUpkeep, isArchived: true });
    const topic = getAreaTree(f.db, f.areas.boat).topics[0];
    expect(titles(topic?.items ?? [])).toEqual([]);
    expect(titles(topic?.archivedItems ?? [])).toEqual(['Varnish refresh']);
    expect(ruleCode(() => archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }))).toBe('is_archived');
  });

  test('archiving a topic hides what is under it without touching the children', () => {
    const f = buildFixture();
    archiveNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    const child = getNode(f.db, f.items.refreshVarnish).node;
    expect(child.archivedAt).toBeNull();
    expect(child.isArchived).toBe(true);
    expect(child.parentId).toBe(f.topics.boatUpkeep);
    const tree = getAreaTree(f.db, f.areas.boat);
    expect(tree.topics.map((t) => t.topic.title)).toEqual(['Chandlery']);
    expect(tree.archivedTopics.map((t) => t.topic.title)).toEqual(['Upkeep']);
    restoreNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    expect(getNode(f.db, f.items.refreshVarnish).node.isArchived).toBe(false);
  });

  test('archiving an area sets only its archived flag, and it comes back in the state it had', () => {
    const f = buildFixture();
    const area = archiveNode(f.db, f.ctx, { nodeId: f.areas.cookbook });
    expect(area).toMatchObject({ areaState: 'reference', isArchived: true });
    expect(area.archivedAt).not.toBeNull();
    expect(getNode(f.db, f.items.walnutLoaf).node).toMatchObject({ isArchived: true, archivedAt: null, homeAreaState: 'reference' });
    const listed = listAreas(f.db).find((entry) => entry.area.id === f.areas.cookbook)?.area;
    expect(listed).toMatchObject({ areaState: 'reference', isArchived: true });
    // The state can change while archived; it is what the area comes back as.
    expect(setAreaState(f.db, f.ctx, { areaId: f.areas.cookbook, areaState: 'current' })).toMatchObject({ areaState: 'current', isArchived: true });
    setAreaState(f.db, f.ctx, { areaId: f.areas.cookbook, areaState: 'reference' });
    expect(restoreNode(f.db, f.ctx, { nodeId: f.areas.cookbook })).toMatchObject({ areaState: 'reference', archivedAt: null, isArchived: false });
    // Archive is not a state, and restore takes no state.
    expect(ruleCode(() => setAreaState(f.db, f.ctx, { areaId: f.areas.boat, areaState: 'archive' } as never))).toBe('invalid_input');
    expect(ruleCode(() => createArea(f.db, f.ctx, { title: 'Old', areaKind: 'area', areaState: 'archive' } as never))).toBe('invalid_input');
    expect(ruleCode(() => restoreNode(f.db, f.ctx, { nodeId: f.areas.boat, areaState: 'current' } as never))).toBe('invalid_input');
  });

  test('archived things leave Do next and candidates but stay in search and history', () => {
    const f = buildFixture();
    addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    setWindow(f.db, f.ctx, { nodeId: f.items.fenderRopes, window: { kind: 'day', date: '2025-07-19' } });
    archiveNode(f.db, f.ctx, { nodeId: f.areas.boat });
    const doNext = getDoNext(f.db, { now: f.ctx.now });
    expect(doNext.entries).toEqual([]);
    expect(doNext.candidates.openWindows).toEqual([]);
    expect(search(f.db, { query: 'fender' }).map((hit) => hit.kind === 'node' && hit.node.title)).toEqual(['Fender ropes']);
    expect(getNode(f.db, f.items.refreshVarnish).history.length).toBeGreaterThan(1);
  });

  test('trash is separate from archive', () => {
    const f = buildFixture();
    const trashed = trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(trashed).toMatchObject({ isTrashed: true, archivedAt: null, parentId: f.topics.boatUpkeep });
    const topic = getAreaTree(f.db, f.areas.boat).topics[0];
    expect(topic?.items).toEqual([]);
    expect(topic?.archivedItems).toEqual([]);
    expect(search(f.db, { query: 'varnish' })).toEqual([]);
    expect(search(f.db, { query: 'varnish', includeTrashed: true })).toHaveLength(1);
    expect(listTrash(f.db).map((node) => node.id)).toEqual([f.items.refreshVarnish]);
    expect(ruleCode(() => renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'x' }))).toBe('is_trashed');
    expect(ruleCode(() => trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }))).toBe('is_trashed');
    expect(restoreNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }).isTrashed).toBe(false);
    expect(ruleCode(() => restoreNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish }))).toBe('not_archived');
  });

  test('an archived item that is then trashed comes back archived', () => {
    const f = buildFixture();
    archiveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(restoreNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish })).toMatchObject({ isTrashed: false, isArchived: true });
  });

  test('nothing is removed until the trash is emptied, and the thoughts filed under it go with it', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'new seat cushions' });
    const { node } = resolveAsNew(f.db, f.ctx, { thoughtId: thought.id, as: { kind: 'item', topicId: f.topics.boatChandlery } });
    addStep(f.db, f.ctx, { itemId: node.id, title: 'Measure' });
    addListEntry(f.db, f.ctx, { listId: createList(f.db, f.ctx, { title: 'Shopping' }).id, nodeId: node.id });
    linkRelated(f.db, f.ctx, { nodeId: node.id, otherId: f.items.fenderRopes });
    const nodeCount = (): number => Number(selectRow(f.db, `SELECT count(*) AS n FROM nodes`)?.['n']);
    const before = nodeCount();
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatChandlery });
    expect(nodeCount()).toBe(before);

    const result = emptyTrash(f.db, f.ctx);
    expect(result).toEqual({ nodes: 3, steps: 1, thoughtsDeleted: 1, sentToInbox: 0 });
    expect(nodeCount()).toBe(before - 3);
    expect(ruleCode(() => getThought(f.db, thought.id))).toBe('not_found');
    expect(ruleCode(() => getNode(f.db, node.id))).toBe('not_found');
    expect(search(f.db, { query: 'seat cushions' })).toEqual([]);
    expect(getAreaTree(f.db, f.areas.boat).topics.map((t) => t.topic.title)).toEqual(['Upkeep']);
    // The log still says what was there.
    expect(listEvents(f.db, { entity: 'nodes', entityId: node.id }).at(-1)).toMatchObject({ op: 'trash.empty', after: null });
  });

  test('emptying the trash removes removed steps and leaves everything else', () => {
    const f = buildFixture();
    const step = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Buy the brush' });
    removeStep(f.db, f.ctx, { stepId: step.id });
    expect(selectRow(f.db, `SELECT id FROM steps WHERE id = :id`, { id: step.id })).toBeDefined();
    expect(emptyTrash(f.db, f.ctx)).toEqual({ nodes: 0, steps: 1, thoughtsDeleted: 0, sentToInbox: 0 });
    expect(selectRow(f.db, `SELECT id FROM steps WHERE id = :id`, { id: step.id })).toBeUndefined();
  });
});

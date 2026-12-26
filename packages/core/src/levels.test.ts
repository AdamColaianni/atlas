import { describe, expect, test } from 'vitest';
import { captureThought, resolveAsSame } from './capture.js';
import { listEvents } from './events.js';
import { addStep, demoteArea } from './made-before.js';
import { undoOperation } from './undo.js';
import { buildFixture, ruleCode } from './fixtures.js';
import { promoteTopic } from './levels.js';
import { addListEntry, createList } from './lists.js';
import { addLink } from './links.js';
import { getAreaTree, getList, getNode, listAreas } from './queries.js';
import { tickStep } from './steps.js';
import { setWindow } from './time.js';
import { archiveNode, createArea, createItem, createTopic, editNode, renameNode, setProject } from './tree.js';

function shape(f: ReturnType<typeof buildFixture>, areaId: string): [string, string[]][] {
  return getAreaTree(f.db, areaId).topics.map((entry) => [entry.topic.title, entry.items.map((item) => item.node.title)]);
}

describe('promote a topic to an area', () => {
  test('one private through its area stays private, with everything in it', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    expect(promoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep }).area).toMatchObject({ privacy: 'none', effectivePrivacy: 'none' });
    expect(getNode(f.db, f.items.refreshVarnish).node.effectivePrivacy).toBe('none');
    expect(promoteTopic(f.db, f.ctx, { topicId: f.topics.workbench }).area.privacy).toBeNull();
  });

  test('every item moves unchanged into General, and everything follows the id', () => {
    const f = buildFixture();
    const topicId = f.topics.workbench;
    const step = addStep(f.db, f.ctx, { itemId: f.items.mendMarionette, title: 'Read the guide' });
    addStep(f.db, f.ctx, { itemId: f.items.mendMarionette, title: 'Rehearse' });
    tickStep(f.db, f.ctx, { stepId: step.id });
    const { thought } = captureThought(f.db, f.ctx, { text: 'workbench again', matchLimit: 0 });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: topicId });
    const list = createList(f.db, f.ctx, { title: 'Focus' });
    addListEntry(f.db, f.ctx, { listId: list.id, nodeId: topicId });
    addLink(f.db, f.ctx, { fromNode: topicId, toKind: 'url', toRef: 'https://example.test/net' });
    setWindow(f.db, f.ctx, { nodeId: topicId, window: { kind: 'month', month: '2025-08' } });
    editNode(f.db, f.ctx, { nodeId: topicId, privacy: 'none' });
    const itemsBefore = [f.items.mendMarionette, f.items.readCues].map((id) => getNode(f.db, id).node);

    const result = promoteTopic(f.db, f.ctx, { topicId, areaKind: 'role' });
    expect(result.area).toMatchObject({ id: topicId, kind: 'area', areaKind: 'role', areaState: 'current', parentId: null });
    expect(result.area).toMatchObject({ windowStart: '2025-08-01', privacy: 'none', repeatCount: 1, isProject: null });
    expect(result.generalTopic?.title).toBe('General');
    expect(result).not.toHaveProperty('becameTopics');
    expect(result.movedToGeneral).toEqual([f.items.mendMarionette, f.items.readCues]);
    expect(shape(f, topicId)).toEqual([['General', ['Mend the marionette for Lampfest', 'Read the Sea Witch cue list']]]);
    // No item changed level, and each keeps its steps and its own columns.
    const study = getNode(f.db, f.items.mendMarionette);
    expect(study.node.kind).toBe('item');
    expect(study.steps.map((s) => [s.title, s.doneAt !== null])).toEqual([['Read the guide', true], ['Rehearse', false]]);
    for (const before of itemsBefore) {
      const after = getNode(f.db, before.id).node;
      expect({ ...after, parentId: null, updatedAt: null, address: null, areaId: null, topicId: null, areaTitle: null, topicTitle: null }).toEqual({
        ...before,
        parentId: null,
        updatedAt: null,
        address: null,
        areaId: null,
        topicId: null,
        areaTitle: null,
        topicTitle: null,
        effectivePrivacy: 'none',
      });
    }
    expect(listAreas(f.db).map((entry) => entry.area.title)).toContain('On the workbench');
    expect(shape(f, f.areas.theater).map(([title]) => title)).toEqual(['Stagecraft', 'Folding stage build', 'Performances']);

    const detail = getNode(f.db, topicId);
    expect(detail.thoughts.map((t) => t.id)).toEqual([thought.id]);
    expect(detail.links.outgoing).toHaveLength(1);
    expect(detail.lists.map((entry) => entry.list.id)).toEqual([list.id]);
    expect(detail.history.some((event) => event.op === 'topic.promote')).toBe(true);
    expect(getList(f.db, list.id).entries[0]?.node.kind).toBe('area');
    expect(getNode(f.db, f.items.readCues).node.address).toBe('On the workbench › General › Read the Sea Witch cue list');
  });

  test('routines, archived and trashed items go into General too, and an empty topic becomes an area with no topics', () => {
    const f = buildFixture();
    addStep(f.db, f.ctx, { itemId: f.items.watering, title: 'Sort' });
    archiveNode(f.db, f.ctx, { nodeId: f.items.plumber });
    const result = promoteTopic(f.db, f.ctx, { topicId: f.topics.houseJobs });
    expect(result.movedToGeneral).toEqual([f.items.plumber, f.items.watering]);
    expect(getNode(f.db, f.items.watering)).toMatchObject({ node: { kind: 'item', itemType: 'routine' } });
    expect(getNode(f.db, f.items.watering).steps).toHaveLength(1);
    expect(getNode(f.db, f.items.plumber).node).toMatchObject({ kind: 'item', parentId: result.generalTopic?.id });
    expect(getNode(f.db, f.items.plumber).node.archivedAt).not.toBeNull();

    const empty = createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Empty' });
    const promoted = promoteTopic(f.db, f.ctx, { topicId: empty.id });
    expect(promoted).toMatchObject({ generalTopic: null, movedToGeneral: [] });
    expect(getAreaTree(f.db, empty.id).topics).toEqual([]);
  });

  test('an archived topic becomes an archived area that keeps its state, and comes back archived', () => {
    const f = buildFixture();
    archiveNode(f.db, f.ctx, { nodeId: f.topics.workbench });
    const { area } = promoteTopic(f.db, f.ctx, { topicId: f.topics.workbench, areaState: 'reference' });
    expect(area).toMatchObject({ kind: 'area', areaState: 'reference', isArchived: true });
    const back = demoteArea(f.db, f.ctx, { areaId: area.id });
    expect(back.topic).toMatchObject({ kind: 'topic', isArchived: true });
    expect(back.topic.fields['wasArea']).toEqual({ areaKind: 'area', areaState: 'reference' });
    // Promoting again remembers reference, and it is still archived.
    expect(promoteTopic(f.db, f.ctx, { topicId: area.id }).area).toMatchObject({ areaState: 'reference', isArchived: true });
  });

  test('one undo puts the whole tree back', () => {
    const f = buildFixture();
    addStep(f.db, f.ctx, { itemId: f.items.mendMarionette, title: 'Read the guide' });
    const before = shape(f, f.areas.theater);
    promoteTopic(f.db, f.ctx, { topicId: f.topics.workbench });
    const opId = listEvents(f.db).at(-1)?.opId ?? '';
    undoOperation(f.db, f.ctx, opId);
    expect(shape(f, f.areas.theater)).toEqual(before);
    expect(getNode(f.db, f.topics.workbench).node).toMatchObject({ kind: 'topic', parentId: f.areas.theater });
    expect(getNode(f.db, f.items.mendMarionette).steps.map((s) => s.title)).toEqual(['Read the guide']);
  });

  test('refuses anything that is not a topic', () => {
    const f = buildFixture();
    expect(ruleCode(() => promoteTopic(f.db, f.ctx, { topicId: f.items.refreshVarnish }))).toBe('wrong_kind');
    expect(ruleCode(() => promoteTopic(f.db, f.ctx, { topicId: f.areas.boat }))).toBe('wrong_kind');
  });
});

describe('demote an area to a topic', () => {
  test('promoting a project topic and demoting it again restores it', () => {
    const f = buildFixture();
    const topicId = f.topics.stageBuild;
    const promoted = promoteTopic(f.db, f.ctx, { topicId });
    expect(promoted.area.fields['wasTopic']).toMatchObject({ areaId: f.areas.theater, isProject: true, status: 'open' });
    const generalId = promoted.generalTopic?.id ?? '';

    const back = demoteArea(f.db, f.ctx, { areaId: topicId });
    expect(back.topic).toMatchObject({ id: topicId, kind: 'topic', parentId: f.areas.theater, isProject: true, status: 'open' });
    expect(back.topic.fields['wasTopic']).toBeUndefined();
    expect(back.topic.fields['wasArea']).toEqual({ areaKind: 'area', areaState: 'current' });
    expect(back.mergedTopicId).toBe(generalId);
    expect(shape(f, f.areas.theater).find(([title]) => title === 'Folding stage build')?.[1]).toEqual(['Hang the new curtain']);
    // The General topic is not removed: its id now leads to the topic it was merged into.
    expect(getNode(f.db, generalId)).toMatchObject({ redirectedFrom: generalId, node: { id: topicId } });
  });

  test('promote then demote gives back the same shape and the same ids, items with steps included', () => {
    const f = buildFixture();
    addStep(f.db, f.ctx, { itemId: f.items.mendMarionette, title: 'Read the guide' });
    const items = (): [string, string, number][] =>
      getAreaTree(f.db, f.areas.theater)
        .topics.filter((entry) => entry.topic.id === f.topics.workbench)
        .flatMap((entry) => entry.items.map((item): [string, string, number] => [item.node.id, item.node.kind, item.steps.total]));
    const before = items();
    const shapeBefore = shape(f, f.areas.theater);
    promoteTopic(f.db, f.ctx, { topicId: f.topics.workbench });
    // A demote puts the topic at the end of its area unless told where; its place among the topics is not remembered.
    demoteArea(f.db, f.ctx, { areaId: f.topics.workbench, place: 'start' });
    expect(items()).toEqual(before);
    expect(shape(f, f.areas.theater)).toEqual(shapeBefore);
    expect(getNode(f.db, f.topics.workbench).node).toMatchObject({ kind: 'topic', parentId: f.areas.theater });
  });

  test('after the user renames General the round trip still works; after a second topic it needs every topic simple', () => {
    const f = buildFixture();
    const renamed = promoteTopic(f.db, f.ctx, { topicId: f.topics.stageBuild });
    renameNode(f.db, f.ctx, { nodeId: renamed.generalTopic?.id ?? '', title: 'Hardware' });
    const back = demoteArea(f.db, f.ctx, { areaId: f.topics.stageBuild });
    expect(back.mergedTopicId).toBe(renamed.generalTopic?.id);
    expect(shape(f, f.areas.theater).find(([title]) => title === 'Folding stage build')?.[1]).toEqual(['Hang the new curtain']);

    // A second topic: each topic must become an item with its items as steps.
    const second = promoteTopic(f.db, f.ctx, { topicId: f.topics.stageBuild });
    const spares = createTopic(f.db, f.ctx, { areaId: f.topics.stageBuild, title: 'Spares' });
    createItem(f.db, f.ctx, { topicId: spares.id, title: 'Spare cables' });
    const twice = demoteArea(f.db, f.ctx, { areaId: f.topics.stageBuild });
    expect(twice.mergedTopicId).toBeNull();
    expect(twice.becameItems).toEqual([second.generalTopic?.id, spares.id]);
    expect(getNode(f.db, second.generalTopic?.id ?? '').steps.map((s) => s.id)).toEqual([f.items.hangCurtain]);

    // And when an item in General holds more than a step can, the demote is refused whole.
    const f2 = buildFixture();
    addStep(f2.db, f2.ctx, { itemId: f2.items.mendMarionette, title: 'Read the guide' });
    const third = promoteTopic(f2.db, f2.ctx, { topicId: f2.topics.workbench });
    createTopic(f2.db, f2.ctx, { areaId: third.area.id, title: 'Another' });
    expect(ruleCode(() => demoteArea(f2.db, f2.ctx, { areaId: third.area.id }))).toBe('not_simple');
  });

  test('an area with one topic always works, whatever its items hold', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.walnutLoaf, window: { kind: 'month', month: '2026-01' } });
    const result = demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house });
    expect(result).toMatchObject({ mergedTopicId: f.topics.untriedRecipes, becameItems: [] });
    expect(result.topic).toMatchObject({ kind: 'topic', parentId: f.areas.house, areaState: null, isProject: false });
    expect(result.topic.fields['wasArea']).toEqual({ areaKind: 'reference', areaState: 'reference' });
    expect(getNode(f.db, f.items.walnutLoaf).node).toMatchObject({
      parentId: f.areas.cookbook,
      windowStart: '2026-01-01',
      address: 'House › Cookbook › Bake the walnut loaf',
    });
  });

  test('with several topics, each becomes an item and its items become steps', () => {
    const f = buildFixture();
    setProject(f.db, f.ctx, { topicId: f.topics.boatUpkeep, isProject: true });
    const list = createList(f.db, f.ctx, { title: 'Boat things', areaId: f.areas.boat });
    const result = demoteArea(f.db, f.ctx, { areaId: f.areas.boat, intoAreaId: f.areas.house });
    expect(result.becameItems).toEqual([f.topics.boatUpkeep, f.topics.boatChandlery]);
    expect(result.mergedTopicId).toBeNull();
    expect(result.listsRepinned).toBe(1);
    expect(getList(f.db, list.id).list.areaId).toBe(f.areas.house);
    const tree = getAreaTree(f.db, f.areas.house);
    const boat = tree.topics.find((entry) => entry.topic.id === f.areas.boat);
    expect(boat?.items.map((item) => [item.node.title, item.node.itemType, item.steps.total])).toEqual([
      ['Upkeep', 'task', 1],
      ['Chandlery', 'idea', 1],
    ]);
    expect(getNode(f.db, f.topics.boatUpkeep).steps.map((s) => s.id)).toEqual([f.items.refreshVarnish]);
  });

  test('refused whole when a topic holds something a step cannot, and nothing changes', () => {
    const f = buildFixture();
    const before = listEvents(f.db).length;
    // "Prompter's notes on tangled strings" is a fact, which a step cannot be.
    expect(ruleCode(() => demoteArea(f.db, f.ctx, { areaId: f.areas.theater, intoAreaId: f.areas.boat }))).toBe('not_simple');
    expect(listEvents(f.db)).toHaveLength(before);
    expect(getNode(f.db, f.areas.theater).node.kind).toBe('area');
  });

  test('needs a destination, and not itself', () => {
    const f = buildFixture();
    expect(ruleCode(() => demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook }))).toBe('cannot_demote');
    expect(ruleCode(() => demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.cookbook }))).toBe('cannot_demote');
    expect(ruleCode(() => demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.topics.boatUpkeep }))).toBe('wrong_kind');
  });

  test('an area with no topics becomes an empty topic', () => {
    const f = buildFixture();
    const empty = createArea(f.db, f.ctx, { title: 'Side projects', areaKind: 'work' });
    const result = demoteArea(f.db, f.ctx, { areaId: empty.id, intoAreaId: f.areas.theater, place: 'start' });
    expect(result).toMatchObject({ mergedTopicId: null, becameItems: [], topic: { kind: 'topic', parentId: f.areas.theater } });
    expect(shape(f, f.areas.theater)[0]).toEqual(['Side projects', []]);
  });

  test('one undo brings the area back', () => {
    const f = buildFixture();
    const extra = createItem(f.db, f.ctx, { topicId: f.topics.untriedRecipes, title: 'Bake the plaited bread', itemType: 'idea' });
    demoteArea(f.db, f.ctx, { areaId: f.areas.cookbook, intoAreaId: f.areas.house });
    undoOperation(f.db, f.ctx, listEvents(f.db).at(-1)?.opId ?? '');
    expect(getNode(f.db, f.areas.cookbook).node).toMatchObject({ kind: 'area', areaState: 'reference' });
    expect(shape(f, f.areas.cookbook)).toEqual([['Untried recipes', ['Bake the walnut loaf', extra.title]]]);
  });
});

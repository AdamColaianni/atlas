import { describe, expect, test } from 'vitest';
import { captureThought, resolveAsSame, returnThoughtToInbox, setThoughtPrivacy } from './capture.js';
import { startBatch } from './events.js';
import { addStep, demoteArea, demoteTopic } from './made-before.js';
import { undoBatch, undoOperation } from './undo.js';
import { FIXTURE_NOW, buildFixture, ruleCode, UNKNOWN_ID } from './fixtures.js';
import { promoteTopic } from './levels.js';
import { addLink } from './links.js';
import { createList } from './lists.js';
import { findMatches } from './matching.js';
import {
  assertCanSee,
  assertCanSeeAll,
  assertCanSeeBatch,
  assertCanSeeLink,
  assertCanSeeList,
  assertCanSeeOperation,
  assertCanSeeStep,
  assertCanSeeThought,
  listVisibleBatches,
  listVisibleEvents,
  listVisibleEventsForNode,
} from './privacy.js';
import { getList, getNode, getThought, listByType, listInbox, listLists, search } from './queries.js';
import { carryPeriod, clearDeadline, editPeriod, setDeadline, setWindow } from './time.js';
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

function hideCar(f: ReturnType<typeof buildFixture>): void {
  editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
}

describe('assertCanSee', () => {
  test('an agent is refused a node that is private, or inside something private', () => {
    const f = buildFixture();
    hideCar(f);
    expect(ruleCode(() => assertCanSee(f.db, 'agent', f.areas.boat))).toBe('not_found');
    expect(ruleCode(() => assertCanSee(f.db, 'agent', f.items.refreshVarnish))).toBe('not_found');
    expect(ruleCode(() => assertCanSee(f.db, 'agent', f.items.plumber))).toBeNull();
    expect(ruleCode(() => assertCanSee(f.db, 'user', f.items.refreshVarnish))).toBeNull();
    expect(ruleCode(() => assertCanSee(f.db, undefined, f.items.refreshVarnish))).toBeNull();
  });

  test('privacy has two levels: `local` is not a value any more', () => {
    const f = buildFixture();
    expect(ruleCode(() => editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'local' as never }))).toBe('invalid_input');
  });

  test('a missing node is not found, for an agent', () => {
    const f = buildFixture();
    expect(ruleCode(() => assertCanSee(f.db, 'agent', UNKNOWN_ID))).toBe('not_found');
  });
});

describe('thoughts, steps, links, and lists', () => {
  test('a thought filed under a private node is private; one in the Inbox is not', () => {
    const f = buildFixture();
    hideCar(f);
    const filed = captureThought(f.db, f.ctx, { text: 'varnish again', matchLimit: 0 }).thought;
    resolveAsSame(f.db, f.ctx, { thoughtId: filed.id, nodeId: f.items.refreshVarnish });
    const waiting = captureThought(f.db, f.ctx, { text: 'something new', matchLimit: 0 }).thought;

    expect(ruleCode(() => assertCanSeeThought(f.db, 'agent', filed.id))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeThought(f.db, 'agent', waiting.id))).toBeNull();
    expect(ruleCode(() => getThought(f.db, filed.id, { viewer: 'agent' }))).toBe('not_found');
    expect(getThought(f.db, filed.id, { viewer: 'user' }).id).toBe(filed.id);
    expect(getThought(f.db, filed.id).id).toBe(filed.id);
    expect(getThought(f.db, waiting.id, { viewer: 'agent' }).id).toBe(waiting.id);
    expect(listInbox(f.db, { viewer: 'agent' }).map((t) => t.id)).toEqual([waiting.id]);
    expect(listInbox(f.db).map((t) => t.id)).toEqual([waiting.id]);
  });

  test('a step, a link, and a pinned list follow their node', () => {
    const f = buildFixture();
    const step = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Buy a brush' });
    const outward = addLink(f.db, f.ctx, { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://example.test' });
    const inward = addLink(f.db, f.ctx, { fromNode: f.items.plumber, toKind: 'node', toRef: f.items.refreshVarnish });
    const list = createList(f.db, f.ctx, { title: 'Boat list', areaId: f.areas.boat });
    assertCanSeeAll(f.db, 'agent', { steps: [step.id], links: [outward.id, inward.id], lists: [list.id] });
    hideCar(f);
    expect(ruleCode(() => assertCanSeeStep(f.db, 'agent', step.id))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeLink(f.db, 'agent', outward.id))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeLink(f.db, 'agent', inward.id))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeList(f.db, 'agent', list.id))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeAll(f.db, 'agent', { nodes: [f.items.plumber, f.items.fenderRopes] }))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeAll(f.db, 'user', { steps: [step.id], nodes: [f.areas.boat] }))).toBeNull();
  });

  test('matches returned by a capture leave out what the viewer may not read', () => {
    const f = buildFixture();
    hideCar(f);
    expect(captureThought(f.db, f.ctx, { text: 'varnish refresh' }).matches.map((m) => m.node.id)).toContain(f.items.refreshVarnish);
    const seen = captureThought(f.db, f.ctx, { text: 'varnish refresh' }, { viewer: 'agent' });
    expect(seen.matches.map((m) => m.node.id)).not.toContain(f.items.refreshVarnish);
  });
});

describe('carrying a period', () => {
  test('an agent carries only what it may read', () => {
    const f = buildFixture();
    for (const nodeId of [f.items.refreshVarnish, f.items.plumber]) {
      setWindow(f.db, f.ctx, { nodeId, window: { kind: 'period', periodId: f.periods.summerTour } });
    }
    hideCar(f);
    const input = { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn };
    const carried = carryPeriod(f.db, { actor: 'agent:claude', now: f.ctx.now }, input, { viewer: 'agent' });
    expect(carried.carried.map((node) => node.id)).toEqual([f.items.plumber]);
    expect(carryPeriod(f.db, f.ctx, input).carried.map((node) => node.id)).toEqual([f.items.refreshVarnish]);
  });
});

describe('history', () => {
  test('a batch or an operation that touched a private node cannot be seen, so not undone, by an agent', () => {
    const f = buildFixture();
    const open = startBatch(f.db, 'user', 'Tidy the troupe');
    renameNode(f.db, { ...f.ctx, batchId: open.id }, { nodeId: f.items.plumber, title: 'Plumber' });
    const mixed = startBatch(f.db, 'user', 'Tidy the boat');
    renameNode(f.db, { ...f.ctx, batchId: mixed.id }, { nodeId: f.items.plumber, title: 'Book a plumber' });
    renameNode(f.db, { ...f.ctx, batchId: mixed.id }, { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' });
    hideCar(f);
    const privateOp = listVisibleEvents(f.db, { entity: 'nodes', entityId: f.items.refreshVarnish }).at(-1)?.opId ?? '';

    expect(ruleCode(() => assertCanSeeBatch(f.db, 'agent', open.id))).toBeNull();
    expect(ruleCode(() => assertCanSeeBatch(f.db, 'agent', mixed.id))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeBatch(f.db, 'user', mixed.id))).toBeNull();
    expect(ruleCode(() => assertCanSeeBatch(f.db, 'agent', UNKNOWN_ID))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeOperation(f.db, 'agent', privateOp))).toBe('not_found');
  });

  test('undo checks it in the core, so no caller can leave the check out', () => {
    const f = buildFixture();
    const mixed = startBatch(f.db, 'user', 'Tidy the boat');
    renameNode(f.db, { ...f.ctx, batchId: mixed.id }, { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' });
    hideCar(f);
    const privateOp = listVisibleEvents(f.db, { entity: 'nodes', entityId: f.items.refreshVarnish }).at(-1)?.opId ?? '';
    const userReadingAsAgent = { actor: 'user', viewer: 'agent', now: FIXTURE_NOW } as const;
    for (const ctx of [AGENT, HELPER, userReadingAsAgent]) {
      expect(ruleCode(() => undoBatch(f.db, ctx, mixed.id))).toBe('not_found');
      expect(ruleCode(() => undoOperation(f.db, ctx, privateOp))).toBe('not_found');
    }
    expect(getNode(f.db, f.items.refreshVarnish).node.title).toBe('Refresh the varnish');
    expect(undoBatch(f.db, f.ctx, mixed.id).reversed).toBe(1);
  });

  test("an agent's batch stays its own after its operations removed rows", () => {
    const f = buildFixture();
    const batch = startBatch(f.db, 'agent:claude', 'Fold a topic');
    const ctx = { ...AGENT, batchId: batch.id };
    const topic = createTopic(f.db, ctx, { areaId: f.areas.theater, title: 'Rehearsal prep' });
    const item = createItem(f.db, ctx, { topicId: topic.id, title: 'Book the room' });
    demoteTopic(f.db, ctx, { topicId: topic.id, intoTopicId: f.topics.workbench });
    expect(ruleCode(() => assertCanSeeBatch(f.db, 'agent', batch.id))).toBeNull();
    expect(listVisibleEvents(f.db, { entityId: item.id }, { viewer: 'agent' }).map((e) => e.op)).toEqual(['node.create', 'node.demote', 'node.demote']);
    renameNode(f.db, ctx, { nodeId: topic.id, title: 'Rehearsal' });
    expect(undoBatch(f.db, AGENT, batch.id).reversed).toBeGreaterThan(0);
  });

  test('a removed node is judged by its last row: its own privacy and the parent it had', () => {
    const f = buildFixture();
    const batch = startBatch(f.db, 'user', 'Private things');
    const ctx = { ...f.ctx, batchId: batch.id };
    const topic = createTopic(f.db, ctx, { areaId: f.areas.house, title: 'Valuation', privacy: 'none' });
    const item = createItem(f.db, ctx, { topicId: topic.id, title: 'Find the depot’s number' });
    trashNode(f.db, ctx, { nodeId: topic.id });
    emptyTrash(f.db, f.ctx);
    expect(ruleCode(() => assertCanSeeBatch(f.db, 'agent', batch.id))).toBe('not_found');
    expect(listVisibleEvents(f.db, { entityId: item.id }, { viewer: 'agent' })).toEqual([]);
    expect(listVisibleEvents(f.db, { entityId: item.id })).not.toEqual([]);
  });

  test('the event list leaves out private nodes for an agent and pages past them', () => {
    const f = buildFixture();
    hideCar(f);
    const all = listVisibleEvents(f.db, { limit: 5000 });
    const seen = listVisibleEvents(f.db, { limit: 5000 }, { viewer: 'agent' });
    const carIds = new Set([f.areas.boat, f.topics.boatUpkeep, f.topics.boatChandlery, f.items.refreshVarnish, f.items.fenderRopes]);
    expect(all.some((event) => carIds.has(event.entityId))).toBe(true);
    expect(seen.some((event) => carIds.has(event.entityId))).toBe(false);
    expect(seen.length).toBe(all.length - all.filter((event) => carIds.has(event.entityId)).length);

    // Pages of two still reach everything visible, hidden events in between or not.
    const paged: number[] = [];
    for (let afterSeq = 0; ; ) {
      const page = listVisibleEvents(f.db, { afterSeq, limit: 2 }, { viewer: 'agent' });
      paged.push(...page.map((event) => event.seq));
      const last = page.at(-1);
      if (page.length < 2 || !last) break;
      afterSeq = last.seq;
    }
    expect(paged).toEqual(seen.map((event) => event.seq));
  });
});

// ------------------------------------------------------------------------
// The rules added with node-anchored windows and thought privacy.

const AGENT = { actor: 'agent:claude', now: FIXTURE_NOW } as const;
const HELPER = { actor: 'agent:helper', viewer: 'agent', now: FIXTURE_NOW } as const;

describe('the stricter of a node and its ancestors wins', () => {
  test('an item marked `any` under a private topic stays private, and so does its address', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep, privacy: 'none' });
    editNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, privacy: 'any' });
    expect(getNode(f.db, f.items.refreshVarnish).node).toMatchObject({ privacy: 'any', effectivePrivacy: 'none' });
    expect(ruleCode(() => assertCanSee(f.db, 'agent', f.items.refreshVarnish))).toBe('not_found');
    expect(search(f.db, { query: 'varnish' }, { viewer: 'agent' })).toEqual([]);
    expect(listByType(f.db, { itemType: 'task' }, { viewer: 'agent' }).map((node) => node.id)).not.toContain(f.items.refreshVarnish);
  });
});

describe('a container with something hidden inside', () => {
  /** "Around the house" in House holds the plumber (hidden from agents) and watering (open). */
  function withHiddenItem(): ReturnType<typeof buildFixture> {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.items.plumber, privacy: 'none' });
    return f;
  }

  test('refuses every change that reaches what is inside', () => {
    const f = withHiddenItem();
    const topic = f.topics.houseJobs;
    const area = f.areas.house;
    const before = getNode(f.db, f.items.plumber).node;
    const attempts: [string, () => unknown][] = [
      ['archive topic', () => archiveNode(f.db, AGENT, { nodeId: topic })],
      ['archive area', () => archiveNode(f.db, AGENT, { nodeId: area })],
      ['trash topic', () => trashNode(f.db, AGENT, { nodeId: topic })],
      ['move topic', () => moveNode(f.db, AGENT, { nodeId: topic, parentId: f.areas.theater })],
      ['merge topic away', () => mergeNodes(f.db, AGENT, { loserId: topic, survivorId: f.topics.boatUpkeep })],
      ['promote topic', () => promoteTopic(f.db, AGENT, { topicId: topic })],
      ['demote topic', () => demoteTopic(f.db, AGENT, { topicId: topic, intoTopicId: f.topics.boatUpkeep })],
      ['demote area', () => demoteArea(f.db, AGENT, { areaId: area, intoAreaId: f.areas.boat })],
      ['set project', () => setProject(f.db, AGENT, { topicId: topic, isProject: true })],
      ['area state', () => setAreaState(f.db, AGENT, { areaId: area, areaState: 'reference' })],
    ];
    for (const [name, attempt] of attempts) expect([name, ruleCode(attempt)]).toEqual([name, 'private']);
    expect(getNode(f.db, f.items.plumber).node).toEqual(before);
    expect(getNode(f.db, topic).node).toMatchObject({ archivedAt: null, trashedAt: null, parentId: area, isProject: false });

    // Restoring brings back what is inside, so it is refused too.
    trashNode(f.db, f.ctx, { nodeId: topic });
    expect(ruleCode(() => restoreNode(f.db, AGENT, { nodeId: topic }))).toBe('private');
  });

  test("allows what touches only the container's own row", () => {
    const f = withHiddenItem();
    const topic = f.topics.houseJobs;
    expect(renameNode(f.db, AGENT, { nodeId: topic, title: 'Appointments' }).title).toBe('Appointments');
    expect(editNode(f.db, AGENT, { nodeId: topic, body: 'Call before noon.' }).body).toBe('Call before noon.');
    expect(setWindow(f.db, AGENT, { nodeId: topic, window: { kind: 'month', month: '2025-08' } }).node.windowKind).toBe('month');
    expect(setDeadline(f.db, AGENT, { nodeId: topic, deadline: '2025-08-31' }).deadline).toBe('2025-08-31');
    expect(reorderNode(f.db, AGENT, { nodeId: topic, place: 'start' }).id).toBe(topic);
  });

  test('an item holding a hidden thought cannot be merged away or promoted by an agent', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'the plumber said something', matchLimit: 0, privacy: 'none' });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.plumber });
    expect(ruleCode(() => mergeNodes(f.db, AGENT, { loserId: f.items.plumber, survivorId: f.items.refreshVarnish }))).toBe('private');
    expect(ruleCode(() => promoteItem(f.db, AGENT, { itemId: f.items.plumber }))).toBe('private');
    expect(ruleCode(() => trashNode(f.db, AGENT, { nodeId: f.items.plumber }))).toBe('private');
    // Its own row is still open to the agent.
    expect(renameNode(f.db, AGENT, { nodeId: f.items.plumber, title: 'Plumber' }).title).toBe('Plumber');
  });

  test('the user may do it, and so may an agent once nothing inside is hidden', () => {
    const f = withHiddenItem();
    expect(ruleCode(() => archiveNode(f.db, AGENT, { nodeId: f.topics.houseJobs }))).toBe('private');
    expect(trashNode(f.db, f.ctx, { nodeId: f.topics.houseJobs }).trashedAt).not.toBeNull();
    const g = buildFixture();
    expect(archiveNode(g.db, AGENT, { nodeId: g.topics.houseJobs }).archivedAt).not.toBeNull();
  });

  test('moving the dates of a period refuses an agent when something hidden takes its dates from it', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'period', periodId: f.periods.autumn } });
    hideCar(f);
    expect(ruleCode(() => editPeriod(f.db, AGENT, { periodId: f.periods.autumn, endDate: '2025-12-14' }))).toBe('private');
    expect(editPeriod(f.db, AGENT, { periodId: f.periods.autumn, title: 'Autumn run' }).title).toBe('Autumn run');
    expect(editPeriod(f.db, f.ctx, { periodId: f.periods.autumn, endDate: '2025-12-14' }).endDate).toBe('2025-12-14');

    // An item inheriting the period from its project topic counts too.
    const g = buildFixture();
    setWindow(g.db, g.ctx, { nodeId: g.topics.stageBuild, window: { kind: 'period', periodId: g.periods.autumn } });
    editNode(g.db, g.ctx, { nodeId: g.items.hangCurtain, privacy: 'none' });
    expect(ruleCode(() => editPeriod(g.db, AGENT, { periodId: g.periods.autumn, startDate: '2025-08-12' }))).toBe('private');
  });

  test('carrying a period as an agent leaves what it cannot see where it was, with no viewer option needed', () => {
    const f = buildFixture();
    for (const nodeId of [f.items.refreshVarnish, f.items.plumber]) {
      setWindow(f.db, f.ctx, { nodeId, window: { kind: 'period', periodId: f.periods.summerTour } });
    }
    hideCar(f);
    const carried = carryPeriod(f.db, AGENT, { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn });
    expect(carried.carried.map((node) => node.id)).toEqual([f.items.plumber]);
    expect(getNode(f.db, f.items.refreshVarnish).node.periodId).toBe(f.periods.summerTour);
  });
});

describe('privacy edits are for the user alone', () => {
  test('an agent, or the system, cannot set or clear privacy on a node or a thought', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'a passing idea', matchLimit: 0 });
    for (const ctx of [AGENT, HELPER, { actor: 'system', now: FIXTURE_NOW }] as const) {
      expect(ruleCode(() => editNode(f.db, ctx, { nodeId: f.items.plumber, privacy: 'none' }))).toBe('forbidden');
      expect(ruleCode(() => editNode(f.db, ctx, { nodeId: f.items.plumber, privacy: null }))).toBe('forbidden');
      expect(ruleCode(() => createItem(f.db, ctx, { topicId: f.topics.houseJobs, title: 'x', privacy: 'any' }))).toBe('forbidden');
      expect(ruleCode(() => createTopic(f.db, ctx, { areaId: f.areas.house, title: 'x', privacy: 'none' }))).toBe('forbidden');
      expect(ruleCode(() => createArea(f.db, ctx, { title: 'x', areaKind: 'area', privacy: 'none' }))).toBe('forbidden');
      expect(ruleCode(() => setThoughtPrivacy(f.db, ctx, { thoughtId: thought.id, privacy: 'none' }))).toBe('forbidden');
      expect(ruleCode(() => captureThought(f.db, ctx, { text: 'secret', privacy: 'none' }))).toBe('forbidden');
    }
    // Without privacy, the same agent creates freely; the new node inherits.
    expect(createItem(f.db, AGENT, { topicId: f.topics.houseJobs, title: 'Floss' }).privacy).toBeNull();
    expect(setThoughtPrivacy(f.db, f.ctx, { thoughtId: thought.id, privacy: 'none' }).privacy).toBe('none');
  });

  test('there is no import actor, and an agent cannot claim to read as the user', () => {
    const f = buildFixture();
    expect(ruleCode(() => renameNode(f.db, { actor: 'import' }, { nodeId: f.items.plumber, title: 'x' }))).toBe('invalid_input');
    expect(ruleCode(() => renameNode(f.db, { actor: 'agent:claude', viewer: 'user' }, { nodeId: f.items.plumber, title: 'x' }))).toBe(
      'invalid_input',
    );
    expect(ruleCode(() => renameNode(f.db, { actor: 'agent:Bad Name' }, { nodeId: f.items.plumber, title: 'x' }))).toBe('invalid_input');
    // A viewer can make the user's own call see less.
    hideCar(f);
    expect(ruleCode(() => trashNode(f.db, { ...f.ctx, viewer: 'agent' }, { nodeId: f.topics.boatUpkeep }))).toBe('not_found');
    // Matches for an agent's capture leave out what it may not see, whatever the options ask for.
    const { matches } = captureThought(f.db, AGENT, { text: 'varnish refresh' }, { viewer: 'user' });
    expect(matches.map((match) => match.node.id)).not.toContain(f.items.refreshVarnish);
  });

  test('an agent cannot undo a privacy change, since that changes privacy again', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.items.plumber, privacy: 'none' });
    const opId = listVisibleEvents(f.db, { entity: 'nodes', entityId: f.items.plumber }).at(-1)?.opId ?? '';
    // The change hid the node, so the agent may not even see it; the core says so itself.
    expect(ruleCode(() => undoOperation(f.db, HELPER, opId))).toBe('not_found');
    expect(getNode(f.db, f.items.plumber).node.privacy).toBe('none');
    undoOperation(f.db, f.ctx, opId);
    expect(getNode(f.db, f.items.plumber).node.privacy).toBeNull();

    // A privacy change the agent may read (inherit to an explicit any) is still the user's to undo.
    editNode(f.db, f.ctx, { nodeId: f.items.plumber, privacy: 'any' });
    const open = listVisibleEvents(f.db, { entity: 'nodes', entityId: f.items.plumber }).at(-1)?.opId ?? '';
    expect(ruleCode(() => undoOperation(f.db, HELPER, open))).toBe('forbidden');
  });

  test('only the user can empty the trash', () => {
    const f = buildFixture();
    trashNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    expect(ruleCode(() => emptyTrash(f.db, AGENT))).toBe('forbidden');
    expect(emptyTrash(f.db, f.ctx).nodes).toBe(1);
  });
});

describe('a thought has its own privacy', () => {
  test('an Inbox thought marked private is hidden from agents everywhere', () => {
    const f = buildFixture();
    const open = captureThought(f.db, f.ctx, { text: 'buy varnish brushes', matchLimit: 0 }).thought;
    const hidden = captureThought(f.db, f.ctx, { text: 'zebra crossing worry', matchLimit: 0, privacy: 'none' }).thought;

    expect(listInbox(f.db).map((t) => t.id)).toEqual([open.id, hidden.id]);
    expect(listInbox(f.db, { viewer: 'agent' }).map((t) => t.id)).toEqual([open.id]);
    expect(ruleCode(() => getThought(f.db, hidden.id, { viewer: 'agent' }))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeThought(f.db, 'agent', hidden.id))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeThought(f.db, 'agent', open.id))).toBeNull();
    expect(ruleCode(() => setThoughtPrivacy(f.db, f.ctx, { thoughtId: open.id, privacy: 'local' as never }))).toBe('invalid_input');
    expect(search(f.db, { query: 'zebra' }, { viewer: 'agent' })).toEqual([]);
    expect(search(f.db, { query: 'zebra' })).toHaveLength(1);
    expect(ruleCode(() => findMatches(f.db, { thoughtId: hidden.id }, { viewer: 'agent' }))).toBe('not_found');
    const seen = listVisibleEvents(f.db, { entity: 'thoughts' }, { viewer: 'agent' }).map((event) => event.entityId);
    expect(seen).toEqual([open.id]);
  });

  test('a thought is as private as the stricter of its own value and its node', () => {
    const f = buildFixture();
    // Its own value hides it under an open node.
    const own = captureThought(f.db, f.ctx, { text: 'the plumber again', matchLimit: 0, privacy: 'none' }).thought;
    resolveAsSame(f.db, f.ctx, { thoughtId: own.id, nodeId: f.items.plumber });
    const plain = captureThought(f.db, f.ctx, { text: 'book the plumber', matchLimit: 0 }).thought;
    resolveAsSame(f.db, f.ctx, { thoughtId: plain.id, nodeId: f.items.plumber });
    expect(getNode(f.db, f.items.plumber, { viewer: 'agent' }).thoughts.map((t) => t.id)).toEqual([plain.id]);
    expect(getNode(f.db, f.items.plumber).thoughts.map((t) => t.id)).toEqual([own.id, plain.id]);
    const history = getNode(f.db, f.items.plumber, { viewer: 'agent' }).history;
    expect(history.some((event) => event.entityId === own.id)).toBe(false);
    expect(history.some((event) => event.entityId === plain.id)).toBe(true);
    expect(listVisibleEventsForNode(f.db, f.items.plumber, {}, { viewer: 'agent' }).some((e) => e.entityId === own.id)).toBe(false);

    // Matching does not let a hidden thought's wording vouch for its node.
    const matches = findMatches(f.db, { text: 'the plumber again' }, { viewer: 'agent' });
    expect(matches.find((match) => match.node.id === f.items.plumber)?.reason).not.toBe('same wording');
    expect(findMatches(f.db, { text: 'the plumber again' })[0]).toMatchObject({ reason: 'same wording' });
  });

  test('sending a thought back to the Inbox, or emptying the trash, keeps what its node had', () => {
    const f = buildFixture();
    hideCar(f);
    const filed = captureThought(f.db, f.ctx, { text: 'varnish peeling', matchLimit: 0 }).thought;
    resolveAsSame(f.db, f.ctx, { thoughtId: filed.id, nodeId: f.items.refreshVarnish });
    const back = returnThoughtToInbox(f.db, f.ctx, { thoughtId: filed.id });
    expect(back).toMatchObject({ status: 'inbox', nodeId: null, privacy: 'none' });
    expect(listInbox(f.db, { viewer: 'agent' }).map((t) => t.id)).not.toContain(filed.id);
    expect(listInbox(f.db).map((t) => t.id)).toContain(filed.id);

    // Under an open node nothing changes.
    const open = captureThought(f.db, f.ctx, { text: 'plumber call', matchLimit: 0 }).thought;
    resolveAsSame(f.db, f.ctx, { thoughtId: open.id, nodeId: f.items.plumber });
    expect(returnThoughtToInbox(f.db, f.ctx, { thoughtId: open.id }).privacy).toBeNull();

    // A thought filed under a node that leaves for good goes with it.
    const fender = captureThought(f.db, f.ctx, { text: 'fenders squeak', matchLimit: 0 }).thought;
    resolveAsSame(f.db, f.ctx, { thoughtId: fender.id, nodeId: f.items.fenderRopes });
    trashNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    emptyTrash(f.db, f.ctx);
    expect(ruleCode(() => getThought(f.db, fender.id))).toBe('not_found');

    // Undoing the filing of a thought keeps the node's privacy too.
    const batch = startBatch(f.db, 'user', 'File one');
    const late = captureThought(f.db, f.ctx, { text: 'oar balance', matchLimit: 0 }).thought;
    resolveAsSame(f.db, { ...f.ctx, batchId: batch.id }, { thoughtId: late.id, nodeId: f.items.refreshVarnish });
    undoBatch(f.db, f.ctx, batch.id);
    expect(getThought(f.db, late.id)).toMatchObject({ status: 'inbox', privacy: 'none' });
  });
});

describe('reads leave out and do not count what is hidden', () => {
  test('lists: pinned to or naming a hidden node, and progress counts', () => {
    const f = buildFixture();
    const pinned = createList(f.db, f.ctx, { title: 'Boat list', areaId: f.areas.boat, nodeIds: [f.items.plumber] });
    const ruled = createList(f.db, f.ctx, { title: 'Linked to varnish', kind: 'rule', rule: { linkedTo: f.items.refreshVarnish } });
    const manual = createList(f.db, f.ctx, { title: 'Projects', nodeIds: [f.topics.stageBuild] });
    createItem(f.db, f.ctx, { topicId: f.topics.stageBuild, title: 'Label the cables' });
    createItem(f.db, f.ctx, { topicId: f.topics.stageBuild, title: 'Hidden purchase', privacy: 'none' });
    hideCar(f);

    const titles = listLists(f.db, { viewer: 'agent' }).map((list) => list.title);
    expect(titles).toContain('Projects');
    expect(titles).not.toContain('Boat list');
    expect(titles).not.toContain('Linked to varnish');
    expect(listLists(f.db).map((list) => list.title)).toEqual(expect.arrayContaining(['Boat list', 'Linked to varnish']));
    expect(ruleCode(() => getList(f.db, ruled.id, { viewer: 'agent' }))).toBe('not_found');
    expect(ruleCode(() => assertCanSeeList(f.db, 'agent', ruled.id))).toBe('not_found');
    expect(getNode(f.db, f.items.plumber, { viewer: 'agent' }).lists).toEqual([]);
    expect(getNode(f.db, f.items.plumber).lists.map((entry) => entry.list.id)).toEqual([pinned.id]);

    expect(getList(f.db, manual.id).entries[0]?.progress).toEqual({ done: 0, total: 3 });
    expect(getList(f.db, manual.id, { viewer: 'agent' }).entries[0]?.progress).toEqual({ done: 0, total: 2 });
  });

  test('a batch that touched anything hidden is hidden whole: its summary, its events, and its id', () => {
    const f = buildFixture();
    const open = startBatch(f.db, 'user', 'House chores');
    renameNode(f.db, { ...f.ctx, batchId: open.id }, { nodeId: f.items.plumber, title: 'Plumber' });
    // One visible change and one hidden change in the same batch.
    const mixed = startBatch(f.db, 'user', 'Boat and watering');
    renameNode(f.db, { ...f.ctx, batchId: mixed.id }, { nodeId: f.items.watering, title: 'Do the watering' });
    renameNode(f.db, { ...f.ctx, batchId: mixed.id }, { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' });
    const hidden = startBatch(f.db, 'user', 'Boat only');
    renameNode(f.db, { ...f.ctx, batchId: hidden.id }, { nodeId: f.items.fenderRopes, title: 'New fenders' });
    hideCar(f);

    expect(listVisibleBatches(f.db, {}, { viewer: 'agent' }).map((batch) => batch.id)).toEqual([open.id]);
    expect(listVisibleBatches(f.db).map((batch) => batch.id)).toEqual([hidden.id, mixed.id, open.id]);
    const seen = listVisibleEvents(f.db, { limit: 5000 }, { viewer: 'agent' });
    // The watering rename is visible on its own, but it belongs to a hidden batch.
    expect(seen.filter((event) => event.batchId === mixed.id || event.entityId === mixed.id)).toEqual([]);
    expect(JSON.stringify(seen)).not.toMatch(/Boat and watering|Boat only|Do the watering/);
    expect(seen.some((event) => event.entityId === open.id)).toBe(true);
    for (const batch of [mixed.id, hidden.id]) {
      expect(ruleCode(() => assertCanSeeBatch(f.db, 'agent', batch))).toBe('not_found');
      expect(listVisibleEvents(f.db, { batchId: batch }, { viewer: 'agent' })).toEqual([]);
    }
    expect(ruleCode(() => listVisibleEventsForNode(f.db, f.items.refreshVarnish, {}, { viewer: 'agent' }))).toBe('not_found');
  });

  test('a limit on batches, or on the history of a node, counts what the agent may read, so hidden ones push none out', () => {
    const f = buildFixture();
    const at = (n: number): Date => new Date(FIXTURE_NOW.getTime() + n * 1000);
    const open = [1, 2, 3].map((n) => startBatch(f.db, 'user', `Open ${n}`, at(n)).id);
    for (let n = 0; n < 12; n++) {
      const hidden = startBatch(f.db, 'user', 'Boat only', at(10 + n));
      renameNode(f.db, { ...f.ctx, batchId: hidden.id }, { nodeId: f.items.fenderRopes, title: `Fenders ${n}` });
    }
    hideCar(f);
    const batches = (limit: number): string[] => listVisibleBatches(f.db, { limit }, { viewer: 'agent' }).map((batch) => batch.id);
    expect(batches(2)).toEqual([open[2], open[1]]);
    expect(batches(5)).toEqual([...open].reverse());

    // The oldest of the plumber's history: private thoughts filed there, then one change an agent may read.
    const before = listVisibleEventsForNode(f.db, f.items.plumber, {}, { viewer: 'agent' });
    for (let n = 0; n < 12; n++) {
      const { thought } = captureThought(f.db, f.ctx, { text: `private ${n}`, matchLimit: 0, privacy: 'none' });
      resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.plumber });
    }
    archiveNode(f.db, f.ctx, { nodeId: f.items.plumber });
    const all = listVisibleEventsForNode(f.db, f.items.plumber, {}, { viewer: 'agent' });
    expect(all.at(-1)?.op).toBe('node.archive');
    expect(all.length).toBeGreaterThan(before.length);
    expect(listVisibleEventsForNode(f.db, f.items.plumber, { limit: all.length }, { viewer: 'agent' })).toEqual(all);
    expect(listVisibleEventsForNode(f.db, f.items.plumber, { limit: 1 }, { viewer: 'agent' })).toEqual(all.slice(0, 1));
  });
});

describe('an agent cannot move the dates of a node hidden from it', () => {
  /** "Varnish refresh" (hidden with the Boat) counts back 21 days from "Lampfest" (visible, dated 2025-09-20). */
  function anchoredOnRegionals(): ReturnType<typeof buildFixture> {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'relative', nodeId: f.items.lampfest, days: 21 } });
    hideCar(f);
    return f;
  }

  function refusal(fn: () => unknown): { code: string; message: string } | null {
    try {
      fn();
      return null;
    } catch (error) {
      const { code, message } = error as { code: string; message: string };
      return { code, message };
    }
  }

  test('changing, clearing, or removing a visible anchor\'s date is refused with private, and names nothing hidden', () => {
    const f = anchoredOnRegionals();
    const before = getNode(f.db, f.items.refreshVarnish).node;
    expect(before).toMatchObject({ effectiveStart: '2025-08-30', effectiveEnd: '2025-09-19' });
    const twin = createItem(f.db, f.ctx, { topicId: f.topics.performances, title: 'Lampfest day', itemType: 'date', fields: { date: '2025-09-20' } });
    const attempts: [string, () => unknown][] = [
      ['set deadline', () => setDeadline(f.db, AGENT, { nodeId: f.items.lampfest, deadline: '2025-10-01' })],
      ['new date in fields', () => editNode(f.db, AGENT, { nodeId: f.items.lampfest, fields: { date: '2025-10-01' } })],
      ['change type', () => changeItemType(f.db, AGENT, { itemId: f.items.lampfest, itemType: 'fact' })],
      ['trash', () => trashNode(f.db, AGENT, { nodeId: f.items.lampfest })],
      // Same date on both sides: the merge still rewrites the hidden node's anchor.
      ['merge away', () => mergeNodes(f.db, AGENT, { loserId: f.items.lampfest, survivorId: twin.id })],
    ];
    for (const [name, attempt] of attempts) {
      const refused = refusal(attempt);
      expect([name, refused?.code]).toEqual([name, 'private']);
      expect(refused?.message).not.toContain('Varnish');
    }
    expect(getNode(f.db, f.items.refreshVarnish).node).toEqual(before);
    expect(getNode(f.db, f.items.lampfest).node).toMatchObject({ deadline: null, trashedAt: null, mergedInto: null, itemType: 'date' });

    // What leaves the hidden window alone still works, and the user may do all of it.
    expect(renameNode(f.db, AGENT, { nodeId: f.items.lampfest, title: 'Lampfest finals' }).title).toBe('Lampfest finals');
    expect(setDeadline(f.db, f.ctx, { nodeId: f.items.lampfest, deadline: '2025-10-01' }).deadline).toBe('2025-10-01');
    expect(getNode(f.db, f.items.refreshVarnish).node.effectiveEnd).toBe('2025-09-30');
    expect(mergeNodes(f.db, f.ctx, { loserId: f.items.lampfest, survivorId: twin.id }).id).toBe(twin.id);
    expect(getNode(f.db, f.items.refreshVarnish).node.relativeTo).toBe(twin.id);
  });

  test('clearing a deadline the hidden window counts back from is refused too', () => {
    const f = buildFixture();
    setDeadline(f.db, f.ctx, { nodeId: f.items.plumber, deadline: '2025-08-15' });
    setWindow(f.db, f.ctx, { nodeId: f.items.fenderRopes, window: { kind: 'relative', nodeId: f.items.plumber, days: 7 } });
    hideCar(f);
    expect(ruleCode(() => clearDeadline(f.db, AGENT, { nodeId: f.items.plumber }))).toBe('private');
    expect(getNode(f.db, f.items.fenderRopes).node.effectiveEnd).toBe('2025-08-14');
    // With nothing hidden counting back from it, the agent may.
    const g = buildFixture();
    setDeadline(g.db, g.ctx, { nodeId: g.items.plumber, deadline: '2025-08-15' });
    setWindow(g.db, g.ctx, { nodeId: g.items.fenderRopes, window: { kind: 'relative', nodeId: g.items.plumber, days: 7 } });
    expect(clearDeadline(g.db, AGENT, { nodeId: g.items.plumber }).deadline).toBeNull();
    expect(getNode(g.db, g.items.fenderRopes).node.effectiveEnd).toBeNull();
  });

  test('new dates on a visible project topic are refused when a hidden item takes them', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.items.hangCurtain, privacy: 'none' });
    expect(ruleCode(() => setWindow(f.db, AGENT, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-08' } }))).toBe(
      'private',
    );
    expect(getNode(f.db, f.items.hangCurtain).node.inheritedWindow).toBeNull();
    expect(setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-08' } }).node.windowKind).toBe(
      'month',
    );
  });

  test('a hidden node in the trash still counts: restoring it would bring back the new dates', () => {
    const f = anchoredOnRegionals();
    trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(ruleCode(() => setDeadline(f.db, AGENT, { nodeId: f.items.lampfest, deadline: '2025-10-01' }))).toBe('private');
    restoreNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(getNode(f.db, f.items.refreshVarnish).node).toMatchObject({ effectiveStart: '2025-08-30', effectiveEnd: '2025-09-19' });
  });

  test('a hidden item with no window under a topic that is not a project has no dates to move, and its topic cannot become one', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.items.plumber, privacy: 'none' });
    expect(ruleCode(() => setWindow(f.db, AGENT, { nodeId: f.topics.houseJobs, window: { kind: 'month', month: '2025-08' } }))).toBeNull();
    expect(ruleCode(() => setProject(f.db, AGENT, { topicId: f.topics.houseJobs, isProject: true }))).toBe('private');
    expect(getNode(f.db, f.items.plumber).node.inheritedWindow).toBeNull();
  });

  test("an agent's undo that would move a hidden window is refused", () => {
    const f = buildFixture();
    const batch = startBatch(f.db, 'agent:claude', 'Date the Lampfest');
    setDeadline(f.db, { ...AGENT, batchId: batch.id }, { nodeId: f.items.lampfest, deadline: '2025-10-01' });
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'relative', nodeId: f.items.lampfest, days: 21 } });
    hideCar(f);
    expect(ruleCode(() => undoBatch(f.db, AGENT, batch.id))).toBe('private');
    expect(undoBatch(f.db, f.ctx, batch.id).reversed).toBeGreaterThan(0);
    expect(getNode(f.db, f.items.refreshVarnish).node.effectiveEnd).toBe('2025-09-19');
  });
});

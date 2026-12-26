import { describe, expect, test } from 'vitest';
import {
  captureThought,
  doAgain,
  editThought,
  resolveAsNew,
  resolveAsRelated,
  resolveAsSame,
  returnThoughtToInbox,
  trashThought,
} from './capture.js';
import { markDone } from './doing.js';
import { listEvents, selectRow } from './events.js';
import { buildFixture, ruleCode, UNKNOWN_ID } from './fixtures.js';
import { resolveAsPart } from './made-before.js';
import { runOperation } from './operations.js';
import { getAreaTree, getNode, getThought, listInbox, listTrashedThoughts, search } from './queries.js';
import { applyForSync } from './sync-policy.js';
import { editNode, emptyTrash } from './tree.js';

const nodeCount = (f: ReturnType<typeof buildFixture>): number => Number(selectRow(f.db, `SELECT count(*) AS n FROM nodes`)?.['n']);

describe('capture', () => {
  test('stores the thought as typed, in the Inbox, and returns what it may repeat', () => {
    const f = buildFixture();
    const { thought, matches } = captureThought(f.db, f.ctx, { text: '  varnish refresh  ', device: 'phone', source: 'agent' });
    expect(thought).toMatchObject({ text: '  varnish refresh  ', status: 'inbox', resolution: null, nodeId: null, device: 'phone', source: 'agent', capturedAt: '2025-07-19T15:00:00.000Z' });
    expect(matches[0]?.node.id).toBe(f.items.refreshVarnish);
    expect(listInbox(f.db).map((t) => t.id)).toEqual([thought.id]);
  });

  test("an agent's thought is recorded with the source agent", () => {
    const f = buildFixture();
    const agent = { actor: 'agent:claude', now: f.ctx.now };
    expect(captureThought(f.db, agent, { text: 'a note from the old notebook', matchLimit: 0 }).thought.source).toBe('agent');
    expect(captureThought(f.db, agent, { text: 'claims to be typed', matchLimit: 0, source: 'app' }).thought.source).toBe('agent');
    expect(captureThought(f.db, f.ctx, { text: 'typed', matchLimit: 0 }).thought.source).toBe('app');
    expect(ruleCode(() => captureThought(f.db, f.ctx, { text: 'x', source: 'import' as never }))).toBe('invalid_input');
  });

  test('refuses an empty thought', () => {
    const f = buildFixture();
    expect(ruleCode(() => captureThought(f.db, f.ctx, { text: '   ' }))).toBe('invalid_input');
  });

  test('editing keeps every earlier wording in the event log', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'omar' });
    editThought(f.db, f.ctx, { thoughtId: thought.id, text: 'Call Omar about the hall' });
    editThought(f.db, f.ctx, { thoughtId: thought.id, text: 'Call Omar about the hall keys' });
    const wordings = listEvents(f.db, { entity: 'thoughts', entityId: thought.id }).map((event) => event.after?.['text']);
    expect(wordings).toEqual(['omar', 'Call Omar about the hall', 'Call Omar about the hall keys']);
    expect(search(f.db, { query: 'keys' })).toHaveLength(1);
  });
});

describe('resolve as same', () => {
  test('adds one to repeat_count and creates nothing', () => {
    const f = buildFixture();
    const before = nodeCount(f);
    const { thought } = captureThought(f.db, f.ctx, { text: 'marionette!!' });
    const result = resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.mendMarionette });
    expect(result.node.repeatCount).toBe(1);
    expect(result.wasDone).toBe(false);
    expect(result.thought).toMatchObject({ status: 'resolved', resolution: 'same', nodeId: f.items.mendMarionette });
    expect(nodeCount(f)).toBe(before);
    expect(listInbox(f.db)).toEqual([]);
    const second = captureThought(f.db, f.ctx, { text: 'mend marionette' }).thought;
    expect(resolveAsSame(f.db, f.ctx, { thoughtId: second.id, nodeId: f.items.mendMarionette }).node.repeatCount).toBe(2);
    expect(getNode(f.db, f.items.mendMarionette).thoughts.map((t) => t.text)).toEqual(['marionette!!', 'mend marionette']);
  });

  test('a repeat of a finished item is reported as such', () => {
    const f = buildFixture();
    markDone(f.db, { ...f.ctx, now: new Date('2025-07-12T09:00:00Z') }, { nodeId: f.items.refreshVarnish });
    const { thought, matches } = captureThought(f.db, f.ctx, { text: 'varnish refresh' });
    expect(matches[0]).toMatchObject({ done: true, doneAt: '2025-07-12T09:00:00.000Z' });
    const result = resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.refreshVarnish });
    expect(result).toMatchObject({ wasDone: true, doneAt: '2025-07-12T09:00:00.000Z' });
    expect(result.node.status).toBe('done');
  });

  test('"do it again" creates a new occurrence linked to the old one', () => {
    const f = buildFixture();
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    const { thought } = captureThought(f.db, f.ctx, { text: 'varnish refresh' });
    const again = doAgain(f.db, f.ctx, { nodeId: f.items.refreshVarnish, thoughtId: thought.id });
    expect(again.node).toMatchObject({ title: 'Varnish refresh', status: 'open', parentId: f.topics.boatUpkeep });
    expect(again.thought).toMatchObject({ resolution: 'new', nodeId: again.node.id });
    expect(again.previous.status).toBe('done');
    expect(getNode(f.db, again.node.id).links.outgoing.map((entry) => entry.target?.id)).toEqual([f.items.refreshVarnish]);
    expect(getNode(f.db, f.items.refreshVarnish).links.outgoing.map((entry) => entry.target?.id)).toEqual([again.node.id]);
    expect(ruleCode(() => doAgain(f.db, f.ctx, { nodeId: again.node.id }))).toBe('not_done');
  });

  test('"do it again" on a private item makes one that is as private, with its thought', () => {
    const f = buildFixture();
    const agent = { viewer: 'agent' as const };
    editNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, privacy: 'none' });
    editNode(f.db, f.ctx, { nodeId: f.topics.houseJobs, privacy: 'none' });
    for (const nodeId of [f.items.refreshVarnish, f.items.plumber]) {
      markDone(f.db, f.ctx, { nodeId });
      const { thought } = captureThought(f.db, f.ctx, { text: 'once more', matchLimit: 0 });
      const again = doAgain(f.db, f.ctx, { nodeId, thoughtId: thought.id });
      expect(again.node.effectivePrivacy).toBe('none');
      expect(ruleCode(() => getNode(f.db, again.node.id, agent))).toBe('not_found');
      expect(ruleCode(() => getThought(f.db, thought.id, agent))).toBe('not_found');
    }
    // An open one stays open, and an agent may do it again.
    markDone(f.db, f.ctx, { nodeId: f.items.readCues });
    expect(doAgain(f.db, { actor: 'agent:claude', now: f.ctx.now }, { nodeId: f.items.readCues }).node).toMatchObject({ privacy: null, effectivePrivacy: 'any' });
  });

  test('a thought resolves only once', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'varnish' });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.refreshVarnish });
    expect(ruleCode(() => resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.refreshVarnish }))).toBe('thought_resolved');
    expect(ruleCode(() => trashThought(f.db, f.ctx, { thoughtId: thought.id }))).toBe('thought_resolved');
    expect(getNode(f.db, f.items.refreshVarnish).node.repeatCount).toBe(1);
    expect(ruleCode(() => resolveAsSame(f.db, f.ctx, { thoughtId: UNKNOWN_ID, nodeId: f.items.refreshVarnish }))).toBe('not_found');
  });

  test('returning a thought to the Inbox takes back the repeat', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'varnish' });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.refreshVarnish });
    expect(returnThoughtToInbox(f.db, f.ctx, { thoughtId: thought.id })).toMatchObject({ status: 'inbox', nodeId: null });
    expect(getNode(f.db, f.items.refreshVarnish).node.repeatCount).toBe(0);
  });
});

describe('resolve as part', () => {
  test('as a step: the item gains a checklist line that remembers the thought', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'get the b-30 kind\nnot the cheap one' });
    const result = resolveAsPart(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.refreshVarnish });
    expect(result.step).toMatchObject({ itemId: f.items.refreshVarnish, title: 'get the b-30 kind' });
    expect(result.thought).toMatchObject({ resolution: 'part', nodeId: f.items.refreshVarnish, stepId: result.step?.id });
    expect(result.node.repeatCount).toBe(0);
  });

  test('as a note: the text is appended to the body', () => {
    const f = buildFixture();
    const one = captureThought(f.db, f.ctx, { text: 'Shop closes at 5.' }).thought;
    const two = captureThought(f.db, f.ctx, { text: 'Ask for Dana.' }).thought;
    resolveAsPart(f.db, f.ctx, { thoughtId: one.id, nodeId: f.items.refreshVarnish, as: 'note' });
    const result = resolveAsPart(f.db, f.ctx, { thoughtId: two.id, nodeId: f.items.refreshVarnish, as: 'note' });
    expect(result.node.body).toBe('Shop closes at 5.\n\nAsk for Dana.');
    expect(result.step).toBeNull();
  });

  test('a step needs an item', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'x' });
    expect(ruleCode(() => resolveAsPart(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.topics.boatUpkeep }))).toBe('wrong_kind');
    expect(getThought(f.db, thought.id).status).toBe('inbox');
  });
});

describe('resolve as related', () => {
  test('creates a separate item beside the related one, linked both ways', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'Sand the oars too' });
    const { node, thought: resolved } = resolveAsRelated(f.db, f.ctx, { thoughtId: thought.id, relatedNodeId: f.items.refreshVarnish });
    expect(node).toMatchObject({ title: 'Sand the oars too', parentId: f.topics.boatUpkeep, itemType: 'task' });
    expect(resolved).toMatchObject({ resolution: 'related', nodeId: node.id });
    expect(getNode(f.db, node.id).links.outgoing.map((entry) => entry.target?.id)).toEqual([f.items.refreshVarnish]);
    expect(getNode(f.db, f.items.refreshVarnish).links.outgoing.map((entry) => entry.target?.id)).toEqual([node.id]);
    expect(getNode(f.db, f.items.refreshVarnish).node.repeatCount).toBe(0);
  });

  test('related to an area needs a topic', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'x' });
    expect(ruleCode(() => resolveAsRelated(f.db, f.ctx, { thoughtId: thought.id, relatedNodeId: f.areas.boat }))).toBe('bad_parent');
  });
});

describe('resolve as new', () => {
  test('an item takes the topic default type and keeps the thought as its original', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'Cook the nettle soup in spring' });
    const { node } = resolveAsNew(f.db, f.ctx, { thoughtId: thought.id, as: { kind: 'item', topicId: f.topics.untriedRecipes } });
    expect(node).toMatchObject({ title: 'Cook the nettle soup in spring', itemType: 'idea', status: null });
    expect(getNode(f.db, node.id).thoughts.map((t) => t.id)).toEqual([thought.id]);
  });

  test('a new topic and a new area', () => {
    const f = buildFixture();
    const one = captureThought(f.db, f.ctx, { text: 'insurance' }).thought;
    const topic = resolveAsNew(f.db, f.ctx, { thoughtId: one.id, as: { kind: 'topic', areaId: f.areas.boat, title: 'Insurance' } }).node;
    expect(topic).toMatchObject({ kind: 'topic', title: 'Insurance', parentId: f.areas.boat });
    const two = captureThought(f.db, f.ctx, { text: 'Apartment' }).thought;
    const area = resolveAsNew(f.db, f.ctx, { thoughtId: two.id, as: { kind: 'area', areaKind: 'asset', starterTopics: true } }).node;
    expect(area).toMatchObject({ kind: 'area', title: 'Apartment', areaKind: 'asset' });
    expect(getAreaTree(f.db, area.id).topics).toHaveLength(4);
  });

  test('a refused placement leaves the thought in the Inbox', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'x' });
    expect(ruleCode(() => resolveAsNew(f.db, f.ctx, { thoughtId: thought.id, as: { kind: 'item', topicId: f.areas.boat } }))).toBe('bad_parent');
    expect(listInbox(f.db)).toHaveLength(1);
  });
});

describe('a thought in the trash', () => {
  test('it leaves the Inbox and search, is listed with when it was trashed, and comes back to the Inbox', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'random passing musing' });
    const earlier = captureThought(f.db, f.ctx, { text: 'another musing' }).thought;
    expect(trashThought(f.db, f.at('2025-07-19T16:00:00Z'), { thoughtId: earlier.id })).toMatchObject({ status: 'trashed', resolution: null });
    trashThought(f.db, f.at('2025-07-19T17:00:00Z'), { thoughtId: thought.id });
    expect(listInbox(f.db)).toEqual([]);
    expect(search(f.db, { query: 'musing' })).toEqual([]);
    expect(search(f.db, { query: 'musing', includeTrashed: true })).toHaveLength(2);
    expect(listTrashedThoughts(f.db).map((row) => [row.text, row.status, row.trashedAt])).toEqual([
      ['random passing musing', 'trashed', '2025-07-19T17:00:00.000Z'],
      ['another musing', 'trashed', '2025-07-19T16:00:00.000Z'],
    ]);
    // A change to it in the trash is not a new trashing; a restore and a second trashing is.
    editThought(f.db, f.at('2025-07-19T18:00:00Z'), { thoughtId: earlier.id, text: 'another musing, reworded' });
    expect(listTrashedThoughts(f.db).map((row) => row.text)).toEqual(['random passing musing', 'another musing, reworded']);
    expect(returnThoughtToInbox(f.db, f.at('2025-07-19T19:00:00Z'), { thoughtId: earlier.id })).toMatchObject({ status: 'inbox' });
    expect(search(f.db, { query: 'reworded' })).toHaveLength(1);
    trashThought(f.db, f.at('2025-07-19T20:00:00Z'), { thoughtId: earlier.id });
    expect(listTrashedThoughts(f.db)[0]).toMatchObject({ id: earlier.id, trashedAt: '2025-07-19T20:00:00.000Z' });
  });

  test('an agent is shown only the ones it may read, and can neither empty the trash nor delete one', () => {
    const f = buildFixture();
    const agent = { actor: 'agent:claude' };
    const open = captureThought(f.db, f.ctx, { text: 'an open thought' }).thought.id;
    const hidden = captureThought(f.db, f.ctx, { text: 'ZQHIDDEN thought', privacy: 'none' }).thought.id;
    for (const thoughtId of [open, hidden]) trashThought(f.db, f.ctx, { thoughtId });
    expect(listTrashedThoughts(f.db)).toHaveLength(2);
    expect(listTrashedThoughts(f.db, { viewer: 'agent' }).map((row) => row.id)).toEqual([open]);
    expect(ruleCode(() => runOperation(f.db, agent, 'returnThoughtToInbox', { thoughtId: hidden }))).toBe('not_found');
    for (const input of [{}, { thoughtIds: [open] }]) {
      expect(ruleCode(() => runOperation(f.db, agent, 'emptyTrash', input))).toBe('forbidden');
      expect(ruleCode(() => emptyTrash(f.db, agent, input))).toBe('forbidden');
      expect(ruleCode(() => emptyTrash(f.db, { actor: 'user', viewer: 'agent' }, input))).toBe('forbidden');
      expect(applyForSync(f.db, agent, 'emptyTrash', input).outcome).toBe('dropped');
    }
    expect(listTrashedThoughts(f.db)).toHaveLength(2);
    // What an agent can do to one: bring it back.
    expect(runOperation(f.db, agent, 'returnThoughtToInbox', { thoughtId: open })).toMatchObject({ status: 'inbox' });
  });
});

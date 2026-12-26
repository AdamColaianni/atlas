import { describe, expect, test } from 'vitest';
import { captureThought, resolveAsSame } from './capture.js';
import { RuleError } from './errors.js';
import { getRow } from './events.js';
import { buildFixture, type Fixture } from './fixtures.js';
import { ulid } from './ids.js';
import { demoteArea } from './levels.js';
import { addLink, linkRelated } from './links.js';
import { addListEntry, createList } from './lists.js';
import { demoteTopic as demoteTopicBefore } from './made-before.js';
import { getNode, type NodeHistoryEvent } from './queries.js';
import { SCRUBBED_MARK, scrubThought } from './scrub.js';
import { applyForSync } from './sync-policy.js';
import { createItem, createTopic, demoteTopic, editNode, mergeNodes, renameNode } from './tree.js';
import { undoOperation } from './undo.js';

/**
 * A node that was merged away is a row that leads elsewhere. It must not
 * stand in the way of anything, must not be named to an agent it is hidden
 * from, and what it held must stay readable from the node it went into.
 */

const NOW = { now: new Date('2025-07-19T15:00:00Z') };
const AGENT = { actor: 'agent:claude', now: NOW.now };
const READS_AS_AGENT = { ...NOW, viewer: 'agent' } as const;

/** A topic in House whose only item was merged into the varnish item of the Boat area. */
function emptied(extra: { privacy?: 'none' } = {}): { f: Fixture; topic: string; loser: string; survivor: string; mergeOp: string } {
  const f = buildFixture();
  const topic = createTopic(f.db, f.ctx, { areaId: f.areas.house, title: 'Errands' }).id;
  const loser = createItem(f.db, f.ctx, { topicId: topic, title: 'ZQHIDDEN errand', ...extra }).id;
  const survivor = f.items.refreshVarnish;
  const mergeOp = ulid();
  mergeNodes(f.db, { ...f.ctx, opId: mergeOp }, { loserId: loser, survivorId: survivor });
  return { f, topic, loser, survivor, mergeOp };
}

function refusalOf(run: () => unknown): RuleError {
  try {
    run();
  } catch (error) {
    if (error instanceof RuleError) return error;
    throw error;
  }
  throw new Error('It was not refused.');
}

describe('demoting a topic whose item was merged elsewhere', () => {
  const parentOf = (f: Fixture, id: string): unknown => getRow(f.db, 'nodes', { id })?.['parent_id'];

  test('works, and undoing the demotion and the merge puts everything back', () => {
    const { f, topic, loser, survivor, mergeOp } = emptied();
    const demoteOp = ulid();
    expect(demoteTopic(f.db, { ...f.ctx, opId: demoteOp }, { topicId: topic, intoTopicId: f.topics.houseJobs })).toMatchObject({ kind: 'item' });
    expect(parentOf(f, loser)).toBe(f.topics.boatUpkeep);
    expect(getNode(f.db, loser, NOW).redirectedFrom).toBe(loser);
    undoOperation(f.db, f.ctx, demoteOp);
    expect(parentOf(f, loser)).toBe(topic);
    undoOperation(f.db, f.ctx, mergeOp);
    expect(getNode(f.db, loser, NOW).node).toMatchObject({ id: loser, parentId: topic, mergedInto: null });
    expect(getNode(f.db, survivor, NOW).mergedFrom).toEqual([]);
  });

  test('undoing the merge afterwards brings the item back beside the one it was merged into', () => {
    const { f, topic, loser, mergeOp } = emptied();
    demoteTopic(f.db, f.ctx, { topicId: topic, intoTopicId: f.topics.houseJobs });
    undoOperation(f.db, f.ctx, mergeOp);
    expect(getNode(f.db, loser, NOW).node).toMatchObject({ kind: 'item', title: 'ZQHIDDEN errand', parentId: f.topics.boatUpkeep, mergedInto: null });
  });

  test('works when the survivor has become a topic itself', () => {
    const { f, topic, loser, survivor } = emptied();
    expect(applyForSync(f.db, { ...f.ctx, opId: ulid() }, 'promoteItem', { itemId: survivor }).outcome).toBe('applied');
    demoteTopic(f.db, f.ctx, { topicId: topic, intoTopicId: f.topics.houseJobs });
    expect(parentOf(f, loser)).toBe(f.topics.houseJobs);
  });

  test('works for an area whose topics hold nothing else, and does the same when a device sent it', () => {
    for (const how of ['directly', 'from a device'] as const) {
      const { f, topic, loser } = emptied();
      const area = getNode(f.db, topic, NOW).node.areaId;
      for (const id of [f.items.plumber, f.items.watering]) mergeNodes(f.db, f.ctx, { loserId: id, survivorId: f.items.fenderRopes });
      const input = { areaId: area, intoAreaId: f.areas.theater };
      if (how === 'directly') demoteArea(f.db, f.ctx, input);
      else expect(applyForSync(f.db, { ...f.ctx, opId: ulid() }, 'demoteArea', input).outcome).toBe('applied');
      expect([getNode(f.db, topic, NOW).node.kind, parentOf(f, loser), parentOf(f, f.items.plumber)]).toEqual(['item', f.topics.boatUpkeep, f.topics.boatChandlery]);
    }
  });

  test('is still refused while the topic holds an item of its own', () => {
    const { f, topic } = emptied();
    createItem(f.db, f.ctx, { topicId: topic, title: 'Post the parcel' });
    const refusal = refusalOf(() => demoteTopic(f.db, f.ctx, { topicId: topic, intoTopicId: f.topics.houseJobs }));
    expect(refusal.code).toBe('not_simple');
    expect(refusal.message).toContain('it still holds "Post the parcel"');
  });
});

describe('an agent is never told the title of a merged item hidden from it', () => {
  test.each(['the item was private', 'the item it went into is private'])('when demoting the topic or its area: %s', (which) => {
    const { f, topic, loser, survivor } = emptied(which === 'the item was private' ? { privacy: 'none' } : {});
    // The merge of a private item made the survivor private; the user opened it again.
    editNode(f.db, f.ctx, { nodeId: survivor, privacy: which === 'the item was private' ? 'any' : 'none' });
    const into = { topicId: topic, intoTopicId: f.topics.houseJobs };
    const attempts = [
      () => demoteTopic(f.db, AGENT, into),
      () => demoteTopicBefore(f.db, AGENT, into),
      () => demoteArea(f.db, AGENT, { areaId: f.areas.house, intoAreaId: f.areas.theater }),
    ];
    for (const attempt of attempts) {
      const refusal = refusalOf(attempt);
      const said = JSON.stringify([refusal.message, refusal.details]);
      expect(said).not.toContain('ZQHIDDEN');
      expect(said).not.toContain(loser);
    }
    expect(refusalOf(() => demoteTopic(f.db, AGENT, into)).code).toBe('private');
    // The user can.
    expect(demoteTopic(f.db, f.ctx, into).kind).toBe('item');
  });
});

describe('what a merged node held is read with the one it went into', () => {
  const former = (history: readonly NodeHistoryEvent[]): [string, string | undefined][] =>
    history.filter((event) => event.entity === 'nodes' && event.op === 'node.rename').map((event) => [String(event.after?.['title']), event.formerNodeId]);

  test('its history, through a chain, in order, each event marked with the node it belonged to', () => {
    const f = buildFixture();
    const { plumber: first, fenderRopes: second, refreshVarnish: survivor } = f.items;
    renameNode(f.db, f.ctx, { nodeId: first, title: 'First, renamed' });
    renameNode(f.db, f.ctx, { nodeId: survivor, title: 'Survivor, renamed' });
    renameNode(f.db, f.ctx, { nodeId: second, title: 'Second, renamed' });
    const { thought } = captureThought(f.db, f.ctx, { text: 'again', matchLimit: 0 });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: first });
    mergeNodes(f.db, f.ctx, { loserId: first, survivorId: second });
    mergeNodes(f.db, f.ctx, { loserId: second, survivorId: survivor });
    for (const id of [first, second, survivor]) {
      const { history } = getNode(f.db, id, NOW);
      expect(former(history)).toEqual([['First, renamed', first], ['Survivor, renamed', undefined], ['Second, renamed', second]]);
      expect(history.map((event) => event.seq)).toEqual([...new Set(history.map((event) => event.seq))].sort((a, b) => a - b));
      // Filed under the first, moved to the second, then to the survivor.
      expect(history.filter((event) => event.entity === 'thoughts').map((event) => event.formerNodeId)).toEqual([first, second, undefined]);
    }
  });

  test('its list notes and link labels the merge dropped, for the reader who may see the other end', () => {
    const f = buildFixture();
    const { plumber: loser, refreshVarnish: survivor, fenderRopes: open, walnutLoaf: hidden } = f.items;
    const list = createList(f.db, f.ctx, { title: 'Saturday', kind: 'manual' }).id;
    addListEntry(f.db, f.ctx, { listId: list, nodeId: survivor });
    addListEntry(f.db, f.ctx, { listId: list, nodeId: loser, note: 'ENTRYNOTE before noon' });
    for (const [toRef, name] of [[open, 'OPEN'], [hidden, 'ZQHIDDEN']] as const) {
      linkRelated(f.db, f.ctx, { nodeId: survivor, otherId: toRef });
      addLink(f.db, f.ctx, { fromNode: loser, toKind: 'node', toRef, label: `${name} out` });
      addLink(f.db, f.ctx, { fromNode: toRef, toKind: 'node', toRef: loser, label: `${name} in` });
    }
    addLink(f.db, f.ctx, { fromNode: survivor, toKind: 'url', toRef: 'https://example.test/pipes' });
    addLink(f.db, f.ctx, { fromNode: loser, toKind: 'url', toRef: 'https://example.test/pipes', label: 'the good diagram' });
    addLink(f.db, f.ctx, { fromNode: loser, toKind: 'node', toRef: survivor, label: 'maybe the same' });
    editNode(f.db, f.ctx, { nodeId: hidden, privacy: 'none' });
    mergeNodes(f.db, f.ctx, { loserId: loser, survivorId: survivor });

    const [merged] = getNode(f.db, survivor, NOW).mergedFrom;
    expect(merged?.droppedEntries).toMatchObject([{ list: { id: list, title: 'Saturday' }, entry: { note: 'ENTRYNOTE before noon' } }]);
    expect(merged?.droppedLinks.map(({ link, other }) => [link.label, other?.id ?? null]).sort()).toEqual(
      [['OPEN out', open], ['OPEN in', open], ['ZQHIDDEN out', hidden], ['ZQHIDDEN in', hidden], ['the good diagram', null], ['maybe the same', survivor]].sort(),
    );
    const agent = getNode(f.db, survivor, READS_AS_AGENT);
    expect(agent.mergedFrom[0]?.droppedLinks.map(({ link }) => link.label).sort()).toEqual(['OPEN in', 'OPEN out', 'maybe the same', 'the good diagram']);
    expect(agent.mergedFrom[0]?.droppedEntries).toHaveLength(1);
    expect(JSON.stringify(agent)).not.toContain('ZQHIDDEN');
    expect(JSON.stringify(agent)).not.toContain(hidden);
  });

  test('not what was hidden from the reader, nor what was scrubbed', () => {
    const f = buildFixture();
    const { plumber, fenderRopes: open, refreshVarnish: survivor } = f.items;
    renameNode(f.db, f.ctx, { nodeId: plumber, title: 'ZQHIDDEN visit' });
    editNode(f.db, f.ctx, { nodeId: plumber, privacy: 'none' });
    renameNode(f.db, f.ctx, { nodeId: open, title: 'SECRETWORDS here' });
    const { thought } = captureThought(f.db, f.ctx, { text: 'SECRETWORDS here', matchLimit: 0 });
    for (const loserId of [plumber, open]) mergeNodes(f.db, f.ctx, { loserId, survivorId: survivor });
    editNode(f.db, f.ctx, { nodeId: survivor, privacy: 'any' });
    expect(JSON.stringify(getNode(f.db, survivor, NOW).history)).toContain('ZQHIDDEN visit');
    const agent = getNode(f.db, survivor, READS_AS_AGENT).history;
    expect(JSON.stringify(agent)).not.toContain('ZQHIDDEN');
    expect(agent.some((event) => event.formerNodeId === plumber)).toBe(false);
    expect(former(agent)).toEqual([['SECRETWORDS here', open]]);
    scrubThought(f.db, f.ctx, { thoughtId: thought.id, also: [{ kind: 'node_title', id: open }] });
    for (const reader of [NOW, READS_AS_AGENT]) {
      const text = JSON.stringify(getNode(f.db, survivor, reader));
      expect(text).not.toContain('SECRETWORDS');
      expect(text).toContain(SCRUBBED_MARK);
    }
  });
});

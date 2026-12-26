import { describe, expect, test } from 'vitest';
import { captureThought, resolveAsSame } from './capture.js';
import { markDone } from './doing.js';
import { listEvents, selectRow, selectRows, type AtlasDb } from './events.js';
import { UNKNOWN_ID, buildFixture, buildHiddenWorld, ruleCode } from './fixtures.js';
import { addListEntry, createList } from './lists.js';
import { demoteTopic } from './made-before.js';
import type { OperationName } from './operations.js';
import { getNode, getThought } from './queries.js';
import { scrubThought } from './scrub.js';
import { applyForSync, type SyncResult } from './sync-policy.js';
import { SHA, agent, agentFinds, device, kept, remove, undoneBatch } from './sync-sweep-cases.js';
import { createItem, createTopic, editNode, mergeNodes, promoteItem, trashNode } from './tree.js';
import type { Thought } from './types.js';

/**
 * What the conflict policy keeps of typed text, and who may read it, case by
 * case, and the hidden-versus-missing check for agents. The two sweeps over every
 * operation and target state are in `sync-policy-sweep-kept.test.ts` and
 * `sync-policy-sweep-private.test.ts`.
 */

function thoughtOf(result: SyncResult): Thought {
  return result.result as Thought;
}

describe('1. a typed step title is kept when the item became a step', () => {
  test('resolveAsPart as a step on what became a step: filed under the step, the title in the note', () => {
    const f = buildFixture();
    const thought = captureThought(f.db, f.ctx, { text: 'thought two' }).thought.id;
    demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery });
    const r = applyForSync(f.db, device(), 'resolveAsPart', { thoughtId: thought, nodeId: f.items.refreshVarnish, as: 'step', title: 'typed step title' });
    expect(r.outcome).toBe('redirected');
    const after = getThought(f.db, thought);
    expect(after).toMatchObject({ status: 'resolved', stepId: f.items.refreshVarnish, noteAbout: f.items.refreshVarnish });
    expect(after.note).toContain('Typed with it: typed step title');
  });
});

describe('2. private text never lands where agents can read it', () => {
  test('captureThought with privacy none into an undone batch is captured outside it with all its input', () => {
    const f = buildFixture();
    const batch = undoneBatch(f);
    const ctx = device({ batchId: batch });
    const r = applyForSync(f.db, ctx, 'captureThought', { text: 'my secret diagnosis', privacy: 'none', capturedAt: '2025-07-01T00:00:00.000Z', device: 'Phone' });
    expect(r).toMatchObject({ outcome: 'redirected', code: 'batch_closed' });
    const row = selectRow(f.db, `SELECT * FROM thoughts WHERE text = 'my secret diagnosis'`);
    expect(row).toMatchObject({ privacy: 'none', captured_at: '2025-07-01T00:00:00.000Z', device: 'Phone', source: 'app', note: null });
    expect(listEvents(f.db, { opId: ctx.opId ?? '' }).every((event) => event.batchId === null)).toBe(true);
    expect(agentFinds(f.db, 'secret diagnosis')).toBe(false);
  });

  test('createItem with privacy none into a trashed topic: the Inbox thought is private', () => {
    const f = buildFixture();
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    const r = applyForSync(f.db, device(), 'createItem', { topicId: f.topics.boatUpkeep, title: 'private item title', privacy: 'none' });
    expect(thoughtOf(r).privacy).toBe('none');
    expect(agentFinds(f.db, 'private item title')).toBe(false);
  });

  test('editNode with privacy none and a body on a removed node: private', () => {
    const f = buildFixture();
    remove(f, f.items.refreshVarnish);
    const r = applyForSync(f.db, device(), 'editNode', { nodeId: f.items.refreshVarnish, body: 'private body text', privacy: 'none', fields: { a: 'fieldval' } });
    expect(thoughtOf(r).privacy).toBe('none');
    expect(agentFinds(f.db, 'private body text')).toBe(false);
    expect(agentFinds(f.db, 'fieldval')).toBe(false);
  });

  test('editThought on a deleted private thought: private', () => {
    const f = buildFixture();
    const t = captureThought(f.db, f.ctx, { text: 'private thought', privacy: 'none' }).thought.id;
    resolveAsSame(f.db, f.ctx, { thoughtId: t, nodeId: f.items.refreshVarnish });
    remove(f, f.items.refreshVarnish);
    const r = applyForSync(f.db, device(), 'editThought', { thoughtId: t, text: 'private thought reworded' });
    expect(thoughtOf(r).privacy).toBe('none');
    expect(agentFinds(f.db, 'reworded')).toBe(false);
  });

  test('editThought on a deleted thought filed under a private node: private', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, privacy: 'none' });
    const t = captureThought(f.db, f.ctx, { text: 'thought about private node' }).thought.id;
    resolveAsSame(f.db, f.ctx, { thoughtId: t, nodeId: f.items.refreshVarnish });
    remove(f, f.items.refreshVarnish);
    const r = applyForSync(f.db, device(), 'editThought', { thoughtId: t, text: 'reworded about private node' });
    expect(thoughtOf(r).privacy).toBe('none');
    expect(agentFinds(f.db, 'reworded about')).toBe(false);
  });

  test('an id nothing records counts as private', () => {
    const f = buildFixture();
    const r = applyForSync(f.db, device(), 'renameNode', { nodeId: UNKNOWN_ID, title: 'aimed at nothing' });
    expect(thoughtOf(r).privacy).toBe('none');
  });

  test('a public target keeps the thought public', () => {
    const f = buildFixture();
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    const r = applyForSync(f.db, device(), 'createItem', { topicId: f.topics.boatUpkeep, title: 'plain item' });
    expect(thoughtOf(r).privacy).toBeNull();
  });
});

describe('3. notes: no hidden place on a readable thought, no refusal text, typed text verbatim', () => {
  test('a note naming a private topic makes the thought private', () => {
    const f = buildFixture();
    const h = createTopic(f.db, f.ctx, { areaId: f.areas.house, title: 'SECRET Papers', privacy: 'none' }).id;
    const t = captureThought(f.db, f.ctx, { text: 'plain thought' }).thought.id;
    trashNode(f.db, f.ctx, { nodeId: h });
    const r = applyForSync(f.db, device(), 'resolveAsRelated', { thoughtId: t, relatedNodeId: f.items.plumber, topicId: h, title: 'typed related title' });
    expect(r.outcome).toBe('redirected');
    expect(getThought(f.db, t)).toMatchObject({ privacy: 'none', noteAbout: h });
    expect(getThought(f.db, t).note).toContain('SECRET Papers');
    expect(agentFinds(f.db, 'SECRET')).toBe(false);
  });

  test('a note naming a list pinned to a private area makes the thought private', () => {
    const f = buildFixture();
    buildHiddenWorld(f, '2025-07-19');
    const l = createList(f.db, f.ctx, { title: 'SECRET list', areaId: f.areas.boat }).id;
    addListEntry(f.db, f.ctx, { listId: l, nodeId: f.items.plumber, note: 'old' });
    const r = applyForSync(f.db, device(), 'addListEntry', { listId: l, nodeId: f.items.plumber, note: 'new entry note' });
    expect(r.outcome).toBe('redirected');
    expect(thoughtOf(r).privacy).toBe('none');
    expect(agentFinds(f.db, 'new entry note')).toBe(false);
  });

  test('a note is the policy\'s own words, never a refusal\'s message', () => {
    const f = buildFixture();
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatChandlery });
    const notes = [
      applyForSync(f.db, device(), 'setWaiting', { nodeId: f.items.refreshVarnish, waitingOn: 'the shop' }),
      applyForSync(f.db, device(), 'createItem', { topicId: f.topics.boatChandlery, title: 'Seat cushions' }),
    ].map((r) => thoughtOf(r).note ?? '');
    for (const note of notes) {
      expect(note).not.toMatch(/No \w+ with id|cannot take more changes|already|This /u);
    }
    expect(notes[0]).toBe('Waiting on this, for Boat › Upkeep › Varnish refresh.\nIt could not be applied there.');
  });

  test('a typed label that looks like a placeholder is copied as typed', () => {
    const f = buildFixture();
    remove(f, f.items.refreshVarnish);
    const label = `see {node:${f.items.plumber}} ok`;
    const r = applyForSync(f.db, device(), 'addLink', { fromNode: f.items.refreshVarnish, toKind: 'url', toRef: 'https://x.test', label });
    expect(thoughtOf(r).note).toContain(`Label: ${label}`);
  });
});

describe('4. a file for a live thought is not dropped', () => {
  test('addAttachment to a live thought in an undone batch is written outside the batch', () => {
    const f = buildFixture();
    const t = captureThought(f.db, f.ctx, { text: 'has file' }).thought.id;
    const batch = undoneBatch(f);
    const r = applyForSync(f.db, device({ batchId: batch }), 'addAttachment', { thoughtId: t, filename: 'scan.pdf', mime: 'application/pdf', sha256: SHA, path: 'a/scan.pdf' });
    expect(r).toMatchObject({ outcome: 'redirected', code: 'batch_closed' });
    expect(selectRow(f.db, `SELECT thought_id FROM attachments WHERE filename = 'scan.pdf'`)?.['thought_id']).toBe(t);
  });

  test('addAttachment to a deleted thought is dropped', () => {
    const f = buildFixture();
    const t = captureThought(f.db, f.ctx, { text: 'has file' }).thought.id;
    resolveAsSame(f.db, f.ctx, { thoughtId: t, nodeId: f.items.refreshVarnish });
    remove(f, f.items.refreshVarnish);
    const r = applyForSync(f.db, device(), 'addAttachment', { thoughtId: t, filename: 'scan.pdf', mime: 'application/pdf', sha256: SHA, path: 'a/scan.pdf' });
    expect(r).toMatchObject({ outcome: 'dropped', code: 'not_found' });
  });

  test('addAlias with another expansion for the same term is not taken for a duplicate', () => {
    const f = buildFixture();
    const r = applyForSync(f.db, device(), 'addAlias', { term: 'mn', expansion: 'firmware' });
    expect(r.outcome).not.toBe('dropped');
    expect(kept(f.db, 'firmware')).toBe(true);
  });
});

describe('5. reorderNode after a change of level is dropped (2.2)', () => {
  test('the item that became a topic keeps the place the promotion gave it', () => {
    const f = buildFixture();
    promoteItem(f.db, f.ctx, { itemId: f.items.refreshVarnish });
    const before = selectRow(f.db, `SELECT position FROM nodes WHERE id = :id`, { id: f.items.refreshVarnish });
    expect(applyForSync(f.db, device(), 'reorderNode', { nodeId: f.items.refreshVarnish, place: 'start' })).toEqual({ outcome: 'dropped', code: 'wrong_kind' });
    expect(applyForSync(f.db, device(), 'reorderNode', { nodeId: f.items.refreshVarnish, place: { after: f.items.fenderRopes } })).toEqual({
      outcome: 'dropped',
      code: 'wrong_kind',
    });
    expect(selectRow(f.db, `SELECT position FROM nodes WHERE id = :id`, { id: f.items.refreshVarnish })).toEqual(before);
  });
});

describe('6. a privacy edit is never dropped silently', () => {
  test('privacy none aimed at a merged-away node makes the survivor private', () => {
    const f = buildFixture();
    mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
    const r = applyForSync(f.db, device(), 'editNode', { nodeId: f.items.refreshVarnish, privacy: 'none' });
    expect(r).toMatchObject({ outcome: 'redirected', code: 'merged' });
    expect(selectRow(f.db, `SELECT privacy FROM nodes WHERE id = :id`, { id: f.items.fenderRopes })?.['privacy']).toBe('none');
  });

  test('privacy none with a body on a merged-away node: survivor private, body to a private Inbox thought', () => {
    const f = buildFixture();
    mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
    const r = applyForSync(f.db, device(), 'editNode', { nodeId: f.items.refreshVarnish, privacy: 'none', body: 'secret body' });
    expect(r).toMatchObject({ outcome: 'redirected', code: 'merged' });
    expect(selectRow(f.db, `SELECT privacy FROM nodes WHERE id = :id`, { id: f.items.fenderRopes })?.['privacy']).toBe('none');
    expect(thoughtOf(r)).toMatchObject({ text: 'secret body', privacy: 'none' });
  });

  test('privacy none aimed at an item that became a step makes the item holding it private', () => {
    const f = buildFixture();
    demoteTopic(f.db, f.ctx, { topicId: f.topics.boatUpkeep, intoTopicId: f.topics.boatChandlery });
    const r = applyForSync(f.db, device(), 'editNode', { nodeId: f.items.refreshVarnish, privacy: 'none' });
    expect(r.outcome).toBe('redirected');
    expect(selectRow(f.db, `SELECT privacy FROM nodes WHERE id = :id`, { id: f.topics.boatUpkeep })?.['privacy']).toBe('none');
  });

  test('making it public is dropped, on a merged-away node and on what became a step', () => {
    const f = buildFixture();
    editNode(f.db, f.ctx, { nodeId: f.items.fenderRopes, privacy: 'none' });
    mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
    expect(applyForSync(f.db, device(), 'editNode', { nodeId: f.items.refreshVarnish, privacy: 'any' })).toEqual({ outcome: 'dropped', code: 'merged' });
    expect(selectRow(f.db, `SELECT privacy FROM nodes WHERE id = :id`, { id: f.items.fenderRopes })?.['privacy']).toBe('none');

    const g = buildFixture();
    editNode(g.db, g.ctx, { nodeId: g.topics.boatUpkeep, privacy: 'none' });
    demoteTopic(g.db, g.ctx, { topicId: g.topics.boatUpkeep, intoTopicId: g.topics.boatChandlery });
    expect(applyForSync(g.db, device(), 'editNode', { nodeId: g.items.refreshVarnish, privacy: 'any' }).outcome).toBe('dropped');
    expect(selectRow(g.db, `SELECT privacy FROM nodes WHERE id = :id`, { id: g.topics.boatUpkeep })?.['privacy']).toBe('none');
  });
});

describe('7. operations on something whose creation went to the Inbox', () => {
  test('later operations join the note of the thought standing in for it', () => {
    const f = buildFixture();
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    const create = device();
    const r = applyForSync(f.db, create, 'createItem', { topicId: f.topics.boatUpkeep, title: 'New thing' });
    const standIn = thoughtOf(r).id;
    const before = selectRows(f.db, `SELECT id FROM thoughts`).length;

    const step = applyForSync(f.db, device(), 'addStep', { itemId: standIn, title: 'first step of new thing' });
    const rename = applyForSync(f.db, device(), 'renameNode', { nodeId: standIn, title: 'New thing renamed' });
    const done = applyForSync(f.db, device(), 'markDone', { nodeId: standIn });
    expect([step.outcome, rename.outcome, done.outcome]).toEqual(['redirected', 'redirected', 'dropped']);
    expect(selectRows(f.db, `SELECT id FROM thoughts`).length).toBe(before);
    const note = getThought(f.db, standIn).note ?? '';
    expect(note).toContain('A step of it, typed later: first step of new thing');
    expect(note).toContain('A new title for it, typed later: New thing renamed');
    expect(note).not.toContain('emptied');
  });

  test('nothing is said to have been emptied from the trash unless it was', () => {
    const f = buildFixture();
    const r = applyForSync(f.db, device(), 'renameNode', { nodeId: UNKNOWN_ID, title: 'aimed at nothing' });
    expect(thoughtOf(r).note).toBe('A new title for something no longer there.\nIt is no longer there.');
  });
});

describe('8. a setting is not typed text', () => {
  test('a refused setting is dropped, never sent to the Inbox', () => {
    const f = buildFixture();
    const before = selectRows(f.db, `SELECT id FROM thoughts`).length;
    const r = applyForSync(f.db, agent(), 'setSetting', { key: 'theme', value: 'dark' });
    expect(r.outcome).toBe('dropped');
    expect(r.result).toBeUndefined();
    expect(selectRows(f.db, `SELECT id FROM thoughts`).length).toBe(before);
  });
});

describe('9. text aimed at a scrubbed thought goes nowhere (the one exception)', () => {
  test('editThought and a resolution with a title on a scrubbed thought are dropped; the text is not kept', () => {
    const f = buildFixture();
    const t = captureThought(f.db, f.ctx, { text: 'pin 4421' }).thought.id;
    scrubThought(f.db, f.ctx, { thoughtId: t });
    expect(applyForSync(f.db, device(), 'editThought', { thoughtId: t, text: 'pin 4421 again' })).toEqual({ outcome: 'dropped', code: 'scrubbed' });
    expect(applyForSync(f.db, device(), 'resolveAsNew', { thoughtId: t, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'pin 4421 item' } })).toEqual({
      outcome: 'dropped',
      code: 'scrubbed',
    });
    expect(kept(f.db, '4421')).toBe(false);
  });

  test('captureThought and operations on other rows are unaffected', () => {
    const f = buildFixture();
    const t = captureThought(f.db, f.ctx, { text: 'pin 4421' }).thought.id;
    scrubThought(f.db, f.ctx, { thoughtId: t });
    expect(applyForSync(f.db, device(), 'captureThought', { text: 'a new thought' }).outcome).toBe('applied');
    expect(applyForSync(f.db, device(), 'renameNode', { nodeId: f.items.refreshVarnish, title: 'Varnish' }).outcome).toBe('applied');
    // An operation with nothing typed still runs on the scrubbed thought.
    expect(applyForSync(f.db, device(), 'trashThought', { thoughtId: t }).outcome).toBe('applied');
  });
});

describe('10. fields keys that name prototype machinery are refused', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    test(`"${key}" is invalid_input on the plain path and a malformed message on the sync path`, () => {
      const f = buildFixture();
      const input = JSON.parse(`{"nodeId":"${f.items.refreshVarnish}","fields":{"${key}":"typed text","kept":"x"}}`) as { nodeId: string };
      expect(ruleCode(() => editNode(f.db, f.ctx, input))).toBe('invalid_input');
      expect(ruleCode(() => applyForSync(f.db, device(), 'editNode', input))).toBe('invalid_input');
      const create = JSON.parse(`{"topicId":"${f.topics.boatUpkeep}","title":"T","fields":{"${key}":"x"}}`) as { topicId: string; title: string };
      expect(ruleCode(() => createItem(f.db, f.ctx, create))).toBe('invalid_input');
      expect(getNode(f.db, f.items.refreshVarnish).node.fields).toEqual({});
      expect(({} as Record<string, unknown>)['kept']).toBeUndefined();
    });
  }
});

describe('11. other cases', () => {
  test('a resolution\'s new thought does not repeat its own text as "Typed with it"', () => {
    const f = buildFixture();
    const t = captureThought(f.db, f.ctx, { text: 'thought one' }).thought.id;
    resolveAsSame(f.db, f.ctx, { thoughtId: t, nodeId: f.items.plumber });
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    const r = applyForSync(f.db, device(), 'resolveAsNew', { thoughtId: t, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'typed title A' } });
    expect(thoughtOf(r).text).toBe('typed title A');
    expect(thoughtOf(r).note).not.toContain('Typed with it');
  });

  test('a place next to a merged-away node: next to the survivor when it is a sibling', () => {
    const f = buildFixture();
    const a = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'A' }).id;
    const b = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'B' }).id;
    mergeNodes(f.db, f.ctx, { loserId: a, survivorId: f.items.refreshVarnish });
    const ctx = device();
    applyForSync(f.db, ctx, 'createItem', { topicId: f.topics.boatUpkeep, title: 'After A', place: { after: a } });
    const order = selectRows(f.db, `SELECT title FROM nodes WHERE parent_id = :p AND merged_into IS NULL ORDER BY position, id`, { p: f.topics.boatUpkeep }).map(
      (row) => row['title'],
    );
    expect(order).toEqual(['Varnish refresh', 'After A', 'B']);
    expect(b).toBeDefined();
  });

  test('a place next to a merged-away node whose survivor is elsewhere: at the end', () => {
    const f = buildFixture();
    const a = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'A' }).id;
    createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'B' });
    mergeNodes(f.db, f.ctx, { loserId: a, survivorId: f.items.fenderRopes });
    applyForSync(f.db, device(), 'createItem', { topicId: f.topics.boatUpkeep, title: 'After A', place: { after: a } });
    const order = selectRows(f.db, `SELECT title FROM nodes WHERE parent_id = :p AND merged_into IS NULL ORDER BY position, id`, { p: f.topics.boatUpkeep }).map(
      (row) => row['title'],
    );
    expect(order).toEqual(['Varnish refresh', 'B', 'After A']);
  });
});

describe('note_about names what the note is about', () => {
  test('a creation under a parent: the parent; an edit: the node, even when it is gone', () => {
    const f = buildFixture();
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    expect(thoughtOf(applyForSync(f.db, device(), 'createItem', { topicId: f.topics.boatUpkeep, title: 'X' })).noteAbout).toBe(f.topics.boatUpkeep);
    const g = buildFixture();
    remove(g, g.items.refreshVarnish);
    expect(thoughtOf(applyForSync(g.db, device(), 'renameNode', { nodeId: g.items.refreshVarnish, title: 'Y' })).noteAbout).toBe(g.items.refreshVarnish);
  });

  test('two nodes: the more private, else the first', () => {
    const f = buildFixture();
    mergeNodes(f.db, f.ctx, { loserId: f.items.refreshVarnish, survivorId: f.items.fenderRopes });
    expect(thoughtOf(applyForSync(f.db, device(), 'renameNode', { nodeId: f.items.refreshVarnish, title: 'Y' })).noteAbout).toBe(f.items.refreshVarnish);
    const g = buildFixture();
    editNode(g.db, g.ctx, { nodeId: g.items.fenderRopes, privacy: 'none' });
    mergeNodes(g.db, g.ctx, { loserId: g.items.refreshVarnish, survivorId: g.items.fenderRopes });
    expect(thoughtOf(applyForSync(g.db, device(), 'renameNode', { nodeId: g.items.refreshVarnish, title: 'Y' })).noteAbout).toBe(g.items.fenderRopes);
  });

  test('the agent\'s privacy note names nothing', () => {
    const f = buildFixture();
    const w = buildHiddenWorld(f, '2025-07-19');
    const r = applyForSync(f.db, agent(), 'renameNode', { nodeId: w.hidden.items[0] ?? '', title: 'agent title' });
    expect(thoughtOf(r).noteAbout).toBeNull();
  });
});

// ------------------------------------------------------- hidden versus missing

describe('for an agent, a hidden id and an unknown id give the same answer and the same rows', () => {
  type Send = (id: string) => [OperationName, Record<string, unknown>];
  const sends: Record<string, Send> = {
    renameNode: (id) => ['renameNode', { nodeId: id, title: 'agent title' }],
    editNode: (id) => ['editNode', { nodeId: id, body: 'agent body' }],
    markDone: (id) => ['markDone', { nodeId: id }],
    addStep: (id) => ['addStep', { itemId: id, title: 'agent step' }],
    createItem: (id) => ['createItem', { topicId: id, title: 'agent item' }],
    addLink: (id) => ['addLink', { fromNode: id, toKind: 'url', toRef: 'https://agent.test', label: 'agent label' }],
    editStep: (id) => ['editStep', { stepId: id, title: 'agent step title' }],
    editThought: (id) => ['editThought', { thoughtId: id, text: 'agent words' }],
    createList: (id) => ['createList', { title: 'agent list', areaId: id }],
    addListEntry: (id) => ['addListEntry', { listId: id, nodeId: id, note: 'agent note' }],
    pinList: (id) => ['pinList', { listId: id, areaId: null }],
  };
  const hiddenOf = (w: ReturnType<typeof buildHiddenWorld>, name: string): string => {
    if (name === 'editStep') return w.hidden.steps[0] ?? '';
    if (name === 'editThought') return w.hidden.thoughts[0] ?? '';
    if (name === 'createItem') return w.hidden.topics[0] ?? '';
    if (name === 'createList') return w.hidden.areas[0] ?? '';
    if (name === 'addListEntry' || name === 'pinList') return w.hidden.lists[0] ?? '';
    return w.hidden.items[0] ?? '';
  };
  const written = (db: AtlasDb, opId: string) => ({
    thoughts: selectRows(db, `SELECT text, note, note_about, privacy, source, status FROM thoughts WHERE id IN (SELECT entity_id FROM events WHERE op_id = :op)`, {
      op: opId,
    }),
    events: listEvents(db, { opId }).map((event) => [event.entity, event.before === null, event.after === null]),
  });
  for (const [name, send] of Object.entries(sends)) {
    test(name, () => {
      const f = buildFixture();
      const w = buildHiddenWorld(f, '2025-07-19');
      const [op, hiddenInput] = send(hiddenOf(w, name));
      const hiddenCtx = agent();
      const hidden = applyForSync(f.db, hiddenCtx, op, hiddenInput);
      const [, missingInput] = send(UNKNOWN_ID);
      const missingCtx = agent();
      const missing = applyForSync(f.db, missingCtx, op, missingInput);
      expect({ outcome: hidden.outcome, code: hidden.code }).toEqual({ outcome: missing.outcome, code: missing.code });
      expect(written(f.db, hiddenCtx.opId ?? '')).toEqual(written(f.db, missingCtx.opId ?? ''));
    });
  }
});

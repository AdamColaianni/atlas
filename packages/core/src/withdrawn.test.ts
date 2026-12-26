import { afterEach, describe, expect, test } from 'vitest';
import { addAttachment } from './attachments.js';
import { captureThought, resolveAsPart } from './capture.js';
import { selectRows, type AtlasDb } from './events.js';
import { buildFixture, ruleCode } from './fixtures.js';
import { ulid } from './ids.js';
import { demoteArea } from './levels.js';
import { runOperation } from './operations.js';
import { getNode } from './queries.js';
import { addStep } from './steps.js';
import { applyServerEvents, runLocalOperation } from './sync/replica.js';
import { listPending, getLastSeq, wireEventsAfter } from './sync/state.js';
import { createWorld, deliver, local, onServer, sendOne, settle, syncedState, type SyncWorld } from './sync/testing.js';
import { applyForSync } from './sync-policy.js';
import { createItem, createTopic, demoteTopic, promoteItem } from './tree.js';

/**
 * Checklist steps and attachments are withdrawn: nobody makes a new one, and
 * what an earlier version made still arrives, replays, and is read.
 */

const FILE = { filename: 'receipt.pdf', mime: 'application/pdf', sha256: 'a'.repeat(64), path: '2026/receipt.pdf' };
const rows = (db: AtlasDb): unknown[] => ['steps', 'attachments', 'nodes', 'events'].map((table) => selectRows(db, `SELECT * FROM ${table}`));

describe('a new one is refused, and nothing is written', () => {
  test.each(['user', 'agent:claude'])('for %s, whatever the operation', (actor) => {
    const f = buildFixture();
    const ctx = { ...f.ctx, actor };
    const { thought } = captureThought(f.db, f.ctx, { text: 'splice the ends' });
    const { refreshVarnish: itemId } = f.items;
    const before = rows(f.db);
    const refusals: [string, string, () => unknown, string, unknown][] = [
      ['addStep', 'invalid_input', () => addStep(f.db, ctx, { itemId, title: 'x' }), 'addStep', { itemId, title: 'x' }],
      ['part as a step', 'invalid_input', () => resolveAsPart(f.db, ctx, { thoughtId: thought.id, nodeId: itemId, as: 'step' }), 'resolveAsPart', { thoughtId: thought.id, nodeId: itemId, as: 'step' }],
      ['part, not saying how', 'invalid_input', () => resolveAsPart(f.db, ctx, { thoughtId: thought.id, nodeId: itemId }), 'resolveAsPart', { thoughtId: thought.id, nodeId: itemId }],
      ['a file on a node', 'invalid_input', () => addAttachment(f.db, ctx, { nodeId: itemId, ...FILE }), 'addAttachment', { nodeId: itemId, ...FILE }],
      ['a file on a thought', 'invalid_input', () => addAttachment(f.db, ctx, { thoughtId: thought.id, ...FILE }), 'addAttachment', { thoughtId: thought.id, ...FILE }],
      ['a topic with items', 'not_simple', () => demoteTopic(f.db, ctx, { topicId: f.topics.houseJobs, intoTopicId: f.topics.workbench }), 'demoteTopic', { topicId: f.topics.houseJobs, intoTopicId: f.topics.workbench }],
      ['an area whose topics hold items', 'not_simple', () => demoteArea(f.db, ctx, { areaId: f.areas.boat, intoAreaId: f.areas.house }), 'demoteArea', { areaId: f.areas.boat, intoAreaId: f.areas.house }],
    ];
    for (const [what, code, direct, name, input] of refusals) {
      expect([what, ruleCode(direct)]).toEqual([what, code]);
      expect([what, ruleCode(() => runOperation(f.db, ctx, name, input))]).toEqual([what, code]);
    }
    expect(rows(f.db)).toEqual(before);
  });

  test("on a device's own copy, and nothing is queued", () => {
    withWorld((w) => {
      const phone = w.device('phone');
      const { itemId, thoughtId } = things(w);
      deliver(w, phone);
      const before = rows(phone.db);
      for (const actor of ['user', 'agent:claude']) {
        for (const [name, input] of [
          ['addStep', { itemId, title: 'x' }],
          ['resolveAsPart', { thoughtId, nodeId: itemId, as: 'step' }],
          ['addAttachment', { nodeId: itemId, ...FILE }],
        ] as const) {
          const run = (): unknown => runLocalOperation(phone.db, { opId: ulid(), name, input, at: w.tick(), actor, deviceId: phone.id } as Parameters<typeof runLocalOperation>[1]);
          expect([name, ruleCode(run)]).toEqual([name, 'invalid_input']);
        }
      }
      expect(rows(phone.db)).toEqual(before);
      expect(listPending(phone.db)).toEqual([]);
    });
  });

  test('a topic still becomes an item once its items are moved out, and an item with steps from before a topic', () => {
    const f = buildFixture();
    const topic = createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Oars' });
    expect(demoteTopic(f.db, f.ctx, { topicId: topic.id, intoTopicId: f.topics.boatUpkeep }).kind).toBe('item');
    expect(promoteItem(f.db, f.ctx, { itemId: topic.id }).kind).toBe('topic');
    createItem(f.db, f.ctx, { topicId: topic.id, title: 'Sand them' });
    expect(ruleCode(() => demoteTopic(f.db, f.ctx, { topicId: topic.id }))).toBe('not_simple');
  });
});

describe('what an earlier version made still replays', () => {
  test('sent by a device: a step, a thought as a step, a file, and a topic whose items become steps', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'splice the ends' });
    const itemId = f.items.fenderRopes;
    const send = (name: string, input: unknown): string => applyForSync(f.db, { actor: 'agent:claude', opId: ulid() }, name, input).outcome;
    expect(send('addStep', { itemId, title: 'Measure the old ones' })).toBe('applied');
    expect(send('resolveAsPart', { thoughtId: thought.id, nodeId: itemId })).toBe('applied');
    expect(send('addAttachment', { nodeId: itemId, ...FILE })).toBe('applied');
    const detail = getNode(f.db, itemId);
    expect(detail.steps.map((step) => step.title)).toEqual(['Measure the old ones', 'splice the ends']);
    expect(detail.attachments.map((file) => file.filename)).toEqual(['receipt.pdf']);

    const topic = createTopic(f.db, f.ctx, { areaId: f.areas.boat, title: 'Oars' });
    createItem(f.db, f.ctx, { topicId: topic.id, title: 'Sand them' });
    expect(send('demoteTopic', { topicId: topic.id, intoTopicId: f.topics.boatUpkeep })).toBe('applied');
    expect(getNode(f.db, topic.id).steps.map((step) => step.title)).toEqual(['Sand them']);
  });

  test("waiting in a device's queue: it is run again there after a rebase, and the server takes it", () => {
    withWorld((w) => {
      const phone = w.device('phone');
      const { itemId, topicId } = things(w);
      deliver(w, phone);
      expect(local(w, phone, 'addStep', { itemId, title: 'Buy mulch' })).toBeNull();
      expect(local(w, phone, 'addAttachment', { nodeId: itemId, ...FILE })).toBeNull();
      onServer(w, 'createItem', { topicId, title: 'Water' });
      const after = getLastSeq(phone.db);
      const rebased = applyServerEvents(phone.db, { after, events: wireEventsAfter(w.server, after, 5000) });
      expect(rebased.failing).toEqual([]);
      const held = (db: AtlasDb): unknown => {
        const { steps, attachments } = getNode(db, itemId);
        return [steps.map((step) => step.title), attachments.map((file) => file.filename)];
      };
      expect(held(phone.db)).toEqual([['Buy mulch'], ['receipt.pdf']]);
      while (sendOne(w, phone));
      expect(held(w.server)).toEqual([['Buy mulch'], ['receipt.pdf']]);
      // The events in the log reach a device that has only this version.
      const laptop = w.device('laptop');
      onServer(w, 'addStep', { itemId, title: 'Spread it' });
      onServer(w, 'addAttachment', { nodeId: itemId, ...FILE, filename: 'second.pdf' });
      for (const device of [phone, laptop]) {
        settle(w, device);
        expect(held(device.db)).toEqual([['Buy mulch', 'Spread it'], ['receipt.pdf', 'second.pdf']]);
        expect(syncedState(device.db)).toEqual(syncedState(w.server));
      }
    });
  });
});

let open: SyncWorld | null = null;
afterEach(() => {
  open?.close();
  open = null;
});

function withWorld(fn: (w: SyncWorld) => void): void {
  open = createWorld();
  fn(open);
}

/** An item in a topic, and a thought in the Inbox. */
function things(w: SyncWorld): { itemId: string; topicId: string; thoughtId: string } {
  const ctx = { actor: 'user', now: w.tick() };
  const area = runOperation(w.server, ctx, 'createArea', { title: 'Garden', areaKind: 'area' });
  const topic = runOperation(w.server, ctx, 'createTopic', { areaId: area.id, title: 'Beds' });
  const item = runOperation(w.server, ctx, 'createItem', { topicId: topic.id, title: 'Mulch the beds' });
  const { thought } = runOperation(w.server, ctx, 'captureThought', { text: 'not too deep', matchLimit: 0 });
  return { itemId: item.id, topicId: topic.id, thoughtId: thought.id };
}

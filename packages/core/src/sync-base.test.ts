import { describe, expect, test } from 'vitest';
import { captureThought, editThought, noteThoughtIn, resolveAsNew, resolveAsSame, returnThoughtToInbox, trashThought } from './capture.js';
import { latestEventSeq, mutate, selectRow, selectRows } from './events.js';
import { buildFixture, ruleCode, type Fixture } from './fixtures.js';
import { ulid } from './ids.js';
import { addStep, resolveAsPart } from './made-before.js';
import { getThought, listInbox, listTrashedThoughts } from './queries.js';
import { ERASED_NOTICE, KEPT_NOTICE, SCRUBBED_MARK, scrubThought } from './scrub.js';
import { editStep, removeStep, restoreStep } from './steps.js';
import { applyForSync, staleAfterScrub, staleAnswerFor, type SyncResult } from './sync-policy.js';
import { forgetKeptOperation, listKeptOperations, recordSyncOp } from './sync/state.js';
import { EMPTIED_FILED_NOTE, EMPTIED_NOTE, EMPTIED_NOTE_KEPT, EMPTIED_THOUGHT_NOTE } from './trash-unseen.js';
import { createItem, editNode, emptyTrash, moveNode, renameNode, restoreNode, trashNode } from './tree.js';
import type { OperationContext } from './types.js';

/**
 * The rules that read what a device had seen, in core alone: the context's
 * `baseSeq` against the log. The same rules across real devices and the
 * server are in packages/sync (`base.test.ts`).
 */

const DEVICE = '0000000000000000000000DEV1';

function withDevice(): Fixture {
  const f = buildFixture();
  f.db.exec(
    `INSERT INTO devices (id, name, kind, token_hash, created_at) VALUES ('${DEVICE}', 'pocket', 'phone', '${'a'.repeat(64)}', '2024-08-01T00:00:00.000Z')`,
  );
  return f;
}

/** An operation from the device, made when it had applied the server's log up to `baseSeq`. */
function from(baseSeq: number | undefined, extra: Partial<OperationContext> = {}): OperationContext {
  return { actor: 'user', deviceId: DEVICE, opId: ulid(), ...(baseSeq !== undefined ? { baseSeq } : {}), ...extra };
}

/** An operation of the device's own, made at `baseSeq`, applied and recorded for it as the server records it. */
function own(f: Fixture, baseSeq: number, name: string, input: unknown): SyncResult {
  const ctx = from(baseSeq);
  const result = applyForSync(f.db, ctx, name, input);
  recordSyncOp(f.db, { opId: ctx.opId ?? '', deviceId: DEVICE, actor: 'user', outcome: result.outcome, code: result.code ?? null, at: '2024-10-01T10:00:00.000Z' });
  return result;
}

/** The stored rows and events that hold a piece of text, in any letter case. */
function holding(f: Fixture, text: string): unknown[] {
  const tables = ['thoughts', 'nodes', 'steps', 'links', 'list_entries', 'attachments', 'events', 'sync_ops'];
  return tables.flatMap((table) =>
    selectRows(f.db, `SELECT * FROM ${table}`)
      .filter((row) => JSON.stringify(row).toLowerCase().includes(text.toLowerCase()))
      .map((row) => [table, row['id'] ?? row['seq'] ?? row['op_id']]),
  );
}

describe('text aimed at a scrubbed place', () => {
  test('is dropped from a device that had not seen the scrub, and applied from one that had', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: 'made-up secret words' }).thought.id;
    const before = latestEventSeq(f.db);
    scrubThought(f.db, f.ctx, { thoughtId: thought });
    const after = latestEventSeq(f.db);

    expect(applyForSync(f.db, from(before), 'editThought', { thoughtId: thought, text: 'made-up secret words, longer' })).toMatchObject({
      outcome: 'dropped',
      code: 'scrubbed',
    });
    expect(getThought(f.db, thought).text).toBe(SCRUBBED_MARK);
    // One that does not say what it had seen is taken to have seen nothing.
    expect(applyForSync(f.db, from(undefined), 'editThought', { thoughtId: thought, text: 'made-up secret words, again' }).outcome).toBe('dropped');
    expect(listInbox(f.db).map((row) => row.text)).not.toContain('made-up secret words, again');

    expect(applyForSync(f.db, from(after), 'editThought', { thoughtId: thought, text: 'new words, typed after' }).outcome).toBe('applied');
    expect(getThought(f.db, thought).text).toBe('new words, typed after');
  });

  test('the device that made the scrub is not stale, whatever its base', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: 'made-up secret words' }).thought.id;
    const base = latestEventSeq(f.db);
    // The device's own scrub, recorded for it as the server records every operation of a device.
    const scrub = from(base);
    expect(applyForSync(f.db, scrub, 'scrubThought', { thoughtId: thought }).outcome).toBe('applied');
    recordSyncOp(f.db, { opId: scrub.opId ?? '', deviceId: DEVICE, actor: 'user', outcome: 'applied', code: null, at: '2024-10-01T10:00:00.000Z' });
    // Its next operation was made offline too, on the same base.
    expect(applyForSync(f.db, from(base), 'editThought', { thoughtId: thought, text: 'what it is now' }).outcome).toBe('applied');
    expect(getThought(f.db, thought).text).toBe('what it is now');
  });

  test('the mark typed by hand is only text', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: 'an ordinary thought' }).thought.id;
    editThought(f.db, f.ctx, { thoughtId: thought, text: SCRUBBED_MARK });
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: SCRUBBED_MARK });
    const seen = { base: 0, deviceId: DEVICE };
    expect(staleAfterScrub(f.db, seen, 'editThought', { thoughtId: thought, text: 'typed over the mark' })).toBe(false);
    expect(applyForSync(f.db, from(0), 'editThought', { thoughtId: thought, text: 'typed over the mark' }).outcome).toBe('applied');
    expect(applyForSync(f.db, from(0), 'renameNode', { nodeId: f.items.plumber, title: 'Plumber' }).outcome).toBe('applied');
    expect(getThought(f.db, thought).text).toBe('typed over the mark');
  });

  test('only the columns the scrub erased are closed: other text on the same row is applied', () => {
    const f = withDevice();
    const item = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'made-up secret words' }).id;
    const thought = captureThought(f.db, f.ctx, { text: 'made-up secret words' }).thought.id;
    const base = latestEventSeq(f.db);
    scrubThought(f.db, f.ctx, { thoughtId: thought, also: [{ kind: 'node_title', id: item }] });
    expect(applyForSync(f.db, from(base), 'renameNode', { nodeId: item, title: 'Made-up Secret Words' }).outcome).toBe('dropped');
    expect(applyForSync(f.db, from(base), 'editNode', { nodeId: item, body: 'a body typed elsewhere' }).outcome).toBe('applied');
    expect(selectRow(f.db, `SELECT title, body FROM nodes WHERE id = :id`, { id: item })).toEqual({ title: SCRUBBED_MARK, body: 'a body typed elsewhere' });
  });
});

describe('an agent is told of a scrub only where it can read', () => {
  test('the stale answer is given to the user, and to an agent only for what it can read', () => {
    const f = withDevice();
    const item = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'made-up secret words' }).id;
    const thought = captureThought(f.db, f.ctx, { text: 'made-up secret words' }).thought.id;
    const base = latestEventSeq(f.db);
    scrubThought(f.db, f.ctx, { thoughtId: thought, also: [{ kind: 'node_title', id: item }] });
    const seen = { base, deviceId: DEVICE };
    const rename = { nodeId: item, title: 'typed by someone who had not seen the scrub' };
    expect(staleAnswerFor(f.db, seen, 'user', 'renameNode', rename)).toBe(true);
    expect(staleAnswerFor(f.db, seen, 'agent', 'renameNode', rename)).toBe(true);
    // Hidden since: the agent's operation is no longer answered as scrubbed, here or on the server.
    editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
    expect(staleAnswerFor(f.db, seen, 'user', 'renameNode', rename)).toBe(true);
    expect(staleAnswerFor(f.db, seen, 'agent', 'renameNode', rename)).toBe(false);
    expect(applyForSync(f.db, from(base, { actor: 'agent:claude' }), 'renameNode', rename)).toMatchObject({ outcome: 'dropped', code: 'not_found' });
  });
});

describe('a scrub, and a trash emptied on another device', () => {
  const SECRET = 'made-up secret words';

  test('a copy of the text sent to the Inbox, aimed at a place the scrub erases, is scrubbed too', () => {
    const f = withDevice();
    const base = latestEventSeq(f.db);
    // The other device empties the item first.
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.items.plumber] });
    // The device's queue: a capture, a rename of the item to the same words in other letters, and the scrub.
    const capture = own(f, base, 'captureThought', { text: SECRET, matchLimit: 0 });
    const thought = (capture.result as { thought: { id: string } }).thought.id;
    expect(own(f, base, 'renameNode', { nodeId: f.items.plumber, title: 'Made-Up Secret Words' })).toMatchObject({ outcome: 'redirected', code: 'not_found' });
    const kept = listInbox(f.db).find((row) => row.text === 'Made-Up Secret Words');
    expect(kept).toBeDefined();

    const scrub = own(f, base, 'scrubThought', { thoughtId: thought, also: [{ kind: 'node_title', id: f.items.plumber }] });
    expect(scrub.outcome).toBe('applied');
    expect((scrub.result as { scrubbed: unknown[] }).scrubbed).toEqual([
      { kind: 'node_title', id: f.items.plumber },
      { kind: 'thought_text', id: kept?.id },
    ]);
    expect(getThought(f.db, kept?.id ?? '')).toMatchObject({ text: SCRUBBED_MARK, note: SCRUBBED_MARK });
    expect(holding(f, SECRET)).toEqual([]);
    // The record names it, so every device and the log rewrite cover it.
    const record = selectRow(f.db, `SELECT after FROM events WHERE entity = 'scrubs' ORDER BY seq DESC LIMIT 1`)?.['after'];
    expect(String(record)).toContain(kept?.id ?? 'none');
  });

  test('a thought about the place that holds other text is left as it is', () => {
    const f = withDevice();
    const base = latestEventSeq(f.db);
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.items.plumber] });
    const thought = (own(f, base, 'captureThought', { text: SECRET, matchLimit: 0 }).result as { thought: { id: string } }).thought.id;
    own(f, base, 'addStep', { itemId: f.items.plumber, title: 'ask about the water meter' });
    own(f, base, 'editNode', { nodeId: f.items.plumber, body: SECRET });
    own(f, base, 'scrubThought', { thoughtId: thought, also: [{ kind: 'node_body', id: f.items.plumber }] });
    // The body edit's copy is scrubbed; the step, which is other text, is not.
    expect(listInbox(f.db).map((row) => row.text).sort()).toEqual([SCRUBBED_MARK, SCRUBBED_MARK, 'ask about the water meter']);
    expect(holding(f, SECRET)).toEqual([]);
  });

  test('the scrub of a thought the trash took still erases the places chosen with it', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: SECRET }).thought.id;
    resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'An item' } });
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: SECRET });
    editNode(f.db, f.ctx, { nodeId: f.items.watering, body: `before ${SECRET} after` });
    const base = latestEventSeq(f.db);
    // The other device empties the topic the thought was filed in.
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.topics.boatUpkeep] });
    expect(selectRow(f.db, `SELECT id FROM thoughts WHERE id = :id`, { id: thought })).toBeUndefined();
    expect(holding(f, SECRET)).not.toEqual([]);

    const scrub = own(f, base, 'scrubThought', {
      thoughtId: thought,
      also: [
        { kind: 'node_title', id: f.items.plumber },
        { kind: 'node_body', id: f.items.watering },
      ],
    });
    expect(scrub).toMatchObject({ outcome: 'applied', result: { skipped: [], keptCurrent: [] } });
    // Nothing is left to compare with, so each chosen place goes whole.
    expect(selectRow(f.db, `SELECT title FROM nodes WHERE id = :id`, { id: f.items.plumber })).toEqual({ title: SCRUBBED_MARK });
    expect(selectRow(f.db, `SELECT body FROM nodes WHERE id = :id`, { id: f.items.watering })).toEqual({ body: SCRUBBED_MARK });
    expect(holding(f, SECRET)).toEqual([]);
    // The user is told a whole place went, once for each row, in a private thought that quotes nothing and names it by id.
    const notices = listInbox(f.db);
    expect(notices.map((row) => [row.text, row.note, row.privacy, row.noteAbout]).sort()).toEqual(
      [f.items.plumber, f.items.watering].map((id) => [ERASED_NOTICE.text, ERASED_NOTICE.note, 'none', id]).sort(),
    );
    expect((scrub.result as { notices: string[] }).notices.sort()).toEqual(notices.map((row) => row.id).sort());
    expect(listInbox(f.db, { viewer: 'agent' })).toEqual([]);
    // The same places scrubbed again hold only the mark: nothing more goes, and nothing more is said.
    own(f, base, 'scrubThought', { thoughtId: thought, also: [{ kind: 'node_body', id: f.items.watering }] });
    expect(listInbox(f.db)).toHaveLength(2);
  });

  test('only for a device that had not seen the trash emptied: in every other case the thought is not found and nothing is erased', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: SECRET }).thought.id;
    resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'An item' } });
    const before = latestEventSeq(f.db);
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.topics.boatUpkeep] });
    const after = latestEventSeq(f.db);
    // Places that never held the text, as a mistaken or made-up list would name them.
    const also = [
      { kind: 'node_title' as const, id: f.items.plumber },
      { kind: 'node_title' as const, id: f.items.watering },
    ];
    const titles = (): unknown => selectRows(f.db, `SELECT id, title FROM nodes ORDER BY id`);
    const was = titles();
    // The HTTP API and the command line: no base.
    expect(ruleCode(() => scrubThought(f.db, f.ctx, { thoughtId: thought, also }))).toBe('not_found');
    expect(applyForSync(f.db, from(undefined), 'scrubThought', { thoughtId: thought, also })).toMatchObject({ outcome: 'dropped', code: 'not_found' });
    // A device that had seen the emptying, at once or long after.
    expect(own(f, after, 'scrubThought', { thoughtId: thought, also })).toMatchObject({ outcome: 'dropped', code: 'not_found' });
    // An agent, whatever the base.
    expect(applyForSync(f.db, from(before, { actor: 'agent:claude' }), 'scrubThought', { thoughtId: thought, also })).toMatchObject({
      outcome: 'dropped',
      code: 'forbidden',
    });
    expect(titles()).toEqual(was);
    expect(latestEventSeq(f.db)).toBe(after);
    // The device that had not seen it: applied.
    expect(own(f, before, 'scrubThought', { thoughtId: thought, also })).toMatchObject({ outcome: 'applied' });
    expect(titles()).not.toEqual(was);
  });

  test('a device that emptied the trash itself had seen it emptied', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: SECRET }).thought.id;
    resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'An item' } });
    const base = latestEventSeq(f.db);
    own(f, base, 'trashNode', { nodeId: f.topics.boatUpkeep });
    own(f, base, 'emptyTrash', { nodeIds: [f.topics.boatUpkeep] });
    expect(selectRow(f.db, `SELECT id FROM thoughts WHERE id = :id`, { id: thought })).toBeUndefined();
    expect(own(f, base, 'scrubThought', { thoughtId: thought, also: [{ kind: 'node_title', id: f.items.plumber }] })).toMatchObject({
      outcome: 'dropped',
      code: 'not_found',
    });
  });

  test('a second scrub of the same thought and place, or emptying the place, leaves the notice its explanation', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: SECRET }).thought.id;
    resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'An item' } });
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: `${SECRET} and more` });
    const base = latestEventSeq(f.db);
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.topics.boatUpkeep] });
    const scrub = { thoughtId: thought, also: [{ kind: 'node_title' as const, id: f.items.plumber }] };
    const told = [[ERASED_NOTICE.text, ERASED_NOTICE.note, 'none', f.items.plumber]];
    const inbox = (): unknown => listInbox(f.db).map((row) => [row.text, row.note, row.privacy, row.noteAbout]);
    expect(own(f, base, 'scrubThought', scrub).outcome).toBe('applied');
    expect(inbox()).toEqual(told);
    // Another device's, queued before it had seen either.
    const tablet = '0000000000000000000000DEV2';
    f.db.exec(
      `INSERT INTO devices (id, name, kind, token_hash, created_at) VALUES ('${tablet}', 'tablet', 'phone', '${'b'.repeat(64)}', '2024-08-01T00:00:00.000Z')`,
    );
    expect(applyForSync(f.db, from(base, { deviceId: tablet }), 'scrubThought', scrub).outcome).toBe('applied');
    expect(inbox()).toEqual(told);
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.items.plumber] });
    expect(inbox()).toEqual(told);
    // With the place gone too, the notice is not taken for the device's own edit of it.
    expect(own(f, base, 'scrubThought', scrub).outcome).toBe('applied');
    expect(inbox()).toEqual(told);
    expect(holding(f, SECRET)).toEqual([]);
  });

  test('then a place another device changed unseen keeps what it holds, and the user is told', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: SECRET }).thought.id;
    resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'An item' } });
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: SECRET });
    const base = latestEventSeq(f.db);
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.topics.boatUpkeep] });
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: 'Book the plumber, again' });

    const scrub = own(f, base, 'scrubThought', { thoughtId: thought, also: [{ kind: 'node_title', id: f.items.plumber }] });
    expect(scrub).toMatchObject({ outcome: 'applied', result: { keptCurrent: [{ kind: 'node_title', id: f.items.plumber }] } });
    expect(selectRow(f.db, `SELECT title FROM nodes WHERE id = :id`, { id: f.items.plumber })).toEqual({ title: 'Book the plumber, again' });
    expect(holding(f, SECRET)).toEqual([]);
    expect(listInbox(f.db).map((row) => [row.text, row.privacy])).toEqual([[KEPT_NOTICE.text, 'none']]);
  });

  test('with the thought and the place both emptied, the device\'s own edit of the place, kept in the Inbox, is erased', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: SECRET }).thought.id;
    resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'An item' } });
    const base = latestEventSeq(f.db);
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    emptyTrash(f.db, f.ctx);
    // Someone else's text about the same item, which is not the device's to erase.
    applyForSync(f.db, { actor: 'user', opId: ulid() }, 'addStep', { itemId: f.items.plumber, title: 'typed on the other device' });
    expect(own(f, base, 'renameNode', { nodeId: f.items.plumber, title: `${SECRET}, retyped` }).outcome).toBe('redirected');

    expect(own(f, base, 'scrubThought', { thoughtId: thought, also: [{ kind: 'node_title', id: f.items.plumber }] }).outcome).toBe('applied');
    expect(holding(f, SECRET)).toEqual([]);
    expect(listInbox(f.db).map((row) => row.text).sort()).toEqual([SCRUBBED_MARK, 'typed on the other device']);
  });

  test('an agent can do none of it, and a thought that was never there is still not found', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: SECRET }).thought.id;
    resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'An item' } });
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: SECRET });
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.topics.boatUpkeep] });
    const also = [{ kind: 'node_title', id: f.items.plumber }];
    expect(applyForSync(f.db, from(0, { actor: 'agent:claude' }), 'scrubThought', { thoughtId: thought, also })).toMatchObject({ outcome: 'dropped', code: 'forbidden' });
    expect(applyForSync(f.db, from(0), 'scrubThought', { thoughtId: ulid(), also })).toMatchObject({ outcome: 'dropped', code: 'not_found' });
    expect(selectRow(f.db, `SELECT title FROM nodes WHERE id = :id`, { id: f.items.plumber })).toEqual({ title: SECRET });
  });
});

describe('emptying the trash by what the device had seen', () => {
  function trashedTopic(f: Fixture): { base: number; step: string } {
    const base = latestEventSeq(f.db);
    const step = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'added on another device' }).id;
    editNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, body: 'typed on another device' });
    ownTrash(f, base, f.topics.boatUpkeep);
    return { base, step };
  }

  /** The emptying device's own trashing, made on the same base. */
  function ownTrash(f: Fixture, base: number, nodeId: string): void {
    expect(own(f, base, 'trashNode', { nodeId }).outcome).toBe('applied');
  }

  test('with a base, what was typed after it goes to the Inbox and the rest is deleted', () => {
    const f = withDevice();
    const { base, step } = trashedTopic(f);
    const result = applyForSync(f.db, from(base), 'emptyTrash', { nodeIds: [f.topics.boatUpkeep] });
    expect(result).toMatchObject({ outcome: 'applied', result: { sentToInbox: 2 } });
    expect(selectRow(f.db, `SELECT id FROM nodes WHERE id = :id`, { id: f.topics.boatUpkeep })).toBeUndefined();
    expect(selectRow(f.db, `SELECT id FROM steps WHERE id = :id`, { id: step })).toBeUndefined();
    const inbox = listInbox(f.db);
    expect(inbox.map((thought) => thought.text).sort()).toEqual(['added on another device', 'typed on another device']);
    for (const thought of inbox) expect(thought.note).toContain('The trash was emptied on another device');
    // Nothing here is hidden from agents, so what was kept is open to them too.
    expect(inbox.map((thought) => thought.privacy)).toEqual([null, null]);
  });

  test('a device that had seen all of it deletes all of it', () => {
    const f = withDevice();
    trashedTopic(f);
    const result = applyForSync(f.db, from(latestEventSeq(f.db)), 'emptyTrash', { nodeIds: [f.topics.boatUpkeep] });
    expect(result).toMatchObject({ outcome: 'applied', result: { sentToInbox: 0 } });
    expect(listInbox(f.db)).toEqual([]);
    expect(selectRows(f.db, `SELECT 1 FROM events WHERE instr(coalesce(after, ''), 'typed on another device') > 0`)).toEqual([]);
  });

  test('with no base (the HTTP API, the command line) it deletes what is in the trash', () => {
    const f = withDevice();
    trashedTopic(f);
    expect(emptyTrash(f.db, f.ctx, { nodeIds: [f.topics.boatUpkeep] })).toMatchObject({ sentToInbox: 0 });
    expect(listInbox(f.db)).toEqual([]);
  });

  test('a thought filed unseen under it comes back to the Inbox with its text', () => {
    const f = withDevice();
    const base = latestEventSeq(f.db);
    const thought = captureThought(f.db, f.ctx, { text: 'filed on another device' }).thought.id;
    const made = resolveAsNew(f.db, f.ctx, { thoughtId: thought, as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'A typed title' } });
    ownTrash(f, base, f.topics.boatUpkeep);
    applyForSync(f.db, from(base), 'emptyTrash', { nodeIds: [f.topics.boatUpkeep] });
    expect(selectRow(f.db, `SELECT id FROM nodes WHERE id = :id`, { id: made.node.id })).toBeUndefined();
    expect(getThought(f.db, thought)).toMatchObject({ text: 'filed on another device', status: 'inbox', nodeId: null });
    const held = listInbox(f.db)
      .map((row) => `${row.text}\n${row.note ?? ''}`)
      .join('\n');
    expect(held).toContain('A typed title');
  });
});

describe('emptying the trash: what the device never saw there', () => {
  test('something another device trashed after the base stays in the trash, with no ids named', () => {
    const f = withDevice();
    const base = latestEventSeq(f.db);
    // The other device trashes one item; the emptying device trashes another and empties everything.
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: 'typed before it was trashed' });
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    own(f, base, 'trashNode', { nodeId: f.items.refreshVarnish });
    const result = own(f, base, 'emptyTrash', {});
    expect(result).toMatchObject({ outcome: 'applied', result: { nodes: 1, sentToInbox: 0 } });
    expect(selectRow(f.db, `SELECT id FROM nodes WHERE id = :id`, { id: f.items.refreshVarnish })).toBeUndefined();
    expect(selectRow(f.db, `SELECT title, trashed_at IS NOT NULL AS trashed FROM nodes WHERE id = :id`, { id: f.items.plumber })).toEqual({
      title: 'typed before it was trashed',
      trashed: 1,
    });
    expect(listInbox(f.db)).toEqual([]);
    // Once the device has seen it in the trash, emptying removes it.
    expect(own(f, latestEventSeq(f.db), 'emptyTrash', {})).toMatchObject({ result: { nodes: 1 } });
    expect(selectRow(f.db, `SELECT id FROM nodes WHERE id = :id`, { id: f.items.plumber })).toBeUndefined();
  });

  test('the same for ids the device names: one trashed, restored and trashed again unseen stays', () => {
    const f = withDevice();
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    const step = addStep(f.db, f.ctx, { itemId: f.items.watering, title: 'a step' }).id;
    removeStep(f.db, f.ctx, { stepId: step });
    const base = latestEventSeq(f.db);
    // The device saw both in the trash. The other device then takes them out, changes them, and puts them back.
    restoreNode(f.db, f.ctx, { nodeId: f.items.plumber });
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: 'wanted after all, then not' });
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    restoreStep(f.db, f.ctx, { stepId: step });
    removeStep(f.db, f.ctx, { stepId: step });
    const result = own(f, base, 'emptyTrash', { nodeIds: [f.items.plumber], stepIds: [step] });
    expect(result).toMatchObject({ outcome: 'applied', result: { nodes: 0, steps: 0 } });
    expect(selectRow(f.db, `SELECT title FROM nodes WHERE id = :id`, { id: f.items.plumber })).toEqual({ title: 'wanted after all, then not' });
    expect(selectRow(f.db, `SELECT title FROM steps WHERE id = :id`, { id: step })).toEqual({ title: 'a step' });
  });

  test('something trashed unseen under what the device did see trashed goes with it, and its unseen text is kept', () => {
    const f = withDevice();
    const base = latestEventSeq(f.db);
    renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'typed on another device' });
    trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    own(f, base, 'trashNode', { nodeId: f.topics.boatUpkeep });
    expect(own(f, base, 'emptyTrash', {})).toMatchObject({ result: { sentToInbox: 1 } });
    expect(selectRow(f.db, `SELECT id FROM nodes WHERE id = :id`, { id: f.items.refreshVarnish })).toBeUndefined();
    expect(listInbox(f.db).map((row) => row.text)).toEqual(['typed on another device']);
  });

  test('with no base, everything in the trash goes', () => {
    const f = withDevice();
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    expect(emptyTrash(f.db, f.ctx)).toMatchObject({ nodes: 1 });
  });

  test('a note the server wrote unseen about something emptied is kept, without the address of the place', () => {
    const f = withDevice();
    // Seen by the device: an older note about the same item.
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    applyForSync(f.db, { actor: 'user', opId: ulid() }, 'addStep', { itemId: f.items.plumber, title: 'a step the device saw kept' });
    const base = latestEventSeq(f.db);
    // Unseen: another device files a thought there as a step with a typed title. Its title is only in the note.
    const thought = captureThought(f.db, f.ctx, { text: 'a thought from the other device' }).thought.id;
    expect(
      applyForSync(f.db, { actor: 'user', opId: ulid() }, 'resolveAsPart', { thoughtId: thought, nodeId: f.items.plumber, as: 'step', title: 'TYPEDSTEP title' }),
    ).toMatchObject({ outcome: 'redirected', code: 'is_trashed' });
    expect(getThought(f.db, thought).note).toContain('Book the plumber');

    expect(own(f, base, 'emptyTrash', { nodeIds: [f.items.plumber] }).outcome).toBe('applied');
    const kept = getThought(f.db, thought);
    expect(kept.note).toContain('Typed with it: TYPEDSTEP title');
    expect(kept.note).toContain(EMPTIED_NOTE_KEPT);
    expect(kept.note).toContain('Part of something no longer there, as a step.');
    // The emptied item's title is gone from every row and from the log, the kept note included.
    expect(holding(f, 'Book the plumber')).toEqual([]);
    // The note the device had seen is erased.
    expect(listInbox(f.db).find((row) => row.text === 'a step the device saw kept')?.note).toBe(SCRUBBED_MARK);
    // And with no base nothing is kept.
    const g = withDevice();
    trashNode(g.db, g.ctx, { nodeId: g.items.plumber });
    const other = captureThought(g.db, g.ctx, { text: 'a thought' }).thought.id;
    applyForSync(g.db, { actor: 'user', opId: ulid() }, 'resolveAsPart', { thoughtId: other, nodeId: g.items.plumber, as: 'step', title: 'TYPEDSTEP title' });
    emptyTrash(g.db, g.ctx);
    expect(getThought(g.db, other).note).toBe(SCRUBBED_MARK);
  });
});

describe('emptying the trash of thoughts', () => {
  const there = (f: Fixture, id: string): boolean => selectRow(f.db, `SELECT 1 AS found FROM thoughts WHERE id = :id`, { id }) !== undefined;

  test('one the device saw in the trash goes with its text; one trashed, or trashed again, unseen stays, named or not', () => {
    const f = withDevice();
    const [seen, again, late] = ['SEENWORDS', 'AGAINWORDS', 'LATEWORDS'].map((text) => captureThought(f.db, f.ctx, { text }).thought.id) as [string, string, string];
    for (const thoughtId of [seen, again]) trashThought(f.db, f.ctx, { thoughtId });
    const base = latestEventSeq(f.db);
    returnThoughtToInbox(f.db, f.ctx, { thoughtId: again });
    trashThought(f.db, f.ctx, { thoughtId: again });
    trashThought(f.db, f.ctx, { thoughtId: late });
    expect(own(f, base, 'emptyTrash', { nodeIds: [], stepIds: [], thoughtIds: [again, late] })).toMatchObject({ result: { thoughtsDeleted: 0 } });
    expect(own(f, base, 'emptyTrash', {})).toMatchObject({ outcome: 'applied', result: { thoughtsDeleted: 1, sentToInbox: 0 } });
    expect(there(f, seen)).toBe(false);
    expect(holding(f, 'SEENWORDS')).toEqual([]);
    expect(listTrashedThoughts(f.db).map((row) => row.id).sort()).toEqual([again, late].sort());
    // Once the device has seen them there, they go.
    expect(own(f, latestEventSeq(f.db), 'emptyTrash', {})).toMatchObject({ result: { thoughtsDeleted: 2 } });
  });

  test('one another device took back to the Inbox, or placed, is not deleted', () => {
    const f = withDevice();
    const [returned, placed] = ['taken back', 'placed after all'].map((text) => captureThought(f.db, f.ctx, { text }).thought.id) as [string, string];
    for (const thoughtId of [returned, placed]) trashThought(f.db, f.ctx, { thoughtId });
    const base = latestEventSeq(f.db);
    for (const thoughtId of [returned, placed]) returnThoughtToInbox(f.db, f.ctx, { thoughtId });
    resolveAsNew(f.db, f.ctx, { thoughtId: placed, as: { kind: 'item', topicId: f.topics.boatUpkeep } });
    expect(own(f, base, 'emptyTrash', { thoughtIds: [returned, placed] })).toMatchObject({ result: { thoughtsDeleted: 0 } });
    expect(getThought(f.db, returned).status).toBe('inbox');
    expect(getThought(f.db, placed).status).toBe('resolved');
  });

  test('a wording and a note added to a trashed thought unseen go to the Inbox before it is deleted, as private as it was', () => {
    for (const privacy of [undefined, 'none'] as const) {
      const f = withDevice();
      // A thought standing in for an item whose topic was gone: what is typed for the item later joins its note.
      const standIn = ulid();
      f.db.exec(`INSERT INTO thoughts (id, text, captured_at, source, status, privacy, note) VALUES
        ('${standIn}', 'WORDS', '2024-10-01T10:00:00.000Z', 'app', 'inbox', ${privacy === undefined ? 'NULL' : `'none'`}, 'An older note the device saw.')`);
      trashThought(f.db, f.ctx, { thoughtId: standIn });
      const base = latestEventSeq(f.db);
      const later = (name: string, input: unknown): SyncResult => applyForSync(f.db, { actor: 'user', opId: ulid() }, name, input);
      expect(later('renameNode', { nodeId: standIn, title: 'TYPEDTITLE one' }).outcome).toBe('redirected');
      expect(later('editNode', { nodeId: standIn, body: 'TYPEDBODY two' }).outcome).toBe('redirected');
      expect(getThought(f.db, standIn)).toMatchObject({ status: 'trashed', note: expect.stringContaining('TYPEDBODY two') });
      editThought(f.db, f.ctx, { thoughtId: standIn, text: 'WORDING anew' });

      expect(own(f, base, 'emptyTrash', { nodeIds: [], stepIds: [], thoughtIds: [standIn] })).toMatchObject({
        result: { thoughtsDeleted: 1, sentToInbox: 2 },
      });
      expect(there(f, standIn)).toBe(false);
      const inbox = listInbox(f.db);
      expect(inbox.map((row) => row.privacy)).toEqual([privacy ?? null, privacy ?? null]);
      expect(inbox.map((row) => row.text)).toContain('WORDING anew');
      const note = inbox.find((row) => row.text !== 'WORDING anew');
      expect(note?.text).toContain('TYPEDTITLE one');
      expect(note?.text).toContain('TYPEDBODY two');
      // The thought itself was in the trash, and the notes say so.
      expect(inbox.map((row) => row.note).sort()).toEqual([`A new wording for a thought.\n${EMPTIED_THOUGHT_NOTE}`, `A note on a thought.\n${EMPTIED_THOUGHT_NOTE}`]);
      // What the device had seen is gone.
      expect(holding(f, 'An older note the device saw')).toEqual([]);
    }
  });

  test('a rescued note does not bring back the address of a place emptied with it', () => {
    const f = withDevice();
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    const thought = captureThought(f.db, f.ctx, { text: 'a loose thought' }).thought.id;
    const base = latestEventSeq(f.db);
    // Unseen: filing it under the trashed item is refused and noted. Then the emptying device's own trashing of it lands.
    applyForSync(f.db, { actor: 'user', opId: ulid() }, 'resolveAsPart', { thoughtId: thought, nodeId: f.items.plumber, as: 'step', title: 'TYPEDSTEP title' });
    expect(getThought(f.db, thought).note).toContain('Book the plumber');
    expect(own(f, base, 'trashThought', { thoughtId: thought }).outcome).toBe('applied');
    expect(own(f, base, 'emptyTrash', { nodeIds: [f.items.plumber], thoughtIds: [thought] })).toMatchObject({ result: { sentToInbox: 1 } });
    expect(listInbox(f.db).map((row) => row.text)).toEqual([expect.stringContaining('TYPEDSTEP title')]);
    expect(holding(f, 'Book the plumber')).toEqual([]);
  });
});

describe('the note on what was added to a thought that goes', () => {
  test('says the thought was under something in the trash when it was filed there', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: 'first wording' }).thought.id;
    resolveAsSame(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.plumber });
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    const base = latestEventSeq(f.db);
    editThought(f.db, f.ctx, { thoughtId: thought, text: 'WORDING anew' });
    own(f, base, 'emptyTrash', { nodeIds: [f.items.plumber] });
    expect(listInbox(f.db).map((row) => [row.text, row.note])).toEqual([['WORDING anew', `A new wording for a thought.\n${EMPTIED_NOTE}`]]);
  });
});

describe('a kept note names an emptied place by none of the titles it has had', () => {
  /** Another device's operation on something in the trash, which the policy sends to the Inbox with a note. */
  function other(f: Fixture, name: string, input: unknown): SyncResult {
    const result = applyForSync(f.db, { actor: 'user', opId: ulid() }, name, input);
    expect(result.outcome).toBe('redirected');
    return result;
  }
  const notes = (f: Fixture): string[] => listInbox(f.db).map((row) => row.note ?? '');

  test('an item renamed and moved after the note was written, its topic, and a step', () => {
    const f = withDevice();
    renameNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep, title: 'TOPICONE (old)' });
    renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'ITEMONE *' });
    const step = addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'STEPONE' }).id;
    trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    const base = latestEventSeq(f.db);
    // Unseen: a note under each title in turn, each title gone by the next.
    other(f, 'addStep', { itemId: f.items.refreshVarnish, title: 'typed one' });
    renameNode(f.db, f.ctx, { nodeId: f.topics.boatUpkeep, title: 'TOPICTWO' });
    restoreNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'ITEMONE * TWO' });
    editStep(f.db, f.ctx, { stepId: step, title: 'STEPTWO' });
    trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    other(f, 'addStep', { itemId: f.items.refreshVarnish, title: 'typed two' });
    const thought = captureThought(f.db, f.ctx, { text: 'a thought' }).thought.id;
    // What was typed with it shares words with the titles, and stays as typed.
    other(f, 'resolveAsPart', { thoughtId: thought, nodeId: f.items.refreshVarnish, as: 'step', title: 'ask about TOPICTWO, then rest' });
    restoreNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    moveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery });
    renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'ITEMTHREE' });
    trashNode(f.db, f.ctx, { nodeId: f.topics.boatChandlery });
    own(f, base, 'trashNode', { nodeId: f.areas.boat });

    expect(own(f, base, 'emptyTrash', {}).outcome).toBe('applied');
    expect(getThought(f.db, thought).note).toBe(
      `Part of something no longer there, as a step.\nTyped with it: ask about TOPICTWO, then rest\n${EMPTIED_NOTE_KEPT}`,
    );
    expect(notes(f).filter((note) => note === `A step of something no longer there.\n${EMPTIED_NOTE_KEPT}`)).toHaveLength(2);
    for (const gone of ['TOPICONE', 'ITEMONE', 'STEPONE']) expect([gone, holding(f, gone)]).toEqual([gone, []]);
    expect(notes(f).filter((note) => note.includes('is in the trash.'))).toEqual([]);
  });

  test('an area, named alone or with what was in it', () => {
    const f = withDevice();
    renameNode(f.db, f.ctx, { nodeId: f.areas.boat, title: 'AREAONE' });
    trashNode(f.db, f.ctx, { nodeId: f.areas.boat });
    const base = latestEventSeq(f.db);
    other(f, 'createTopic', { areaId: f.areas.boat, title: 'typed topic' });
    const thought = captureThought(f.db, f.ctx, { text: 'a thought' }).thought.id;
    other(f, 'resolveAsPart', { thoughtId: thought, nodeId: f.areas.boat, as: 'step', title: 'the word AREAONE typed' });
    other(f, 'createItem', { topicId: f.topics.boatUpkeep, title: 'typed item' });
    restoreNode(f.db, f.ctx, { nodeId: f.areas.boat });
    renameNode(f.db, f.ctx, { nodeId: f.areas.boat, title: 'AREATWO' });
    own(f, base, 'trashNode', { nodeId: f.areas.boat });

    expect(own(f, base, 'emptyTrash', { nodeIds: [f.areas.boat] }).outcome).toBe('applied');
    const held = notes(f);
    expect(held).toContain(`A new topic for something no longer there.\n${EMPTIED_NOTE_KEPT}`);
    expect(held).toContain(`A new item for something no longer there.\n${EMPTIED_NOTE_KEPT}`);
    expect(getThought(f.db, thought).note).toMatch(/^Part of something no longer there, as a step\.\n/);
    // Only the typed line still holds the word.
    expect(getThought(f.db, thought).note).toContain('Typed with it: the word AREAONE typed');
    expect(held.join('\n').split('AREAONE')).toHaveLength(2);
    expect(held.join('\n')).not.toContain('is in the trash.');
  });

  test('a thought with such a note, filed there unseen and sent back to the Inbox: no title in its note or in the log', () => {
    const f = withDevice();
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: 'OLDNAME' });
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    const base = latestEventSeq(f.db);
    const thought = captureThought(f.db, f.ctx, { text: 'a thought' }).thought.id;
    other(f, 'resolveAsPart', { thoughtId: thought, nodeId: f.items.plumber, as: 'step', title: 'typed title' });
    restoreNode(f.db, f.ctx, { nodeId: f.items.plumber });
    resolveAsPart(f.db, f.ctx, { thoughtId: thought, nodeId: f.items.plumber, as: 'note' });
    own(f, base, 'trashNode', { nodeId: f.items.plumber });
    expect(own(f, base, 'emptyTrash', { nodeIds: [f.items.plumber] }).outcome).toBe('applied');
    expect(getThought(f.db, thought)).toMatchObject({ status: 'inbox', nodeId: null });
    expect(getThought(f.db, thought).note).toBe(
      `Part of something no longer there, as a step.\nTyped with it: typed title\n\n${EMPTIED_FILED_NOTE}`,
    );
    expect(holding(f, 'OLDNAME')).toEqual([]);
  });

  /** Typed text that looks like the places a note names, or like the policy's own lines. */
  const LOOKALIKES = [
    'Boat',
    'drive it to Boat',
    'parts for Boat',
    'Varnish refresh',
    'Boat › Upkeep',
    'Boat › Upkeep › Varnish refresh',
    'go to Boat › boatyard',
    'see also › Varnish refresh',
    'copy of › Varnish refresh, the old one',
    'first line\n\nthen drive to Boat',
    'x.\nIt was merged into Boat › Upkeep › Varnish refresh.\nIn the topic it named: Boat › Upkeep',
    'x\n\nPart of Boat › Upkeep › Varnish refresh, as a step.\nIt is in the trash.',
  ];

  test.each(LOOKALIKES)('text typed with a thought stays as typed: %j', (typed) => {
    for (const emptied of ['item', 'area'] as const) {
      const f = withDevice();
      const id = emptied === 'item' ? f.items.refreshVarnish : f.areas.boat;
      trashNode(f.db, f.ctx, { nodeId: id });
      const base = latestEventSeq(f.db);
      const part = captureThought(f.db, f.ctx, { text: 'a thought' }).thought.id;
      const related = captureThought(f.db, f.ctx, { text: 'another' }).thought.id;
      other(f, 'resolveAsPart', { thoughtId: part, nodeId: f.items.refreshVarnish, as: 'step', title: typed });
      // A second part on the same note, so typed text sits between two parts that name the place.
      other(f, 'resolveAsPart', { thoughtId: part, nodeId: f.items.refreshVarnish, as: 'note', title: typed });
      other(f, 'resolveAsRelated', { thoughtId: related, relatedNodeId: f.items.refreshVarnish, title: typed });
      expect(own(f, base, 'emptyTrash', { nodeIds: [id] }).outcome).toBe('applied');
      expect(getThought(f.db, part).note).toBe(
        `Part of something no longer there, as a step.\nTyped with it: ${typed}\n\n` +
          `Part of something no longer there, as a note.\nTyped with it: ${typed}\n${EMPTIED_NOTE_KEPT}`,
      );
      expect(getThought(f.db, related).note).toBe(
        `A new item related to something no longer there.\nIn the same topic.\nTyped with it: ${typed}\n${EMPTIED_NOTE_KEPT}`,
      );
    }
  });

  test.each(LOOKALIKES)('text typed later for something that went to the Inbox stays as typed: %j', (typed) => {
    const f = withDevice();
    trashNode(f.db, f.ctx, { nodeId: f.areas.boat });
    const base = latestEventSeq(f.db);
    const made = (other(f, 'createItem', { topicId: f.topics.boatUpkeep, title: 'typed item' }).result as { id: string }).id;
    other(f, 'addStep', { itemId: made, title: typed });
    other(f, 'renameNode', { nodeId: made, title: typed });
    expect(own(f, base, 'emptyTrash', { nodeIds: [f.areas.boat] }).outcome).toBe('applied');
    expect(getThought(f.db, made).note).toBe(
      `A new item for something no longer there.\n\nA step of it, typed later: ${typed}\n\nA new title for it, typed later: ${typed}\n${EMPTIED_NOTE_KEPT}`,
    );
  });

  test('a place that is still there keeps its address, though it has the title of an emptied item', () => {
    const f = withDevice();
    renameNode(f.db, f.ctx, { nodeId: f.topics.houseJobs, title: 'Varnish refresh' });
    trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    const base = latestEventSeq(f.db);
    const thought = captureThought(f.db, f.ctx, { text: 'a thought' }).thought.id;
    const input = { thoughtId: thought, relatedNodeId: f.items.refreshVarnish, topicId: f.topics.houseJobs, title: 'typed' };
    other(f, 'resolveAsRelated', input);
    expect(own(f, base, 'emptyTrash', { nodeIds: [f.items.refreshVarnish] }).outcome).toBe('applied');
    expect(getThought(f.db, thought).note).toBe(
      `A new item related to something no longer there.\nIn the topic it named: House › Varnish refresh\nTyped with it: typed\n${EMPTIED_NOTE_KEPT}`,
    );
  });

  test('a note stored before the topic line came first loses the topic too, and keeps its typed text', () => {
    const f = withDevice();
    trashNode(f.db, f.ctx, { nodeId: f.areas.boat });
    const base = latestEventSeq(f.db);
    const thought = captureThought(f.db, f.ctx, { text: 'a thought' }).thought.id;
    const note = 'A new item related to Boat › Upkeep › Varnish refresh.\nIt is in the trash.\nTyped with it: drive to Boat\nIn the topic it named: Boat › Chandlery';
    for (const _ of [1, 2]) {
      mutate(f.db, { actor: 'user' }, 'thought.note', (tx) => noteThoughtIn(tx, thought, { note, privacy: null, about: f.items.refreshVarnish }));
    }
    expect(own(f, base, 'emptyTrash', { nodeIds: [f.areas.boat] }).outcome).toBe('applied');
    const now = 'A new item related to something no longer there.\nTyped with it: drive to Boat\nIn the topic it named: something no longer there';
    expect(getThought(f.db, thought).note).toBe(`${now}\n\n${now}\n${EMPTIED_NOTE_KEPT}`);
  });

  test('a note an earlier version kept whole, with its history erased, still loses a place named further down', () => {
    const f = withDevice();
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    const base = latestEventSeq(f.db);
    const thought = captureThought(f.db, f.ctx, { text: 'a thought' }).thought.id;
    const first = 'Part of something no longer there, as a step.\nTyped with it: one\n\nand to Book the plumber';
    const note = `${first}\n\nPart of House › Around the house › Book the plumber, as a step.\nIt is in the trash.\nTyped with it: two\n${EMPTIED_NOTE_KEPT}`;
    mutate(f.db, { actor: 'user' }, 'thought.note', (tx) => noteThoughtIn(tx, thought, { note, privacy: null, about: f.items.plumber }));
    own(f, base, 'emptyTrash', { nodeIds: [f.items.plumber] });
    expect(getThought(f.db, thought).note).toBe(
      `${first}\n\nPart of something no longer there, as a step.\nTyped with it: two\n${EMPTIED_NOTE_KEPT}\n${EMPTIED_NOTE_KEPT}`,
    );
  });

  test('two places a note names, emptied in turn: each leaves it, and the typed text never changes', () => {
    const f = withDevice();
    const typed = 'x\n\nPart of House › Around the house › Book the plumber, as a step.\nIt is in the trash.';
    trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    const base = latestEventSeq(f.db);
    const thought = captureThought(f.db, f.ctx, { text: 'a thought' }).thought.id;
    const part = (nodeId: string): unknown => other(f, 'resolveAsPart', { thoughtId: thought, nodeId, as: 'step', title: typed });
    part(f.items.refreshVarnish);
    part(f.items.plumber);
    own(f, base, 'emptyTrash', { nodeIds: [f.items.refreshVarnish] });
    expect(getThought(f.db, thought).note).toContain('\n\nPart of House › Around the house › Book the plumber, as a step.\nIt is in the trash.\nTyped with it: x');
    // The plumber becomes the more private of the two, so the note is about it from here on.
    restoreNode(f.db, f.ctx, { nodeId: f.items.plumber });
    editNode(f.db, f.ctx, { nodeId: f.items.plumber, privacy: 'none' });
    own(f, base, 'trashNode', { nodeId: f.items.plumber });
    part(f.items.plumber);
    expect(getThought(f.db, thought).noteAbout).toBe(f.items.plumber);
    own(f, base, 'emptyTrash', { nodeIds: [f.items.plumber] });
    const now = `Part of something no longer there, as a step.\nTyped with it: ${typed}`;
    expect(getThought(f.db, thought).note).toBe(`${now}\n\n${now}\n${EMPTIED_NOTE_KEPT}\n\n${now}\n${EMPTIED_NOTE_KEPT}`);
    // The log holds the address only where it was typed.
    for (const row of selectRows(f.db, `SELECT after FROM events WHERE entity = 'thoughts'`)) {
      expect(String(row['after']).replaceAll(JSON.stringify(typed).slice(1, -1), '')).not.toContain('Book the plumber');
    }
  });

  test('a note the device had seen is erased, though the thought was filed there unseen and came back', () => {
    const f = withDevice();
    renameNode(f.db, f.ctx, { nodeId: f.items.plumber, title: 'OLDNAME' });
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    const filed = captureThought(f.db, f.ctx, { text: 'filed later' }).thought.id;
    const left = captureThought(f.db, f.ctx, { text: 'left alone' }).thought.id;
    for (const thoughtId of [filed, left]) other(f, 'resolveAsPart', { thoughtId, nodeId: f.items.plumber, as: 'step', title: 'SEENTEXT' });
    const base = latestEventSeq(f.db);
    restoreNode(f.db, f.ctx, { nodeId: f.items.plumber });
    resolveAsPart(f.db, f.ctx, { thoughtId: filed, nodeId: f.items.plumber, as: 'note' });
    own(f, base, 'trashNode', { nodeId: f.items.plumber });
    expect(own(f, base, 'emptyTrash', { nodeIds: [f.items.plumber] }).outcome).toBe('applied');
    // Both keep `noteAbout`: a scrub made before the emptying was seen finds a copy of its text by it.
    expect(getThought(f.db, filed)).toMatchObject({ status: 'inbox', nodeId: null, note: EMPTIED_FILED_NOTE, noteAbout: f.items.plumber });
    expect(getThought(f.db, left)).toMatchObject({ note: SCRUBBED_MARK, noteAbout: f.items.plumber });
    for (const gone of ['OLDNAME', 'SEENTEXT']) expect([gone, holding(f, gone)]).toEqual([gone, []]);
  });
});

describe('the base decides nothing about what an agent may read', () => {
  test('an agent that names a private thing is answered the same with any base', () => {
    const answers = [undefined, 0, Number.MAX_SAFE_INTEGER].map((baseSeq) => {
      const f = withDevice();
      renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'HIDDENTITLE' });
      editNode(f.db, f.ctx, { nodeId: f.areas.boat, privacy: 'none' });
      const rename = applyForSync(f.db, from(baseSeq, { actor: 'agent:claude' }), 'renameNode', { nodeId: f.items.refreshVarnish, title: 'from an agent' });
      // What only the user may do stays the user's, whatever the base.
      const emptied = applyForSync(f.db, from(baseSeq, { actor: 'agent:claude' }), 'emptyTrash', {});
      const empty = [emptied.outcome, emptied.code];
      const readable = listInbox(f.db, { viewer: 'agent' }).map((thought) => [thought.text, thought.note]);
      expect(JSON.stringify(readable)).not.toContain('HIDDENTITLE');
      expect(selectRow(f.db, `SELECT title FROM nodes WHERE id = :id`, { id: f.items.refreshVarnish })).toEqual({ title: 'HIDDENTITLE' });
      return JSON.stringify([rename.outcome, rename.code, empty, readable]);
    });
    expect(answers[0]).toContain('not_found');
    expect(answers[0]).toContain('forbidden');
    expect(new Set(answers).size).toBe(1);
  });
});

describe('what the server kept of operations it could not run', () => {
  function keep(f: Fixture, input: unknown, name: string | null = 'editThought'): string {
    const opId = ulid();
    recordSyncOp(f.db, {
      opId,
      deviceId: DEVICE,
      actor: 'user',
      outcome: 'dropped',
      code: 'internal',
      at: '2024-10-01T10:00:00.000Z',
      ...(name !== null ? { name } : {}),
      input,
    });
    return opId;
  }

  test('the user reads them, with the device and the reason; an agent may not', () => {
    const f = withDevice();
    const opId = keep(f, { text: 'typed and kept' }, 'captureThought');
    recordSyncOp(f.db, { opId: ulid(), deviceId: DEVICE, actor: 'user', outcome: 'applied', code: null, at: '2024-10-01T10:00:01.000Z' });
    expect(listKeptOperations(f.db)).toEqual([
      {
        opId,
        code: 'internal',
        name: 'captureThought',
        input: { text: 'typed and kept' },
        device: { id: DEVICE, name: 'pocket' },
        actor: 'user',
        at: '2024-10-01T10:00:00.000Z',
      },
    ]);
    expect(ruleCode(() => listKeptOperations(f.db, { viewer: 'agent' }))).toBe('forbidden');
  });

  test('the user deletes one; the record of its id stays', () => {
    const f = withDevice();
    const opId = keep(f, { text: 'typed and kept' }, 'captureThought');
    expect(ruleCode(() => forgetKeptOperation(f.db, { actor: 'agent:claude' }, { opId }))).toBe('forbidden');
    expect(ruleCode(() => forgetKeptOperation(f.db, { actor: 'user', viewer: 'agent' }, { opId }))).toBe('forbidden');
    const events = latestEventSeq(f.db);
    expect(forgetKeptOperation(f.db, { actor: 'user' }, { opId })).toEqual({ opId });
    expect(listKeptOperations(f.db)).toEqual([]);
    expect(selectRow(f.db, `SELECT outcome, name, input FROM sync_ops WHERE op_id = :id`, { id: opId })).toEqual({ outcome: 'dropped', name: null, input: null });
    expect(latestEventSeq(f.db)).toBe(events);
    expect(ruleCode(() => forgetKeptOperation(f.db, { actor: 'user' }, { opId }))).toBe('not_found');
    expect(ruleCode(() => forgetKeptOperation(f.db, { actor: 'user' }, { opId: ulid() }))).toBe('not_found');
  });

  test('a scrub removes every kept input that names the thought or holds its text, in any letter case', () => {
    const f = withDevice();
    const thought = captureThought(f.db, f.ctx, { text: 'Made-up Secret words' }).thought.id;
    const names = keep(f, { thoughtId: thought, text: 'a rewording' });
    const holds = keep(f, { text: 'again: MADE-UP SECRET WORDS' }, 'captureThought');
    const other = keep(f, { text: 'nothing to do with it' }, 'captureThought');
    scrubThought(f.db, f.ctx, { thoughtId: thought });
    const kept = new Map(listKeptOperations(f.db).map((row) => [row.opId, row.input]));
    expect(kept.get(names)).toBeNull();
    expect(kept.get(holds)).toBeNull();
    expect(kept.get(other)).toEqual({ text: 'nothing to do with it' });
    expect(selectRows(f.db, `SELECT 1 FROM sync_ops WHERE instr(lower(coalesce(input, '')), 'secret words') > 0`)).toEqual([]);
  });

  test('emptying the trash removes every kept input that names what it deleted', () => {
    const f = withDevice();
    const names = keep(f, { nodeId: f.items.refreshVarnish, title: 'a title typed for it' }, 'renameNode');
    const other = keep(f, { nodeId: f.items.plumber, title: 'for something else' }, 'renameNode');
    trashNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.items.refreshVarnish] });
    const kept = new Map(listKeptOperations(f.db).map((row) => [row.opId, row.input]));
    expect(kept.get(names)).toBeNull();
    expect(kept.get(other)).toEqual({ nodeId: f.items.plumber, title: 'for something else' });
  });
});

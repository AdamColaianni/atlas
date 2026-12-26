import { describe, expect, test } from 'vitest';
import { captureThought, resolveAsNew, resolveAsSame } from './capture.js';
import { markDone } from './doing.js';
import { getBatch, listEvents, listEventsForNode, selectRow, startBatch } from './events.js';
import { addStep } from './made-before.js';
import { undoBatch, undoOperation } from './undo.js';
import { createDevice, revokeDevice } from './devices.js';
import { buildFixture, FIXTURE_NOW, ruleCode, UNKNOWN_ID } from './fixtures.js';
import { ulid } from './ids.js';
import { addToDoNext } from './lists.js';
import { getNode, getThought, listTrashedThoughts, search } from './queries.js';
import { setWindow } from './time.js';
import { createItem, moveNode, renameNode } from './tree.js';

describe('the event log', () => {
  test('a change writes one event with the row before and after, the actor, and the time', () => {
    const f = buildFixture();
    const seqBefore = listEvents(f.db, { limit: 5000 }).at(-1)?.seq ?? 0;
    renameNode(f.db, { actor: 'agent:claude', now: new Date('2025-07-20T08:00:00Z') }, {
      nodeId: f.items.refreshVarnish,
      title: 'Varnish refresh and oarlock check',
    });
    const events = listEvents(f.db, { afterSeq: seqBefore });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor: 'agent:claude',
      at: '2025-07-20T08:00:00.000Z',
      op: 'node.rename',
      entity: 'nodes',
      entityId: f.items.refreshVarnish,
      batchId: null,
    });
    expect(events[0]?.before?.['title']).toBe('Varnish refresh');
    expect(events[0]?.after?.['title']).toBe('Varnish refresh and oarlock check');
  });

  test('an operation that touches several rows writes one event per row under one op id', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'varnish refresh' });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.refreshVarnish });
    const events = listEvents(f.db, { limit: 5000 }).filter((event) => event.op === 'thought.resolve.same');
    expect(events.map((event) => event.entity).sort()).toEqual(['nodes', 'thoughts']);
    expect(new Set(events.map((event) => event.opId)).size).toBe(1);
  });

  test('a change that changes nothing writes nothing', () => {
    const f = buildFixture();
    const count = listEvents(f.db, { limit: 5000 }).length;
    renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'Varnish refresh' });
    expect(listEvents(f.db, { limit: 5000 })).toHaveLength(count);
  });

  test('a refused operation leaves no rows and no events', () => {
    const f = buildFixture();
    const count = listEvents(f.db, { limit: 5000 }).length;
    expect(ruleCode(() => moveNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, parentId: f.areas.boat }))).toBe('bad_parent');
    expect(listEvents(f.db, { limit: 5000 })).toHaveLength(count);
    expect(f.db.isTransaction).toBe(false);
  });

  test('rejects an actor that is not a known form', () => {
    const f = buildFixture();
    expect(ruleCode(() => renameNode(f.db, { actor: 'somebody' }, { nodeId: f.items.refreshVarnish, title: 'x' }))).toBe(
      'invalid_input',
    );
  });

  test('history for a node gathers its own events and those of what belongs to it', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'varnish refresh again' });
    resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.refreshVarnish });
    addStep(f.db, f.ctx, { itemId: f.items.refreshVarnish, title: 'Buy the brush' });
    addToDoNext(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    const ops = listEventsForNode(f.db, f.items.refreshVarnish).map((event) => `${event.op}:${event.entity}`);
    expect(ops).toEqual([
      'node.create:nodes',
      'thought.resolve.same:nodes',
      'thought.resolve.same:thoughts',
      'step.add:steps',
      'do_next.add:list_entries',
    ]);
  });
});

describe('batches and undo', () => {
  test('startBatch records the batch and operations carry its id', () => {
    const f = buildFixture();
    const batch = startBatch(f.db, 'agent:claude', 'Tidy the boat area', new Date('2025-07-20T09:00:00Z'));
    expect(batch).toMatchObject({ actor: 'agent:claude', summary: 'Tidy the boat area', undoneAt: null });
    const ctx = { actor: 'agent:claude', batchId: batch.id, now: new Date('2025-07-20T09:00:01Z') };
    renameNode(f.db, ctx, { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' });
    const events = listEvents(f.db, { batchId: batch.id });
    expect(events.map((event) => event.op)).toEqual(['batch.start', 'node.rename']);
  });

  test('undoBatch reverses everything in reverse order and records the reversal', () => {
    const f = buildFixture();
    const batch = startBatch(f.db, 'agent:claude', 'Reorganize');
    const ctx = { actor: 'agent:claude', batchId: batch.id, now: new Date('2025-07-20T09:00:00Z') };
    renameNode(f.db, ctx, { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' });
    moveNode(f.db, ctx, { nodeId: f.items.refreshVarnish, parentId: f.topics.boatChandlery });
    const made = createItem(f.db, ctx, { topicId: f.topics.boatUpkeep, title: 'Check oar balance' });
    setWindow(f.db, ctx, { nodeId: made.id, window: { kind: 'day', date: '2025-07-21' } });

    const result = undoBatch(f.db, { actor: 'user', now: new Date('2025-07-20T10:00:00Z') }, batch.id);
    expect(result.reversed).toBe(4);

    const varnish = getNode(f.db, f.items.refreshVarnish).node;
    expect(varnish.title).toBe('Varnish refresh');
    expect(varnish.parentId).toBe(f.topics.boatUpkeep);
    expect(selectRow(f.db, `SELECT id FROM nodes WHERE id = :id`, { id: made.id })).toBeUndefined();
    expect(search(f.db, { query: 'oar balance' })).toHaveLength(0);
    expect(getBatch(f.db, batch.id).undoneAt).toBe('2025-07-20T10:00:00.000Z');

    const undoEvents = listEvents(f.db, { opId: result.opId });
    expect(undoEvents.every((event) => event.op === 'batch.undo' && event.actor === 'user')).toBe(true);
    // Four reversals plus the batch row itself.
    expect(undoEvents).toHaveLength(5);
    // Nothing was erased from the log: the created item is still described there.
    expect(listEvents(f.db, { entity: 'nodes', entityId: made.id }).map((event) => event.op)).toEqual([
      'node.create',
      'node.window.set',
      'batch.undo',
      'batch.undo',
    ]);
  });

  test('a batch cannot be undone twice or added to after undo', () => {
    const f = buildFixture();
    const batch = startBatch(f.db, 'agent:claude', 'One rename');
    const ctx = { actor: 'agent:claude', batchId: batch.id };
    renameNode(f.db, ctx, { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' });
    undoBatch(f.db, f.ctx, batch.id);
    expect(ruleCode(() => undoBatch(f.db, f.ctx, batch.id))).toBe('already_undone');
    expect(ruleCode(() => renameNode(f.db, ctx, { nodeId: f.items.refreshVarnish, title: 'x' }))).toBe('batch_closed');
    expect(ruleCode(() => renameNode(f.db, { actor: 'user', batchId: UNKNOWN_ID }, { nodeId: f.items.refreshVarnish, title: 'x' }))).toBe('not_found');
  });

  test('undo keeps later, unrelated edits to the same row', () => {
    const f = buildFixture();
    const batch = startBatch(f.db, 'agent:claude', 'Rename');
    renameNode(f.db, { actor: 'agent:claude', batchId: batch.id }, { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' });
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'someday' } });
    undoBatch(f.db, f.ctx, batch.id);
    const varnish = getNode(f.db, f.items.refreshVarnish).node;
    expect(varnish.title).toBe('Varnish refresh');
    expect(varnish.windowKind).toBe('someday');
  });

  test('undo is refused, whole, when a later change touched the same thing', () => {
    const f = buildFixture();
    const batch = startBatch(f.db, 'agent:claude', 'Rename two');
    const ctx = { actor: 'agent:claude', batchId: batch.id };
    renameNode(f.db, ctx, { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' });
    renameNode(f.db, ctx, { nodeId: f.items.fenderRopes, title: 'New fender ropes' });
    renameNode(f.db, f.ctx, { nodeId: f.items.refreshVarnish, title: 'Varnish refresh at the shop' });
    expect(ruleCode(() => undoBatch(f.db, f.ctx, batch.id))).toBe('undo_conflict');
    expect(getNode(f.db, f.items.fenderRopes).node.title).toBe('New fender ropes');
    expect(getBatch(f.db, batch.id).undoneAt).toBeNull();
  });

  test('undo is refused when it would remove something later work depends on', () => {
    const f = buildFixture();
    const batch = startBatch(f.db, 'agent:claude', 'Make an item');
    const made = createItem(f.db, { actor: 'agent:claude', batchId: batch.id }, { topicId: f.topics.boatUpkeep, title: 'Polish the boat' });
    addStep(f.db, f.ctx, { itemId: made.id, title: 'Vacuum' });
    expect(ruleCode(() => undoBatch(f.db, f.ctx, batch.id))).toBe('undo_conflict');
  });

  test('undoing a capture puts the thought in the trash instead of removing it', () => {
    const f = buildFixture();
    const batch = startBatch(f.db, 'agent:claude', 'Add a note');
    const ctx = { actor: 'agent:claude', batchId: batch.id };
    const { thought } = captureThought(f.db, ctx, { text: 'Sand the oars', source: 'agent' });
    const { node } = resolveAsNew(f.db, ctx, { thoughtId: thought.id, as: { kind: 'item', topicId: f.topics.boatUpkeep } });
    undoBatch(f.db, f.ctx, batch.id);
    expect(selectRow(f.db, `SELECT id FROM nodes WHERE id = :id`, { id: node.id })).toBeUndefined();
    expect(getThought(f.db, thought.id)).toMatchObject({ status: 'trashed', resolution: null, nodeId: null });
    expect(listTrashedThoughts(f.db).map((row) => row.id)).toEqual([thought.id]);
  });

  test('a private capture that is undone is private in the trash', () => {
    const f = buildFixture();
    const opId = ulid();
    captureThought(f.db, { ...f.ctx, opId }, { text: 'about the valuation', privacy: 'none' });
    undoOperation(f.db, f.ctx, opId);
    expect(listTrashedThoughts(f.db)).toMatchObject([{ text: 'about the valuation', privacy: 'none' }]);
    expect(listTrashedThoughts(f.db, { viewer: 'agent' })).toEqual([]);
  });

  test('a single operation can be undone by its op id, and the undo undone', () => {
    const f = buildFixture();
    const { node } = markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish });
    expect(node.status).toBe('done');
    const opId = listEvents(f.db, { limit: 5000 }).at(-1)?.opId ?? '';
    const undo = undoOperation(f.db, f.ctx, opId);
    expect(getNode(f.db, f.items.refreshVarnish).node).toMatchObject({ status: 'open', doneAt: null });
    expect(ruleCode(() => undoOperation(f.db, f.ctx, opId))).toBe('undo_conflict');
    undoOperation(f.db, f.ctx, undo.opId);
    expect(getNode(f.db, f.items.refreshVarnish).node.status).toBe('done');
    expect(ruleCode(() => undoOperation(f.db, f.ctx, UNKNOWN_ID))).toBe('not_found');
  });
});

describe('a batch is one writer\'s work', () => {
  test('only the writer that started a batch may add to it; only that agent or the user may undo it', () => {
    const f = buildFixture();
    const claude = startBatch(f.db, 'agent:claude', 'Tidy the boat');
    const inClaude = (actor: string) => ({ actor, batchId: claude.id, now: f.ctx.now });
    renameNode(f.db, inClaude('agent:claude'), { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' });
    for (const actor of ['agent:helper', 'user', 'system']) {
      expect([actor, ruleCode(() => renameNode(f.db, inClaude(actor), { nodeId: f.items.fenderRopes, title: 'x' }))]).toEqual([
        actor,
        'forbidden',
      ]);
    }
    expect(listEvents(f.db, { batchId: claude.id }).every((event) => event.actor === 'agent:claude')).toBe(true);
    expect(getBatch(f.db, claude.id).actor).toBe('agent:claude');

    // The user's own batch takes no agent's changes.
    const mine = startBatch(f.db, 'user', 'Mine');
    expect(ruleCode(() => renameNode(f.db, { actor: 'agent:claude', batchId: mine.id }, { nodeId: f.items.plumber, title: 'x' }))).toBe(
      'forbidden',
    );

    // Another agent may not undo it: an agent undoes only its own work. The user may.
    expect(ruleCode(() => undoBatch(f.db, { actor: 'agent:helper' }, claude.id))).toBe('forbidden');
    expect(ruleCode(() => undoBatch(f.db, { actor: 'agent:claude' }, mine.id))).toBe('forbidden');
    expect(undoBatch(f.db, { actor: 'user' }, claude.id).reversed).toBe(1);
    expect(getNode(f.db, f.items.refreshVarnish).node.title).toBe('Varnish refresh');
  });

  test('the device is part of the writer for an agent, and not for the user', () => {
    const f = buildFixture();
    const system = { actor: 'system', now: FIXTURE_NOW } as const;
    const deskA = createDevice(f.db, system, { name: 'study', kind: 'desktop' }).device.id;
    const deskB = createDevice(f.db, system, { name: 'attic', kind: 'desktop' }).device.id;
    const phone = createDevice(f.db, system, { name: 'pocket', kind: 'phone' }).device.id;

    // The same agent name on another desktop is another writer: it can neither add to the batch nor undo it.
    const batch = startBatch(f.db, { actor: 'agent:claude', deviceId: deskA, summary: 'Tidy on the study desktop' });
    expect(batch.device).toEqual({ id: deskA, name: 'study' });
    const onA = { actor: 'agent:claude', deviceId: deskA, batchId: batch.id, now: FIXTURE_NOW };
    renameNode(f.db, onA, { nodeId: f.items.refreshVarnish, title: 'Refresh the varnish' });
    const onB = { actor: 'agent:claude', deviceId: deskB, batchId: batch.id, now: FIXTURE_NOW };
    expect(ruleCode(() => renameNode(f.db, onB, { nodeId: f.items.fenderRopes, title: 'x' }))).toBe('forbidden');
    const noDevice = { actor: 'agent:claude', batchId: batch.id, now: FIXTURE_NOW };
    expect(ruleCode(() => renameNode(f.db, noDevice, { nodeId: f.items.fenderRopes, title: 'x' }))).toBe('forbidden');
    expect(ruleCode(() => undoBatch(f.db, { actor: 'agent:claude', deviceId: deskB }, batch.id))).toBe('forbidden');
    const opId = listEvents(f.db, { batchId: batch.id }).at(-1)?.opId ?? '';
    expect(ruleCode(() => undoOperation(f.db, { actor: 'agent:claude', deviceId: deskB }, opId))).toBe('forbidden');

    // Every event records the device, by id and by its name.
    const events = listEvents(f.db, { batchId: batch.id });
    expect(events.map((event) => event.device)).toEqual(events.map(() => ({ id: deskA, name: 'study' })));
    expect(listEvents(f.db, { deviceId: deskA }).map((event) => event.id)).toEqual(events.map((event) => event.id));
    expect(listEvents(f.db, { deviceId: deskB })).toEqual([]);

    // The agent on its own desktop may undo it.
    expect(undoBatch(f.db, { actor: 'agent:claude', deviceId: deskA }, batch.id).reversed).toBe(1);

    // The user is one person: a batch opened on the phone takes changes from the desktop, and either may undo it.
    const users = startBatch(f.db, { actor: 'user', deviceId: phone, summary: 'Started on the phone' });
    renameNode(f.db, { actor: 'user', deviceId: deskA, batchId: users.id }, { nodeId: f.items.plumber, title: 'Plumber, booked' });
    renameNode(f.db, { actor: 'user', batchId: users.id }, { nodeId: f.items.watering, title: 'Watering, upstairs' });
    expect(listEvents(f.db, { batchId: users.id }).map((event) => event.device?.name ?? null)).toEqual(['pocket', 'study', null]);
    expect(undoBatch(f.db, { actor: 'user', deviceId: deskB }, users.id).reversed).toBe(2);

    // A revoked device keeps its name in history.
    revokeDevice(f.db, system, { device: deskA });
    expect(listEvents(f.db, { deviceId: deskA })[0]?.device).toEqual({ id: deskA, name: 'study' });

    // The system acts from no device, and a device that does not exist is refused.
    expect(ruleCode(() => renameNode(f.db, { actor: 'system', deviceId: deskA }, { nodeId: f.items.plumber, title: 'x' }))).toBe(
      'invalid_input',
    );
    expect(ruleCode(() => renameNode(f.db, { actor: 'user', deviceId: UNKNOWN_ID }, { nodeId: f.items.plumber, title: 'x' }))).toBe(
      'constraint',
    );
  });
});

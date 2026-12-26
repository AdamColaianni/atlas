import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { closeDatabase } from './db.js';
import { listEvents, selectRow, startBatch, type AtlasDb } from './events.js';
import { ruleCode } from './fixtures.js';
import { ulid } from './ids.js';
import { runOperation } from './operations.js';
import { emptyTrash } from './tree.js';
import { undoBatch, undoOperation } from './undo.js';
import { SCRUBBED_MARK } from './scrub.js';
import { getLastSeq, listPending, recordSyncOp } from './sync/state.js';
import { createWorld, deliver, local, onServer, settle, storedLog, syncedState, tablesHolding, type SyncWorld } from './sync/testing.js';

/** Made-up words that appear nowhere else. */
const TITLE = 'Plovnikwharf';
const BODY = 'Zentrabolquin';
const STEP = 'Gruvelmistock';
const THOUGHT = 'Hapsenfloodmire';
const PART = 'Krostaveluna';
const LINK = 'Wembletrisk';
const FILE = 'Drogmavellis';
const EVERY = [TITLE, BODY, STEP, THOUGHT, PART, LINK, FILE];

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function world(path?: string): SyncWorld {
  const w = createWorld(path);
  cleanups.unshift(() => w.close());
  return w;
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-trash-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fileHolds(path: string, token: string): boolean {
  return [path, `${path}-wal`].some((file) => existsSync(file) && readFileSync(file).toString('latin1').toLowerCase().includes(token.toLowerCase()));
}

function lastId(db: AtlasDb, entity: string): string {
  return listEvents(db, { entity, limit: 5000 }).at(-1)?.entityId ?? '';
}

function exists(db: AtlasDb, table: string, id: string): boolean {
  return selectRow(db, `SELECT 1 AS found FROM ${table} WHERE id = :id`, { id }) !== undefined;
}

interface Planted {
  readonly topicId: string;
  readonly itemId: string;
  readonly otherId: string;
  readonly stepId: string;
  readonly filedId: string;
  readonly partId: string;
  readonly sameId: string;
  readonly inboxId: string;
  readonly elsewhereId: string;
  readonly attachmentId: string;
}

/**
 * An item holding every kind of text a removal must take with it: a title,
 * a body, a step, a link, a file, the thought it was made from, a repeat,
 * and a thought that became its step (with a file of its own). Plus a
 * thought in the Inbox and one filed elsewhere, which must stay.
 */
function plant(w: SyncWorld): Planted {
  onServer(w, 'createArea', { title: 'Yard', areaKind: 'area' });
  const areaId = lastId(w.server, 'nodes');
  onServer(w, 'createTopic', { areaId, title: 'Shed' });
  const topicId = lastId(w.server, 'nodes');
  onServer(w, 'createItem', { topicId, title: 'Paint the shed' });
  const otherId = lastId(w.server, 'nodes');
  onServer(w, 'captureThought', { text: `${TITLE} the shed`, matchLimit: 0 });
  const filedId = lastId(w.server, 'thoughts');
  onServer(w, 'resolveAsNew', { thoughtId: filedId, as: { kind: 'item', topicId } });
  const itemId = lastId(w.server, 'nodes');
  onServer(w, 'editNode', { nodeId: itemId, body: `${BODY} first` });
  onServer(w, 'addStep', { itemId, title: `${STEP} the boards` });
  const stepId = lastId(w.server, 'steps');
  onServer(w, 'captureThought', { text: `${PART} too`, matchLimit: 0 });
  const partId = lastId(w.server, 'thoughts');
  onServer(w, 'resolveAsPart', { thoughtId: partId, nodeId: itemId, as: 'step' });
  onServer(w, 'addAttachment', { thoughtId: partId, filename: `${FILE}.jpg`, mime: 'image/jpeg', sha256: 'a'.repeat(64), path: 'x/1.jpg' });
  const attachmentId = lastId(w.server, 'attachments');
  onServer(w, 'captureThought', { text: `${THOUGHT} again`, matchLimit: 0 });
  const sameId = lastId(w.server, 'thoughts');
  onServer(w, 'resolveAsSame', { thoughtId: sameId, nodeId: itemId });
  onServer(w, 'addLink', { fromNode: itemId, toKind: 'url', toRef: `https://example.com/${LINK}`, label: LINK });
  onServer(w, 'captureThought', { text: 'still in the inbox', matchLimit: 0 });
  const inboxId = lastId(w.server, 'thoughts');
  onServer(w, 'captureThought', { text: 'about the other item', matchLimit: 0 });
  const elsewhereId = lastId(w.server, 'thoughts');
  onServer(w, 'resolveAsSame', { thoughtId: elsewhereId, nodeId: otherId });
  return { topicId, itemId, otherId, stepId, filedId, partId, sameId, inboxId, elsewhereId, attachmentId };
}

describe('emptying the trash', () => {
  test('removes only what the device saw in its trash, with what is under and merged into it', () => {
    const w = world();
    const p = plant(w);
    onServer(w, 'createItem', { topicId: p.topicId, title: 'Old paint' });
    const mergedId = lastId(w.server, 'nodes');
    onServer(w, 'mergeNodes', { loserId: mergedId, survivorId: p.itemId });
    onServer(w, 'trashNode', { nodeId: p.itemId });
    // Trashed after the device looked: not in its list, so it stays.
    onServer(w, 'trashNode', { nodeId: p.otherId });
    // Named but restored since: not in the trash, so it stays.
    onServer(w, 'createItem', { topicId: p.topicId, title: 'Brushes' });
    const restoredId = lastId(w.server, 'nodes');
    onServer(w, 'trashNode', { nodeId: restoredId });
    onServer(w, 'restoreNode', { nodeId: restoredId });

    const result = emptyTrash(w.server, { actor: 'user' }, { nodeIds: [p.itemId, restoredId, ulid()] });
    expect(result).toEqual({ nodes: 2, steps: 2, thoughtsDeleted: 3, sentToInbox: 0 });
    expect(exists(w.server, 'nodes', p.itemId)).toBe(false);
    expect(exists(w.server, 'nodes', mergedId)).toBe(false);
    expect(exists(w.server, 'nodes', p.otherId)).toBe(true);
    expect(exists(w.server, 'nodes', restoredId)).toBe(true);
  });

  test('removes only the removed steps it names', () => {
    const w = world();
    const p = plant(w);
    onServer(w, 'addStep', { itemId: p.otherId, title: 'Sand' });
    const keepId = lastId(w.server, 'steps');
    onServer(w, 'removeStep', { stepId: p.stepId });
    onServer(w, 'removeStep', { stepId: keepId });
    expect(emptyTrash(w.server, { actor: 'user' }, { stepIds: [p.stepId] })).toEqual({ nodes: 0, steps: 1, thoughtsDeleted: 0, sentToInbox: 0 });
    expect(exists(w.server, 'steps', p.stepId)).toBe(false);
    expect(exists(w.server, 'steps', keepId)).toBe(true);
    // Without a list, everything in the trash goes.
    expect(emptyTrash(w.server, { actor: 'user' })).toEqual({ nodes: 0, steps: 1, thoughtsDeleted: 0, sentToInbox: 0 });
  });

  test('a trashed thought goes only when it is named, or when nothing is; an id that is not in the trash is passed over', () => {
    const w = world();
    const p = plant(w);
    onServer(w, 'trashThought', { thoughtId: p.inboxId });
    // A device of an earlier version names nodes and steps only: it never showed a thought.
    expect(emptyTrash(w.server, { actor: 'user' }, { nodeIds: [], stepIds: [] })).toMatchObject({ thoughtsDeleted: 0 });
    expect(emptyTrash(w.server, { actor: 'user' }, { thoughtIds: [p.elsewhereId] })).toMatchObject({ thoughtsDeleted: 0 });
    expect(exists(w.server, 'thoughts', p.inboxId)).toBe(true);
    recordSyncOp(w.server, { opId: ulid(), deviceId: ulid(), actor: 'user', outcome: 'dropped', code: 'internal', at: '2025-07-19T15:00:00.000Z', name: 'editThought', input: { thoughtId: p.inboxId, text: 'x' } });
    expect(emptyTrash(w.server, { actor: 'user' })).toMatchObject({ thoughtsDeleted: 1 });
    expect(exists(w.server, 'thoughts', p.inboxId)).toBe(false);
    expect(exists(w.server, 'thoughts', p.elsewhereId)).toBe(true);
    expect(selectRow(w.server, 'SELECT count(*) AS n FROM sync_ops WHERE input IS NOT NULL')?.['n']).toBe(0);
  });

  test('deletes the thoughts filed under what it removes, with their files, and keeps every other thought', () => {
    const w = world();
    const p = plant(w);
    onServer(w, 'trashNode', { nodeId: p.itemId });
    runOperation(w.server, { actor: 'user' }, 'emptyTrash', { nodeIds: [p.itemId] });
    for (const id of [p.filedId, p.partId, p.sameId]) expect(exists(w.server, 'thoughts', id)).toBe(false);
    expect(exists(w.server, 'attachments', p.attachmentId)).toBe(false);
    expect(exists(w.server, 'thoughts', p.inboxId)).toBe(true);
    expect(exists(w.server, 'thoughts', p.elsewhereId)).toBe(true);
    expect(selectRow(w.server, `SELECT count(*) AS n FROM search_docs WHERE ref_id IN (:a, :b, :c)`, { a: p.filedId, b: p.partId, c: p.sameId })?.['n']).toBe(0);
  });

  test('cannot be undone, alone or in a batch', () => {
    const w = world();
    const p = plant(w);
    onServer(w, 'trashNode', { nodeId: p.itemId });
    const opId = ulid();
    runOperation(w.server, { actor: 'user', opId }, 'emptyTrash', {});
    expect(ruleCode(() => undoOperation(w.server, { actor: 'user' }, opId))).toBe('undo_conflict');
    const batch = startBatch(w.server, 'user', 'Clean up');
    onServer(w, 'trashNode', { nodeId: p.otherId });
    emptyTrash(w.server, { actor: 'user', batchId: batch.id });
    expect(ruleCode(() => undoBatch(w.server, { actor: 'user' }, batch.id))).toBe('undo_conflict');
    expect(() => undoBatch(w.server, { actor: 'user' }, batch.id)).toThrow(/the rest of the batch was left as it was/);
    expect(exists(w.server, 'nodes', p.itemId)).toBe(false);
  });

  test('only the user, reading as the user, may empty the trash', () => {
    const w = world();
    const p = plant(w);
    onServer(w, 'trashNode', { nodeId: p.itemId });
    expect(ruleCode(() => emptyTrash(w.server, { actor: 'user', viewer: 'agent' }))).toBe('forbidden');
    expect(ruleCode(() => emptyTrash(w.server, { actor: 'agent:claude' }))).toBe('forbidden');
    expect(ruleCode(() => emptyTrash(w.server, { actor: 'system' }))).toBe('forbidden');
    expect(exists(w.server, 'nodes', p.itemId)).toBe(true);
  });

  test('masks the note of a kept thought about what it removes, and forgets kept inputs naming it', () => {
    const w = world();
    const p = plant(w);
    // Made-up notes, as the sync policy writes them, set directly for the test.
    const note = (id: string, about: string) =>
      w.server.prepare('UPDATE thoughts SET note = ?, note_about = ? WHERE id = ?').run(`Meant for ${TITLE}`, about, id);
    note(p.inboxId, p.itemId);
    note(p.elsewhereId, p.otherId);
    recordSyncOp(w.server, {
      opId: ulid(),
      deviceId: ulid(),
      actor: 'user',
      outcome: 'dropped',
      code: 'internal',
      at: w.tick().toISOString(),
      name: 'editNode',
      input: { nodeId: p.itemId, body: 'typed' },
    });
    onServer(w, 'trashNode', { nodeId: p.itemId });
    onServer(w, 'emptyTrash', {});
    expect(selectRow(w.server, 'SELECT note FROM thoughts WHERE id = :id', { id: p.inboxId })?.['note']).toBe(SCRUBBED_MARK);
    expect(selectRow(w.server, 'SELECT note FROM thoughts WHERE id = :id', { id: p.elsewhereId })?.['note']).toBe(`Meant for ${TITLE}`);
    expect(JSON.stringify(listEvents(w.server, { entity: 'thoughts', entityId: p.inboxId }))).not.toContain('Meant for');
    expect(selectRow(w.server, 'SELECT count(*) AS n FROM sync_ops WHERE input IS NOT NULL')?.['n']).toBe(0);
  });

  test('a device that receives the emptying one event per commit ends the same, with no trace', () => {
    const w = world();
    const phone = w.device('phone');
    const p = plant(w);
    deliver(w, phone);
    local(w, phone, 'captureThought', { text: 'queued behind it', matchLimit: 0 });
    onServer(w, 'trashNode', { nodeId: p.itemId });
    onServer(w, 'emptyTrash', {});
    deliver(w, phone, 1);
    for (const token of EVERY) expect(tablesHolding(phone.db, token)).toEqual([]);
    settle(w, phone);
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
  });

  test('removes the text from the log, keeping the events, and no event it writes holds the text', () => {
    const w = world();
    const p = plant(w);
    const eventsBefore = listEvents(w.server, { limit: 5000 }).length;
    onServer(w, 'trashNode', { nodeId: p.itemId });
    for (const token of EVERY) expect(tablesHolding(w.server, token)).toContain('events');
    onServer(w, 'emptyTrash', {});
    for (const token of EVERY) expect(tablesHolding(w.server, token)).toEqual([]);
    // History keeps every event and says what was removed and when.
    const log = listEvents(w.server, { limit: 5000 });
    expect(log.length).toBeGreaterThan(eventsBefore);
    expect(listEvents(w.server, { entity: 'nodes', entityId: p.itemId }).at(-1)).toMatchObject({ op: 'trash.empty', after: null });
    // What stays keeps its text.
    expect(tablesHolding(w.server, 'still in the inbox')).toEqual(expect.arrayContaining(['thoughts', 'events']));
  });
});

describe('emptying the trash on every copy', () => {
  test('the server file and a live device file hold no trace afterwards', () => {
    const dir = scratch();
    const serverPath = join(dir, 'server.db');
    const phonePath = join(dir, 'phone.db');
    const w = world(serverPath);
    const phone = w.device('phone', phonePath);
    const p = plant(w);
    deliver(w, phone);
    onServer(w, 'trashNode', { nodeId: p.itemId });
    w.server.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect(fileHolds(serverPath, THOUGHT)).toBe(true);
    onServer(w, 'emptyTrash', { nodeIds: [p.itemId] });
    deliver(w, phone);
    for (const token of EVERY) {
      expect(tablesHolding(w.server, token)).toEqual([]);
      expect(tablesHolding(phone.db, token)).toEqual([]);
    }
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
    w.server.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    phone.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    closeDatabase(phone.db);
    closeDatabase(w.server);
    for (const token of EVERY) {
      expect(fileHolds(serverPath, token)).toBe(false);
      expect(fileHolds(phonePath, token)).toBe(false);
    }
  });

  test('a device that empties its own trash has the text gone everywhere once the server answers', () => {
    const dir = scratch();
    const phonePath = join(dir, 'phone.db');
    const w = world();
    const phone = w.device('phone', phonePath);
    const laptop = w.device('laptop');
    const p = plant(w);
    deliver(w, phone);
    deliver(w, laptop);
    expect(local(w, phone, 'trashNode', { nodeId: p.itemId })).toBeNull();
    expect(local(w, phone, 'emptyTrash', { nodeIds: [p.itemId] })).toBeNull();
    expect(exists(phone.db, 'nodes', p.itemId)).toBe(false);
    settle(w, phone);
    deliver(w, laptop);
    for (const token of EVERY) {
      expect(tablesHolding(w.server, token)).toEqual([]);
      expect(tablesHolding(phone.db, token)).toEqual([]);
      expect(tablesHolding(laptop.db, token)).toEqual([]);
    }
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
    expect(storedLog(laptop.db)).toEqual(storedLog(w.server));
    expect(getLastSeq(phone.db)).toBe(getLastSeq(laptop.db));
    phone.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    closeDatabase(phone.db);
    for (const token of EVERY) expect(fileHolds(phonePath, token)).toBe(false);
  });

  test('a queued emptying run again on the device leaves what another device trashed unseen, before the server has answered', () => {
    const w = world();
    const phone = w.device('phone');
    const p = plant(w);
    deliver(w, phone);
    // The phone empties its whole trash offline, holding one item. Meanwhile another is trashed on the server.
    expect(local(w, phone, 'trashNode', { nodeId: p.otherId })).toBeNull();
    expect(local(w, phone, 'emptyTrash', {})).toBeNull();
    onServer(w, 'trashNode', { nodeId: p.itemId });
    deliver(w, phone);
    expect(listPending(phone.db)).toHaveLength(2);
    expect(exists(phone.db, 'nodes', p.itemId)).toBe(true);
    expect(exists(phone.db, 'nodes', p.otherId)).toBe(false);
    settle(w, phone);
    expect([exists(w.server, 'nodes', p.itemId), exists(w.server, 'nodes', p.otherId)]).toEqual([true, false]);
    expect(phone.resnapshots).toEqual([]);
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
  });

  test('a device that catches up after the trash was emptied never receives the text', () => {
    const w = world();
    const p = plant(w);
    onServer(w, 'trashNode', { nodeId: p.itemId });
    onServer(w, 'emptyTrash', {});
    const late = w.device('tablet');
    for (const token of EVERY) expect(tablesHolding(late.db, token)).toEqual([]);
    expect(storedLog(late.db)).toEqual(storedLog(w.server));
  });
});

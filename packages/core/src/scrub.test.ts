import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { closeDatabase } from './db.js';
import { listEvents, selectRow, selectRows, startBatch, type AtlasDb } from './events.js';
import { buildFixture, ruleCode } from './fixtures.js';
import { ulid } from './ids.js';
import { runOperation } from './operations.js';
import { search } from './queries.js';
import { SCRUBBED_MARK, findScrubTargets, scrubTargetRef, scrubThought, type ScrubTargetRef } from './scrub.js';
import { undoBatch, undoOperation } from './undo.js';
import { ReplicaDivergedError } from './sync/errors.js';
import { applyServerEvents, rebase, runLocalOperation } from './sync/replica.js';
import { exportSnapshot } from './sync/snapshot.js';
import { commitMessagesAfter, getLastSeq, listPending, recordSyncOp } from './sync/state.js';
import { createWorld, deliver, local, onServer, settle, storedLog, syncedState, tablesHolding, type SyncWorld } from './sync/testing.js';

/** A made-up secret: one word, so the search index holds it as one term. */
const SECRET = 'Qvxjordbuckle7731';
const TEXT = `wifi password ${SECRET}\nfor the boatyard router`;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'atlas-scrub-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function track(world: SyncWorld): SyncWorld {
  cleanups.unshift(() => world.close());
  return world;
}

/** Whether the database file or its write-ahead log holds the secret, in any case. */
function fileHolds(path: string, token: string = SECRET): boolean {
  return [path, `${path}-wal`].some((file) => {
    if (!existsSync(file)) return false;
    const bytes = readFileSync(file).toString('latin1').toLowerCase();
    return bytes.includes(token.toLowerCase()) || bytes.includes(token.slice(3).toLowerCase());
  });
}

function lastId(db: AtlasDb, entity: string): string {
  return listEvents(db, { entity, limit: 5000 }).at(-1)?.entityId ?? '';
}

/**
 * A thought holding the secret, edited once (so an earlier wording sits in
 * the log), filed as a new item (its first line becomes the title), with the
 * text also in another node's body and a step's title.
 */
function plant(world: SyncWorld): { thoughtId: string; itemId: string; noteNodeId: string; stepId: string } {
  onServer(world, 'createArea', { title: 'House', areaKind: 'area' });
  const areaId = lastId(world.server, 'nodes');
  onServer(world, 'createTopic', { areaId, title: 'Network' });
  const topicId = lastId(world.server, 'nodes');
  onServer(world, 'createItem', { topicId, title: 'Router notes' });
  const noteNodeId = lastId(world.server, 'nodes');
  onServer(world, 'captureThought', { text: `old ${SECRET}x`, matchLimit: 0 });
  const thoughtId = lastId(world.server, 'thoughts');
  onServer(world, 'editThought', { thoughtId, text: TEXT });
  onServer(world, 'resolveAsNew', { thoughtId, as: { kind: 'item', topicId } });
  const itemId = lastId(world.server, 'nodes');
  onServer(world, 'editNode', { nodeId: noteNodeId, body: `Keep this.\n\n${TEXT}\n\nAnd this.` });
  onServer(world, 'addStep', { itemId: noteNodeId, title: `wifi password ${SECRET}` });
  const stepId = lastId(world.server, 'steps');
  return { thoughtId, itemId, noteNodeId, stepId };
}

function allTargets(db: AtlasDb, thoughtId: string): ScrubTargetRef[] {
  return findScrubTargets(db, { thoughtId }).map(scrubTargetRef);
}

describe('scrubbing on the server', () => {
  test('finds where the text was copied, scrubs what is chosen, and leaves no trace in the rows, log, or index', () => {
    const w = track(createWorld());
    const { thoughtId, itemId, noteNodeId, stepId } = plant(w);
    expect(findScrubTargets(w.server, { thoughtId })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'node_title', id: itemId, match: 'exact' }),
        expect.objectContaining({ kind: 'node_body', id: noteNodeId, match: 'contains' }),
        expect.objectContaining({ kind: 'step_title', id: stepId }),
      ]),
    );
    expect(tablesHolding(w.server, SECRET).length).toBeGreaterThan(0);

    const result = scrubThought(w.server, { actor: 'user' }, { thoughtId, also: allTargets(w.server, thoughtId) });
    expect(result.scrubbed).toHaveLength(3);
    expect(selectRow(w.server, 'SELECT text FROM thoughts WHERE id = :id', { id: thoughtId })?.['text']).toBe(SCRUBBED_MARK);
    expect(selectRow(w.server, 'SELECT title FROM nodes WHERE id = :id', { id: itemId })?.['title']).toBe(SCRUBBED_MARK);
    expect(selectRow(w.server, 'SELECT body FROM nodes WHERE id = :id', { id: noteNodeId })?.['body']).toBe(
      `Keep this.\n\n${SCRUBBED_MARK}\n\nAnd this.`,
    );
    expect(selectRow(w.server, 'SELECT title FROM steps WHERE id = :id', { id: stepId })?.['title']).toBe(SCRUBBED_MARK);
    // Gone from every table: the log, the search index and its shadow tables included.
    expect(tablesHolding(w.server, SECRET)).toEqual([]);
    expect(tablesHolding(w.server, 'garage router')).toEqual([]);
    expect(search(w.server, { query: SECRET })).toEqual([]);
    expect(selectRow(w.server, `SELECT count(*) AS n FROM search_vocab WHERE term LIKE 'qvxj%'`)?.['n']).toBe(0);
    // History still says a scrub happened, and its own event holds the mark, not the text.
    const scrub = listEvents(w.server, { entity: 'thoughts', entityId: thoughtId }).at(-1);
    expect(scrub).toMatchObject({ op: 'thought.scrub', before: { text: SCRUBBED_MARK }, after: { text: SCRUBBED_MARK } });
    // The text around the scrubbed part of the body survives in the log as the row's state now.
    expect(listEvents(w.server, { entity: 'nodes', entityId: noteNodeId }).at(-1)?.after?.['body']).toContain('Keep this.');
  });

  test('a scrub of only the thought leaves the copies alone', () => {
    const w = track(createWorld());
    const { thoughtId, itemId } = plant(w);
    scrubThought(w.server, { actor: 'user' }, { thoughtId });
    expect(tablesHolding(w.server, SECRET)).toEqual(expect.arrayContaining(['nodes', 'steps', 'events']));
    expect(selectRow(w.server, 'SELECT title FROM nodes WHERE id = :id', { id: itemId })?.['title']).toContain(SECRET);
    // The thought's own history is clean.
    expect(JSON.stringify(listEvents(w.server, { entity: 'thoughts', entityId: thoughtId }))).not.toContain(SECRET);
  });

  test('only the user may scrub, or ask where the text sits', () => {
    const f = buildFixture();
    const thoughtId = runOperation(f.db, f.ctx, 'captureThought', { text: `pin ${SECRET}`, matchLimit: 0 }).thought.id;
    expect(ruleCode(() => runOperation(f.db, { ...f.ctx, actor: 'agent:claude' }, 'scrubThought', { thoughtId }))).toBe('forbidden');
    expect(ruleCode(() => scrubThought(f.db, { ...f.ctx, actor: 'agent:claude' }, { thoughtId }))).toBe('forbidden');
    expect(ruleCode(() => scrubThought(f.db, { ...f.ctx, actor: 'system' }, { thoughtId }))).toBe('forbidden');
    expect(ruleCode(() => scrubThought(f.db, { ...f.ctx, viewer: 'agent' }, { thoughtId }))).toBe('forbidden');
    expect(ruleCode(() => findScrubTargets(f.db, { thoughtId }, { viewer: 'agent' }))).toBe('forbidden');
    expect(tablesHolding(f.db, SECRET).length).toBeGreaterThan(0);
  });

  test('a scrub cannot be undone, and undoing an earlier change never brings the text back', () => {
    const f = buildFixture();
    const captured = runOperation(f.db, f.ctx, 'captureThought', { text: `first ${SECRET}`, matchLimit: 0 }).thought;
    const editOp = ulid();
    runOperation(f.db, { ...f.ctx, opId: editOp }, 'editThought', { thoughtId: captured.id, text: `second ${SECRET}` });
    const batch = startBatch(f.db, 'user', 'Tidy');
    const scrubOp = ulid();
    scrubThought(f.db, { ...f.ctx, opId: scrubOp, batchId: batch.id }, { thoughtId: captured.id });
    expect(ruleCode(() => undoOperation(f.db, f.ctx, scrubOp))).toBe('undo_conflict');
    expect(ruleCode(() => undoBatch(f.db, f.ctx, batch.id))).toBe('undo_conflict');
    try {
      undoOperation(f.db, f.ctx, editOp);
    } catch {
      // Refused or not, the text must not come back.
    }
    expect(tablesHolding(f.db, SECRET)).toEqual([]);
  });

  test('the database file and its write-ahead log hold no trace after a scrub', () => {
    const path = join(scratch(), 'server.db');
    const w = track(createWorld(path));
    const { thoughtId } = plant(w);
    // The check can see the secret: it is in the file before the scrub.
    w.server.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect(fileHolds(path)).toBe(true);
    scrubThought(w.server, { actor: 'user' }, { thoughtId, also: allTargets(w.server, thoughtId) });
    w.server.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    closeDatabase(w.server);
    expect(fileHolds(path)).toBe(false);
  });
});

describe('scrubbing reaches every copy', () => {
  test('a device that applies the events live ends with no trace, in its rows, log, index, and file', () => {
    const dir = scratch();
    const w = track(createWorld());
    const phonePath = join(dir, 'phone.db');
    const phone = w.device('phone', phonePath);
    const { thoughtId } = plant(w);
    deliver(w, phone);
    expect(tablesHolding(phone.db, SECRET).length).toBeGreaterThan(0);
    scrubThought(w.server, { actor: 'user' }, { thoughtId, also: allTargets(w.server, thoughtId) });
    deliver(w, phone);
    expect(tablesHolding(phone.db, SECRET)).toEqual([]);
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
    phone.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    closeDatabase(phone.db);
    expect(fileHolds(phonePath)).toBe(false);
  });

  test('a device that catches up later ends with no trace', () => {
    const dir = scratch();
    const w = track(createWorld());
    const laptopPath = join(dir, 'laptop.db');
    const laptop = w.device('laptop', laptopPath);
    const { thoughtId, noteNodeId } = plant(w);
    deliver(w, laptop);
    // While the laptop is away: the scrub, and more work on the same rows after it.
    scrubThought(w.server, { actor: 'user' }, { thoughtId, also: allTargets(w.server, thoughtId) });
    onServer(w, 'editNode', { nodeId: noteNodeId, body: 'Rewritten after the scrub' });
    onServer(w, 'editThought', { thoughtId, text: 'nothing secret now' });
    deliver(w, laptop, 2);
    expect(tablesHolding(laptop.db, SECRET)).toEqual([]);
    expect(storedLog(laptop.db)).toEqual(storedLog(w.server));
    expect(syncedState(laptop.db)).toEqual(syncedState(w.server));
    laptop.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    closeDatabase(laptop.db);
    expect(fileHolds(laptopPath)).toBe(false);
  });

  test('a device that was offline for the whole life of the secret never receives it', () => {
    const w = track(createWorld());
    const tablet = w.device('tablet');
    const { thoughtId } = plant(w);
    scrubThought(w.server, { actor: 'user' }, { thoughtId, also: allTargets(w.server, thoughtId) });
    deliver(w, tablet);
    expect(tablesHolding(tablet.db, SECRET)).toEqual([]);
    expect(storedLog(tablet.db)).toEqual(storedLog(w.server));
  });

  test('a scrub made on a device clears its own copy at once, keeps the text out of its queue, and reaches the server', () => {
    const w = track(createWorld());
    const phone = w.device('phone');
    expect(local(w, phone, 'captureThought', { text: `door code ${SECRET}`, matchLimit: 0 })).toBeNull();
    const thoughtId = lastId(phone.db, 'thoughts');
    expect(local(w, phone, 'editThought', { thoughtId, text: `door code ${SECRET} (new)` })).toBeNull();
    runLocalOperation(phone.db, {
      opId: ulid(),
      name: 'scrubThought',
      input: { thoughtId },
      at: w.tick(),
      actor: 'user',
      deviceId: phone.id,
    });
    // Nothing on the device holds it, the queued capture and edit included.
    expect(tablesHolding(phone.db, SECRET)).toEqual([]);
    expect(JSON.stringify(listPending(phone.db))).not.toContain(SECRET);
    settle(w, phone);
    // The text never reached the server.
    expect(tablesHolding(w.server, SECRET)).toEqual([]);
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
  });

  test('a device scrub of a thought already on the server rewrites the server log too', () => {
    const w = track(createWorld());
    const phone = w.device('phone');
    onServer(w, 'captureThought', { text: `alarm ${SECRET}`, matchLimit: 0 });
    const thoughtId = lastId(w.server, 'thoughts');
    deliver(w, phone);
    expect(local(w, phone, 'scrubThought', { thoughtId })).toBeNull();
    expect(tablesHolding(phone.db, SECRET)).toEqual([]);
    settle(w, phone);
    expect(tablesHolding(w.server, SECRET)).toEqual([]);
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
  });
});

describe('where the text sits, and what a scrub may touch', () => {
  function topicOf(db: AtlasDb, nodeId: string): string {
    return String(selectRow(db, 'SELECT parent_id FROM nodes WHERE id = :id', { id: nodeId })?.['parent_id']);
  }

  test('finds copies in history and in every kind of place, and scrubs them all away', () => {
    const w = track(createWorld());
    const { thoughtId, itemId, noteNodeId } = plant(w);
    const topicId = topicOf(w.server, itemId);
    const line = `wifi password ${SECRET}`;
    // The item made from the thought is renamed: only its history holds the text.
    onServer(w, 'renameNode', { nodeId: itemId, title: 'Router' });
    onServer(w, 'captureThought', { text: TEXT, matchLimit: 0 });
    const twinId = lastId(w.server, 'thoughts');
    onServer(w, 'addLink', { fromNode: noteNodeId, toKind: 'url', toRef: 'https://example.com/router', label: line });
    const linkId = lastId(w.server, 'links');
    onServer(w, 'createList', { title: 'Errands' });
    const listId = lastId(w.server, 'lists');
    onServer(w, 'addListEntry', { listId, nodeId: noteNodeId, note: `remember: ${line}` });
    onServer(w, 'editNode', { nodeId: noteNodeId, fields: { code: line } });
    const batch = startBatch(w.server, 'user', line);
    onServer(w, 'createItem', { topicId, title: line });
    const loserId = lastId(w.server, 'nodes');
    onServer(w, 'createItem', { topicId, title: 'Keeper' });
    onServer(w, 'mergeNodes', { loserId, survivorId: lastId(w.server, 'nodes') });
    // Too little of the text to be a copy of it: a short word, and a phrase under 60% of it.
    onServer(w, 'createItem', { topicId, title: 'wifi' });
    const shortId = lastId(w.server, 'nodes');
    onServer(w, 'createItem', { topicId, title: 'for the boatyard' });
    const phraseId = lastId(w.server, 'nodes');

    const found = findScrubTargets(w.server, { thoughtId });
    const at = (kind: string, id: string) => found.find((t) => t.kind === kind && 'id' in t && t.id === id);
    expect(at('node_title', itemId)).toMatchObject({ where: 'history', text: 'Router' });
    expect(at('thought_text', twinId)).toMatchObject({ where: 'current', match: 'exact' });
    expect(at('link_label', linkId)).toMatchObject({ where: 'current' });
    expect(at('node_fields', noteNodeId)).toMatchObject({ where: 'current' });
    expect(at('batch_summary', batch.id)).toMatchObject({ where: 'current', match: 'exact' });
    expect(at('node_title', loserId)).toMatchObject({ where: 'current', match: 'exact' });
    expect(found.find((t) => t.kind === 'list_entry_note')).toMatchObject({ listId, nodeId: noteNodeId, where: 'current' });
    expect(at('node_title', shortId)).toBeUndefined();
    expect(at('node_title', phraseId)).toBeUndefined();

    const result = scrubThought(w.server, { actor: 'user' }, { thoughtId, also: found.map(scrubTargetRef) });
    expect(result.skipped).toEqual([]);
    expect(tablesHolding(w.server, SECRET)).toEqual([]);
    // A place that no longer holds the text keeps what it holds now; only its history went.
    expect(selectRow(w.server, 'SELECT title FROM nodes WHERE id = :id', { id: itemId })?.['title']).toBe('Router');
    expect(JSON.parse(String(selectRow(w.server, 'SELECT fields FROM nodes WHERE id = :id', { id: noteNodeId })?.['fields']))).toEqual({
      code: SCRUBBED_MARK,
    });
    expect(selectRow(w.server, 'SELECT title FROM nodes WHERE id = :id', { id: shortId })?.['title']).toBe('wifi');
  });

  test('a body that no longer holds the text keeps its typed text; only its history goes', () => {
    const w = track(createWorld());
    const { thoughtId, noteNodeId } = plant(w);
    onServer(w, 'editNode', { nodeId: noteNodeId, body: 'Something else entirely, typed later.' });
    const result = scrubThought(w.server, { actor: 'user' }, { thoughtId, also: [{ kind: 'node_body', id: noteNodeId }] });
    expect(result.scrubbed).toEqual([{ kind: 'node_body', id: noteNodeId }]);
    expect(selectRow(w.server, 'SELECT body FROM nodes WHERE id = :id', { id: noteNodeId })?.['body']).toBe(
      'Something else entirely, typed later.',
    );
    expect(JSON.stringify(listEvents(w.server, { entity: 'nodes', entityId: noteNodeId }))).not.toContain(SECRET);
    // The scrub's own event holds the row as it is now on both sides.
    const own = listEvents(w.server, { entity: 'nodes', entityId: noteNodeId }).at(-1);
    expect(own?.before?.['body']).toBe(own?.after?.['body']);
  });

  test('a place that never held the text, or is gone, is skipped and reported, not scrubbed', () => {
    const w = track(createWorld());
    const { thoughtId, noteNodeId, itemId } = plant(w);
    onServer(w, 'renameNode', { nodeId: noteNodeId, title: 'Router notes, kept' });
    const result = scrubThought(w.server, { actor: 'user' }, {
      thoughtId,
      also: [
        { kind: 'node_title', id: noteNodeId },
        { kind: 'node_title', id: ulid() },
        { kind: 'node_title', id: itemId },
      ],
    });
    expect(result.skipped).toEqual([
      { kind: 'node_title', id: noteNodeId, reason: 'unverified' },
      expect.objectContaining({ kind: 'node_title', reason: 'gone' }),
    ]);
    expect(result.scrubbed).toEqual([{ kind: 'node_title', id: itemId }]);
    // The unverified title and its history are untouched.
    expect(JSON.stringify(listEvents(w.server, { entity: 'nodes', entityId: noteNodeId }))).toContain('Router notes');
  });

  test('when the thought already holds the mark, no other place is touched', () => {
    const w = track(createWorld());
    const { thoughtId, itemId } = plant(w);
    scrubThought(w.server, { actor: 'user' }, { thoughtId });
    const again = scrubThought(w.server, { actor: 'user' }, { thoughtId, also: [{ kind: 'node_title', id: itemId }] });
    expect(again.skipped).toEqual([{ kind: 'node_title', id: itemId, reason: 'text_unknown' }]);
    expect(selectRow(w.server, 'SELECT title FROM nodes WHERE id = :id', { id: itemId })?.['title']).toContain(SECRET);
  });

  test('a scrubbed title masks the notes about it and about what is under it; the server forgets kept inputs', () => {
    const w = track(createWorld());
    const { thoughtId, itemId, stepId, noteNodeId } = plant(w);
    onServer(w, 'captureThought', { text: 'about the item', matchLimit: 0 });
    const aboutItem = lastId(w.server, 'thoughts');
    onServer(w, 'captureThought', { text: 'about a step under the note node', matchLimit: 0 });
    const aboutStep = lastId(w.server, 'thoughts');
    onServer(w, 'captureThought', { text: 'about nothing scrubbed', matchLimit: 0 });
    const aboutOther = lastId(w.server, 'thoughts');
    // Made-up notes, as the sync policy writes them, set directly for the test.
    const setNote = (id: string, about: string) =>
      w.server.prepare('UPDATE thoughts SET note = ?, note_about = ? WHERE id = ?').run(`Meant for ${SECRET}`, about, id);
    setNote(aboutItem, itemId);
    setNote(aboutStep, stepId);
    setNote(aboutOther, thoughtId);
    recordSyncOp(w.server, {
      opId: ulid(),
      deviceId: ulid(),
      actor: 'user',
      outcome: 'dropped',
      code: 'internal',
      at: w.tick().toISOString(),
      name: 'renameNode',
      input: { nodeId: itemId, title: `typed ${SECRET}` },
    });
    const result = scrubThought(w.server, { actor: 'user' }, {
      thoughtId,
      also: [
        { kind: 'node_title', id: itemId },
        { kind: 'node_body', id: noteNodeId },
      ],
    });
    expect(result.notesMasked).toEqual([aboutItem]);
    expect(selectRow(w.server, 'SELECT note FROM thoughts WHERE id = :id', { id: aboutItem })?.['note']).toBe(SCRUBBED_MARK);
    expect(selectRow(w.server, 'SELECT note FROM thoughts WHERE id = :id', { id: aboutOther })?.['note']).toContain(SECRET);
    expect(selectRow(w.server, 'SELECT count(*) AS n FROM sync_ops WHERE input IS NOT NULL')?.['n']).toBe(0);
    // A step title scrubbed reaches the note about it too.
    onServer(w, 'captureThought', { text: `wifi password ${SECRET}`, matchLimit: 0 });
    const second = lastId(w.server, 'thoughts');
    expect(scrubThought(w.server, { actor: 'user' }, { thoughtId: second, also: [{ kind: 'step_title', id: stepId }] }).notesMasked).toEqual([
      aboutStep,
    ]);
  });
});

describe('scrubs queued on a device', () => {
  test('the scrubbed rows stay scrubbed through a rebase, bodies included', () => {
    const w = track(createWorld());
    const phone = w.device('phone');
    const { thoughtId, noteNodeId, itemId } = plant(w);
    deliver(w, phone);
    local(w, phone, 'scrubThought', { thoughtId, also: allTargets(phone.db, thoughtId) });
    local(w, phone, 'renameNode', { nodeId: itemId, title: 'Router, renamed after' });
    const body = selectRow(phone.db, 'SELECT body FROM nodes WHERE id = :id', { id: noteNodeId })?.['body'];
    expect(body).toBe(`Keep this.\n\n${SCRUBBED_MARK}\n\nAnd this.`);
    // Something else arrives from the server first: the queue is taken out and run again.
    onServer(w, 'captureThought', { text: 'unrelated', matchLimit: 0 });
    deliver(w, phone);
    expect(selectRow(phone.db, 'SELECT body FROM nodes WHERE id = :id', { id: noteNodeId })?.['body']).toBe(body);
    expect(tablesHolding(phone.db, SECRET)).toEqual([]);
    settle(w, phone);
    expect(phone.resnapshots).toEqual([]);
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
    expect(tablesHolding(w.server, SECRET)).toEqual([]);
  });

  test('a scrub replaces the text in the queued inputs of every operation that wrote what it scrubbed', () => {
    const w = track(createWorld());
    const phone = w.device('phone');
    const { thoughtId, noteNodeId } = plant(w);
    deliver(w, phone);
    const topicId = String(selectRow(phone.db, 'SELECT parent_id FROM nodes WHERE id = :id', { id: noteNodeId })?.['parent_id']);
    local(w, phone, 'createItem', { topicId, title: `wifi password ${SECRET}` });
    const typedId = lastId(phone.db, 'nodes');
    local(w, phone, 'addStep', { itemId: typedId, title: `check ${SECRET} later` });
    local(w, phone, 'scrubThought', { thoughtId, also: [{ kind: 'node_title', id: typedId }] });
    const queued = JSON.stringify(listPending(phone.db).map((op) => op.input));
    expect(queued).toContain(SCRUBBED_MARK);
    // The step's input names the scrubbed item but did not write its title: it is left as typed.
    expect(queued).toContain(`check ${SECRET} later`);
    settle(w, phone);
    expect(phone.resnapshots).toEqual([]);
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
  });

  test('a queued scrub the server drops is caught: the copy takes a snapshot and drops it from the queue', () => {
    const w = track(createWorld());
    const phone = w.device('phone');
    onServer(w, 'captureThought', { text: `alarm ${SECRET}`, matchLimit: 0 });
    const thoughtId = lastId(w.server, 'thoughts');
    deliver(w, phone);
    local(w, phone, 'scrubThought', { thoughtId });
    // The server does not have the thought, and not because the trash took it. No operation
    // does that (only emptying the trash deletes a thought), so the row is removed by hand.
    w.server.exec(`DELETE FROM thoughts WHERE id = '${thoughtId}'`);
    settle(w, phone);
    expect(phone.resnapshots).toEqual([expect.stringMatching(/scrub/)]);
    expect(listPending(phone.db)).toEqual([]);
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
  });

  test('a queued scrub whose thought the trash took meanwhile still erases the place chosen with it, with no snapshot', () => {
    const w = track(createWorld());
    const phone = w.device('phone');
    const { thoughtId, itemId, stepId } = plant(w);
    deliver(w, phone);
    local(w, phone, 'scrubThought', { thoughtId, also: [{ kind: 'step_title', id: stepId }] });
    // Meanwhile the thought goes on the server: its item is trashed and the trash emptied.
    onServer(w, 'trashNode', { nodeId: itemId });
    onServer(w, 'emptyTrash', {});
    expect(selectRow(w.server, 'SELECT id FROM thoughts WHERE id = :id', { id: thoughtId })).toBeUndefined();
    settle(w, phone);
    expect(phone.resnapshots).toEqual([]);
    expect(listPending(phone.db)).toEqual([]);
    expect(selectRow(w.server, 'SELECT title FROM steps WHERE id = :id', { id: stepId })).toEqual({ title: SCRUBBED_MARK });
    expect(selectRows(w.server, `SELECT seq FROM events WHERE entity = 'steps' AND instr(coalesce(before, '') || coalesce(after, ''), :secret) > 0`, { secret: SECRET })).toEqual([]);
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
  });

  test('a rebase answering a dropped scrub throws ReplicaDivergedError and changes nothing', () => {
    const w = track(createWorld());
    const phone = w.device('phone');
    onServer(w, 'captureThought', { text: `alarm ${SECRET}`, matchLimit: 0 });
    const thoughtId = lastId(w.server, 'thoughts');
    deliver(w, phone);
    local(w, phone, 'scrubThought', { thoughtId });
    const [op] = listPending(phone.db);
    const before = syncedState(phone.db);
    expect(() => rebase(phone.db, { events: [], answered: [op?.opId ?? ''] })).toThrow(ReplicaDivergedError);
    expect(syncedState(phone.db)).toEqual(before);
  });

  test("a device's own scrub leaves no trace in its file once the server has answered", () => {
    const dir = scratch();
    const w = track(createWorld());
    const path = join(dir, 'phone.db');
    const phone = w.device('phone', path);
    const { thoughtId } = plant(w);
    deliver(w, phone);
    phone.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    expect(fileHolds(path)).toBe(true);
    local(w, phone, 'scrubThought', { thoughtId, also: findScrubTargets(phone.db, { thoughtId }).map(scrubTargetRef) });
    settle(w, phone);
    expect(tablesHolding(phone.db, SECRET)).toEqual([]);
    closeDatabase(phone.db);
    expect(fileHolds(path)).toBe(false);
  });

  test('a snapshot taken after a scrub holds no trace, and a new copy made from it neither', () => {
    const w = track(createWorld());
    const { thoughtId } = plant(w);
    scrubThought(w.server, { actor: 'user' }, { thoughtId, also: allTargets(w.server, thoughtId) });
    expect(JSON.stringify(exportSnapshot(w.server))).not.toContain(SECRET.slice(3));
    const tablet = w.device('tablet');
    expect(tablesHolding(tablet.db, SECRET)).toEqual([]);
    expect(storedLog(tablet.db)).toEqual(storedLog(w.server));
  });

  test('a scrub whose events arrive split over several commits ends the same, with no trace', () => {
    const w = track(createWorld());
    const phone = w.device('phone');
    const { thoughtId } = plant(w);
    deliver(w, phone);
    local(w, phone, 'captureThought', { text: 'queued behind it', matchLimit: 0 });
    scrubThought(w.server, { actor: 'user' }, { thoughtId, also: allTargets(w.server, thoughtId) });
    deliver(w, phone, 1);
    expect(tablesHolding(phone.db, SECRET)).toEqual([]);
    settle(w, phone);
    expect(syncedState(phone.db)).toEqual(syncedState(w.server));
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));

    // The same, for a scrub queued on the device whose answer comes one event at a time.
    onServer(w, 'captureThought', { text: `gate ${SECRET}`, matchLimit: 0 });
    const second = lastId(w.server, 'thoughts');
    deliver(w, phone);
    local(w, phone, 'scrubThought', { thoughtId: second });
    const [op] = listPending(phone.db);
    if (!op) throw new Error('nothing queued');
    scrubThought(w.server, { actor: 'user', deviceId: phone.id, opId: op.opId, now: new Date(op.at) }, { thoughtId: second });
    for (const commit of commitMessagesAfter(w.server, getLastSeq(phone.db), { maxBytes: 1 })) {
      expect(commit.events).toHaveLength(1);
      applyServerEvents(phone.db, commit);
    }
    expect(listPending(phone.db)).toEqual([]);
    expect(tablesHolding(phone.db, SECRET)).toEqual([]);
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
  });
});

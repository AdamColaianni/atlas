import { describe, expect, test } from 'vitest';
import { captureThought } from '../capture.js';
import { buildFixture, type Fixture } from '../fixtures.js';
import { selectRows, type AtlasDb } from '../events.js';
import { ulid } from '../ids.js';
import { createList } from '../lists.js';
import { addListEntry } from '../made-before.js';
import { forgetDropped, scrubThought } from '../scrub.js';
import { emptyTrash, trashNode } from '../tree.js';

/**
 * Which records of dropped changes a scrub or an emptied trash takes with
 * it, and which it leaves (`forgetDropped`). A record goes when it names a
 * row that is covered, or when its title gives the scrubbed text away; a
 * title that only shares a few characters with the text stays. The records'
 * making is tested on two devices in packages/sync/src/dropped.test.ts.
 */

function record(db: AtlasDb, title: string | null, ids: readonly string[] = [], target: string | null = null): void {
  db.prepare(
    `INSERT INTO sync_dropped (op_id, name, code, at, made_at, actor, target_kind, target_id, title, refs)
     VALUES (:op_id, 'moveNode', 'not_found', :at, :at, 'user', :kind, :target, :title, :refs)`,
  ).run({
    op_id: ulid(),
    at: '2025-07-19T15:00:00.000Z',
    kind: target === null ? null : 'node',
    target,
    title,
    refs: JSON.stringify({ refs: {}, ids }),
  });
}

const titles = (db: AtlasDb): unknown[] => selectRows(db, `SELECT title FROM sync_dropped ORDER BY rowid`).map((row) => row['title']);

/** The titles left after a scrub of a thought with this text, which nothing else is filed with. */
function leftAfterScrub(text: string, kept: readonly string[]): unknown[] {
  const f = buildFixture();
  for (const title of kept) record(f.db, title);
  const { thought } = captureThought(f.db, f.ctx, { text, matchLimit: 0 });
  scrubThought(f.db, f.ctx, { thoughtId: thought.id });
  return titles(f.db);
}

describe('by title: only one that gives the text away', () => {
  const ORDINARY = ['Varnish refresh', 'Sand the oars', 'This is the fender order', 'Exchange the keys', 'Boat', 'Upkeep', '99 bottles', 'Route 9'];

  test('a scrub of a short text, or one whose middle is a common run of letters, takes no unrelated record', () => {
    for (const text of ['x1 e9', 'abcd ch 99', 'my pin is 12345', 'a', 'e', '9', 'is', 'the', 'ch', '1 2 3', 'or', '- -', '...', 'the gate code is 4411 and the alarm is 9902']) {
      expect(leftAfterScrub(text, ORDINARY), JSON.stringify(text)).toEqual(ORDINARY);
    }
  });

  test('a title that is the text, its first line, or holds the whole of it goes, in any letter case', () => {
    for (const [text, title] of [
      ['x1 e9', 'X1 E9'],
      ['x1 e9', 'Boatyard: x1 e9'],
      ['4411', 'Gate code 4411'],
      ['4411', 'gate (4411)'],
      ['99', '99'],
      ['call the boatyard about the leak', 'Call the boatyard about the leak'],
      ['call the boatyard about the leak', 'Monday: call the boatyard about the leak!'],
      ['the gate code\n4411 then the star key', 'The gate code'],
      ['the gate code\n4411 then the star key', 'Write down the gate code'],
      ['Éclair du 14', 'commander: éclair du 14'],
      ['ключ 7', 'Мой ключ 7'],
    ] as const) {
      expect(leftAfterScrub(text, [title, 'Sand the oars']), JSON.stringify([text, title])).toEqual(['Sand the oars']);
    }
  });

  test('a title that is most of the text goes, as the scrub itself counts it a copy', () => {
    expect(leftAfterScrub('the gate code is 4411', ['gate code is 4411', 'gate'])).toEqual(['gate']);
  });

  test('a short text inside a longer word or number is not held by it', () => {
    expect(leftAfterScrub('4411', ['Part 144110', 'Order x4411b'])).toEqual(['Part 144110', 'Order x4411b']);
    expect(leftAfterScrub('ring', ['Spring cleaning', 'Buy the ring binder'])).toEqual(['Spring cleaning']);
  });

  test('a text with the signs a pattern gives meaning to is read as it is written', () => {
    expect(leftAfterScrub('a.c+(9)', ['abcc9', 'Safe a.c+(9)'])).toEqual(['abcc9']);
  });
});

describe('by what it names', () => {
  const only = (f: Fixture): unknown[] => titles(f.db);

  test('a list entry is the pair of its list and its node: a record that names one of them stays', () => {
    const f = buildFixture();
    record(f.db, 'the list', ['LIST']);
    record(f.db, 'the node', ['NODE']);
    record(f.db, 'both', ['LIST', 'NODE']);
    record(f.db, 'both, one as the target', ['LIST'], 'NODE');
    record(f.db, 'neither', ['OTHER']);
    forgetDropped(f.db, ['LIST|NODE']);
    expect(only(f)).toEqual(['the list', 'the node', 'neither']);
    forgetDropped(f.db, ['NODE', 'OTHER']);
    expect(only(f)).toEqual(['the list']);
  });

  test('emptying the trash takes the records that name what went, and not every record about a list it was on', () => {
    const f = buildFixture();
    const listId = createList(f.db, f.ctx, { title: 'Errands', nodeIds: [f.items.refreshVarnish, f.items.plumber] }).id;
    addListEntry(f.db, f.ctx, { listId, nodeId: f.items.fenderRopes, note: 'the long ones' });
    record(f.db, 'Errands', [listId]);
    record(f.db, 'Book the plumber', [listId, f.items.plumber], f.items.plumber);
    record(f.db, 'Fender ropes', [listId, f.items.fenderRopes], f.items.fenderRopes);
    trashNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    emptyTrash(f.db, f.ctx, { nodeIds: [f.items.fenderRopes] });
    expect(only(f)).toEqual(['Errands', 'Book the plumber']);
  });

  test('scrubbing the note of a list entry leaves the records about the rest of the list', () => {
    const f = buildFixture();
    const { thought } = captureThought(f.db, f.ctx, { text: 'ask for the blue key', matchLimit: 0 });
    const listId = createList(f.db, f.ctx, { title: 'Errands', nodeIds: [f.items.plumber] }).id;
    addListEntry(f.db, f.ctx, { listId, nodeId: f.items.refreshVarnish, note: 'ask for the blue key' });
    record(f.db, 'Errands', [listId]);
    record(f.db, 'Book the plumber', [listId, f.items.plumber], f.items.plumber);
    record(f.db, 'Varnish refresh', [listId, f.items.refreshVarnish], f.items.refreshVarnish);
    scrubThought(f.db, f.ctx, { thoughtId: thought.id, also: [{ kind: 'list_entry_note', listId, nodeId: f.items.refreshVarnish }] });
    expect(only(f)).toEqual(['Errands', 'Book the plumber']);
  });
});

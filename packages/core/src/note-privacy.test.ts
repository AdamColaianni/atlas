import { describe, expect, test } from 'vitest';
import { editThought, resolveAsSame, returnThoughtToInbox, trashThought } from './capture.js';
import { buildFixture, type Fixture } from './fixtures.js';
import { ulid } from './ids.js';
import { listVisibleEvents, listVisibleEventsForNode } from './privacy.js';
import { getNode, getThought, listInbox, listTrashedThoughts, search } from './queries.js';
import { applyForSync } from './sync-policy.js';
import { editNode, emptyTrash, mergeNodes, restoreNode, trashNode } from './tree.js';

/**
 * The note sync writes on a thought names places by their addresses, and the
 * row keeps the id of only one of them. Any of them may be made private, or
 * go, after the note was written. So an agent is never given a note, whatever
 * it names, and the user always is.
 */

const NOW = { now: new Date('2025-07-19T15:00:00Z') };
const AGENT = { actor: 'agent:claude', now: NOW.now };
const READS_AS_AGENT = { ...NOW, viewer: 'agent' } as const;
const ADDRESS = 'House › Around the house › Book the plumber';

/** An Inbox thought with a note about the plumber, which was in the trash when it arrived and is out of it again. */
function noted(): { f: Fixture; thoughtId: string; place: string } {
  const f = buildFixture();
  const place = f.items.plumber;
  trashNode(f.db, f.ctx, { nodeId: place });
  const sent = applyForSync(f.db, { ...f.ctx, opId: ulid() }, 'addStep', { itemId: place, title: 'zebra visit' });
  expect(sent.outcome).toBe('redirected');
  const [thought] = listInbox(f.db);
  if (thought === undefined) throw new Error('Nothing came to the Inbox.');
  expect(thought).toMatchObject({ note: `A step of ${ADDRESS}.\nIt is in the trash.`, noteAbout: place });
  return { f, thoughtId: thought.id, place };
}

/** Every way an agent and the user are handed the thought, by where it is. */
function everyRead(f: Fixture, thoughtId: string, options: typeof NOW | typeof READS_AS_AGENT): Record<string, unknown> {
  const filed = f.items.fenderRopes;
  const status = getThought(f.db, thoughtId, NOW).status;
  const hit = search(f.db, { query: 'zebra', includeTrashed: true }, options).find((entry) => entry.kind === 'thought');
  return {
    getThought: getThought(f.db, thoughtId, options),
    search: hit?.kind === 'thought' ? hit.thought : null,
    ...(status === 'inbox' ? { listInbox: listInbox(f.db, options)[0] } : {}),
    ...(status === 'trashed' ? { listTrashedThoughts: listTrashedThoughts(f.db, options)[0] } : {}),
    ...(status === 'resolved' ? { getNode: getNode(f.db, filed, options).thoughts[0] } : {}),
  };
}

const CHANGES: Readonly<Record<string, (f: Fixture, place: string) => void>> = {
  'nothing was hidden': () => undefined,
  'the place was made private': (f, place) => {
    restoreNode(f.db, f.ctx, { nodeId: place });
    editNode(f.db, f.ctx, { nodeId: place, privacy: 'none' });
  },
  'its area was made private': (f) => void editNode(f.db, f.ctx, { nodeId: f.areas.house, privacy: 'none' }),
  'it was merged into something private': (f, place) => {
    restoreNode(f.db, f.ctx, { nodeId: place });
    mergeNodes(f.db, f.ctx, { loserId: place, survivorId: f.items.walnutLoaf });
    editNode(f.db, f.ctx, { nodeId: f.items.walnutLoaf, privacy: 'none' });
  },
};

describe('the note sync writes on a thought', () => {
  test.each(Object.entries(CHANGES))('is left out of every read by an agent, wherever the thought is, and of none by the user: %s', (_how, change) => {
    const { f, thoughtId, place } = noted();
    change(f, place);
    const check = (reads: number): void => {
      const agent = everyRead(f, thoughtId, READS_AS_AGENT);
      expect(Object.keys(agent)).toHaveLength(reads);
      for (const [name, read] of Object.entries(agent)) expect([name, read]).toMatchObject([name, { id: thoughtId, note: null, noteAbout: null }]);
      for (const [name, read] of Object.entries(everyRead(f, thoughtId, NOW))) {
        expect([name, read]).toMatchObject([name, { note: expect.stringContaining(ADDRESS), noteAbout: place }]);
      }
      const copies = listVisibleEvents(f.db, { entity: 'thoughts' }, READS_AS_AGENT);
      expect(copies.length).toBeGreaterThan(0);
      const history = [copies, listVisibleEventsForNode(f.db, f.items.fenderRopes, {}, READS_AS_AGENT), getNode(f.db, f.items.fenderRopes, READS_AS_AGENT).history];
      expect(JSON.stringify(history)).not.toContain('Book the plumber');
      expect(JSON.stringify(history)).not.toContain(place);
      expect(JSON.stringify(listVisibleEvents(f.db, { entity: 'thoughts' }, NOW))).toContain(ADDRESS);
    };
    check(3);
    // What an agent's own operation hands back is a read too, and none of them touches the stored note.
    const same = (thought: unknown): void => expect(thought).toMatchObject({ id: thoughtId, note: null, noteAbout: null });
    same(editThought(f.db, AGENT, { thoughtId, text: 'zebra visit, later' }));
    same(trashThought(f.db, AGENT, { thoughtId }));
    check(3);
    same(returnThoughtToInbox(f.db, AGENT, { thoughtId }));
    same(resolveAsSame(f.db, AGENT, { thoughtId, nodeId: f.items.fenderRopes }).thought);
    check(3);
  });

  test('names two places and keeps the id of one: the other can be made private and an agent still reads neither', () => {
    const { f, thoughtId } = noted();
    // As the row is when the place of `note_about` is one an agent may read, and the note's text names another too.
    f.db.prepare('UPDATE thoughts SET note = :note, note_about = :about WHERE id = :id').run({
      note: `A part of Boat › Upkeep, and of ${ADDRESS}.`,
      about: f.topics.boatUpkeep,
      id: thoughtId,
    });
    editNode(f.db, f.ctx, { nodeId: f.areas.house, privacy: 'none' });
    for (const read of Object.values(everyRead(f, thoughtId, READS_AS_AGENT))) expect(read).toMatchObject({ id: thoughtId, note: null, noteAbout: null });
    expect(getThought(f.db, thoughtId, NOW)).toMatchObject({ note: expect.stringContaining(ADDRESS), noteAbout: f.topics.boatUpkeep });
  });

  test('stays with the user, and away from agents, when what it named is gone for good', () => {
    const { f, thoughtId } = noted();
    emptyTrash(f.db, f.ctx);
    expect(getThought(f.db, thoughtId, NOW).noteAbout).not.toBeNull();
    expect(getThought(f.db, thoughtId, READS_AS_AGENT)).toMatchObject({ note: null, noteAbout: null });
  });
});

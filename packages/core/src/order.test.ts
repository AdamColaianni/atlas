import { describe, expect, test } from 'vitest';
import { captureThought, resolveAsSame } from './capture.js';
import { RuleError } from './errors.js';
import { addAttachment } from './attachments.js';
import { logRoutine } from './doing.js';
import { listBatches, selectRows, startBatch, type AtlasDb } from './events.js';
import { FIXTURE_NOW, buildFixture, ruleCode } from './fixtures.js';
import { createIdFactory, ulid } from './ids.js';
import { addLink } from './links.js';
import { getAreaTree, getNode, listInbox } from './queries.js';
import { positionFor } from './rows.js';
import { createItem, createTopic, moveNode, reorderNode } from './tree.js';
import type { OperationContext } from './types.js';
import { undoOperation } from './undo.js';

const POSITION = /^[A-Za-z][0-9A-Za-z]+$/;

/** The children of a topic as stored: (position, id), in the order every read gives them. */
function children(db: AtlasDb, topicId: string): { id: string; position: string }[] {
  return selectRows(db, `SELECT id, position FROM nodes WHERE parent_id = :id ORDER BY position, id`, { id: topicId }).map(
    (row) => ({ id: String(row['id']), position: String(row['position']) }),
  );
}

describe('placing next to siblings that share a position', () => {
  /**
   * The sequence in sync-operations.md 4.5: A, B, C at a0, a1, a2; B moves
   * away; a new item placed after A takes a1; undoing B's move puts B back
   * at a1. The topic now holds two siblings at a1.
   */
  function tiedTopic(): { db: AtlasDb; ctx: ReturnType<typeof buildFixture>['ctx']; topic: string; a: string; c: string; tied: [string, string] } {
    const f = buildFixture();
    const topic = createTopic(f.db, f.ctx, { areaId: f.areas.house, title: 'Errands' }).id;
    const [a, b, c] = ['Pick up the new keys', 'Return the library books', 'Post the parcel'].map(
      (title) => createItem(f.db, f.ctx, { topicId: topic, title }).id,
    ) as [string, string, string];
    expect(children(f.db, topic).map((child) => child.position)).toEqual(['a0', 'a1', 'a2']);
    const move = ulid();
    moveNode(f.db, { ...f.ctx, opId: move }, { nodeId: b, parentId: f.topics.houseJobs });
    const n = createItem(f.db, f.ctx, { topicId: topic, title: 'Buy stamps', place: { after: a } });
    expect(n.position).toBe('a1');
    undoOperation(f.db, f.ctx, move);
    const stored = children(f.db, topic);
    expect(stored.map((child) => child.position)).toEqual(['a0', 'a1', 'a1', 'a2']);
    const tied = [stored[1]?.id ?? '', stored[2]?.id ?? ''] as [string, string];
    expect(new Set(tied)).toEqual(new Set([b, n.id]));
    return { db: f.db, ctx: f.ctx, topic, a, c, tied };
  }

  test('a new item placed after the first of the pair goes after the whole pair', () => {
    const { db, ctx, topic, a, c, tied } = tiedTopic();
    const made = createItem(db, ctx, { topicId: topic, title: 'Water the plants', place: { after: tied[0] } });
    expect(children(db, topic).map((child) => child.id)).toEqual([a, ...tied, made.id, c]);
    expect(made.position > 'a1' && made.position < 'a2').toBe(true);
  });

  test('a new item placed before the second of the pair goes before the whole pair', () => {
    const { db, ctx, topic, a, c, tied } = tiedTopic();
    const made = createItem(db, ctx, { topicId: topic, title: 'Water the plants', place: { before: tied[1] } });
    expect(children(db, topic).map((child) => child.id)).toEqual([a, made.id, ...tied, c]);
    expect(made.position > 'a0' && made.position < 'a1').toBe(true);
  });

  test('reordering next to the pair, or one of the pair itself, keeps every position valid', () => {
    const { db, ctx, topic, a, c, tied } = tiedTopic();
    reorderNode(db, ctx, { nodeId: c, place: { after: tied[0] } });
    reorderNode(db, ctx, { nodeId: a, place: { before: tied[1] } });
    expect(children(db, topic).map((child) => child.id)).toEqual([a, ...tied, c]);
    // Moving one of the pair next to the other separates them.
    reorderNode(db, ctx, { nodeId: tied[0], place: { after: tied[1] } });
    const stored = children(db, topic);
    expect(stored.map((child) => child.id)).toEqual([a, tied[1], tied[0], c]);
    expect(stored.every((child) => POSITION.test(child.position))).toBe(true);
    expect(new Set(stored.map((child) => child.position)).size).toBe(4);
    // Every read gives the same order.
    const area = getAreaTree(db, getNode(db, topic).node.areaId);
    expect(area.topics.find((entry) => entry.topic.id === topic)?.items.map((item) => item.node.id)).toEqual(
      stored.map((child) => child.id),
    );
  });

  test('a placement with no room left is a rule error, not a crash', () => {
    const smallest = `A${'0'.repeat(26)}`;
    expect(ruleCode(() => positionFor([{ id: 'X', position: smallest }], 'start'))).toBe('constraint');
  });

  test('a corrupt stored position is thrown as it is, not dressed as a rule', () => {
    let thrown: unknown;
    try {
      positionFor([{ id: 'X', position: '#a0' }], 'end');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(RuleError);
    expect((thrown as Error).message).toMatch(/Invalid position/);
  });
});

describe('reads that do not depend on the order rows sit in one file', () => {
  /**
   * Fixed operation ids, all in one millisecond, in an order where the first
   * row each creates sorts after the next one's: ids sort opposite to the
   * order things are made in, so a read that fell back on ids would fail.
   */
  function backwardsOpIds(): () => string {
    const prefix = ulid(FIXTURE_NOW).slice(0, 10);
    const crockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    const suffix = (i: number): string =>
      Array.from(i.toString(32).padStart(16, '0'), (digit) => crockford.charAt(parseInt(digit, 32))).join('');
    const pool = Array.from({ length: 300 }, (_, i) => `${prefix}${suffix(i)}`)
      .map((opId) => ({ opId, first: createIdFactory(opId, 'rows')() }))
      .sort((a, b) => (a.first < b.first ? 1 : -1))
      .map((entry) => entry.opId);
    return () => {
      const next = pool.shift();
      if (next === undefined) throw new Error('Out of operation ids.');
      return next;
    };
  }

  /** Moves a row to the end of its table's storage, as a copy that inserted it later would hold it. Nothing in the row changes. */
  function storeLast(db: AtlasDb, table: string, id: string): void {
    db.exec(`UPDATE ${table} SET rowid = (SELECT max(rowid) + 1 FROM ${table}) WHERE id = '${id}'`);
  }

  function expectIdsBackwards(ids: readonly string[]): void {
    expect([...ids].sort()).toEqual([...ids].reverse());
  }

  test('the Inbox, a node\'s thoughts, links, attachments, and routine log', () => {
    const f = buildFixture();
    const nextOp = backwardsOpIds();
    const ctx = (): OperationContext => ({ ...f.ctx, opId: nextOp() });
    // All made in the same millisecond, so only their creation order tells them apart.
    const thoughts = ['call the boatyard', 'check the oar balance', 'ask about the warranty'].map(
      (text) => captureThought(f.db, ctx(), { text, matchLimit: 0 }).thought.id,
    );
    const filed = ['plumber at nine', 'bring the meter card'].map((text) => {
      const id = captureThought(f.db, ctx(), { text, matchLimit: 0 }).thought.id;
      resolveAsSame(f.db, ctx(), { thoughtId: id, nodeId: f.items.plumber });
      return id;
    });
    const links = ['https://example.com/a', 'https://example.com/b', 'https://example.com/c'].map(
      (toRef) => addLink(f.db, ctx(), { fromNode: f.items.plumber, toKind: 'url', toRef }).id,
    );
    const files = ['a.pdf', 'b.pdf'].map(
      (filename) =>
        addAttachment(f.db, ctx(), { nodeId: f.items.plumber, filename, mime: 'application/pdf', sha256: 'a'.repeat(64), path: filename })
          .id,
    );
    const routine = [0, 1].map(() => logRoutine(f.db, ctx(), { itemId: f.items.watering, doneAt: f.ctx.now?.toISOString() }).id);
    for (const ids of [thoughts, filed, links, files, routine]) expectIdsBackwards(ids);

    const read = (): unknown => ({
      inbox: listInbox(f.db).map((thought) => thought.id).filter((id) => thoughts.includes(id)),
      plumber: (({ thoughts: t, links: l, attachments }) => ({
        thoughts: t.map((thought) => thought.id),
        links: l.outgoing.map((entry) => entry.link.id),
        attachments: attachments.map((file) => file.id),
      }))(getNode(f.db, f.items.plumber)),
      routine: getNode(f.db, f.items.watering).routineLog.map((entry) => entry.id),
    });
    const before = read();
    expect(before).toEqual({
      inbox: thoughts,
      plumber: { thoughts: filed, links, attachments: files },
      // Newest first.
      routine: [...routine].reverse(),
    });

    storeLast(f.db, 'thoughts', thoughts[0] ?? '');
    storeLast(f.db, 'thoughts', filed[0] ?? '');
    storeLast(f.db, 'links', links[0] ?? '');
    storeLast(f.db, 'attachments', files[0] ?? '');
    storeLast(f.db, 'routine_log', routine[1] ?? '');
    expect(read()).toEqual(before);
  });

  test('a thing whose creation was undone and redone keeps its place: the earliest creation counts', () => {
    const f = buildFixture();
    const nextOp = backwardsOpIds();
    const ctx = (): OperationContext => ({ ...f.ctx, opId: nextOp() });
    const captures = [ctx(), ctx()];
    const thoughts = ['renew the passport', 'find the birth certificate'].map(
      (text, i) => captureThought(f.db, captures[i] ?? f.ctx, { text, matchLimit: 0 }).thought.id,
    );
    const adds = [ctx(), ctx()];
    const links = ['https://example.com/passport', 'https://example.com/forms'].map(
      (toRef, i) => addLink(f.db, adds[i] ?? f.ctx, { fromNode: f.items.plumber, toKind: 'url', toRef }).id,
    );
    expectIdsBackwards(thoughts);
    expectIdsBackwards(links);

    // Undo the first capture and the first link, then redo both. The link's row is removed and inserted again.
    for (const op of [captures[0]?.opId ?? '', adds[0]?.opId ?? '']) {
      const undo = undoOperation(f.db, ctx(), op);
      undoOperation(f.db, ctx(), undo.opId);
    }
    expect(listInbox(f.db).map((thought) => thought.id).filter((id) => thoughts.includes(id))).toEqual(thoughts);
    expect(getNode(f.db, f.items.plumber).links.outgoing.map((entry) => entry.link.id)).toEqual(links);
  });

  test('batches started in the same millisecond list newest first, in the order they were started', () => {
    const f = buildFixture();
    const nextOp = backwardsOpIds();
    const started = ['First', 'Second', 'Third'].map(
      (summary) => startBatch(f.db, { actor: 'user', summary, now: FIXTURE_NOW, opId: nextOp() }).id,
    );
    expectIdsBackwards(started);
    expect(listBatches(f.db).map((batch) => batch.id).filter((id) => started.includes(id))).toEqual([...started].reverse());
  });
});

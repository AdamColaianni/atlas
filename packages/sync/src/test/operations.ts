import type { AtlasDb } from '@atlas/core';

/** Random operations from the registry, for the random tests. */

function ids(db: AtlasDb, sql: string): string[] {
  return db
    .prepare(sql)
    .all()
    .map((row) => String(row['id']));
}

export interface Generated {
  readonly name: string;
  readonly input: unknown;
  /** The token in the text this operation types, if it types any. */
  readonly typed?: string;
}

/** A random operation from the registry with an input built from what `db` holds. */
export function randomOperation(db: AtlasDb, next: () => number, n: number, destructive: boolean): Generated {
  const pick = <T>(list: readonly T[]): T | undefined => list[Math.floor(next() * list.length)];
  const areas = ids(db, `SELECT id FROM nodes WHERE kind = 'area' AND merged_into IS NULL ORDER BY id`);
  const topics = ids(db, `SELECT id FROM nodes WHERE kind = 'topic' AND merged_into IS NULL ORDER BY id`);
  const items = ids(db, `SELECT id FROM nodes WHERE kind = 'item' AND merged_into IS NULL ORDER BY id`);
  const nodes = [...areas, ...topics, ...items];
  const steps = ids(db, `SELECT id FROM steps ORDER BY id`);
  const inbox = ids(db, `SELECT id FROM thoughts WHERE status = 'inbox' ORDER BY id`);
  const thoughts = ids(db, `SELECT id FROM thoughts ORDER BY id`);
  const filed = ids(db, `SELECT id FROM thoughts WHERE status <> 'inbox' ORDER BY id`);
  const trashed = ids(db, `SELECT id FROM nodes WHERE trashed_at IS NOT NULL ORDER BY id`);
  const recentOps = db
    .prepare(`SELECT DISTINCT op_id AS id FROM events WHERE actor = 'user' ORDER BY seq DESC LIMIT 20`)
    .all()
    .map((row) => String(row['id']));
  // A token no other text contains, so its presence can be checked exactly.
  const t = `zq${n}q`;
  const typed = (name: string, input: unknown): Generated => ({ name, input, typed: t });
  const plain = (name: string, input: unknown): Generated => ({ name, input });
  const choices: (() => Generated | null)[] = [
    () => typed('captureThought', { text: `thought ${t}`, matchLimit: 0 }),
    () => typed('captureThought', { text: `another ${t}`, matchLimit: 0 }),
    () => typed('createArea', { title: `Area ${t}`, areaKind: 'area' }),
    () => (areas.length ? typed('createTopic', { areaId: pick(areas), title: `Topic ${t}` }) : null),
    () => (topics.length ? typed('createItem', { topicId: pick(topics), title: `Item ${t}` }) : null),
    () => (topics.length ? typed('createItem', { topicId: pick(topics), title: `First ${t}`, place: 'start' }) : null),
    () => (nodes.length ? typed('renameNode', { nodeId: pick(nodes), title: `Renamed ${t}` }) : null),
    () => (nodes.length ? typed('editNode', { nodeId: pick(nodes), body: `Body ${t}` }) : null),
    () => (items.length && topics.length ? plain('moveNode', { nodeId: pick(items), parentId: pick(topics) }) : null),
    () => (nodes.length ? plain('reorderNode', { nodeId: pick(nodes), place: 'start' }) : null),
    () => (nodes.length ? plain('trashNode', { nodeId: pick(nodes) }) : null),
    () => (trashed.length ? plain('restoreNode', { nodeId: pick(trashed) }) : null),
    () => (nodes.length ? plain('archiveNode', { nodeId: pick(nodes) }) : null),
    () => (items.length ? typed('addStep', { itemId: pick(items), title: `Step ${t}` }) : null),
    () => (steps.length ? typed('editStep', { stepId: pick(steps), title: `Step edited ${t}` }) : null),
    () => (steps.length ? plain('tickStep', { stepId: pick(steps) }) : null),
    () => (steps.length ? plain('removeStep', { stepId: pick(steps) }) : null),
    () => (items.length ? plain('markDone', { nodeId: pick(items) }) : null),
    () => (items.length ? plain('reopen', { nodeId: pick(items) }) : null),
    () => (nodes.length ? plain('setDeadline', { nodeId: pick(nodes), deadline: next() < 0.8 ? '2026-04-10' : null }) : null),
    () => (items.length ? plain('addToDoNext', { nodeId: pick(items) }) : null),
    () => (items.length ? plain('removeFromDoNext', { nodeId: pick(items) }) : null),
    () => (inbox.length && topics.length ? plain('resolveAsNew', { thoughtId: pick(inbox), as: { kind: 'item', topicId: pick(topics) } }) : null),
    () => (inbox.length && items.length ? plain('resolveAsPart', { thoughtId: pick(inbox), nodeId: pick(items), as: 'step' }) : null),
    () => (inbox.length && items.length ? plain('resolveAsSame', { thoughtId: pick(inbox), nodeId: pick(items) }) : null),
    () => (inbox.length && nodes.length ? plain('resolveAsRelated', { thoughtId: pick(inbox), relatedNodeId: pick(nodes) }) : null),
    () => (thoughts.length ? typed('editThought', { thoughtId: pick(thoughts), text: `edited ${t}` }) : null),
    () => (inbox.length ? plain('archiveThought', { thoughtId: pick(inbox) }) : null),
    () => (filed.length ? plain('returnThoughtToInbox', { thoughtId: pick(filed) }) : null),
    () => (items.length >= 2 ? plain('mergeNodes', { loserId: pick(items), survivorId: pick(items) }) : null),
    () => (items.length ? plain('promoteItem', { itemId: pick(items) }) : null),
    () => (topics.length ? plain('promoteTopic', { topicId: pick(topics) }) : null),
    () => (topics.length >= 2 ? plain('demoteTopic', { topicId: pick(topics), intoTopicId: pick(topics) }) : null),
    () => (nodes.length >= 2 ? plain('linkRelated', { nodeId: pick(nodes), otherId: pick(nodes) }) : null),
    () => plain('setSetting', { key: 'doNextLimit', value: 3 + Math.floor(next() * 5) }),
    () => plain('addAlias', { term: `t${n % 5}`, expansion: `e${n % 3}` }),
    () => (recentOps.length ? plain('undoOperation', { opId: pick(recentOps) }) : null),
    () => (destructive ? plain('emptyTrash', next() < 0.5 ? {} : { nodeIds: trashed.slice(0, 1), stepIds: [] }) : null),
    () => (destructive && thoughts.length ? plain('scrubThought', { thoughtId: pick(thoughts) }) : null),
  ];
  for (;;) {
    const made = pick(choices)?.();
    if (made) return made;
  }
}

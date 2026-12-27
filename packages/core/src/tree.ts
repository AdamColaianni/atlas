import { z } from 'zod';
import { RuleError } from './errors.js';
import {
  deleteRow,
  getRow,
  insertRow,
  mutate,
  parseInput,
  selectRow,
  selectRows,
  updateRow,
  isDeviceCopy,
  TRASHED_THOUGHT,
  type AtlasDb,
  type Tx,
} from './events.js';
import { descendantIds, dropFromDoNext, placeholders } from './internal.js';
import { movePinnedLists } from './lists.js';
import { positionBetween, positionsAfter } from './position.js';
import { assertCanSeeContents, holdsHidden } from './privacy.js';
import { eraseForOperation, forgetKeptInputs, maskNote, purgeFreedText, thoughtsWithNotesAbout } from './scrub.js';
import { editable, replayAllows } from './sync-replay.js';
import { notesKeptUnseen, rescueUnseen, trashedUnseen, writeKeptNote } from './trash-unseen.js';
import {
  hiddenNodeTest,
  isUserActor,
  loadNode,
  followMergedAnchor,
  mergeFields,
  refuseUnsafeFieldKeys,
  nodeSiblings,
  positionFor,
  refuseReservedFields,
  requireNode,
  requireUserForPrivacy,
  resolveNodeId,
  selectNodes,
} from './rows.js';
import {
  DOABLE_ITEM_TYPES,
  areaKindSchema,
  areaStateSchema,
  idSchema,
  itemTypeSchema,
  jsonObjectSchema,
  placementSchema,
  privacySchema,
  titleSchema,
  type AreaKind,
  type ItemType,
  type NodeView,
  type OperationContext,
  type Placement,
  type Privacy,
  type Row,
} from './types.js';
import { checkDate, checkRepeats, storedDateOf } from './yearly.js';

/**
 * Tree operations: creating, renaming, editing, moving, reordering, changing
 * type, promoting, demoting, merging, archiving, restoring, and trashing.
 */

const bodySchema = z.string().max(100_000);

/** Topics a new area of each kind starts with, and their default item type. */
export const STARTER_TOPICS: Readonly<Record<AreaKind, readonly { title: string; defaultType: ItemType }[]>> = {
  role: [
    { title: 'People', defaultType: 'person' },
    { title: 'Schedule', defaultType: 'date' },
    { title: 'Admin links', defaultType: 'link' },
    { title: 'Money', defaultType: 'fact' },
    { title: 'Ideas', defaultType: 'idea' },
    { title: 'To-dos', defaultType: 'task' },
  ],
  asset: [
    { title: 'Schedule', defaultType: 'date' },
    { title: 'History', defaultType: 'fact' },
    { title: 'To buy', defaultType: 'task' },
    { title: 'To-dos', defaultType: 'task' },
  ],
  area: [
    { title: 'To schedule', defaultType: 'task' },
    { title: 'History', defaultType: 'fact' },
    { title: 'Facts', defaultType: 'fact' },
  ],
  work: [],
  reference: [],
  period: [],
};

function isDoable(itemType: ItemType): boolean {
  return DOABLE_ITEM_TYPES.includes(itemType);
}

/** The node as the actor sees it, for the result. */
function view(tx: Tx, nodeId: string): NodeView {
  return loadNode(tx.db, nodeId, tx);
}

/** Where a new node goes among its siblings. A sibling hidden from the actor cannot be named. */
function placeAmong(tx: Tx, parentId: string | null, place: Placement, movingId?: string): string {
  return positionFor(nodeSiblings(tx.db, parentId), followMergedAnchor(tx.db, place), movingId, hiddenNodeTest(tx.db, tx.viewer));
}

/**
 * A destination the core remembered in a node's reserved fields (the area a
 * topic was promoted out of, the topic an item was), when it is still usable:
 * it exists, is of the expected kind, is not in the trash, and the actor may
 * see it. Null otherwise, and the caller then asks to be told where. A
 * remembered id is never followed past what the actor may see, and never
 * named back to it.
 */
export function rememberedDestination(tx: Tx, id: string | null, kind: 'area' | 'topic'): string | null {
  if (id === null) return null;
  try {
    return requireNode(tx.db, id, tx, { kind }).id;
  } catch (error) {
    if (error instanceof RuleError) return null;
    throw error;
  }
}

/**
 * Refuses, for an agent, a change that reaches what is under a node when any
 * of it is hidden from that agent. See `assertCanSeeContents`.
 */
export function guardContents(tx: Tx, nodeId: string): void {
  assertCanSeeContents(tx.db, tx.viewer, nodeId);
}

/**
 * Replayed from a device, a new node under an archived topic or area is
 * refused with `is_archived`, so the conflict policy can send it to the Inbox
 * where the user will see it rather than into the archive (U2). A direct call
 * creates it there, hidden by the archive.
 */
function refuseArchivedParent(parent: NodeView): void {
  if (replayAllows('refuseArchivedParent') && parent.isArchived) {
    throw new RuleError('is_archived', `"${parent.title}" is archived.`, { nodeId: parent.id });
  }
}

/** A node created with an explicit privacy is a privacy edit, which only the user may make. */
function guardNewPrivacy(tx: Tx, privacy: string | undefined): void {
  if (privacy !== undefined) requireUserForPrivacy(tx.actor, 'a node');
}

// ----------------------------------------------------------------- create

export const createAreaInputSchema = z.object({
  title: titleSchema,
  areaKind: areaKindSchema,
  areaState: areaStateSchema.default('current'),
  body: bodySchema.optional(),
  privacy: privacySchema.optional(),
  /** Create the topics this kind of area starts with. */
  starterTopics: z.boolean().default(false),
  place: placementSchema.default('end'),
});
export type CreateAreaInput = z.input<typeof createAreaInputSchema>;

export function createAreaIn(tx: Tx, input: z.output<typeof createAreaInputSchema>): NodeView {
  guardNewPrivacy(tx, input.privacy);
  const id = tx.newId();
  insertRow(tx, 'nodes', {
    id,
    kind: 'area',
    parent_id: null,
    title: input.title,
    body: input.body ?? null,
    position: placeAmong(tx, null, input.place),
    area_state: input.areaState,
    area_kind: input.areaKind,
    privacy: input.privacy ?? null,
    created_at: tx.now,
    updated_at: tx.now,
  });
  if (input.starterTopics) {
    const starters = STARTER_TOPICS[input.areaKind];
    const positions = positionsAfter(null, starters.length);
    starters.forEach((starter, index) => {
      insertRow(tx, 'nodes', {
        id: tx.newId(),
        kind: 'topic',
        parent_id: id,
        title: starter.title,
        position: positions[index] ?? positionBetween(null, null),
        is_project: 0,
        default_type: starter.defaultType,
        created_at: tx.now,
        updated_at: tx.now,
      });
    });
  }
  return view(tx, id);
}

export function createArea(db: AtlasDb, ctx: OperationContext, input: CreateAreaInput): NodeView {
  const parsed = parseInput(createAreaInputSchema, input);
  return mutate(db, ctx, 'node.create', (tx) => createAreaIn(tx, parsed));
}

export const createTopicInputSchema = z.object({
  areaId: idSchema,
  title: titleSchema,
  body: bodySchema.optional(),
  isProject: z.boolean().default(false),
  defaultType: itemTypeSchema.optional(),
  privacy: privacySchema.optional(),
  place: placementSchema.default('end'),
});
export type CreateTopicInput = z.input<typeof createTopicInputSchema>;

export function createTopicIn(tx: Tx, input: z.output<typeof createTopicInputSchema>): NodeView {
  guardNewPrivacy(tx, input.privacy);
  const area = requireNode(tx.db, input.areaId, tx);
  if (area.kind !== 'area') {
    throw new RuleError('bad_parent', `A topic must sit in an area, and "${area.title}" is ${area.kind}.`, {
      parentId: area.id,
    });
  }
  refuseArchivedParent(area);
  const id = tx.newId();
  insertRow(tx, 'nodes', {
    id,
    kind: 'topic',
    parent_id: area.id,
    title: input.title,
    body: input.body ?? null,
    position: placeAmong(tx, area.id, input.place),
    is_project: input.isProject ? 1 : 0,
    default_type: input.defaultType ?? null,
    status: input.isProject ? 'open' : null,
    privacy: input.privacy ?? null,
    created_at: tx.now,
    updated_at: tx.now,
  });
  return view(tx, id);
}

export function createTopic(db: AtlasDb, ctx: OperationContext, input: CreateTopicInput): NodeView {
  const parsed = parseInput(createTopicInputSchema, input);
  return mutate(db, ctx, 'node.create', (tx) => createTopicIn(tx, parsed));
}

export const createItemInputSchema = z.object({
  topicId: idSchema,
  title: titleSchema,
  /** Defaults to the topic's default type, then to `task`. */
  itemType: itemTypeSchema.optional(),
  body: bodySchema.optional(),
  fields: jsonObjectSchema.optional(),
  privacy: privacySchema.optional(),
  place: placementSchema.default('end'),
});
export type CreateItemInput = z.input<typeof createItemInputSchema>;

/** `keptPrivacy`: what an item made from another one takes from it. It is no privacy edit, so whoever may make the item may make it so. */
export function createItemIn(tx: Tx, input: z.output<typeof createItemInputSchema>, keptPrivacy: Privacy | null = null): NodeView {
  guardNewPrivacy(tx, input.privacy);
  refuseReservedFields(input.fields);
  const topic = requireNode(tx.db, input.topicId, tx);
  if (topic.kind !== 'topic') {
    throw new RuleError('bad_parent', `An item must sit in a topic, and "${topic.title}" is ${topic.kind}.`, {
      parentId: topic.id,
    });
  }
  refuseArchivedParent(topic);
  const itemType = input.itemType ?? topic.defaultType ?? 'task';
  if (itemType === 'date') {
    checkRepeats(input.fields);
    checkDate(input.fields);
  }
  const id = tx.newId();
  insertRow(tx, 'nodes', {
    id,
    kind: 'item',
    parent_id: topic.id,
    title: input.title,
    body: input.body ?? null,
    position: placeAmong(tx, topic.id, input.place),
    item_type: itemType,
    fields: JSON.stringify(input.fields ?? {}),
    status: isDoable(itemType) ? 'open' : null,
    privacy: input.privacy ?? keptPrivacy,
    created_at: tx.now,
    updated_at: tx.now,
  });
  return view(tx, id);
}

export function createItem(db: AtlasDb, ctx: OperationContext, input: CreateItemInput): NodeView {
  // Checked on the input as sent: parsing drops a `__proto__` key without a word.
  refuseUnsafeFieldKeys((input as { fields?: unknown } | null | undefined)?.fields);
  const parsed = parseInput(createItemInputSchema, input);
  return mutate(db, ctx, 'node.create', (tx) => createItemIn(tx, parsed));
}

// ------------------------------------------------------------------- edit

export const renameNodeInputSchema = z.object({ nodeId: idSchema, title: titleSchema });
export type RenameNodeInput = z.input<typeof renameNodeInputSchema>;

export function renameNode(db: AtlasDb, ctx: OperationContext, input: RenameNodeInput): NodeView {
  const parsed = parseInput(renameNodeInputSchema, input);
  return mutate(db, ctx, 'node.rename', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    updateRow(tx, 'nodes', { id: node.id }, { title: parsed.title });
    return view(tx, node.id);
  });
}

export const editNodeInputSchema = z.object({
  nodeId: idSchema,
  /** Null clears the body. */
  body: bodySchema.nullable().optional(),
  /**
   * Changes only the keys it names: each key is its own field, so two edits
   * to two keys both stand. A key sent as null is deleted.
   */
  fields: jsonObjectSchema.optional(),
  /** Topics only. Null clears it. */
  defaultType: itemTypeSchema.nullable().optional(),
  /** Areas only. */
  areaKind: areaKindSchema.optional(),
  /** Null goes back to inheriting from the parent. */
  privacy: privacySchema.nullable().optional(),
});
export type EditNodeInput = z.input<typeof editNodeInputSchema>;

/**
 * Edits body, fields, a topic's default type, an area's kind, or privacy.
 * `fields` changes only the keys it names; a key sent as null is deleted.
 */
export function editNode(db: AtlasDb, ctx: OperationContext, input: EditNodeInput): NodeView {
  refuseUnsafeFieldKeys((input as { fields?: unknown } | null | undefined)?.fields);
  const parsed = parseInput(editNodeInputSchema, input);
  return mutate(db, ctx, 'node.edit', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    const patch: Row = {};
    checkRepeats(parsed.fields);
    // A date item that is a topic for now keeps its date. Of anything else, `date` is a field like any other.
    if (node.itemType === 'date' || node.fields['promotedFromType'] === 'date') checkDate(parsed.fields);
    if (parsed.body !== undefined) patch['body'] = parsed.body === '' ? null : parsed.body;
    if (parsed.fields !== undefined) patch['fields'] = JSON.stringify(mergeFields(node.fields, parsed.fields));
    if (parsed.privacy !== undefined) {
      requireUserForPrivacy(tx.actor, 'a node');
      patch['privacy'] = parsed.privacy;
    }
    if (parsed.defaultType !== undefined) {
      if (node.kind !== 'topic') throw new RuleError('wrong_kind', 'Only a topic has a default type.');
      patch['default_type'] = parsed.defaultType;
    }
    if (parsed.areaKind !== undefined) {
      if (node.kind !== 'area') throw new RuleError('wrong_kind', 'Only an area has an area kind.');
      patch['area_kind'] = parsed.areaKind;
    }
    updateRow(tx, 'nodes', { id: node.id }, patch);
    return view(tx, node.id);
  });
}

export const setAreaStateInputSchema = z.object({
  areaId: idSchema,
  areaState: areaStateSchema,
});
export type SetAreaStateInput = z.input<typeof setAreaStateInputSchema>;

/**
 * Moves an area between current and reference. Archiving is separate
 * (`archiveNode`, `restoreNode`) and this does not touch it: an archived
 * area stays archived, and comes back in the state set here.
 */
export function setAreaState(db: AtlasDb, ctx: OperationContext, input: SetAreaStateInput): NodeView {
  const parsed = parseInput(setAreaStateInputSchema, input);
  return mutate(db, ctx, 'area.state', (tx) => {
    const area = requireNode(tx.db, parsed.areaId, tx, { kind: 'area', ...editable() });
    // Current or reference decides whether what is inside is offered on Do next.
    guardContents(tx, area.id);
    updateRow(tx, 'nodes', { id: area.id }, { area_state: parsed.areaState });
    return view(tx, area.id);
  });
}

export const setProjectInputSchema = z.object({ topicId: idSchema, isProject: z.boolean() });
export type SetProjectInput = z.input<typeof setProjectInputSchema>;

/** Turns a topic into a project topic (which has a status) or back. */
export function setProject(db: AtlasDb, ctx: OperationContext, input: SetProjectInput): NodeView {
  const parsed = parseInput(setProjectInputSchema, input);
  return mutate(db, ctx, 'topic.project', (tx) => {
    const topic = requireNode(tx.db, parsed.topicId, tx, { kind: 'topic', ...editable() });
    if (topic.isProject === parsed.isProject) return topic;
    // A project topic's window is inherited by its items.
    guardContents(tx, topic.id);
    updateRow(
      tx,
      'nodes',
      { id: topic.id },
      parsed.isProject ? { is_project: 1, status: 'open' } : { is_project: 0, status: null, done_at: null },
    );
    return view(tx, topic.id);
  });
}

// ----------------------------------------------------------- move, reorder

export const moveNodeInputSchema = z.object({
  nodeId: idSchema,
  /** The new parent: a topic for an item, an area for a topic. */
  parentId: idSchema,
  place: placementSchema.default('end'),
});
export type MoveNodeInput = z.input<typeof moveNodeInputSchema>;

/**
 * Moves an item to another topic or a topic to another area. The node keeps
 * its id, so list entries, links, windows, and history follow it.
 */
export function moveNode(db: AtlasDb, ctx: OperationContext, input: MoveNodeInput): NodeView {
  const parsed = parseInput(moveNodeInputSchema, input);
  return mutate(db, ctx, 'node.move', (tx) => {
    // A trashed node may be moved on the sync path; a trashed parent is never a destination.
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    const parent = requireNode(tx.db, parsed.parentId, tx);
    const expected = node.kind === 'item' ? 'topic' : node.kind === 'topic' ? 'area' : null;
    if (expected === null) {
      throw new RuleError('bad_parent', 'An area has no parent and cannot be moved into anything.', { nodeId: node.id });
    }
    if (parent.kind !== expected) {
      throw new RuleError(
        'bad_parent',
        `${node.kind === 'item' ? 'An item' : 'A topic'} must sit in ${expected === 'topic' ? 'a topic' : 'an area'}, and "${parent.title}" is ${parent.kind}.`,
        { nodeId: node.id, parentId: parent.id },
      );
    }
    guardContents(tx, node.id);
    const position = placeAmong(tx, parent.id, parsed.place, node.id);
    updateRow(tx, 'nodes', { id: node.id }, { parent_id: parent.id, position });
    return view(tx, node.id);
  });
}

export const reorderNodeInputSchema = z.object({ nodeId: idSchema, place: placementSchema });
export type ReorderNodeInput = z.input<typeof reorderNodeInputSchema>;

/** Changes a node's place among its siblings. Writes one row. */
export function reorderNode(db: AtlasDb, ctx: OperationContext, input: ReorderNodeInput): NodeView {
  const parsed = parseInput(reorderNodeInputSchema, input);
  return mutate(db, ctx, 'node.reorder', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    const position = placeAmong(tx, node.parentId, parsed.place, node.id);
    updateRow(tx, 'nodes', { id: node.id }, { position });
    return view(tx, node.id);
  });
}

// ------------------------------------------------------------ change type

export const changeItemTypeInputSchema = z.object({
  itemId: idSchema,
  itemType: itemTypeSchema,
  /** Fields for the new type, set over the ones it has. A key sent as null is deleted. */
  fields: jsonObjectSchema.optional(),
});
export type ChangeItemTypeInput = z.input<typeof changeItemTypeInputSchema>;

/**
 * The first thing whose window counts back from a date item's own date, by
 * its place in the tree, or null. Its deadline, when it has one, is what
 * windows count back from instead, and it stays. What is in the trash or
 * finished has no window to lose. Those hidden from the actor are not named:
 * a change to their dates is refused by the dates rule.
 */
function countsBackFrom(tx: Tx, item: NodeView): NodeView | null {
  if (item.itemType !== 'date' || item.deadline !== null || storedDateOf(item) === null) return null;
  return selectNodes(tx.db, `v.relative_to = :id AND v.merged_into IS NULL AND v.is_trashed = 0 AND v.status IS NOT 'done'`, { id: item.id }, tx)[0] ?? null;
}

/**
 * Changes an item's type. Becoming a task or routine gives it an open
 * status; becoming something that is only kept clears the status. The fields
 * the old type had are kept, so changing back restores them; whom or what it
 * waits on stays only while it is waiting. A date item that another window
 * counts back from keeps its type.
 */
export function changeItemType(db: AtlasDb, ctx: OperationContext, input: ChangeItemTypeInput): NodeView {
  refuseUnsafeFieldKeys((input as { fields?: unknown } | null | undefined)?.fields);
  const parsed = parseInput(changeItemTypeInputSchema, input);
  return mutate(db, ctx, 'node.type', (tx) => {
    const item = requireNode(tx.db, parsed.itemId, tx, { kind: 'item', ...editable() });
    if (item.itemType === parsed.itemType && parsed.fields === undefined) return item;
    if (parsed.itemType === 'date') {
      checkRepeats(parsed.fields);
      checkDate(parsed.fields);
    }
    const counting = parsed.itemType === 'date' ? null : countsBackFrom(tx, item);
    if (counting !== null) {
      throw new RuleError(
        'wrong_type',
        `The window of "${counting.title}" counts back from the date of "${item.title}". Give it another window first.`,
        { nodeId: item.id, countingId: counting.id, countsBack: true },
      );
    }
    const patch: Row = { item_type: parsed.itemType };
    const fields = { ...item.fields };
    if (item.status !== 'waiting' || !isDoable(parsed.itemType)) delete fields['waitingOn'];
    patch['fields'] = JSON.stringify(mergeFields(fields, parsed.fields ?? {}));
    if (!isDoable(parsed.itemType)) {
      patch['status'] = null;
      patch['done_at'] = null;
    } else if (item.status === null || (parsed.itemType === 'routine' && item.status === 'done')) {
      patch['status'] = 'open';
      patch['done_at'] = null;
    }
    updateRow(tx, 'nodes', { id: item.id }, patch);
    return view(tx, item.id);
  });
}

// ------------------------------------------------------- promote, demote

export const promoteItemInputSchema = z.object({ itemId: idSchema });
export type PromoteItemInput = z.input<typeof promoteItemInputSchema>;

/**
 * Turns an item into a topic in the same area. The node keeps its id, so its
 * window, deadline, links, list entries, thoughts, and history come along.
 * Its steps become items under it, keeping their ids too.
 */
export function promoteItem(db: AtlasDb, ctx: OperationContext, input: PromoteItemInput): NodeView {
  const parsed = parseInput(promoteItemInputSchema, input);
  return mutate(db, ctx, 'node.promote', (tx) =>
    promoteItemIn(tx, requireNode(tx.db, parsed.itemId, tx, { kind: 'item' })),
  );
}

/** Why an item cannot become a topic, or null when it can. */
function cannotPromoteReason(tx: Tx, item: NodeView): string | null {
  if (item.itemType === 'routine') return 'A routine cannot become a topic. Change its type first.';
  if (selectRow(tx.db, `SELECT 1 AS found FROM routine_log WHERE item_id = :id LIMIT 1`, { id: item.id })) {
    return 'This item has a routine log, which a topic cannot hold.';
  }
  return null;
}

function promoteItemIn(tx: Tx, item: NodeView): NodeView {
  guardContents(tx, item.id);
  const refusal = cannotPromoteReason(tx, item);
  if (refusal !== null) throw new RuleError('cannot_promote', refusal, { nodeId: item.id });
  const formerTopicId = item.parentId;
  if (formerTopicId === null) throw new Error('An item always has a parent.');
  const steps = selectRows(tx.db, `SELECT * FROM steps WHERE item_id = :id ORDER BY position, id`, { id: item.id });
  const stepThoughts = new Map<string, string[]>();
  for (const step of steps) {
    const stepId = String(step['id']);
    const thoughtIds = selectRows(tx.db, `SELECT id FROM thoughts WHERE step_id = :id`, { id: stepId }).map((row) =>
      String(row['id']),
    );
    stepThoughts.set(stepId, thoughtIds);
    for (const thoughtId of thoughtIds) updateRow(tx, 'thoughts', { id: thoughtId }, { step_id: null });
    deleteRow(tx, 'steps', { id: stepId });
  }

  // Outside its topic it would lose the privacy the topic gave it.
  const topicPrivate = item.effectivePrivacy === 'none' && item.privacy !== 'none' && loadNode(tx.db, item.areaId, tx).effectivePrivacy !== 'none';

  // Place the new topic right after the topic the item lived in.
  const topics = nodeSiblings(tx.db, item.areaId);
  const wasDoable = item.status !== null;
  updateRow(tx, 'nodes', { id: item.id }, {
    kind: 'topic',
    parent_id: item.areaId,
    position: positionFor(topics, { after: formerTopicId }),
    item_type: null,
    is_project: wasDoable ? 1 : 0,
    default_type: wasDoable ? 'task' : null,
    ...(topicPrivate ? { privacy: 'none' } : {}),
    fields: JSON.stringify({ ...item.fields, promotedFromType: item.itemType, promotedFromTopic: formerTopicId }),
  });

  for (const step of steps) {
    const stepId = String(step['id']);
    const doneAt = step['done_at'] ?? null;
    insertRow(tx, 'nodes', {
      id: stepId,
      kind: 'item',
      parent_id: item.id,
      title: step['title'] ?? '',
      position: step['position'] ?? positionBetween(null, null),
      item_type: 'task',
      status: doneAt === null ? 'open' : 'done',
      done_at: doneAt,
      trashed_at: step['removed_at'] ?? null,
      created_at: tx.now,
      updated_at: tx.now,
    });
    for (const thoughtId of stepThoughts.get(stepId) ?? []) {
      updateRow(tx, 'thoughts', { id: thoughtId }, { node_id: stepId });
    }
  }
  return view(tx, item.id);
}

export const demoteTopicInputSchema = z.object({
  topicId: idSchema,
  /** The topic the new item goes into. Defaults to where it was promoted from. */
  intoTopicId: idSchema.optional(),
  /** Defaults to the type it had before promotion, then task or idea. */
  itemType: itemTypeSchema.optional(),
  place: placementSchema.default('end'),
});
export type DemoteTopicInput = z.input<typeof demoteTopicInputSchema>;

/** Why an item cannot become a plain step, or null when it can. */
function notSimpleReason(tx: Tx, child: Row): string | null {
  const id = String(child['id']);
  if (child['item_type'] !== 'task') return `it is ${String(child['item_type'])}, not a task`;
  if (child['status'] === 'waiting') return 'it is waiting';
  if (typeof child['body'] === 'string' && child['body'].trim() !== '') return 'it has notes';
  if (child['fields'] !== '{}') return 'it has fields';
  if (child['window_kind'] !== null) return 'it has a window';
  if (child['deadline'] !== null) return 'it has a deadline';
  if (child['privacy'] !== null) return 'it has its own privacy';
  if (child['relative_to'] !== null) return 'it has a window';
  if (child['archived_at'] !== null) return 'it is archived';
  if (Number(child['repeat_count']) > 0 || Number(child['slip_count']) > 0) return 'it has repeat or slip counts';
  const has = (sql: string): boolean => selectRow(tx.db, `${sql} LIMIT 1`, { id }) !== undefined;
  if (has(`SELECT 1 AS found FROM steps WHERE item_id = :id`)) return 'it has steps';
  if (has(`SELECT 1 AS found FROM list_entries WHERE node_id = :id`)) return 'it is on a list';
  if (has(`SELECT 1 AS found FROM links WHERE from_node = :id OR (to_kind IN ('node', 'person') AND to_ref = :id)`)) {
    return 'it has links';
  }
  if (has(`SELECT 1 AS found FROM attachments WHERE node_id = :id`)) return 'it has files';
  if (has(`SELECT 1 AS found FROM routine_log WHERE item_id = :id`)) return 'it has a routine log';
  if (has(`SELECT 1 AS found FROM nodes WHERE merged_into = :id`)) return 'another item was merged into it';
  if (has(`SELECT 1 AS found FROM nodes WHERE relative_to = :id`)) return "another node's window counts back from it";
  if (has(`SELECT 1 AS found FROM thoughts WHERE node_id = :id AND privacy IS NOT NULL`)) return 'it has a thought with its own privacy';
  return null;
}

/**
 * Turns a topic into an item, the reverse of `promoteItem`. Refused while the
 * topic holds any item, archived and trashed ones too: they would become
 * checklist steps, which nothing makes any more. Replayed from before that,
 * its items become the item's steps, keeping their ids, unless one of them
 * holds more than a step can: anything beyond a title and a done mark. An
 * item that was merged away is no longer one of its items (`moveMergedAway`).
 */
export function demoteTopic(db: AtlasDb, ctx: OperationContext, input: DemoteTopicInput): NodeView {
  const parsed = parseInput(demoteTopicInputSchema, input);
  return mutate(db, ctx, 'node.demote', (tx) => {
    const topic = requireNode(tx.db, parsed.topicId, tx, { kind: 'topic' });
    const promotedFromTopic = topic.fields['promotedFromTopic'];
    // The remembered topic is stored, not asked for, so it is used only when the actor may see it.
    const destinationId =
      parsed.intoTopicId ?? rememberedDestination(tx, typeof promotedFromTopic === 'string' ? promotedFromTopic : null, 'topic');
    if (destinationId === null) {
      throw new RuleError('cannot_demote', 'Say which topic the item should go into.', { nodeId: topic.id });
    }
    const destination = requireNode(tx.db, destinationId, tx, { kind: 'topic' });
    return demoteTopicIn(tx, topic, destination, { itemType: parsed.itemType, place: parsed.place });
  });
}

/** The rows under a topic, in order: its items, archived and trashed ones too, or those that were merged away. */
function itemRows(tx: Tx, topicId: string, which: 'items' | 'merged away'): Row[] {
  const merged = which === 'items' ? 'merged_into IS NULL' : 'merged_into IS NOT NULL';
  return selectRows(tx.db, `SELECT * FROM nodes WHERE parent_id = :id AND ${merged} ORDER BY position, id`, { id: topicId });
}

/**
 * What a refusal says of an item under a topic. The rows are read as stored,
 * so this is where one hidden from the actor is refused by the container rule
 * and never named.
 */
function namedChild(tx: Tx, topic: { readonly id: string; readonly title: string }, child: Row): { childId: string; title: string } {
  const childId = String(child['id']);
  if (hiddenNodeTest(tx.db, tx.viewer)(childId)) throw holdsHidden(topic);
  return { childId, title: String(child['title']) };
}

/**
 * The first item under a topic that could not become a plain step, with the
 * reason, or null when every one can.
 */
export function firstNotSimple(tx: Tx, topic: NodeView): { childId: string; title: string; reason: string } | null {
  for (const child of itemRows(tx, topic.id, 'items')) {
    const reason = notSimpleReason(tx, child);
    if (reason !== null) return { ...namedChild(tx, topic, child), reason };
  }
  return null;
}

/**
 * The first item that stops its topic from becoming an item, or null when
 * the topic is empty. Always null for a replay, which still makes steps of
 * the items (`withdrawn`).
 */
export function firstInTheWay(tx: Tx, topic: NodeView): { childId: string; message: string } | null {
  if (replayAllows('withdrawn')) return null;
  const [child] = itemRows(tx, topic.id, 'items');
  if (child === undefined) return null;
  const { childId, title } = namedChild(tx, topic, child);
  return {
    childId,
    message: `it still holds "${title}". Move its items to another topic first; archived and trashed ones count too.`,
  };
}

/**
 * Moves the rows of items that were merged away out of a topic that is about
 * to become an item, since no item can sit under it then. Each goes to the
 * topic its survivor is in, so undoing the merge later brings it back there
 * as an item. When the survivor is no item any more, it goes to the topic the
 * new item goes into.
 */
function moveMergedAway(tx: Tx, topic: NodeView, destination: NodeView): void {
  for (const row of itemRows(tx, topic.id, 'merged away')) {
    const { childId: id } = namedChild(tx, topic, row);
    const survivor = getRow(tx.db, 'nodes', { id: resolveNodeId(tx.db, id) });
    const parentId = survivor?.['kind'] === 'item' ? String(survivor['parent_id']) : destination.id;
    updateRow(tx, 'nodes', { id }, { parent_id: parentId, position: positionFor(nodeSiblings(tx.db, parentId), 'end') });
  }
}

export function demoteTopicIn(
  tx: Tx,
  topic: NodeView,
  destination: NodeView,
  parsed: { itemType?: ItemType | undefined; place: Placement },
): NodeView {
  if (destination.id === topic.id) {
    throw new RuleError('cannot_demote', 'A topic cannot become an item inside itself.', { nodeId: topic.id });
  }
  guardContents(tx, topic.id);
  if (selectRow(tx.db, `SELECT 1 AS found FROM lists WHERE area_id = :id LIMIT 1`, { id: topic.id })) {
    throw new Error('A list is pinned to a topic, which should not happen.');
  }

  const children = itemRows(tx, topic.id, 'items');
  const inTheWay = firstInTheWay(tx, topic);
  if (inTheWay !== null) {
    throw new RuleError('not_simple', `"${topic.title}" cannot become an item: ${inTheWay.message}`, {
      nodeId: topic.id,
      childId: inTheWay.childId,
    });
  }
  const blocker = firstNotSimple(tx, topic);
  if (blocker !== null) {
    const { childId, title, reason } = blocker;
    throw new RuleError('not_simple', `"${topic.title}" cannot become an item: "${title}" would lose something as a step (${reason}).`, {
      nodeId: topic.id,
      childId,
      reason,
    });
  }
  moveMergedAway(tx, topic, destination);

  const childThoughts = new Map<string, string[]>();
  for (const child of children) {
    const childId = String(child['id']);
    const thoughtIds = selectRows(tx.db, `SELECT id FROM thoughts WHERE node_id = :id`, { id: childId }).map((row) =>
      String(row['id']),
    );
    childThoughts.set(childId, thoughtIds);
    for (const thoughtId of thoughtIds) {
      updateRow(tx, 'thoughts', { id: thoughtId }, { node_id: topic.id, resolution: 'part' });
    }
    deleteRow(tx, 'nodes', { id: childId });
  }

  const promotedFromType = itemTypeSchema.safeParse(topic.fields['promotedFromType']);
  const itemType: ItemType =
    parsed.itemType ?? (promotedFromType.success ? promotedFromType.data : topic.isProject ? 'task' : 'idea');
  const fields = { ...topic.fields };
  delete fields['promotedFromType'];
  delete fields['promotedFromTopic'];
  let status = isDoable(itemType) ? (topic.status ?? 'open') : null;
  if (itemType === 'routine' && status === 'done') status = 'open';
  updateRow(tx, 'nodes', { id: topic.id }, {
    kind: 'item',
    parent_id: destination.id,
    position: placeAmong(tx, destination.id, parsed.place, topic.id),
    item_type: itemType,
    is_project: null,
    default_type: null,
    fields: JSON.stringify(fields),
    status,
    done_at: status === 'done' ? topic.doneAt : null,
  });

  for (const child of children) {
    const childId = String(child['id']);
    insertRow(tx, 'steps', {
      id: childId,
      item_id: topic.id,
      title: child['title'] ?? '',
      done_at: child['done_at'] ?? null,
      position: child['position'] ?? positionBetween(null, null),
      removed_at: child['trashed_at'] ?? null,
    });
    for (const thoughtId of childThoughts.get(childId) ?? []) {
      updateRow(tx, 'thoughts', { id: thoughtId }, { step_id: childId });
    }
  }
  return view(tx, topic.id);
}

// ------------------------------------------------------------------ merge

export const mergeNodesInputSchema = z.object({
  /** The node that goes away. Its address redirects to the survivor. */
  loserId: idSchema,
  /** The node that stays. */
  survivorId: idSchema,
});
export type MergeNodesInput = z.input<typeof mergeNodesInputSchema>;

/**
 * Merges two nodes of the same kind that turned out to be the same thing.
 * The survivor keeps both sets of thoughts, the summed repeat count, every
 * list entry and link, and (for topics and areas) everything inside both.
 * The loser stays as a hidden row whose `mergedInto` points at the survivor.
 */
export function mergeNodes(db: AtlasDb, ctx: OperationContext, input: MergeNodesInput): NodeView {
  const parsed = parseInput(mergeNodesInputSchema, input);
  return mutate(db, ctx, 'node.merge', (tx) =>
    mergeNodesIn(tx, requireNode(tx.db, parsed.loserId, tx), requireNode(tx.db, parsed.survivorId, tx)),
  );
}

export function mergeNodesIn(tx: Tx, loser: NodeView, survivor: NodeView): NodeView {
  if (loser.id === survivor.id) {
    throw new RuleError('cannot_merge', 'A node cannot be merged into itself.', { nodeId: loser.id });
  }
  if (loser.kind !== survivor.kind) {
    throw new RuleError('cannot_merge', `Cannot merge ${loser.kind} into ${survivor.kind}; promote or demote one first.`, {
      loserId: loser.id,
      survivorId: survivor.id,
    });
  }
  guardContents(tx, loser.id);
  const ids = { loser: loser.id, survivor: survivor.id };

  for (const row of selectRows(tx.db, `SELECT id FROM thoughts WHERE node_id = :loser`, { loser: loser.id })) {
    updateRow(tx, 'thoughts', { id: row['id'] ?? null }, { node_id: survivor.id });
  }
  for (const row of selectRows(tx.db, `SELECT id FROM routine_log WHERE item_id = :loser`, { loser: loser.id })) {
    updateRow(tx, 'routine_log', { id: row['id'] ?? null }, { item_id: survivor.id });
  }
  for (const row of selectRows(tx.db, `SELECT id FROM attachments WHERE node_id = :loser`, { loser: loser.id })) {
    updateRow(tx, 'attachments', { id: row['id'] ?? null }, { node_id: survivor.id });
  }
  for (const row of selectRows(tx.db, `SELECT id FROM lists WHERE area_id = :loser`, { loser: loser.id })) {
    updateRow(tx, 'lists', { id: row['id'] ?? null }, { area_id: survivor.id });
  }

  // Steps and children go to the end of the survivor's, in their own order.
  const lastStep = selectRow(tx.db, `SELECT max(position) AS last FROM steps WHERE item_id = :survivor`, {
    survivor: survivor.id,
  });
  const steps = selectRows(tx.db, `SELECT id FROM steps WHERE item_id = :loser ORDER BY position, id`, {
    loser: loser.id,
  });
  const stepPositions = positionsAfter(typeof lastStep?.['last'] === 'string' ? lastStep['last'] : null, steps.length);
  steps.forEach((step, index) => {
    updateRow(tx, 'steps', { id: step['id'] ?? null }, {
      item_id: survivor.id,
      position: stepPositions[index] ?? null,
    });
  });
  const survivorChildren = nodeSiblings(tx.db, survivor.id);
  const children = nodeSiblings(tx.db, loser.id);
  const childPositions = positionsAfter(survivorChildren[survivorChildren.length - 1]?.position ?? null, children.length);
  children.forEach((child, index) => {
    updateRow(tx, 'nodes', { id: child.id }, { parent_id: survivor.id, position: childPositions[index] ?? null });
  });

  // List entries move; where the survivor is already on the list, the loser's entry goes.
  for (const entry of selectRows(tx.db, `SELECT list_id, node_id FROM list_entries WHERE node_id = :loser`, {
    loser: loser.id,
  })) {
    const listId = entry['list_id'] ?? null;
    if (getRow(tx.db, 'list_entries', { list_id: listId, node_id: survivor.id })) {
      deleteRow(tx, 'list_entries', entry);
    } else {
      updateRow(tx, 'list_entries', entry, { node_id: survivor.id });
    }
  }

  // Links move. A link that would point from the survivor to itself, or
  // repeat one the survivor already has, is dropped.
  const duplicate = (fromNode: string, toKind: string, toRef: string): boolean =>
    selectRow(tx.db, `SELECT 1 AS found FROM links WHERE from_node = :f AND to_kind = :k AND to_ref = :r`, {
      f: fromNode,
      k: toKind,
      r: toRef,
    }) !== undefined;
  for (const link of selectRows(tx.db, `SELECT * FROM links WHERE from_node = :loser`, { loser: loser.id })) {
    const toKind = String(link['to_kind']);
    const toRef = String(link['to_ref']);
    const pointsAtSurvivor = (toKind === 'node' || toKind === 'person') && toRef === survivor.id;
    if (pointsAtSurvivor || duplicate(survivor.id, toKind, toRef)) deleteRow(tx, 'links', { id: link['id'] ?? null });
    else updateRow(tx, 'links', { id: link['id'] ?? null }, { from_node: survivor.id });
  }
  for (const link of selectRows(
    tx.db,
    `SELECT * FROM links WHERE to_kind IN ('node', 'person') AND to_ref = :loser`,
    { loser: loser.id },
  )) {
    const fromNode = String(link['from_node']);
    const toKind = String(link['to_kind']);
    if (fromNode === survivor.id || duplicate(fromNode, toKind, survivor.id)) {
      deleteRow(tx, 'links', { id: link['id'] ?? null });
    } else {
      updateRow(tx, 'links', { id: link['id'] ?? null }, { to_ref: survivor.id });
    }
  }

  const patch: Row = { repeat_count: survivor.repeatCount + loser.repeatCount };
  if (loser.body !== null && loser.body.trim() !== '') {
    patch['body'] = survivor.body === null || survivor.body.trim() === '' ? loser.body : `${survivor.body}\n\n${loser.body}`;
  }
  if (survivor.windowKind === null && loser.windowKind !== null && loser.relativeTo !== survivor.id) {
    patch['window_kind'] = loser.windowKind;
    patch['window_start'] = loser.windowStart;
    patch['window_end'] = loser.windowEnd;
    patch['period_id'] = loser.periodId;
    patch['relative_to'] = loser.relativeTo;
    patch['relative_days'] = loser.relativeDays;
  }
  if (survivor.deadline === null && loser.deadline !== null) patch['deadline'] = loser.deadline;
  // The survivor takes the stricter privacy of the two. What the loser held
  // (its thoughts, children, steps, links, history) moves to the survivor and
  // takes its privacy from it, so a private loser merged into a public node
  // makes the survivor private rather than its contents public. An agent never
  // gets here with a hidden loser: it cannot see it.
  if (loser.effectivePrivacy !== 'any' && survivor.effectivePrivacy === 'any') patch['privacy'] = 'none';
  updateRow(tx, 'nodes', { id: survivor.id }, patch);

  // Windows that counted back from the loser now count back from the survivor.
  // The survivor's own window, if it counted back from the loser, is left
  // pointing at the merged-away node, and so has no dates until it is reset.
  for (const row of selectRows(tx.db, `SELECT id FROM nodes WHERE relative_to = :loser AND id <> :survivor`, ids)) {
    updateRow(tx, 'nodes', { id: row['id'] ?? null }, { relative_to: survivor.id });
  }
  updateRow(tx, 'nodes', { id: ids.loser }, { merged_into: ids.survivor });
  return view(tx, survivor.id);
}

// ------------------------------------------------- archive, restore, trash

export const nodeIdInputSchema = z.object({ nodeId: idSchema });
export type NodeIdInput = z.input<typeof nodeIdInputSchema>;

/**
 * Archives a node. It stays where it lives and leaves current views, Do
 * next, the candidates, and the future side of the timeline. Archiving a
 * topic or area hides what is under it without touching the children's flags.
 * An area keeps its state (current or reference), so it comes back in it.
 */
export function archiveNodeIn(tx: Tx, node: NodeView): NodeView {
  if (node.archivedAt !== null) {
    throw new RuleError('is_archived', `"${node.title}" is already archived.`, { nodeId: node.id });
  }
  guardContents(tx, node.id);
  updateRow(tx, 'nodes', { id: node.id }, { archived_at: tx.now });
  dropFromDoNext(tx, [node.id, ...descendantIds(tx.db, node.id)]);
  return view(tx, node.id);
}

export function archiveNode(db: AtlasDb, ctx: OperationContext, input: NodeIdInput): NodeView {
  const parsed = parseInput(nodeIdInputSchema, input);
  return mutate(db, ctx, 'node.archive', (tx) => archiveNodeIn(tx, requireNode(tx.db, parsed.nodeId, tx, editable())));
}

/** Strict: an area comes back in the state it had, so a request that names one is refused rather than ignored. */
export const restoreNodeInputSchema = z.object({ nodeId: idSchema }).strict();
export type RestoreNodeInput = z.input<typeof restoreNodeInputSchema>;

/**
 * Takes a node out of the trash if it is there, otherwise out of the archive.
 * An area comes back in the state it had (current or reference).
 */
export function restoreNode(db: AtlasDb, ctx: OperationContext, input: RestoreNodeInput): NodeView {
  const parsed = parseInput(restoreNodeInputSchema, input);
  return mutate(db, ctx, 'node.restore', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, { allowTrashed: true });
    guardContents(tx, node.id);
    if (node.trashedAt !== null) {
      updateRow(tx, 'nodes', { id: node.id }, { trashed_at: null });
    } else if (node.archivedAt !== null) {
      updateRow(tx, 'nodes', { id: node.id }, { archived_at: null });
    } else {
      throw new RuleError('not_archived', `"${node.title}" is neither archived nor in the trash.`, { nodeId: node.id });
    }
    return view(tx, node.id);
  });
}

/** Moves a node to the trash. Separate from archive; nothing is removed. */
export function trashNode(db: AtlasDb, ctx: OperationContext, input: NodeIdInput): NodeView {
  const parsed = parseInput(nodeIdInputSchema, input);
  return mutate(db, ctx, 'node.trash', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, { allowTrashed: true });
    if (node.trashedAt !== null) {
      throw new RuleError('is_trashed', `"${node.title}" is already in the trash.`, { nodeId: node.id });
    }
    guardContents(tx, node.id);
    updateRow(tx, 'nodes', { id: node.id }, { trashed_at: tx.now });
    dropFromDoNext(tx, [node.id, ...descendantIds(tx.db, node.id)]);
    return view(tx, node.id);
  });
}

export const emptyTrashInputSchema = z
  .object({
    /**
     * The trashed nodes the device showed in its trash. Given, only those
     * still trashed are removed (with what is under and merged into them),
     * so something trashed on another device a moment earlier is not.
     */
    nodeIds: z.array(idSchema).max(10_000).optional(),
    /** The removed steps the device showed. Once any of the three is given, only the removed steps named here go. */
    stepIds: z.array(idSchema).max(10_000).optional(),
    /** The trashed thoughts the device showed. Once any of the three is given, only the trashed thoughts named here go. */
    thoughtIds: z.array(idSchema).max(10_000).optional(),
  })
  .strict();
export type EmptyTrashInput = z.input<typeof emptyTrashInputSchema>;

export interface EmptyTrashResult {
  readonly nodes: number;
  readonly steps: number;
  /** Thoughts deleted: those in the trash themselves, and those filed under what was removed. */
  readonly thoughtsDeleted: number;
  /**
   * Inbox thoughts written or sent back because the device that emptied the
   * trash had not seen what they hold (see `trash-unseen.ts`). Always 0 for
   * a change that did not come from a device.
   */
  readonly sentToInbox: number;
}

/**
 * The thoughts that go with the removed nodes and steps: every thought filed
 * under a removed node (its original capture, each repeat, each "part of"),
 * and every thought that became a removed step. They are deleted with what
 * they were filed under. Besides these only the thoughts in the trash
 * themselves go, and emptying the trash is the only operation that deletes a
 * thought. Thoughts in the Inbox and thoughts filed elsewhere stay.
 */
function thoughtsGoingWith(tx: Tx, nodeIds: readonly string[], stepIds: readonly string[]): string[] {
  const nodes = placeholders('n', nodeIds);
  const steps = placeholders('s', stepIds);
  return selectRows(
    tx.db,
    `SELECT id FROM thoughts WHERE node_id IN (${nodes.sql}) OR step_id IN (${steps.sql}) ORDER BY id`,
    { ...nodes.params, ...steps.params },
  ).map((row) => String(row['id']));
}

/**
 * The one operation that removes rows: trashed nodes with everything under
 * and merged into them, removed steps, the thoughts filed under them
 * (`thoughtsGoingWith`), and trashed thoughts. It cannot be undone, and the text of everything it
 * removes leaves the event log too (`eraseForOperation`): every stored event
 * about a removed row keeps its place in history with its text replaced by
 * the mark, its own events included. A thought kept whose note was about a
 * removed node or step (`note_about`) loses its note, now and in its
 * history, and the server forgets the kept inputs that name what went
 * (`forgetKeptInputs`). On a device the rewrite waits for the
 * server's events (`applyServerEvents`), because a device's own run may be
 * taken back out and run again before the server has answered.
 *
 * With `nodeIds`, `stepIds`, or `thoughtIds`, only what is named and still in
 * the trash goes; without any of them, everything in the trash goes.
 *
 * It deletes only what was seen in the trash on the device that emptied it.
 * When the operation comes from a device (the context's `baseSeq`):
 * something another device put in the trash after that stays in the trash,
 * named or not (`trashedUnseen`); text that another device added or typed
 * under the emptied nodes after that is sent to the Inbox first
 * (`rescueUnseen`), and then the rows go; and a note written after that
 * about something emptied is kept, without the place's address
 * (`notesKeptUnseen`).
 */
export function emptyTrash(db: AtlasDb, ctx: OperationContext, input: EmptyTrashInput = {}): EmptyTrashResult {
  const parsed = parseInput(emptyTrashInputSchema, input);
  const result = mutate(db, ctx, 'trash.empty', (tx) => {
    // The same test a scrub makes: the user, reading as the user. A caller
    // that reads as an agent on the user's behalf may not either.
    if (!isUserActor(tx.actor) || tx.viewer !== 'user') {
      throw new RuleError('forbidden', 'Only the user can empty the trash. It is the one change that cannot be undone.');
    }
    const chosen = parsed.nodeIds !== undefined || parsed.stepIds !== undefined || parsed.thoughtIds !== undefined;
    // What the emptying device never saw in the trash stays there (none, for a change that is not a device's).
    const notSeen = trashedUnseen(tx);
    // Everything in the trash that the device saw there: each trashed node, with what is under it.
    const inTrash = new Set<string>();
    for (const row of selectRows(tx.db, `SELECT id FROM nodes WHERE trashed_at IS NOT NULL ORDER BY id`)) {
      const id = String(row['id']);
      if (notSeen.nodes.has(id)) continue;
      inTrash.add(id);
      for (const under of descendantIds(tx.db, id)) inTrash.add(under);
    }
    const doomed = new Set<string>(chosen ? (parsed.nodeIds ?? []).filter((id) => inTrash.has(id)) : inTrash);
    // Nodes under or merged into something that is going away go with it.
    for (let grew = doomed.size > 0; grew; ) {
      grew = false;
      const { sql, params } = placeholders('n', [...doomed]);
      for (const row of selectRows(
        tx.db,
        `SELECT id FROM nodes WHERE merged_into IN (${sql}) OR parent_id IN (${sql})`,
        params,
      )) {
        const id = String(row['id']);
        if (!doomed.has(id)) {
          doomed.add(id);
          grew = true;
        }
      }
    }

    const { sql: inDoomed, params } = placeholders('n', [...doomed]);
    const named = placeholders('s', parsed.stepIds ?? []);
    const removedSteps = chosen ? `(removed_at IS NOT NULL AND id IN (${named.sql}))` : 'removed_at IS NOT NULL';
    const steps = selectRows(
      tx.db,
      `SELECT id, item_id FROM steps WHERE item_id IN (${inDoomed}) OR ${removedSteps} ORDER BY id`,
      { ...params, ...named.params },
    )
      // A step removed where the device had not seen stays, unless its item is going.
      .filter((row) => doomed.has(String(row['item_id'])) || !notSeen.steps.has(String(row['id'])))
      .map((row) => String(row['id']));

    const namedThoughts = new Set(parsed.thoughtIds ?? []);
    const trashedThoughts = selectRows(tx.db, `SELECT id FROM thoughts WHERE status = '${TRASHED_THOUGHT}' ORDER BY id`)
      .map((row) => String(row['id']))
      .filter((id) => !notSeen.thoughts.has(id) && (!chosen || namedThoughts.has(id)));
    // A trashed thought is filed under nothing, so no thought is in both.
    const going = [...thoughtsGoingWith(tx, [...doomed], steps), ...trashedThoughts];
    // Before anything is removed: the notes the emptying device had not seen, about what is going, are kept
    // without the place's address, and what else it had not seen goes to the Inbox.
    const keptNotes = notesKeptUnseen(tx, thoughtsWithNotesAbout(tx.db, [...doomed, ...steps]), { nodes: [...doomed], steps });
    const rescue = rescueUnseen(tx, { nodes: [...doomed], steps, thoughts: going });
    const thoughts = going.filter((id) => !rescue.keptThoughts.has(id));
    const inThoughts = placeholders('t', thoughts);
    for (const row of selectRows(tx.db, `SELECT id FROM attachments WHERE thought_id IN (${inThoughts.sql}) ORDER BY id`, inThoughts.params)) {
      deleteRow(tx, 'attachments', { id: row['id'] ?? null });
    }
    for (const id of thoughts) deleteRow(tx, 'thoughts', { id });
    for (const id of steps) deleteRow(tx, 'steps', { id });
    for (const table of ['routine_log', 'attachments'] as const) {
      const column = table === 'routine_log' ? 'item_id' : 'node_id';
      for (const row of selectRows(tx.db, `SELECT id FROM ${table} WHERE ${column} IN (${inDoomed}) ORDER BY id`, params)) {
        deleteRow(tx, table, { id: row['id'] ?? null });
      }
    }
    for (const entry of selectRows(
      tx.db,
      `SELECT list_id, node_id FROM list_entries WHERE node_id IN (${inDoomed}) ORDER BY list_id, node_id`,
      params,
    )) {
      deleteRow(tx, 'list_entries', entry);
    }
    for (const link of selectRows(
      tx.db,
      `SELECT id FROM links
       WHERE from_node IN (${inDoomed}) OR (to_kind IN ('node', 'person') AND to_ref IN (${inDoomed}))
       ORDER BY id`,
      params,
    )) {
      deleteRow(tx, 'links', { id: link['id'] ?? null });
    }
    // A list pinned to an area that is going is unpinned. One that agents could not read because of that area is
    // archived too, and stays hidden from them (`movePinnedLists`).
    for (const row of selectRows(tx.db, `SELECT DISTINCT area_id FROM lists WHERE area_id IN (${inDoomed}) ORDER BY area_id`, params)) {
      movePinnedLists(tx, String(row['area_id']), null);
    }
    // A window that counted back from a node going away has nothing left to count from.
    for (const row of selectRows(
      tx.db,
      `SELECT id FROM nodes WHERE relative_to IN (${inDoomed}) AND id NOT IN (${inDoomed}) ORDER BY id`,
      params,
    )) {
      updateRow(tx, 'nodes', { id: row['id'] ?? null }, {
        window_kind: null,
        window_start: null,
        window_end: null,
        period_id: null,
        relative_to: null,
        relative_days: null,
      });
    }

    // Clear merge pointers first, then remove items, topics, and areas in that order.
    const rows = selectRows(tx.db, `SELECT id, kind, merged_into FROM nodes WHERE id IN (${inDoomed}) ORDER BY id`, params);
    for (const row of rows) {
      if (row['merged_into'] !== null) updateRow(tx, 'nodes', { id: row['id'] ?? null }, { merged_into: null });
    }
    // Doomed nodes may count back from each other.
    for (const row of selectRows(
      tx.db,
      `SELECT id FROM nodes WHERE id IN (${inDoomed}) AND relative_to IS NOT NULL ORDER BY id`,
      params,
    )) {
      updateRow(tx, 'nodes', { id: row['id'] ?? null }, { window_kind: null, relative_to: null, relative_days: null });
    }
    for (const kind of ['item', 'topic', 'area']) {
      for (const row of rows) {
        if (row['kind'] === kind) deleteRow(tx, 'nodes', { id: row['id'] ?? null });
      }
    }
    // A thought whose note was about a removed node or step keeps the thought
    // and loses the note, which may repeat the removed text: the row now, and
    // its history by the rewrite (an update of a thought in this operation
    // erases the note's history, see `erasuresFor`). A note the emptying
    // device had not seen is kept, reworded so it no longer names the place.
    // One sent back to the Inbox above had its note erased or reworded there.
    // Either way the row keeps `note_about`, now the id of something removed:
    // the thought's text may be a copy of what was typed there, and a scrub
    // made on a device that had not seen the trash emptied finds it by that.
    const notes = thoughtsWithNotesAbout(tx.db, [...doomed, ...steps]);
    for (const id of notes) {
      if (rescue.keptThoughts.has(id)) continue;
      const kept = keptNotes.get(id);
      if (kept === undefined) maskNote(tx, id);
      else writeKeptNote(tx, id, kept);
    }
    forgetKeptInputs(
      tx.db,
      [
        ...[...doomed].map((id) => ({ entity: 'nodes', entityId: id })),
        ...steps.map((id) => ({ entity: 'steps', entityId: id })),
        ...thoughts.map((id) => ({ entity: 'thoughts', entityId: id })),
        ...notes.map((id) => ({ entity: 'thoughts', entityId: id })),
      ],
      [...doomed, ...steps, ...thoughts],
    );
    if (!isDeviceCopy(tx.db)) eraseForOperation(tx.db, tx.opId);
    return { nodes: rows.length, steps: steps.length, thoughtsDeleted: thoughts.length, sentToInbox: rescue.sentToInbox };
  });
  purgeFreedText(db);
  return result;
}

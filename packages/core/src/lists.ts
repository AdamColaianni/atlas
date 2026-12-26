import { z } from 'zod';
import { DO_NEXT_LIST_ID } from './database.js';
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
  type AtlasDb,
  type Tx,
} from './events.js';
import { requireList as requireVisibleList } from './privacy.js';
import { followMergedAnchor, hiddenNodeTest, loadNode, positionFor, requireNode, requireRow, resolveNodeId, toList, toListEntry } from './rows.js';
import { getSetting } from './settings.js';
import { refuseWithdrawn, replayAllows } from './sync-replay.js';
import {
  idSchema,
  listRuleSchema,
  placementSchema,
  titleSchema,
  type List,
  type ListEntry,
  type NodeView,
  type OperationContext,
  type Placement,
} from './types.js';

/**
 * Lists gather nodes from anywhere. An entry is a pointer at a node's id, so
 * moving, renaming, or promoting the node never breaks it. Do next is the
 * one system list and has a size limit.
 */

/**
 * The mark on a Do next entry whose window has not opened yet, kept in the
 * entry's `note` column. Only `addListEntryIn` writes it. The column also
 * holds notes typed on entries before that feature was withdrawn.
 */
export const PULLED_FORWARD = 'pulled forward';

const noteSchema = z.string().trim().min(1).max(500);

function entrySiblings(tx: Tx, listId: string): { id: string; position: string }[] {
  return selectRows(
    tx.db,
    `SELECT node_id, position FROM list_entries WHERE list_id = :id ORDER BY position, node_id`,
    { id: listId },
  ).map((row) => ({ id: String(row['node_id']), position: String(row['position']) }));
}

/** The list, when the actor may see it; `not_found` otherwise, as for a list that does not exist. */
function requireList(tx: Tx, listId: string): List {
  return requireVisibleList(tx, listId);
}

/** A position among a list's entries. An entry whose node is hidden from the actor cannot be named. */
function placeEntry(tx: Tx, listId: string, place: Placement, movingId?: string): string {
  return positionFor(entrySiblings(tx, listId), followMergedAnchor(tx.db, place), movingId, hiddenNodeTest(tx.db, tx.viewer));
}

function requireEditableEntries(list: List): void {
  if (list.kind === 'rule' || list.kind === 'period') {
    throw new RuleError('computed_list', `"${list.title}" is computed; its entries cannot be edited by hand.`, {
      listId: list.id,
    });
  }
}

interface AddEntry {
  readonly listId: string;
  readonly nodeId: string;
  readonly note?: string | undefined;
  readonly place?: Placement | undefined;
}

export function addListEntryIn(tx: Tx, input: AddEntry): ListEntry {
  const list = requireList(tx, input.listId);
  requireEditableEntries(list);
  // Replayed from a device, an entry on a manual list may point at something
  // the other device put in the trash (U1). Do next is for live things only.
  const allowTrashed = list.kind !== 'system' && replayAllows('trashedEdits');
  const node: NodeView = requireNode(tx.db, input.nodeId, tx, { allowTrashed });
  if (getRow(tx.db, 'list_entries', { list_id: list.id, node_id: node.id })) {
    throw new RuleError('already_listed', `"${node.title}" is already on "${list.title}".`, {
      listId: list.id,
      nodeId: node.id,
    });
  }
  let note = input.note ?? null;
  if (list.kind === 'system') {
    if (node.isArchived) {
      throw new RuleError('is_archived', `"${node.title}" is archived and cannot go on Do next.`, { nodeId: node.id });
    }
    if (node.status === 'done') {
      throw new RuleError('already_done', `"${node.title}" is already done.`, { nodeId: node.id });
    }
    const limit = getSetting(tx.db, 'do_next_limit');
    const count = Number(
      selectRow(tx.db, `SELECT count(*) AS n FROM list_entries WHERE list_id = :id`, { id: list.id })?.['n'] ?? 0,
    );
    // Replayed from a device, the addition was already made where the user
    // saw it, so it is kept over the limit and the list shows it is over (R7, U11).
    if (count >= limit && !replayAllows('overLimit')) {
      // The count includes entries an agent may not see, so an agent is not told it.
      throw new RuleError(
        'do_next_full',
        `Do next holds ${limit} at most. Finish or remove one first.`,
        tx.viewer === 'agent' ? { limit } : { limit, count },
      );
    }
    // Allowed before its window opens; the entry says so and the window stays.
    // The dates are read as the actor sees them, so a date it may not see adds no note.
    const start = loadNode(tx.db, node.id, tx).effectiveStart;
    if (note === null && start !== null && start > tx.today) note = PULLED_FORWARD;
  }
  return toListEntry(
    insertRow(tx, 'list_entries', {
      list_id: list.id,
      node_id: node.id,
      position: placeEntry(tx, list.id, input.place ?? 'end'),
      added_at: tx.now,
      note,
    }),
  );
}

export const createListInputSchema = z
  .object({
    title: titleSchema,
    kind: z.enum(['manual', 'rule']).default('manual'),
    /** Required for a rule list. */
    rule: listRuleSchema.optional(),
    /** Pins the list inside an area. */
    areaId: idSchema.optional(),
    /** A manual list made from a selection starts with these nodes. */
    nodeIds: z.array(idSchema).default([]),
  })
  .refine((input) => (input.kind === 'rule') === (input.rule !== undefined), 'A rule list needs a rule, and only a rule list has one.')
  .refine((input) => input.kind === 'manual' || input.nodeIds.length === 0, 'Only a manual list takes starting entries.');
export type CreateListInput = z.input<typeof createListInputSchema>;

export function createList(db: AtlasDb, ctx: OperationContext, input: CreateListInput): List {
  const parsed = parseInput(createListInputSchema, input);
  return mutate(db, ctx, 'list.create', (tx) => {
    const partial = replayAllows('partialList');
    const areaId = parsed.areaId === undefined ? null : partial ? pinWhatIsLeft(tx, parsed.areaId) : requireNode(tx.db, parsed.areaId, tx, { kind: 'area' }).id;
    // Every node a rule names must exist, and the actor must be able to see it.
    const rule = parsed.rule === undefined ? undefined : { ...parsed.rule };
    if (rule?.areaId !== undefined) rule.areaId = requireNode(tx.db, rule.areaId, tx, { kind: 'area', allowTrashed: true }).id;
    if (rule?.topicId !== undefined) rule.topicId = requireNode(tx.db, rule.topicId, tx, { kind: 'topic', allowTrashed: true }).id;
    if (rule?.linkedTo !== undefined) rule.linkedTo = requireNode(tx.db, rule.linkedTo, tx, { allowTrashed: true }).id;
    // A period must exist too. Periods are not private, so every actor may name one; an archived one is allowed.
    if (rule?.periodId !== undefined) requireRow(tx.db, 'periods', rule.periodId);
    const id = tx.newId();
    const row = insertRow(tx, 'lists', {
      id,
      title: parsed.title,
      kind: parsed.kind,
      rule: rule ? JSON.stringify(rule) : null,
      area_id: areaId,
    });
    const nodeIds = partial ? startingNodesLeft(tx, parsed.nodeIds) : parsed.nodeIds;
    for (const nodeId of nodeIds) addListEntryIn(tx, { listId: id, nodeId });
    return toList(row);
  });
}

/**
 * Replayed from a device (U12): the area a new list is pinned to, as
 * the other device left it. A list is a set of pointers, so it is made
 * whatever became of its pin: an area in the trash keeps the pin, an area
 * that became a topic gives the pin to the area that topic now sits in (as
 * `demoteArea` re-pins), and an area removed for good leaves it unpinned.
 * A merged area leads to its survivor, as any lookup does.
 */
function pinWhatIsLeft(tx: Tx, areaId: string): string | null {
  if (!getRow(tx.db, 'nodes', { id: areaId })) return null;
  const node = requireNode(tx.db, areaId, tx, { allowTrashed: true });
  if (node.kind === 'area') return node.id;
  // A list has no privacy of its own, so it moves to the area around a private one only when that area is private too.
  if (node.areaId !== null && node.effectivePrivacy === 'none') {
    const around = requireNode(tx.db, node.areaId, tx, { allowTrashed: true });
    if (around.effectivePrivacy !== 'none') {
      throw new RuleError('wrong_kind', 'The area this list was pinned to is now a topic, in an area more readers can see.', {
        areaId,
      });
    }
  }
  return node.areaId;
}

/**
 * Replayed from a device (U12): the starting nodes still there. One
 * removed for good is skipped, two merged into one are taken once, and one in
 * the trash is kept (`addListEntryIn` lets it in on the sync path).
 */
function startingNodesLeft(tx: Tx, nodeIds: readonly string[]): string[] {
  const kept = new Set<string>();
  for (const nodeId of nodeIds) {
    if (!getRow(tx.db, 'nodes', { id: nodeId })) continue;
    kept.add(resolveNodeId(tx.db, nodeId));
  }
  return [...kept];
}

/**
 * Takes the lists pinned to `areaId` out of it, for an operation after which
 * it is no area any more. `next` is where they go: another area, or null
 * for none. A list has no privacy of its own, so a list that agents could
 * not read because of this area, and could read in the new place, is
 * unpinned, archived, and marked `hidden_from_agents` instead. Agents
 * still cannot read it; the user can restore it, and pinning it to an area
 * clears the mark (`pinList`). Returns how many lists
 * went each way.
 */
export function movePinnedLists(tx: Tx, areaId: string, next: string | null): { moved: number; putAway: number } {
  const readable = (id: string): boolean =>
    selectRow(tx.db, `SELECT effective_privacy FROM node_view WHERE id = :id`, { id })?.['effective_privacy'] === 'any';
  const putAway = !readable(areaId) && (next === null || readable(next));
  const lists = selectRows(tx.db, `SELECT id, archived_at FROM lists WHERE area_id = :id ORDER BY id`, { id: areaId });
  for (const list of lists) {
    const key = { id: list['id'] ?? null };
    if (putAway) updateRow(tx, 'lists', key, { area_id: null, archived_at: list['archived_at'] ?? tx.now, hidden_from_agents: 1 });
    else updateRow(tx, 'lists', key, { area_id: next });
  }
  return putAway ? { moved: 0, putAway: lists.length } : { moved: lists.length, putAway: 0 };
}

export const renameListInputSchema = z.object({ listId: idSchema, title: titleSchema });
export type RenameListInput = z.input<typeof renameListInputSchema>;

export function renameList(db: AtlasDb, ctx: OperationContext, input: RenameListInput): List {
  const parsed = parseInput(renameListInputSchema, input);
  return mutate(db, ctx, 'list.rename', (tx) => {
    const list = requireList(tx, parsed.listId);
    if (list.kind === 'system') throw new RuleError('system_list', 'Do next cannot be renamed.');
    if (list.kind === 'period') {
      throw new RuleError('computed_list', 'A period list is named after its period. Rename the period.');
    }
    return toList(updateRow(tx, 'lists', { id: list.id }, { title: parsed.title }));
  });
}

export const pinListInputSchema = z.object({
  listId: idSchema,
  /** The area to pin the list inside, or null to make it global. */
  areaId: idSchema.nullable(),
  /**
   * A new name saved with the pin. The two apply or are refused together, so
   * a name typed for a list going into a private area is never left on the
   * list when the pin cannot be made.
   */
  title: titleSchema.optional(),
});
export type PinListInput = z.input<typeof pinListInputSchema>;

/**
 * Pins a list inside an area, or makes it global. The area is held to what
 * `createList` asks of the area a new list is pinned to: an area, not in the
 * trash, that the actor can see. A list pinned to an area an agent cannot
 * read is hidden from that agent, so a pin never shows it the area.
 * A list marked `hidden_from_agents` (see `movePinnedLists`) loses the mark
 * when it is pinned to an area, and keeps it when it is made global, which
 * for such a list changes nothing: the user shows it to agents by pinning it.
 * Replayed from a device, an area the other device put in the trash takes
 * the pin and stays in the trash (R2, as U12 does for a new list).
 */
export function pinList(db: AtlasDb, ctx: OperationContext, input: PinListInput): List {
  const parsed = parseInput(pinListInputSchema, input);
  return mutate(db, ctx, 'list.pin', (tx) => {
    const list = requireList(tx, parsed.listId);
    if (list.kind === 'system') throw new RuleError('system_list', 'Do next cannot be pinned.');
    if (list.kind === 'period') {
      throw new RuleError('computed_list', 'A period list belongs to its period and is not pinned to an area.');
    }
    const areaId =
      parsed.areaId === null ? null : requireNode(tx.db, parsed.areaId, tx, { kind: 'area', allowTrashed: replayAllows('trashedEdits') }).id;
    return toList(
      updateRow(tx, 'lists', { id: list.id }, {
        area_id: areaId,
        // Pinned to an area, the list is as readable as that area. Made global, a list marked hidden stays so.
        ...(areaId === null ? {} : { hidden_from_agents: 0 }),
        ...(parsed.title === undefined ? {} : { title: parsed.title }),
      }),
    );
  });
}

export const listIdInputSchema = z.object({ listId: idSchema });
export type ListIdInput = z.input<typeof listIdInputSchema>;

export function archiveList(db: AtlasDb, ctx: OperationContext, input: ListIdInput): List {
  const parsed = parseInput(listIdInputSchema, input);
  return mutate(db, ctx, 'list.archive', (tx) => {
    const list = requireList(tx, parsed.listId);
    if (list.kind === 'system') throw new RuleError('system_list', 'Do next cannot be archived.');
    if (list.archivedAt !== null) throw new RuleError('is_archived', `"${list.title}" is already archived.`);
    return toList(updateRow(tx, 'lists', { id: list.id }, { archived_at: tx.now }));
  });
}

/** Brings back an archived list. The list of an archived period brings the period back with it (see `restorePeriod`). */
export function restoreList(db: AtlasDb, ctx: OperationContext, input: ListIdInput): List {
  const parsed = parseInput(listIdInputSchema, input);
  return mutate(db, ctx, 'list.restore', (tx) => {
    const list = requireList(tx, parsed.listId);
    if (list.archivedAt === null) throw new RuleError('not_archived', `"${list.title}" is not archived.`);
    if (list.periodId !== null) updateRow(tx, 'periods', { id: list.periodId }, { archived_at: null });
    return toList(updateRow(tx, 'lists', { id: list.id }, { archived_at: null }));
  });
}

export const addListEntryInputSchema = z.object({
  listId: idSchema,
  nodeId: idSchema,
  /** Withdrawn: refused, except in a replay of an operation made before that. */
  note: noteSchema.optional(),
  place: placementSchema.default('end'),
});
export type AddListEntryInput = z.input<typeof addListEntryInputSchema>;

/** Adds a pointer to a node. Adding to Do next goes through its limit. */
export function addListEntry(db: AtlasDb, ctx: OperationContext, input: AddListEntryInput): ListEntry {
  const parsed = parseInput(addListEntryInputSchema, input);
  if (parsed.note !== undefined) refuseWithdrawn('entryNote');
  return mutate(db, ctx, 'list.entry.add', (tx) => addListEntryIn(tx, parsed));
}

export const listEntryInputSchema = z.object({ listId: idSchema, nodeId: idSchema });
export type ListEntryInput = z.input<typeof listEntryInputSchema>;

function removeListEntryIn(tx: Tx, listId: string, nodeId: string): void {
  const list = requireList(tx, listId);
  requireEditableEntries(list);
  const node = requireNode(tx.db, nodeId, tx, { allowTrashed: true });
  if (!getRow(tx.db, 'list_entries', { list_id: list.id, node_id: node.id })) {
    throw new RuleError('not_listed', `"${node.title}" is not on "${list.title}".`, { listId: list.id, nodeId: node.id });
  }
  deleteRow(tx, 'list_entries', { list_id: list.id, node_id: node.id });
}

/** Removes the pointer. The node itself is untouched. */
export function removeListEntry(db: AtlasDb, ctx: OperationContext, input: ListEntryInput): void {
  const parsed = parseInput(listEntryInputSchema, input);
  mutate(db, ctx, 'list.entry.remove', (tx) => removeListEntryIn(tx, parsed.listId, parsed.nodeId));
}

export const reorderListEntryInputSchema = z.object({ listId: idSchema, nodeId: idSchema, place: placementSchema });
export type ReorderListEntryInput = z.input<typeof reorderListEntryInputSchema>;

/** Places are given by the node ids of neighboring entries. */
export function reorderListEntry(db: AtlasDb, ctx: OperationContext, input: ReorderListEntryInput): ListEntry {
  const parsed = parseInput(reorderListEntryInputSchema, input);
  return mutate(db, ctx, 'list.entry.reorder', (tx) => {
    const list = requireList(tx, parsed.listId);
    requireEditableEntries(list);
    const node = requireNode(tx.db, parsed.nodeId, tx, { allowTrashed: true });
    const key = { list_id: list.id, node_id: node.id };
    if (!getRow(tx.db, 'list_entries', key)) {
      throw new RuleError('not_listed', `"${node.title}" is not on "${list.title}".`, key);
    }
    const position = placeEntry(tx, list.id, parsed.place, node.id);
    return toListEntry(updateRow(tx, 'list_entries', key, { position }));
  });
}

export const addToDoNextInputSchema = z.object({ nodeId: idSchema, place: placementSchema.default('end') });
export type AddToDoNextInput = z.input<typeof addToDoNextInputSchema>;

/**
 * Puts a node on Do next. Refused when the list is at its limit (the
 * `do_next_limit` setting, default 5), except when sync replays an addition
 * a device already made, which is kept over the limit. A node whose window has not opened is
 * allowed and marked as pulled forward.
 */
export function addToDoNext(db: AtlasDb, ctx: OperationContext, input: AddToDoNextInput): ListEntry {
  const parsed = parseInput(addToDoNextInputSchema, input);
  return mutate(db, ctx, 'do_next.add', (tx) =>
    addListEntryIn(tx, { listId: DO_NEXT_LIST_ID, nodeId: parsed.nodeId, place: parsed.place }),
  );
}

export const removeFromDoNextInputSchema = z.object({ nodeId: idSchema });
export type RemoveFromDoNextInput = z.input<typeof removeFromDoNextInputSchema>;

export function removeFromDoNext(db: AtlasDb, ctx: OperationContext, input: RemoveFromDoNextInput): void {
  const parsed = parseInput(removeFromDoNextInputSchema, input);
  mutate(db, ctx, 'do_next.remove', (tx) => removeListEntryIn(tx, DO_NEXT_LIST_ID, parsed.nodeId));
}

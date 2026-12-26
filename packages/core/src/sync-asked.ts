import { resolveClock } from './clock.js';
import { DO_NEXT_LIST_ID } from './database.js';
import { PENDING_SEQ_BASE, TRASHED_THOUGHT, getRow, isTableName, keyOf, selectRow, selectRows, type AtlasDb } from './events.js';
import type { OperationName } from './operations.js';
import { RESERVED_FIELD_KEYS, resolveNodeId } from './rows.js';
import type { ParsedInput } from './sync-text.js';
import { windowColumns, type WindowInput } from './time.js';
import type { JsonObject, Row } from './types.js';

/**
 * Whether what a dropped operation asked for is so all the same: the other
 * device did it first, or the thing it meant to be rid of is already gone.
 * A device asks this once the server has dropped the operation and its
 * effect is out of the copy, to tell a drop that lost nothing from one the
 * user would notice (`alreadyAsAsked` in sync-policy.ts, sync/dropped.ts).
 *
 * One entry for each operation in the registry (the compiler holds the keys
 * to it, and a test checks the same), and each is one of three things:
 *
 * - `'policy'`: the check the server itself makes before it drops the
 *   operation as a duplicate (the `already` of its entry in `RULES`).
 * - a check of the copy's rows, for an operation the server drops with a
 *   plain refusal. It reads the state asked for, never how it came about,
 *   and none of the refusal's details, which do not reach the device.
 * - `never`, with the reason: no state of the copy says the operation lost
 *   nothing, so its drop is always recorded.
 *
 * When in doubt a check says no: a record too many is a line the user can
 * skip, and a record missing is a change that vanished without a word.
 */

/** What a check reads: the copy with the server's state in it, and what was asked. */
export interface Asked<N extends OperationName> {
  readonly db: AtlasDb;
  /** When the operation was made. */
  readonly now: Date | undefined;
  readonly input: ParsedInput<N>;
}

export type AsAsked<N extends OperationName> = 'policy' | { readonly never: string } | ((asked: Asked<N>) => boolean);

/** The node an id leads to after merges, or the id itself when there is no such node. */
export function resolved(db: AtlasDb, id: string): string {
  try {
    return resolveNodeId(db, id);
  } catch {
    return id;
  }
}

/** The node's own stored row, not following merges: what an operation on its structure or text asked to change. */
const own = (db: AtlasDb, id: string): Row | undefined => getRow(db, 'nodes', { id });
/** The row an operation that follows merges writes: dates, status, links, list entries. */
const followed = (db: AtlasDb, id: string): Row | undefined => getRow(db, 'nodes', { id: resolved(db, id) });

/**
 * Gone for good, as a node or as the step it may have become. One whose
 * creation the server sent to the Inbox is not: the thought standing in for
 * it has its id, and is still there to be dealt with.
 */
function gone(db: AtlasDb, id: string): boolean {
  return own(db, id) === undefined && getRow(db, 'steps', { id }) === undefined && getRow(db, 'thoughts', { id }) === undefined;
}

function fieldsOf(row: Row): JsonObject {
  return JSON.parse(String(row['fields'] ?? '{}')) as JsonObject;
}

/** Every key asked for holds the value asked for; a key asked to go (null) is not there. */
function fieldsHold(stored: JsonObject, asked: JsonObject): boolean {
  return Object.entries(asked).every(([key, value]) =>
    value === null ? !Object.hasOwn(stored, key) : Object.hasOwn(stored, key) && JSON.stringify(stored[key]) === JSON.stringify(value),
  );
}

function windowIs(db: AtlasDb, row: Row | undefined, window: WindowInput): boolean {
  if (row === undefined) return false;
  const asked = windowColumns(window, window.kind === 'relative' ? resolved(db, window.nodeId) : null);
  return Object.entries(asked).every(([column, value]) => (row[column] ?? null) === value);
}

function listed(db: AtlasDb, listId: string, nodeId: string): boolean {
  return getRow(db, 'list_entries', { list_id: listId, node_id: resolved(db, nodeId) }) !== undefined;
}

/** The link is there, with the label typed for it when one was. */
function linked(db: AtlasDb, from: string, toKind: string, toRef: string, label: string | undefined): boolean {
  const row = selectRow(db, `SELECT label FROM links WHERE from_node = :from AND to_kind = :kind AND to_ref = :ref`, {
    from: resolved(db, from),
    kind: toKind,
    ref: toKind === 'node' || toKind === 'person' ? resolved(db, toRef) : toRef,
  });
  return row !== undefined && (label === undefined || row['label'] === label);
}

/**
 * Whether everything an operation changed is as it was before it: undone on
 * the other device too, or never applied by the server at all. A thought
 * whose capture was undone is in the trash, not removed, as undo itself does.
 */
function takenBack(db: AtlasDb, opId: string): boolean {
  const events = selectRows(db, `SELECT entity, before, after FROM events WHERE op_id = :op AND seq < :pending ORDER BY seq`, {
    op: opId,
    pending: PENDING_SEQ_BASE,
  });
  const things = new Map<string, { table: string; before: Row | null; after: Row | null }>();
  for (const event of events) {
    const table = String(event['entity']);
    if (!isTableName(table)) return false;
    const parse = (value: unknown): Row | null => (typeof value === 'string' ? (JSON.parse(value) as Row) : null);
    const before = parse(event['before']);
    const after = parse(event['after']);
    const row = after ?? before;
    if (row === null) return false;
    const key = JSON.stringify([table, keyOf(table, row)]);
    const seen = things.get(key);
    things.set(key, { table, before: seen === undefined ? before : seen.before, after });
  }
  for (const { table, before, after } of things.values()) {
    const row = before ?? after;
    if (row === null || !isTableName(table)) continue;
    const now = getRow(db, table, keyOf(table, row));
    if (before === null) {
      if (now === undefined) continue;
      if (table === 'thoughts' && now['status'] === TRASHED_THOUGHT && now['node_id'] === null) continue;
      return false;
    }
    if (now === undefined) return false;
    for (const column of Object.keys(before)) {
      if (column === 'updated_at' || (after !== null && before[column] === after[column])) continue;
      if (now[column] !== before[column]) return false;
    }
  }
  return true;
}

const NEW = 'It made something new. If the server did not make it, it is lost, whatever else is there.';
const PLACED = 'It asked for a place among neighbors. What order they are in now does not say whether that was granted.';

export const asAskedOf: { readonly [N in OperationName]: AsAsked<N> } = {
  // Capture
  captureThought: { never: NEW },
  editThought: ({ db, input }) => getRow(db, 'thoughts', { id: input.thoughtId })?.['text'] === input.text,
  resolveAsSame: 'policy',
  resolveAsPart: { never: 'It made a step or a note, which another resolution of the same thought did not.' },
  resolveAsRelated: { never: NEW },
  resolveAsNew: { never: NEW },
  trashThought: 'policy',
  setThoughtPrivacy: ({ db, input }) => {
    const row = getRow(db, 'thoughts', { id: input.thoughtId });
    return row !== undefined && row['privacy'] === input.privacy;
  },
  returnThoughtToInbox: 'policy',
  scrubThought: { never: 'It names copies in other places too. A scrub that did not run is always worth saying.' },
  doAgain: { never: NEW },
  // Tree
  createArea: { never: NEW },
  createTopic: { never: NEW },
  createItem: { never: NEW },
  renameNode: ({ db, input }) => own(db, input.nodeId)?.['title'] === input.title,
  editNode: ({ db, input }) => {
    const row = own(db, input.nodeId);
    return (
      row !== undefined &&
      (input.body === undefined || row['body'] === (input.body === '' ? null : input.body)) &&
      (input.fields === undefined || fieldsHold(fieldsOf(row), input.fields)) &&
      (input.defaultType === undefined || row['default_type'] === input.defaultType) &&
      (input.areaKind === undefined || row['area_kind'] === input.areaKind) &&
      (input.privacy === undefined || row['privacy'] === input.privacy)
    );
  },
  setAreaState: ({ db, input }) => own(db, input.areaId)?.['area_state'] === input.areaState,
  setProject: ({ db, input }) => own(db, input.topicId)?.['is_project'] === (input.isProject ? 1 : 0),
  moveNode: ({ db, input }) => {
    const row = own(db, input.nodeId);
    return row !== undefined && row['merged_into'] === null && row['parent_id'] === resolved(db, input.parentId);
  },
  reorderNode: { never: PLACED },
  changeItemType: ({ db, input }) => {
    const row = own(db, input.itemId);
    if (row === undefined || row['item_type'] !== input.itemType) return false;
    const { fields } = input;
    if (fields === undefined) return true;
    // Fields given with a type replace the old ones, so one left over is not what was asked.
    const stored = fieldsOf(row);
    return fieldsHold(stored, fields) && Object.keys(stored).every((key) => Object.hasOwn(fields, key) || RESERVED_FIELD_KEYS.includes(key));
  },
  promoteItem: ({ db, input }) => own(db, input.itemId)?.['kind'] === 'topic',
  demoteTopic: ({ db, input }) => {
    const row = own(db, input.topicId);
    return (
      row?.['kind'] === 'item' &&
      (input.intoTopicId === undefined || row['parent_id'] === resolved(db, input.intoTopicId)) &&
      (input.itemType === undefined || row['item_type'] === input.itemType)
    );
  },
  promoteTopic: ({ db, input }) => {
    const row = own(db, input.topicId);
    return (
      row?.['kind'] === 'area' &&
      (input.areaKind === undefined || row['area_kind'] === input.areaKind) &&
      (input.areaState === undefined || row['area_state'] === input.areaState)
    );
  },
  demoteArea: ({ db, input }) => {
    const row = own(db, input.areaId);
    return row?.['kind'] === 'topic' && (input.intoAreaId === undefined || row['parent_id'] === resolved(db, input.intoAreaId));
  },
  // The one named to go did go, into the one named to stay or whatever that one went into. The other way round is another result.
  mergeNodes: ({ db, input }) =>
    own(db, input.loserId)?.['merged_into'] != null && resolved(db, input.loserId) === resolved(db, input.survivorId),
  archiveNode: 'policy',
  restoreNode: 'policy',
  // Removed for good is more than the trash asks for.
  trashNode: ({ db, input }) => gone(db, input.nodeId) || own(db, input.nodeId)?.['trashed_at'] != null,
  emptyTrash: ({ db, input }) => {
    if (input.nodeIds === undefined && input.stepIds === undefined && input.thoughtIds === undefined) {
      const left = `SELECT 1 AS found FROM nodes WHERE trashed_at IS NOT NULL UNION ALL SELECT 1 FROM steps WHERE removed_at IS NOT NULL
        UNION ALL SELECT 1 FROM thoughts WHERE status = '${TRASHED_THOUGHT}' LIMIT 1`;
      return selectRow(db, left) === undefined;
    }
    return [...(input.nodeIds ?? []), ...(input.stepIds ?? []), ...(input.thoughtIds ?? [])].every((id) => gone(db, id));
  },
  // Steps
  addStep: { never: NEW },
  editStep: ({ db, input }) => getRow(db, 'steps', { id: input.stepId })?.['title'] === input.title,
  tickStep: ({ db, input }) => {
    const row = getRow(db, 'steps', { id: input.stepId });
    return row !== undefined && (row['done_at'] !== null) === input.done;
  },
  reorderStep: { never: PLACED },
  removeStep: ({ db, input }) => gone(db, input.stepId) || getRow(db, 'steps', { id: input.stepId })?.['removed_at'] != null,
  restoreStep: 'policy',
  // Doing
  markDone: 'policy',
  reopen: 'policy',
  logRoutine: { never: 'Each time it was done is a line of its own in the log.' },
  setWaiting: ({ db, input }) => {
    const row = followed(db, input.nodeId);
    return row?.['status'] === 'waiting' && fieldsOf(row)['waitingOn'] === input.waitingOn;
  },
  // Time
  setWindow: ({ db, input }) => windowIs(db, followed(db, input.nodeId), input.window),
  clearWindow: ({ db, input }) => followed(db, input.nodeId)?.['window_kind'] === null,
  setDeadline: ({ db, input }) => followed(db, input.nodeId)?.['deadline'] === input.deadline,
  clearDeadline: ({ db, input }) => followed(db, input.nodeId)?.['deadline'] === null,
  createPeriod: { never: NEW },
  editPeriod: ({ db, input }) => {
    const row = getRow(db, 'periods', { id: input.periodId });
    return (
      row !== undefined &&
      (input.title === undefined || row['title'] === input.title) &&
      (input.startDate === undefined || row['start_date'] === input.startDate) &&
      (input.endDate === undefined || row['end_date'] === input.endDate)
    );
  },
  archivePeriod: 'policy',
  restorePeriod: 'policy',
  carryPeriod: ({ db, input }) =>
    input.nodeIds !== undefined
      ? input.nodeIds.every((id) => own(db, id)?.['period_id'] === input.toPeriodId)
      : selectRow(
          db,
          `SELECT 1 AS found FROM node_view v WHERE v.period_id = :period AND v.status IN ('open', 'waiting')
             AND v.is_archived = 0 AND v.is_trashed = 0 AND v.merged_into IS NULL LIMIT 1`,
          { period: input.fromPeriodId },
        ) === undefined,
  resolveSlip: ({ db, now, input }) => {
    const { decision } = input;
    const row = followed(db, input.nodeId);
    switch (decision.kind) {
      case 'archive':
        return row?.['archived_at'] != null;
      case 'someday':
        return windowIs(db, row, { kind: 'someday' });
      case 'new_window':
        return windowIs(db, row, decision.window);
      case 'do_now':
        return windowIs(db, row, { kind: 'day', date: resolveClock(db, now).today }) && listed(db, DO_NEXT_LIST_ID, input.nodeId);
    }
  },
  // Lists
  createList: { never: NEW },
  renameList: ({ db, input }) => getRow(db, 'lists', { id: input.listId })?.['title'] === input.title,
  // The pin follows a merge of the area, as the operation does.
  pinList: ({ db, input }) => {
    const row = getRow(db, 'lists', { id: input.listId });
    return (
      row !== undefined &&
      (row['area_id'] ?? null) === (input.areaId === null ? null : resolved(db, input.areaId)) &&
      // Made global, a list is one anyone reads. One marked hidden from agents is not that, though it has no pin.
      !(input.areaId === null && row['hidden_from_agents'] === 1) &&
      (input.title === undefined || row['title'] === input.title)
    );
  },
  archiveList: 'policy',
  restoreList: 'policy',
  addListEntry: 'policy',
  removeListEntry: ({ db, input }) => !listed(db, input.listId, input.nodeId),
  reorderListEntry: { never: PLACED },
  addToDoNext: ({ db, input }) => listed(db, DO_NEXT_LIST_ID, input.nodeId),
  removeFromDoNext: ({ db, input }) => !listed(db, DO_NEXT_LIST_ID, input.nodeId),
  // Links, files, history, settings, shorthand
  addLink: ({ db, input }) => linked(db, input.fromNode, input.toKind, input.toRef, input.label),
  linkRelated: ({ db, input }) =>
    linked(db, input.nodeId, 'node', input.otherId, input.label) && linked(db, input.otherId, 'node', input.nodeId, input.label),
  removeLink: ({ db, input }) => getRow(db, 'links', { id: input.linkId }) === undefined,
  addAttachment: { never: 'The same file added twice is two files.' },
  startBatch: { never: 'A batch is opened once, by its own id, so nothing else can have opened it.' },
  undoBatch: ({ db, input }) => {
    const row = getRow(db, 'batches', { id: input.batchId });
    return row === undefined || row['undone_at'] !== null;
  },
  undoOperation: ({ db, input }) => takenBack(db, input.opId),
  setSetting: ({ db, input }) => {
    const row = getRow(db, 'settings', { key: input.key });
    return input.value === null ? row === undefined : row?.['value'] === JSON.stringify(input.value);
  },
  addAlias: 'policy',
  removeAlias: ({ db, input }) => getRow(db, 'aliases', { term: input.term, expansion: input.expansion }) === undefined,
};

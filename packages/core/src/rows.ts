import { effectiveTimeZone } from './clock.js';
import { dateInTimeZone } from './dates.js';
import { NotFoundError, RuleError } from './errors.js';
import { TRASHED_THOUGHT, getRow, selectRow, selectRows, type AtlasDb } from './events.js';
import { NoRoomError, positionBetween } from './position.js';
import { rhythmStepOf } from './rhythm.js';
import { replayAllows } from './sync-replay.js';
import { datedOf } from './yearly.js';
import type {
  Alias,
  Attachment,
  JsonObject,
  Link,
  List,
  ListEntry,
  ListRule,
  NodeKind,
  NodeView,
  Period,
  Placement,
  Privacy,
  RoutineLogEntry,
  Row,
  Step,
  Thought,
  Viewer,
} from './types.js';

/**
 * Turning stored rows into entities, and the lookups every module shares.
 * Stored values were validated on the way in, so the mappers narrow types
 * without re-checking them.
 */

function text(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new Error(`Expected text in column ${column}.`);
  return value;
}

function textOrNull(row: Row, column: string): string | null {
  const value = row[column];
  return value === null || value === undefined ? null : String(value);
}

function integer(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number') throw new Error(`Expected a number in column ${column}.`);
  return value;
}

function jsonObject(row: Row, column: string): JsonObject {
  const value = row[column];
  return typeof value === 'string' ? (JSON.parse(value) as JsonObject) : {};
}

/**
 * A reading of the tree: what day it is, and who reads. A plain string is
 * today's date, read by the user. An agent's reading hides what it may not
 * see (see `toNodeView`, `loadNode`, and `selectNodes`). A `Tx` is one.
 */
export type ReadAt = string | { readonly today: string; readonly viewer?: Viewer | undefined };

function readerOf(at: ReadAt): { today: string; viewer: Viewer | undefined } {
  return typeof at === 'string' ? { today: at, viewer: undefined } : { today: at.today, viewer: at.viewer };
}

/**
 * `fields` keys the core writes for itself when a node changes level:
 * where it came from, and what the other level held. No caller may set or
 * change them (see `keepReservedFields`), and an agent is not shown them.
 */
export const RESERVED_FIELD_KEYS: readonly string[] = ['wasTopic', 'wasArea', 'promotedFromTopic', 'promotedFromType'];

/**
 * The fields a caller asked for, with the reserved keys kept exactly as
 * stored: a reserved key the caller leaves out stays, and one it sends must
 * equal what is stored. Refused with `invalid_input` otherwise.
 */
export function keepReservedFields(stored: JsonObject, incoming: JsonObject): JsonObject {
  const next: JsonObject = { ...incoming };
  for (const key of RESERVED_FIELD_KEYS) {
    if (Object.hasOwn(incoming, key) && JSON.stringify(incoming[key]) !== JSON.stringify(stored[key])) {
      throw new RuleError('invalid_input', `fields.${key} is kept by Atlas itself and cannot be set or changed.`, { key });
    }
    if (Object.hasOwn(stored, key)) next[key] = stored[key];
    else delete next[key];
  }
  return next;
}

/**
 * Stored fields with an edit applied key by key: each key sent replaces that
 * key, a key sent as null is deleted, and keys not sent stay as they are. So
 * two devices that edit two keys of one node both keep their edit (U13). The
 * reserved keys may be sent only as they are stored, and never deleted.
 */
export function mergeFields(stored: JsonObject, edit: JsonObject): JsonObject {
  refuseUnsafeFieldKeys(edit);
  for (const key of RESERVED_FIELD_KEYS) {
    if (Object.hasOwn(edit, key) && JSON.stringify(edit[key]) !== JSON.stringify(stored[key])) {
      throw new RuleError('invalid_input', `fields.${key} is kept by Atlas itself and cannot be set, changed, or removed.`, { key });
    }
  }
  // Built as entries, so no key can reach an object's prototype.
  const next = new Map(Object.entries(stored));
  for (const [key, value] of Object.entries(edit)) {
    if (RESERVED_FIELD_KEYS.includes(key)) continue;
    if (value === null) next.delete(key);
    else next.set(key, value);
  }
  return Object.fromEntries(next) as JsonObject;
}

/** Keys that name an object's prototype machinery rather than a field. */
export const UNSAFE_FIELD_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** Refuses a `fields` object with a key in `UNSAFE_FIELD_KEYS`, with `invalid_input`. */
export function refuseUnsafeFieldKeys(fields: unknown): void {
  if (typeof fields !== 'object' || fields === null) return;
  for (const key of UNSAFE_FIELD_KEYS) {
    if (Object.hasOwn(fields, key)) {
      throw new RuleError('invalid_input', `fields cannot use the key "${key}".`, { key });
    }
  }
}

/** Refuses the reserved keys in the fields of something new. */
export function refuseReservedFields(fields: JsonObject | undefined): void {
  for (const key of RESERVED_FIELD_KEYS) {
    if (fields !== undefined && Object.hasOwn(fields, key)) {
      throw new RuleError('invalid_input', `fields.${key} is kept by Atlas itself and cannot be set.`, { key });
    }
  }
}

/**
 * A node as an agent may see it. A relative window whose anchor is hidden
 * from the agent keeps its kind and its day count, but not the anchor or the
 * dates computed from it, so it reads as a window with no dates: never
 * slipped, never a candidate on the strength of those dates. The same holds
 * for an item that takes its window from a project topic whose dates come
 * from a hidden anchor. The reserved `fields` keys are left out.
 */
function forAgent(node: NodeView, row: Row): NodeView {
  const ownHidden = row['own_dates_hidden'] === 1;
  const topicHidden = row['topic_dates_hidden'] === 1;
  const fields = { ...node.fields };
  for (const key of RESERVED_FIELD_KEYS) delete fields[key];
  return {
    ...node,
    fields,
    ...(ownHidden ? { relativeTo: null, effectiveStart: null, effectiveEnd: null, slipped: false } : {}),
    ...(topicHidden ? { inheritedWindow: null, windowOutsideTopic: false } : {}),
  };
}

export function toNodeView(row: Row, at: ReadAt): NodeView {
  const { today, viewer } = readerOf(at);
  const node = toNodeViewFor(row, today);
  return isAgentViewer(viewer) ? forAgent(node, row) : node;
}

function toNodeViewFor(row: Row, today: string): NodeView {
  const status = textOrNull(row, 'status') as NodeView['status'];
  const effectiveEnd = textOrNull(row, 'effective_end');
  const deadline = textOrNull(row, 'deadline');
  const areaTitle = text(row, 'area_title');
  const topicTitle = textOrNull(row, 'topic_title');
  const kind = text(row, 'kind') as NodeKind;
  const title = text(row, 'title');
  const topicId = textOrNull(row, 'topic_id');
  const inheritedStart = textOrNull(row, 'inherited_start');
  const inheritedEnd = textOrNull(row, 'inherited_end');
  const itemType = textOrNull(row, 'item_type') as NodeView['itemType'];
  const fields = jsonObject(row, 'fields');
  const address = [areaTitle, topicTitle, kind === 'item' ? title : null].filter((part) => part !== null).join(' › ');
  return {
    id: text(row, 'id'),
    kind,
    parentId: textOrNull(row, 'parent_id'),
    title,
    body: textOrNull(row, 'body'),
    position: text(row, 'position'),
    areaState: textOrNull(row, 'area_state') as NodeView['areaState'],
    areaKind: textOrNull(row, 'area_kind') as NodeView['areaKind'],
    isProject: row['is_project'] === null ? null : row['is_project'] === 1,
    defaultType: textOrNull(row, 'default_type') as NodeView['defaultType'],
    itemType,
    fields,
    status,
    doneAt: textOrNull(row, 'done_at'),
    windowKind: textOrNull(row, 'window_kind') as NodeView['windowKind'],
    windowStart: textOrNull(row, 'window_start'),
    windowEnd: textOrNull(row, 'window_end'),
    periodId: textOrNull(row, 'period_id'),
    relativeTo: textOrNull(row, 'relative_to'),
    relativeDays: row['relative_days'] === null ? null : integer(row, 'relative_days'),
    deadline,
    repeatCount: integer(row, 'repeat_count'),
    slipCount: integer(row, 'slip_count'),
    privacy: textOrNull(row, 'privacy') as NodeView['privacy'],
    archivedAt: textOrNull(row, 'archived_at'),
    trashedAt: textOrNull(row, 'trashed_at'),
    mergedInto: textOrNull(row, 'merged_into'),
    createdAt: text(row, 'created_at'),
    updatedAt: text(row, 'updated_at'),
    areaId: text(row, 'area_id'),
    topicId,
    areaTitle,
    topicTitle,
    address,
    homeAreaState: text(row, 'home_area_state') as NodeView['homeAreaState'],
    isArchived: row['is_archived'] === 1,
    isTrashed: row['is_trashed'] === 1,
    effectivePrivacy: text(row, 'effective_privacy') as NodeView['effectivePrivacy'],
    effectiveStart: textOrNull(row, 'effective_start'),
    effectiveEnd,
    slipped: status === 'open' && effectiveEnd !== null && effectiveEnd < today,
    overdue: deadline !== null && deadline < today && status !== 'done' && status !== null,
    inheritedWindow:
      inheritedStart !== null && inheritedEnd !== null && topicId !== null
        ? { start: inheritedStart, end: inheritedEnd, topicId }
        : null,
    windowOutsideTopic: row['window_outside_topic'] === 1,
    lastDoneAt: textOrNull(row, 'last_done_at'),
    rhythmStep: rhythmStepOf({ itemType, fields }),
    dated: datedOf({ itemType, fields }, today),
  };
}

/**
 * What a node is read with: every column of `node_view` (aliased `v`), and
 * `last_done_at`, the latest `done_at` in a routine's log. Every row given
 * to `toNodeView` is selected with this, and passed through `lastDoneOnly`.
 */
export const NODE_VIEW_SELECT = `SELECT v.*,
  CASE WHEN v.item_type = 'routine' THEN (SELECT max(r.done_at) FROM routine_log r WHERE r.item_id = v.id) END AS last_done_at
  FROM node_view v`;

/**
 * When a routine was last done: the newest `done_at` in its log. An entry for
 * a day that had not come when it was written is a slip of the hand and is
 * passed over until that day. One written on its day counts also for an
 * operation of an earlier day, which another device sends late.
 */
export function newestDone(db: AtlasDb, itemId: string, today: string): string | null {
  const { timeZone } = effectiveTimeZone(db);
  const dayOf = (at: string): string => dateInTimeZone(new Date(at), timeZone);
  // Sorts after every time.
  let before = '~';
  for (;;) {
    const row = selectRow(
      db,
      `SELECT r.done_at, (SELECT e.at FROM events e WHERE e.entity = 'routine_log' AND e.entity_id = r.id ORDER BY e.seq LIMIT 1) AS written_at
       FROM routine_log r WHERE r.item_id = :id AND r.done_at < :before ORDER BY r.done_at DESC, r.id LIMIT 1`,
      { id: itemId, before },
    );
    if (!row) return null;
    const doneAt = text(row, 'done_at');
    const written = textOrNull(row, 'written_at');
    const day = dayOf(doneAt);
    if (day <= today || (written !== null && day <= dayOf(written))) return doneAt;
    before = doneAt;
  }
}

/** The row with `last_done_at` as `newestDone` has it. A day in UTC before today is not after today in any zone, so most rows need no look at the log. */
function lastDoneOnly(db: AtlasDb, row: Row, today: string): Row {
  const last = row['last_done_at'];
  return typeof last !== 'string' || last.slice(0, 10) < today ? row : { ...row, last_done_at: newestDone(db, text(row, 'id'), today) };
}

export function toStep(row: Row): Step {
  return {
    id: text(row, 'id'),
    itemId: text(row, 'item_id'),
    title: text(row, 'title'),
    doneAt: textOrNull(row, 'done_at'),
    position: text(row, 'position'),
    removedAt: textOrNull(row, 'removed_at'),
  };
}

/** The thought as stored. What a reader is given goes through `thoughtFor`. */
export function toThought(row: Row): Thought {
  const trashed = row['status'] === TRASHED_THOUGHT;
  return {
    id: text(row, 'id'),
    text: text(row, 'text'),
    capturedAt: text(row, 'captured_at'),
    device: textOrNull(row, 'device'),
    source: text(row, 'source') as Thought['source'],
    status: trashed ? 'trashed' : (text(row, 'status') as Thought['status']),
    resolution: trashed ? null : (textOrNull(row, 'resolution') as Thought['resolution']),
    nodeId: textOrNull(row, 'node_id'),
    stepId: textOrNull(row, 'step_id'),
    privacy: textOrNull(row, 'privacy') as Thought['privacy'],
    note: textOrNull(row, 'note'),
    noteAbout: textOrNull(row, 'note_about'),
  };
}

export function toPeriod(row: Row): Period {
  return {
    id: text(row, 'id'),
    title: text(row, 'title'),
    startDate: text(row, 'start_date'),
    endDate: text(row, 'end_date'),
    archivedAt: textOrNull(row, 'archived_at'),
  };
}

export function toRoutineLogEntry(row: Row): RoutineLogEntry {
  return { id: text(row, 'id'), itemId: text(row, 'item_id'), doneAt: text(row, 'done_at') };
}

export function toList(row: Row): List {
  const rule = row['rule'];
  return {
    id: text(row, 'id'),
    title: text(row, 'title'),
    kind: text(row, 'kind') as List['kind'],
    rule: typeof rule === 'string' ? (JSON.parse(rule) as ListRule) : null,
    areaId: textOrNull(row, 'area_id'),
    periodId: textOrNull(row, 'period_id'),
    settings: jsonObject(row, 'settings'),
    archivedAt: textOrNull(row, 'archived_at'),
  };
}

export function toListEntry(row: Row): ListEntry {
  return {
    listId: text(row, 'list_id'),
    nodeId: text(row, 'node_id'),
    position: text(row, 'position'),
    addedAt: text(row, 'added_at'),
    note: textOrNull(row, 'note'),
  };
}

export function toLink(row: Row): Link {
  return {
    id: text(row, 'id'),
    fromNode: text(row, 'from_node'),
    toKind: text(row, 'to_kind') as Link['toKind'],
    toRef: text(row, 'to_ref'),
    label: textOrNull(row, 'label'),
  };
}

export function toAttachment(row: Row): Attachment {
  return {
    id: text(row, 'id'),
    thoughtId: textOrNull(row, 'thought_id'),
    nodeId: textOrNull(row, 'node_id'),
    filename: text(row, 'filename'),
    mime: text(row, 'mime'),
    sha256: text(row, 'sha256'),
    path: text(row, 'path'),
  };
}

export function toAlias(row: Row): Alias {
  return { term: text(row, 'term'), expansion: text(row, 'expansion') };
}

// ---------------------------------------------------------------- lookups

/**
 * Follows `merged_into` to the surviving node, so an old address still leads
 * somewhere. Returns the id unchanged when the node was never merged.
 */
export function resolveNodeId(db: AtlasDb, nodeId: string): string {
  let current = nodeId;
  for (let hops = 0; hops < 50; hops++) {
    const row = selectRow(db, `SELECT merged_into FROM nodes WHERE id = :id`, { id: current });
    if (!row) throw new NotFoundError('node', nodeId);
    const next = row['merged_into'];
    if (typeof next !== 'string') return current;
    current = next;
  }
  throw new Error(`Merge chain too long from ${nodeId}.`);
}

/** The node's row from `node_view`, after following merges, when the reader may see it. */
function visibleNodeRow(db: AtlasDb, nodeId: string, { today, viewer }: ReturnType<typeof readerOf>): Row {
  const id = resolveNodeId(db, nodeId);
  const row = selectRow(db, `${NODE_VIEW_SELECT} WHERE v.id = :id`, { id });
  // Hidden is refused in the words used for missing, so the two cannot be told apart.
  if (!row || !allows(viewer, row['effective_privacy'] as Privacy)) throw new NotFoundError('node', nodeId);
  return lastDoneOnly(db, row, today);
}

/**
 * The node, after following merges, as the reader sees it: what reads and
 * operations hand back. Throws `not_found` when it does not exist, and, for
 * an agent's reading, when it is hidden from the agent, in the same words.
 * For an agent the view leaves out what it may not see (see `toNodeView`),
 * so it is for showing, not for deciding what to write; operations use
 * `requireNode` for that.
 */
export function loadNode(db: AtlasDb, nodeId: string, at: ReadAt): NodeView {
  return toNodeView(visibleNodeRow(db, nodeId, readerOf(at)), at);
}

export interface NodeRequirements {
  /** The node must be one of these kinds. */
  readonly kind?: NodeKind | readonly NodeKind[];
  /** Trashed nodes are refused unless this is set. */
  readonly allowTrashed?: boolean;
}

/**
 * The node with the checks most operations start with, as stored: nothing
 * is left out, so an operation can decide what to write from it. Refused
 * with `not_found` first when it is missing or hidden from the reader, so
 * the later messages, which quote its title, are only ever for a node the
 * reader may see.
 */
export function requireNode(
  db: AtlasDb,
  nodeId: string,
  at: ReadAt,
  requirements: NodeRequirements = {},
): NodeView {
  const reader = readerOf(at);
  const node = toNodeViewFor(visibleNodeRow(db, nodeId, reader), reader.today);
  const kinds = requirements.kind === undefined ? null : [requirements.kind].flat();
  if (kinds && !kinds.includes(node.kind)) {
    throw new RuleError('wrong_kind', `Expected ${kinds.join(' or ')}, but "${node.title}" is ${node.kind}.`, {
      nodeId: node.id,
      kind: node.kind,
      expected: kinds,
    });
  }
  if (node.isTrashed && !requirements.allowTrashed) {
    throw new RuleError('is_trashed', `"${node.title}" is in the trash. Restore it first.`, { nodeId: node.id });
  }
  return node;
}

export function requireRow(db: AtlasDb, table: 'steps' | 'thoughts' | 'periods' | 'lists' | 'links', id: string): Row {
  const row = getRow(db, table, { id });
  if (!row) throw new NotFoundError(table.replace(/s$/, ''), id);
  return row;
}

/**
 * Nodes from `node_view` (aliased `v`) matching a WHERE clause, as entities.
 * For an agent's reading, nodes hidden from it are left out, whatever the
 * clause says.
 */
export function selectNodes(
  db: AtlasDb,
  where: string,
  params: Record<string, string | number | null>,
  at: ReadAt,
  orderBy = 'v.position, v.id',
): NodeView[] {
  const { today, viewer } = readerOf(at);
  const visible = privacyClause(viewer);
  return selectRows(db, `${NODE_VIEW_SELECT} WHERE (${where}) AND ${visible} ORDER BY ${orderBy}`, params).map((row) =>
    toNodeView(lastDoneOnly(db, row, today), at),
  );
}

/**
 * SQL for the `seq` of the event that created a row: the order rows were
 * made in. Unlike SQLite's `rowid`, which is the order rows were inserted
 * into one file, it is the same on every copy holding the same log. Sort by
 * it, then by id, where nothing else orders rows made in the same
 * millisecond.
 */
export function creationSeq(entity: 'thoughts' | 'links' | 'attachments' | 'routine_log' | 'batches', idColumn: string): string {
  return `(SELECT min(ev.seq) FROM events ev WHERE ev.entity = '${entity}' AND ev.entity_id = ${idColumn})`;
}

// -------------------------------------------------------------- positions

interface Sibling {
  readonly id: string;
  readonly position: string;
}

/**
 * The position string for a placement among `siblings` (already ordered by
 * position, then id). `movingId` is left out of the neighbors, so placing
 * something next to itself is harmless.
 *
 * Siblings can share a position: undoing a move puts a row back at its old
 * position, which something placed there since may hold too. No string sorts
 * strictly between two equal ones, so a placement next to a member of such a
 * group goes to the edge of the whole group: after the last of them for
 * `after`, before the first of them for `before`. The new position is then
 * distinct from its neighbors, and the order (position, then id) is the same
 * on every copy.
 */
export function positionFor(
  siblings: readonly Sibling[],
  placement: Placement,
  movingId?: string,
  /** Siblings the reader may not see. Naming one is refused as if it were not there. */
  hidden: (id: string) => boolean = () => false,
): string {
  const others = siblings.filter((sibling) => sibling.id !== movingId);
  const first = others[0]?.position ?? null;
  const last = others[others.length - 1]?.position ?? null;
  if (placement === 'start') return between(null, first);
  if (placement === 'end') return between(last, null);
  const anchorId = 'before' in placement ? placement.before : placement.after;
  const index = others.findIndex((sibling) => sibling.id === anchorId);
  const anchor = others[index]?.position;
  if (anchor === undefined || hidden(anchorId)) {
    // Replayed from a device, the neighbor may have moved away on the other
    // device since. The thing still lands in the right parent, at the end, and
    // a hidden neighbor is treated exactly like a missing one (U8).
    if (replayAllows('missingPlace')) return between(last, null);
    throw new RuleError('not_found', 'The item to place next to is not among the siblings.', { anchorId });
  }
  if ('before' in placement) {
    const lower = others.slice(0, index).findLast((sibling) => sibling.position < anchor);
    return between(lower?.position ?? null, anchor);
  }
  const upper = others.slice(index + 1).find((sibling) => sibling.position > anchor);
  return between(anchor, upper?.position ?? null);
}

/**
 * A placement next to a node that was merged away on the other device, as
 * the sync path reads it: next to the node it was merged into. When that node
 * is not among the siblings, `positionFor` falls back to the end (U8).
 * Anywhere else the placement stays as given.
 */
export function followMergedAnchor(db: AtlasDb, placement: Placement): Placement {
  if (!replayAllows('missingPlace') || typeof placement === 'string') return placement;
  const anchorId = 'before' in placement ? placement.before : placement.after;
  const row = getRow(db, 'nodes', { id: anchorId });
  if (typeof row?.['merged_into'] !== 'string') return placement;
  const survivorId = resolveNodeId(db, anchorId);
  return 'before' in placement ? { before: survivorId } : { after: survivorId };
}

/**
 * `positionBetween`, with no room left refused as a rule rather than a
 * crash. Any other failure means a stored position is corrupt, and is
 * thrown as it is.
 */
function between(before: string | null, after: string | null): string {
  try {
    return positionBetween(before, after);
  } catch (error) {
    if (!(error instanceof NoRoomError)) throw error;
    throw new RuleError('constraint', 'There is no room for a position here. Move one of its neighbors and try again.', {
      before,
      after,
    });
  }
}

/** Ordered siblings under a parent (or all areas when the parent is null). */
export function nodeSiblings(db: AtlasDb, parentId: string | null): Sibling[] {
  return selectRows(
    db,
    `SELECT id, position FROM nodes WHERE parent_id IS :parent ORDER BY position, id`,
    { parent: parentId },
  ).map((row) => ({ id: text(row, 'id'), position: text(row, 'position') }));
}

// ---------------------------------------------------------------- privacy

/**
 * Whether a stored privacy value hides a thing from agents. Anything but
 * `any` or null does: old event rows can hold values no longer in use, such
 * as `local`, and those were never open to every agent.
 */
export function isHiddenPrivacy(value: unknown): boolean {
  return value !== null && value !== undefined && value !== 'any';
}

/** The stricter of two privacy values; null counts as `any`. */
export function stricterPrivacy(a: Privacy | null, b: Privacy | null): Privacy {
  return isHiddenPrivacy(a) || isHiddenPrivacy(b) ? 'none' : 'any';
}

/** Whether the viewer is an agent. No viewer is the user. */
export function isAgentViewer(viewer: Viewer | undefined): viewer is 'agent' {
  return viewer === 'agent';
}

/** Whether a viewer may read something with this effective privacy. No viewer is the user. */
export function allows(viewer: Viewer | undefined, privacy: Privacy): boolean {
  return !isAgentViewer(viewer) || privacy === 'any';
}

/** SQL test, on a `node_view` alias, for what a viewer may read. */
export function privacyClause(viewer: Viewer | undefined, alias = 'v'): string {
  return isAgentViewer(viewer) ? `${alias}.effective_privacy = 'any'` : '1';
}

/**
 * A function that tells whether a node id is hidden from the viewer: missing
 * counts as hidden, and a merged-away node is hidden when it is private itself
 * or when any node it leads to is.
 */
export function hiddenNodeTest(db: AtlasDb, viewer: Viewer | undefined): (id: string) => boolean {
  if (!isAgentViewer(viewer)) return () => false;
  return (id) => {
    let next: unknown = id;
    for (let hops = 0; typeof next === 'string' && hops < 50; hops++) {
      const row = selectRow(db, `SELECT effective_privacy, merged_into FROM node_view WHERE id = :id`, { id: next });
      if (row?.['effective_privacy'] !== 'any') return true;
      next = row['merged_into'];
    }
    return false;
  };
}

/**
 * A thought as the viewer may read it: `toThought`, and for an agent without
 * the note the server wrote on it. A note can name more places than the one id
 * in `note_about`, so whether an agent may read all of them cannot be told
 * from the row, and none is given. Every thought a read or an operation hands
 * back goes through here. An operation that adds to a note reads the row
 * itself (`requireThought`).
 */
export function thoughtFor(row: Row, viewer: Viewer | undefined): Thought {
  const thought = toThought(row);
  return isAgentViewer(viewer) ? { ...thought, note: null, noteAbout: null } : thought;
}

/**
 * A node's dates as SQL on a `node_view` alias, as the viewer may see them.
 * For an agent, dates that come from an anchor hidden from it are null (see
 * `toNodeView`), so no filter or order can act on them.
 */
export function dateColumns(viewer: Viewer | undefined, alias = 'v'): {
  readonly effectiveStart: string;
  readonly effectiveEnd: string;
  readonly inheritedStart: string;
  readonly inheritedEnd: string;
  /** Its own window, else the one it takes from its project topic. */
  readonly windowStart: string;
  readonly windowEnd: string;
} {
  const agent = isAgentViewer(viewer);
  const own = (column: string): string => (agent ? `(CASE WHEN ${alias}.own_dates_hidden = 1 THEN NULL ELSE ${alias}.${column} END)` : `${alias}.${column}`);
  const inherited = (column: string): string =>
    agent ? `(CASE WHEN ${alias}.topic_dates_hidden = 1 THEN NULL ELSE ${alias}.${column} END)` : `${alias}.${column}`;
  const effectiveStart = own('effective_start');
  const effectiveEnd = own('effective_end');
  const inheritedStart = inherited('inherited_start');
  const inheritedEnd = inherited('inherited_end');
  return {
    effectiveStart,
    effectiveEnd,
    inheritedStart,
    inheritedEnd,
    windowStart: `COALESCE(${effectiveStart}, ${inheritedStart})`,
    windowEnd: `COALESCE(${effectiveEnd}, ${inheritedEnd})`,
  };
}

/** SQL test, on a `thoughts` alias, for the thoughts whose own privacy lets the viewer in. The node one is filed under can still hide it. */
export function thoughtOwnPrivacyClause(viewer: Viewer | undefined, thought = 't'): string {
  return isAgentViewer(viewer) ? `COALESCE(${thought}.privacy, 'any') = 'any'` : '1';
}

/**
 * SQL for the node behind a document of the search index (`search_docs` as
 * `d`): the node itself, or the one a thought is filed under, or null for a
 * thought filed nowhere. Test it with `EXISTS` on `node_view`: a `LEFT JOIN`
 * to that view builds all of it for every document tested.
 */
export const NODE_OF_DOC = `(CASE d.kind WHEN 'node' THEN d.ref_id ELSE (SELECT node_id FROM thoughts WHERE id = d.ref_id) END)`;

/**
 * SQL test for the thoughts a viewer may read, on a `thoughts` alias joined
 * to `node_view` on its `node_id` (`LEFT JOIN node_view v ON v.id = t.node_id`).
 * A thought is as private as the stricter of its own value and its node's.
 */
export function thoughtPrivacyClause(viewer: Viewer | undefined, thought = 't', node = 'v'): string {
  if (!isAgentViewer(viewer)) return '1';
  return `(${thoughtOwnPrivacyClause(viewer, thought)} AND (${thought}.node_id IS NULL OR ${node}.effective_privacy = 'any'))`;
}

export function canView(node: NodeView, viewer: Viewer | undefined): boolean {
  return allows(viewer, node.effectivePrivacy);
}

/** The effective privacy of a thought: its own, made stricter by the node it is filed under. */
export function thoughtEffectivePrivacy(db: AtlasDb, thought: Thought): Privacy {
  if (thought.nodeId === null) return thought.privacy ?? 'any';
  const row = selectRow(db, `SELECT effective_privacy FROM node_view WHERE id = :id`, { id: thought.nodeId });
  const nodePrivacy = (row?.['effective_privacy'] ?? 'any') as Privacy;
  return stricterPrivacy(thought.privacy, nodePrivacy);
}

export function canViewThought(db: AtlasDb, thought: Thought, viewer: Viewer | undefined): boolean {
  if (!isAgentViewer(viewer)) return true;
  return allows(viewer, thoughtEffectivePrivacy(db, thought));
}

/**
 * The viewer an operation acts with. An `agent:` actor always reads as an
 * agent, whatever the context says; anyone else reads as the context says,
 * else as the user. A viewer can make a caller see less, never more.
 */
export function contextViewer(ctx: { actor: string; viewer?: Viewer | undefined }): Viewer {
  if (ctx.actor.startsWith('agent:')) return 'agent';
  return ctx.viewer ?? 'user';
}

/** The stricter of two viewers: `agent` when either is. */
export function stricterViewer(a: Viewer | undefined, b: Viewer | undefined): Viewer | undefined {
  if (a === 'agent' || b === 'agent') return 'agent';
  return a ?? b;
}

/** Only the person, from any of their devices, acts as `user`. */
export function isUserActor(actor: string): boolean {
  return actor === 'user';
}

/** Refuses a privacy edit from anyone but the user. */
export function requireUserForPrivacy(actor: string, what: string): void {
  if (!isUserActor(actor)) {
    throw new RuleError('forbidden', `Only the user can set or clear privacy on ${what}. An agent cannot.`, { actor });
  }
}

import { NotFoundError, RuleError } from './errors.js';
import {
  getRow,
  listBatches,
  listBatchesOptionsSchema,
  listEvents,
  listEventsForNode,
  listEventsForNodeOptionsSchema,
  listEventsInputSchema,
  parseInput,
  readNodeEvents,
  selectRow,
  type AtlasDb,
  type ListEventsInput,
} from './events.js';
import { descendantIds, placeholders } from './internal.js';
import {
  canView,
  canViewThought,
  isAgentViewer,
  isHiddenPrivacy,
  loadNode,
  privacyClause,
  resolveNodeId,
  thoughtPrivacyClause,
  toLink,
  toList,
  toStep,
  toThought,
} from './rows.js';
import { idSchema, type AtlasEvent, type Batch, type Link, type List, type ReadOptions, type Row, type Step, type Thought, type Viewer } from './types.js';

/**
 * Privacy on writes. Reads hide what a viewer may not see; these checks let
 * the API, the agent tools, and the operations themselves refuse a change to
 * it as well. Operations look up every id they are given or derive through
 * the viewer-aware lookups (`requireNode` with the transaction, and
 * `requireThought`, `requireStep`, `requireList`, `requireLink` here), and
 * call `assertCanSeeContents` when they reach what is under a node.
 *
 * A thing hidden from an agent is refused with `not_found`, in the same
 * words as a thing that does not exist, so an agent cannot tell the two
 * apart. `private` is kept for the container and dates rules, where the
 * agent already knows the thing exists and is refused for what is inside it;
 * those messages name nothing hidden.
 *
 * The user sees everything, so every check passes at once for `user` and
 * for no viewer at all.
 */

const isAgent = isAgentViewer;

/** The refusal for a hidden thing: the one for a missing thing. */
function refuse(what: string, id: string): never {
  throw new NotFoundError(what, id);
}

/** Throws `not_found` when the viewer may not read the node, as for a node that does not exist. Follows merges. */
export function assertCanSee(db: AtlasDb, viewer: Viewer | undefined, nodeId: string): void {
  if (!isAgent(viewer)) return;
  // Today's date does not affect privacy, so any date serves here.
  loadNode(db, nodeId, { today: '', viewer });
}

/**
 * Throws `not_found` when the thought is hidden from the viewer: its own
 * privacy, or that of the node it is filed under, does not let the viewer in.
 * A thought in the Inbox with no privacy of its own is open to every viewer.
 */
export function assertCanSeeThought(db: AtlasDb, viewer: Viewer | undefined, thoughtId: string): void {
  if (!isAgent(viewer)) return;
  const row = getRow(db, 'thoughts', { id: thoughtId });
  if (!row) throw new NotFoundError('thought', thoughtId);
  if (!canViewThought(db, toThought(row), viewer)) refuse('thought', thoughtId);
}

/** Throws `not_found` when the step's item is hidden from the viewer. */
export function assertCanSeeStep(db: AtlasDb, viewer: Viewer | undefined, stepId: string): void {
  if (!isAgent(viewer)) return;
  const row = getRow(db, 'steps', { id: stepId });
  if (!row) throw new NotFoundError('step', stepId);
  if (!nodeVisible(db, viewer, String(row['item_id']))) refuse('step', stepId);
}

/** Throws `not_found` when either end of the link is a node hidden from the viewer. */
export function assertCanSeeLink(db: AtlasDb, viewer: Viewer | undefined, linkId: string): void {
  if (!isAgent(viewer)) return;
  const row = getRow(db, 'links', { id: linkId });
  if (!row) throw new NotFoundError('link', linkId);
  if (linkNodeIds(row).some((nodeId) => !nodeVisible(db, viewer, nodeId))) refuse('link', linkId);
}

/**
 * Whether the viewer may see a list: it is not marked hidden from agents
 * (`lists.hidden_from_agents`, set when the private area it was pinned to
 * went, see `movePinnedLists`), it is not pinned to a hidden area, and a
 * rule list's rule does not name a hidden area, topic, or node.
 */
export function canSeeList(db: AtlasDb, viewer: Viewer | undefined, row: Row): boolean {
  if (!isAgent(viewer)) return true;
  if (listRowHidden(row)) return false;
  const list = toList(row);
  const named = [list.areaId, list.rule?.areaId, list.rule?.topicId, list.rule?.linkedTo].filter(
    (id): id is string => typeof id === 'string',
  );
  return named.every((id) => nodeVisible(db, viewer, id));
}

/** Whether a list row, as stored or as an event holds it, is marked hidden from agents. A row from before the column has no mark. */
function listRowHidden(row: Row): boolean {
  const mark = row['hidden_from_agents'];
  return mark !== undefined && mark !== null && mark !== 0;
}

/** Throws `not_found` when the list is pinned to, or its rule names, a node hidden from the viewer. */
export function assertCanSeeList(db: AtlasDb, viewer: Viewer | undefined, listId: string): void {
  if (!isAgent(viewer)) return;
  const row = getRow(db, 'lists', { id: listId });
  if (!row) throw new NotFoundError('list', listId);
  if (!canSeeList(db, viewer, row)) refuse('list', listId);
}

/**
 * Throws `not_found` when a batch holds a change the viewer may not read, so
 * an agent cannot undo (or read the summary of) work on private nodes, or
 * learn that such a batch exists.
 */
export function assertCanSeeBatch(db: AtlasDb, viewer: Viewer | undefined, batchId: string): void {
  if (!isAgent(viewer)) return;
  if (!getRow(db, 'batches', { id: batchId })) throw new NotFoundError('batch', batchId);
  if (!batchVisible(db, viewer, batchId, new Map())) refuse('batch', batchId);
}

/** The same test for one operation call, identified by its `opId`. */
export function assertCanSeeOperation(db: AtlasDb, viewer: Viewer | undefined, opId: string): void {
  if (!isAgent(viewer)) return;
  assertEventsVisible(db, viewer, { opId }, 'operation', opId);
}

// ------------------------------------------------- lookups for operations

/** What an operation reads with: its transaction, or anything with a database and a viewer. */
interface Reader {
  readonly db: AtlasDb;
  readonly viewer: Viewer | undefined;
}

/** The thought, when it exists and the reader may see it; `not_found` otherwise. */
export function requireThought(reader: Reader, thoughtId: string): Thought {
  const row = getRow(reader.db, 'thoughts', { id: thoughtId });
  if (!row) throw new NotFoundError('thought', thoughtId);
  const thought = toThought(row);
  if (!canViewThought(reader.db, thought, reader.viewer)) refuse('thought', thoughtId);
  return thought;
}

/** The step, when it exists and its item is visible to the reader; `not_found` otherwise. */
export function requireStep(reader: Reader, stepId: string): Step {
  assertCanSeeStep(reader.db, reader.viewer, stepId);
  const row = getRow(reader.db, 'steps', { id: stepId });
  if (!row) throw new NotFoundError('step', stepId);
  return toStep(row);
}

/** The list, when it exists and the reader may see it (`canSeeList`); `not_found` otherwise. */
export function requireList(reader: Reader, listId: string): List {
  assertCanSeeList(reader.db, reader.viewer, listId);
  const row = getRow(reader.db, 'lists', { id: listId });
  if (!row) throw new NotFoundError('list', listId);
  return toList(row);
}

/** The link, when it exists and both its ends are visible to the reader; `not_found` otherwise. */
export function requireLink(reader: Reader, linkId: string): Link {
  assertCanSeeLink(reader.db, reader.viewer, linkId);
  const row = getRow(reader.db, 'links', { id: linkId });
  if (!row) throw new NotFoundError('link', linkId);
  return toLink(row);
}

/**
 * Throws `private` when anything under the node is hidden from the viewer:
 * a topic or item below it, or a thought filed under it or under something
 * below it. Operations that move, hide, remove, or re-level what a node holds
 * call this, so an agent cannot reach a private item through the visible
 * topic or area around it. What touches only the node's own row needs no
 * such check.
 */
export function assertCanSeeContents(db: AtlasDb, viewer: Viewer | undefined, nodeId: string): void {
  if (!isAgent(viewer)) return;
  // The node itself first: a hidden one is refused as missing, before its title is used below.
  assertCanSee(db, viewer, nodeId);
  const id = resolveNodeId(db, nodeId);
  const below = descendantIds(db, id);
  const { sql: belowSql, params: belowParams } = placeholders('d', below);
  const hiddenNode = selectRow(
    db,
    `SELECT 1 AS found FROM node_view v WHERE v.id IN (${belowSql}) AND v.merged_into IS NULL
       AND NOT (${privacyClause(viewer)}) LIMIT 1`,
    belowParams,
  );
  const { sql: allSql, params: allParams } = placeholders('n', [id, ...below]);
  const hiddenThought = selectRow(
    db,
    `SELECT 1 AS found FROM thoughts t LEFT JOIN node_view v ON v.id = t.node_id
     WHERE t.node_id IN (${allSql}) AND NOT ${thoughtPrivacyClause(viewer)} LIMIT 1`,
    allParams,
  );
  if (hiddenNode || hiddenThought) throw holdsHidden(loadNode(db, id, ''));
}

/** The container rule's refusal. It names the node the reader can see and nothing of what is hidden inside it. */
export function holdsHidden(node: { readonly id: string; readonly title: string }): RuleError {
  return new RuleError(
    'private',
    `"${node.title}" holds something this reader may not see, so it cannot make a change that reaches everything under it. The user can do it.`,
    { nodeId: node.id },
  );
}

/**
 * Throws `private` when a node hidden from the viewer takes its dates from
 * the period: scheduled to it, or an item inheriting it from its project
 * topic. Moving the period's dates would move those too.
 */
export function assertCanSeePeriodContents(db: AtlasDb, viewer: Viewer | undefined, periodId: string): void {
  if (!isAgent(viewer)) return;
  const hidden = selectRow(
    db,
    `SELECT 1 AS found FROM node_view v
     WHERE (v.period_id = :period
            OR (v.kind = 'item' AND v.window_kind IS NULL
                AND EXISTS (SELECT 1 FROM nodes p WHERE p.id = v.parent_id AND p.window_kind = 'period' AND p.period_id = :period)))
       AND v.merged_into IS NULL AND NOT (${privacyClause(viewer)}) LIMIT 1`,
    { period: periodId },
  );
  if (hidden) {
    throw new RuleError('private', 'Something this reader may not see is scheduled to this period, so its dates cannot be moved.', {
      periodId,
    });
  }
}

/** The ids a request names, by what they point at. */
export interface VisibilityRefs {
  readonly nodes?: readonly string[];
  readonly thoughts?: readonly string[];
  readonly steps?: readonly string[];
  readonly links?: readonly string[];
  readonly lists?: readonly string[];
  readonly batches?: readonly string[];
  readonly operations?: readonly string[];
}

/** Runs every check above over the ids a request names. */
export function assertCanSeeAll(db: AtlasDb, viewer: Viewer | undefined, refs: VisibilityRefs): void {
  if (!isAgent(viewer)) return;
  for (const id of refs.nodes ?? []) assertCanSee(db, viewer, id);
  for (const id of refs.thoughts ?? []) assertCanSeeThought(db, viewer, id);
  for (const id of refs.steps ?? []) assertCanSeeStep(db, viewer, id);
  for (const id of refs.links ?? []) assertCanSeeLink(db, viewer, id);
  for (const id of refs.lists ?? []) assertCanSeeList(db, viewer, id);
  for (const id of refs.batches ?? []) assertCanSeeBatch(db, viewer, id);
  for (const id of refs.operations ?? []) assertCanSeeOperation(db, viewer, id);
}

// ----------------------------------------------------------------- events

/** Whether a node exists and the viewer may read it. A removed node is hidden from agents. */
function nodeVisible(db: AtlasDb, viewer: Viewer, nodeId: string): boolean {
  try {
    return canView(loadNode(db, nodeId, { today: '', viewer }), viewer);
  } catch (error) {
    if (error instanceof NotFoundError) return false;
    throw error;
  }
}

/** Whether a thought exists and the viewer may read it now. */
function thoughtVisible(db: AtlasDb, viewer: Viewer, thoughtId: string): boolean {
  const row = getRow(db, 'thoughts', { id: thoughtId });
  return row !== undefined && canViewThought(db, toThought(row), viewer);
}

function linkNodeIds(row: Row): string[] {
  const ids = [String(row['from_node'])];
  if (row['to_kind'] === 'node' || row['to_kind'] === 'person') ids.push(String(row['to_ref']));
  return ids;
}

/**
 * Whether the viewer may read history about a node. A node that exists is
 * judged as it is now. A node that no longer exists (an item that became a
 * step when its topic was demoted, a node whose creation was undone, a node
 * removed by emptying the trash) is judged by its last stored row, the
 * `before` of the event that removed it: hidden when its own privacy was
 * `none`, or when the parent it had is hidden now (judged the same way if
 * that parent is gone too). A node with no record at all is hidden.
 */
function nodeVisibleInHistory(db: AtlasDb, viewer: Viewer, nodeId: string, cache: Map<string, boolean>, depth = 0): boolean {
  const key = `n:${nodeId}`;
  const known = cache.get(key);
  if (known !== undefined) return known;
  let visible: boolean;
  if (getRow(db, 'nodes', { id: nodeId })) {
    visible = nodeVisible(db, viewer, nodeId);
  } else {
    const last = lastRowOfRemovedNode(db, nodeId);
    // An area sits under nothing; a topic and an item sit at most two levels down.
    visible = last !== null && depth < 3 && snapshotVisible(db, viewer, last, cache, depth);
  }
  cache.set(key, visible);
  return visible;
}

/** The row a node held when it was last removed, or null when no event removed it. */
function lastRowOfRemovedNode(db: AtlasDb, nodeId: string): Row | null {
  const row = selectRow(
    db,
    `SELECT before FROM events WHERE entity = 'nodes' AND entity_id = :id AND after IS NULL ORDER BY seq DESC LIMIT 1`,
    { id: nodeId },
  );
  return typeof row?.['before'] === 'string' ? (JSON.parse(row['before']) as Row) : null;
}

/**
 * Whether a stored copy of a node row shows something the viewer may read:
 * its own privacy was `any` or null (an old row may hold a value no longer in
 * use, such as `local`, which counts as hidden), and the parent it named is
 * visible.
 */
function snapshotVisible(db: AtlasDb, viewer: Viewer, row: Row, cache: Map<string, boolean>, depth = 0): boolean {
  if (isHiddenPrivacy(row['privacy'])) return false;
  const parent = row['parent_id'];
  return typeof parent !== 'string' || nodeVisibleInHistory(db, viewer, parent, cache, depth + 1);
}

/** The node ids a node row's reserved `fields` name: where a re-levelled node came from. */
function reservedFieldIds(row: Row): string[] {
  const raw = row['fields'];
  if (typeof raw !== 'string') return [];
  let fields: unknown;
  try {
    fields = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof fields !== 'object' || fields === null) return [];
  const record = fields as Record<string, unknown>;
  const ids: string[] = [];
  if (typeof record['promotedFromTopic'] === 'string') ids.push(record['promotedFromTopic']);
  const wasTopic = record['wasTopic'];
  if (typeof wasTopic === 'object' && wasTopic !== null && typeof (wasTopic as Record<string, unknown>)['areaId'] === 'string') {
    ids.push(String((wasTopic as Record<string, unknown>)['areaId']));
  }
  return ids;
}

/** The node ids a list row names: the area it is pinned to and the nodes its rule names. */
function listRowNodeIds(row: Row): string[] {
  const ids = typeof row['area_id'] === 'string' ? [row['area_id']] : [];
  const rule = row['rule'];
  if (typeof rule === 'string') {
    try {
      const parsed = JSON.parse(rule) as Record<string, unknown>;
      for (const key of ['areaId', 'topicId', 'linkedTo']) if (typeof parsed[key] === 'string') ids.push(String(parsed[key]));
    } catch {
      // A rule that does not parse names nothing.
    }
  }
  return ids;
}

/**
 * What an event belongs to, before and after the change: the nodes and
 * thoughts it shows, and the lists and batches it is about. Each entity is
 * judged by the read rule for it:
 *
 * - `nodes`: the node, the anchor its relative window names, and the nodes
 *   its reserved `fields` name (an event that shows one shows the other).
 * - `steps`, `routine_log`: the item.
 * - `thoughts`: the thought, and every node it was or is filed under.
 * - `attachments`: the node and the thought.
 * - `links`: both ends, when the far end is a node.
 * - `lists`: what `canSeeList` reads, from both rows: the mark that hides
 *   the list from agents, the pinned area, and the nodes the rule names.
 * - `list_entries`: the list (as above) and the node.
 * - `batches`: the whole batch, so a summary is read only by those who may
 *   read every change in it.
 * - `periods`, `settings`, `aliases`: open to every reader, as their reads are.
 * - `devices`, and any table this code does not know: hidden.
 */
function eventSubjects(
  db: AtlasDb,
  event: AtlasEvent,
): { nodes: string[]; thoughts: string[]; lists: string[]; batches: string[]; hidden: boolean } {
  const rows = [event.before, event.after].filter((row): row is Row => row !== null);
  const column = (name: string): string[] =>
    rows.flatMap((row) => (typeof row[name] === 'string' ? [String(row[name])] : []));
  const none = { nodes: [], thoughts: [], lists: [], batches: [], hidden: false };
  switch (event.entity) {
    case 'nodes':
      return { ...none, nodes: [event.entityId, ...column('relative_to'), ...rows.flatMap(reservedFieldIds)] };
    case 'steps':
    case 'routine_log':
      return { ...none, nodes: column('item_id') };
    case 'thoughts': {
      // A thought filed under a private node hides its earlier events too.
      const current = getRow(db, 'thoughts', { id: event.entityId });
      const now = current && typeof current['node_id'] === 'string' ? [current['node_id']] : [];
      return { ...none, nodes: [...column('node_id'), ...now], thoughts: [event.entityId] };
    }
    case 'attachments':
      return { ...none, nodes: column('node_id'), thoughts: column('thought_id') };
    case 'list_entries':
      return { ...none, nodes: column('node_id'), lists: column('list_id') };
    case 'links':
      return { ...none, nodes: rows.flatMap(linkNodeIds) };
    case 'lists':
      // A copy of the row from while the list was marked hidden stays hidden, whatever the list is now.
      return { ...none, nodes: rows.flatMap(listRowNodeIds), lists: [event.entityId], hidden: rows.some(listRowHidden) };
    case 'batches':
      return { ...none, batches: [event.entityId] };
    case 'periods':
    case 'settings':
    case 'aliases':
      return none;
    default:
      return { ...none, hidden: true };
  }
}

/** Whether a list exists and the viewer may see it now. */
function listVisible(db: AtlasDb, viewer: Viewer, listId: string): boolean {
  const row = getRow(db, 'lists', { id: listId });
  return row !== undefined && canSeeList(db, viewer, row);
}

/** Whether every change in a batch is one the viewer may read. Its own `batches` event is left out of the test. */
function batchVisible(db: AtlasDb, viewer: Viewer, batchId: string, cache: Map<string, boolean>): boolean {
  const key = `b:${batchId}`;
  const known = cache.get(key);
  if (known !== undefined) return known;
  // Settled as hidden while the batch is being judged, so nothing can loop.
  cache.set(key, false);
  let visible = true;
  let afterSeq = 0;
  for (;;) {
    const page = listEvents(db, { batchId, afterSeq, limit: 5000 });
    if (page.some((event) => event.entity !== 'batches' && !eventVisibleAlone(db, viewer, event, cache))) {
      visible = false;
      break;
    }
    const last = page[page.length - 1];
    if (page.length < 5000 || !last) break;
    afterSeq = last.seq;
  }
  cache.set(key, visible);
  return visible;
}

/**
 * Whether an agent may read an event. Everything it belongs to must be
 * visible (a removed node by its last row, see `nodeVisibleInHistory`), and
 * the copies of the row the event holds must not show it hidden either: a
 * node or thought row whose own privacy was anything but `any` or null, or a
 * node row under a parent that is hidden now, keeps the event hidden even
 * when the thing is visible today.
 */
function eventVisible(db: AtlasDb, viewer: Viewer, event: AtlasEvent, cache: Map<string, boolean>): boolean {
  // An event in a batch shows only when the whole batch does, so a hidden batch's id never surfaces.
  if (event.batchId !== null && !batchVisible(db, viewer, event.batchId, cache)) return false;
  return eventVisibleAlone(db, viewer, event, cache);
}

/** Whether an event is visible on its own, leaving aside the batch it belongs to. */
function eventVisibleAlone(db: AtlasDb, viewer: Viewer, event: AtlasEvent, cache: Map<string, boolean>): boolean {
  const snapshots = [event.before, event.after].filter((row): row is Row => row !== null);
  if (event.entity === 'nodes' && !snapshots.every((row) => snapshotVisible(db, viewer, row, cache))) return false;
  if (event.entity === 'thoughts' && snapshots.some((row) => isHiddenPrivacy(row['privacy']))) return false;
  const subjects = eventSubjects(db, event);
  if (subjects.hidden) return false;
  const cached = (key: string, test: () => boolean): boolean => {
    let visible = cache.get(key);
    if (visible === undefined) {
      visible = test();
      cache.set(key, visible);
    }
    return visible;
  };
  return (
    subjects.nodes.every((id) => nodeVisibleInHistory(db, viewer, id, cache)) &&
    subjects.thoughts.every((id) => cached(`t:${id}`, () => thoughtVisible(db, viewer, id))) &&
    subjects.lists.every((id) => cached(`l:${id}`, () => listVisible(db, viewer, id))) &&
    subjects.batches.every((id) => batchVisible(db, viewer, id, cache))
  );
}

function assertEventsVisible(
  db: AtlasDb,
  viewer: Viewer,
  filter: { batchId?: string; opId?: string },
  what: string,
  id: string,
): void {
  const cache = new Map<string, boolean>();
  let afterSeq = 0;
  for (;;) {
    const page = listEvents(db, { ...filter, afterSeq, limit: 5000 });
    if (page.some((event) => !eventVisible(db, viewer, event, cache))) refuse(what, id);
    const last = page[page.length - 1];
    if (page.length < 5000 || !last) return;
    afterSeq = last.seq;
  }
}

/** A copy of a thought row without the server's note on it. A row from before the columns stays as it is. */
function withoutNote(row: Row | null): Row | null {
  if (row === null) return null;
  return { ...row, ...('note' in row ? { note: null } : {}), ...('note_about' in row ? { note_about: null } : {}) };
}

/** A visible event as an agent may read it: less what a read of the thing leaves out, the note on a thought (`thoughtFor`). */
function eventForAgent<E extends AtlasEvent>(event: E): E {
  return event.entity === 'thoughts' ? { ...event, before: withoutNote(event.before), after: withoutNote(event.after) } : event;
}

/** The events among `events` the viewer may read, in the same order, each as the viewer may read it. */
export function filterVisibleEvents<E extends AtlasEvent>(db: AtlasDb, viewer: Viewer | undefined, events: readonly E[]): E[] {
  if (!isAgent(viewer)) return [...events];
  const cache = new Map<string, boolean>();
  return events.filter((event) => eventVisible(db, viewer, event, cache)).map(eventForAgent);
}

/**
 * `listEvents` for a viewer. An agent gets only the events about things it
 * may read: events about private nodes and thoughts, removed nodes, and
 * devices are left out. Hidden events are skipped over, so a page is short
 * only at the end.
 */
export function listVisibleEvents(db: AtlasDb, input: ListEventsInput = {}, options: ReadOptions = {}): AtlasEvent[] {
  const viewer = options.viewer;
  if (!isAgent(viewer)) return listEvents(db, input);
  const limit = parseInput(listEventsInputSchema, input).limit;
  const cache = new Map<string, boolean>();
  const visible: AtlasEvent[] = [];
  let afterSeq = input.afterSeq ?? 0;
  for (;;) {
    const page = listEvents(db, { ...input, afterSeq, limit });
    for (const event of page) {
      if (visible.length < limit && eventVisible(db, viewer, event, cache)) visible.push(eventForAgent(event));
    }
    const last = page[page.length - 1];
    if (visible.length >= limit || page.length < limit || !last) return visible;
    afterSeq = last.seq;
  }
}

/**
 * The history of one node for a viewer: `listEventsForNode`, refused as
 * `not_found` when the node is hidden, and without the events about hidden
 * thoughts, links to hidden nodes, and the like.
 */
export function listVisibleEventsForNode(
  db: AtlasDb,
  nodeId: string,
  input: { limit?: number } = {},
  options: ReadOptions = {},
): AtlasEvent[] {
  assertCanSee(db, options.viewer, nodeId);
  if (!isAgent(options.viewer)) return listEventsForNode(db, nodeId, input);
  // The limit counts what the agent may read: spent on hidden events, it would leave visible ones out.
  const { limit } = parseInput(listEventsForNodeOptionsSchema, input);
  return filterVisibleEvents(db, options.viewer, readNodeEvents(db, [parseInput(idSchema, nodeId)])).slice(0, limit);
}

/** The batches among `batches` the viewer may read: for an agent, those whose every change it may read. */
export function filterVisibleBatches(db: AtlasDb, viewer: Viewer | undefined, batches: readonly Batch[]): Batch[] {
  if (!isAgent(viewer)) return [...batches];
  const cache = new Map<string, boolean>();
  return batches.filter((batch) => batchVisible(db, viewer, batch.id, cache));
}

/**
 * `listBatches` for a viewer: an agent sees only the batches whose every
 * change it may read. Hidden batches are passed over, so the list is short
 * only when there are no more.
 */
export function listVisibleBatches(db: AtlasDb, input: { limit?: number } = {}, options: ReadOptions = {}): Batch[] {
  const viewer = options.viewer;
  const { limit } = parseInput(listBatchesOptionsSchema, input);
  if (!isAgent(viewer)) return listBatches(db, { limit });
  const cache = new Map<string, boolean>();
  const visible: Batch[] = [];
  for (let offset = 0; ; offset += limit) {
    const page = listBatches(db, { limit, offset });
    for (const batch of page) {
      if (visible.length < limit && batchVisible(db, viewer, batch.id, cache)) visible.push(batch);
    }
    if (visible.length >= limit || page.length < limit) return visible;
  }
}

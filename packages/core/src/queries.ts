import { z } from 'zod';
import { POSSIBLE_DUPLICATE_LABEL } from './capture.js';
import { effectiveTimeZone, resolveClock } from './clock.js';
import { addDays, dateInTimeZone, monthBounds } from './dates.js';
import { DO_NEXT_LIST_ID } from './database.js';
import { NotFoundError, RuleError } from './errors.js';
import { EVENT_COLUMNS, TRASHED_THOUGHT, getRow, nodesOfEvent, parseInput, readNodeEvents, selectRow, selectRows, thoughtInTrash, toEvent, type AtlasDb } from './events.js';
import { placeholders } from './internal.js';
import { canSeeList, filterVisibleEvents } from './privacy.js';
import {
  NODE_OF_DOC,
  canViewThought,
  creationSeq,
  dateColumns,
  loadNode,
  privacyClause,
  resolveNodeId,
  selectNodes,
  thoughtOwnPrivacyClause,
  thoughtPrivacyClause,
  thoughtFor,
  type ReadAt,
  toAlias,
  toAttachment,
  toLink,
  toList,
  toListEntry,
  toPeriod,
  toRoutineLogEntry,
  toStep,
  toThought,
} from './rows.js';
import { SCRUBBED_MARK } from './scrub.js';
import { getSetting } from './settings.js';
import { anchorDateOf } from './time.js';
import { YEARLY, daysInRange } from './yearly.js';
import {
  dateSchema,
  idSchema,
  itemTypeSchema,
  readOptionsSchema,
  type Alias,
  type AtlasEvent,
  type Attachment,
  type ItemType,
  type Link,
  type List,
  type ListEntry,
  type NodeView,
  type Period,
  type ReadOptions,
  type RoutineLogEntry,
  type Step,
  type Thought,
} from './types.js';

/**
 * Read queries. None of them writes. Each takes `{ now?, viewer? }`: `now`
 * decides what "today" is, and `viewer` hides what an agent may not read.
 *
 * "Live" below means not trashed and not merged away. "Current" means live
 * and not archived, which is what daily views show.
 */

const LIVE = `v.is_trashed = 0 AND v.merged_into IS NULL`;
const CURRENT = `${LIVE} AND v.is_archived = 0`;

interface Reading {
  readonly today: string;
  /** Today and the viewer, for `loadNode` and `selectNodes`. */
  readonly at: { readonly today: string; readonly viewer?: ReadOptions['viewer'] };
  readonly visible: string;
  /** A node's dates as SQL, as the viewer may see them. `windowStart`/`windowEnd` add what an item takes from its project topic. */
  readonly dates: ReturnType<typeof dateColumns>;
  readonly options: ReadOptions;
}

function reading(db: AtlasDb, options: ReadOptions): Reading {
  const parsed = parseInput(readOptionsSchema, options);
  const clean: ReadOptions = {
    ...(parsed.now ? { now: parsed.now } : {}),
    ...(parsed.viewer ? { viewer: parsed.viewer } : {}),
  };
  const today = resolveClock(db, parsed.now).today;
  return {
    today,
    at: { today, viewer: parsed.viewer },
    visible: privacyClause(parsed.viewer),
    dates: dateColumns(parsed.viewer),
    options: clean,
  };
}

// ------------------------------------------------------------------ areas

export interface AreaCounts {
  readonly topics: number;
  readonly items: number;
  /** Things to do that are open or waiting. */
  readonly open: number;
  readonly waiting: number;
  readonly done: number;
  readonly slipped: number;
  /**
   * Things to do, open or waiting, that have dates: a window of their own,
   * or the one an item takes from its project topic. Someday is not a date.
   * For an agent, a window counted back from something hidden is not counted.
   */
  readonly scheduled: number;
}

export interface AreaSummary {
  readonly area: NodeView;
  /** Counts leave out archived topics and items. */
  readonly counts: AreaCounts;
}

/**
 * Every area in order, with counts, for the sidebar. Archived areas are
 * included; trashed ones are not. A client shows three groups from each
 * area's own fields: archived (`archivedAt` set), else current or reference
 * by `areaState`.
 */
export function listAreas(db: AtlasDb, options: ReadOptions = {}): AreaSummary[] {
  const { today, at, visible, dates } = reading(db, options);
  const counts = new Map<string, AreaCounts>();
  for (const row of selectRows(
    db,
    `SELECT v.area_id AS area_id,
            sum(v.kind = 'topic') AS topics,
            sum(v.kind = 'item') AS items,
            sum(v.status IS 'open') AS open,
            sum(v.status IS 'waiting') AS waiting,
            sum(v.status IS 'done') AS done,
            sum(v.status IS 'open' AND ${dates.effectiveEnd} IS NOT NULL AND ${dates.effectiveEnd} < :today) AS slipped,
            sum(v.status IN ('open', 'waiting') AND ${dates.windowStart} IS NOT NULL) AS scheduled
     FROM node_view v
     WHERE v.kind <> 'area' AND ${LIVE} AND ${visible}
       AND v.archived_at IS NULL
       AND (v.kind = 'topic' OR NOT EXISTS (SELECT 1 FROM nodes t WHERE t.id = v.parent_id AND t.archived_at IS NOT NULL))
     GROUP BY v.area_id`,
    { today },
  )) {
    counts.set(String(row['area_id']), {
      topics: Number(row['topics']),
      items: Number(row['items']),
      open: Number(row['open']) + Number(row['waiting']),
      waiting: Number(row['waiting']),
      done: Number(row['done']),
      slipped: Number(row['slipped']),
      scheduled: Number(row['scheduled']),
    });
  }
  const empty: AreaCounts = { topics: 0, items: 0, open: 0, waiting: 0, done: 0, slipped: 0, scheduled: 0 };
  return selectNodes(db, `v.kind = 'area' AND ${LIVE} AND ${visible}`, {}, at).map((area) => ({
    area,
    counts: counts.get(area.id) ?? empty,
  }));
}

export interface ItemInTree {
  readonly node: NodeView;
  readonly steps: { readonly done: number; readonly total: number };
}

/** A link that starts at a node, with the node it leads to. `target` is null when it leads outside Atlas (a URL, a folder, a repo, a thread). */
export interface OutgoingLink {
  readonly link: Link;
  readonly target: NodeView | null;
}

/** A link that leads to a node, with the node it starts at. */
export interface IncomingLink {
  readonly link: Link;
  readonly source: NodeView;
}

/**
 * A node's links in both directions, oldest first. A link with an end the
 * reader may not see is left out. Two nodes linked as related have a link
 * each way, so each appears once in both lists of the other.
 */
export interface NodeLinks {
  readonly outgoing: OutgoingLink[];
  readonly incoming: IncomingLink[];
}

export interface TopicInTree {
  readonly topic: NodeView;
  /** The topic's own links, not those of its items (`getNode` gives an item's). */
  readonly links: NodeLinks;
  /** Current items in order. */
  readonly items: ItemInTree[];
  /** Archived items, for the folded row at the bottom of the topic. */
  readonly archivedItems: ItemInTree[];
  /**
   * A project topic that is not finished, with tasks that all are: worth
   * asking whether the project is finished. Archived items do not count,
   * and neither do routines. Nothing says whether the user was asked before.
   */
  readonly mayBeFinished: boolean;
}

export interface AreaTree {
  readonly area: NodeView;
  /** The area's own links. */
  readonly links: NodeLinks;
  readonly topics: TopicInTree[];
  /** Archived topics, for the folded row at the bottom of the area. */
  readonly archivedTopics: TopicInTree[];
}

/** One area with its topics and their items, in order. Trashed nodes are left out. */
export function getAreaTree(db: AtlasDb, areaId: string, options: ReadOptions = {}): AreaTree {
  const { at, visible } = reading(db, options);
  // Hidden is refused as missing, before the title is quoted below.
  const area = loadNode(db, parseInput(idSchema, areaId), at);
  if (area.kind !== 'area') throw new RuleError('wrong_kind', `"${area.title}" is ${area.kind}, not an area.`);
  if (area.isTrashed) throw new RuleError('is_trashed', `"${area.title}" is in the trash.`, { nodeId: area.id });

  const nodes = selectNodes(db, `v.area_id = :area AND v.kind <> 'area' AND ${LIVE} AND ${visible}`, { area: area.id }, at);
  const stepCounts = new Map<string, { done: number; total: number }>();
  for (const row of selectRows(
    db,
    `SELECT s.item_id AS item_id, count(*) AS total, sum(s.done_at IS NOT NULL) AS done
     FROM steps s JOIN node_view v ON v.id = s.item_id
     WHERE v.area_id = :area AND s.removed_at IS NULL AND ${visible} GROUP BY s.item_id`,
    { area: area.id },
  )) {
    stepCounts.set(String(row['item_id']), { done: Number(row['done']), total: Number(row['total']) });
  }

  const byTopic = new Map<string, TopicInTree>();
  const topics: TopicInTree[] = [];
  const archivedTopics: TopicInTree[] = [];
  for (const node of nodes) {
    if (node.kind !== 'topic') continue;
    const entry: TopicInTree = { topic: node, links: linksOf(db, node.id, at), items: [], archivedItems: [], mayBeFinished: false };
    byTopic.set(node.id, entry);
    (node.archivedAt === null ? topics : archivedTopics).push(entry);
  }
  for (const node of nodes) {
    if (node.kind !== 'item' || node.parentId === null) continue;
    const item: ItemInTree = { node, steps: stepCounts.get(node.id) ?? { done: 0, total: 0 } };
    const topic = byTopic.get(node.parentId);
    if (topic) (node.archivedAt === null ? topic.items : topic.archivedItems).push(item);
  }
  const asked = (entry: TopicInTree): TopicInTree => {
    const { topic } = entry;
    const tasks = entry.items.filter(({ node }) => node.itemType === 'task');
    return { ...entry, mayBeFinished: topic.isProject === true && topic.status !== 'done' && !topic.isArchived && tasks.length > 0 && tasks.every(({ node }) => node.status === 'done') };
  };
  return { area, links: linksOf(db, area.id, at), topics: topics.map(asked), archivedTopics };
}

/** The node another one names, or null when it is gone or the reader may not see it. Follows merges. */
function nodeOrNull(db: AtlasDb, nodeId: string, at: ReadAt): NodeView | null {
  try {
    return loadNode(db, nodeId, at);
  } catch (error) {
    if (error instanceof NotFoundError) return null;
    throw error;
  }
}

/** The links of a node of any kind, both ways, as the reader may see them. */
function linksOf(db: AtlasDb, nodeId: string, at: ReadAt): NodeLinks {
  const order = `ORDER BY ${creationSeq('links', 'l.id')}, l.id`;
  const pointsAtNode = (link: Link): boolean => link.toKind === 'node' || link.toKind === 'person';
  const outgoing = selectRows(db, `SELECT l.* FROM links l WHERE l.from_node = :id ${order}`, { id: nodeId })
    .map(toLink)
    .map((link) => ({ link, target: pointsAtNode(link) ? nodeOrNull(db, link.toRef, at) : null }))
    .filter(({ link, target }) => target !== null || !pointsAtNode(link));
  const incoming = selectRows(db, `SELECT l.* FROM links l WHERE l.to_kind IN ('node', 'person') AND l.to_ref = :id ${order}`, { id: nodeId })
    .map(toLink)
    .flatMap((link) => {
      const source = nodeOrNull(db, link.fromNode, at);
      return source === null ? [] : [{ link, source }];
    });
  return { outgoing, incoming };
}

// ------------------------------------------------------------ node detail

/** A node that was merged into the one asked for, as it was left. */
export interface MergedNode {
  /**
   * The node itself: its title, type, fields, window, and deadline are the
   * ones it had when it was merged, and are nowhere else. Its `body` was also
   * added to the survivor's. `mergedInto` names the node it went into, which
   * for a chain is another entry of the same list.
   */
  readonly node: NodeView;
  /** When it was merged, from the log. Null when the log does not say. */
  readonly mergedAt: string | null;
  /**
   * Its links, either way, the merge dropped, since the node it went into had
   * the same link or was the other end: each with its label. One with no
   * label is left out. `other` is the node at the other end now, or null when
   * the link led outside Atlas or that node is gone.
   */
  readonly droppedLinks: { readonly link: Link; readonly other: NodeView | null }[];
}

/** An event in a node's history. */
export type NodeHistoryEvent = AtlasEvent & {
  /** The node merged into this one that the event belonged to. Absent for the node's own. */
  readonly formerNodeId?: string;
};

export interface NodeDetail {
  readonly node: NodeView;
  /** Set when the id asked for was merged into this node. */
  readonly redirectedFrom: string | null;
  /** The thoughts this node came from, oldest first. */
  readonly thoughts: Thought[];
  readonly steps: Step[];
  /** Direct children: a topic's items or an area's topics. */
  readonly children: NodeView[];
  readonly links: NodeLinks;
  /** Lists this node is on. */
  readonly lists: { readonly list: List; readonly entry: ListEntry }[];
  readonly period: Period | null;
  /** For a relative window: the node it counts back from, when the reader may see it. */
  readonly anchor: NodeView | null;
  /** Every time it was done as a routine, newest first, whatever type the item has now. */
  readonly routineLog: RoutineLogEntry[];
  readonly attachments: Attachment[];
  /**
   * The nodes merged into this one, directly or through another, latest
   * merge first. One the reader may not see is left out, with every node that
   * came in through it.
   */
  readonly mergedFrom: MergedNode[];
  /**
   * Everything recorded about the node and about every node in `mergedFrom`,
   * oldest first (`listEventsForNode`, with no limit). `formerNodeId` marks
   * what belonged to a merged one.
   */
  readonly history: NodeHistoryEvent[];
}

/** The event that merged a node into the one it is merged into now. A merge can be undone and made again: the latest counts. */
function mergeOf(db: AtlasDb, node: NodeView): { at: string; opId: string } | null {
  const row = selectRow(
    db,
    `SELECT at, op_id FROM events
     WHERE entity = 'nodes' AND entity_id = :id AND json_extract(after, '$.merged_into') = :into
       AND json_extract(before, '$.merged_into') IS NOT json_extract(after, '$.merged_into')
     ORDER BY seq DESC LIMIT 1`,
    { id: node.id, into: node.mergedInto },
  );
  return row === undefined ? null : { at: String(row['at']), opId: String(row['op_id']) };
}

/** The labeled links of the merged node's that a merge dropped, read from the events the merge wrote. */
function droppedBy(db: AtlasDb, node: NodeView, opId: string, at: ReadAt, viewer: ReadOptions['viewer']): MergedNode['droppedLinks'] {
  const events = filterVisibleEvents(
    db,
    viewer,
    selectRows(
      db,
      `SELECT ${EVENT_COLUMNS} FROM events e
       WHERE e.op_id = :op AND e.after IS NULL AND e.entity = 'links'
         AND (json_extract(e.before, '$.from_node') = :id
           OR (json_extract(e.before, '$.to_kind') IN ('node', 'person') AND json_extract(e.before, '$.to_ref') = :id))
       ORDER BY e.seq`,
      { op: opId, id: node.id },
    ).map(toEvent),
  );
  const droppedLinks: { link: Link; other: NodeView | null }[] = [];
  for (const { before } of events) {
    if (before === null) continue;
    const link = toLink(before);
    // The mark sync puts on a pair is not something typed, and merging the pair is what settles it.
    if (link.label === null || link.label === SCRUBBED_MARK || link.label === POSSIBLE_DUPLICATE_LABEL) continue;
    const otherId = link.fromNode !== node.id ? link.fromNode : link.toKind === 'node' || link.toKind === 'person' ? link.toRef : null;
    droppedLinks.push({ link, other: otherId === null ? null : nodeOrNull(db, otherId, at) });
  }
  return droppedLinks;
}

function mergedInto(db: AtlasDb, nodeId: string, at: ReadAt, viewer: ReadOptions['viewer']): MergedNode[] {
  const found: MergedNode[] = [];
  const seen = new Set([nodeId]);
  for (let next = [nodeId]; next.length > 0; ) {
    // `selectNodes` leaves out what the reader may not see, and nothing is followed past it.
    const direct = next.flatMap((id) => selectNodes(db, 'v.merged_into = :id', { id }, at)).filter((node) => !seen.has(node.id));
    for (const node of direct) {
      seen.add(node.id);
      const merge = mergeOf(db, node);
      const droppedLinks = merge === null ? [] : droppedBy(db, node, merge.opId, at, viewer);
      found.push({ node, mergedAt: merge?.at ?? null, droppedLinks });
    }
    next = direct.map((node) => node.id);
  }
  return found.sort((a, b) => (b.mergedAt ?? '').localeCompare(a.mergedAt ?? '') || a.node.id.localeCompare(b.node.id));
}

/**
 * The history of a node with that of the nodes merged into it. An event that
 * belonged to one of those and not to the node itself (before or after it)
 * says which: of two, the one it went to.
 */
function historyOf(db: AtlasDb, nodeId: string, former: readonly string[]): NodeHistoryEvent[] {
  return readNodeEvents(db, [nodeId, ...former]).map((event) => {
    const nodes = nodesOfEvent(event);
    const formerNodeId = nodes.includes(nodeId) ? undefined : nodes.find((id) => former.includes(id));
    return formerNodeId === undefined ? event : { ...event, formerNodeId };
  });
}

/** One node with everything that hangs off it. Follows merges. */
export function getNode(db: AtlasDb, nodeId: string, options: ReadOptions = {}): NodeDetail {
  const { at, options: clean } = reading(db, options);
  const askedFor = parseInput(idSchema, nodeId);
  // Hidden is refused as missing.
  const node = loadNode(db, askedFor, at);
  const id = { id: node.id };
  const lists = selectRows(
    db,
    `SELECT e.* FROM list_entries e JOIN lists l ON l.id = e.list_id WHERE e.node_id = :id ORDER BY l.title, l.id`,
    id,
  ).flatMap((row) => {
    const entry = toListEntry(row);
    const list = getRow(db, 'lists', { id: entry.listId });
    if (!list) throw new NotFoundError('list', entry.listId);
    return canSeeList(db, clean.viewer, list) ? [{ list: toList(list), entry }] : [];
  });
  const period = node.periodId === null ? undefined : getRow(db, 'periods', { id: node.periodId });
  const mergedFrom = mergedInto(db, node.id, at, clean.viewer);

  return {
    node,
    redirectedFrom: node.id === askedFor ? null : askedFor,
    thoughts: selectRows(
      db,
      `SELECT t.* FROM thoughts t LEFT JOIN node_view v ON v.id = t.node_id
       WHERE t.node_id = :id AND ${thoughtPrivacyClause(clean.viewer)} ORDER BY t.captured_at, ${creationSeq('thoughts', 't.id')}, t.id`,
      id,
    ).map((row) => thoughtFor(row, clean.viewer)),
    steps: selectRows(
      db,
      `SELECT * FROM steps WHERE item_id = :id AND removed_at IS NULL ORDER BY position, id`,
      id,
    ).map(toStep),
    children: selectNodes(db, `v.parent_id = :id AND ${LIVE} AND ${privacyClause(clean.viewer)}`, id, at),
    links: linksOf(db, node.id, at),
    lists,
    period: period ? toPeriod(period) : null,
    anchor: node.relativeTo === null ? null : nodeOrNull(db, node.relativeTo, at),
    routineLog: selectRows(
      db,
      `SELECT r.* FROM routine_log r WHERE r.item_id = :id ORDER BY r.done_at DESC, ${creationSeq('routine_log', 'r.id')} DESC, r.id DESC`,
      id,
    ).map(toRoutineLogEntry),
    // An attachment that also names a thought hidden from the reader is left out with it.
    attachments: selectRows(db, `SELECT a.* FROM attachments a WHERE a.node_id = :id ORDER BY ${creationSeq('attachments', 'a.id')}, a.id`, id)
      .map(toAttachment)
      .filter((file) => file.thoughtId === null || thoughtVisibleTo(db, file.thoughtId, clean.viewer)),
    mergedFrom,
    // Only what the reader may see of the merged nodes is asked for, and each event is judged like any other.
    history: filterVisibleEvents(db, clean.viewer, historyOf(db, node.id, mergedFrom.map((entry) => entry.node.id))),
  };
}

/** Whether a thought exists and the viewer may read it. */
function thoughtVisibleTo(db: AtlasDb, thoughtId: string, viewer: ReadOptions['viewer']): boolean {
  const row = getRow(db, 'thoughts', { id: thoughtId });
  return row !== undefined && canViewThought(db, toThought(row), viewer);
}

// ------------------------------------------------------------------ inbox

/**
 * Thoughts waiting to be resolved, oldest first. A thought in the Inbox
 * belongs to no node, so only its own privacy can hide it from an agent.
 */
export function listInbox(db: AtlasDb, options: ReadOptions = {}): Thought[] {
  const { options: clean } = reading(db, options);
  return selectRows(
    db,
    `SELECT t.* FROM thoughts t LEFT JOIN node_view v ON v.id = t.node_id
     WHERE t.status = 'inbox' AND ${thoughtPrivacyClause(clean.viewer)}
     ORDER BY t.captured_at, ${creationSeq('thoughts', 't.id')}, t.id`,
  ).map((row) => thoughtFor(row, clean.viewer));
}

// ---------------------------------------------------------------- do next

/** Something that slipped this many times, the slip now open counted, is asked about: is it still worth doing? */
const SLIPS_BEFORE_ASKING = 3;

export interface DoNextView {
  readonly list: List;
  readonly limit: number;
  /**
   * How many more entries fit, counting only the entries this reader sees.
   * For an agent, hidden entries still fill the list, so adding can be
   * refused with `do_next_full` while `room` is above zero.
   */
  readonly room: number;
  /**
   * How many entries this reader sees beyond the limit: Do next goes over
   * when sync keeps additions two devices made apart (R7), or when the limit
   * is lowered below the count. Zero when it is not over. Like `room`, it
   * counts only the entries this reader sees, so it reveals no hidden ones.
   */
  readonly over: number;
  /**
   * A slipped candidate whose `slipCount + 1` is this or more gets the line
   * "Slipped 3 times. Still worth doing?". The one is the slip now open,
   * which `slipCount` counts only once it is resolved.
   */
  readonly slipsBeforeAsking: number;
  readonly entries: { readonly entry: ListEntry; readonly node: NodeView }[];
  /** What could go on the list next. Nothing here is already on it. */
  readonly candidates: {
    /** Open, and today falls inside its window, or inside the window it takes from its project topic. */
    readonly openWindows: NodeView[];
    /** Open, and the window has ended. Each asks for one decision. */
    readonly slipped: NodeView[];
    /** Came back often and still has no window, its own or its topic's. Most repeated first. */
    readonly oftenRepeated: NodeView[];
  };
}

/** Do next with its limit and the candidates to fill it from. */
export function getDoNext(db: AtlasDb, options: ReadOptions = {}): DoNextView {
  const { today, at, visible, dates } = reading(db, options);
  const listRow = getRow(db, 'lists', { id: DO_NEXT_LIST_ID });
  if (!listRow) throw new NotFoundError('list', DO_NEXT_LIST_ID);
  const limit = getSetting(db, 'do_next_limit');
  const entryRows = selectRows(db, `SELECT * FROM list_entries WHERE list_id = :list ORDER BY position, node_id`, {
    list: DO_NEXT_LIST_ID,
  });
  const entries = entryRows.flatMap((row) => {
    const entry = toListEntry(row);
    const [node] = selectNodes(db, `v.id = :id AND ${LIVE} AND ${visible}`, { id: entry.nodeId }, at);
    return node ? [{ entry, node }] : [];
  });

  const candidate = `v.status = 'open' AND ${CURRENT} AND ${visible}
    AND v.id NOT IN (SELECT node_id FROM list_entries WHERE list_id = :list)`;
  const listParam = { list: DO_NEXT_LIST_ID };
  const params = { ...listParam, today };
  const threshold = getSetting(db, 'repeat_candidate_threshold');
  return {
    list: toList(listRow),
    limit,
    // Counting hidden entries would tell an agent they exist.
    room: Math.max(0, limit - entries.length),
    over: Math.max(0, entries.length - limit),
    slipsBeforeAsking: SLIPS_BEFORE_ASKING,
    entries,
    candidates: {
      openWindows: selectNodes(
        db,
        `${candidate} AND ${dates.windowStart} <= :today AND ${dates.windowEnd} >= :today`,
        params,
        at,
        `${dates.windowEnd}, v.area_title, v.position, v.id`,
      ),
      slipped: selectNodes(
        db,
        `${candidate} AND ${dates.effectiveEnd} < :today`,
        params,
        at,
        `v.slip_count DESC, ${dates.effectiveEnd}, v.position, v.id`,
      ),
      // Tasks in reference areas are candidates only when scheduled.
      oftenRepeated: selectNodes(
        db,
        `${candidate} AND v.window_kind IS NULL AND ${dates.inheritedStart} IS NULL
         AND v.repeat_count >= :threshold AND v.home_area_state = 'current'`,
        { ...listParam, threshold },
        at,
        'v.repeat_count DESC, v.position, v.id',
      ),
    },
  };
}

/** Everything open whose window has ended, most slipped first. */
export function listSlipped(db: AtlasDb, options: ReadOptions = {}): NodeView[] {
  const { today, at, visible, dates } = reading(db, options);
  return selectNodes(
    db,
    `v.status = 'open' AND ${CURRENT} AND ${visible} AND ${dates.effectiveEnd} < :today`,
    { today },
    at,
    `v.slip_count DESC, ${dates.effectiveEnd}, v.position, v.id`,
  );
}

/**
 * Everything waiting on a person or an event (status `waiting`), current
 * only: not archived, not trashed, not merged away, and visible to the
 * viewer. Longest waiting first, by when the node last changed.
 */
export function listWaiting(db: AtlasDb, options: ReadOptions = {}): NodeView[] {
  const { at, visible } = reading(db, options);
  return selectNodes(db, `v.status = 'waiting' AND ${CURRENT} AND ${visible}`, {}, at, 'v.updated_at, v.id');
}

/**
 * Everything overdue: something to do (open or waiting, not done) whose
 * deadline is before today. Current and visible only, as above. Oldest
 * deadline first. These are the nodes whose `overdue` flag is set.
 */
export function listOverdue(db: AtlasDb, options: ReadOptions = {}): NodeView[] {
  const { today, at, visible } = reading(db, options);
  return selectNodes(
    db,
    `v.status IN ('open', 'waiting') AND v.deadline < :today AND ${CURRENT} AND ${visible}`,
    { today },
    at,
    'v.deadline, v.area_title, v.position, v.id',
  );
}

/** Current nodes that came back at least `minimum` times, most repeated first. */
export function listRepeats(db: AtlasDb, options: ReadOptions & { minimum?: number } = {}): NodeView[] {
  const { at, visible } = reading(db, { now: options.now, viewer: options.viewer });
  const minimum = parseInput(z.number().int().min(1).default(1), options.minimum);
  return selectNodes(
    db,
    `${CURRENT} AND ${visible} AND v.repeat_count >= :minimum`,
    { minimum },
    at,
    'v.repeat_count DESC, v.position, v.id',
  );
}

// --------------------------------------------------------------- timeline

export const timelineInputSchema = z
  .object({ from: dateSchema, to: dateSchema })
  .refine((range) => range.from <= range.to, 'The range ends before it starts.');
export type TimelineInput = z.input<typeof timelineInputSchema>;

export interface Timeline {
  readonly from: string;
  readonly to: string;
  readonly today: string;
  /** Periods that overlap the range, as bands along the top. */
  readonly periods: Period[];
  /**
   * Dated marks from Atlas itself: a node's deadline, and every day in the
   * range that a `date` item or a person's birthday falls on (one a year for
   * one that repeats). Archived, trashed, and hidden nodes are left out.
   */
  readonly flags: TimelineFlag[];
  /**
   * The future side: unfinished nodes whose window overlaps the range.
   * Archived nodes are left out. A node here may have `slipped` set.
   *
   * An item with no window of its own under a project topic that has one
   * is here too, with `inheritedWindow` naming the topic and its dates, so
   * the topic's bar can be drawn with those items inside it.
   */
  readonly planned: NodeView[];
  /** The past side: nodes finished in the range, archived ones included. */
  readonly finished: NodeView[];
  /** Nodes with a deadline in the range, drawn as marks. */
  readonly deadlines: NodeView[];
}

/** One dated mark on the timeline. */
export interface TimelineFlag {
  /** `deadline`: the node is due that day. `date`: a `date` item falls on it, or a person's birthday does (`itemType` is `person`). */
  readonly kind: 'deadline' | 'date';
  /** The day it falls on, which for one that repeats need not be the date stored. */
  readonly date: string;
  /** `yearly` when this is one of the days it falls on every year. A node then has a flag for each. */
  readonly repeats: 'yearly' | null;
  /** The node's own type. Null for a topic or an area. */
  readonly itemType: ItemType | null;
  readonly nodeId: string;
  readonly title: string;
  /** `Area › Topic › Item`. */
  readonly address: string;
  /** Hidden from agents (`effectivePrivacy`), so never true for one. */
  readonly private: boolean;
}

/** The stored date of a `date` item, and a person's birthday. */
const ITEM_DATE = `json_extract(v.fields, '$.date')`;
const BIRTHDAY = `json_extract(v.fields, '$.birthday')`;
/** A `date` item or a birthday that may fall between `:from` and `:to`; `daysInRange` then says on which days. */
const DATED_IN_RANGE = `(
       (v.item_type = 'date' AND ${ITEM_DATE} IS date(${ITEM_DATE}) AND ${ITEM_DATE} <= :to
        AND (${ITEM_DATE} >= :from OR json_extract(v.fields, '$.repeats') = '${YEARLY}'))
       OR (v.item_type = 'person' AND ${BIRTHDAY} IS date(${BIRTHDAY})))`;

/**
 * Deadlines, `date` items' dates, and birthdays between two dates, as flags,
 * oldest first. One that repeats has a flag for each year it falls in the
 * range. In a range of more than a hundred years, which means "from here on",
 * repeats stop after a year (`daysInRange`).
 */
export function timelineFlags(db: AtlasDb, input: TimelineInput, options: ReadOptions = {}): TimelineFlag[] {
  const range = parseInput(timelineInputSchema, input);
  const { today, at, visible } = reading(db, options);
  const params = { from: range.from, to: range.to };
  const flag = (kind: TimelineFlag['kind'], date: string, node: NodeView): TimelineFlag => ({
    kind,
    date,
    repeats: kind === 'date' ? (node.dated?.repeats ?? null) : null,
    itemType: node.itemType,
    nodeId: node.id,
    title: node.title,
    address: node.address,
    private: node.effectivePrivacy !== 'any',
  });
  const deadlines = selectNodes(
    db,
    `${CURRENT} AND ${visible} AND v.deadline BETWEEN :from AND :to`,
    params,
    at,
  ).map((node) => flag('deadline', node.deadline ?? '', node));
  const dates = selectNodes(
    db,
    `${CURRENT} AND ${visible} AND ${DATED_IN_RANGE}`,
    params,
    at,
  ).flatMap((node) => daysInRange(node, range, today).map((day) => flag('date', day, node)));
  return [...deadlines, ...dates].sort(
    (a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title) || a.nodeId.localeCompare(b.nodeId),
  );
}

/** A thing whose date a relative window can count back from. */
export interface WindowAnchor {
  readonly node: NodeView;
  /** The date the window counts back from (`anchorDateOf`). */
  readonly date: string;
  /** `deadline`: the node's deadline, which for a routine is when it is next due. `date`: a date item's own date. */
  readonly kind: 'deadline' | 'date';
}

export const windowAnchorsInputSchema = z.object({ inUse: z.boolean().default(false) });
export type WindowAnchorsInput = z.input<typeof windowAnchorsInputSchema>;

/**
 * What a relative window can count back from, soonest first: the current
 * things with a deadline, or a date item's date, after today. Before an
 * earlier date the window would be over already. A birthday is no anchor,
 * and a date item that comes round every year is one only by the date
 * stored, not by a later year's. A picker leaves out the thing the window is
 * for.
 *
 * `inUse`: instead, what the windows there are count back from now, whatever
 * the date and archived or not, for naming it beside them ("5 days before
 * Trip").
 */
export function listWindowAnchors(db: AtlasDb, input: WindowAnchorsInput = {}, options: ReadOptions = {}): WindowAnchor[] {
  const { inUse } = parseInput(windowAnchorsInputSchema, input);
  const { today, at, visible } = reading(db, options);
  const { viewer } = at;
  return selectNodes(
    db,
    inUse
      ? // What only something hidden counts back from is not given: that would tell of the hidden thing.
        `${LIVE} AND ${visible} AND v.id IN (SELECT u.relative_to FROM node_view u WHERE u.relative_to IS NOT NULL AND ${privacyClause(viewer, 'u')})`
      : `${CURRENT} AND ${visible}
         AND (v.deadline > :today OR (v.deadline IS NULL AND v.item_type = 'date' AND ${ITEM_DATE} > :today))`,
    inUse ? {} : { today },
    at,
  )
    .flatMap((node): WindowAnchor[] => {
      const date = anchorDateOf(node);
      return date === null ? [] : [{ node, date, kind: node.deadline === null ? 'date' : 'deadline' }];
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.node.title.localeCompare(b.node.title) || a.node.id.localeCompare(b.node.id));
}

/** What happened and what is planned between two dates. */
export function getTimeline(db: AtlasDb, input: TimelineInput, options: ReadOptions = {}): Timeline {
  const range = parseInput(timelineInputSchema, input);
  const { today, at, visible, dates } = reading(db, options);
  const params = { from: range.from, to: range.to };
  return {
    from: range.from,
    to: range.to,
    today,
    periods: selectRows(
      db,
      `SELECT * FROM periods WHERE start_date <= :to AND end_date >= :from ORDER BY start_date, id`,
      params,
    ).map(toPeriod),
    flags: timelineFlags(db, range, options),
    planned: selectNodes(
      db,
      `${CURRENT} AND ${visible} AND v.status IS NOT 'done'
       AND ${dates.windowStart} <= :to AND ${dates.windowEnd} >= :from`,
      params,
      at,
      `${dates.windowStart}, v.area_title, v.kind = 'item', v.position, v.id`,
    ),
    finished: selectNodes(
      db,
      `${LIVE} AND ${visible} AND v.status = 'done' AND date(v.done_at) BETWEEN :from AND :to`,
      params,
      at,
      'v.done_at, v.id',
    ),
    deadlines: selectNodes(
      db,
      `${CURRENT} AND ${visible} AND v.deadline BETWEEN :from AND :to`,
      params,
      at,
      'v.deadline, v.position, v.id',
    ),
  };
}

// ------------------------------------------------------- a timeline's months

/**
 * The month (`YYYY-MM`) a timeline lists planned work under: the month its
 * window starts in while that is ahead, this month while it is open, and the
 * month it ended in once it is over. Null when no month lists it by its
 * window: a routine's window stays off the timeline, an item that takes its
 * dates from its project is inside the project, and what is slipped, or over
 * and overdue, has a place of its own above the months.
 */
export function plannedMonthOf(
  node: Pick<NodeView, 'itemType' | 'windowKind' | 'effectiveStart' | 'effectiveEnd' | 'slipped' | 'overdue'>,
  today: string,
): string | null {
  const { effectiveStart: start, effectiveEnd: end } = node;
  if (node.itemType === 'routine' || node.windowKind === null || node.slipped || start === null || end === null) return null;
  if (end < today && node.overdue) return null;
  return (start > today ? start : end < today ? end : today).slice(0, 7);
}

/** What to ask `getTimeline` for before `timelineMonth`. It compares finishes in UTC, so a day more on each side holds every finish of the month in any zone. */
export function timelineMonthRange(month: string): { from: string; to: string } {
  const { start, end } = monthBounds(month);
  return { from: addDays(start, -1), to: end === '9999-12-31' ? end : addDays(end, 1) };
}

/** What a timeline lists under one month, each thing once. */
export interface TimelineMonth {
  /** Planned in the month (`plannedMonthOf`), then what no month lists by a window and is due, or has its date, in this one. */
  readonly left: NodeView[];
  /** Finished in the month, by the day in `timeZone`, newest first. Archived things are left out. */
  readonly finished: NodeView[];
}

/**
 * One month out of a timeline that covers `timelineMonthRange`. A dated mark
 * names its item only by id, so `dated` holds the date items and the people.
 * A deadline that has passed is overdue, which is above the months.
 */
export function timelineMonth(timeline: Timeline, month: string, timeZone: string, dated: readonly NodeView[]): TimelineMonth {
  const { today } = timeline;
  const left = new Map<string, NodeView>();
  for (const node of timeline.planned) if (plannedMonthOf(node, today) === month) left.set(node.id, node);
  const marked = new Map([...timeline.deadlines, ...dated].map((node) => [node.id, node]));
  for (const flag of timeline.flags) {
    const node = marked.get(flag.nodeId);
    if (node === undefined || flag.date.slice(0, 7) !== month || node.status === 'done' || plannedMonthOf(node, today) !== null) continue;
    if (flag.kind === 'date' || !node.overdue) left.set(node.id, node);
  }
  const finished = timeline.finished.filter(
    (node) => node.doneAt !== null && !node.isArchived && dateInTimeZone(new Date(node.doneAt), timeZone).slice(0, 7) === month,
  );
  return { left: [...left.values()], finished: finished.reverse() };
}

// -------------------------------------------------------------- due by day

/** How a thing falls on a day. In this order within one day. */
const DUE_KINDS = ['deadline', 'routine', 'date', 'window_end', 'window_start', 'overdue', 'slipped'] as const;

export interface DueEntry {
  readonly id: string;
  /**
   * `deadline`: a task or a project topic is due. `routine`: a routine's
   * deadline. `date`: a `date` item's own date, or a person's birthday
   * (`itemType` is `person`). `window_end` and
   * `window_start`: the last and the first day of its own window.
   */
  readonly kind: (typeof DUE_KINDS)[number];
  /** The node's own type. Null for a topic or an area. */
  readonly itemType: ItemType | null;
  readonly title: string;
  /** Where it lives. A topic lives in its area, so its `topicTitle` is null. */
  readonly areaTitle: string;
  readonly topicTitle: string | null;
  /** Hidden from agents (`effectivePrivacy`). */
  readonly private: boolean;
  /** Only something open slips when its window ends. Null for what is only kept. */
  readonly status: 'open' | 'waiting' | null;
}

export interface DueDays {
  /** The zone the days are counted in. */
  readonly timeZone: string;
  readonly today: string;
  /** The day before today, for a reader in a zone where that day is not over. */
  readonly from: string;
  readonly to: string;
  /** Oldest first. A day of the range that is not here has nothing. One thing may fall on a day in two ways. */
  readonly days: { readonly date: string; readonly entries: DueEntry[] }[];
  /** As of today: `listOverdue` and `listSlipped`. */
  readonly overdue: DueEntry[];
  readonly slipped: DueEntry[];
}

export const dueDaysInputSchema = z.object({
  /** How many days after today. */
  days: z.number().int().min(1).max(366).default(30),
});
export type DueDaysInput = z.input<typeof dueDaysInputSchema>;

/**
 * What falls on each of the coming days, for a client that tells of a day
 * later without asking again. Nothing done, archived, or trashed is in it. An
 * item that takes its window from its project topic is not named beside it.
 */
export function getDueDays(db: AtlasDb, input: DueDaysInput = {}, options: ReadOptions = {}): DueDays {
  const { days } = parseInput(dueDaysInputSchema, input);
  const { today, at, visible, dates, options: clean } = reading(db, options);
  const range = { from: addDays(today, -1), to: addDays(today, days) };
  const entry = (kind: DueEntry['kind'], node: NodeView): DueEntry => ({
    id: node.id,
    kind,
    itemType: node.itemType,
    title: node.title,
    areaTitle: node.areaTitle,
    topicTitle: node.kind === 'item' ? node.topicTitle : null,
    private: node.effectivePrivacy !== 'any',
    status: node.status === 'done' ? null : node.status,
  });
  const byDay = new Map<string, DueEntry[]>();
  const put = (date: string | null, kind: DueEntry['kind'], node: NodeView): void => {
    if (date === null) return;
    const there = byDay.get(date);
    if (there === undefined) byDay.set(date, [entry(kind, node)]);
    else there.push(entry(kind, node));
  };
  const between = (where: string): NodeView[] => selectNodes(db, `${CURRENT} AND ${visible} AND ${where}`, range, at);

  for (const node of between(`v.status IN ('open', 'waiting') AND v.deadline BETWEEN :from AND :to`)) {
    put(node.deadline, node.itemType === 'routine' ? 'routine' : 'deadline', node);
  }
  for (const node of between(DATED_IN_RANGE)) for (const day of daysInRange(node, range, today)) put(day, 'date', node);
  for (const node of between(`v.status IS NOT 'done' AND ${dates.effectiveEnd} BETWEEN :from AND :to`)) put(node.effectiveEnd, 'window_end', node);
  for (const node of between(`v.status IS NOT 'done' AND ${dates.effectiveStart} BETWEEN :from AND :to`)) put(node.effectiveStart, 'window_start', node);

  return {
    timeZone: effectiveTimeZone(db).timeZone,
    today,
    ...range,
    days: [...byDay]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, entries]) => ({
        date,
        entries: entries.sort((a, b) => DUE_KINDS.indexOf(a.kind) - DUE_KINDS.indexOf(b.kind) || a.title.localeCompare(b.title) || a.id.localeCompare(b.id)),
      })),
    overdue: listOverdue(db, clean).map((node) => entry('overdue', node)),
    slipped: listSlipped(db, clean).map((node) => entry('slipped', node)),
  };
}

// ------------------------------------------------------------------ lists

export interface ListViewEntry {
  readonly node: NodeView;
  /**
   * In a period list: true for an item with no window of its own that takes
   * the period from its project topic. Such an item is listed after its topic.
   */
  readonly inherited: boolean;
  /** The topic an inherited entry takes the period from. */
  readonly inheritedFrom: string | null;
  /** Left to do, finished, or archived (kept as the list's history). */
  readonly bucket: 'left' | 'finished' | 'archived';
  readonly note: string | null;
  readonly addedAt: string | null;
  /** For a topic: how many of its tasks are done. */
  readonly progress: { readonly done: number; readonly total: number } | null;
}

export interface ListView {
  readonly list: List;
  readonly entries: ListViewEntry[];
}

/** A topic's tasks, done and in all, counting only what the viewer may see. */
function topicProgress(db: AtlasDb, topicId: string, visible: string): { done: number; total: number } {
  const row = selectRow(
    db,
    `SELECT count(*) AS total, sum(v.status = 'done') AS done FROM node_view v
     WHERE v.parent_id = :id AND v.item_type = 'task'
       AND v.archived_at IS NULL AND v.trashed_at IS NULL AND v.merged_into IS NULL AND ${visible}`,
    { id: topicId },
  );
  return { done: Number(row?.['done'] ?? 0), total: Number(row?.['total'] ?? 0) };
}

/**
 * What belongs to a period, in the order its list shows it: everything
 * scheduled to the period, each project topic followed by the items that take
 * the period from it (`inheritedFrom`). The one definition of it, for the
 * period's own list and for a rule list that names the period.
 */
function periodNodes(
  db: AtlasDb,
  periodId: string | null,
  visible: string,
  at: ReadAt,
): { nodes: NodeView[]; inheritedFrom: Map<string, string> } {
  const own = selectNodes(db, `${LIVE} AND ${visible} AND v.period_id = :period`, { period: periodId }, at, 'v.area_title, v.position, v.id');
  // Items that would inherit the period: no window of their own, under a
  // project topic scheduled to it. A finished one no longer inherits, but
  // it still belongs under "Finished".
  const inherited = selectNodes(
    db,
    `${LIVE} AND ${visible} AND v.kind = 'item' AND v.window_kind IS NULL AND v.status IS NOT NULL
     AND v.topic_is_project = 1
     AND EXISTS (SELECT 1 FROM nodes p WHERE p.id = v.parent_id AND p.window_kind = 'period' AND p.period_id = :period)`,
    { period: periodId },
    at,
    'v.position, v.id',
  );
  const inheritedFrom = new Map<string, string>();
  const byTopic = new Map<string, NodeView[]>();
  for (const item of inherited) {
    if (item.parentId === null) continue;
    inheritedFrom.set(item.id, item.parentId);
    byTopic.set(item.parentId, [...(byTopic.get(item.parentId) ?? []), item]);
  }
  return { nodes: own.flatMap((node) => [node, ...(byTopic.get(node.id) ?? [])]), inheritedFrom };
}

/**
 * A list with the nodes it points at. Manual lists and Do next read their
 * entries; a rule list is everything its rule matches; a period list is
 * everything scheduled to its period, plus the items that take the period
 * from their project topic (marked `inherited`, listed after the topic).
 * Those include finished ones, so "Finished" holds what was done under the
 * topic. A rule list that names a period holds what that period's list
 * holds, narrowed by the rule's other tests. Refused as `not_found` when the list is pinned to, or its rule
 * names, a node the viewer may not see, as for a list that does not exist.
 */
export function getList(db: AtlasDb, listId: string, options: ReadOptions = {}): ListView {
  const { at, visible, options: clean } = reading(db, options);
  const row = getRow(db, 'lists', { id: parseInput(idSchema, listId) });
  // Hidden is refused as missing.
  if (!row || !canSeeList(db, clean.viewer, row)) throw new NotFoundError('list', listId);
  const list = toList(row);

  let nodes: NodeView[];
  const meta = new Map<string, ListEntry>();
  let inheritedFrom = new Map<string, string>();
  if (list.kind === 'period') {
    ({ nodes, inheritedFrom } = periodNodes(db, list.periodId, visible, at));
  } else if (list.kind === 'rule') {
    const rule = list.rule ?? {};
    // A period's things are not only items, so a rule that names one is not held to items.
    const where = [`${LIVE}`, visible, ...(rule.periodId === undefined ? [`v.kind = 'item'`] : [])];
    const params: Record<string, string> = {};
    if (rule.itemType !== undefined) {
      where.push('v.item_type = :item_type');
      params['item_type'] = rule.itemType;
    }
    if (rule.status !== undefined) {
      where.push('v.status = :status');
      params['status'] = rule.status;
    }
    // A period can hold a topic that is no project. It has no status either, and is not a thing that is kept.
    if (rule.kept) where.push(`v.kind = 'item' AND v.status IS NULL`);
    if (rule.areaId !== undefined) {
      where.push('v.area_id = :area');
      params['area'] = resolveNodeId(db, rule.areaId);
    }
    if (rule.topicId !== undefined) {
      where.push('v.topic_id = :topic');
      params['topic'] = resolveNodeId(db, rule.topicId);
    }
    if (rule.linkedTo !== undefined) {
      where.push(
        `v.id IN (SELECT from_node FROM links WHERE to_kind IN ('node', 'person') AND to_ref = :linked)`,
      );
      params['linked'] = resolveNodeId(db, rule.linkedTo);
    }
    if (rule.periodId === undefined) {
      nodes = selectNodes(db, where.join(' AND '), params, at, 'v.area_title, v.position, v.id');
    } else {
      const period = periodNodes(db, rule.periodId, visible, at);
      const { sql, params: among } = placeholders('m', period.nodes.map((node) => node.id));
      const passing = new Set(selectNodes(db, [...where, `v.id IN (${sql})`].join(' AND '), { ...params, ...among }, at).map((node) => node.id));
      nodes = period.nodes.filter((node) => passing.has(node.id));
      inheritedFrom = period.inheritedFrom;
    }
  } else {
    const entries = selectRows(db, `SELECT * FROM list_entries WHERE list_id = :list ORDER BY position, node_id`, {
      list: list.id,
    }).map(toListEntry);
    for (const entry of entries) meta.set(entry.nodeId, entry);
    const { sql, params } = placeholders('n', entries.map((entry) => entry.nodeId));
    const byId = new Map(selectNodes(db, `v.id IN (${sql}) AND ${LIVE} AND ${visible}`, params, at).map((n) => [n.id, n]));
    nodes = entries.flatMap((entry) => byId.get(entry.nodeId) ?? []);
  }

  return {
    list,
    entries: nodes.map((node) => ({
      node,
      inherited: inheritedFrom.has(node.id),
      inheritedFrom: inheritedFrom.get(node.id) ?? null,
      bucket: node.isArchived ? 'archived' : node.status === 'done' ? 'finished' : 'left',
      note: meta.get(node.id)?.note ?? null,
      addedAt: meta.get(node.id)?.addedAt ?? null,
      progress: node.kind === 'topic' ? topicProgress(db, node.id, visible) : null,
    })),
  };
}

/**
 * Every list, Do next first. Archived lists only when asked for. A viewer
 * does not get lists pinned to, or with a rule naming, a node it may not see.
 */
export function listLists(db: AtlasDb, options: { includeArchived?: boolean; viewer?: ReadOptions['viewer'] } = {}): List[] {
  return selectRows(
    db,
    `SELECT * FROM lists WHERE (:archived = 1 OR archived_at IS NULL) ORDER BY kind <> 'system', title, id`,
    { archived: options.includeArchived ? 1 : 0 },
  )
    .filter((row) => canSeeList(db, options.viewer, row))
    .map(toList);
}

// ---------------------------------------------------------------- by type

export const listByTypeInputSchema = z.object({
  itemType: itemTypeSchema,
  includeArchived: z.boolean().default(false),
  includeDone: z.boolean().default(true),
});
export type ListByTypeInput = z.input<typeof listByTypeInputSchema>;

/** Every item of one type, across the whole tree: every person, every open task. */
export function listByType(db: AtlasDb, input: ListByTypeInput, options: ReadOptions = {}): NodeView[] {
  const parsed = parseInput(listByTypeInputSchema, input);
  const { at, visible } = reading(db, options);
  return selectNodes(
    db,
    `${parsed.includeArchived ? LIVE : CURRENT} AND ${visible} AND v.item_type = :item_type
     AND (:include_done = 1 OR v.status IS NOT 'done')`,
    { item_type: parsed.itemType, include_done: parsed.includeDone ? 1 : 0 },
    at,
    'v.area_title, v.topic_title, v.position, v.id',
  );
}

// ----------------------------------------------------------------- search

export const searchInputSchema = z.object({
  query: z.string().max(1000),
  limit: z.number().int().min(1).max(200).default(30),
  /** How many of the best hits to pass over first. */
  offset: z.number().int().min(0).default(0),
  includeTrashed: z.boolean().default(false),
});
export type SearchInput = z.input<typeof searchInputSchema>;

export type SearchHit =
  | { readonly kind: 'node'; readonly node: NodeView; readonly snippet: string }
  | {
      readonly kind: 'thought';
      readonly thought: Thought;
      /** The node the thought was filed under, if any. */
      readonly node: NodeView | null;
      readonly snippet: string;
    };

/** One page of a search, and how much there is in all. */
export interface SearchPage {
  /** Best first: the hits from `offset` on, at most `limit`. */
  readonly hits: SearchHit[];
  /** How many hits there are in all. Like the hits, only what the reader may see. */
  readonly total: number;
  /** There are hits after the last one here: ask again with `offset` past it. */
  readonly hasMore: boolean;
}

/** The full-text query for what was typed, or null when it holds no word. */
function searchQuery(typed: string): string | null {
  const words = typed.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return null;
  return words.map((word, index) => `"${word}"${index === words.length - 1 ? '*' : ''}`).join(' ');
}

/**
 * SQL test, on `search_docs` as `d`, for the documents a search gives. It
 * belongs in the query itself: tested after the limit, enough hidden or
 * trashed matches would push visible ones out. A thought passes by itself and
 * by the node it is filed under; one in the Inbox has no node.
 */
function searchable(viewer: ReadOptions['viewer'], includeTrashed: boolean): string {
  return `(d.kind = 'node' OR EXISTS (
      SELECT 1 FROM thoughts t WHERE t.id = d.ref_id AND ${thoughtOwnPrivacyClause(viewer)}
        AND ${includeTrashed ? '1' : `t.status <> '${TRASHED_THOUGHT}'`}))
    AND (${NODE_OF_DOC} IS NULL OR EXISTS (
      SELECT 1 FROM node_view v WHERE v.id = ${NODE_OF_DOC} AND ${privacyClause(viewer)}
        AND ${includeTrashed ? '1' : 'v.is_trashed = 0'} AND (d.kind = 'thought' OR v.merged_into IS NULL)))`;
}

/**
 * Full-text search over node titles, node bodies, and thought text. Every
 * word must appear; the last word may be a prefix. Finished and archived
 * things are included, since search is where they stay findable. What is in
 * the trash, a thought included, is left out unless asked for. `offset`
 * reaches the hits past the first `limit`; `searchPage` also says whether
 * there are any.
 */
export function search(db: AtlasDb, input: SearchInput, options: ReadOptions = {}): SearchHit[] {
  const parsed = parseInput(searchInputSchema, input);
  const { at, options: clean } = reading(db, options);
  const query = searchQuery(parsed.query);
  if (query === null) return [];
  return selectRows(
    db,
    `SELECT d.kind AS kind, d.ref_id AS ref_id, snippet(search, -1, '[', ']', '…', 12) AS snippet
     FROM search JOIN search_docs d ON d.doc_id = search.rowid
     WHERE search MATCH :query AND ${searchable(clean.viewer, parsed.includeTrashed)}
     ORDER BY bm25(search, 4.0, 1.0), d.kind, d.ref_id LIMIT :limit OFFSET :offset`,
    { query, limit: parsed.limit, offset: parsed.offset },
  ).flatMap((row): SearchHit[] => {
    const snippet = String(row['snippet']);
    const refId = String(row['ref_id']);
    if (row['kind'] === 'node') return selectNodes(db, `v.id = :id`, { id: refId }, at).map((node) => ({ kind: 'node', node, snippet }));
    const thoughtRow = getRow(db, 'thoughts', { id: refId });
    if (!thoughtRow) return [];
    const thought = thoughtFor(thoughtRow, clean.viewer);
    return [{ kind: 'thought', thought, node: thought.nodeId === null ? null : loadNode(db, thought.nodeId, at), snippet }];
  });
}

/** `search`, with how many hits there are in all and whether any come after these. */
export function searchPage(db: AtlasDb, input: SearchInput, options: ReadOptions = {}): SearchPage {
  const parsed = parseInput(searchInputSchema, input);
  const query = searchQuery(parsed.query);
  if (query === null) return { hits: [], total: 0, hasMore: false };
  const row = selectRow(
    db,
    `SELECT count(*) AS n FROM search JOIN search_docs d ON d.doc_id = search.rowid
     WHERE search MATCH :query AND ${searchable(reading(db, options).options.viewer, parsed.includeTrashed)}`,
    { query },
  );
  const total = Number(row?.['n'] ?? 0);
  const hits = search(db, parsed, options);
  return { hits, total, hasMore: parsed.offset + hits.length < total };
}

// ------------------------------------------------------------------ small

/** How much sits under a trashed node and goes with it, as the reader may see it. */
export interface TrashContents {
  /** Topics under a trashed area. */
  readonly topics: number;
  /** Items under a trashed area or topic. */
  readonly items: number;
  /** Checklist steps, removed ones included, on a trashed item or on the items under a trashed area or topic. */
  readonly steps: number;
}

/** A node in the trash, with how much goes with it. */
export type TrashedNode = NodeView & { readonly under: TrashContents };

/**
 * The nodes in the trash: those trashed themselves, most recently trashed
 * first, not what sits under them. `listTrashedThoughts` gives the thoughts. Each carries a count of what sits under
 * it. The counts hold only what the reader may see, so they tell an agent of
 * nothing hidden: a hidden item under a visible trashed topic is not counted.
 */
export function listTrash(db: AtlasDb, options: ReadOptions = {}): TrashedNode[] {
  const { at, visible } = reading(db, options);
  const count = (sql: string, id: string): number => Number(selectRow(db, sql, { id })?.['n'] ?? 0);
  return selectNodes(db, `v.trashed_at IS NOT NULL AND ${visible}`, {}, at, 'v.trashed_at DESC, v.id').map((node) => {
    const below = `v.merged_into IS NULL AND ${visible} AND (v.parent_id = :id OR v.parent_id IN (SELECT id FROM nodes WHERE parent_id = :id))`;
    return {
      ...node,
      under: {
        topics: count(`SELECT count(*) AS n FROM node_view v WHERE v.kind = 'topic' AND ${below}`, node.id),
        items: count(`SELECT count(*) AS n FROM node_view v WHERE v.kind = 'item' AND ${below}`, node.id),
        steps: count(
          `SELECT count(*) AS n FROM steps s JOIN node_view v ON v.id = s.item_id
           WHERE v.merged_into IS NULL AND ${visible}
             AND (s.item_id = :id OR v.parent_id = :id OR v.parent_id IN (SELECT id FROM nodes WHERE parent_id = :id))`,
          node.id,
        ),
      },
    };
  });
}

/** A thought in the trash, with when it was put there. */
export type TrashedThought = Thought & { readonly trashedAt: string };

/**
 * The thoughts in the trash themselves, most recently trashed first. Each
 * can go back to the Inbox (`returnThoughtToInbox`) or be deleted for good
 * (`emptyTrash` with `thoughtIds`). A thought filed under a trashed node is
 * not listed: it goes, or comes back, with the node. Only its own privacy can
 * hide a trashed thought from an agent, as in the Inbox.
 *
 * `trashedAt` is the time of the last change that put the thought in the
 * trash, read from the log.
 */
export function listTrashedThoughts(db: AtlasDb, options: ReadOptions = {}): TrashedThought[] {
  const { options: clean } = reading(db, options);
  return selectRows(
    db,
    `SELECT t.*, COALESCE((
         SELECT e.at FROM events e
         WHERE e.entity = 'thoughts' AND e.entity_id = t.id AND e.after IS NOT NULL AND ${thoughtInTrash('e.after')}
           AND (e.before IS NULL OR NOT ${thoughtInTrash('e.before')})
         ORDER BY e.seq DESC LIMIT 1), t.captured_at) AS trashed_at
     FROM thoughts t LEFT JOIN node_view v ON v.id = t.node_id
     WHERE t.status = '${TRASHED_THOUGHT}' AND ${thoughtPrivacyClause(clean.viewer)}
     ORDER BY trashed_at DESC, t.id`,
  ).map((row) => ({ ...thoughtFor(row, clean.viewer), trashedAt: String(row['trashed_at']) }));
}

/** A removed checklist step, with the item it belongs to. */
export interface RemovedStep {
  readonly step: Step;
  readonly item: NodeView;
}

/**
 * Checklist steps that were removed and can still be restored
 * (`restoreStep`) or deleted for good (`emptyTrash` with `stepIds`), most
 * recently removed first. The steps of an item that is itself in the trash
 * are not listed: they go, or come back, with the item, and `listTrash`
 * counts them there. A step is as private as its item, so an agent gets only
 * the removed steps of items it may read.
 */
export function listRemovedSteps(db: AtlasDb, options: ReadOptions = {}): RemovedStep[] {
  const { at, visible } = reading(db, options);
  const steps = selectRows(
    db,
    `SELECT s.* FROM steps s JOIN node_view v ON v.id = s.item_id
     WHERE s.removed_at IS NOT NULL AND v.is_trashed = 0 AND v.merged_into IS NULL AND ${visible}
     ORDER BY s.removed_at DESC, s.id`,
  ).map(toStep);
  return steps.flatMap((step) => {
    const [item] = selectNodes(db, `v.id = :id`, { id: step.itemId }, at);
    return item === undefined ? [] : [{ step, item }];
  });
}

// --------------------------------------------------------------- projects

export const listProjectsInputSchema = z.object({
  /** Include archived project topics, and the archived items under each. */
  includeArchived: z.boolean().default(false),
  /** Include project topics that are done. */
  includeDone: z.boolean().default(true),
});
export type ListProjectsInput = z.input<typeof listProjectsInputSchema>;

/** A project topic with the items under it. */
export interface ProjectInTree {
  readonly topic: NodeView;
  /** Its items, in order: the project's steps and findings. */
  readonly items: NodeView[];
  /** Its things to do among those items: open and waiting together, and done. */
  readonly tasks: { readonly open: number; readonly done: number };
}

/**
 * Every project topic across the tree, by area, with its items. Trashed
 * topics and items are left out. An agent gets the project topics it may
 * read, with only the items it may read under each, and `tasks` counts only
 * those, so a hidden item under a visible project shows nowhere.
 */
export function listProjects(db: AtlasDb, input: ListProjectsInput = {}, options: ReadOptions = {}): ProjectInTree[] {
  const parsed = parseInput(listProjectsInputSchema, input);
  const { at, visible } = reading(db, options);
  const live = parsed.includeArchived ? LIVE : CURRENT;
  const topics = selectNodes(
    db,
    `${live} AND ${visible} AND v.kind = 'topic' AND v.is_project = 1 AND (:include_done = 1 OR v.status IS NOT 'done')`,
    { include_done: parsed.includeDone ? 1 : 0 },
    at,
    'v.area_title, v.area_id, v.position, v.id',
  );
  return topics.map((topic) => {
    const items = selectNodes(db, `${live} AND ${visible} AND v.kind = 'item' AND v.parent_id = :id`, { id: topic.id }, at);
    const tasks = items.filter((item) => item.status !== null);
    const done = tasks.filter((item) => item.status === 'done').length;
    return { topic, items, tasks: { open: tasks.length - done, done } };
  });
}

export function listPeriods(db: AtlasDb, options: { includeArchived?: boolean } = {}): Period[] {
  return selectRows(
    db,
    `SELECT * FROM periods WHERE (:archived = 1 OR archived_at IS NULL) ORDER BY start_date, id`,
    { archived: options.includeArchived ? 1 : 0 },
  ).map(toPeriod);
}

export function listAliases(db: AtlasDb): Alias[] {
  return selectRows(db, `SELECT * FROM aliases ORDER BY term, expansion`).map(toAlias);
}

/**
 * One thought by id. Refused as `not_found` when its own privacy, or that of
 * the node it is filed under, hides it from the viewer, as for a thought
 * that does not exist.
 */
export function getThought(db: AtlasDb, thoughtId: string, options: ReadOptions = {}): Thought {
  const { options: clean } = reading(db, options);
  const row = getRow(db, 'thoughts', { id: parseInput(idSchema, thoughtId) });
  if (!row) throw new NotFoundError('thought', thoughtId);
  const thought = thoughtFor(row, clean.viewer);
  if (!canViewThought(db, thought, clean.viewer)) throw new NotFoundError('thought', thoughtId);
  return thought;
}

export const getNodesInputSchema = z.object({
  ids: z.array(idSchema).max(500),
  /** Include trashed nodes. Merged-away ids always lead to their survivor. */
  includeTrashed: z.boolean().default(false),
});
export type GetNodesInput = z.input<typeof getNodesInputSchema>;

/**
 * Several nodes by id, for a client that holds ids and needs their current
 * state. Each id is followed through merges. Ids that do not exist, are
 * hidden from the viewer, or (unless asked) are in the trash are left out.
 * The result maps each id asked for to its node.
 */
export function getNodes(db: AtlasDb, input: GetNodesInput, options: ReadOptions = {}): Record<string, NodeView> {
  const parsed = parseInput(getNodesInputSchema, input);
  const { at } = reading(db, options);
  const found: Record<string, NodeView> = {};
  for (const id of new Set(parsed.ids)) {
    let node: NodeView;
    try {
      // A hidden node is refused as missing, and left out the same way.
      node = loadNode(db, id, at);
    } catch (error) {
      if (error instanceof NotFoundError) continue;
      throw error;
    }
    if (node.isTrashed && !parsed.includeTrashed) continue;
    found[id] = node;
  }
  return found;
}

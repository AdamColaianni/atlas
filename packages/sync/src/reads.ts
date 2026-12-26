import {
  assertCanSeeBatch,
  changesBetweenInputSchema,
  dueDaysInputSchema,
  filterVisibleBatches,
  findInboxMatches,
  findInboxMatchesInputSchema,
  findMatches,
  findMatchesInputSchema,
  findScrubTargets,
  findScrubTargetsInputSchema,
  getAreaTree,
  getBatch,
  getDoNext,
  getDueDays,
  getList,
  getNode,
  getNodes,
  getNodesInputSchema,
  getSettings,
  getThought,
  getTimeline,
  getWarnings,
  idSchema,
  listAliases,
  listAreas,
  listByType,
  listByTypeInputSchema,
  listChangesBetween,
  listDeviceSummaries,
  listDropped,
  listDroppedInputSchema,
  listEventsInputSchema,
  listInbox,
  listLists,
  listOverdue,
  listPeriods,
  listProjects,
  listProjectsInputSchema,
  listRemovedSteps,
  listRepeats,
  listSlipped,
  listTrash,
  listTrashedThoughts,
  listVisibleBatches,
  listVisibleEvents,
  listVisibleEventsForNode,
  listWaiting,
  listWindowAnchors,
  parseInput,
  RuleError,
  search,
  searchInputSchema,
  searchPage,
  timelineFlags,
  timelineInputSchema,
  windowAnchorsInputSchema,
  type AtlasDb,
  type AtlasEvent,
  type Batch,
  type ListEventsInput,
  type ReadOptions,
  type Viewer,
} from '@atlas/core/browser';
import { z } from 'zod';

/**
 * The read queries the screens may call through the facade, by name. The
 * table is written out by hand, not gathered from core's exports, so a new
 * export never becomes callable by accident, and each entry says how its
 * one input object maps onto the query's arguments.
 *
 * The reader is never part of the input: the host fixes it (`user` for the
 * screens, `agent` for an agent's tools) and passes it in `ReadContext`.
 * Each input schema lists only the query's own fields, so a `viewer` a
 * caller slips into an input is stripped before the query sees it.
 */

export interface ReadContext {
  readonly db: AtlasDb;
  /** Who reads, fixed by the host. */
  readonly viewer: Viewer;
  /** "Now" for the read, so "today" follows the same clock as the engine. */
  readonly now: Date;
  /**
   * For an agent host: the agent, as `agent:<name>`. The reads that show an
   * agent only its own work (`listDropped`) match on it. Fixed by the host,
   * like the viewer.
   */
  readonly actor?: string;
}

export interface ReadDefinition<S extends z.ZodType = z.ZodType, R = unknown> {
  readonly input: S;
  run(ctx: ReadContext, input: z.output<S>): R;
}

function read<S extends z.ZodType, R>(input: S, run: (ctx: ReadContext, input: z.output<S>) => R): ReadDefinition<S, R> {
  return { input, run };
}

function options(ctx: ReadContext): ReadOptions {
  return { viewer: ctx.viewer, now: ctx.now };
}

/** No input: an empty object, or nothing at all. */
const none = z.object({}).optional();
const node = z.object({ nodeId: idSchema });
const includeArchived = z.object({ includeArchived: z.boolean().optional() }).optional();
const limit = z.object({ limit: z.number().int().min(1).optional() }).optional();

/** The most events, and the most batches, one call of core's reads gives. */
const EVENTS_PAGE = 5000;
const BATCHES_AT_ONCE = 1000;

/** Every event the filter keeps, in the order they happened, however many there are. */
function everyVisibleEvent(ctx: ReadContext, filter: Omit<ListEventsInput, 'limit'>): AtlasEvent[] {
  const found: AtlasEvent[] = [];
  let afterSeq = filter.afterSeq ?? 0;
  for (;;) {
    const page = listVisibleEvents(ctx.db, { ...filter, afterSeq, limit: EVENTS_PAGE }, options(ctx));
    found.push(...page);
    const last = page.at(-1);
    // A page is short only at the end, for an agent too.
    if (last === undefined || page.length < EVENTS_PAGE) return found;
    afterSeq = last.seq;
  }
}

/**
 * The newest batches, as many as are asked for. Core's read stops at
 * `BATCHES_AT_ONCE` and cannot start further back, so a longer list is taken
 * from the event that recorded each batch's start, in core's own order.
 */
function newestBatches(ctx: ReadContext, wanted: number | undefined): Batch[] {
  if (wanted === undefined || wanted <= BATCHES_AT_ONCE) return listVisibleBatches(ctx.db, wanted === undefined ? {} : { limit: wanted }, options(ctx));
  const starts = everyVisibleEvent(ctx, { entity: 'batches' })
    .filter((event) => event.before === null)
    .sort((a, b) => (a.at === b.at ? b.seq - a.seq : a.at < b.at ? 1 : -1))
    .slice(0, wanted);
  return filterVisibleBatches(ctx.db, ctx.viewer, starts.map((event) => getBatch(ctx.db, event.entityId)));
}

export const reads = {
  // The tree
  listAreas: read(none, (c) => listAreas(c.db, options(c))),
  getAreaTree: read(z.object({ areaId: idSchema }), (c, i) => getAreaTree(c.db, i.areaId, options(c))),
  getNode: read(node, (c, i) => getNode(c.db, i.nodeId, options(c))),
  getNodes: read(getNodesInputSchema, (c, i) => getNodes(c.db, i, options(c))),
  listByType: read(listByTypeInputSchema, (c, i) => listByType(c.db, i, options(c))),
  listTrash: read(none, (c) => listTrash(c.db, options(c))),
  listTrashedThoughts: read(none, (c) => listTrashedThoughts(c.db, options(c))),
  listRemovedSteps: read(none, (c) => listRemovedSteps(c.db, options(c))),
  listProjects: read(listProjectsInputSchema.optional(), (c, i) => listProjects(c.db, i ?? {}, options(c))),
  search: read(searchInputSchema, (c, i) => search(c.db, i, options(c))),
  // The same hits, with how many there are in all.
  searchPage: read(searchInputSchema, (c, i) => searchPage(c.db, i, options(c))),
  getWarnings: read(none, (c) => getWarnings(c.db, options(c))),
  // Capture
  listInbox: read(none, (c) => listInbox(c.db, options(c))),
  getThought: read(z.object({ thoughtId: idSchema }), (c, i) => getThought(c.db, i.thoughtId, options(c))),
  findMatches: read(findMatchesInputSchema, (c, i) => findMatches(c.db, i, options(c))),
  // The closest match of each thought in the reader's own Inbox: it takes no ids.
  findInboxMatches: read(findInboxMatchesInputSchema.optional(), (c, i) => findInboxMatches(c.db, i ?? {}, options(c))),
  findScrubTargets: read(findScrubTargetsInputSchema, (c, i) => findScrubTargets(c.db, i, { viewer: c.viewer })),
  // Doing and time
  getDoNext: read(none, (c) => getDoNext(c.db, options(c))),
  listSlipped: read(none, (c) => listSlipped(c.db, options(c))),
  listWaiting: read(none, (c) => listWaiting(c.db, options(c))),
  listOverdue: read(none, (c) => listOverdue(c.db, options(c))),
  listRepeats: read(z.object({ minimum: z.number().int().min(1).optional() }).optional(), (c, i) =>
    listRepeats(c.db, { ...options(c), ...(i?.minimum !== undefined ? { minimum: i.minimum } : {}) }),
  ),
  getTimeline: read(timelineInputSchema, (c, i) => getTimeline(c.db, i, options(c))),
  timelineFlags: read(timelineInputSchema, (c, i) => timelineFlags(c.db, i, options(c))),
  // What a relative window can count back from, or what those there are do count back from.
  listWindowAnchors: read(windowAnchorsInputSchema.optional(), (c, i) => listWindowAnchors(c.db, i ?? {}, options(c))),
  // What falls on each coming day, for the phone's daily notification.
  getDueDays: read(dueDaysInputSchema.optional(), (c, i) => getDueDays(c.db, i ?? {}, options(c))),
  // Periods are not private, so they take no reader.
  listPeriods: read(includeArchived, (c, i) =>
    listPeriods(c.db, i?.includeArchived !== undefined ? { includeArchived: i.includeArchived } : {}),
  ),
  // Lists
  getList: read(z.object({ listId: idSchema }), (c, i) => getList(c.db, i.listId, options(c))),
  listLists: read(includeArchived, (c, i) =>
    listLists(c.db, { viewer: c.viewer, ...(i?.includeArchived !== undefined ? { includeArchived: i.includeArchived } : {}) }),
  ),
  // History
  // `all`: every event the filter keeps, and `limit` says nothing. Without it, the oldest `limit` events.
  listVisibleEvents: read(listEventsInputSchema.extend({ all: z.literal(true).optional() }), (c, { all, ...i }) =>
    all === true ? everyVisibleEvent(c, i) : listVisibleEvents(c.db, i, options(c)),
  ),
  listVisibleEventsForNode: read(node.extend({ limit: z.number().int().min(1).optional() }), (c, i) =>
    listVisibleEventsForNode(c.db, i.nodeId, i.limit !== undefined ? { limit: i.limit } : {}, options(c)),
  ),
  listVisibleBatches: read(limit, (c, i) => newestBatches(c, i?.limit)),
  // `getBatch` checks no reader itself (the HTTP route checks first), so this entry does.
  getBatch: read(z.object({ batchId: idSchema }), (c, i) => {
    assertCanSeeBatch(c.db, c.viewer, i.batchId);
    return getBatch(c.db, i.batchId);
  }),
  // What changed: by date, in the user's time zone
  listChangesBetween: read(changesBetweenInputSchema, (c, i) => listChangesBetween(c.db, i, options(c))),
  // An agent reads only its own dropped changes, so the host's agent goes in with the viewer.
  listDropped: read(listDroppedInputSchema, (c, i) =>
    listDropped(c.db, i, { ...options(c), ...(c.actor !== undefined ? { actor: c.actor } : {}) }),
  ),
  // Settings and shorthand
  getSettings: read(none, (c) => getSettings(c.db, options(c))),
  listAliases: read(none, (c) => listAliases(c.db)),
  // Devices: never a token or its hash. An agent gets the device it acts through, alone, as `GET /me` gives it.
  listDevices: read(z.object({ includeRevoked: z.boolean().optional() }).strict().optional(), (c, i) =>
    listDeviceSummaries(c.db, { viewer: c.viewer, ...(i?.includeRevoked !== undefined ? { includeRevoked: i.includeRevoked } : {}) }),
  ),
} as const;

export type ReadName = keyof typeof reads;
export type ReadInput<N extends ReadName> = z.input<(typeof reads)[N]['input']>;
export type ReadResult<N extends ReadName> = ReturnType<(typeof reads)[N]['run']>;

export const readNames: readonly ReadName[] = Object.freeze(Object.keys(reads) as ReadName[]);

export function isReadName(name: string): name is ReadName {
  return Object.hasOwn(reads, name);
}

/** Runs a read by name with the host's reader. An unknown name or a bad input is `invalid_input`. */
export function runRead(ctx: ReadContext, name: string, input: unknown): unknown {
  if (!isReadName(name)) throw new RuleError('invalid_input', `There is no read named "${name}".`, { name });
  const entry: ReadDefinition = reads[name];
  return entry.run(ctx, parseInput(entry.input, input));
}

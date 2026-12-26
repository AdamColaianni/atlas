import type { TableName } from '@atlas/core/browser';
import type { ChangeNotice, ReadName } from '@atlas/sync/client';

/**
 * Which reads a change can affect: the one table that turns a change notice
 * into the reads to run again.
 *
 * It is correct before it is clever. A stale screen is a bug and an extra
 * refresh is not, so every entry errs toward refreshing: a read is listed
 * under a table whenever its result is built from that table, or from
 * something derived from it. A table this file does not know refreshes
 * everything.
 */

/** Every read the facade offers. `satisfies` makes this list complete: a read added to sync fails the build here until it is placed below. */
const READS = {
  listAreas: true,
  getAreaTree: true,
  getNode: true,
  getNodes: true,
  listByType: true,
  listTrash: true,
  listTrashedThoughts: true,
  listRemovedSteps: true,
  listProjects: true,
  search: true,
  searchPage: true,
  getWarnings: true,
  listInbox: true,
  getThought: true,
  findMatches: true,
  findInboxMatches: true,
  findScrubTargets: true,
  getDoNext: true,
  listSlipped: true,
  listWaiting: true,
  listOverdue: true,
  listRepeats: true,
  getTimeline: true,
  timelineFlags: true,
  listWindowAnchors: true,
  getDueDays: true,
  listPeriods: true,
  getList: true,
  listLists: true,
  listVisibleEvents: true,
  listVisibleEventsForNode: true,
  listVisibleBatches: true,
  getBatch: true,
  listChangesBetween: true,
  listDropped: true,
  getSettings: true,
  listAliases: true,
  listDevices: true,
} as const satisfies Record<ReadName, true>;

export const READ_NAMES: readonly ReadName[] = Object.freeze(Object.keys(READS) as ReadName[]);

/**
 * Reads built from the event log. Every change writes events, and a change
 * the server only renumbered (`fastPath`) changes their `seq`, so these run
 * again on every notice. `getNode` is here for its `history`.
 */
export const HISTORY_READS: readonly ReadName[] = [
  'listVisibleEvents',
  'listVisibleEventsForNode',
  'listVisibleBatches',
  'getBatch',
  'getNode',
  // What was added, finished, and done by agents, by the time of each event.
  'listChangesBetween',
  // When each thought was put in the trash is read from the log.
  'listTrashedThoughts',
  // A dropped change is taken back out of the rows in a rebase, and its record names who it lost to from the log.
  'listDropped',
];

/**
 * Reads that return nodes as they are now: titles, places, states, and the
 * dates a node takes from its period, its anchor, or its project topic.
 * A change to any node can change any of them (a renamed area changes every
 * address under it), so they go together.
 */
const NODE_READS: readonly ReadName[] = [
  'listAreas',
  'getAreaTree',
  'getNode',
  'getNodes',
  'listByType',
  'listTrash',
  // Removed steps come with their item, and leave the list when the item is trashed.
  'listRemovedSteps',
  'listProjects',
  'search',
  'searchPage',
  'getWarnings',
  'findMatches',
  'findInboxMatches',
  'findScrubTargets',
  'getDoNext',
  'listSlipped',
  'listWaiting',
  'listOverdue',
  'listRepeats',
  'getTimeline',
  'timelineFlags',
  'listWindowAnchors',
  'getDueDays',
  'getList',
  'listLists',
  // A thought's reads say where it was filed.
  'getThought',
  'listInbox',
];

/**
 * By table (`entity` in a change notice): the reads its rows feed. Every
 * table core logs (`PRIMARY_KEYS`) must be here: one added to core fails the
 * typecheck until it is placed.
 */
export const ENTITY_READS: Readonly<Record<TableName | 'devices', readonly ReadName[]>> = {
  nodes: NODE_READS,
  // A period's dates are the window of everything scheduled to it.
  periods: [...NODE_READS, 'listPeriods'],
  // Step counts in the tree, the checklist in the detail, and step titles in search and scrub.
  steps: ['getAreaTree', 'getNode', 'getNodes', 'search', 'searchPage', 'findScrubTargets', 'listTrash', 'listRemovedSteps', 'getList', 'getWarnings'],
  // The trash lists the thoughts in it, with when each was put there.
  thoughts: ['listInbox', 'listTrashedThoughts', 'getThought', 'getNode', 'search', 'searchPage', 'findMatches', 'findInboxMatches', 'findScrubTargets', 'getWarnings'],
  // Every node read carries a routine's last-done date (`NodeView.lastDoneAt`).
  routine_log: NODE_READS,
  lists: ['listLists', 'getList', 'getDoNext', 'getNode', 'findScrubTargets'],
  // Do next is a list: its entries are these rows, and its candidates leave out what is on it.
  list_entries: ['getList', 'getDoNext', 'getNode', 'listLists', 'findScrubTargets'],
  // Links feed the detail, the area page (its own and its topics'), rule lists ("everything linked to"), and the duplicate and routine warnings.
  links: ['getNode', 'getAreaTree', 'getList', 'getWarnings', 'findScrubTargets'],
  attachments: ['getNode', 'getThought', 'findScrubTargets'],
  batches: ['listVisibleBatches', 'getBatch'],
  aliases: ['listAliases', 'findMatches', 'findInboxMatches', 'findScrubTargets'],
  // The time zone decides "today" for every read, and the limits shape Do next and the warnings.
  settings: READ_NAMES,
  // A device's name is shown on every event and batch, and Settings lists the devices.
  devices: [...HISTORY_READS, 'listDevices'],
};

export type AffectedReads = 'all' | ReadonlySet<ReadName>;

/** The reads to run again after a change. */
export function readsAffectedBy(notice: Pick<ChangeNotice, 'changed' | 'everything' | 'source'> & Partial<Pick<ChangeNotice, 'answered' | 'lastSeen'>>): AffectedReads {
  if (notice.everything || notice.source === 'snapshot') return 'all';
  // Not a change: only when the devices were last heard from is new, and no event was written.
  if (notice.lastSeen === true) return new Set<ReadName>(['listDevices']);
  const names = new Set<ReadName>(HISTORY_READS);
  // A dropped change writes no row a notice names: the server's answer is the only sign of it.
  if ((notice.answered ?? []).length > 0) names.add('listDropped');
  for (const { entity } of notice.changed) {
    const reads = Object.hasOwn(ENTITY_READS, entity) ? ENTITY_READS[entity as TableName] : undefined;
    if (reads === undefined) return 'all';
    for (const name of reads) names.add(name);
  }
  return names;
}

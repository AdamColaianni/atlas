import { z } from 'zod';
import { effectiveTimeZone } from './clock.js';
import { addDays, dateInTimeZone, isDateString } from './dates.js';
import { BATCH_COLUMNS, EVENT_COLUMNS, parseInput, selectRows, toBatch, toEvent, type AtlasDb } from './events.js';
import { placeholders } from './internal.js';
import { filterVisibleBatches, filterVisibleEvents } from './privacy.js';
import { dateColumns, privacyClause, selectNodes } from './rows.js';
import { getDeviceId } from './sync/state.js';
import { dateSchema, readOptionsSchema, type AtlasEvent, type Batch, type DeviceRef, type NodeView, type ReadOptions } from './types.js';

/**
 * What changed between two dates, for the "what changed" view: what was
 * added, what was finished, what slipped, and what agents did, each as rows
 * ready to show. The dates are days in the user's time zone (the `timezone`
 * setting, else the copy's fallback zone), both included.
 *
 * `added`, `finished`, and `agentBatches` are read from the event log, by
 * when each change was made. `slipped` is computed, as everywhere: nothing is
 * written when a window ends, so it is read from the windows themselves.
 *
 * For an agent, every row passes two tests: the event it comes from is one
 * `listVisibleEvents` would give the agent (`filterVisibleEvents`, the same
 * function), and the node is one the agent may read now. A batch is listed
 * only when `listVisibleBatches` would list it. Slipped rows read dates as
 * an agent may see them (`dateColumns`), so a window counted back from a
 * hidden anchor never shows. Each row is the node as it is now, so no title
 * the node had earlier is shown to anyone.
 */

/** The longest range one call reads: a little over a year. */
const MAX_DAYS = 400;
const NOT_ADDED_OPS: ReadonlySet<string> = new Set([
  // A change of level writes the same thing again as a row of another kind; an undo puts a removed row back.
  'node.promote',
  'node.demote',
  'topic.promote',
  'area.demote',
  'operation.undo',
  'batch.undo',
]);

/** An event that made a node done when it was not. */
const FINISHES = `(e.before IS NOT NULL AND e.after IS NOT NULL
  AND json_extract(e.after, '$.status') = 'done' AND json_extract(e.before, '$.status') IS NOT 'done')`;

export const changesBetweenInputSchema = z
  .object({
    /** The first and last day, as dates in the user's time zone. */
    from: dateSchema,
    to: dateSchema,
    /** The most rows in each list. The newest are kept, and `totals` says how many there are. No largest: any row can be reached. */
    limit: z.number().int().min(1).default(500),
  })
  .strict()
  .refine((range) => range.from <= range.to, 'The range ends before it starts.')
  // A refinement runs even when a field failed its own check, so the dates are tested again before any arithmetic.
  .refine(
    (range) => !isDateString(range.from) || !isDateString(range.to) || addDays(range.from, MAX_DAYS) >= range.to,
    `The range is longer than ${MAX_DAYS} days.`,
  );
export type ChangesBetweenInput = z.input<typeof changesBetweenInputSchema>;

/** One thing that was added or finished: the node as it is now, and when and by whom. */
export interface ChangeRow {
  /** The node now: its title, its address, its dates. */
  readonly node: NodeView;
  /** When it happened, ISO 8601 UTC, and that instant's date in the user's time zone. */
  readonly at: string;
  readonly date: string;
  /** Who did it: `user`, `agent:<name>`, or `system`. */
  readonly actor: string;
  /** The device it was done from, or null. */
  readonly device: DeviceRef | null;
  /** True when it was done from the device this copy belongs to. Always false on the server. */
  readonly thisDevice: boolean;
  /** The batch it was part of, or null. */
  readonly batchId: string | null;
}

/** One thing whose window ended in the range while it was still open. */
export interface SlippedRow {
  readonly node: NodeView;
  /** The last day of its window. */
  readonly endedOn: string;
}

export interface ChangesBetween {
  readonly from: string;
  readonly to: string;
  readonly today: string;
  readonly timeZone: string;
  /** Nodes made in the range that are still there (not trashed, not merged away), newest first. */
  readonly added: ChangeRow[];
  /**
   * Nodes finished in the range, newest first, one row each. A finish counts
   * only while it stands: the node is done now, and has been ever since that
   * finish. One reopened and finished again is listed at the later finish, or
   * not at all when that was after the range. An undo that makes a node done
   * again (of a reopening) is a finish at the time of the undo.
   */
  readonly finished: ChangeRow[];
  /** Open nodes whose own window ended in the range and before today, latest first. */
  readonly slipped: SlippedRow[];
  /** Batches an agent started in the range, newest first, with `undoneAt` set on those already undone. */
  readonly agentBatches: Batch[];
  /** How many rows each list has in all, whatever the limit. Like the lists, only what the reader may see. */
  readonly totals: { readonly added: number; readonly finished: number; readonly slipped: number; readonly agentBatches: number };
}

function rowFor(event: AtlasEvent, node: NodeView, date: string, here: string | null): ChangeRow {
  return {
    node,
    at: event.at,
    date,
    actor: event.actor,
    device: event.device,
    thisDevice: event.device !== null && event.device.id === here,
    batchId: event.batchId,
  };
}

export function listChangesBetween(db: AtlasDb, input: ChangesBetweenInput, options: ReadOptions = {}): ChangesBetween {
  const range = parseInput(changesBetweenInputSchema, input);
  const reader = parseInput(readOptionsSchema, options);
  const viewer = reader.viewer;
  const { timeZone } = effectiveTimeZone(db);
  const today = dateInTimeZone(reader.now ?? new Date(), timeZone);
  const here = getDeviceId(db);
  const at = { today, viewer };
  // Stored times are UTC. No zone is more than a day from it, so these bounds
  // take in every instant the range can hold; each is then placed in its day.
  const bounds = { lo: `${addDays(range.from, -1)}T00:00:00.000Z`, hi: `${addDays(range.to, 2)}T00:00:00.000Z` };
  const dateOf = (instant: string): string | null => {
    const date = dateInTimeZone(new Date(instant), timeZone);
    return date >= range.from && date <= range.to ? date : null;
  };

  // Newest first: node rows made, and node rows that became done.
  const events = filterVisibleEvents(
    db,
    viewer,
    selectRows(
      db,
      `SELECT ${EVENT_COLUMNS} FROM events e
       WHERE e.entity = 'nodes' AND e.at >= :lo AND e.at < :hi AND e.after IS NOT NULL
         AND (e.before IS NULL OR ${FINISHES})
       ORDER BY e.seq DESC`,
      bounds,
    ).map(toEvent),
  );
  const candidates = [...new Set(events.map((event) => event.entityId))];
  const nodes = new Map<string, NodeView>();
  for (let start = 0; start < candidates.length; start += 500) {
    const { sql, params } = placeholders('n', candidates.slice(start, start + 500));
    // `selectNodes` leaves out what the viewer may not read, whatever the clause says.
    for (const node of selectNodes(db, `v.id IN (${sql}) AND v.is_trashed = 0 AND v.merged_into IS NULL`, params, at)) nodes.set(node.id, node);
  }
  // The finish that stands for each done node is its newest, wherever that falls: an earlier one was taken back.
  const standing = new Map<string, number>();
  const done = [...nodes.values()].filter((node) => node.status === 'done').map((node) => node.id);
  for (let start = 0; start < done.length; start += 500) {
    const { sql, params } = placeholders('n', done.slice(start, start + 500));
    for (const row of selectRows(
      db,
      `SELECT e.entity_id AS id, max(e.seq) AS seq FROM events e
       WHERE e.entity = 'nodes' AND e.entity_id IN (${sql}) AND ${FINISHES} GROUP BY e.entity_id`,
      params,
    )) {
      standing.set(String(row['id']), Number(row['seq']));
    }
  }
  // One row for each node: the first time it was made in the range, and the finish that stands.
  const firstAdded = new Map<string, ChangeRow>();
  const finishedRows = new Map<string, ChangeRow>();
  for (const event of events) {
    const node = nodes.get(event.entityId);
    const date = dateOf(event.at);
    if (node === undefined || date === null) continue;
    if (event.before === null) {
      if (!NOT_ADDED_OPS.has(event.op)) firstAdded.set(node.id, rowFor(event, node, date, here));
    } else if (standing.get(node.id) === event.seq) {
      finishedRows.set(node.id, rowFor(event, node, date, here));
    }
  }
  const newestFirst = (rows: Iterable<ChangeRow>): ChangeRow[] =>
    [...rows].sort((a, b) => b.at.localeCompare(a.at) || b.node.id.localeCompare(a.node.id));
  const added = newestFirst(firstAdded.values());
  const finished = newestFirst(finishedRows.values());

  const dates = dateColumns(viewer);
  const lastSlipDay = range.to < today ? range.to : addDays(today, -1);
  const slippedRows =
    lastSlipDay < range.from
      ? []
      : selectRows(
          db,
          `SELECT v.id AS id, ${dates.effectiveEnd} AS ended_on FROM node_view v
           WHERE v.status = 'open' AND v.is_trashed = 0 AND v.merged_into IS NULL AND v.is_archived = 0
             AND ${privacyClause(viewer)}
             AND ${dates.effectiveEnd} BETWEEN :from AND :last
           ORDER BY ended_on DESC, v.position, v.id`,
          { from: range.from, last: lastSlipDay },
        );
  const slipped = slippedRows.slice(0, range.limit).flatMap((row): SlippedRow[] => {
    // Read again through `selectNodes`, which drops what the viewer may not read.
    const [node] = selectNodes(db, `v.id = :id`, { id: String(row['id']) }, at);
    return node === undefined ? [] : [{ node, endedOn: String(row['ended_on']) }];
  });

  const agentBatches = filterVisibleBatches(
    db,
    viewer,
    selectRows(
      db,
      `SELECT ${BATCH_COLUMNS} FROM batches b
       WHERE b.actor LIKE 'agent:%' AND b.started_at >= :lo AND b.started_at < :hi
       ORDER BY b.started_at DESC, b.id DESC`,
      bounds,
    ).map(toBatch),
  )
    .filter((batch) => dateOf(batch.startedAt) !== null);

  return {
    from: range.from,
    to: range.to,
    today,
    timeZone,
    added: added.slice(0, range.limit),
    finished: finished.slice(0, range.limit),
    slipped,
    agentBatches: agentBatches.slice(0, range.limit),
    totals: { added: added.length, finished: finished.length, slipped: slippedRows.length, agentBatches: agentBatches.length },
  };
}

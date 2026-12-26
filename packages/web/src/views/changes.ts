import type { Batch, ChangeRow, DeviceRef, DroppedTargetKind, NodeView } from '@atlas/core/browser';
import { useCallback, useMemo, useRef, useState } from 'react';
import { SKIP, useRead, useReadMany, useRun } from '../data/hooks.js';
import type { RunOutcome } from '../data/runtime.js';
import type { ReadSnapshot } from '../data/store.js';
import { addDays, isDate, weekStart, type DateValue, type InstantValue } from '../format/dates.js';
import { useRowContext } from './context.js';
import { explained } from './refusals.js';
import {
  actorOf,
  historyOf,
  rowOf,
  thoughtCard,
  viewModel,
  type ActorValue,
  type HistoryChange,
  type HistoryEntry,
  type NodeRow,
  type RowContext,
  type ThoughtCard,
  type ViewModel,
} from './shapes.js';

// --------------------------------------------------------------- batches

/** Everything done in one request, by an agent or by the user: shown as a summary, undone with one action. */
export interface BatchCard {
  readonly id: string;
  readonly summary: string;
  readonly actor: ActorValue;
  readonly byAgent: boolean;
  /** The device it was opened from. */
  readonly device: DeviceRef | null;
  readonly startedAt: InstantValue;
  readonly undone: boolean;
  readonly undoneAt: InstantValue | null;
}

function batchCard(batch: Batch, context: RowContext): BatchCard {
  const actor = actorOf(batch.actor);
  return {
    id: batch.id,
    summary: batch.summary,
    actor,
    byAgent: actor.kind === 'agent',
    device: batch.device,
    startedAt: context.format.instant(batch.startedAt),
    undone: batch.undoneAt !== null,
    undoneAt: batch.undoneAt === null ? null : context.format.instant(batch.undoneAt),
  };
}

/** One operation of a batch, said in full. */
export interface BatchLine extends HistoryEntry {
  /** "Renamed “A” to “B”", "Moved “A” from Tools to To buy", "Created: “A”". The operation's label alone when what it changed has no name to give. */
  readonly text: string;
  /** What the lock beside it says. Null when agents can read what it changed. */
  readonly privateLabel: string | null;
}

/** The columns that say which node a row other than a node belongs to. */
const NODE_COLUMNS = ['node_id', 'from_node', 'item_id'];
const fieldOf = (change: HistoryChange | undefined, name: string) => change?.fields.find((field) => field.name === name);
const textOf = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** The node an operation was about: the first one it changed, else the one its first row belongs to. */
function subjectOf(entry: HistoryEntry): { readonly change: HistoryChange | undefined; readonly nodeId: string | null } {
  const change = entry.changes.find((one) => one.entity === 'nodes') ?? entry.changes[0];
  if (change === undefined || change.entity === 'nodes') return { change, nodeId: change?.entityId ?? null };
  const owner = NODE_COLUMNS.map((name) => fieldOf(change, name)).find((field) => field !== undefined);
  return { change, nodeId: textOf(owner?.after) ?? textOf(owner?.before) };
}

/** The nodes whose names a batch's lines need: what each operation was about, and both ends of a move. */
function namedIn(entries: readonly HistoryEntry[]): string[] {
  const ids = entries.flatMap((entry) => {
    const { change, nodeId } = subjectOf(entry);
    const parent = entry.op === 'node.move' ? fieldOf(change, 'parent_id') : undefined;
    return [nodeId, textOf(parent?.before), textOf(parent?.after)];
  });
  return [...new Set(ids.filter((id) => id !== null))];
}

function batchLine(entry: HistoryEntry, nodes: Readonly<Record<string, NodeView | undefined>>, context: RowContext): BatchLine {
  const { change, nodeId } = subjectOf(entry);
  const node = nodeId === null ? undefined : nodes[nodeId];
  const title = fieldOf(change, 'title');
  const was = textOf(title?.before);
  const now = textOf(title?.after);
  const name = node?.title ?? now ?? was;
  const parent = fieldOf(change, 'parent_id');
  const from = nodes[textOf(parent?.before) ?? '']?.title;
  const to = nodes[textOf(parent?.after) ?? '']?.title;
  const text =
    entry.op === 'node.rename' && was !== null && now !== null
      ? `Renamed “${was}” to “${now}”`
      : name === null
        ? entry.label
        : entry.op === 'node.move' && from !== undefined && to !== undefined && from !== to
          ? `Moved “${name}” from ${from} to ${to}`
          : `${entry.label}: “${name}”`;
  return { ...entry, text, privateLabel: node === undefined ? null : rowOf(node, context).privateLabel };
}

export interface HistoryData {
  /** Newest first, as many as have been asked for (`actions.loadMore`). */
  readonly batches: readonly BatchCard[];
  /** There are batches older than the last one in `batches`. */
  readonly hasMore: boolean;
  /** The batch asked for, whether or not `batches` reaches back to it, with every operation in it, in the order they happened. */
  readonly chosen: (BatchCard & { readonly entries: readonly BatchLine[] }) | null;
}

export interface HistoryActions {
  /** Undoes a whole batch. The user may undo any batch, from any device. Refused with `undo_conflict` when its rows changed since. */
  undoBatch(batchId: string): Promise<RunOutcome<'undoBatch'>>;
  /** Undoes one operation by its id. */
  undoOperation(opId: string): Promise<RunOutcome<'undoOperation'>>;
}

export interface HistoryViewActions extends HistoryActions {
  /**
   * Adds the next older batches below the ones in `batches`. Those stay as
   * they are while the older ones are read (the view is `refreshing`). After
   * a failure, it tries again. It does nothing when `hasMore` is false.
   */
  loadMore(): void;
}

export type HistoryView = ViewModel<HistoryData, HistoryViewActions>;

function useHistoryActions(): HistoryActions {
  const { run } = useRun();
  return useMemo(
    (): HistoryActions => ({
      undoBatch: async (batchId) => explained(await run('undoBatch', { batchId }), 'undoBatch'),
      undoOperation: (opId) => run('undoOperation', { opId }),
    }),
    [run],
  );
}

/** How many batches are listed at first, and how many more each `loadMore` adds. */
export const BATCHES_PAGE = 100;

/** The newest batches, a page at a time. While a longer list is on its way, the last one stays. */
function useBatchPages(): { readonly batches: ReadSnapshot<readonly Batch[]>; readonly hasMore: boolean; loadMore(): void } {
  const [limit, setLimit] = useState(BATCHES_PAGE);
  // One more than is listed: whether it is there says whether there are older ones.
  const asked = useRead('listVisibleBatches', { limit: limit + 1 });
  const held = useRef({ limit, read: asked });
  if (asked.data !== undefined || held.current.read.data === undefined) held.current = { limit, read: asked };
  const { limit: listed, read } = held.current;
  return useMemo(() => {
    const hasMore = (read.data?.length ?? 0) > listed;
    const data = read.data?.slice(0, listed);
    return {
      batches: read === asked ? { ...asked, data } : { ...asked, status: asked.status === 'error' ? 'error' : 'ready', data, refreshing: asked.status !== 'error' },
      hasMore,
      loadMore: () => {
        if (!hasMore) return;
        if (asked.status === 'error') asked.retry();
        setLimit(listed + BATCHES_PAGE);
      },
    };
  }, [asked, read, listed]);
}

/** The most ids one `getNodes` takes. */
const NODES_AT_ONCE = 500;

/** History as batches: agents' and the user's own. Give a batch id for what it changed. */
export function useHistoryView(batchId: string | null = null): HistoryView {
  const { context, reads } = useRowContext();
  const { batches, hasMore, loadMore } = useBatchPages();
  // Read by its id, so a batch older than the ones listed opens too.
  const opened = useRead('getBatch', batchId === null ? SKIP : { batchId });
  const events = useRead('listVisibleEvents', batchId === null ? SKIP : { batchId, all: true });
  // The batch's own record (its start, its undo) is its card, not something it changed.
  const entries = useMemo(
    () => (context === null || events.data === undefined ? [] : historyOf(events.data, context).filter((entry) => entry.changes.some((change) => change.entity !== 'batches'))),
    [context, events.data],
  );
  const named = useMemo(() => namedIn(entries), [entries]);
  const nodes = useReadMany(
    'getNodes',
    useMemo(
      () => Array.from({ length: Math.ceil(named.length / NODES_AT_ONCE) }, (_, run) => ({ ids: named.slice(run * NODES_AT_ONCE, (run + 1) * NODES_AT_ONCE), includeTrashed: true })),
      [named],
    ),
  );
  const undo = useHistoryActions();
  const actions = useMemo((): HistoryViewActions => ({ ...undo, loadMore }), [undo, loadMore]);
  return useMemo(() => {
    // An id that names no batch leaves `chosen` null; it is no failure of the list.
    const unknown = opened.error?.code === 'not_found';
    return viewModel(batchId === null ? [...reads, batches] : [...reads, batches, ...(unknown ? [] : [opened]), events, ...nodes], actions, (): HistoryData | null => {
      if (context === null || batches.data === undefined) return null;
      const byId: Record<string, NodeView | undefined> = Object.assign({}, ...nodes.map((read) => read.data));
      return {
        batches: batches.data.map((batch) => batchCard(batch, context)),
        hasMore,
        chosen:
          opened.data === undefined || events.data === undefined ? null : { ...batchCard(opened.data, context), entries: entries.map((entry) => batchLine(entry, byId, context)) },
      };
    });
  }, [reads, context, batches, hasMore, opened, events, entries, nodes, actions, batchId]);
}

// ---------------------------------------------------------- what changed

/** The days "what changed" covers, both included, as dates in the user's time zone. */
export interface ChangesRange {
  readonly from: string;
  readonly to: string;
}

/** How many rows each section lists at first, and how many more each `loadMore` adds to it. An import can add more than that in a week. */
export const CHANGES_PAGE = 2000;

/** The sections of "what changed" that are listed a page at a time. */
export type ChangesSection = 'added' | 'finished' | 'slipped' | 'agentBatches';
const CHANGES_SECTIONS: readonly ChangesSection[] = ['added', 'finished', 'slipped', 'agentBatches'];
/** One value for each section. */
export type BySection<T> = Readonly<Record<ChangesSection, T>>;

const bySection = <T,>(value: (section: ChangesSection) => T): BySection<T> =>
  Object.fromEntries(CHANGES_SECTIONS.map((section) => [section, value(section)])) as BySection<T>;

/** How many days back the view covers when no range is given, today included. */
export const CHANGES_DAYS = 7;

/** One thing that was added or finished: the node as it is now, and when, by whom, and from where. */
export interface ChangeEntry {
  readonly row: NodeRow;
  readonly at: InstantValue;
  readonly actor: ActorValue;
  readonly device: DeviceRef | null;
  /** Done from the device this copy belongs to. False for a change that came from another device. */
  readonly thisDevice: boolean;
  readonly batchId: string | null;
}

/**
 * A change made on this device that was shown as made and that the server
 * then did not keep. One quiet line each, and nothing more: it is no queue,
 * it cannot be retried from here, and it asks for no decision.
 */
export interface DroppedLine {
  readonly opId: string;
  /** The operation's registry name, such as `moveNode`. */
  readonly operation: string;
  /** The server's code, such as `not_found` or `undo_conflict`. */
  readonly code: string;
  /** When this device heard the answer. */
  readonly at: InstantValue;
  /** When the change was made here. */
  readonly madeAt: InstantValue;
  /** The title of what it was aimed at, as this copy knew it then. Null when there was none to keep. */
  readonly title: string | null;
  /** Where that thing is now, as `Area › Topic › Item`. Null when it is gone, or is not a node or a step. */
  readonly address: string | null;
  readonly target: { readonly kind: DroppedTargetKind; readonly id: string } | null;
  /** Who made the change it lost to, when the copy's log could tell. */
  readonly by: { readonly actor: ActorValue; readonly device: DeviceRef | null; readonly thisDevice: boolean } | null;
  /** The quiet line itself: "A change to “Order compost” was not applied by the server." */
  readonly text: string;
}

export interface WhatChangedData {
  /** The days covered. */
  readonly range: { readonly from: DateValue; readonly to: DateValue };
  /** Things made in the range that are still there, newest first, from any device. */
  readonly added: readonly ChangeEntry[];
  /** Things finished in the range that are still done, newest first. */
  readonly finished: readonly ChangeEntry[];
  /** Open things whose window ended in the range, latest first. */
  readonly slipped: readonly { readonly row: NodeRow; readonly endedOn: DateValue }[];
  /** Batches an agent started in the range, newest first, each with its undo (`actions.undoBatch`). */
  readonly agentBatches: readonly BatchCard[];
  /**
   * Thoughts sync sent to the Inbox because what was typed could not go
   * where it was aimed. Each carries a note saying what it was meant to be,
   * where it was aimed, and what happened to that place.
   */
  readonly redirected: readonly ThoughtCard[];
  /** Items sync kept from a second resolution of one thought, each beside the one it may duplicate. */
  readonly possibleDuplicates: readonly { readonly kept: NodeRow; readonly of: NodeRow }[];
  /** Recent batches, newest first, whatever their date: agents' and the user's own. */
  readonly batches: readonly BatchCard[];
  /** Changes made here that the server did not keep, heard in the range, newest first: one quiet line each. */
  readonly dropped: readonly DroppedLine[];
  /** How many entries each section has in all, those not listed yet included, for the pill beside its heading. */
  readonly counts: BySection<number>;
  /** The section has entries after the last one listed: `actions.loadMore(section)`. */
  readonly hasMore: BySection<boolean>;
}

export interface WhatChangedActions extends HistoryActions {
  /**
   * Adds the next entries of one section below the ones it lists, and leaves
   * the other sections as they are. What is listed stays while they are read
   * (the view is `refreshing`). After a failure, it tries again. It does
   * nothing when the section's `hasMore` is false.
   */
  loadMore(section: ChangesSection): void;
}

export type WhatChangedView = ViewModel<WhatChangedData, WhatChangedActions>;

/** The week, Monday to Sunday, that lies `weeksBack` weeks before the one today is in. */
export function weekRange(today: string, weeksBack = 0): ChangesRange {
  const from = addDays(weekStart(today), -7 * Math.max(0, Math.floor(weeksBack)));
  return { from, to: addDays(from, 6) };
}

export interface ChangesWeek {
  /** The week shown, to pass as `useWhatChangedView({ range })`. Null until today is known. */
  readonly range: ChangesRange | null;
  /** 0 for this week. */
  readonly weeksBack: number;
  /** "Mar 8 – 14". */
  readonly label: string | null;
  /** False on this week: there is no later one to go to. */
  readonly canGoLater: boolean;
  earlier(): void;
  later(): void;
  thisWeek(): void;
}

/**
 * What changed opens on the week today is in, Monday to Sunday, and steps a
 * week at a time. The week chosen lasts while the screen is open.
 */
export function useChangesWeek(): ChangesWeek {
  const { context } = useRowContext();
  const today = context?.format.today ?? null;
  const [weeksBack, setWeeksBack] = useState(0);
  const range = useMemo(() => (today === null || !isDate(today) ? null : weekRange(today, weeksBack)), [today, weeksBack]);
  const label = range === null || context === null ? null : context.format.range(range.from, range.to);
  const earlier = useCallback(() => setWeeksBack((weeks) => weeks + 1), []);
  const later = useCallback(() => setWeeksBack((weeks) => Math.max(0, weeks - 1)), []);
  const thisWeek = useCallback(() => setWeeksBack(0), []);
  return useMemo(() => ({ range, weeksBack, label, canGoLater: weeksBack > 0, earlier, later, thisWeek }), [range, weeksBack, label, earlier, later, thisWeek]);
}

export interface WhatChangedOptions {
  /** The days to cover. Default: the last `CHANGES_DAYS` days, ending today. */
  readonly range?: ChangesRange;
  /** How many recent batches to list. Default 20. */
  readonly batchLimit?: number;
  /** How many rows each section lists at first, and how many more each `loadMore` adds. Default `CHANGES_PAGE`. */
  readonly pageSize?: number;
}

/**
 * The changes of some days, each section as long as has been asked for: one
 * read with the longest section's limit, since core works out the whole range
 * for any limit. While a longer one is on its way, the last one stays. Other
 * days start from the first page.
 */
function useChangesPages(range: ChangesRange | null, pageSize: number) {
  const key = JSON.stringify([range, pageSize]);
  const [reached, setReached] = useState({ key, rows: bySection(() => pageSize) });
  if (reached.key !== key) setReached({ key, rows: bySection(() => pageSize) });
  const { rows } = reached;
  const asked = useRead('listChangesBetween', range === null ? SKIP : { ...range, limit: Math.max(...Object.values(rows)) });
  const held = useRef({ key, rows, read: asked });
  if (asked.data !== undefined || held.current.key !== key || held.current.read.data === undefined) held.current = { key, rows, read: asked };
  const { rows: listed, read } = held.current;
  return useMemo(() => {
    const { data } = read;
    const totals = data?.totals;
    const hasMore = bySection((section) => (totals?.[section] ?? 0) > listed[section]);
    return {
      changes: read === asked ? asked : { ...asked, status: asked.status === 'error' ? ('error' as const) : ('ready' as const), data, refreshing: asked.status !== 'error' },
      listed,
      hasMore,
      loadMore: (section: ChangesSection) => {
        if (!hasMore[section]) return;
        if (asked.status === 'error') asked.retry();
        setReached((last) => (last.key === key ? { key, rows: { ...last.rows, [section]: listed[section] + pageSize } } : last));
      },
    };
  }, [asked, read, listed, key, pageSize]);
}

function changeEntry(change: ChangeRow, context: RowContext): ChangeEntry {
  return {
    row: rowOf(change.node, context),
    at: context.format.instant(change.at),
    actor: actorOf(change.actor),
    device: change.device,
    thisDevice: change.thisDevice,
    batchId: change.batchId,
  };
}

/**
 * What changed over some days: what was added, finished, and slipped, what
 * agents did, what sync sent to the Inbox or kept as a possible duplicate,
 * and the changes made here that the server did not keep. Nothing here is a
 * list of pending changes, and nothing here says what is waiting to be sent.
 */
export function useWhatChangedView(options: WhatChangedOptions = {}): WhatChangedView {
  const { context, reads } = useRowContext();
  const today = context?.format.today ?? null;
  const from = options.range?.from;
  const to = options.range?.to;
  const range = useMemo((): ChangesRange | null => {
    if (from !== undefined && to !== undefined) return isDate(from) && isDate(to) && from <= to ? { from, to } : null;
    return today === null || !isDate(today) ? null : { from: addDays(today, -(CHANGES_DAYS - 1)), to: today };
  }, [from, to, today]);
  const { changes, listed, hasMore, loadMore } = useChangesPages(range, options.pageSize ?? CHANGES_PAGE);
  const droppedChanges = useRead('listDropped', range === null ? SKIP : range);
  const inbox = useRead('listInbox');
  const warnings = useRead('getWarnings');
  const batches = useRead('listVisibleBatches', { limit: options.batchLimit ?? 20 });
  const undo = useHistoryActions();
  const actions = useMemo((): WhatChangedActions => ({ ...undo, loadMore }), [undo, loadMore]);
  return useMemo(
    () =>
      viewModel([...reads, changes, droppedChanges, inbox, warnings, batches], actions, (): WhatChangedData | null => {
        if (context === null || range === null) return null;
        if (changes.data === undefined || droppedChanges.data === undefined || inbox.data === undefined || warnings.data === undefined || batches.data === undefined) return null;
        const { format } = context;
        return {
          range: { from: format.date(range.from), to: format.date(range.to) },
          added: changes.data.added.slice(0, listed.added).map((change) => changeEntry(change, context)),
          finished: changes.data.finished.slice(0, listed.finished).map((change) => changeEntry(change, context)),
          slipped: changes.data.slipped.slice(0, listed.slipped).map(({ node, endedOn }) => ({ row: rowOf(node, context), endedOn: format.date(endedOn) })),
          agentBatches: changes.data.agentBatches.slice(0, listed.agentBatches).map((batch) => batchCard(batch, context)),
          redirected: inbox.data.filter((thought) => thought.note !== null).map((thought) => thoughtCard(thought, context)),
          possibleDuplicates: warnings.data.possibleDuplicates.map(({ node, of }) => ({ kept: rowOf(node, context), of: rowOf(of, context) })),
          batches: batches.data.map((batch) => batchCard(batch, context)),
          dropped: droppedChanges.data.map(
            (change): DroppedLine => ({
              opId: change.opId,
              operation: change.operation,
              code: change.code,
              at: format.instant(change.at),
              madeAt: format.instant(change.madeAt),
              title: change.title,
              address: change.address,
              target: change.target,
              by: change.by === null ? null : { actor: actorOf(change.by.actor), device: change.by.device, thisDevice: change.by.thisDevice },
              text: change.title === null ? 'A change made here was not applied by the server.' : `A change to “${change.title}” was not applied by the server.`,
            }),
          ),
          counts: changes.data.totals,
          hasMore,
        };
      }),
    [reads, context, range, changes, listed, hasMore, droppedChanges, inbox, warnings, batches, actions],
  );
}

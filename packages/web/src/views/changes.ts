import type { Batch, ChangeRow, DeviceRef, DroppedTargetKind, NodeView } from '@atlas/core/browser';
import { useCallback, useMemo, useState } from 'react';
import { SKIP, useRead, useRun } from '../data/hooks.js';
import type { RunOutcome } from '../data/runtime.js';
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
  /** Newest first. */
  readonly batches: readonly BatchCard[];
  /** The batch asked for, with every operation in it, in the order they happened. */
  readonly chosen: (BatchCard & { readonly entries: readonly BatchLine[] }) | null;
}

export interface HistoryActions {
  /** Undoes a whole batch. The user may undo any batch, from any device. Refused with `undo_conflict` when its rows changed since. */
  undoBatch(batchId: string): Promise<RunOutcome<'undoBatch'>>;
  /** Undoes one operation by its id. */
  undoOperation(opId: string): Promise<RunOutcome<'undoOperation'>>;
}

export type HistoryView = ViewModel<HistoryData, HistoryActions>;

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

/** History as batches: agents' and the user's own. Give a batch id for what it changed. */
export function useHistoryView(batchId: string | null = null, limit = 100): HistoryView {
  const { context, reads } = useRowContext();
  const batches = useRead('listVisibleBatches', { limit });
  const events = useRead('listVisibleEvents', batchId === null ? SKIP : { batchId, limit: 5000 });
  // The batch's own record (its start, its undo) is its card, not something it changed.
  const entries = useMemo(
    () => (context === null || events.data === undefined ? [] : historyOf(events.data, context).filter((entry) => entry.changes.some((change) => change.entity !== 'batches'))),
    [context, events.data],
  );
  const named = useMemo(() => namedIn(entries), [entries]);
  const nodes = useRead('getNodes', named.length === 0 ? SKIP : { ids: named, includeTrashed: true });
  const actions = useHistoryActions();
  return useMemo(
    () =>
      viewModel(batchId === null ? [...reads, batches] : [...reads, batches, events, ...(named.length === 0 ? [] : [nodes])], actions, (): HistoryData | null => {
        if (context === null || batches.data === undefined) return null;
        const cards = batches.data.map((batch) => batchCard(batch, context));
        const card = batchId === null ? undefined : cards.find((one) => one.id === batchId);
        return {
          batches: cards,
          chosen: card === undefined || events.data === undefined ? null : { ...card, entries: entries.map((entry) => batchLine(entry, nodes.data ?? {}, context)) },
        };
      }),
    [reads, context, batches, events, entries, named, nodes, actions, batchId],
  );
}

// ---------------------------------------------------------- what changed

/** The days "what changed" covers, both included, as dates in the user's time zone. */
export interface ChangesRange {
  readonly from: string;
  readonly to: string;
}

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
  /** How many entries each section holds, for the pill beside its heading. */
  readonly counts: { readonly added: number; readonly finished: number; readonly slipped: number; readonly agentBatches: number };
}

export type WhatChangedView = ViewModel<WhatChangedData, HistoryActions>;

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
  const changes = useRead('listChangesBetween', range === null ? SKIP : range);
  const droppedChanges = useRead('listDropped', range === null ? SKIP : range);
  const inbox = useRead('listInbox');
  const warnings = useRead('getWarnings');
  const batches = useRead('listVisibleBatches', { limit: options.batchLimit ?? 20 });
  const actions = useHistoryActions();
  return useMemo(
    () =>
      viewModel([...reads, changes, droppedChanges, inbox, warnings, batches], actions, (): WhatChangedData | null => {
        if (context === null || range === null) return null;
        if (changes.data === undefined || droppedChanges.data === undefined || inbox.data === undefined || warnings.data === undefined || batches.data === undefined) return null;
        const { format } = context;
        return {
          range: { from: format.date(range.from), to: format.date(range.to) },
          added: changes.data.added.map((change) => changeEntry(change, context)),
          finished: changes.data.finished.map((change) => changeEntry(change, context)),
          slipped: changes.data.slipped.map(({ node, endedOn }) => ({ row: rowOf(node, context), endedOn: format.date(endedOn) })),
          agentBatches: changes.data.agentBatches.map((batch) => batchCard(batch, context)),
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
          counts: {
            added: changes.data.added.length,
            finished: changes.data.finished.length,
            slipped: changes.data.slipped.length,
            agentBatches: changes.data.agentBatches.length,
          },
        };
      }),
    [reads, context, range, changes, droppedChanges, inbox, warnings, batches, actions],
  );
}

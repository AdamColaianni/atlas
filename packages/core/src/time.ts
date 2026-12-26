import { z } from 'zod';
import { addDays, isDateString, monthBounds } from './dates.js';
import { NotFoundError, RuleError } from './errors.js';
import {
  getRow,
  insertRow,
  mutate,
  parseInput,
  selectRow,
  updateRow,
  type AtlasDb,
  type Tx,
} from './events.js';
import { assertCanSeePeriodContents } from './privacy.js';
import { addListEntryIn } from './lists.js';
import { DO_NEXT_LIST_ID } from './database.js';
import { canView, loadNode, requireNode, requireRow, selectNodes, stricterViewer, toPeriod } from './rows.js';
import { editable, replayAllows } from './sync-replay.js';
import { archiveNodeIn } from './tree.js';
import {
  dateSchema,
  idSchema,
  monthSchema,
  titleSchema,
  type NodeView,
  type OperationContext,
  type Period,
  type Row,
  type Viewer,
} from './types.js';

/**
 * Time: windows, deadlines, periods, and slips. A window is when
 * something is planned; a deadline is when it is due. Slipped is never
 * stored: it is "open, and the window ended before today".
 */

export const windowInputSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('day'), date: dateSchema }).strict(),
  /** Seven days from `start`. */
  z.object({ kind: z.literal('week'), start: dateSchema }).strict(),
  z.object({ kind: z.literal('month'), month: monthSchema }).strict(),
  /** The dates come from the period, so moving the period moves the window. */
  z.object({ kind: z.literal('period'), periodId: idSchema }).strict(),
  /**
   * The `days` days ending the day before another node's date: its deadline,
   * or a `date` item's `fields.date`. Only the anchor's id is kept, so the
   * window moves when the anchor's date does.
   */
  z.object({ kind: z.literal('relative'), nodeId: idSchema, days: z.number().int().min(1).max(3660) }).strict(),
  z.object({ kind: z.literal('someday') }).strict(),
]);
export type WindowInput = z.input<typeof windowInputSchema>;

const NO_WINDOW: Row = {
  window_kind: null,
  window_start: null,
  window_end: null,
  period_id: null,
  relative_to: null,
  relative_days: null,
};

/** The date a relative window anchored on this node counts back from, or null when it has none. */
export function anchorDateOf(node: NodeView): string | null {
  if (node.isTrashed || node.mergedInto !== null) return null;
  if (node.deadline !== null) return node.deadline;
  const date = node.fields['date'];
  return node.itemType === 'date' && typeof date === 'string' && isDateString(date) ? date : null;
}

function anchorFor(tx: Tx, anchorId: string, nodeId: string): string {
  // Refused as missing when the actor may not see it, before its title is quoted below.
  const anchor = requireNode(tx.db, anchorId, tx, { allowTrashed: true });
  if (anchor.id === nodeId) {
    throw new RuleError('invalid_input', 'A window cannot count back from the node it belongs to.', { nodeId });
  }
  if (anchorDateOf(anchor) === null) {
    throw new RuleError(
      'invalid_input',
      `"${anchor.title}" has no date to count back from. Give it a deadline, or use a date item with a date.`,
      { anchorId: anchor.id },
    );
  }
  return anchor.id;
}

/** A window as the columns that hold it. `relativeTo` is the anchor of a relative window, after merges; null for any other kind. */
export function windowColumns(window: z.output<typeof windowInputSchema>, relativeTo: string | null): Row {
  switch (window.kind) {
    case 'day':
      return { ...NO_WINDOW, window_kind: 'day', window_start: window.date, window_end: window.date };
    case 'week':
      return { ...NO_WINDOW, window_kind: 'week', window_start: window.start, window_end: addDays(window.start, 6) };
    case 'month': {
      const { start, end } = monthBounds(window.month);
      return { ...NO_WINDOW, window_kind: 'month', window_start: start, window_end: end };
    }
    case 'period':
      return { ...NO_WINDOW, window_kind: 'period', period_id: window.periodId };
    case 'relative':
      return { ...NO_WINDOW, window_kind: 'relative', relative_to: relativeTo, relative_days: window.days };
    case 'someday':
      return { ...NO_WINDOW, window_kind: 'someday' };
  }
}

function windowPatch(tx: Tx, window: z.output<typeof windowInputSchema>, nodeId: string): Row {
  if (window.kind === 'period') requireRow(tx.db, 'periods', window.periodId);
  return windowColumns(window, window.kind === 'relative' ? anchorFor(tx, window.nodeId, nodeId) : null);
}

export interface WindowWarning {
  readonly code: 'outside_topic_window';
  readonly message: string;
}

export interface SetWindowResult {
  readonly node: NodeView;
  /** Things worth telling the person that do not block the change. */
  readonly warnings: WindowWarning[];
}

function windowWarnings(tx: Tx, node: NodeView): WindowWarning[] {
  if (node.kind !== 'item' || node.topicId === null || node.effectiveStart === null || node.effectiveEnd === null) {
    return [];
  }
  const topic = loadNode(tx.db, node.topicId, tx);
  if (topic.effectiveStart === null || topic.effectiveEnd === null) return [];
  if (node.effectiveStart >= topic.effectiveStart && node.effectiveEnd <= topic.effectiveEnd) return [];
  return [
    {
      code: 'outside_topic_window',
      message: `This window (${node.effectiveStart} to ${node.effectiveEnd}) falls outside the window of "${topic.title}" (${topic.effectiveStart} to ${topic.effectiveEnd}).`,
    },
  ];
}

export const setWindowInputSchema = z.object({ nodeId: idSchema, window: windowInputSchema });
export type SetWindowInput = z.input<typeof setWindowInputSchema>;

/** Schedules a node: gives it a window, replacing any it had. */
export function setWindow(db: AtlasDb, ctx: OperationContext, input: SetWindowInput): SetWindowResult {
  const parsed = parseInput(setWindowInputSchema, input);
  return mutate(db, ctx, 'node.window.set', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    updateRow(tx, 'nodes', { id: node.id }, windowPatch(tx, parsed.window, node.id));
    const updated = loadNode(tx.db, node.id, tx);
    return { node: updated, warnings: windowWarnings(tx, updated) };
  });
}

export const clearWindowInputSchema = z.object({ nodeId: idSchema });
export type ClearWindowInput = z.input<typeof clearWindowInputSchema>;

export function clearWindow(db: AtlasDb, ctx: OperationContext, input: ClearWindowInput): NodeView {
  const parsed = parseInput(clearWindowInputSchema, input);
  return mutate(db, ctx, 'node.window.clear', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    updateRow(tx, 'nodes', { id: node.id }, NO_WINDOW);
    return loadNode(tx.db, node.id, tx);
  });
}

export const setDeadlineInputSchema = z.object({
  nodeId: idSchema,
  /** Null clears the deadline. */
  deadline: dateSchema.nullable(),
});
export type SetDeadlineInput = z.input<typeof setDeadlineInputSchema>;

/** Sets or clears the date something is due. Independent of its window. */
export function setDeadline(db: AtlasDb, ctx: OperationContext, input: SetDeadlineInput): NodeView {
  const parsed = parseInput(setDeadlineInputSchema, input);
  return mutate(db, ctx, parsed.deadline === null ? 'node.deadline.clear' : 'node.deadline.set', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    updateRow(tx, 'nodes', { id: node.id }, { deadline: parsed.deadline });
    return loadNode(tx.db, node.id, tx);
  });
}

export function clearDeadline(db: AtlasDb, ctx: OperationContext, input: ClearWindowInput): NodeView {
  return setDeadline(db, ctx, { nodeId: input.nodeId, deadline: null });
}

// ---------------------------------------------------------------- periods

function requirePeriod(tx: Tx, periodId: string): Period {
  return toPeriod(requireRow(tx.db, 'periods', periodId));
}

const periodDates = (input: { startDate: string; endDate: string }): boolean => input.startDate <= input.endDate;

export const createPeriodInputSchema = z
  .object({ title: titleSchema, startDate: dateSchema, endDate: dateSchema })
  .refine(periodDates, 'A period cannot end before it starts.');
export type CreatePeriodInput = z.input<typeof createPeriodInputSchema>;

/** Creates a named span of time and the list that goes with it. */
export function createPeriod(db: AtlasDb, ctx: OperationContext, input: CreatePeriodInput): Period {
  const parsed = parseInput(createPeriodInputSchema, input);
  return mutate(db, ctx, 'period.create', (tx) => {
    const id = tx.newId();
    const row = insertRow(tx, 'periods', {
      id,
      title: parsed.title,
      start_date: parsed.startDate,
      end_date: parsed.endDate,
    });
    insertRow(tx, 'lists', { id: tx.newId(), title: parsed.title, kind: 'period', period_id: id });
    return toPeriod(row);
  });
}

export const editPeriodInputSchema = z.object({
  periodId: idSchema,
  title: titleSchema.optional(),
  startDate: dateSchema.optional(),
  endDate: dateSchema.optional(),
});
export type EditPeriodInput = z.input<typeof editPeriodInputSchema>;

/**
 * Renames a period or moves its dates. Items point at the period, not at
 * its dates, so everything scheduled to it moves with this one write.
 */
export function editPeriod(db: AtlasDb, ctx: OperationContext, input: EditPeriodInput): Period {
  const parsed = parseInput(editPeriodInputSchema, input);
  return mutate(db, ctx, 'period.edit', (tx) => {
    const period = requirePeriod(tx, parsed.periodId);
    const startDate = parsed.startDate ?? period.startDate;
    const endDate = parsed.endDate ?? period.endDate;
    if (startDate > endDate) throw new RuleError('invalid_input', 'A period cannot end before it starts.');
    if (startDate !== period.startDate || endDate !== period.endDate) assertCanSeePeriodContents(tx.db, tx.viewer, period.id);
    const row = updateRow(tx, 'periods', { id: period.id }, {
      title: parsed.title ?? period.title,
      start_date: startDate,
      end_date: endDate,
    });
    if (parsed.title !== undefined) {
      const list = selectRow(tx.db, `SELECT id FROM lists WHERE period_id = :id`, { id: period.id });
      if (list) updateRow(tx, 'lists', { id: list['id'] ?? null }, { title: parsed.title });
    }
    return toPeriod(row);
  });
}

export const periodIdInputSchema = z.object({ periodId: idSchema });
export type PeriodIdInput = z.input<typeof periodIdInputSchema>;

/**
 * Archives a period and its list. Items scheduled to it keep pointing at it.
 * A list that was archived already keeps its own date, which is how
 * `restorePeriod` tells it from one archived with the period.
 */
export function archivePeriod(db: AtlasDb, ctx: OperationContext, input: PeriodIdInput): Period {
  const parsed = parseInput(periodIdInputSchema, input);
  return mutate(db, ctx, 'period.archive', (tx) => {
    const period = requirePeriod(tx, parsed.periodId);
    if (period.archivedAt !== null) throw new RuleError('is_archived', `"${period.title}" is already archived.`);
    const row = updateRow(tx, 'periods', { id: period.id }, { archived_at: tx.now });
    const list = selectRow(tx.db, `SELECT id FROM lists WHERE period_id = :id AND archived_at IS NULL`, { id: period.id });
    if (list) updateRow(tx, 'lists', { id: list['id'] ?? null }, { archived_at: tx.now });
    return toPeriod(row);
  });
}

/**
 * Brings back an archived period, and its list when the two were archived
 * together. A list that was archived by itself before the period stays
 * archived, and `restoreList` brings it back. The other way round,
 * `restoreList` on the list of an archived period brings back the period too,
 * so no current list belongs to an archived period.
 */
export function restorePeriod(db: AtlasDb, ctx: OperationContext, input: PeriodIdInput): Period {
  const parsed = parseInput(periodIdInputSchema, input);
  return mutate(db, ctx, 'period.restore', (tx) => {
    const period = requirePeriod(tx, parsed.periodId);
    if (period.archivedAt === null) throw new RuleError('not_archived', `"${period.title}" is not archived.`);
    const row = updateRow(tx, 'periods', { id: period.id }, { archived_at: null });
    const list = selectRow(tx.db, `SELECT id FROM lists WHERE period_id = :id AND archived_at = :at`, { id: period.id, at: period.archivedAt });
    if (list) updateRow(tx, 'lists', { id: list['id'] ?? null }, { archived_at: null });
    return toPeriod(row);
  });
}

export const carryPeriodInputSchema = z.object({
  fromPeriodId: idSchema,
  toPeriodId: idSchema,
  /** Carry only these, for deciding one by one. Omit to carry everything unfinished. */
  nodeIds: z.array(idSchema).optional(),
});
export type CarryPeriodInput = z.input<typeof carryPeriodInputSchema>;

export interface CarryPeriodResult {
  readonly from: Period;
  readonly to: Period;
  readonly carried: NodeView[];
}

/**
 * Moves a period's unfinished items to another period in one step. Finished
 * and archived items stay where they were. An item that had slipped (the
 * old period ended while it was open) has its slip counted.
 */
export function carryPeriod(
  db: AtlasDb,
  ctx: OperationContext,
  input: CarryPeriodInput,
  /** Who is asking, if not the context's viewer. An agent carries only what it may read; the rest stays in the old period. */
  options: { viewer?: Viewer } = {},
): CarryPeriodResult {
  const parsed = parseInput(carryPeriodInputSchema, input);
  return mutate(db, ctx, 'period.carry', (tx) => {
    const from = requirePeriod(tx, parsed.fromPeriodId);
    const to = requirePeriod(tx, parsed.toPeriodId);
    if (from.id === to.id) throw new RuleError('invalid_input', 'Choose a different period to carry into.');
    let unfinished = selectNodes(
      tx.db,
      `v.period_id = :period AND v.status IN ('open', 'waiting')
       AND v.is_archived = 0 AND v.is_trashed = 0 AND v.merged_into IS NULL`,
      { period: from.id },
      tx.today,
    ).filter((node) => canView(node, stricterViewer(options.viewer, tx.viewer)));
    if (parsed.nodeIds !== undefined) {
      const wanted = new Set(parsed.nodeIds);
      const available = new Set(unfinished.map((node) => node.id));
      // Replayed from a device, an item the other device already carried,
      // finished, or removed is left out, and the rest are carried.
      // A direct call is refused whole, so its caller learns its list is stale.
      for (const id of wanted) {
        if (!available.has(id) && !replayAllows('partialCarry')) {
          throw new NotFoundError(`unfinished item in "${from.title}"`, id);
        }
      }
      unfinished = unfinished.filter((node) => wanted.has(node.id));
    }
    const carried = unfinished.map((node) => {
      updateRow(tx, 'nodes', { id: node.id }, {
        period_id: to.id,
        slip_count: node.slipped ? node.slipCount + 1 : node.slipCount,
      });
      return loadNode(tx.db, node.id, tx);
    });
    return { from, to, carried };
  });
}

// ------------------------------------------------------------------ slips

export const slipDecisionSchema = z.discriminatedUnion('kind', [
  /** Today becomes its window, and it goes on Do next if there is room. */
  z.object({ kind: z.literal('do_now') }).strict(),
  z.object({ kind: z.literal('new_window'), window: windowInputSchema }).strict(),
  z.object({ kind: z.literal('someday') }).strict(),
  z.object({ kind: z.literal('archive') }).strict(),
]);
export type SlipDecision = z.input<typeof slipDecisionSchema>;

export const resolveSlipInputSchema = z.object({ nodeId: idSchema, decision: slipDecisionSchema });
export type ResolveSlipInput = z.input<typeof resolveSlipInputSchema>;

export interface ResolveSlipResult {
  readonly node: NodeView;
  /** For `do_now`: false when Do next was full, so the caller can say so. */
  readonly addedToDoNext: boolean;
}

/**
 * Records the one decision a slipped item asks for, and counts the slip.
 * Refused when the item has not slipped.
 */
export function resolveSlip(db: AtlasDb, ctx: OperationContext, input: ResolveSlipInput): ResolveSlipResult {
  const parsed = parseInput(resolveSlipInputSchema, input);
  return mutate(db, ctx, `slip.resolve.${parsed.decision.kind}`, (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    // Slipped as the actor sees it: dates it may not see never make a node slipped for it.
    if (!loadNode(tx.db, node.id, tx).slipped) {
      throw new RuleError('not_slipped', `"${node.title}" has not slipped: it is not open with a window that has ended.`, {
        nodeId: node.id,
      });
    }
    return applySlipDecision(tx, node, parsed.decision, { slip_count: node.slipCount + 1 });
  });
}

/**
 * A slip decision that reached the server after the other device had already
 * resolved the same slip, or moved the window (U7). The later decision wins
 * as an ordinary edit, as R1 says for any field: its window, someday, or the
 * archive applies, and `do_now` puts the node on Do next, over the limit if
 * need be (R7). The slip is one event, so it is not counted again. Runs
 * inside the conflict policy's transaction.
 */
export function resolveSlipAgainIn(tx: Tx, input: ResolveSlipInput): ResolveSlipResult {
  const parsed = parseInput(resolveSlipInputSchema, input);
  const node = requireNode(tx.db, parsed.nodeId, tx, editable());
  return applySlipDecision(tx, node, parsed.decision, {});
}

function applySlipDecision(
  tx: Tx,
  node: NodeView,
  decision: z.output<typeof slipDecisionSchema>,
  counted: Row,
): ResolveSlipResult {
  let addedToDoNext = false;
  if (decision.kind === 'archive') {
    updateRow(tx, 'nodes', { id: node.id }, counted);
    archiveNodeIn(tx, node);
  } else if (decision.kind === 'someday') {
    updateRow(tx, 'nodes', { id: node.id }, { ...counted, ...windowPatch(tx, { kind: 'someday' }, node.id) });
  } else if (decision.kind === 'new_window') {
    updateRow(tx, 'nodes', { id: node.id }, { ...counted, ...windowPatch(tx, decision.window, node.id) });
    if (loadNode(tx.db, node.id, tx).slipped) {
      throw new RuleError('invalid_input', 'The new window has already ended.', { nodeId: node.id });
    }
  } else {
    updateRow(tx, 'nodes', { id: node.id }, { ...counted, ...windowPatch(tx, { kind: 'day', date: tx.today }, node.id) });
    const onDoNext = getRow(tx.db, 'list_entries', { list_id: DO_NEXT_LIST_ID, node_id: node.id }) !== undefined;
    if (onDoNext) {
      addedToDoNext = true;
    } else {
      try {
        addListEntryIn(tx, { listId: DO_NEXT_LIST_ID, nodeId: node.id });
        addedToDoNext = true;
      } catch (error) {
        if (!(error instanceof RuleError) || error.code !== 'do_next_full') throw error;
      }
    }
  }
  return { node: loadNode(tx.db, node.id, tx), addedToDoNext };
}

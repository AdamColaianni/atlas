import { z } from 'zod';
import { effectiveTimeZone } from './clock.js';
import { dateInTimeZone, noonInTimeZone } from './dates.js';
import { RuleError } from './errors.js';
import { insertRow, mutate, parseInput, selectRow, updateRow, type AtlasDb, type Tx } from './events.js';
import { dropFromDoNext } from './internal.js';
import { addRhythmStep, rhythmStepOf } from './rhythm.js';
import { loadNode, newestDone, privacyClause, requireNode, toRoutineLogEntry } from './rows.js';
import { editable, replayAllows } from './sync-replay.js';
import { dateSchema, idSchema, timestampSchema, type NodeView, type OperationContext, type RoutineLogEntry } from './types.js';

/** Doing: mark done, reopen, log a routine, set waiting. */

function requireDoable(node: NodeView): void {
  if (node.status === null) {
    throw new RuleError(
      'not_doable',
      `"${node.title}" is something kept, not something to do. Only tasks, routines, and project topics have a status.`,
      { nodeId: node.id },
    );
  }
}

export const markDoneInputSchema = z.object({
  nodeId: idSchema,
  /** When it was finished, if not now. */
  doneAt: timestampSchema.optional(),
});
export type MarkDoneInput = z.input<typeof markDoneInputSchema>;

export interface MarkDoneResult {
  readonly node: NodeView;
  /**
   * The project topic's id when this was the last open task under it, so the
   * caller can ask once whether the project is finished. Null otherwise.
   * Counted from what the actor may see: for an agent, a hidden open task
   * does not count, so the answer says nothing about hidden tasks.
   */
  readonly projectMayBeFinished: string | null;
}

/**
 * Finishes a task or a project topic. It is finished everywhere it appears
 * and leaves Do next. A routine is never finished; use `logRoutine`.
 */
export function markDone(db: AtlasDb, ctx: OperationContext, input: MarkDoneInput): MarkDoneResult {
  const parsed = parseInput(markDoneInputSchema, input);
  return mutate(db, ctx, 'node.done', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    requireDoable(node);
    if (node.itemType === 'routine') {
      throw new RuleError('use_routine_log', `"${node.title}" is a routine. Log it instead; it stays open.`, {
        nodeId: node.id,
      });
    }
    if (node.status === 'done') {
      throw new RuleError('already_done', `"${node.title}" is already done.`, { nodeId: node.id, doneAt: node.doneAt });
    }
    updateRow(tx, 'nodes', { id: node.id }, { status: 'done', done_at: parsed.doneAt ?? tx.now });
    dropFromDoNext(tx, [node.id]);

    let projectMayBeFinished: string | null = null;
    if (node.kind === 'item' && node.topicId !== null) {
      const topic = loadNode(tx.db, node.topicId, tx);
      if (topic.isProject === true && topic.status !== 'done') {
        const open = selectRow(
          tx.db,
          `SELECT count(*) AS n FROM node_view v
           WHERE v.parent_id = :topic AND v.item_type = 'task' AND v.status <> 'done'
             AND v.archived_at IS NULL AND v.trashed_at IS NULL AND v.merged_into IS NULL
             AND ${privacyClause(tx.viewer)}`,
          { topic: topic.id },
        );
        if (Number(open?.['n'] ?? 0) === 0) projectMayBeFinished = topic.id;
      }
    }
    return { node: loadNode(tx.db, node.id, tx), projectMayBeFinished };
  });
}

export const reopenInputSchema = z.object({ nodeId: idSchema });
export type ReopenInput = z.input<typeof reopenInputSchema>;

/** Back to open, from done or from waiting. */
export function reopen(db: AtlasDb, ctx: OperationContext, input: ReopenInput): NodeView {
  const parsed = parseInput(reopenInputSchema, input);
  return mutate(db, ctx, 'node.reopen', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    requireDoable(node);
    if (node.status === 'open') {
      throw new RuleError('not_done', `"${node.title}" is already open.`, { nodeId: node.id });
    }
    const fields = { ...node.fields };
    delete fields['waitingOn'];
    updateRow(tx, 'nodes', { id: node.id }, { status: 'open', done_at: null, fields: JSON.stringify(fields) });
    return loadNode(tx.db, node.id, tx);
  });
}

export const setWaitingInputSchema = z.object({
  nodeId: idSchema,
  /** Who or what it waits on. Kept in the node's fields as `waitingOn`. */
  waitingOn: z.string().trim().min(1).max(500).optional(),
});
export type SetWaitingInput = z.input<typeof setWaitingInputSchema>;

/** Marks something to do as waiting on a person or an event. */
export function setWaiting(db: AtlasDb, ctx: OperationContext, input: SetWaitingInput): NodeView {
  const parsed = parseInput(setWaitingInputSchema, input);
  return mutate(db, ctx, 'node.waiting', (tx) => {
    const node = requireNode(tx.db, parsed.nodeId, tx, editable());
    requireDoable(node);
    if (node.status === 'done') {
      throw new RuleError('already_done', `"${node.title}" is done. Reopen it first.`, { nodeId: node.id });
    }
    const fields = { ...node.fields };
    if (parsed.waitingOn === undefined) delete fields['waitingOn'];
    else fields['waitingOn'] = parsed.waitingOn;
    updateRow(tx, 'nodes', { id: node.id }, { status: 'waiting', fields: JSON.stringify(fields) });
    return loadNode(tx.db, node.id, tx);
  });
}

export const logRoutineInputSchema = z.object({
  itemId: idSchema,
  /** When it was done, if not now. */
  doneAt: timestampSchema.optional(),
  /**
   * The day it was done, in the user's time zone, when only the day is known.
   * It goes before `doneAt`, which an app may send beside it for a server
   * that does not know this field.
   */
  doneOn: dateSchema.optional(),
});
export type LogRoutineInput = z.input<typeof logRoutineInputSchema>;

/**
 * Moves a routine's deadline, the date it is next due, on from a log that was
 * just written for `day`. `item` is the routine as it was before it. A log for
 * today sets it to today plus one step of the rhythm, whatever it was. One for
 * an earlier day, or that comes after one for a later day (another device's,
 * sent late), counts from the newest day in the log and only ever moves the
 * date later, so it never undoes a date set by hand. A routine with no date
 * gets none, and one whose rhythm has no step keeps the date it has.
 */
function moveNextDue(tx: Tx, item: NodeView, day: string, timeZone: string): void {
  const step = rhythmStepOf(item);
  const newest = newestDone(tx.db, item.id, tx.today);
  if (item.deadline === null || step === null || newest === null || day > tx.today) return;
  const newestDay = dateInTimeZone(new Date(newest), timeZone);
  const next = addRhythmStep(newestDay, step);
  const doneToday = day === tx.today && newestDay === day;
  if (doneToday || next > item.deadline) updateRow(tx, 'nodes', { id: item.id }, { deadline: next });
}

/**
 * Records that a routine was done once. Its status stays open, and its
 * deadline moves on by its rhythm (`moveNextDue`), in the same operation, so
 * undoing it takes both back. A day given alone is stored as noon of that day
 * in the user's time zone, or as now when it is today. A day that has not come
 * yet is refused.
 */
export function logRoutine(db: AtlasDb, ctx: OperationContext, input: LogRoutineInput): RoutineLogEntry {
  const parsed = parseInput(logRoutineInputSchema, input);
  return mutate(db, ctx, 'routine.log', (tx) => {
    const item = requireNode(tx.db, parsed.itemId, tx, { kind: 'item', ...editable() });
    if (item.itemType !== 'routine') {
      throw new RuleError('wrong_type', `"${item.title}" is not a routine.`, { nodeId: item.id, itemType: item.itemType });
    }
    const { timeZone } = effectiveTimeZone(tx.db);
    const given = parsed.doneOn === undefined || parsed.doneOn === tx.today ? undefined : noonInTimeZone(parsed.doneOn, timeZone);
    const doneAt = (parsed.doneOn === undefined ? parsed.doneAt : given) ?? tx.now;
    const day = parsed.doneOn ?? dateInTimeZone(new Date(doneAt), timeZone);
    if (day > tx.today && !replayAllows('futureLog')) {
      throw new RuleError('invalid_input', 'That day has not come yet. Choose today or an earlier day.', { day, today: tx.today });
    }
    const entry = insertRow(tx, 'routine_log', { id: tx.newId(), item_id: item.id, done_at: doneAt });
    dropFromDoNext(tx, [item.id]);
    moveNextDue(tx, item, day, timeZone);
    return toRoutineLogEntry(entry);
  });
}

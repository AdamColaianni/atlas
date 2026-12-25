import { z } from 'zod';
import { RuleError } from './errors.js';
import { insertRow, mutate, parseInput, selectRow, updateRow, type AtlasDb } from './events.js';
import { dropFromDoNext } from './internal.js';
import { loadNode, privacyClause, requireNode, toRoutineLogEntry } from './rows.js';
import { editable } from './sync-replay.js';
import { idSchema, timestampSchema, type NodeView, type OperationContext, type RoutineLogEntry } from './types.js';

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
  doneAt: timestampSchema.optional(),
});
export type LogRoutineInput = z.input<typeof logRoutineInputSchema>;

/** Records that a routine was done once. Its status stays open. */
export function logRoutine(db: AtlasDb, ctx: OperationContext, input: LogRoutineInput): RoutineLogEntry {
  const parsed = parseInput(logRoutineInputSchema, input);
  return mutate(db, ctx, 'routine.log', (tx) => {
    const item = requireNode(tx.db, parsed.itemId, tx, { kind: 'item', ...editable() });
    if (item.itemType !== 'routine') {
      throw new RuleError('wrong_type', `"${item.title}" is not a routine.`, { nodeId: item.id, itemType: item.itemType });
    }
    const entry = insertRow(tx, 'routine_log', { id: tx.newId(), item_id: item.id, done_at: parsed.doneAt ?? tx.now });
    dropFromDoNext(tx, [item.id]);
    return toRoutineLogEntry(entry);
  });
}

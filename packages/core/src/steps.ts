import { z } from 'zod';
import { RuleError } from './errors.js';
import { insertRow, mutate, parseInput, selectRows, updateRow, type AtlasDb, type Tx } from './events.js';
import { requireStep } from './privacy.js';
import { positionFor, requireNode, toStep } from './rows.js';
import { editable, refuseWithdrawn, replayAllows } from './sync-replay.js';
import { idSchema, placementSchema, titleSchema, type OperationContext, type Placement, type Step } from './types.js';

/**
 * Steps: the checklist inside an item. Not a tree level. The feature was
 * withdrawn: no screen or tool shows a way to make one, and a new one is
 * refused. The ones made before stay, and an operation that made one before
 * still replays (`refuseWithdrawn`).
 */

function stepSiblings(tx: Tx, itemId: string): { id: string; position: string }[] {
  return selectRows(tx.db, `SELECT id, position FROM steps WHERE item_id = :id ORDER BY position, id`, {
    id: itemId,
  }).map((row) => ({ id: String(row['id']), position: String(row['position']) }));
}

/**
 * A step that is not removed, on an item the actor may see and that is not in
 * the trash. Replayed from a device (U1), the item may be in the trash,
 * and, for an edit, a tick, or a reorder, the step may be removed: the change
 * applies and the step stays where it is. Removing a removed step is always
 * refused, so a second removal is told apart as a duplicate.
 */
function liveStep(tx: Tx, stepId: string, options: { removing?: boolean } = {}): Step {
  // The item first, so a step on a hidden item is refused as missing before its title is used.
  const step = requireStep(tx, stepId);
  requireNode(tx.db, step.itemId, tx, editable());
  const allowRemoved = options.removing !== true && replayAllows('trashedEdits');
  if (step.removedAt !== null && !allowRemoved) {
    throw new RuleError('is_trashed', `The step "${step.title}" was removed.`, { stepId });
  }
  return step;
}

export function addStepIn(tx: Tx, itemId: string, title: string, place: Placement = 'end'): Step {
  refuseWithdrawn('step');
  const item = requireNode(tx.db, itemId, tx, { kind: 'item' });
  return toStep(
    insertRow(tx, 'steps', {
      id: tx.newId(),
      item_id: item.id,
      title,
      position: positionFor(stepSiblings(tx, item.id), place),
    }),
  );
}

export const addStepInputSchema = z.object({
  itemId: idSchema,
  title: titleSchema,
  place: placementSchema.default('end'),
});
export type AddStepInput = z.input<typeof addStepInputSchema>;

export function addStep(db: AtlasDb, ctx: OperationContext, input: AddStepInput): Step {
  const parsed = parseInput(addStepInputSchema, input);
  return mutate(db, ctx, 'step.add', (tx) => addStepIn(tx, parsed.itemId, parsed.title, parsed.place));
}

export const editStepInputSchema = z.object({ stepId: idSchema, title: titleSchema });
export type EditStepInput = z.input<typeof editStepInputSchema>;

export function editStep(db: AtlasDb, ctx: OperationContext, input: EditStepInput): Step {
  const parsed = parseInput(editStepInputSchema, input);
  return mutate(db, ctx, 'step.edit', (tx) => {
    const step = liveStep(tx, parsed.stepId);
    return toStep(updateRow(tx, 'steps', { id: step.id }, { title: parsed.title }));
  });
}

export const tickStepInputSchema = z.object({
  stepId: idSchema,
  /** False unticks it. */
  done: z.boolean().default(true),
});
export type TickStepInput = z.input<typeof tickStepInputSchema>;

export function tickStep(db: AtlasDb, ctx: OperationContext, input: TickStepInput): Step {
  const parsed = parseInput(tickStepInputSchema, input);
  return mutate(db, ctx, parsed.done ? 'step.tick' : 'step.untick', (tx) => {
    const step = liveStep(tx, parsed.stepId);
    if (parsed.done === (step.doneAt !== null)) return step;
    return toStep(updateRow(tx, 'steps', { id: step.id }, { done_at: parsed.done ? tx.now : null }));
  });
}

export const reorderStepInputSchema = z.object({ stepId: idSchema, place: placementSchema });
export type ReorderStepInput = z.input<typeof reorderStepInputSchema>;

export function reorderStep(db: AtlasDb, ctx: OperationContext, input: ReorderStepInput): Step {
  const parsed = parseInput(reorderStepInputSchema, input);
  return mutate(db, ctx, 'step.reorder', (tx) => {
    const step = liveStep(tx, parsed.stepId);
    const position = positionFor(stepSiblings(tx, step.itemId), parsed.place, step.id);
    return toStep(updateRow(tx, 'steps', { id: step.id }, { position }));
  });
}

export const stepIdInputSchema = z.object({ stepId: idSchema });
export type StepIdInput = z.input<typeof stepIdInputSchema>;

/** Removes a step from its item. The row is kept until the trash is emptied. */
export function removeStep(db: AtlasDb, ctx: OperationContext, input: StepIdInput): Step {
  const parsed = parseInput(stepIdInputSchema, input);
  return mutate(db, ctx, 'step.remove', (tx) => {
    const step = liveStep(tx, parsed.stepId, { removing: true });
    return toStep(updateRow(tx, 'steps', { id: step.id }, { removed_at: tx.now }));
  });
}

/** Brings back a removed step. */
export function restoreStep(db: AtlasDb, ctx: OperationContext, input: StepIdInput): Step {
  const parsed = parseInput(stepIdInputSchema, input);
  return mutate(db, ctx, 'step.restore', (tx) => {
    const step = requireStep(tx, parsed.stepId);
    if (step.removedAt === null) {
      throw new RuleError('not_archived', `The step "${step.title}" was not removed.`, { stepId: step.id });
    }
    return toStep(updateRow(tx, 'steps', { id: step.id }, { removed_at: null }));
  });
}

import { NotFoundError, RuleError } from './errors.js';
import {
  EVENT_COLUMNS,
  getRow,
  invertAll,
  mutate,
  parseInput,
  sameWriter,
  selectRow,
  selectRows,
  toEvent,
  updateRow,
  type AtlasDb,
} from './events.js';
import { assertCanSeeBatch, assertCanSeeOperation } from './privacy.js';
import { idSchema, type AtlasEvent, type OperationContext } from './types.js';
import type { Tx } from './events.js';

/**
 * Undo. Each call reverses recorded events and records the reversal as new
 * events. The checks run here, inside the undo's own transaction, so no
 * caller can leave them out:
 *
 * - For an agent, the batch or operation must hold only changes it may read
 *   (`assertCanSeeBatch`, `assertCanSeeOperation`); otherwise `not_found`,
 *   as if it did not exist.
 * - An `agent:` actor may undo only its own work: every event in the batch
 *   or operation must have been made by that same agent name from the same
 *   device. Otherwise `forbidden`. The user may undo anything, from any
 *   device.
 */

/** Who wrote something: its actor and the device it came from. */
interface Writer {
  readonly actor: unknown;
  readonly deviceId: unknown;
}

/** Refuses an agent's undo of anything another writer did, including the same agent name on another device. */
function requireOwnWork(tx: Tx, writers: readonly Writer[], what: string): void {
  if (!tx.actor.startsWith('agent:')) return;
  if (writers.every((writer) => sameWriter(writer.actor, writer.deviceId, tx.actor, tx.deviceId))) return;
  throw new RuleError(
    'forbidden',
    `This ${what} holds changes made by someone other than ${tx.actor} on this device. An agent undoes only its own changes; the user can undo it in the app.`,
  );
}

/**
 * Operations that cannot be undone. Emptying the trash deletes rows and
 * erases their text from the log, and a scrub erases text from the log, so
 * there is nothing to put back; and an undo that could put it back would
 * defeat them.
 */
const IRREVERSIBLE: Readonly<Record<string, string>> = {
  'trash.empty': 'Emptying the trash cannot be undone. What it removed is deleted for good.',
  'thought.scrub': 'A scrub cannot be undone. The scrubbed text is gone for good.',
};

/** Refuses to undo events that include an irreversible operation. In a batch, the refusal says the rest of it was left as it was. */
function refuseIrreversible(events: readonly AtlasEvent[], inBatch: boolean): void {
  for (const event of events) {
    const message = IRREVERSIBLE[event.op];
    if (message === undefined) continue;
    const said = inBatch ? `${message} This batch holds it, so the rest of the batch was left as it was.` : message;
    throw new RuleError('undo_conflict', said, { opId: event.opId, op: event.op });
  }
}

function writerOf(event: AtlasEvent): Writer {
  return { actor: event.actor, deviceId: event.device?.id ?? null };
}

/**
 * Undoing a log of a routine puts back the date it was next due before it. A
 * log written after it may have found that date moved already and left it, so
 * the date would then be missing that log's step. Such an undo is refused:
 * the later one is undone first. Asked once everything is reversed, so a
 * batch that holds both can be undone.
 */
function refuseLoggedSince(tx: Tx, events: readonly AtlasEvent[]): void {
  for (const { opId, seq, entity, before, after } of events) {
    if (entity !== 'routine_log' || before !== null || after === null) continue;
    const itemId = after['item_id'] ?? null;
    const moved = events.some((one) => one.opId === opId && one.entity === 'nodes' && one.entityId === itemId && one.before?.['deadline'] !== one.after?.['deadline']);
    if (!moved) continue;
    const later = selectRow(
      tx.db,
      `SELECT 1 AS found FROM routine_log r WHERE r.item_id = :item
       AND (SELECT max(e.seq) FROM events e WHERE e.entity = 'routine_log' AND e.entity_id = r.id AND e.before IS NULL) > :seq LIMIT 1`,
      { item: itemId, seq },
    );
    if (later) throw new RuleError('undo_conflict', 'This routine was logged again after that. Undo the later log first.', { opId, loggedSince: true });
  }
}

export interface UndoResult {
  /** How many row changes were reversed. */
  readonly reversed: number;
  /** The op_id of the undo itself. Undoing that operation redoes the work. */
  readonly opId: string;
}

/**
 * Reverses everything a batch did, newest change first, and records the
 * reversal as new events. Refused if the batch was already undone, if a
 * later change outside the batch touched the same columns, or, for an agent,
 * with `private` when the batch holds a change it may not read.
 */
export function undoBatch(db: AtlasDb, ctx: OperationContext, batchId: string): UndoResult {
  const id = parseInput(idSchema, batchId);
  return mutate(db, ctx, 'batch.undo', (tx) => {
    const batch = getRow(tx.db, 'batches', { id });
    if (!batch) throw new NotFoundError('batch', id);
    assertCanSeeBatch(tx.db, tx.viewer, id);
    if (batch['undone_at'] !== null) {
      throw new RuleError('already_undone', 'This batch was already undone.', { batchId: id });
    }
    const events = selectRows(
      tx.db,
      `SELECT ${EVENT_COLUMNS} FROM events e WHERE e.batch_id = :id AND e.entity <> 'batches' ORDER BY e.seq DESC`,
      { id },
    ).map(toEvent);
    requireOwnWork(tx, [{ actor: batch['actor'], deviceId: batch['device_id'] }, ...events.map(writerOf)], 'batch');
    refuseIrreversible(events, true);
    const reversed = invertAll(tx, events);
    refuseLoggedSince(tx, events);
    updateRow(tx, 'batches', { id }, { undone_at: tx.now });
    return { reversed, opId: tx.opId };
  });
}

/**
 * Reverses one operation call, identified by the `opId` on its events. This
 * also redoes an undo, since an undo is itself an operation. For an agent,
 * refused with `private` when the operation changed something it may not read.
 */
export function undoOperation(db: AtlasDb, ctx: OperationContext, opId: string): UndoResult {
  const id = parseInput(idSchema, opId);
  return mutate(db, ctx, 'operation.undo', (tx) => {
    const events = selectRows(tx.db, `SELECT ${EVENT_COLUMNS} FROM events e WHERE e.op_id = :id ORDER BY e.seq DESC`, {
      id,
    }).map(toEvent);
    if (events.length === 0) throw new NotFoundError('operation', id);
    assertCanSeeOperation(tx.db, tx.viewer, id);
    requireOwnWork(tx, events.map(writerOf), 'operation');
    refuseIrreversible(events, false);
    if (events.some((event) => event.op === 'batch.start')) {
      throw new RuleError('undo_conflict', 'Starting a batch cannot be undone; undo the batch instead.');
    }
    const reversed = invertAll(tx, events);
    refuseLoggedSince(tx, events);
    return { reversed, opId: tx.opId };
  });
}

import { z } from 'zod';
import { effectiveTimeZone } from '../clock.js';
import { addDays, dateInTimeZone } from '../dates.js';
import { NotFoundError } from '../errors.js';
import { PENDING_SEQ_BASE, getRow, parseInput, selectRow, selectRows, type AtlasDb } from '../events.js';
import { placeholders } from '../internal.js';
import { isOperationName, operationRefs, operations } from '../operations.js';
import type { VisibilityRefs } from '../privacy.js';
import { isAgentViewer, loadNode } from '../rows.js';
import { SCRUBBED_MARK } from '../scrub.js';
import { statement } from '../statements.js';
import { aimedAt, alreadyAsAsked } from '../sync-policy.js';
import { refsReadable } from '../sync-places.js';
import { actorSchema, dateSchema, idSchema, viewerSchema, type DeviceRef, type OperationContext, type Row } from '../types.js';
import { getDeviceId, getPending, type PendingOperation } from './state.js';

/**
 * Dropped changes (case U9 of docs/sync-operations.md).
 *
 * A device shows a change as made before the server has judged it. When the
 * server then drops or refuses the operation, the change is taken back out
 * of the copy. If the user would notice that, the device keeps one small row
 * here, so the "what changed" view can say so in one quiet line ("Moving
 * 'Varnish refresh' did not apply: it was changed on your phone"). Nothing else
 * follows from it: no notice, and nothing in the engine's state.
 *
 * What is not recorded:
 * - A drop that lost nothing, because what the operation asked for is
 *   already so on the server (marked done twice, trashed twice, a link both
 *   devices made, something trashed here that the other device had removed
 *   for good). `asAskedOf` in sync-asked.ts says for every operation how
 *   that is told; the device asks it (`alreadyAsAsked`) of its copy once the
 *   operation's effect is out of it.
 * - A drop aimed at a thing that is not there any more. A row never names a
 *   thing that was removed for good, whichever came first, the removal or
 *   the answer, so there is nothing left for it to say.
 * - A stale edit of a scrubbed place (`scrubbed`): the scrub's own notice
 *   says what happened there, and a row here would be one more thing about
 *   a place the user asked to have erased.
 * - An operation the server already has (`duplicate_operation`).
 *
 * The row is this device's own bookkeeping, like the queue (`sync_pending`):
 * it is written here with no event, it is never synced, and no snapshot
 * holds it or replaces it. It holds no typed text beyond the title of what
 * the operation was aimed at, and never a thought's text. That title is the
 * one the server holds, never one still queued here. A scrub or an emptied
 * trash that covers a thing a row names deletes the row (`forgetDropped` in
 * scrub.ts).
 */

/** Codes of drops the user is not told about. See above. */
const UNRECORDED_CODES: ReadonlySet<string> = new Set(['scrubbed', 'duplicate_operation']);

/** How many rows a copy keeps. The oldest go first. */
const KEPT_ROWS = 500;
/** How many rows of an undone batch are read for the ids it touched. */
const UNDONE_ROWS = 200;

export type DroppedTargetKind = 'node' | 'step' | 'thought' | 'list' | 'period' | 'batch' | 'operation';

export interface DroppedTarget {
  readonly kind: DroppedTargetKind;
  readonly id: string;
}

/** What was read of a dropped operation while its effect was still on the copy. */
export interface DroppedDraft {
  readonly op: PendingOperation;
  readonly code: string;
  readonly target: DroppedTarget | null;
  readonly refs: VisibilityRefs;
  /** Every row id the operation touched or named, gone or not. */
  readonly ids: readonly string[];
  /** For an undo, the rows the undone work wrote, in order: the first with a title stands for it. */
  readonly undone: readonly { readonly entity: string; readonly id: string }[];
  readonly readable: boolean;
}

const TITLED: Readonly<Record<string, 'nodes' | 'steps' | 'lists' | 'periods'>> = {
  node: 'nodes',
  step: 'steps',
  list: 'lists',
  period: 'periods',
};

/** A row's title. One that was scrubbed whole is no title. */
function titleIn(row: Row | null | undefined): string | null {
  const title = row?.['title'];
  return typeof title === 'string' && title !== '' && title !== SCRUBBED_MARK ? title : null;
}

/**
 * The title the server holds for a thing: the row's, less anything this
 * device's queue did to it. While the queue is applied here, the row as it
 * was is the `before` of the queue's first event on it, and a thing the
 * queue made has no title the server knows. An item and a step that changed
 * level share an id, so both tables are read.
 */
function serverTitle(db: AtlasDb, kind: DroppedTargetKind, id: string): string | null {
  const table = TITLED[kind];
  if (table === undefined) return null;
  const tables = table === 'nodes' ? ['nodes', 'steps'] : table === 'steps' ? ['steps', 'nodes'] : [table];
  for (const entity of tables) {
    const queued = selectRow(db, `SELECT before FROM events WHERE seq > :base AND entity = :entity AND entity_id = :id ORDER BY seq LIMIT 1`, {
      base: PENDING_SEQ_BASE,
      entity,
      id,
    });
    const row =
      queued === undefined
        ? selectRow(db, `SELECT title FROM ${entity} WHERE id = :id`, { id })
        : typeof queued['before'] === 'string'
          ? (JSON.parse(queued['before']) as Row)
          : null;
    const title = titleIn(row);
    if (title !== null) return title;
  }
  return null;
}

/** The tables whose rows a record may name. An id is unique across them, but for a node and a step that changed level. */
const NAMED_TABLES = ['nodes', 'steps', 'thoughts', 'lists', 'periods', 'links'] as const;

/**
 * Whether anything still has the id. A thing whose creation went to the
 * Inbox counts: the thought standing in for it took its id.
 */
function isThere(db: AtlasDb, id: string): boolean {
  return NAMED_TABLES.some((table) => selectRow(db, `SELECT 1 AS found FROM ${table} WHERE id = :id`, { id }) !== undefined);
}

/** Whether the target can still be named. A batch or an operation is work, not a thing, and is never removed. */
function targetIsThere(db: AtlasDb, target: { readonly kind: string; readonly id: string } | null): boolean {
  return target === null || target.kind === 'batch' || target.kind === 'operation' || isThere(db, target.id);
}

const THING_REFS: readonly (keyof VisibilityRefs)[] = ['nodes', 'steps', 'thoughts', 'lists', 'links'];

/** What a stored row says it names, less everything that is gone. */
function stillNamed(db: AtlasDb, refs: VisibilityRefs, ids: readonly string[]): { refs: VisibilityRefs; ids: string[] } {
  const kept = Object.entries(refs).map(([kind, named]) => [
    kind,
    THING_REFS.includes(kind as keyof VisibilityRefs) ? (named as readonly string[]).filter((id) => isThere(db, id)) : named,
  ]);
  return { refs: Object.fromEntries(kept) as VisibilityRefs, ids: ids.filter((id) => isThere(db, id)) };
}

const ROW_ENTITIES = `('nodes', 'steps', 'thoughts', 'lists', 'periods', 'links')`;

/** The ids of the rows an operation or a batch wrote, as far as the log here holds them. */
function rowsWrittenBy(db: AtlasDb, filter: { opId: string } | { batchId: string }): { entity: string; id: string }[] {
  const where = 'opId' in filter ? 'op_id = :key' : 'batch_id = :key';
  return selectRows(
    db,
    `SELECT DISTINCT entity, entity_id FROM events WHERE ${where} AND entity IN ${ROW_ENTITIES} ORDER BY seq LIMIT :limit`,
    { key: 'opId' in filter ? filter.opId : filter.batchId, limit: UNDONE_ROWS },
  ).map((row) => ({ entity: String(row['entity']), id: String(row['entity_id']) }));
}

function targetOf(op: PendingOperation): DroppedTarget | null {
  const input = (typeof op.input === 'object' && op.input !== null ? op.input : {}) as Record<string, unknown>;
  if (op.name === 'undoBatch' && typeof input['batchId'] === 'string') return { kind: 'batch', id: input['batchId'] };
  if (op.name === 'undoOperation' && typeof input['opId'] === 'string') return { kind: 'operation', id: input['opId'] };
  const aim = aimedAt(op.name, op.input);
  if (aim === null) return null;
  if ('node' in aim) return { kind: 'node', id: aim.node };
  if ('step' in aim) return { kind: 'step', id: aim.step };
  if ('thought' in aim) return { kind: 'thought', id: aim.thought };
  if ('list' in aim) return { kind: 'list', id: aim.list };
  return { kind: 'period', id: aim.period };
}

/**
 * Reads what a dropped operation was aimed at and what it wrote, while the
 * copy still shows it as made. Titles are not read here: the rows may hold
 * what is only typed on this device (`serverTitle`). Null when the drop is
 * one the user is not told about by its code.
 */
export function draftDropped(db: AtlasDb, op: PendingOperation, code: string): DroppedDraft | null {
  if (UNRECORDED_CODES.has(code)) return null;
  let refs: VisibilityRefs = {};
  if (isOperationName(op.name)) {
    const parsed = operations[op.name].input.safeParse(op.input);
    if (parsed.success) refs = operationRefs(operations[op.name], parsed.data);
  }
  const target = targetOf(op);
  const ids = new Set<string>();
  for (const kind of ['nodes', 'thoughts', 'steps', 'lists', 'links'] as const) for (const id of refs[kind] ?? []) ids.add(id);
  if (target !== null && target.kind !== 'batch' && target.kind !== 'operation') ids.add(target.id);
  // What the operation itself wrote here, and for an undo, what the undone work wrote.
  const written = rowsWrittenBy(db, { opId: op.opId });
  const undone = target?.kind === 'operation' ? rowsWrittenBy(db, { opId: target.id }) : target?.kind === 'batch' ? rowsWrittenBy(db, { batchId: target.id }) : [];
  for (const row of [...written, ...undone]) ids.add(row.id);
  return { op, code, target, refs, ids: [...ids], undone, readable: refsReadable(db, refs) };
}

const TITLED_ENTITIES: Readonly<Record<string, DroppedTargetKind>> = { nodes: 'node', steps: 'step', lists: 'list', periods: 'period' };

/** The title a row keeps: its target's, or for an undo, which names no one place, that of the first titled thing the undone work wrote. */
function titleFor(db: AtlasDb, draft: DroppedDraft): string | null {
  const own = draft.target === null ? null : serverTitle(db, draft.target.kind, draft.target.id);
  if (own !== null) return own;
  for (const row of draft.undone) {
    const kind = TITLED_ENTITIES[row.entity];
    const title = kind === undefined ? null : serverTitle(db, kind, row.id);
    if (title !== null) return title;
  }
  return null;
}

function contextOf(op: PendingOperation, deviceId: string): OperationContext {
  return {
    actor: actorSchema.parse(op.actor),
    deviceId,
    opId: op.opId,
    now: new Date(op.at),
    baseSeq: op.base,
    ...(op.batchId !== null ? { batchId: op.batchId } : {}),
  };
}

/**
 * The writer of the newest change this copy's log holds, made after the
 * operation's base by someone else, to a row the record names: the change it
 * most likely lost to. Null when the log cannot tell.
 */
function conflictingWriter(db: AtlasDb, draft: DroppedDraft, deviceId: string): { deviceId: string | null; actor: string } | null {
  if (draft.ids.length === 0) return null;
  const { sql, params } = placeholders('i', draft.ids);
  const row = selectRow(
    db,
    `SELECT e.device_id AS device_id, e.actor AS actor FROM events e
     WHERE e.seq > :after AND e.seq < :pending AND e.op_id <> :op AND e.entity_id IN (${sql})
       AND NOT (e.device_id IS :device AND e.actor = :actor)
     ORDER BY e.seq DESC LIMIT 1`,
    { ...params, after: draft.op.base, pending: PENDING_SEQ_BASE, op: draft.op.opId, device: deviceId, actor: draft.op.actor },
  );
  if (row === undefined) return null;
  return { deviceId: typeof row['device_id'] === 'string' ? row['device_id'] : null, actor: String(row['actor']) };
}

/**
 * Decides whether the user would notice the drop, now that the operation's
 * effect is out of the copy and the server's state is in, and stores the
 * row if so. Returns whether it stored one. `options.always` skips the
 * question, for a drop that made the copy diverge.
 *
 * A row names only what is there now. With its target gone nothing is
 * stored, and any other id that is gone is left out; who it lost to and
 * whether an agent may read it are judged before that, on everything the
 * operation named.
 */
export function finishDropped(db: AtlasDb, draft: DroppedDraft, deviceId: string, at: string, options: { always?: boolean } = {}): boolean {
  const { op, code } = draft;
  if (options.always !== true && alreadyAsAsked(db, { ctx: contextOf(op, deviceId), name: op.name, input: op.input, code })) return false;
  if (!targetIsThere(db, draft.target)) return false;
  const by = conflictingWriter(db, draft, deviceId);
  const stored = statement(
    db,
    `INSERT OR IGNORE INTO sync_dropped
       (op_id, name, code, at, made_at, actor, target_kind, target_id, title, refs, by_device_id, by_actor, agent_readable)
     VALUES (:op_id, :name, :code, :at, :made_at, :actor, :target_kind, :target_id, :title, :refs, :by_device_id, :by_actor, :agent_readable)`,
  ).run({
    op_id: op.opId,
    name: op.name,
    code,
    at,
    made_at: op.at,
    actor: op.actor,
    target_kind: draft.target?.kind ?? null,
    target_id: draft.target?.id ?? null,
    title: titleFor(db, draft),
    refs: JSON.stringify(stillNamed(db, draft.refs, draft.ids)),
    by_device_id: by?.deviceId ?? null,
    by_actor: by?.actor ?? null,
    // Readable when it was made and readable now: either alone is not enough.
    agent_readable: draft.readable && refsReadable(db, draft.refs) ? 1 : 0,
  });
  statement(
    db,
    `DELETE FROM sync_dropped WHERE op_id IN (SELECT op_id FROM sync_dropped ORDER BY at DESC, op_id DESC LIMIT -1 OFFSET :kept)`,
  ).run({ kept: KEPT_ROWS });
  return Number(stored.changes) > 0;
}

export const recordDroppedInputSchema = z
  .object({ opId: idSchema, code: z.string().min(1).max(200), at: z.iso.datetime().optional() })
  .strict();
export type RecordDroppedInput = z.input<typeof recordDroppedInputSchema>;

/**
 * Stores the row for a queued operation whose drop the copy could not take
 * in a rebase (a scrub the server dropped: the copy diverges, and a snapshot
 * replaces it). Called by the sync client before it asks for the snapshot,
 * while the operation is still queued. Device-local bookkeeping: no event.
 * Returns whether a row was stored.
 */
export function recordDroppedOperation(db: AtlasDb, input: RecordDroppedInput): boolean {
  const parsed = parseInput(recordDroppedInputSchema, input);
  const deviceId = getDeviceId(db);
  const op = getPending(db, parsed.opId);
  if (deviceId === null || op === null) return false;
  const draft = draftDropped(db, op, parsed.code);
  if (draft === null) return false;
  return finishDropped(db, draft, deviceId, parsed.at ?? new Date().toISOString(), { always: true });
}

/** The rows of these ids that are still stored: a queued scrub or emptying run again may have deleted one just written. */
export function stillRecorded(db: AtlasDb, opIds: readonly string[]): string[] {
  return opIds.filter((id) => selectRow(db, `SELECT 1 AS found FROM sync_dropped WHERE op_id = :id`, { id }) !== undefined);
}

/**
 * After a snapshot replaced the copy: a scrub or an emptied trash the device
 * never saw as events may be inside it, so every row is checked against the
 * new rows, before the queue runs again on top of them. A row whose target
 * is gone is deleted, and any other id that is gone is taken off it. A kept
 * title stays only while some row the record names still holds exactly that
 * title; otherwise the title is removed (a scrubbed title reads as the mark,
 * and its old wording must not outlive it here).
 */
export function reconcileDropped(db: AtlasDb): void {
  for (const row of selectRows(db, `SELECT op_id, target_kind, target_id, title, refs, agent_readable FROM sync_dropped`)) {
    const opId = String(row['op_id']);
    const target =
      typeof row['target_kind'] === 'string' && typeof row['target_id'] === 'string' ? { kind: row['target_kind'], id: row['target_id'] } : null;
    if (!targetIsThere(db, target)) {
      statement(db, `DELETE FROM sync_dropped WHERE op_id = :id`).run({ id: opId });
      continue;
    }
    const refs = storedRefs(row['refs']);
    const named = stillNamed(db, refs, storedIds(row['refs']));
    const title = typeof row['title'] === 'string' ? row['title'] : null;
    const held =
      title !== null &&
      [...named.ids, ...(target === null ? [] : [target.id])].some((id) =>
        Object.keys(TITLED_ENTITIES).some(
          (table) => selectRow(db, `SELECT 1 AS found FROM ${table} WHERE id = :id AND title = :title`, { id, title }) !== undefined,
        ),
      );
    statement(db, `UPDATE sync_dropped SET title = :title, refs = :refs, agent_readable = :readable WHERE op_id = :id`).run({
      id: opId,
      title: held ? title : null,
      refs: JSON.stringify(named),
      // Judged on everything the row named, before what is gone is taken off: leaving an id out never opens a row.
      readable: Number(row['agent_readable']) === 1 && refsReadable(db, refs) ? 1 : 0,
    });
  }
}

// -------------------------------------------------------------------- read

export const listDroppedInputSchema = z
  .object({
    /** The first and last day, as dates in the user's time zone. */
    from: dateSchema,
    to: dateSchema,
  })
  .strict()
  .refine((range) => range.from <= range.to, 'The range ends before it starts.');
export type ListDroppedInput = z.input<typeof listDroppedInputSchema>;

const droppedOptionsSchema = z.object({
  viewer: viewerSchema.optional(),
  /** For an agent reader: the agent, as `agent:<name>`. It is shown its own dropped changes and no one else's. */
  actor: actorSchema.optional(),
  now: z.date().optional(),
});
export type ListDroppedOptions = z.input<typeof droppedOptionsSchema>;

/** One change the server dropped after this device had shown it as made. */
export interface DroppedChange {
  readonly opId: string;
  /** The operation's registry name, such as `moveNode`. */
  readonly operation: string;
  /** The code the server answered with, such as `not_found` or `undo_conflict`. */
  readonly code: string;
  /** When this device heard the answer, and that instant's date in the user's time zone. */
  readonly at: string;
  readonly date: string;
  /** When the change was made here. */
  readonly madeAt: string;
  /** Who made it: `user` or `agent:<name>`. */
  readonly actor: string;
  /** What it was aimed at. Null for a change aimed at no one thing (a setting, shorthand). */
  readonly target: DroppedTarget | null;
  /**
   * The title the server held for what it was aimed at when the answer came;
   * for an undo, of the first thing the undone work touched that was still
   * there. Null when there was none to keep (a thought has text, not a title).
   */
  readonly title: string | null;
  /** Where the thing is now, as `Area › Topic › Item`. Null when it is gone, or is not a node or a step. */
  readonly address: string | null;
  /** Who made the change it lost to, when this copy's log could tell. Null for an agent reader. */
  readonly by: { readonly device: DeviceRef | null; readonly actor: string; readonly thisDevice: boolean } | null;
}

function storedRefs(value: unknown): VisibilityRefs {
  try {
    const parsed = JSON.parse(String(value)) as { refs?: unknown };
    return typeof parsed.refs === 'object' && parsed.refs !== null ? (parsed.refs as VisibilityRefs) : {};
  } catch {
    return {};
  }
}

function storedIds(value: unknown): string[] {
  try {
    const parsed = JSON.parse(String(value)) as { ids?: unknown };
    return Array.isArray(parsed.ids) ? parsed.ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** The target of a row as ids to judge. A node and a step that changed level share an id, so the table that holds it decides. */
function targetRefs(target: DroppedTarget | null): VisibilityRefs {
  if (target === null) return {};
  switch (target.kind) {
    case 'node':
      return { nodes: [target.id] };
    case 'step':
      return { steps: [target.id] };
    case 'thought':
      return { thoughts: [target.id] };
    case 'list':
      return { lists: [target.id] };
    case 'batch':
      return { batches: [target.id] };
    case 'operation':
      return { operations: [target.id] };
    case 'period':
      return {};
  }
}

/** The address of a node, or of the item a step belongs to, as the reader may see it now. */
function addressNow(db: AtlasDb, target: DroppedTarget | null, viewer: 'user' | 'agent' | undefined, today: string): string | null {
  if (target === null || (target.kind !== 'node' && target.kind !== 'step')) return null;
  const step = getRow(db, 'steps', { id: target.id });
  const nodeId = step !== undefined && !getRow(db, 'nodes', { id: target.id }) ? String(step['item_id']) : target.id;
  try {
    return loadNode(db, nodeId, { today, viewer }).address;
  } catch (error) {
    if (error instanceof NotFoundError) return null;
    throw error;
  }
}

/**
 * The changes the server dropped that this device heard of between two
 * dates in the user's time zone, newest first.
 *
 * The user gets every row. An agent gets only its own dropped changes
 * (`options.actor`, as the facade lists only an agent's own failing
 * operations), and of those only the ones where it could read everything
 * the operation named when the row was written and can read it all now; who
 * it lost to is left out. With no actor given, an agent gets nothing.
 */
export function listDropped(db: AtlasDb, input: ListDroppedInput, options: ListDroppedOptions = {}): DroppedChange[] {
  const range = parseInput(listDroppedInputSchema, input);
  const reader = parseInput(droppedOptionsSchema, options);
  const agent = isAgentViewer(reader.viewer);
  if (agent && reader.actor === undefined) return [];
  const { timeZone } = effectiveTimeZone(db);
  const today = dateInTimeZone(reader.now ?? new Date(), timeZone);
  const here = getDeviceId(db);
  // No zone is more than a day from UTC, so this takes in every row the range can hold.
  const rows = selectRows(db, `SELECT * FROM sync_dropped WHERE at >= :lo AND at < :hi ORDER BY at DESC, op_id DESC`, {
    lo: `${addDays(range.from, -1)}T00:00:00.000Z`,
    hi: `${addDays(range.to, 2)}T00:00:00.000Z`,
  });
  const out: DroppedChange[] = [];
  for (const row of rows) {
    const at = String(row['at']);
    const date = dateInTimeZone(new Date(at), timeZone);
    if (date < range.from || date > range.to) continue;
    const actor = String(row['actor']);
    const target: DroppedTarget | null =
      typeof row['target_kind'] === 'string' && typeof row['target_id'] === 'string'
        ? { kind: row['target_kind'] as DroppedTargetKind, id: row['target_id'] }
        : null;
    if (agent) {
      if (actor !== reader.actor || Number(row['agent_readable']) !== 1) continue;
      // The stored flag is not trusted alone: what the row names is judged again, its target included.
      if (!refsReadable(db, storedRefs(row['refs'])) || !refsReadable(db, targetRefs(target))) continue;
    }
    const byActor = typeof row['by_actor'] === 'string' ? row['by_actor'] : null;
    const byDevice = typeof row['by_device_id'] === 'string' ? row['by_device_id'] : null;
    const deviceName = byDevice === null ? undefined : selectRow(db, `SELECT name FROM devices WHERE id = :id`, { id: byDevice })?.['name'];
    out.push({
      opId: String(row['op_id']),
      operation: String(row['name']),
      code: String(row['code']),
      at,
      date,
      madeAt: String(row['made_at']),
      actor,
      target,
      title: typeof row['title'] === 'string' ? row['title'] : null,
      address: addressNow(db, target, reader.viewer, today),
      by:
        agent || byActor === null
          ? null
          : {
              device: byDevice !== null && typeof deviceName === 'string' ? { id: byDevice, name: deviceName } : null,
              actor: byActor,
              thisDevice: byDevice !== null && byDevice === here,
            },
    });
  }
  return out;
}

import { z } from 'zod';
import { resolveClock } from './clock.js';
import { NotFoundError, RuleError, ServerClosedError } from './errors.js';
import { createIdFactory, ulid } from './ids.js';
import type { AtlasDb } from './sqlite.js';
import { statement } from './statements.js';
import {
  actorSchema,
  contextSchema,
  idSchema,
  type AtlasEvent,
  type Batch,
  type DeviceRef,
  type OperationContext,
  type Privacy,
  type Row,
  type Viewer,
} from './types.js';

/**
 * The event log. Every mutating operation runs inside `mutate`, which opens
 * one transaction, and changes rows only through `insertRow`, `updateRow`,
 * and `deleteRow`, each of which appends an event holding the row before and
 * after. Undo reads those events back and applies the inverse.
 */

export type { AtlasDb, AtlasStatement, SqlParams, SqlRunResult, SqlValue } from './sqlite.js';

/** Primary key columns of every table that operations write to. */
export const PRIMARY_KEYS = {
  nodes: ['id'],
  steps: ['id'],
  thoughts: ['id'],
  periods: ['id'],
  routine_log: ['id'],
  lists: ['id'],
  list_entries: ['list_id', 'node_id'],
  links: ['id'],
  attachments: ['id'],
  batches: ['id'],
  aliases: ['term', 'expansion'],
  settings: ['key'],
} as const satisfies Record<string, readonly string[]>;

export type TableName = keyof typeof PRIMARY_KEYS;

export function isTableName(value: string): value is TableName {
  return Object.hasOwn(PRIMARY_KEYS, value);
}

/** The state of one operation call: its transaction, actor, and clock. */
export interface Tx {
  readonly db: AtlasDb;
  readonly actor: string;
  /** The device the change is made from, or null (the system, the command line). Written to every event. */
  readonly deviceId: string | null;
  /** What the actor may read. Operations refuse to reach anything hidden from it. */
  readonly viewer: Viewer;
  readonly batchId: string | null;
  /** Operation name written to each event, for example `node.move`. */
  readonly op: string;
  /** Shared by every event this call writes: the context's `opId`, else a random one. */
  readonly opId: string;
  /** ISO 8601 UTC. */
  readonly now: string;
  /** `YYYY-MM-DD` in the configured time zone. */
  readonly today: string;
  /** The context's `baseSeq`: what the device that sent this had seen. Null for a change made any other way. */
  readonly baseSeq: number | null;
  /**
   * The key for a row this call creates. Derived from `opId` alone, so the
   * same operation on the same state hands out the same keys anywhere, at
   * whatever time it runs.
   */
  newId(): string;
  /**
   * The id of an event this call writes. A separate sequence from `newId`,
   * so the number of events written never shifts a row's key.
   */
  newEventId(): string;
}

/** Validates input with a zod schema, turning failures into a RuleError. */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new RuleError('invalid_input', z.prettifyError(result.error), { issues: result.error.issues });
  }
  return result.data;
}

function translateError(error: unknown): unknown {
  if (error instanceof RuleError || !(error instanceof Error)) return error;
  if (error instanceof z.ZodError) {
    return new RuleError('invalid_input', z.prettifyError(error), { issues: error.issues });
  }
  const message = error.message;
  if (message.includes('atlas:bad_parent')) {
    return new RuleError('bad_parent', 'A topic must sit in an area and an item in a topic.');
  }
  if (message.includes('atlas:steps_need_item')) {
    return new RuleError('wrong_kind', 'Only an item can hold steps.');
  }
  if (/constraint failed/i.test(message)) {
    return new RuleError('constraint', `The change breaks a data rule: ${message}`, { cause: message });
  }
  return error;
}

// ------------------------------------------- a server that takes no changes

/** `sync_state` keys of a server that is being restored, or that a device has shown to be behind (sync/restore.ts). */
export const RESTORE_OPEN = 'restore_open';
export const SERVER_BEHIND = 'server_behind';
/** The device events kept out of the log until the restore is done. See `recordEvent`. */
export const RESTORE_ASIDE = 'restore_aside';

/** The two changes that never wait: giving a device a token, and turning one off. */
export const DEVICE_OPS: ReadonlySet<string> = new Set(['device.add', 'device.revoke']);

/** Whether this server takes no changes now. Never true on a device's copy. */
export function isServerClosed(db: AtlasDb): boolean {
  return statement(db, `SELECT 1 AS found FROM sync_state WHERE key IN ('${RESTORE_OPEN}', '${SERVER_BEHIND}')`).get() !== undefined;
}

/** A stored event without its number: a row of `events` less `seq`. */
export type UnnumberedEvent = Readonly<Record<string, string | number | null>>;

export function eventsAside(db: AtlasDb): UnnumberedEvent[] {
  const value = statement(db, `SELECT value FROM sync_state WHERE key = '${RESTORE_ASIDE}'`).get()?.['value'];
  return typeof value === 'string' ? (JSON.parse(value) as UnnumberedEvent[]) : [];
}

export function setEventsAside(db: AtlasDb, events: readonly UnnumberedEvent[]): void {
  if (events.length === 0) statement(db, `DELETE FROM sync_state WHERE key = '${RESTORE_ASIDE}'`).run();
  else statement(db, `INSERT OR REPLACE INTO sync_state (key, value) VALUES ('${RESTORE_ASIDE}', :value)`).run({ value: JSON.stringify(events) });
}

/**
 * Runs `fn` in one transaction as the operation `op`. Everything `fn` writes
 * through the row helpers is logged; if it throws, nothing is kept.
 */
export function mutate<T>(db: AtlasDb, ctx: OperationContext, op: string, fn: (tx: Tx) => T): T {
  const context = parseInput(contextSchema, ctx);
  const host = hosts.get(db);
  // Inside a transaction core's sync code opened (`hostTransaction`), the
  // operation runs in a savepoint, so it can still fail alone. Any other open
  // transaction, or an operation already running, is refused.
  const hosted = host !== undefined && db.isTransaction && !host.running;
  if (db.isTransaction && !hosted) {
    throw new Error('Core operations open their own transaction and cannot run inside another.');
  }
  // On a device's copy every change goes through the sync code, which queues
  // it for the server in the same transaction. A plain operation there would
  // write events numbered as pending with no queued operation behind them, so
  // the next rebase would take them out and they would be lost.
  if (!hosted && isDeviceCopy(db)) {
    throw new Error(
      'This database is a device copy: run operations through runLocalOperation, which queues them for the server.',
    );
  }
  if (hosted) {
    db.exec('SAVEPOINT atlas_operation');
    host.running = true;
  } else {
    db.exec('BEGIN IMMEDIATE');
  }
  try {
    // Asked inside the transaction, so a restore opened by another process a moment ago counts. This is the one
    // place every change passes through, whatever route it came by.
    if (!DEVICE_OPS.has(op) && isServerClosed(db)) throw new ServerClosedError();
    const clock = resolveClock(db, context.now);
    const opId = context.opId ?? ulid(clock.instant);
    if (context.opId !== undefined && selectRow(db, `SELECT 1 AS found FROM events WHERE op_id = :id LIMIT 1`, { id: opId })) {
      throw new RuleError('duplicate_operation', 'This operation was already applied.', { opId });
    }
    const batchId = context.batchId ?? null;
    if (batchId !== null) {
      const batch = getRow(db, 'batches', { id: batchId });
      if (!batch) throw new NotFoundError('batch', batchId);
      if (batch['undone_at'] !== null) {
        throw new RuleError('batch_closed', 'This batch was undone and cannot take more changes.', { batchId });
      }
      // A batch is one writer's work, so undoing it undoes that writer's changes and nobody else's.
      if (!sameWriter(batch['actor'], batch['device_id'], context.actor, context.deviceId ?? null)) {
        throw new RuleError('forbidden', 'This batch was started by someone else and takes changes only from them.', {
          batchId,
        });
      }
    }
    // An agent always reads as an agent; the context can only make a caller see less.
    const viewer: Viewer = context.actor.startsWith('agent:') ? 'agent' : (context.viewer ?? 'user');
    const tx: Tx = {
      db,
      actor: context.actor,
      deviceId: context.deviceId ?? null,
      viewer,
      batchId,
      op,
      opId,
      now: clock.now,
      today: clock.today,
      baseSeq: context.baseSeq ?? null,
      newId: createIdFactory(opId, 'rows'),
      newEventId: createIdFactory(opId, 'events'),
    };
    const hiddenBefore = viewer === 'agent' ? hiddenWindows(db) : null;
    const result = fn(tx);
    if (hiddenBefore !== null) assertHiddenWindowsKept(db, hiddenBefore);
    db.exec(hosted ? 'RELEASE atlas_operation' : 'COMMIT');
    if (!hosted) retryOwedPurge(db);
    return result;
  } catch (error) {
    if (hosted) {
      if (db.isTransaction) db.exec('ROLLBACK TO atlas_operation; RELEASE atlas_operation');
    } else if (db.isTransaction) {
      db.exec('ROLLBACK');
    }
    throw translateError(error);
  } finally {
    if (hosted) host.running = false;
  }
}

/** Handles inside a `hostTransaction`, and whether an operation is running in it now. */
const hosts = new WeakMap<AtlasDb, { running: boolean }>();

/**
 * Runs `fn` in one transaction in which core operations may run, each in a
 * savepoint of its own. Only core's sync code calls this (running a local
 * operation together with its place in the queue, and a rebase, which must
 * be all or nothing); it is not exported from the package, so an ordinary
 * caller still gets "cannot run inside another" for a nested operation. If
 * `fn` throws, nothing it did is kept.
 */
export function hostTransaction<T>(db: AtlasDb, fn: () => T): T {
  if (db.isTransaction) throw new Error('A sync transaction cannot run inside another transaction.');
  db.exec('BEGIN IMMEDIATE');
  hosts.set(db, { running: false });
  let result: T;
  try {
    result = fn();
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    hosts.delete(db);
  }
  retryOwedPurge(db);
  return result;
}

// ------------------------------------------------------ freed text in the file

const PURGE_OWED = 'purge_owed';

/**
 * Pushes freed text out of the file after a transaction that erased some
 * (a scrub, emptying the trash, a snapshot loaded over a copy): a checkpoint
 * that truncates the write-ahead log, when the database has one. Freed pages
 * were already zeroed by `secure_delete`. On the server it also removes the
 * backups that still hold the text (`alsoPurge`). Returns whether both are done.
 *
 * It never waits: the busy timeout is set to zero for the checkpoint, so a
 * reader on another connection that keeps the log from being truncated
 * leaves it as it is, and `sync_state` records that a purge is owed. Every
 * later commit through `mutate` or `hostTransaction`, and `setUpDatabase`,
 * tries again (`retryOwedPurge`). Inside a transaction a checkpoint cannot
 * run, so it only records the debt.
 */
export function purgeFreedText(db: AtlasDb): boolean {
  if (db.isTransaction) {
    setPurgeOwed(db, true);
    return false;
  }
  // Cleared first, so the checkpoint truncates this write too.
  setPurgeOwed(db, false);
  const logClean = truncateLog(db);
  const copiesClean = purgeCopies(db);
  if (!logClean || !copiesClean) setPurgeOwed(db, true);
  return logClean && copiesClean;
}

function truncateLog(db: AtlasDb): boolean {
  // A rollback journal is emptied by every commit; an in-memory database has no file.
  if (db.prepare('PRAGMA journal_mode').get()?.['journal_mode'] !== 'wal') return true;
  const timeout = Number(db.prepare('PRAGMA busy_timeout').get()?.['timeout'] ?? 0);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    return row !== undefined && Number(row['busy']) === 0;
  } catch {
    return false;
  } finally {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(timeout))}`);
  }
}

const copyPurges = new WeakMap<AtlasDb, () => boolean>();

/**
 * Has `purgeFreedText` on this handle also run `purge`, which removes copies
 * of the file that still hold what was erased (`backups.ts`). It returns
 * whether they are gone; if not, the purge is owed and tried again.
 */
export function alsoPurge(db: AtlasDb, purge: () => boolean): void {
  copyPurges.set(db, purge);
}

function purgeCopies(db: AtlasDb): boolean {
  try {
    return copyPurges.get(db)?.() ?? true;
  } catch {
    // The erasure is committed: a fault here must not make it look as if it failed.
    return false;
  }
}

/** Whether a purge is still owed (`purgeFreedText` was blocked). */
export function isPurgeOwed(db: AtlasDb): boolean {
  return statement(db, `SELECT 1 AS found FROM sync_state WHERE key = '${PURGE_OWED}'`).get() !== undefined;
}

/** Tries an owed purge again. Cheap when none is owed: one lookup by key. */
export function retryOwedPurge(db: AtlasDb): void {
  if (!db.isTransaction && isPurgeOwed(db)) purgeFreedText(db);
}

function setPurgeOwed(db: AtlasDb, owed: boolean): void {
  if (owed) statement(db, `INSERT OR REPLACE INTO sync_state (key, value) VALUES ('${PURGE_OWED}', '1')`).run();
  else if (isPurgeOwed(db)) statement(db, `DELETE FROM sync_state WHERE key = '${PURGE_OWED}'`).run();
}

/**
 * Lets `fn` change or delete stored events, inside the caller's open
 * transaction. The log is otherwise append-only (its triggers refuse any
 * update or delete); the triggers let the change through while a
 * `sync_state` row named `events_unlocked` exists, and that row is removed
 * again before this returns, so it never outlives the transaction.
 */
export function withEventsUnlocked<T>(db: AtlasDb, fn: () => T): T {
  if (!db.isTransaction) throw new Error('Stored events may only be changed inside a transaction.');
  statement(db, `INSERT OR REPLACE INTO sync_state (key, value) VALUES ('events_unlocked', '1')`).run();
  try {
    return fn();
  } finally {
    statement(db, `DELETE FROM sync_state WHERE key = 'events_unlocked'`).run();
  }
}

/**
 * Where a device numbers the events of its own operations until the server
 * answers them. The server numbers its log from 1 and never comes near this,
 * so on a device an event below it is always one the server sent (and holds
 * the server's `seq`), and one above it is always the device's own,
 * unconfirmed, which sorts after every confirmed event and can never take a
 * number the server will send. 2^50 keeps every number a safe JavaScript
 * integer.
 */
export const PENDING_SEQ_BASE = 2 ** 50;

/**
 * Whether this database is a device's copy: one that has been given its
 * device id (`sync_state.device_id`). The server's database never is.
 */
export function isDeviceCopy(db: AtlasDb): boolean {
  return statement(db, `SELECT 1 AS found FROM sync_state WHERE key = 'device_id'`).get() !== undefined;
}

/**
 * Whether a change by `actor` on `deviceId` counts as the same writer as one
 * recorded under `recordedActor` on `recordedDevice`. The user is one person,
 * so any of the user's devices is the same writer. An agent is the same
 * writer only under the same name on the same device: `agent:claude` on two
 * desktops is two writers. The system is one writer.
 */
export function sameWriter(
  recordedActor: unknown,
  recordedDevice: unknown,
  actor: string,
  deviceId: string | null,
): boolean {
  if (recordedActor !== actor) return false;
  if (!actor.startsWith('agent:')) return true;
  return (recordedDevice ?? null) === deviceId;
}

// ------------------------------------------------- windows an agent cannot see

/**
 * The windows of nodes hidden from an agent that take their dates from
 * somewhere else: a relative window (from its anchor), a period, or, for an
 * item with no window, its project topic. Keyed by node id; the value holds
 * the anchor and every computed date.
 *
 * Trashed hidden nodes are included on purpose: restoring one brings back
 * whatever its anchor or topic says by then, so an agent must not move
 * those dates while it sits in the trash either.
 *
 * This runs twice for every agent operation, so it picks the candidates from
 * the `nodes` table first (one pass over plain rows, with a parent and a
 * grandparent lookup by key), and computes `node_view`, which is costly,
 * only for them. An item with no window under a topic that is not a project
 * is left out: it has no dates to move, and an agent cannot make its topic a
 * project (the container rule refuses `setProject` on a topic that holds a
 * hidden item).
 */
function hiddenWindows(db: AtlasDb): Map<string, string> {
  const rows = selectRows(
    db,
    `SELECT id, json_array(relative_to, effective_start, effective_end, inherited_start, inherited_end) AS w
     FROM node_view
     WHERE id IN (
       SELECT n.id FROM nodes n LEFT JOIN nodes p ON p.id = n.parent_id
       WHERE n.merged_into IS NULL
         AND (n.window_kind IN ('relative', 'period') OR (n.kind = 'item' AND n.window_kind IS NULL AND p.is_project = 1))
         AND (n.privacy = 'none' OR p.privacy = 'none'
              OR EXISTS (SELECT 1 FROM nodes g WHERE g.id = p.parent_id AND g.privacy = 'none')))`,
  );
  return new Map(rows.map((row) => [String(row['id']), String(row['w'])]));
}

/**
 * Refuses, with `private`, an agent's change that moved, emptied, or
 * re-anchored the window of a node hidden from it: a new deadline on a
 * visible anchor, trashing or merging the anchor, new dates on a visible
 * project topic. The container rule for dates. The refusal names nothing
 * hidden.
 */
function assertHiddenWindowsKept(db: AtlasDb, before: ReadonlyMap<string, string>): void {
  if (before.size === 0) return;
  const after = hiddenWindows(db);
  for (const [id, window] of before) {
    if (after.get(id) !== window) {
      throw new RuleError(
        'private',
        'This change would move the dates of something this reader may not see, which takes its dates from what it changes. The user can make it.',
      );
    }
  }
}

// ------------------------------------------------------------ row helpers

export function keyOf(table: TableName, row: Row): Row {
  const key: Row = {};
  for (const column of PRIMARY_KEYS[table]) {
    const value = row[column];
    if (value === undefined || value === null) throw new Error(`Missing key column ${column} for ${table}.`);
    key[column] = value;
  }
  return key;
}

function entityId(table: TableName, row: Row): string {
  return PRIMARY_KEYS[table].map((column) => String(row[column])).join('|');
}

function whereKey(table: TableName): string {
  return PRIMARY_KEYS[table].map((column) => `${column} = :k_${column}`).join(' AND ');
}

function keyParams(table: TableName, key: Row): Record<string, string | number | null> {
  const params: Record<string, string | number | null> = {};
  for (const column of PRIMARY_KEYS[table]) params[`k_${column}`] = key[column] ?? null;
  return params;
}

function toRow(raw: Record<string, unknown>): Row {
  const row: Row = {};
  for (const [column, value] of Object.entries(raw)) {
    if (typeof value === 'string' || typeof value === 'number' || value === null) row[column] = value;
    else if (typeof value === 'bigint') row[column] = Number(value);
    else throw new Error(`Unsupported value in column ${column}.`);
  }
  return row;
}

/** Reads rows with named parameters, as plain objects. */
export function selectRows(db: AtlasDb, sql: string, params: Record<string, string | number | null> = {}): Row[] {
  return statement(db, sql).all(params).map(toRow);
}

export function selectRow(
  db: AtlasDb,
  sql: string,
  params: Record<string, string | number | null> = {},
): Row | undefined {
  const raw = statement(db, sql).get(params);
  return raw ? toRow(raw) : undefined;
}

export function getRow(db: AtlasDb, table: TableName, key: Row): Row | undefined {
  return selectRow(db, `SELECT * FROM ${table} WHERE ${whereKey(table)}`, keyParams(table, key));
}

/**
 * On the server (no `device_id` in `sync_state`) `seq` is left to SQLite. On
 * a device it is the next number above `PENDING_SEQ_BASE`, so an event written
 * there by an operation is always numbered as unconfirmed. Deciding this here,
 * for every event any operation writes, is what makes it true by construction.
 */
const INSERT_EVENT = `INSERT INTO events (seq, id, at, actor, device_id, batch_id, op_id, op, entity, entity_id, before, after)
  VALUES (
    (SELECT CASE WHEN EXISTS (SELECT 1 FROM sync_state WHERE key = 'device_id')
      THEN max(${PENDING_SEQ_BASE}, COALESCE((SELECT max(seq) FROM events), 0)) + 1 END),
    :id, :at, :actor, :device_id, :batch_id, :op_id, :op, :entity, :entity_id, :before, :after)`;

function writeEvent(tx: Tx, table: TableName, before: Row | null, after: Row | null): void {
  const subject = after ?? before;
  if (!subject) throw new Error('An event needs a before or an after.');
  statement(tx.db, INSERT_EVENT).run({
    id: tx.newEventId(),
    at: tx.now,
    actor: tx.actor,
    device_id: tx.deviceId,
    batch_id: tx.batchId,
    op_id: tx.opId,
    op: tx.op,
    entity: table,
    entity_id: entityId(table, subject),
    before: before ? JSON.stringify(before) : null,
    after: after ? JSON.stringify(after) : null,
  });
}

/**
 * Appends an event for a table the row helpers do not manage. Used for
 * `devices`, whose stored token hash must stay out of the log: the caller
 * passes the rows without it. Such events are a record only; undo refuses
 * them.
 *
 * While the server is closed for a restore, the event of a device added or
 * revoked is kept aside and not written: the record the devices give back
 * goes on from the backup's last event, and an event of the server's own in
 * between would make the two disagree. It is written when the restore is
 * done.
 */
export function recordEvent(tx: Tx, entity: string, entityId: string, before: Row | null, after: Row | null): void {
  if (isTableName(entity)) throw new Error(`${entity} is logged by the row helpers.`);
  if (!before && !after) throw new Error('An event needs a before or an after.');
  const event: UnnumberedEvent = {
    id: tx.newEventId(),
    at: tx.now,
    actor: tx.actor,
    device_id: tx.deviceId,
    batch_id: tx.batchId,
    op_id: tx.opId,
    op: tx.op,
    entity,
    entity_id: entityId,
    before: before ? JSON.stringify(before) : null,
    after: after ? JSON.stringify(after) : null,
  };
  if (isServerClosed(tx.db)) setEventsAside(tx.db, [...eventsAside(tx.db), event]);
  else statement(tx.db, INSERT_EVENT).run(event);
}

/** Inserts a row and logs it. Returns the row as stored, defaults included. */
export function insertRow(tx: Tx, table: TableName, row: Row): Row {
  const columns = Object.keys(row);
  statement(tx.db, `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((c) => `:${c}`).join(', ')})`).run(row);
  const after = getRow(tx.db, table, keyOf(table, row));
  if (!after) throw new Error(`Insert into ${table} did not produce a row.`);
  writeEvent(tx, table, null, after);
  return after;
}

/**
 * Updates the columns in `patch` that differ from what is stored, and logs
 * the change. Writes nothing when nothing differs. `updated_at` on a node is
 * kept current here, so callers never set it.
 */
export function updateRow(tx: Tx, table: TableName, key: Row, patch: Row): Row {
  const before = getRow(tx.db, table, key);
  if (!before) throw new NotFoundError(table, entityId(table, key));
  const changed = Object.keys(patch).filter((column) => patch[column] !== before[column]);
  if (changed.length === 0) return before;
  const values: Row = {};
  for (const column of changed) values[column] = patch[column] ?? null;
  if (table === 'nodes' && !changed.includes('updated_at')) {
    values['updated_at'] = tx.now;
    changed.push('updated_at');
  }
  statement(tx.db, `UPDATE ${table} SET ${changed.map((c) => `${c} = :${c}`).join(', ')} WHERE ${whereKey(table)}`).run({
    ...values,
    ...keyParams(table, key),
  });
  // A patch may change the key itself (a list entry moving to another node).
  const after = getRow(tx.db, table, { ...key, ...pick(values, PRIMARY_KEYS[table]) });
  if (!after) throw new Error(`Update of ${table} lost its row.`);
  writeEvent(tx, table, before, after);
  return after;
}

/**
 * Logs a row as it is, unchanged (`before` and `after` alike), for an
 * operation that must leave a record even when it changes nothing: a scrub of
 * a thought that already holds the mark still says a scrub happened, and
 * still carries the rewrite of its history to every copy.
 */
export function logRowAsIs(tx: Tx, table: TableName, key: Row): Row {
  const row = getRow(tx.db, table, key);
  if (!row) throw new NotFoundError(table, entityId(table, key));
  writeEvent(tx, table, row, row);
  return row;
}

/** Removes a row and logs what it held. */
export function deleteRow(tx: Tx, table: TableName, key: Row): void {
  const before = getRow(tx.db, table, key);
  if (!before) throw new NotFoundError(table, entityId(table, key));
  statement(tx.db, `DELETE FROM ${table} WHERE ${whereKey(table)}`).run(keyParams(table, key));
  writeEvent(tx, table, before, null);
}

function pick(row: Row, columns: readonly string[]): Row {
  const out: Row = {};
  for (const column of columns) {
    const value = row[column];
    if (value !== undefined) out[column] = value;
  }
  return out;
}

// ---------------------------------------------------------------- batches

/**
 * The device a stored row names, as `{ id, name }`, when the row was read
 * with the device's name beside it (`device_name`, see `EVENT_COLUMNS` and
 * `BATCH_COLUMNS`). Null when the row names no device.
 */
function deviceRef(row: Row): DeviceRef | null {
  const id = row['device_id'];
  if (typeof id !== 'string') return null;
  return { id, name: typeof row['device_name'] === 'string' ? row['device_name'] : '' };
}

/** Selects events (aliased `e`) with the name of the device each came from. */
export const EVENT_COLUMNS = `e.*, (SELECT d.name FROM devices d WHERE d.id = e.device_id) AS device_name`;
/** Selects batches (aliased `b`) with the name of the device that opened each. */
export const BATCH_COLUMNS = `b.*, (SELECT d.name FROM devices d WHERE d.id = b.device_id) AS device_name`;

export function toBatch(row: Row): Batch {
  return {
    id: String(row['id']),
    actor: String(row['actor']),
    device: deviceRef(row),
    summary: String(row['summary']),
    startedAt: String(row['started_at']),
    undoneAt: row['undone_at'] === null ? null : String(row['undone_at']),
  };
}

export function toEvent(row: Row): AtlasEvent {
  const parse = (value: string | number | null | undefined): Row | null =>
    typeof value === 'string' ? (JSON.parse(value) as Row) : null;
  return {
    seq: Number(row['seq']),
    id: String(row['id']),
    at: String(row['at']),
    actor: String(row['actor']),
    device: deviceRef(row),
    batchId: row['batch_id'] === null ? null : String(row['batch_id']),
    opId: String(row['op_id']),
    op: String(row['op']),
    entity: String(row['entity']),
    entityId: String(row['entity_id']),
    before: parse(row['before']),
    after: parse(row['after']),
  };
}

export const startBatchInputSchema = z.object({
  actor: actorSchema,
  /** The device the batch is opened from. Only the same agent on the same device may add to it. */
  deviceId: idSchema.optional(),
  summary: z.string().trim().min(1).max(2000),
  now: z.date().optional(),
  /** The operation id, as in the context of any operation; the batch's id is derived from it. */
  opId: idSchema.optional(),
});
export type StartBatchInput = z.input<typeof startBatchInputSchema>;

/**
 * Opens a batch. Pass its id as `batchId` in the context of every operation
 * that belongs to it; `undoBatch` then reverses them all in one step.
 */
export function startBatch(db: AtlasDb, input: StartBatchInput): Batch;
export function startBatch(db: AtlasDb, actor: string, summary: string, now?: Date): Batch;
export function startBatch(db: AtlasDb, first: StartBatchInput | string, summary?: string, now?: Date): Batch {
  const input = parseInput(startBatchInputSchema, typeof first === 'string' ? { actor: first, summary, now } : first);
  const ctx: OperationContext = {
    actor: input.actor,
    ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.opId !== undefined ? { opId: input.opId } : {}),
  };
  return mutate(db, ctx, 'batch.start', (tx) => {
    const id = tx.newId();
    // The batch's own creation is logged against itself.
    statement(
      tx.db,
      `INSERT INTO batches (id, actor, device_id, summary, started_at) VALUES (:id, :actor, :device_id, :summary, :started_at)`,
    ).run({ id, actor: tx.actor, device_id: tx.deviceId, summary: input.summary, started_at: tx.now });
    const row = getRow(tx.db, 'batches', { id });
    if (!row) throw new Error('Batch was not created.');
    writeEvent({ ...tx, batchId: id }, 'batches', null, row);
    return readBatch(tx.db, id);
  });
}

function readBatch(db: AtlasDb, id: string): Batch {
  const row = selectRow(db, `SELECT ${BATCH_COLUMNS} FROM batches b WHERE b.id = :id`, { id });
  if (!row) throw new NotFoundError('batch', id);
  return toBatch(row);
}

export function getBatch(db: AtlasDb, batchId: string): Batch {
  return readBatch(db, parseInput(idSchema, batchId));
}

export const listBatchesOptionsSchema = z.object({
  limit: z.number().int().min(1).max(1000).default(100),
  /** How many of the newest to pass over first. */
  offset: z.number().int().min(0).default(0),
});

/**
 * Batches, newest first. Batches started in the same millisecond come in the
 * order they were started: by the `seq` of the event that recorded each
 * start, which is the same on every copy of the log, where the ids of two
 * batches made in one millisecond sort at random.
 */
export function listBatches(db: AtlasDb, options: z.input<typeof listBatchesOptionsSchema> = {}): Batch[] {
  const { limit, offset } = parseInput(listBatchesOptionsSchema, options);
  return selectRows(
    db,
    `SELECT ${BATCH_COLUMNS},
            (SELECT min(ev.seq) FROM events ev WHERE ev.entity = 'batches' AND ev.entity_id = b.id) AS start_seq
     FROM batches b ORDER BY b.started_at DESC, start_seq DESC, b.id DESC LIMIT :limit OFFSET :offset`,
    { limit, offset },
  ).map(toBatch);
}

// ------------------------------------------------------------------- undo

/** Columns that undo neither checks nor restores. */
const UNDO_IGNORED = new Set(['updated_at']);

function conflict(event: AtlasEvent, why: string): RuleError {
  return new RuleError(
    'undo_conflict',
    `Cannot undo: ${event.entity} ${event.entityId} ${why} since "${event.op}".`,
    { seq: event.seq, entity: event.entity, entityId: event.entityId },
  );
}

/**
 * The area an undo puts a list back in. The area may have changed since: one
 * merged away leads to its survivor, as every lookup does, and one that is
 * gone or is no longer an area cannot take the list back, so the undo is
 * refused. A list is only ever pinned to an area.
 */
function restoredPin(tx: Tx, event: AtlasEvent, row: Row): Row {
  const areaId = row['area_id'];
  if (typeof areaId !== 'string') return row;
  let node = getRow(tx.db, 'nodes', { id: areaId });
  for (let hops = 0; node !== undefined && typeof node['merged_into'] === 'string' && hops < 50; hops++) {
    node = getRow(tx.db, 'nodes', { id: node['merged_into'] });
  }
  if (node === undefined) throw conflict(event, 'was pinned to an area that has been removed');
  if (node['kind'] !== 'area') throw conflict(event, 'was pinned to an area that is no longer an area');
  return { ...row, area_id: node['id'] ?? null };
}

/**
 * The stored `status` of a thought in the trash. The word is from before
 * thoughts could be trashed: the column, its CHECK, and every event already
 * in the log hold it, and a device writes the server's events into its rows
 * as they are, so the stored word stays. `toThought` is where it becomes
 * `trashed`; no read gives the stored word.
 */
export const TRASHED_THOUGHT = 'archived';

/** The row values that put a thought in the trash. It is filed under nothing. */
export const THOUGHT_IN_TRASH = { status: TRASHED_THOUGHT, resolution: TRASHED_THOUGHT } as const;

/** Whether a row of `thoughts` held as JSON in an event is one in the trash, as SQL: 1 or 0. */
export function thoughtInTrash(json: string): string {
  return `(json_extract(${json}, '$.status') IS '${TRASHED_THOUGHT}')`;
}

/** Applies the inverse of one event, logging it as a new event. */
function invertEvent(tx: Tx, event: AtlasEvent): void {
  if (event.entity === 'devices') {
    throw new RuleError('undo_conflict', 'Adding or revoking a device cannot be undone. Revoke it or add a new one.', {
      seq: event.seq,
    });
  }
  if (!isTableName(event.entity)) {
    // An old event for a table that is gone (calendar markers, for one) has nothing left to reverse.
    throw new RuleError('undo_conflict', `Cannot undo: this change was to ${event.entity}, which Atlas no longer keeps.`, {
      seq: event.seq,
      entity: event.entity,
    });
  }
  const table = event.entity;
  const { before, after } = event;
  if (
    tx.actor !== 'user' &&
    (table === 'nodes' || table === 'thoughts') &&
    before !== null &&
    after !== null &&
    (before['privacy'] ?? null) !== (after['privacy'] ?? null)
  ) {
    throw new RuleError('forbidden', 'Only the user can undo a change to privacy, since undoing it changes privacy again.', {
      seq: event.seq,
    });
  }

  if (before === null && after !== null) {
    // The event created the row.
    const key = keyOf(table, after);
    const current = getRow(tx.db, table, key);
    if (!current) throw conflict(event, 'is gone');
    for (const column of Object.keys(after)) {
      if (!UNDO_IGNORED.has(column) && current[column] !== after[column]) throw conflict(event, 'was changed');
    }
    if (table === 'thoughts') {
      // Undo never removes a thought; undoing a capture moves it to the trash instead.
      // Only emptying the trash deletes thoughts.
      const patch: Row = { ...THOUGHT_IN_TRASH, node_id: null, step_id: null };
      keepThoughtPrivate(tx, current, patch);
      updateRow(tx, table, key, patch);
    } else {
      deleteRow(tx, table, key);
    }
    return;
  }

  if (before !== null && after === null) {
    // The event removed the row.
    const key = keyOf(table, before);
    if (getRow(tx.db, table, key)) throw conflict(event, 'exists again');
    insertRow(tx, table, table === 'lists' ? restoredPin(tx, event, before) : before);
    return;
  }

  if (before !== null && after !== null) {
    // Restore only the columns the event changed, so later unrelated edits survive.
    const key = keyOf(table, after);
    const current = getRow(tx.db, table, key);
    if (!current) throw conflict(event, 'is gone');
    const patch: Row = {};
    for (const column of Object.keys(after)) {
      if (UNDO_IGNORED.has(column) || before[column] === after[column]) continue;
      if (current[column] !== after[column]) throw conflict(event, `had "${column}" changed`);
      patch[column] = before[column] ?? null;
    }
    if (table === 'thoughts') keepThoughtPrivate(tx, current, patch);
    updateRow(tx, table, key, table === 'lists' ? restoredPin(tx, event, patch) : patch);
  }
}

/**
 * A thought that leaves its node (back to the Inbox, or to the trash) keeps the
 * stricter of its own privacy and the node's, so it is never exposed by
 * being unfiled. Adds `privacy` to the patch when that makes it stricter.
 */
export function keepThoughtPrivate(tx: Tx, current: Row, patch: Row): void {
  const nodeId = current['node_id'];
  if (typeof nodeId !== 'string' || !('node_id' in patch) || patch['node_id'] !== null) return;
  const row = selectRow(tx.db, `SELECT effective_privacy FROM node_view WHERE id = :id`, { id: nodeId });
  const nodePrivacy = (row?.['effective_privacy'] ?? 'any') as Privacy;
  const own = (typeof patch['privacy'] === 'string' ? patch['privacy'] : (current['privacy'] ?? 'any')) as Privacy;
  if (nodePrivacy === 'none' && own !== 'none') patch['privacy'] = 'none';
}

/** Applies the inverse of each event in order. Used by `undo.ts`. */
export function invertAll(tx: Tx, events: AtlasEvent[]): number {
  try {
    for (const event of events) invertEvent(tx, event);
  } catch (error) {
    const translated = translateError(error);
    if (translated instanceof Error && !(translated instanceof RuleError) && /no (such )?column/i.test(translated.message)) {
      // An old event holds a column the table no longer has.
      throw new RuleError('undo_conflict', 'Cannot undo: this change was recorded in an older shape of the data.', {
        cause: translated.message,
      });
    }
    if (translated instanceof RuleError && translated.code === 'constraint') {
      throw new RuleError('undo_conflict', 'Cannot undo: later changes depend on what this would remove.', {
        cause: translated.message,
      });
    }
    throw translated;
  }
  return events.length;
}

// ---------------------------------------------------------------- history

export const listEventsInputSchema = z.object({
  batchId: idSchema.optional(),
  opId: idSchema.optional(),
  entity: z.string().optional(),
  entityId: z.string().optional(),
  /** Only events made from this device. */
  deviceId: idSchema.optional(),
  /** Only events after this sequence number, for paging and for sync later. */
  afterSeq: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(5000).default(500),
});
export type ListEventsInput = z.input<typeof listEventsInputSchema>;

/**
 * Events in the order they happened, filtered by any of the given fields.
 * On a device's copy, the events of operations the server has not answered
 * yet are numbered above `PENDING_SEQ_BASE` (2^50), so `seq` there can be a
 * number far above the server's; it is still a safe integer.
 */
export function listEvents(db: AtlasDb, input: ListEventsInput = {}): AtlasEvent[] {
  const filter = parseInput(listEventsInputSchema, input);
  const where: string[] = ['e.seq > :after_seq'];
  const params: Record<string, string | number | null> = { after_seq: filter.afterSeq ?? 0, limit: filter.limit };
  if (filter.batchId !== undefined) {
    where.push('e.batch_id = :batch_id');
    params['batch_id'] = filter.batchId;
  }
  if (filter.opId !== undefined) {
    where.push('e.op_id = :op_id');
    params['op_id'] = filter.opId;
  }
  if (filter.entity !== undefined) {
    where.push('e.entity = :entity');
    params['entity'] = filter.entity;
  }
  if (filter.entityId !== undefined) {
    where.push('e.entity_id = :entity_id');
    params['entity_id'] = filter.entityId;
  }
  if (filter.deviceId !== undefined) {
    where.push('e.device_id = :device_id');
    params['device_id'] = filter.deviceId;
  }
  return selectRows(
    db,
    `SELECT ${EVENT_COLUMNS} FROM events e WHERE ${where.join(' AND ')} ORDER BY e.seq LIMIT :limit`,
    params,
  ).map(toEvent);
}

/**
 * The sequence number of the newest event, or 0 when there are none. On a
 * device's copy with operations not yet answered by the server, this is a
 * number above `PENDING_SEQ_BASE` (2^50); see `listEvents`.
 */
export function latestEventSeq(db: AtlasDb): number {
  return Number(selectRow(db, `SELECT COALESCE(max(seq), 0) AS seq FROM events`)?.['seq'] ?? 0);
}

export const listEventsForNodeOptionsSchema = z.object({ limit: z.number().int().min(1).max(5000).default(1000) });

/**
 * The history of one node: changes to the node itself and to the steps,
 * thoughts, links, list entries, routine log, and attachments that belong to
 * it, oldest first. For a thought filed under it now, that includes every
 * change of its wording, those made before it was filed too, so each earlier
 * wording is found with the node.
 */
export function listEventsForNode(db: AtlasDb, nodeId: string, options: { limit?: number } = {}): AtlasEvent[] {
  return readNodeEvents(db, [parseInput(idSchema, nodeId)], parseInput(listEventsForNodeOptionsSchema, options).limit);
}

/** The column that says which node a row belongs to, for each table a node's history is read from. */
const NODE_COLUMN: Readonly<Record<string, string>> = {
  nodes: 'id',
  steps: 'item_id',
  routine_log: 'item_id',
  thoughts: 'node_id',
  list_entries: 'node_id',
  attachments: 'node_id',
  links: 'from_node',
};

/** The nodes an event in a node's history belonged to, before and after the change. */
export function nodesOfEvent(event: AtlasEvent): string[] {
  const column = NODE_COLUMN[event.entity];
  if (column === undefined) return [];
  return [event.after?.[column], event.before?.[column]].filter((id): id is string => typeof id === 'string');
}

/**
 * `listEventsForNode` for several nodes at once, whole when no limit is
 * given: for `getNode`, whose newest events must not fall off the end, and
 * which reads the nodes merged into one with it.
 */
export function readNodeEvents(db: AtlasDb, nodeIds: readonly string[], limit = -1): AtlasEvent[] {
  // Bound one by one: with a single node, the usual case, each test is then a plain comparison.
  const among = `IN (${nodeIds.map((_, n) => `:id${n}`).join(', ')})`;
  const owned = (column: string): string =>
    `COALESCE(json_extract(after, '$.${column}'), json_extract(before, '$.${column}')) ${among}
     OR json_extract(before, '$.${column}') ${among}`;
  return selectRows(
    db,
    `SELECT ${EVENT_COLUMNS} FROM events e
     WHERE (entity = 'nodes' AND entity_id ${among})
        OR (entity IN ('steps', 'routine_log') AND (${owned('item_id')}))
        OR (entity IN ('thoughts', 'list_entries', 'attachments') AND (${owned('node_id')}))
        OR (entity = 'links' AND (${owned('from_node')}))
        OR (entity = 'thoughts' AND entity_id IN (SELECT t.id FROM thoughts t WHERE t.node_id ${among})
            AND json_extract(before, '$.text') <> json_extract(after, '$.text'))
     ORDER BY e.seq LIMIT :limit`,
    { ...Object.fromEntries(nodeIds.map((id, n) => [`id${n}`, id])), limit },
  ).map(toEvent);
}

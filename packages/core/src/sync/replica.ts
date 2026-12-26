import { z } from 'zod';
import { RuleError } from '../errors.js';
import {
  EVENT_COLUMNS,
  PENDING_SEQ_BASE,
  hostTransaction,
  isDeviceCopy,
  isTableName,
  selectRow,
  selectRows,
  toEvent,
  withEventsUnlocked,
  type AtlasDb,
} from '../events.js';
import { isOperationName, operations, runOperation, type OperationInput, type OperationName, type OperationResult } from '../operations.js';
import {
  REWRITING_OPS,
  SCRUBBED_MARK,
  SCRUB_RECORD,
  applyErasures,
  columnsHolding,
  erasedAliasEvent,
  erasuresFor,
  forgetKeptInputsOf,
  purgeFreedText,
  readScrubRecord,
  scrubDeep,
  textColumnsOf,
  type ErasableEvent,
  type ScrubRecord,
} from '../scrub.js';
import { contextViewer } from '../rows.js';
import { staleAnswerFor } from '../sync-policy.js';
import { asReplay, QUEUE_REPLAY } from '../sync-replay.js';
import { statement } from '../statements.js';
import { actorSchema, idSchema, type AtlasEvent, type OperationContext, type Row } from '../types.js';
import { draftDropped, finishDropped, stillRecorded, type DroppedDraft } from './dropped.js';
import { ReplicaDivergedError } from './errors.js';
import { keyColumns, toWireEvent, wireEventSchema, type WireEvent, type WireRow } from './protocol.js';
import {
  DEVICE_TOKEN_PREFIX,
  addErasedRows,
  enqueuePending,
  erasedRows,
  getDeviceId,
  getLastSeq,
  listPending,
  removePending,
  replaceDeviceId,
  noteSentAs,
  wantSnapshot,
  replacePendingInput,
  setDeviceId,
  setLastSeq,
  type PendingOperation,
} from './state.js';

/**
 * The replica functions: the only code that writes rows without running an
 * operation. They live in core so that rule stays true everywhere else.
 *
 * A device's copy is the server's log up to `getLastSeq`, plus the device's
 * own operations the server has not answered (`sync_pending`). Confirmed
 * events hold the server's `seq`; the events of pending operations are
 * numbered above `PENDING_SEQ_BASE` (see `events.ts`), so they always sort
 * after every confirmed event and never take a number the server will send.
 * That numbering is also how step 1 of a rebase finds them.
 *
 * None of this is a read path: a device holds everything, and nothing here
 * returns rows to anyone. What an agent may read is unchanged.
 */

/** A row the screens may need to read again. */
export interface ChangedEntity {
  readonly entity: string;
  readonly entityId: string;
}

/** A queued operation that core now refuses on this copy. It stays queued; the server settles it. */
export interface LocalFailure {
  readonly opId: string;
  readonly name: string;
  readonly code: string;
  readonly message: string;
}

export interface ReplicaResult {
  /** Rows changed on this copy, each once: what the screens should read again. */
  readonly changed: readonly ChangedEntity[];
  /** Queued operations that fail on this copy now. */
  readonly failing: readonly LocalFailure[];
  /** Operation ids taken off the queue: answered by the server. */
  readonly answered: readonly string[];
  /** True when the events were exactly the head of the queue's own, and were only renumbered. */
  readonly fastPath: boolean;
  /** The last server `seq` applied, after the call. */
  readonly lastSeq: number;
  /**
   * True when a scrub or an emptied trash rewrote stored history here (the
   * server's, or a queued one run again): text may have changed anywhere,
   * so the screens should read everything again, not only `changed`.
   */
  readonly erased: boolean;
  /** Operation ids of dropped changes the copy recorded in this call, for the "what changed" view. */
  readonly recorded: readonly string[];
}

export interface RebaseInput {
  /**
   * The commit's `after`: the `seq` of the server's event just before
   * `events[0]` (see `commitMessageSchema`). Required when `events` is not
   * empty. For events from more than one commit, the first commit's.
   */
  readonly after?: number;
  /** The server's events, in `seq` order (one or more consecutive `commit` messages' worth). */
  readonly events: readonly WireEvent[];
  /** Operation ids the server answered (`result`), whatever the outcome. */
  readonly answered?: readonly string[];
  /**
   * Of those, the ones the server dropped, each with the code it gave (for
   * a `duplicate` answer, the outcome and code recorded the first time).
   * They count as answered whether or not `answered` lists them. For each
   * one still queued, the copy keeps a record when the user would notice
   * (sync/dropped.ts).
   */
  readonly dropped?: readonly { readonly opId: string; readonly code: string }[];
  /** When the device heard these answers, ISO 8601 UTC: the time on a dropped change's record. Defaults to now. */
  readonly heardAt?: string;
}

/** A `commit` message without its `type`: what `applyServerEvents` takes. */
export interface CommitInput {
  readonly after: number;
  readonly events: readonly WireEvent[];
}

// ------------------------------------------------------------- rows by key

const columnCache = new WeakMap<AtlasDb, Map<string, ReadonlySet<string>>>();

/** The columns of a synced table, to check every column name before it reaches SQL. */
function columnsOf(db: AtlasDb, table: string): ReadonlySet<string> {
  let cache = columnCache.get(db);
  if (cache === undefined) {
    cache = new Map();
    columnCache.set(db, cache);
  }
  let columns = cache.get(table);
  if (columns === undefined) {
    columns = new Set(selectRows(db, `SELECT name FROM pragma_table_info(:t)`, { t: table }).map((row) => String(row['name'])));
    if (columns.size === 0) throw new ReplicaDivergedError(`There is no table named ${table}.`, { table });
    cache.set(table, columns);
  }
  return columns;
}

function checkColumns(db: AtlasDb, table: string, names: Iterable<string>): void {
  const known = columnsOf(db, table);
  for (const name of names) {
    if (!known.has(name)) throw new ReplicaDivergedError(`${table} has no column ${name}.`, { table, column: name });
  }
}

function whereKey(columns: readonly string[]): string {
  return columns.map((column) => `${column} = :k_${column}`).join(' AND ');
}

function keyParams(columns: readonly string[], key: WireRow): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  for (const column of columns) {
    const value = key[column];
    if (value === undefined) throw new ReplicaDivergedError(`A key is missing ${column}.`, { column });
    out[`k_${column}`] = value;
  }
  return out;
}

function readRow(db: AtlasDb, table: string, key: WireRow): Row | undefined {
  const columns = keyColumns(table);
  return selectRow(db, `SELECT * FROM ${table} WHERE ${whereKey(columns)}`, keyParams(columns, key));
}

function insertPlain(db: AtlasDb, table: string, row: WireRow): void {
  const columns = Object.keys(row);
  checkColumns(db, table, columns);
  statement(db, `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map((c) => `:${c}`).join(', ')})`).run(row);
}

function updatePlain(db: AtlasDb, table: string, key: WireRow, set: WireRow): void {
  const columns = Object.keys(set);
  if (columns.length === 0) return;
  checkColumns(db, table, columns);
  const keys = keyColumns(table);
  statement(db, `UPDATE ${table} SET ${columns.map((c) => `${c} = :${c}`).join(', ')} WHERE ${whereKey(keys)}`).run({
    ...set,
    ...keyParams(keys, key),
  });
}

function deletePlain(db: AtlasDb, table: string, key: WireRow): void {
  const keys = keyColumns(table);
  statement(db, `DELETE FROM ${table} WHERE ${whereKey(keys)}`).run(keyParams(keys, key));
}

function keyOf(table: string, row: Row): WireRow {
  const out: WireRow = {};
  for (const column of keyColumns(table)) out[column] = row[column] ?? null;
  return out;
}

/**
 * The token hash a device's copy of a `devices` row holds. It is 64
 * characters, as the column requires, but not hexadecimal, so it never
 * equals the hash of any token: a copy can show a device by name and can
 * never authenticate one.
 */
export const REPLICA_TOKEN_HASH = 'x'.repeat(64);

/** A `devices` row as a copy stores it: the server's row without its hash, with one that matches nothing. */
function deviceRowForCopy(row: WireRow): WireRow {
  const copy: WireRow = { ...row };
  delete copy['token_hash'];
  return { ...copy, token_hash: REPLICA_TOKEN_HASH };
}

// ---------------------------------------------------------- applying events

const INSERT_STORED_EVENT = `INSERT INTO events (seq, id, at, actor, device_id, batch_id, op_id, op, entity, entity_id, before, after)
  VALUES (:seq, :id, :at, :actor, :device_id, :batch_id, :op_id, :op, :entity, :entity_id, :before, :after)`;

function storeEvent(db: AtlasDb, event: WireEvent, before: Row | null, after: Row | null): void {
  statement(db, INSERT_STORED_EVENT).run({
    seq: event.seq,
    id: event.id,
    at: event.at,
    actor: event.actor,
    device_id: event.deviceId,
    batch_id: event.batchId,
    op_id: event.opId,
    op: event.op,
    entity: event.entity,
    entity_id: event.entityId,
    before: before === null ? null : JSON.stringify(before),
    after: after === null ? null : JSON.stringify(after),
  });
}

function diverged(event: WireEvent, why: string): ReplicaDivergedError {
  return new ReplicaDivergedError(`Event ${event.seq} (${event.op} on ${event.entity} ${event.entityId}): ${why}`, {
    seq: event.seq,
    entity: event.entity,
    entityId: event.entityId,
  });
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Writes one server event to this copy as the event says, with no rule
 * checked again (the server checked them), and stores it under the server's
 * `seq` with `before` and `after` rebuilt from the local row. Triggers, and
 * with them the search index, run as for any write.
 */
function applyWireEvent(db: AtlasDb, event: WireEvent, ownDevices: ReadonlySet<string> = NONE): void {
  if (event.entity === SCRUB_RECORD) {
    // A scrub's record of what it erased: no row, only the event.
    if (event.kind !== 'insert' || event.op !== 'thought.scrub') throw diverged(event, 'a scrub record is only ever written by a scrub.');
    try {
      readScrubRecord(event.row);
    } catch {
      throw diverged(event, 'the scrub record is not well formed.');
    }
    storeEvent(db, event, null, event.row);
    return;
  }
  if (!isTableName(event.entity) && event.entity !== 'devices') {
    throw diverged(event, 'this copy keeps no such table.');
  }
  const table = event.entity;
  if (table === 'devices') {
    // Devices are logged without their token hash, and `last_seen_at` is
    // written outside the log, on the server and on each copy, so the event
    // carries its rows whole, and they are stored as sent, less any hash
    // (the server never logs one; a copy refuses to keep one all the same).
    const before = withoutHash(event.before ?? null);
    const after = withoutHash(event.after ?? null);
    if (event.kind === 'insert') {
      // A server being restored may hold the device already, with its token, and its event kept aside.
      if (!ownDevices.has(event.entityId)) {
        if (readRow(db, table, keyOf(table, event.row))) throw diverged(event, 'the device is already here.');
        insertPlain(db, table, deviceRowForCopy(after ?? event.row));
      }
    } else if (event.kind === 'update') {
      if (!readRow(db, table, event.key)) throw diverged(event, 'the device is missing.');
      updatePlain(db, table, event.key, withoutHash(after ?? event.set) ?? {});
    } else {
      if (!readRow(db, table, event.key)) throw diverged(event, 'the device is missing.');
      deletePlain(db, table, event.key);
    }
    storeEvent(db, event, before, after);
    return;
  }

  if (event.kind === 'insert') {
    const key = keyOf(table, event.row);
    if (readRow(db, table, key)) throw diverged(event, 'the row it inserts is already here.');
    insertPlain(db, table, event.row);
    const after = readRow(db, table, key);
    if (!after) throw diverged(event, 'the row it inserted is not there.');
    storeEvent(db, event, null, after);
  } else if (event.kind === 'update') {
    const before = readRow(db, table, event.key);
    if (!before) throw diverged(event, 'the row it updates is missing.');
    // Where the copy can tell: the server changed each column in `set`, so a
    // column that already holds its new value was not in the state the event
    // started from. Scrubbed text is the exception: the copy may show it
    // scrubbed already, because it ran its own scrub (whose rewrite of the
    // log also changes what taking its queue out puts back), and because it
    // sends the mark in place of the text in queued edits of that thought.
    // A scrub's or an emptied trash's own updates always carry their text
    // columns, changed or not (see `toWireEvent`).
    if (!REWRITING_OPS.has(event.op)) {
      for (const [column, value] of Object.entries(event.set)) {
        const scrubbed = typeof value === 'string' && value.includes(SCRUBBED_MARK);
        if (!scrubbed && (before[column] ?? null) === value && !keyColumns(table).includes(column)) {
          throw diverged(event, `"${column}" already holds the value it sets.`);
        }
      }
    }
    updatePlain(db, table, event.key, event.set);
    const newKey: WireRow = { ...event.key };
    for (const column of keyColumns(table)) {
      const value = event.set[column];
      if (value !== undefined) newKey[column] = value;
    }
    const after = readRow(db, table, newKey);
    if (!after) throw diverged(event, 'the row it updated is not there.');
    storeEvent(db, event, before, after);
  } else {
    const key = table === 'aliases' ? aliasKeyHere(db, event.key) : event.key;
    const before = readRow(db, table, key);
    if (!before) throw diverged(event, 'the row it deletes is missing.');
    deletePlain(db, table, key);
    storeEvent(db, event, before, null);
  }
}

/**
 * The key of an alias an event removes, as this copy holds it. It differs
 * only for one a scrub erased: the scrub's own removal of it, or an earlier
 * one whose stored event the scrub rewrote. An alias's
 * key is its text, and the server's event names it by what stands for the
 * erased text (the mark and the id of the first event about the alias), not
 * by the text. A copy that still holds the alias finds its row through that
 * event, which it has too. A copy that already holds it under the erased
 * key (it ran the scrub itself, or joined after it) deletes that row as it
 * is named.
 */
function aliasKeyHere(db: AtlasDb, key: WireRow): WireRow {
  if (readRow(db, 'aliases', key)) return key;
  const eventId = erasedAliasEvent(key['expansion']);
  if (eventId === null) return key;
  const first = selectRow(db, `SELECT before, after FROM events WHERE id = :id AND entity = 'aliases'`, { id: eventId });
  const text = first?.['after'] ?? first?.['before'];
  if (typeof text !== 'string') return key;
  const row = JSON.parse(text) as Row;
  return { term: row['term'] ?? null, expansion: row['expansion'] ?? null };
}

function withoutHash(row: WireRow | null): WireRow | null {
  if (row === null || !('token_hash' in row)) return row;
  const copy: WireRow = { ...row };
  delete copy['token_hash'];
  return copy;
}

function storedEvents(db: AtlasDb, where: string, params: Record<string, string | number | null>): AtlasEvent[] {
  return selectRows(db, `SELECT ${EVENT_COLUMNS} FROM events e WHERE ${where} ORDER BY e.seq`, params).map(toEvent);
}

/** Runs the log rewrite that scrub and empty-trash events call for, from the stored events. */
function eraseFor(db: AtlasDb, events: readonly ErasableEvent[]): boolean {
  const rewriting = events.filter((event) => REWRITING_OPS.has(event.op));
  if (rewriting.length === 0) return false;
  applyErasures(db, erasuresFor(rewriting));
  return true;
}

/**
 * Step 2: the server's events, in order, on top of `lastSeq`, the last one
 * applied. Returns the new last one and the events stored; the caller then
 * runs the rewrite of the log they call for (`eraseFor`).
 *
 * Numbering: the server's log has no holes, so the first event is numbered
 * `after + 1` and each one after it one more than the one before; a commit
 * that skips a number is refused. Nothing of the log may be missing between
 * what this copy holds and what it applies either. So the server event just
 * before the first one applied must be the last one applied here: either
 * `after` (the commit follows on), or an event of this commit at or below
 * the last applied `seq`, which this copy already holds under the same id
 * (a commit that overlaps, as after a reconnect).
 */
function applyAll(
  db: AtlasDb,
  from: number,
  after: number,
  events: readonly WireEvent[],
  changed: Changes,
  scrubs: ReadonlySet<string>,
  ownDevices: ReadonlySet<string> = NONE,
): { lastSeq: number; applied: ErasableEvent[] } {
  let lastSeq = from;
  let previous = after;
  const applied: ErasableEvent[] = [];
  if (after > lastSeq && events.length > 0) {
    throw new ReplicaDivergedError(`The commit follows event ${after}, but this copy has applied only up to ${lastSeq}.`, {
      after,
      lastSeq,
    });
  }
  for (const event of events) {
    // The server's log has no holes, so a commit that skips a number has lost an event on the way.
    if (event.seq !== previous + 1) throw diverged(event, `the events of a commit follow each other with no number skipped, and it follows ${previous}.`);
    if (event.seq <= lastSeq) {
      // Sent twice (a reconnect can repeat the tail of a commit): skip one
      // already stored under that number, refuse anything else.
      const stored = selectRow(db, `SELECT id FROM events WHERE seq = :seq`, { seq: event.seq });
      if (stored?.['id'] !== event.id) throw diverged(event, `its number is not after ${lastSeq}, the last one applied.`);
      previous = event.seq;
      continue;
    }
    if (previous !== lastSeq) {
      throw diverged(event, `the server's event before it is ${previous}, but this copy has applied up to ${lastSeq}: some are missing.`);
    }
    previous = event.seq;
    if (event.seq >= PENDING_SEQ_BASE) throw diverged(event, 'its number is not a server number.');
    if (selectRow(db, `SELECT 1 AS found FROM events WHERE id = :id`, { id: event.id })) {
      throw diverged(event, 'an event with its id is already stored.');
    }
    if (event.entity === SCRUB_RECORD && event.kind === 'insert' && scrubs.has(event.opId)) {
      checkScrubAnswer(db, event.opId, event.row);
    }
    try {
      applyWireEvent(db, event, ownDevices);
    } catch (error) {
      // Anything SQLite refuses here (a unique row, a key, a check) means this
      // copy is not the state the server's event started from.
      if (error instanceof ReplicaDivergedError) throw error;
      throw diverged(event, `this copy refused it: ${error instanceof Error ? error.message : String(error)}`);
    }
    changed.add(event.entity, event.entityId);
    lastSeq = event.seq;
    const stored = storedEvents(db, 'e.seq = :seq', { seq: event.seq })[0];
    if (stored) applied.push(stored);
  }
  return { lastSeq, applied };
}

/**
 * The same code for a server that takes its own record back from a device
 * (sync/restore.ts), inside the caller's transaction: every event is written
 * as recorded, under its number, right after `seq`, the server's newest. A
 * scrub or an emptied trash among them is carried out again on the log, and
 * on what the server kept of refused operations. Throws
 * `ReplicaDivergedError` when an event does not follow on or does not fit.
 * `ownDevices` are devices whose rows are here though their events are not.
 */
export function applyOwnRecord(db: AtlasDb, seq: number, events: readonly WireEvent[], ownDevices: ReadonlySet<string>): { seq: number; erased: boolean } {
  const { lastSeq, applied } = applyAll(db, seq, seq, events, new Changes(), NONE, ownDevices);
  forgetKeptInputsOf(db, applied);
  return { seq: lastSeq, erased: eraseFor(db, applied) };
}

// ---------------------------------------------------------- pending events

/** Step 1: every event above `PENDING_SEQ_BASE`, newest first, undone from its `before` and deleted, with no new event. */
function takeOutPending(db: AtlasDb, changed: Changes): void {
  const events = selectRows(db, `SELECT ${EVENT_COLUMNS} FROM events e WHERE e.seq > :base ORDER BY e.seq DESC`, {
    base: PENDING_SEQ_BASE,
  }).map(toEvent);
  if (events.length === 0) return;
  withEventsUnlocked(db, () => {
    for (const event of events) {
      // The event goes first, since it may name a batch the next step removes.
      statement(db, `DELETE FROM events WHERE seq = :seq`).run({ seq: event.seq });
      // A scrub's record has no row behind it.
      if (event.entity === SCRUB_RECORD) continue;
      if (!isTableName(event.entity)) throw new Error(`A pending event on ${event.entity} cannot be taken out.`);
      const table = event.entity;
      const { before, after } = event;
      if (before === null && after !== null) {
        deletePlain(db, table, keyOf(table, after));
      } else if (before !== null && after === null) {
        insertPlain(db, table, before);
      } else if (before !== null && after !== null) {
        updatePlain(db, table, keyOf(table, after), before);
      }
      changed.add(event.entity, event.entityId);
    }
  });
}

function contextFor(op: PendingOperation, deviceId: string): OperationContext {
  return {
    actor: actorSchema.parse(op.actor),
    deviceId,
    opId: op.opId,
    now: new Date(op.at),
    // What this copy had seen when the operation was made, as the server is told it: a scrub or an
    // emptying of the trash run again here then decides as it will there.
    baseSeq: op.base,
    ...(op.batchId !== null ? { batchId: op.batchId } : {}),
  };
}

/** The code a queued operation fails with when running it again threw something other than a refusal. */
export const REPLAY_FAULT = 'replay_fault';

/**
 * Step 4: each queued operation again, in order, with its own id and time.
 * One that core refuses now stays queued and changes nothing here. One that
 * throws anything else (a fault, not a rule) is reported the same way with
 * the code `replay_fault`, and its savepoint is rolled back, so it cannot
 * fail every later rebase: the client can drop it (`rebase` with its id in
 * `answered`) or take a snapshot. An operation some of whose events the
 * server has already sent (a scrub whose commit was split) is not run again:
 * the rest of its events are on their way. One queued before checklist steps
 * and attachments were withdrawn still runs (`QUEUE_REPLAY`). Not run is one whose text is aimed at
 * a place scrubbed since on another device (`staleHere`).
 */
function replayPending(db: AtlasDb, deviceId: string, changed: Changes): { failing: LocalFailure[]; erased: boolean } {
  const failing: LocalFailure[] = [];
  let erased = false;
  for (const op of listPending(db)) {
    if (selectRow(db, `SELECT 1 AS found FROM events WHERE op_id = :op AND seq < :base LIMIT 1`, { op: op.opId, base: PENDING_SEQ_BASE })) {
      continue;
    }
    if (staleHere(db, deviceId, op)) {
      failing.push({ opId: op.opId, name: op.name, code: STALE_AFTER_SCRUB, message: STALE_MESSAGE });
      continue;
    }
    try {
      asReplay(QUEUE_REPLAY, () => runOperation(db, contextFor(op, deviceId), op.name, op.input));
      if (op.name === 'scrubThought') noteErased(db, op.opId);
      if (op.name === 'scrubThought' || op.name === 'emptyTrash') erased = true;
    } catch (error) {
      if (error instanceof RuleError) {
        failing.push({ opId: op.opId, name: op.name, code: error.code, message: error.message });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        failing.push({ opId: op.opId, name: op.name, code: REPLAY_FAULT, message: `Running it again failed: ${message}` });
      }
    }
  }
  for (const event of storedEvents(db, 'e.seq > :base', { base: PENDING_SEQ_BASE })) changed.add(event.entity, event.entityId);
  return { failing, erased };
}

/** The code a queued operation is listed as failing with when a scrub erased the place it typed into. The server's code for it. */
export const STALE_AFTER_SCRUB = 'scrubbed';
const STALE_MESSAGE =
  'This was typed into a place that was then scrubbed on another device, before this device had seen the scrub. It is not shown again here, and the server will drop it.';

/**
 * Whether a queued operation carries text for a place that a scrub applied
 * here since erased, made before this copy had seen that scrub
 * (`staleAnswerFor`, the server's own rule). Running it again would put
 * the scrubbed text back on this screen until the server's answer arrives,
 * so it is not run. It stays queued, and the server settles it.
 *
 * An agent's operation gets the answer the server gives it: where the agent
 * cannot read what the operation names, it is not listed as scrubbed. It is
 * run, and refused as for a thing that is missing. (The other rule that
 * reads the base, a new order after a change of level, is the server's
 * alone: here the operation just runs, and an agent is refused a hidden
 * node as a missing one.)
 */
function staleHere(db: AtlasDb, deviceId: string, op: PendingOperation): boolean {
  if (!isOperationName(op.name)) return false;
  const parsed = operations[op.name].input.safeParse(op.input);
  if (!parsed.success) return false;
  return staleAnswerFor(db, { base: op.base, deviceId }, contextViewer({ actor: op.actor }), op.name, parsed.data as never);
}

/** Step 4 for a copy just loaded from a snapshot: the queue run again on top. */
export function replayQueue(db: AtlasDb, deviceId: string): LocalFailure[] {
  return replayPending(db, deviceId, new Changes()).failing;
}

class Changes {
  private readonly seen = new Map<string, ChangedEntity>();
  add(entity: string, entityId: string): void {
    this.seen.set(`${entity}\u0000${entityId}`, { entity, entityId });
  }
  list(): ChangedEntity[] {
    return [...this.seen.values()];
  }
}

/** JSON with object keys sorted, so two values compare by content alone. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * The fast path: the events are exactly the head of the queue's own events
 * (same ids, same rows) and the server answered nothing else. They are
 * already applied here, so they only take the server's numbers. Returns the
 * renumbered events, or null when the fast path does not apply.
 */
function tryFastPath(db: AtlasDb, after: number, events: readonly WireEvent[], answered: ReadonlySet<string>): AtlasEvent[] | null {
  const head = listPending(db)[0];
  if (head === undefined || events.length === 0 || after !== getLastSeq(db)) return null;
  if (events.some((event) => event.opId !== head.opId)) return null;
  for (const id of answered) if (id !== head.opId) return null;
  const local = storedEvents(db, 'e.op_id = :op AND e.seq > :base', { op: head.opId, base: PENDING_SEQ_BASE });
  if (local.length !== events.length) return null;
  let lastSeq = getLastSeq(db);
  for (let i = 0; i < events.length; i++) {
    const incoming = events[i];
    const mine = local[i];
    if (incoming === undefined || mine === undefined || incoming.seq !== lastSeq + 1) return null;
    if (canonical({ ...toWireEvent(mine), seq: 0 }) !== canonical({ ...incoming, seq: 0 })) return null;
    lastSeq = incoming.seq;
  }
  for (const incoming of events) {
    if (incoming.entity === SCRUB_RECORD && incoming.kind === 'insert') checkScrubAnswer(db, head.opId, incoming.row);
  }
  withEventsUnlocked(db, () => {
    events.forEach((incoming, i) => {
      const mine = local[i];
      if (mine) statement(db, `UPDATE events SET seq = :seq WHERE seq = :old`).run({ seq: incoming.seq, old: mine.seq });
    });
  });
  setLastSeq(db, lastSeq);
  removePending(db, [head.opId]);
  return storedEvents(db, 'e.op_id = :op', { op: head.opId });
}

const rebaseInputSchema = z.object({
  after: z.number().int().min(0).optional(),
  events: z.array(wireEventSchema),
  answered: z.array(z.string().min(1)).default([]),
  dropped: z.array(z.object({ opId: idSchema, code: z.string().min(1).max(200) })).default([]),
  heardAt: z.iso.datetime().optional(),
});

function requireDevice(db: AtlasDb): string {
  const deviceId = getDeviceId(db);
  if (deviceId === null || !isDeviceCopy(db)) {
    throw new Error('This database is not a device copy. Give it its device id first (setDeviceId).');
  }
  return deviceId;
}

/**
 * The rebase of docs/sync-design.md, in one transaction:
 *
 * 1. Take the pending operations' effects out: their events, newest first,
 *    rows put back from `before`, events deleted, no new events.
 * 2. Apply the server's events in `seq` order (`applyWireEvent`).
 * 3. Take answered operations off the queue: those in `answered`, and those
 *    whose events arrived (events carry their operation's id).
 * 4. Run the remaining queued operations again, in order, with their own id
 *    and time. One that is refused now stays queued and changes nothing.
 *
 * The fast path skips all that when the events are exactly the head of the
 * queue's own. A server event that cannot be applied exactly throws
 * `ReplicaDivergedError`; any failure leaves the copy as it was.
 */
export function rebase(db: AtlasDb, input: RebaseInput): ReplicaResult {
  const parsed = rebaseInputSchema.parse(input);
  const deviceId = requireDevice(db);
  if (parsed.events.length > 0 && parsed.after === undefined) {
    throw new Error("Events from the server come with their commit's `after`.");
  }
  const after = parsed.after ?? getLastSeq(db);
  const answered = new Set([...parsed.answered, ...parsed.dropped.map((drop) => drop.opId)]);
  const heardAt = parsed.heardAt ?? new Date().toISOString();
  let erased = false;
  const result = hostTransaction(db, (): ReplicaResult => {
    const pending = listPending(db);
    const queued = new Set(pending.map((op) => op.opId));
    const scrubs = new Set(pending.filter((op) => op.name === 'scrubThought').map((op) => op.opId));
    const relevant = [...answered].filter((id) => queued.has(id));
    if (parsed.events.length === 0 && relevant.length === 0) {
      return { changed: [], failing: [], answered: [], fastPath: false, lastSeq: getLastSeq(db), erased: false, recorded: [] };
    }
    const fast = tryFastPath(db, after, parsed.events, new Set(relevant));
    if (fast !== null) {
      erased = eraseFor(db, fast);
      const headId = fast[0]?.opId;
      return {
        changed: [],
        failing: [],
        answered: headId === undefined ? [] : [headId],
        fastPath: true,
        lastSeq: getLastSeq(db),
        erased,
        recorded: [],
      };
    }
    // What each dropped operation was aimed at and wrote is read now, while the copy still shows it as made.
    // Its title is read later, from the server's rows.
    const drafts: DroppedDraft[] = [];
    for (const drop of parsed.dropped) {
      const op = pending.find((queuedOp) => queuedOp.opId === drop.opId);
      const draft = op === undefined ? null : draftDropped(db, op, drop.code);
      if (draft !== null) drafts.push(draft);
    }
    const changed = new Changes();
    takeOutPending(db, changed);
    const { lastSeq, applied } = applyAll(db, getLastSeq(db), after, parsed.events, changed, scrubs);
    setLastSeq(db, lastSeq);
    erased = eraseFor(db, applied);
    // Step 3. A queued scrub is answered by its record, the last of its
    // events: until that arrives (a commit can be split), it stays queued
    // and is not run again.
    const done = new Set(relevant);
    for (const event of parsed.events) {
      if (!queued.has(event.opId)) continue;
      if (!scrubs.has(event.opId) || event.entity === SCRUB_RECORD) done.add(event.opId);
    }
    for (const opId of relevant) {
      if (scrubs.has(opId) && !recordArrived(db, opId)) {
        // The server answered a scrub without running it (dropped). This
        // copy already rewrote its own log for it, and that cannot be put
        // back: only a snapshot makes the copy the server's again.
        throw new ReplicaDivergedError(`The server answered scrub ${opId} without scrubbing; this copy already erased its history.`, {
          opId,
          answered: [opId],
        });
      }
    }
    removePending(db, done);
    // Judged against the server's rows alone, before the rest of the queue runs again on top:
    // a later operation of this device must not make a drop look as if it lost nothing.
    const recorded = drafts.filter((draft) => finishDropped(db, draft, deviceId, heardAt)).map((draft) => draft.op.opId);
    const replay = replayPending(db, deviceId, changed);
    erased = erased || replay.erased;
    return { changed: changed.list(), failing: replay.failing, answered: [...done], fastPath: false, lastSeq: getLastSeq(db), erased, recorded: stillRecorded(db, recorded) };
  });
  if (erased) purgeFreedText(db);
  return result;
}

function recordArrived(db: AtlasDb, opId: string): boolean {
  return (
    selectRow(db, `SELECT 1 AS found FROM events WHERE op_id = :op AND entity = :entity AND seq < :base`, {
      op: opId,
      entity: SCRUB_RECORD,
      base: PENDING_SEQ_BASE,
    }) !== undefined
  );
}

/** A key for a row that treats a node and a step with one id as one thing (see `sameThing` in scrub.ts). */
function rowKey(entity: string, id: string): string {
  return `${entity === 'steps' ? 'nodes' : entity}\u0000${id}`;
}

/** Adds the rows a scrub just run here erased (from its record) to what its queue entry has erased. */
function noteErased(db: AtlasDb, opId: string): void {
  const record = storedEvents(db, 'e.op_id = :op AND e.entity = :entity AND e.seq > :base', {
    op: opId,
    entity: SCRUB_RECORD,
    base: PENDING_SEQ_BASE,
  })[0];
  if (record?.after == null) return;
  // Only rows with confirmed history count: erasing what only this copy's
  // queue wrote loses nothing the server has.
  const read = readScrubRecord(record.after);
  const rows = read.rows.filter((row) => hasConfirmedHistory(db, row.table, row.entityId));
  // Shorthand is named by the id of the first event about it; a confirmed one is history the server has.
  const aliases = read.aliases.filter((id) => isConfirmedEvent(db, id));
  addErasedRows(db, opId, [...rows.map((row) => [row.table, row.entityId] as const), ...aliases.map((id) => ['aliases', id] as const)]);
}

function isConfirmedEvent(db: AtlasDb, id: string): boolean {
  return selectRow(db, `SELECT 1 AS found FROM events WHERE id = :id AND seq < :base`, { id, base: PENDING_SEQ_BASE }) !== undefined;
}

function hasConfirmedHistory(db: AtlasDb, entity: string, id: string): boolean {
  const entities = entity === 'nodes' || entity === 'steps' ? ['nodes', 'steps'] : [entity];
  return entities.some(
    (name) =>
      selectRow(db, `SELECT 1 AS found FROM events WHERE entity = :entity AND entity_id = :id AND seq < :base LIMIT 1`, {
        entity: name,
        id,
        base: PENDING_SEQ_BASE,
      }) !== undefined,
  );
}

/**
 * Checks the server's record of a queued scrub against what this copy has
 * erased for it. Every row with confirmed history that this copy erased (on
 * any run, see `noteErased`) must be in the server's record too; otherwise
 * this copy has lost history the server kept, which cannot be put back, and
 * only a snapshot makes the copy the server's again.
 */
function checkScrubAnswer(db: AtlasDb, opId: string, serverRecord: WireRow): void {
  let record: ScrubRecord;
  try {
    record = readScrubRecord(serverRecord);
  } catch {
    throw new ReplicaDivergedError(`The server's record of scrub ${opId} is not well formed.`, { opId, answered: [opId] });
  }
  const covered = new Set([...record.rows.map((row) => rowKey(row.table, row.entityId)), ...record.aliases.map((id) => rowKey('aliases', id))]);
  for (const [entity, id] of erasedRows(db, opId)) {
    if (covered.has(rowKey(entity, id))) continue;
    throw new ReplicaDivergedError(
      `The server's scrub ${opId} did not erase ${entity} ${id}, whose history this copy already erased.`,
      { opId, entity, entityId: id, answered: [opId] },
    );
  }
}

/**
 * Applies the server's events to this copy (a `commit`). With operations
 * queued this is a rebase, since their effects must come out first; with
 * none it is step 2 alone. Same result either way.
 */
export function applyServerEvents(db: AtlasDb, commit: CommitInput): ReplicaResult {
  return rebase(db, { after: commit.after, events: commit.events });
}

// ------------------------------------------------------- local operations

export interface LocalOperationInput {
  /** A ULID the client makes; it becomes the operation's id here and at the server. */
  readonly opId: string;
  /** A registry name. */
  readonly name: string;
  readonly input: unknown;
  /** When the change is made. */
  readonly at: Date;
  /** `user`, or `agent:<name>` for an agent's operation on a desktop. */
  readonly actor: string;
  /** This device's id. Must be the copy's own. */
  readonly deviceId: string;
  readonly batchId?: string;
}

const localOperationSchema = z.object({
  opId: idSchema,
  name: z.string().min(1),
  input: z.unknown(),
  at: z.date(),
  actor: actorSchema,
  deviceId: idSchema,
  batchId: idSchema.optional(),
});

/**
 * Runs an operation on this copy and queues it for the server, in one
 * transaction: through `runOperation` with the given id and time, so it
 * writes the same ids the server will. If core refuses it, nothing is queued
 * and the error is thrown, as the server would have thrown it.
 */
export function runLocalOperation<N extends OperationName>(
  db: AtlasDb,
  op: LocalOperationInput & { readonly name: N; readonly input: OperationInput<N> },
): OperationResult<N>;
export function runLocalOperation(db: AtlasDb, op: LocalOperationInput): unknown;
export function runLocalOperation(db: AtlasDb, op: LocalOperationInput): unknown {
  const parsed = localOperationSchema.parse(op);
  const deviceId = requireDevice(db);
  if (parsed.deviceId !== deviceId) throw new Error(`This copy belongs to device ${deviceId}, not ${parsed.deviceId}.`);
  const pending: PendingOperation = {
    opId: parsed.opId,
    ord: 0,
    name: parsed.name,
    input: parsed.input,
    at: parsed.at.toISOString(),
    actor: parsed.actor,
    batchId: parsed.batchId ?? null,
    // What this copy had seen when the operation was made. Read here, once: sending it later, or
    // running it again after a rebase, does not change when it was made.
    base: getLastSeq(db),
    refusals: 0,
    held: null,
    sent: false,
  };
  const result = hostTransaction(db, () => {
    const secret = parsed.name === 'scrubThought' ? scrubbedText(db, parsed.input) : null;
    const writers = secret === null ? null : pendingWriters(db);
    const value = runOperation(db, contextFor(pending, deviceId), parsed.name, parsed.input);
    enqueuePending(db, pending);
    if (parsed.name === 'scrubThought') {
      noteErased(db, parsed.opId);
      if (secret !== null && writers !== null) scrubQueuedInputs(db, parsed.opId, parsed.input, secret, writers);
    }
    return value;
  });
  if (parsed.name === 'scrubThought') purgeFreedText(db);
  return result;
}

/**
 * Every wording of the thought a scrub is about to remove that this copy
 * still stores (what it holds now, and each version in its events), or null
 * when there is none to know (already marked, or no such thought).
 */
function scrubbedText(db: AtlasDb, input: unknown): string[] | null {
  const thoughtId = (input as { thoughtId?: unknown } | null)?.thoughtId;
  if (typeof thoughtId !== 'string') return null;
  const versions = new Map<string, string>();
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value.trim() !== '' && value.trim() !== SCRUBBED_MARK) versions.set(value.trim().toLowerCase(), value);
  };
  add(selectRow(db, `SELECT text FROM thoughts WHERE id = :id`, { id: thoughtId })?.['text']);
  for (const event of storedEvents(db, `e.entity = 'thoughts' AND e.entity_id = :id`, { id: thoughtId })) {
    add(event.before?.['text']);
    add(event.after?.['text']);
  }
  return versions.size === 0 ? null : [...versions.values()].sort((a, b) => b.length - a.length);
}

/** A key for one column of one row, a node and a step with one id being one thing. */
function placeKey(entity: string, id: string, column: string): string {
  return `${rowKey(entity, id)}\u0000${column}`;
}

/**
 * Which queued operations wrote which typed text on this copy: for every
 * text column of every row, the operations whose unconfirmed events made
 * the row or changed that column. Read before a scrub runs, because its
 * rewrite of the log makes those events look alike afterwards. Shorthand is
 * listed by the id of the event that made it.
 */
function pendingWriters(db: AtlasDb): Map<string, Set<string>> {
  const writers = new Map<string, Set<string>>();
  const add = (key: string, opId: string): void => {
    const known = writers.get(key);
    if (known) known.add(opId);
    else writers.set(key, new Set([opId]));
  };
  for (const event of storedEvents(db, 'e.seq > :base', { base: PENDING_SEQ_BASE })) {
    const { before, after } = event;
    if (after === null) continue;
    if (event.entity === 'aliases') {
      add(placeKey('aliases', event.id, ''), event.opId);
      continue;
    }
    for (const column of textColumnsOf(event.entity)) {
      const value = after[column] ?? null;
      if (value !== null && (before === null || (before[column] ?? null) !== value)) add(placeKey(event.entity, event.entityId, column), event.opId);
    }
  }
  return writers;
}

/**
 * After a scrub on this device, the text also sits in the inputs of
 * earlier queued operations that wrote what it scrubbed: the thought's
 * capture and edits, and whatever typed the text into a place chosen in
 * `also` (a title typed by hand, a step, a link). They are all ahead of the
 * scrub in the queue, so the server will run them and then the scrub;
 * sending the mark in place of the text keeps it from ever reaching the
 * server. In each such input every string holding the text has the copies
 * replaced by the mark (`scrubDeep`); the thought's own capture and edits
 * get the mark as their whole text, as the scrub leaves the thought. Queued
 * shorthand the scrub removed leaves the queue: the server never hears of it.
 *
 * Only the operations that wrote a scrubbed column are changed (`writers`,
 * from `pendingWriters`). One that wrote another column of the same row is
 * sent as typed: an item made from the thought with a title typed by hand
 * keeps that title, unless the title was chosen too.
 *
 * The inputs are changed only when that is the whole story. They are left
 * as typed, so the server scrubs the real text itself, when:
 *
 * - a place chosen in `also` has history the server holds. The server
 *   checks a place against the thought's text before erasing it, and with
 *   the text masked it could not, and would keep what this copy erased;
 * - a copy of the text that was not chosen sits in something a queued
 *   operation made (an item whose title was copied from the thought). With
 *   the capture masked the server would copy the mark instead, and the
 *   place the user chose to keep would lose its text;
 * - one of the operations has already gone out. The server may hold its
 *   text, and masking the rest would leave the server unable to find it.
 */
function scrubQueuedInputs(
  db: AtlasDb,
  scrubOpId: string,
  input: unknown,
  versions: readonly string[],
  writers: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  const thoughtId = (input as { thoughtId?: unknown } | null)?.thoughtId;
  const record = storedEvents(db, 'e.op_id = :op AND e.entity = :entity', { op: scrubOpId, entity: SCRUB_RECORD })[0];
  if (typeof thoughtId !== 'string' || record?.after == null) return;
  const read = readScrubRecord(record.after);
  const wrote = new Set<string>();
  const made = new Set<string>();
  for (const row of read.rows) {
    for (const column of row.columns) for (const opId of writers.get(placeKey(row.table, row.entityId, column)) ?? []) wrote.add(opId);
  }
  for (const id of read.aliases) for (const opId of writers.get(placeKey('aliases', id, '')) ?? []) made.add(opId);

  const queue = listPending(db).filter((op) => op.opId !== scrubOpId);
  const next = new Map<string, unknown>();
  for (const op of queue) {
    if (!wrote.has(op.opId) || made.has(op.opId)) continue;
    let value = versions.reduce<unknown>((current, text) => scrubDeep(current, text), op.input);
    const object = value as Record<string, unknown> | null;
    if (object !== null && typeof object === 'object' && typeof object['text'] === 'string') {
      const edits = op.name === 'editThought' && object['thoughtId'] === thoughtId;
      const captured =
        op.name === 'captureThought' &&
        selectRow(
          db,
          `SELECT 1 AS found FROM events WHERE op_id = :op AND entity = 'thoughts' AND entity_id = :id AND before IS NULL`,
          { op: op.opId, id: thoughtId },
        ) !== undefined;
      if (edits || captured) value = { ...object, text: SCRUBBED_MARK };
    }
    if (canonical(value) !== canonical(op.input)) next.set(op.opId, value);
  }
  if (next.size === 0 && made.size === 0) return;

  const alsoRows = read.rows.filter((row) => !(row.table === 'thoughts' && row.entityId === thoughtId));
  const serverHolds = alsoRows.some((row) => hasConfirmedHistory(db, row.table, row.entityId)) || read.aliases.some((id) => isConfirmedEvent(db, id));
  const alreadyOut = queue.some((op) => op.sent && (next.has(op.opId) || made.has(op.opId)));
  // The scrub's rewrite masked every chosen place in the queue's own events, so a copy still there was not chosen.
  const keptCopy = storedEvents(db, 'e.seq > :base AND e.op_id <> :op', { base: PENDING_SEQ_BASE, op: scrubOpId }).some(
    (event) => event.after !== null && versions.some((text) => columnsHolding(event.entity, event.after ?? {}, text).length > 0),
  );
  if (serverHolds || alreadyOut || keptCopy) return;
  for (const [opId, value] of next) replacePendingInput(db, opId, value);
  removePending(db, made);
}

// ------------------------------------------------------- a brand-new copy

/** The name of the placeholder `devices` row a new copy holds until its first snapshot. */
export const PLACEHOLDER_DEVICE_NAME = 'this-device';

/** The device id a token names. A malformed token is refused without being repeated in the error. */
function deviceIdOfToken(token: string): string {
  const match = typeof token === 'string' ? /^([0-9A-HJKMNP-TV-Z]{26})_[A-Za-z0-9_-]{16,}$/.exec(token.startsWith(DEVICE_TOKEN_PREFIX) ? token.slice(DEVICE_TOKEN_PREFIX.length) : '') : null;
  const deviceId = match?.[1];
  if (deviceId === undefined) throw new Error('That is not a device token.');
  return deviceId;
}

/**
 * Makes an empty database the copy of the device a token names, before it
 * has ever reached the server, so it can run and queue operations offline
 * from the start. A device token is `atlas_<deviceId>_<secret>`; the id is
 * read from it, `setDeviceId` is called, and a placeholder `devices` row
 * for it is written (events name their device, and the table must hold it),
 * with a hash that matches no token. The token itself is never stored. The
 * first snapshot (`importSnapshot`) replaces the placeholder with the
 * server's row and keeps the queue. A malformed token is refused without
 * being repeated in the error. Refused on a database that holds the
 * server's log, or that is another device's copy.
 */
export function prepareDeviceCopy(
  db: AtlasDb,
  token: string,
  options: { readonly kind?: 'desktop' | 'phone'; readonly now?: Date } = {},
): { readonly deviceId: string } {
  const deviceId = deviceIdOfToken(token);
  return hostTransaction(db, () => {
    const current = getDeviceId(db);
    if (current === null) {
      // A new database holds one thing besides the schema: the Do next list
      // that `setUpDatabase` seeds, with its event. The list stays (every
      // copy has it under the same id); its event goes, since the server's
      // log has its own and the first sync is a snapshot. Anything else in
      // the log means this is not a new database.
      if (selectRow(db, `SELECT 1 AS found FROM events WHERE op <> 'seed' LIMIT 1`)) {
        throw new Error('This database already holds a log: it is a server database or an older copy, not an empty one.');
      }
      withEventsUnlocked(db, () => statement(db, `DELETE FROM events WHERE op = 'seed'`).run());
    }
    setDeviceId(db, deviceId);
    if (!selectRow(db, `SELECT 1 AS found FROM devices WHERE id = :id`, { id: deviceId })) {
      statement(
        db,
        `INSERT INTO devices (id, name, kind, token_hash, created_at) VALUES (:id, :name, :kind, :hash, :at)`,
      ).run({
        id: deviceId,
        name: PLACEHOLDER_DEVICE_NAME,
        kind: options.kind ?? 'phone',
        hash: REPLICA_TOKEN_HASH,
        at: (options.now ?? new Date()).toISOString(),
      });
    }
    return { deviceId };
  });
}

/**
 * Gives a copy to the device a token names, whatever the copy was before:
 *
 * - an empty database is prepared (`prepareDeviceCopy`);
 * - a copy of that same device is left as it is;
 * - a copy of ANOTHER device is moved to this one. That is the copy an app
 *   made before it had a token (it holds a made-up identity no server has
 *   seen), and the copy of a device whose token was replaced.
 *
 * Moving keeps every row and the whole queue. In one transaction: the new
 * device gets a placeholder `devices` row; the events and batches of the
 * operations the server has not answered are put under the new device, so
 * nothing unsent names the old one; the copy takes the new identity; and
 * its last applied `seq` goes back to 0, so its next connection begins with
 * a snapshot. The snapshot brings the server's rows, the new device's own
 * among them, and runs the queue again on top as the new device
 * (`importSnapshot`). The server records each queued operation under the
 * device whose token sent it, so what was made under the old identity and
 * not yet sent is recorded as the new device's. Confirmed history is not
 * touched: what the server already holds stays under the device that sent
 * it. The made-up identity of a copy that never synced is removed, since
 * nothing names it any more.
 *
 * The copy's place in the log (its last applied `seq`) is never reset. A
 * copy that has synced is marked as wanting a snapshot (`wantSnapshot`),
 * and the engine takes one only after it and the server have checked that
 * the server holds everything the copy does; a copy that stands past the
 * server stops instead (`ahead_of_server`) and keeps every change. The copy
 * still remembers its server (`getServerId`), so a token
 * for another server's device is stopped at the first connection.
 * The token itself is never stored.
 */
export function pairDeviceCopy(
  db: AtlasDb,
  token: string,
  options: { readonly kind?: 'desktop' | 'phone'; readonly now?: Date } = {},
): { readonly deviceId: string; readonly was: 'new' | 'same' | 'moved' } {
  const deviceId = deviceIdOfToken(token);
  const current = getDeviceId(db);
  if (current === null) {
    prepareDeviceCopy(db, token, options);
    return { deviceId, was: 'new' };
  }
  if (current === deviceId) return { deviceId, was: 'same' };
  return hostTransaction(db, () => {
    const neverSynced = getLastSeq(db) === 0 && !selectRow(db, `SELECT 1 AS found FROM events WHERE seq < :base LIMIT 1`, { base: PENDING_SEQ_BASE });
    const old = selectRow(db, `SELECT kind FROM devices WHERE id = :id`, { id: current });
    if (!selectRow(db, `SELECT 1 AS found FROM devices WHERE id = :id`, { id: deviceId })) {
      // A device's name is its own alone. The old identity's placeholder gives the name up; a device the
      // server really named so keeps it, and the new placeholder takes a longer one until the snapshot.
      const aside = `${PLACEHOLDER_DEVICE_NAME}-${current.slice(-8).toLowerCase()}`;
      if (neverSynced) statement(db, `UPDATE devices SET name = :aside WHERE id = :id AND name = :name`).run({ aside, id: current, name: PLACEHOLDER_DEVICE_NAME });
      const taken = selectRow(db, `SELECT 1 AS found FROM devices WHERE name = :name`, { name: PLACEHOLDER_DEVICE_NAME }) !== undefined;
      statement(
        db,
        `INSERT INTO devices (id, name, kind, token_hash, created_at) VALUES (:id, :name, :kind, :hash, :at)`,
      ).run({
        id: deviceId,
        name: taken ? `${PLACEHOLDER_DEVICE_NAME}-${deviceId.slice(-8).toLowerCase()}` : PLACEHOLDER_DEVICE_NAME,
        kind: options.kind ?? (old?.['kind'] === 'desktop' ? 'desktop' : 'phone'),
        hash: REPLICA_TOKEN_HASH,
        at: (options.now ?? new Date()).toISOString(),
      });
    }
    // A batch is the queue's own when no confirmed event belongs to it.
    statement(
      db,
      `UPDATE batches SET device_id = :next WHERE device_id = :old
         AND id NOT IN (SELECT batch_id FROM events WHERE batch_id IS NOT NULL AND seq < :base)`,
    ).run({ next: deviceId, old: current, base: PENDING_SEQ_BASE });
    withEventsUnlocked(db, () =>
      statement(db, `UPDATE events SET device_id = :next WHERE device_id = :old AND seq > :base`).run({ next: deviceId, old: current, base: PENDING_SEQ_BASE }),
    );
    // What already went out may be recorded at the server under the device this copy was.
    noteSentAs(db, current);
    replaceDeviceId(db, deviceId);
    // The copy keeps its place in the log. A copy that has one asks for a snapshot at its next connection, and
    // gets it only after the engine and the server have checked that the server holds everything the copy does.
    if (!neverSynced) wantSnapshot(db);
    if (neverSynced) statement(db, `DELETE FROM devices WHERE id = :id AND token_hash = :hash`).run({ id: current, hash: REPLICA_TOKEN_HASH });
    return { deviceId, was: 'moved' as const };
  });
}

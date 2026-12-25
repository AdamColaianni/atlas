import { z } from 'zod';
import { setFallbackTimeZone } from '../clock.js';
import { isTimeZone } from '../dates.js';
import { EVENT_COLUMNS, PENDING_SEQ_BASE, isServerClosed, parseInput, purgeFreedText, selectRow, selectRows, toEvent, type AtlasDb } from '../events.js';
import { statement } from '../statements.js';
import { RuleError, ServerClosedError } from '../errors.js';
import { actorSchema, contextSchema, idSchema, viewerSchema, type OperationContext, type Viewer } from '../types.js';
import { toCommitMessages, toWireEvent, type CommitMessage, type OperationOutcome, type WireEvent } from './protocol.js';

/**
 * The bookkeeping tables of sync (migrations 7 and 8). None of them is logged in
 * `events` or synced: they describe one copy, not the data. Writing them is
 * not an operation, so these helpers write directly.
 *
 * `sync_state` keys: `device_id` (set only on a device; it is what makes a
 * database a device's copy), `last_seq`, `server_time_zone`, `server_id`, and
 * `purge_owed` (see `purgeFreedText`). On a server: `restore_open`,
 * `restore_last`, `server_behind`, and `restore_aside` (see restore.ts).
 */

/**
 * How every device token starts: `atlas_<deviceId>_<secret>`. Kept here, in
 * code a browser Worker can load, so a copy can read its device id from the
 * token (`prepareDeviceCopy`); `devices.ts` makes tokens with it.
 */
export const DEVICE_TOKEN_PREFIX = 'atlas_';

function getState(db: AtlasDb, key: string): string | null {
  const value = statement(db, `SELECT value FROM sync_state WHERE key = :key`).get({ key })?.['value'];
  return typeof value === 'string' ? value : null;
}

function setState(db: AtlasDb, key: string, value: string): void {
  statement(db, `INSERT INTO sync_state (key, value) VALUES (:key, :value) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run({
    key,
    value,
  });
}

/** The device this copy belongs to, or null on the server (and on a copy not yet given one). */
export function getDeviceId(db: AtlasDb): string | null {
  return getState(db, 'device_id');
}

/**
 * Makes this database the copy of `deviceId`. From then on every event an
 * operation writes here is numbered as unconfirmed (above
 * `PENDING_SEQ_BASE`) until the server answers it. Never call it on the
 * server's database. A copy keeps one identity: a different id is refused.
 */
export function setDeviceId(db: AtlasDb, deviceId: string): void {
  const id = parseInput(idSchema, deviceId);
  const current = getDeviceId(db);
  if (current !== null && current !== id) throw new Error(`This copy already belongs to device ${current}.`);
  setState(db, 'device_id', id);
}

/**
 * Gives a copy another identity. `pairDeviceCopy` (replica.ts) is the one
 * caller, and it moves everything that names the old identity in the same
 * transaction. Not exported from the package.
 */
export function replaceDeviceId(db: AtlasDb, deviceId: string): void {
  setState(db, 'device_id', parseInput(idSchema, deviceId));
}

/**
 * The identity of the server this copy syncs with, as the client learned it
 * (null before it has). A copy compares it on each connection, so a server
 * whose database was replaced is noticed. Changing it is the client's call:
 * this only stores it.
 */
export function getServerId(db: AtlasDb): string | null {
  return getState(db, 'server_id');
}

/** Stores the server's identity (see `getServerId`). */
export function setServerId(db: AtlasDb, serverId: string): void {
  setState(db, 'server_id', parseInput(z.string().min(1).max(200), serverId));
}

/** The last server `seq` this copy applied; 0 before any. */
export function getLastSeq(db: AtlasDb): number {
  const value = getState(db, 'last_seq');
  return value === null ? 0 : Number(value);
}

/** Records the last server `seq` applied. The replica functions call it; a client has no need to. */
export function setLastSeq(db: AtlasDb, seq: number): void {
  if (!Number.isSafeInteger(seq) || seq < 0 || seq >= PENDING_SEQ_BASE) throw new Error(`Not a server seq: ${seq}`);
  setState(db, 'last_seq', String(seq));
}

/** The server's default time zone as this copy last heard it, or null. */
export function getServerTimeZone(db: AtlasDb): string | null {
  return getState(db, 'server_time_zone');
}

/**
 * Keeps the server's default time zone (from `welcome` or a snapshot) and
 * makes it this handle's fallback zone at once. `setUpDatabase` applies it
 * again whenever the copy is opened.
 */
export function setServerTimeZone(db: AtlasDb, timeZone: string): void {
  if (!isTimeZone(timeZone)) throw new Error(`Unknown time zone: ${timeZone}`);
  setState(db, 'server_time_zone', timeZone);
  setFallbackTimeZone(db, timeZone);
}

// ------------------------------------------------------------------ queue

/** One operation the server has not answered yet. */
export interface PendingOperation {
  readonly opId: string;
  /** Its place in the queue; strictly increasing. */
  readonly ord: number;
  /** The registry name. */
  readonly name: string;
  readonly input: unknown;
  /** When the device made it, ISO 8601 UTC. */
  readonly at: string;
  readonly actor: string;
  readonly batchId: string | null;
  /**
   * The last server `seq` this copy had applied when the operation was made
   * (0 before its first sync). Set once, when it is queued, and never
   * changed: a rerun after a rebase or a snapshot is still the same
   * operation, made when it was made.
   */
  readonly base: number;
  /** How many connections the server refused its id on (`conflict_id`). */
  readonly refusals: number;
  /** The code it is held back from the server under, or null. See `holdPending`. */
  readonly held: string | null;
  /**
   * Whether it has gone out on any connection, answered or not. The server
   * may hold what a sent operation carried, so its stored input is no longer
   * the only copy (see `scrubQueuedInputs` in replica.ts).
   */
  readonly sent: boolean;
}

function toPending(row: Record<string, unknown>): PendingOperation {
  return {
    opId: String(row['op_id']),
    ord: Number(row['ord']),
    name: String(row['name']),
    input: JSON.parse(String(row['input'])) as unknown,
    at: String(row['at']),
    actor: String(row['actor']),
    batchId: typeof row['batch_id'] === 'string' ? row['batch_id'] : null,
    base: Number(row['base'] ?? 0),
    refusals: Number(row['refusals'] ?? 0),
    held: typeof row['held'] === 'string' ? row['held'] : null,
    sent: Number(row['sent'] ?? 1) !== 0,
  };
}

/**
 * The newest event of the server's log this copy holds, or null when it
 * holds none. Read from the events themselves, not from the last applied
 * `seq`, so it is right whatever that number says. What a device says in `hello`, and what the server compares
 * with its own event of that `seq` (`eventIdAt`).
 */
export function newestConfirmedEvent(db: AtlasDb): { seq: number; id: string } | null {
  return newestConfirmedEvents(db, 1)[0] ?? null;
}

/** How many of the copy's newest confirmed events `importSnapshot` looks for in a snapshot before it replaces them. */
export const HISTORY_CHECKED = 50;

/**
 * The copy's newest events of the server's log, newest first: what a snapshot must agree with before it may
 * replace them. Read from the events themselves, so a copy whose last applied `seq` says 0 while it holds a
 * server's events is still seen to hold them.
 */
export function newestConfirmedEvents(db: AtlasDb, limit: number = HISTORY_CHECKED): { seq: number; id: string }[] {
  // A database that has taken nothing from a server still holds the events that made its first rows (`seed`).
  // They are its own, not the server's, and a first snapshot replaces them.
  const synced = getLastSeq(db) > 0 ? 1 : 0;
  return selectRows(db, `SELECT seq, id FROM events WHERE seq < :base AND (:synced = 1 OR op <> 'seed') ORDER BY seq DESC LIMIT :limit`, {
    base: PENDING_SEQ_BASE,
    synced,
    limit,
  }).map((row) => ({ seq: Number(row['seq']), id: String(row['id']) }));
}

const SNAPSHOT_WANTED = 'snapshot_wanted';

/**
 * Notes that this copy should take a snapshot at its next connection, though
 * it has a position in the log: it was given to another device
 * (`pairDeviceCopy`). The position itself is never reset: it is what the
 * engine and the server check first, so a copy that stands past the server
 * is found out before anything is replaced.
 */
export function wantSnapshot(db: AtlasDb): void {
  setState(db, SNAPSHOT_WANTED, '1');
}

/** Whether a snapshot is wanted (`wantSnapshot`). Cleared by the import of one. */
export function snapshotWanted(db: AtlasDb): boolean {
  return getState(db, SNAPSHOT_WANTED) === '1';
}

export function clearSnapshotWanted(db: AtlasDb): void {
  statement(db, `DELETE FROM sync_state WHERE key = :key`).run({ key: SNAPSHOT_WANTED });
}

/** The id of the event with this `seq` in this log, or null when the log has none there. */
export function eventIdAt(db: AtlasDb, seq: number): string | null {
  const id = selectRow(db, `SELECT id FROM events WHERE seq = :seq AND seq < :base`, { seq, base: PENDING_SEQ_BASE })?.['id'];
  return typeof id === 'string' ? id : null;
}

const SENT_AS = 'sent_as';

/** For each queued operation that went out before this copy was given to another device: the devices it went out as. */
function sentAsMap(db: AtlasDb): Record<string, string[]> {
  const stored = getState(db, SENT_AS);
  if (stored === null) return {};
  try {
    const parsed = JSON.parse(stored) as unknown;
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}

/**
 * The devices a queued operation went out as before this copy became the
 * device it is now, oldest first, or an empty list. The engine names them
 * in the operation's message (`sentAs`), so the server can give this device
 * an answer it recorded under the earlier one.
 */
export function sentAs(db: AtlasDb, opId: string): string[] {
  const devices = sentAsMap(db)[opId];
  return Array.isArray(devices) ? devices.filter((id) => typeof id === 'string').slice(-8) : [];
}

/**
 * Called as a copy is given to another device (`pairDeviceCopy`): every
 * queued operation that has gone out is noted as sent by the device the
 * copy was. Operations that have left the queue are forgotten.
 */
export function noteSentAs(db: AtlasDb, deviceId: string): void {
  const before = sentAsMap(db);
  const next: Record<string, string[]> = {};
  for (const op of listPending(db)) {
    const known = (before[op.opId] ?? []).filter((id) => id !== deviceId);
    if (op.sent) next[op.opId] = [...known, deviceId].slice(-8);
    else if (known.length > 0) next[op.opId] = known;
  }
  setState(db, SENT_AS, JSON.stringify(next));
}

/** The queue, oldest first: what the client sends after `caught-up`, in this order. */
export function listPending(db: AtlasDb): PendingOperation[] {
  return selectRows(db, `SELECT * FROM sync_pending ORDER BY ord`).map(toPending);
}

/** One queued operation, or null. */
export function getPending(db: AtlasDb, opId: string): PendingOperation | null {
  const row = selectRow(db, `SELECT * FROM sync_pending WHERE op_id = :id`, { id: opId });
  return row ? toPending(row) : null;
}

/** Appends to the queue. Called by `runLocalOperation` inside its transaction. */
export function enqueuePending(db: AtlasDb, op: Omit<PendingOperation, 'ord' | 'refusals' | 'held' | 'sent'>): void {
  if (!Number.isSafeInteger(op.base) || op.base < 0 || op.base >= PENDING_SEQ_BASE) throw new Error(`Not a server seq: ${op.base}`);
  statement(
    db,
    `INSERT INTO sync_pending (op_id, ord, name, input, at, actor, batch_id, base, sent)
     VALUES (:op_id, (SELECT COALESCE(max(ord), 0) + 1 FROM sync_pending), :name, :input, :at, :actor, :batch_id, :base, 0)`,
  ).run({
    op_id: op.opId,
    name: op.name,
    input: JSON.stringify(op.input ?? {}),
    at: op.at,
    actor: op.actor,
    batch_id: op.batchId,
    base: op.base,
  });
}

/** Notes that a queued operation has gone out on a connection. The client calls it as it sends. */
export function markPendingSent(db: AtlasDb, opId: string): void {
  statement(db, `UPDATE sync_pending SET sent = 1 WHERE op_id = :id AND sent = 0`).run({ id: opId });
}

/**
 * Counts one more connection on which the server refused this operation's
 * id as another writer's, and returns the count. The client holds the
 * operation back once it is refused too often (`holdPending`).
 */
export function countPendingRefusal(db: AtlasDb, opId: string): number {
  statement(db, `UPDATE sync_pending SET refusals = refusals + 1 WHERE op_id = :id`).run({ id: opId });
  return Number(selectRow(db, `SELECT refusals FROM sync_pending WHERE op_id = :id`, { id: opId })?.['refusals'] ?? 0);
}

/**
 * Holds a queued operation back from the server under a code, across
 * restarts, until `releaseHeldPending`. It stays in the queue with its
 * input, and still applies to this copy: nothing typed is deleted.
 */
export function holdPending(db: AtlasDb, opId: string, code: string): void {
  statement(db, `UPDATE sync_pending SET held = :code WHERE op_id = :id`).run({ id: opId, code: parseInput(z.string().min(1).max(100), code) });
}

/** Lets every held operation be sent again, and starts their refusal counts over. Returns their ids. */
export function releaseHeldPending(db: AtlasDb): string[] {
  const ids = selectRows(db, `SELECT op_id FROM sync_pending WHERE held IS NOT NULL ORDER BY ord`).map((row) => String(row['op_id']));
  if (ids.length > 0) statement(db, `UPDATE sync_pending SET held = NULL, refusals = 0 WHERE held IS NOT NULL`).run();
  return ids;
}

export function removePending(db: AtlasDb, opIds: Iterable<string>): void {
  for (const id of opIds) statement(db, `DELETE FROM sync_pending WHERE op_id = :id`).run({ id });
}

/**
 * Adds rows to what a queued scrub has erased on this copy. Each run of the
 * scrub (the first, and each rerun after a rebase) adds what its record
 * names; the server's answer must cover them all (see `rebase`).
 */
export function addErasedRows(db: AtlasDb, opId: string, rows: readonly (readonly [string, string])[]): void {
  if (rows.length === 0) return;
  const known = erasedRows(db, opId);
  const seen = new Set(known.map(([entity, id]) => `${entity}\u0000${id}`));
  const merged = [...known];
  for (const [entity, id] of rows) {
    if (!seen.has(`${entity}\u0000${id}`)) {
      seen.add(`${entity}\u0000${id}`);
      merged.push([entity, id]);
    }
  }
  statement(db, `UPDATE sync_pending SET erased = :erased WHERE op_id = :id`).run({ id: opId, erased: JSON.stringify(merged) });
}

/** The rows a queued scrub has erased on this copy, as `[entity, id]`. */
export function erasedRows(db: AtlasDb, opId: string): (readonly [string, string])[] {
  const value = selectRow(db, `SELECT erased FROM sync_pending WHERE op_id = :id`, { id: opId })?.['erased'];
  if (typeof value !== 'string') return [];
  return z.array(z.tuple([z.string(), z.string()])).parse(JSON.parse(value));
}

/** Replaces the stored input of a queued operation. */
export function replacePendingInput(db: AtlasDb, opId: string, input: unknown): void {
  statement(db, `UPDATE sync_pending SET input = :input WHERE op_id = :id`).run({ id: opId, input: JSON.stringify(input) });
}

// ------------------------------------------------------------ server side

export const syncOpRecordSchema = z.object({
  opId: idSchema,
  deviceId: idSchema,
  /** Who the operation ran as: `user` or `agent:<name>`. */
  actor: actorSchema,
  outcome: z.enum(['applied', 'redirected', 'dropped']),
  code: z.string().min(1).max(200).nullable().default(null),
  at: z.iso.datetime(),
  /**
   * The registry name and input, kept only when the server could not run
   * an operation and the device lets go of it on the answer (a malformed
   * message, repeated internal failures, an agent's mark from a phone, a
   * rule the policy itself broke on), so what was typed is not lost. A
   * scrub and emptying the trash erase the inputs that name or hold what
   * they erase. `listKeptOperations` reads them.
   */
  name: z.string().min(1).max(200).optional(),
  input: z.unknown().optional(),
});
export type SyncOpRecordInput = z.input<typeof syncOpRecordSchema>;

/** What the server recorded for an operation id a device sent. */
export interface SyncOpRecord {
  readonly opId: string;
  readonly deviceId: string;
  readonly actor: string;
  readonly outcome: OperationOutcome;
  readonly code: string | null;
  readonly at: string;
  /** Null unless the server kept the operation after giving up on it. */
  readonly name: string | null;
  readonly input: unknown;
}

function toSyncOp(row: Record<string, unknown>): SyncOpRecord {
  return {
    opId: String(row['op_id']),
    deviceId: String(row['device_id']),
    actor: String(row['actor']),
    outcome: String(row['outcome']) as OperationOutcome,
    code: typeof row['code'] === 'string' ? row['code'] : null,
    at: String(row['at']),
    name: typeof row['name'] === 'string' ? row['name'] : null,
    input: typeof row['input'] === 'string' ? (JSON.parse(row['input']) as unknown) : null,
  };
}

/**
 * An operation the server could not run and kept: its record holds the name
 * and input the device sent, because the device let go of it on the server's
 * answer. `input` is null when a scrub or an emptied trash has since erased
 * it (it named or held what was erased).
 */
export interface KeptOperation {
  readonly opId: string;
  /** Why it was kept: `malformed`, `internal`, `forbidden` (an agent's mark from a phone), or the rule the policy itself broke on. */
  readonly code: string | null;
  /** The registry name the device sent, or null when the message carried none. */
  readonly name: string | null;
  readonly input: unknown;
  readonly device: { readonly id: string; readonly name: string };
  readonly actor: string;
  /** When the server recorded it, ISO 8601 UTC. */
  readonly at: string;
}

function requireUserReader(viewer: Viewer | undefined, what: string): void {
  if ((viewer ?? 'user') !== 'user') {
    throw new RuleError('forbidden', `Only the user can ${what}. They may hold text an agent may not read.`);
  }
}

const keptOptionsSchema = z.object({ viewer: viewerSchema.optional(), limit: z.number().int().min(1).max(1000).default(200) });

/**
 * The operations the server kept after it could not run them, oldest first:
 * what was typed on a device and never became a row. Only the user may read
 * them (`forbidden` for an agent): an input is kept as sent, whatever it
 * names. Server side; a device's copy has none.
 */
export function listKeptOperations(db: AtlasDb, options: { viewer?: Viewer; limit?: number } = {}): KeptOperation[] {
  const parsed = parseInput(keptOptionsSchema, options);
  requireUserReader(parsed.viewer, 'read the operations the server kept');
  return selectRows(
    db,
    `SELECT o.*, (SELECT d.name FROM devices d WHERE d.id = o.device_id) AS device_name
     FROM sync_ops o WHERE o.name IS NOT NULL OR o.input IS NOT NULL ORDER BY o.at, o.op_id LIMIT :limit`,
    { limit: parsed.limit },
  ).map((row) => ({
    opId: String(row['op_id']),
    code: typeof row['code'] === 'string' ? row['code'] : null,
    name: typeof row['name'] === 'string' ? row['name'] : null,
    input: typeof row['input'] === 'string' ? (JSON.parse(row['input']) as unknown) : null,
    device: { id: String(row['device_id']), name: typeof row['device_name'] === 'string' ? row['device_name'] : '' },
    actor: String(row['actor']),
    at: String(row['at']),
  }));
}

export const forgetKeptOperationInputSchema = z.object({ opId: idSchema }).strict();
export type ForgetKeptOperationInput = z.input<typeof forgetKeptOperationInputSchema>;

/**
 * Deletes what the server kept of one operation, once the user has dealt
 * with it: its name and input go, and it leaves `listKeptOperations`. The
 * record of the operation id itself stays, so the same operation sent again
 * is still answered and never run. Only the user, reading as the user, may
 * (`forbidden` otherwise); an id with nothing kept is `not_found`.
 *
 * `sync_ops` is the server's bookkeeping, not data: it is never logged or
 * synced, so this writes no event.
 */
export function forgetKeptOperation(db: AtlasDb, ctx: OperationContext, input: ForgetKeptOperationInput): { opId: string } {
  const context = parseInput(contextSchema, ctx);
  const parsed = parseInput(forgetKeptOperationInputSchema, input);
  if (context.actor !== 'user' || (context.viewer ?? 'user') !== 'user') {
    throw new RuleError('forbidden', 'Only the user can delete an operation the server kept.');
  }
  // Not an event, but still a change asked of the server.
  if (isServerClosed(db)) throw new ServerClosedError();
  const changed = statement(
    db,
    `UPDATE sync_ops SET name = NULL, input = NULL WHERE op_id = :id AND (name IS NOT NULL OR input IS NOT NULL)`,
  ).run({ id: parsed.opId });
  if (Number(changed.changes) === 0) {
    throw new RuleError('not_found', `The server kept no operation with id ${parsed.opId}.`, { what: 'kept operation', id: parsed.opId });
  }
  // What it held was typed text: it leaves the file too.
  purgeFreedText(db);
  return { opId: parsed.opId };
}

/** The server's record of an operation id, or null when it has not seen it. */
export function findSyncOp(db: AtlasDb, opId: string): SyncOpRecord | null {
  const row = selectRow(db, `SELECT * FROM sync_ops WHERE op_id = :id`, { id: opId });
  return row ? toSyncOp(row) : null;
}

/**
 * Records what became of an operation id. Can run inside the operation's
 * transaction or after it. If the server stops between the operation and
 * this record, the resend is still caught: core refuses an operation id
 * that already has events with `duplicate_operation`.
 */
export function recordSyncOp(db: AtlasDb, record: SyncOpRecordInput): SyncOpRecord {
  const parsed = parseInput(syncOpRecordSchema, record);
  statement(
    db,
    `INSERT INTO sync_ops (op_id, device_id, actor, outcome, code, at, name, input)
     VALUES (:op_id, :device_id, :actor, :outcome, :code, :at, :name, :input)`,
  ).run({
    op_id: parsed.opId,
    device_id: parsed.deviceId,
    actor: parsed.actor,
    outcome: parsed.outcome,
    code: parsed.code,
    at: parsed.at,
    name: parsed.name ?? null,
    input: parsed.input === undefined ? null : JSON.stringify(parsed.input),
  });
  const row = selectRow(db, `SELECT * FROM sync_ops WHERE op_id = :id`, { id: parsed.opId });
  if (!row) throw new Error('The operation record was not written.');
  return toSyncOp(row);
}

/**
 * The server's events after `afterSeq`, in order, in wire form: what
 * catch-up and live pushes send. At most `limit` per call; page by the last
 * `seq` returned. Only confirmed events (a device's own unconfirmed ones are
 * never sent). The `after` of a commit made from them is
 * `eventSeqBefore(db, events[0].seq)`, which is `afterSeq` itself whenever
 * `afterSeq` is 0 or the `seq` of a stored event; `commitMessagesAfter` does
 * both steps.
 */
export function wireEventsAfter(db: AtlasDb, afterSeq: number, limit: number = 1000): WireEvent[] {
  return selectRows(
    db,
    `SELECT ${EVENT_COLUMNS} FROM events e WHERE e.seq > :after AND e.seq < :base ORDER BY e.seq LIMIT :limit`,
    { after: afterSeq, base: PENDING_SEQ_BASE, limit },
  )
    .map(toEvent)
    .map(toWireEvent);
}

/**
 * When the server took in the event with this `seq`, ISO 8601 UTC, or null
 * when there is no such event. An event a device's operation wrote is
 * stamped with the device's time, so the server's own time for it is the
 * time it recorded the operation (`sync_ops.at`); any other event was
 * stamped by the server's clock.
 */
export function eventServerTime(db: AtlasDb, seq: number): string | null {
  const row = selectRow(
    db,
    `SELECT COALESCE((SELECT o.at FROM sync_ops o WHERE o.op_id = e.op_id), e.at) AS at FROM events e WHERE e.seq = :seq`,
    { seq },
  );
  return typeof row?.['at'] === 'string' ? row['at'] : null;
}

/** The `seq` of the newest confirmed event before `seq` in this log, or 0 when there is none. */
export function eventSeqBefore(db: AtlasDb, seq: number): number {
  return Number(selectRow(db, `SELECT COALESCE(max(seq), 0) AS seq FROM events WHERE seq < :seq AND seq < :base`, { seq, base: PENDING_SEQ_BASE })?.['seq'] ?? 0);
}

/**
 * The commit messages that carry the server's events after `afterSeq`: at
 * most `limit` events, split under `maxBytes` each, every message's `after`
 * read from the log (so it is right even where the log has a hole). Empty
 * when there is nothing after `afterSeq`. Page by the last `seq` sent.
 */
export function commitMessagesAfter(
  db: AtlasDb,
  afterSeq: number,
  options: { readonly limit?: number; readonly maxBytes?: number } = {},
): CommitMessage[] {
  const events = wireEventsAfter(db, afterSeq, options.limit ?? 1000);
  const first = events[0];
  if (first === undefined) return [];
  return toCommitMessages(events, {
    after: eventSeqBefore(db, first.seq),
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
  });
}

/**
 * Holes in the confirmed log: each pair of neighbouring stored events whose
 * numbers are not consecutive, as `{ after, next }`. The server's log should
 * have none (SQLite's AUTOINCREMENT gives back a number whose transaction
 * rolled back); a test and a health check can say so.
 */
export function findLogGaps(db: AtlasDb): { after: number; next: number }[] {
  return selectRows(
    db,
    `SELECT prev AS after, seq AS next FROM (
       SELECT seq, COALESCE(lag(seq) OVER (ORDER BY seq), 0) AS prev FROM events WHERE seq < :base
     ) WHERE seq <> prev + 1`,
    { base: PENDING_SEQ_BASE },
  ).map((row) => ({ after: Number(row['after']), next: Number(row['next']) }));
}

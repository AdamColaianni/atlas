import { z } from 'zod';
import { isTimeZone } from '../dates.js';
import { PRIMARY_KEYS, isTableName } from '../events.js';
import { REWRITING_OPS, SCRUBBED_MARK, textColumnsOf } from '../scrub.js';
import { actorSchema, idSchema, type AtlasEvent, type Row } from '../types.js';
import { sha256 } from './sha256.js';

// What the server's side of a restore needs besides restore.ts. This file is exported whole from the package.
export { noteHandedOut } from './handed-out.js';
export { scrubUncompared } from './scrub-uncompared.js';

/**
 * The messages of `GET /sync` (docs/sync-design.md, "The connection"), as
 * zod schemas, and the wire form of an event.
 *
 * Every message is a JSON object with a `type`. A side that receives one
 * parses it with `clientMessageSchema` or `serverMessageSchema` and refuses
 * anything else.
 */

/**
 * Bumped whenever a message or the wire event changes shape. 4: records are compared before a restored server takes one, and a device that is ahead shows it.
 *
 * A message that is only an answer to another one needs no new version. `last-seen` is sent to a device that asked
 * for it with `last-seen-wanted` and to no other, and a server that does not know that question ignores it, as it
 * ignores any message after `hello` that is not a valid one and names no operation.
 */
export const PROTOCOL_VERSION = 4;

/**
 * Bounds on what one message may hold, so a malformed or hostile message is
 * refused by its schema before anything reads it. They are set far above
 * anything Atlas writes.
 */
export const WIRE_LIMITS = {
  /** Characters in one value of a row. */
  text: 1_000_000,
  /** Columns in one row. */
  columns: 64,
  /** Characters in a column name, an entity name, an op name, an actor. */
  name: 100,
  /** Characters in an entity id (a list entry's is two ids). */
  entityId: 200,
  /** Events in one `commit`. */
  events: 10_000,
  /** Characters in a free-text message or code. */
  message: 2_000,
  /** Event digests in one `digests`. */
  digests: 1_000,
  /** Devices in one `last-seen`. */
  devices: 1_000,
} as const;

const valueSchema = z.union([z.string().max(WIRE_LIMITS.text), z.number(), z.null()]);
/** A row, a key, or a set of changed columns: column name to value. */
export const wireRowSchema = z
  .record(z.string().min(1).max(WIRE_LIMITS.name), valueSchema)
  .refine((row) => Object.keys(row).length <= WIRE_LIMITS.columns, `A row has at most ${WIRE_LIMITS.columns} columns.`);
export type WireRow = z.infer<typeof wireRowSchema>;

const timeZoneSchema = z.string().refine(isTimeZone, 'Expected an IANA time zone, such as America/Sao_Paulo.');

const wireEventBase = {
  /** The server's number for the event. */
  seq: z.number().int().positive(),
  id: idSchema,
  at: z.string().max(WIRE_LIMITS.name),
  actor: z.string().max(WIRE_LIMITS.name),
  deviceId: idSchema.nullable(),
  batchId: idSchema.nullable(),
  opId: z.string().min(1).max(WIRE_LIMITS.name),
  op: z.string().min(1).max(WIRE_LIMITS.name),
  entity: z.string().min(1).max(WIRE_LIMITS.name),
  entityId: z.string().min(1).max(WIRE_LIMITS.entityId),
  /**
   * The stored `before` and `after`, sent whole only for a table the row
   * helpers do not manage (`devices`), whose rows on a device are not the
   * server's (no token hash, and `last_seen_at` is written outside the log on
   * both sides), so they cannot be rebuilt there. Absent for every other table.
   */
  before: wireRowSchema.nullable().optional(),
  after: wireRowSchema.nullable().optional(),
};

/**
 * One event on the wire. An insert carries the row; an update carries the
 * row's key (as it was before) and only the columns that changed; a delete
 * carries the key. The device rebuilds the full `before` and `after` from
 * its own copy and stores them, so history and undo work offline.
 */
export const wireEventSchema = z.discriminatedUnion('kind', [
  z.object({ ...wireEventBase, kind: z.literal('insert'), row: wireRowSchema }).strict(),
  z.object({ ...wireEventBase, kind: z.literal('update'), key: wireRowSchema, set: wireRowSchema }).strict(),
  z.object({ ...wireEventBase, kind: z.literal('delete'), key: wireRowSchema }).strict(),
]);
export type WireEvent = z.infer<typeof wireEventSchema>;

// ------------------------------------------------------- device to server

export const helloMessageSchema = z
  .object({
    type: z.literal('hello'),
    protocol: z.number().int().positive(),
    schemaVersion: z.number().int().positive(),
    /** The last server `seq` this device applied; 0 for none. */
    lastSeq: z.number().int().min(0),
    /**
     * The newest event of the server's log this copy holds: its `seq` and
     * its id. The server reads it to tell a copy of its own log from a copy
     * of a log it no longer has (a server restored from a backup, or one
     * that lost its last writes): the same `seq` with another id is not this
     * log. Left out by a copy that holds no event.
     */
    last: z.object({ seq: z.number().int().positive(), id: idSchema }).strict().optional(),
  })
  .strict();

/** The agent an operation is made as. Not `user` or `system`: `agent:user` in history would read as the user's own change. */
const agentNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'An agent name, as in agent:<name>.')
  .refine((name) => name !== 'user' && name !== 'system', 'An agent cannot be named user or system.');

export const opMessageSchema = z
  .object({
    type: z.literal('op'),
    opId: idSchema,
    /** A registry name (`operations` in operations.ts), such as `moveNode`. */
    name: z.string().min(1).max(WIRE_LIMITS.name),
    input: z.unknown(),
    /** When the device made the change, ISO 8601 UTC. */
    at: z.iso.datetime(),
    /**
     * The last server `seq` the device had applied when it made the change;
     * 0 for a change made before its first sync. The server reads it as what
     * the device had seen, to tell a stale change from a new one. It is the
     * device's word and no more: see `baseSeq` in the operation context.
     */
    base: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    /** The agent's name (the `claude` of `agent:claude`) when an agent made it. Only a desktop may send it. */
    agent: agentNameSchema.optional(),
    batchId: idSchema.optional(),
    /**
     * The devices this copy was before (`pairDeviceCopy`), named only on an
     * operation that had already gone out under one of them. The server may
     * hold its answer under that device, and gives it to this one. An
     * operation made or first sent as this device never carries it.
     */
    sentAs: z.array(idSchema).min(1).max(8).optional(),
  })
  .strict();

export const pingMessageSchema = z.object({ type: z.literal('ping') }).strict();

/**
 * One batch of the server's own record, given back to a server restored from
 * a backup (docs/restore.md), in answer to `record-wanted`. The events are
 * the device's confirmed ones after `after`, in the form the server sends
 * them in, and may be none. `afterId` is the id of the device's own event at
 * `after`: the server takes the batch only when that is its newest event, so
 * each batch shows by itself that it goes on from what the server holds.
 */
export const recordMessageSchema = z
  .object({
    type: z.literal('record'),
    after: z.number().int().min(0),
    afterId: idSchema.nullable(),
    events: z.array(wireEventSchema).max(WIRE_LIMITS.events),
  })
  .strict();

/**
 * What one confirmed event holds, without holding it: enough to tell whether
 * two copies hold the same event (`sameDigest`). `frame` covers all of it but
 * typed text. `text` has one entry for each typed-text column the event sets,
 * or `*` where a scrub or an emptied trash has erased it on that copy.
 */
export const eventDigestSchema = z
  .object({ id: idSchema, frame: z.string().length(64), text: z.record(z.string().min(1).max(WIRE_LIMITS.name), z.string().min(1).max(64)) })
  .strict();
export type EventDigest = z.infer<typeof eventDigestSchema>;

/** The digests of a device's confirmed events after `after`, in answer to `digests-wanted`. `afterId` is as in `record`. */
export const digestsMessageSchema = z
  .object({
    type: z.literal('digests'),
    after: z.number().int().min(0),
    afterId: idSchema.nullable(),
    digests: z.array(eventDigestSchema).max(WIRE_LIMITS.digests),
  })
  .strict();

/**
 * Asks to be told when the server last heard from each device: now, and as
 * those times move while the connection lasts. Sent once a connection is
 * caught up. A server that does not know it ignores it, and the copy then
 * keeps the times it has.
 */
export const lastSeenWantedMessageSchema = z.object({ type: z.literal('last-seen-wanted') }).strict();

export const clientMessageSchema = z.discriminatedUnion('type', [
  helloMessageSchema,
  opMessageSchema,
  pingMessageSchema,
  recordMessageSchema,
  digestsMessageSchema,
  lastSeenWantedMessageSchema,
]);
export type HelloMessage = z.infer<typeof helloMessageSchema>;
export type OpMessage = z.infer<typeof opMessageSchema>;
export type PingMessage = z.infer<typeof pingMessageSchema>;
export type RecordMessage = z.infer<typeof recordMessageSchema>;
export type DigestsMessage = z.infer<typeof digestsMessageSchema>;
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ------------------------------------------------------- server to device

export const welcomeMessageSchema = z
  .object({
    type: z.literal('welcome'),
    protocol: z.number().int().positive(),
    schemaVersion: z.number().int().positive(),
    deviceId: idSchema,
    /** The server's newest `seq`. */
    seq: z.number().int().min(0),
    /** The server's default time zone: a copy's fallback while the `timezone` setting is unset. */
    timeZone: timeZoneSchema,
    /**
     * Set when this log does not hold what `hello` said the device has: its
     * `lastSeq` is beyond the log, or the log's event at `last.seq` is another
     * one. The server lost writes it had acknowledged, or was restored from a
     * backup. The server closes after it; the device keeps its copy and
     * stops (`ahead_of_server`), since a snapshot would remove what only it
     * still holds.
     */
    ahead: z.literal(true).optional(),
    /**
     * Set while the server takes no changes, or will not take this device's
     * (docs/restore.md). No catch-up follows, and no queue is sent.
     * - `behind`: a device holds more than the server, and nobody has said
     *   yet which devices to take it from. The server closes.
     * - `waiting`: the server is being restored, and not from this device.
     *   The server closes.
     * - `giving`: it is being restored from this device among others. The
     *   connection stays open; `digests-wanted` and `record-wanted` may
     *   follow, and the server closes when the restore is done.
     * - `disagree`: this device's record is not a continuation of the
     *   server's, or not another named device's. The server closes.
     * - `checking`: the device says it holds more than a server that takes
     *   changes. The connection stays open while the server asks it to show
     *   that; then the server closes.
     */
    restore: z.enum(['behind', 'waiting', 'giving', 'disagree', 'checking']).optional(),
  })
  .strict();

/** Why the server would not serve this device. The server closes after it. */
export const refusalCodeSchema = z.enum(['unauthorized', 'revoked', 'upgrade-needed', 'protocol']);
export type RefusalCode = z.infer<typeof refusalCodeSchema>;

export const refusedMessageSchema = z
  .object({ type: z.literal('refused'), code: refusalCodeSchema, message: z.string().max(WIRE_LIMITS.message).optional() })
  .strict();

/**
 * Events the server committed, numbered consecutively: the first is
 * `after + 1` and each next one is one more. `after` is the `seq` of the
 * event just before the first of them in the server's log (0 at the start).
 * The server's log has no holes, so a device can tell that nothing was lost:
 * it applies a commit only when `after` is its last applied `seq`, or when
 * the commit overlaps what it has (the events up to its last `seq` are ones
 * it holds, and the rest follow on from it), and refuses one that skips a
 * number anywhere. See `rebase`.
 */
export const commitMessageSchema = z
  .object({
    type: z.literal('commit'),
    after: z.number().int().min(0),
    events: z.array(wireEventSchema).min(1).max(WIRE_LIMITS.events),
  })
  .strict();

export const caughtUpMessageSchema = z.object({ type: z.literal('caught-up'), seq: z.number().int().min(0) }).strict();

/** What became of an operation at the server. `duplicate`: it was received before; `recorded` says what happened then. */
export const operationOutcomeSchema = z.enum(['applied', 'redirected', 'dropped']);
export type OperationOutcome = z.infer<typeof operationOutcomeSchema>;

export const resultMessageSchema = z
  .object({
    type: z.literal('result'),
    opId: idSchema,
    outcome: z.enum(['applied', 'redirected', 'dropped', 'duplicate']),
    /** The rule error code behind a redirect or a drop. */
    code: z.string().max(WIRE_LIMITS.message).optional(),
    /** For `duplicate`: the outcome recorded the first time. */
    recorded: operationOutcomeSchema.optional(),
  })
  .strict();

export const resnapshotMessageSchema = z.object({ type: z.literal('resnapshot') }).strict();
/** During a restore, or while checking: send the digests of the events after this `seq`, at most `limit`. */
export const digestsWantedMessageSchema = z
  .object({ type: z.literal('digests-wanted'), after: z.number().int().min(0), limit: z.number().int().min(1).max(WIRE_LIMITS.digests) })
  .strict();
/** During a restore, or while checking: send the next batch of the record, after this `seq`. */
export const recordWantedMessageSchema = z.object({ type: z.literal('record-wanted'), after: z.number().int().min(0) }).strict();
/** During a restore: the device's record is not a continuation of the server's. Nothing of the batch was kept. The server closes. */
export const recordRefusedMessageSchema = z.object({ type: z.literal('record-refused') }).strict();
export const pongMessageSchema = z.object({ type: z.literal('pong') }).strict();

/** The `devices` of a `last-seen`: each device's id and when the server last heard from it, by the server's clock. */
export const lastSeenListSchema = z
  .array(z.object({ id: idSchema, at: z.iso.datetime() }).strict())
  .max(WIRE_LIMITS.devices);
export type LastSeenList = z.infer<typeof lastSeenListSchema>;

/**
 * When the server last heard from its devices: only to a device that sent
 * `last-seen-wanted`. The first one names every device that was ever heard
 * from, and each later one those whose time has moved. It is bookkeeping and
 * no part of the log.
 *
 * `devices` is a `LastSeenList`, and is checked where it is used
 * (`takeLastSeen`) and not here: a message that fails its schema ends the
 * connection, and a list of times is not worth that.
 */
export const lastSeenMessageSchema = z.object({ type: z.literal('last-seen'), devices: z.unknown().optional() });

export const serverMessageSchema = z.discriminatedUnion('type', [
  welcomeMessageSchema,
  refusedMessageSchema,
  commitMessageSchema,
  caughtUpMessageSchema,
  resultMessageSchema,
  resnapshotMessageSchema,
  digestsWantedMessageSchema,
  recordWantedMessageSchema,
  recordRefusedMessageSchema,
  pongMessageSchema,
  lastSeenMessageSchema,
]);
export type WelcomeMessage = z.infer<typeof welcomeMessageSchema>;
export type RefusedMessage = z.infer<typeof refusedMessageSchema>;
export type CommitMessage = z.infer<typeof commitMessageSchema>;
export type CaughtUpMessage = z.infer<typeof caughtUpMessageSchema>;
export type ResultMessage = z.infer<typeof resultMessageSchema>;
export type ResnapshotMessage = z.infer<typeof resnapshotMessageSchema>;
export type RecordWantedMessage = z.infer<typeof recordWantedMessageSchema>;
export type RecordRefusedMessage = z.infer<typeof recordRefusedMessageSchema>;
export type PongMessage = z.infer<typeof pongMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;

/** The actor an `op` message runs as: the agent it names, else the user. */
export function actorOfOpMessage(message: OpMessage): string {
  return actorSchema.parse(message.agent === undefined ? 'user' : `agent:${message.agent}`);
}

// ------------------------------------------------------------- wire events

/** The key columns of a synced table. `devices` is keyed by `id` like most. */
export function keyColumns(entity: string): readonly string[] {
  return isTableName(entity) ? PRIMARY_KEYS[entity] : ['id'];
}

function pick(row: Row, columns: readonly string[]): WireRow {
  const out: WireRow = {};
  for (const column of columns) out[column] = row[column] ?? null;
  return out;
}

/**
 * The columns an update changed. A scrub's or an emptied trash's own update
 * events are the exception: the rewrite gives their `before` the values of
 * `after` in the text columns (no stored event may hold the text they
 * replaced), so `before` and `after` no longer show the change. Their text
 * columns are always sent, and the device, which rebuilds `before` from its
 * own row, ends with the same text.
 */
function changedColumns(op: string, entity: string, before: Row, after: Row): string[] {
  const text = REWRITING_OPS.has(op) ? new Set(textColumnsOf(entity)) : new Set<string>();
  return Object.keys(after).filter((column) => text.has(column) || (before[column] ?? null) !== (after[column] ?? null));
}

/**
 * The wire form of a stored event (as `listEvents` returns it). Throws for
 * an event with neither `before` nor `after`, which the schema forbids.
 */
export function toWireEvent(event: AtlasEvent): WireEvent {
  const base = {
    seq: event.seq,
    id: event.id,
    at: event.at,
    actor: event.actor,
    deviceId: event.device?.id ?? null,
    batchId: event.batchId,
    opId: event.opId,
    op: event.op,
    entity: event.entity,
    entityId: event.entityId,
    ...(isTableName(event.entity) ? {} : { before: event.before, after: event.after }),
  };
  const keys = keyColumns(event.entity);
  const { before, after } = event;
  if (before === null && after !== null) return { ...base, kind: 'insert', row: { ...after } };
  if (before !== null && after === null) return { ...base, kind: 'delete', key: pick(before, keys) };
  if (before !== null && after !== null) {
    return { ...base, kind: 'update', key: pick(before, keys), set: pick(after, changedColumns(event.op, event.entity, before, after)) };
  }
  throw new Error(`Event ${event.seq} has neither a before nor an after.`);
}

// ---------------------------------------------------------- event digests

/** JSON with object keys sorted, so equal contents give equal text. */
function sorted(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(sorted).join(',')}]`;
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  return `{${entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => `${JSON.stringify(key)}:${sorted(item)}`).join(',')}}`;
}

const ERASED = '*';

function isErased(column: string, value: unknown): boolean {
  return typeof value === 'string' && (value.includes(SCRUBBED_MARK) || (column === 'fields' && value === '{}'));
}

/** The columns a scrub or an emptied trash may rewrite. Shorthand's key is its text. */
function erasable(entity: string): readonly string[] {
  return entity === 'aliases' ? ['term', 'expansion'] : textColumnsOf(entity);
}

/** The digest of an event as it travels. */
export function digestWireEvent(event: WireEvent): EventDigest {
  const columns = new Set(erasable(event.entity));
  const text: Record<string, string> = {};
  const plain = (row: WireRow | undefined): WireRow | undefined => (row === undefined ? undefined : Object.fromEntries(Object.entries(row).filter(([column]) => !columns.has(column))));
  const source = event.kind === 'insert' ? event.row : event.kind === 'update' ? event.set : event.key;
  for (const [column, value] of Object.entries(source)) {
    // The event's id is hashed in, so the same text in two events does not look alike.
    if (columns.has(column)) text[column] = isErased(column, value) ? ERASED : sha256(`${event.id} ${column} ${JSON.stringify(value)}`);
  }
  const { id, entityId, ...rest } = event;
  const frame = {
    ...rest,
    id,
    // Shorthand is named by its text.
    entityId: event.entity === 'aliases' ? null : entityId,
    ...(event.kind === 'insert' ? { row: plain(event.row) } : { key: plain(event.key) }),
    ...(event.kind === 'update' ? { set: plain(event.set) } : {}),
  };
  return { id, frame: sha256(sorted(frame)), text };
}

/**
 * The digest of a stored event. Where its text was erased, an update may no
 * longer show that it changed a column (both sides hold the mark), so every
 * such column is given as erased.
 */
export function digestEvent(event: AtlasEvent): EventDigest {
  const digest = digestWireEvent(toWireEvent(event));
  if (event.before === null || event.after === null) return digest;
  for (const column of erasable(event.entity)) if (isErased(column, event.after[column])) digest.text[column] = ERASED;
  return digest;
}

/**
 * Whether two copies hold the same event. Copies of one record differ in one
 * way only: text that a scrub or an emptied trash has erased on one of them,
 * which there is then nothing to compare with.
 */
export function sameDigest(a: EventDigest, b: EventDigest): boolean {
  if (a.id !== b.id || a.frame !== b.frame) return false;
  return [...new Set([...Object.keys(a.text), ...Object.keys(b.text)])].every((column) => a.text[column] === b.text[column] || a.text[column] === ERASED || b.text[column] === ERASED);
}

/** Whether a digest says that this column's text was erased. */
export function erasedInDigest(digest: EventDigest, column: string): boolean {
  return digest.text[column] === ERASED;
}

/** The default bound on one `commit` message, in characters of JSON. */
export const DEFAULT_COMMIT_BYTES = 256 * 1024;

export interface CommitOptions {
  /**
   * The `seq` of the event just before `events[0]` in the server's log (0
   * when it is the first): the first message's `after`. Each later message's
   * `after` is the last `seq` of the one before it. `commitMessagesAfter` in
   * state.ts reads it from the log.
   */
  readonly after: number;
  /** The bound on one message, in characters of JSON. */
  readonly maxBytes?: number;
}

/**
 * Splits wire events, in order (consecutive in the server's log), into
 * `commit` messages whose JSON stays under `maxBytes` characters each. An
 * event larger than that on its own goes in a message by itself rather than
 * be split. Never returns an empty message. Throws when the events are not
 * numbered consecutively from `after + 1`.
 */
export function toCommitMessages(events: readonly WireEvent[], options: CommitOptions): CommitMessage[] {
  const maxBytes = options.maxBytes ?? DEFAULT_COMMIT_BYTES;
  const out: CommitMessage[] = [];
  // `{"type":"commit","after":<n>,"events":[]}` and a comma between events.
  const overhead = 60;
  let after = options.after;
  let current: WireEvent[] = [];
  let size = overhead;
  let previous = options.after;
  for (const event of events) {
    // The server's log has no holes, and a device refuses a commit that
    // skips a number, so a hole is caught here, before anything is sent.
    if (event.seq !== previous + 1) {
      throw new Error(`Events for a commit must be consecutive: ${event.seq} follows ${previous}.`);
    }
    previous = event.seq;
    const length = JSON.stringify(event).length + 1;
    if (current.length > 0 && (size + length > maxBytes || current.length >= WIRE_LIMITS.events)) {
      out.push({ type: 'commit', after, events: current });
      after = current[current.length - 1]?.seq ?? after;
      current = [];
      size = overhead;
    }
    current.push(event);
    size += length;
  }
  if (current.length > 0) out.push({ type: 'commit', after, events: current });
  return out;
}

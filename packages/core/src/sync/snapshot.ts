import { z } from 'zod';
import { fallbackTimeZone } from '../clock.js';
import { isTimeZone } from '../dates.js';
import { PENDING_SEQ_BASE, hostTransaction, purgeFreedText, selectRow, selectRows, withEventsUnlocked, type AtlasDb } from '../events.js';
import { statement } from '../statements.js';
import { reconcileDropped } from './dropped.js';
import { PROTOCOL_VERSION, wireRowSchema, type WireRow } from './protocol.js';
import { REPLICA_TOKEN_HASH, replayQueue, type LocalFailure } from './replica.js';
import { SnapshotBehindError } from './errors.js';
import { clearSnapshotWanted, getDeviceId, listPending, newestConfirmedEvents, removePending, setLastSeq, setServerTimeZone } from './state.js';

/**
 * Snapshots: the whole synced database as JSON lines, taken at one point of
 * the log, for a new device or one told to `resnapshot`.
 *
 * Every table a copy keeps is in it, in an order that satisfies the tree's
 * triggers on load (areas, then topics, then items; steps after items).
 * `devices` comes without token hashes. Not in it: `sync_pending`,
 * `sync_state`, `sync_ops`, `sync_dropped` (each copy's own), and the search index (rebuilt
 * by the triggers as the rows go in).
 */

/** The synced tables, in load order, with how each is read in a stable order. */
const TABLES: readonly { readonly name: string; readonly order: string }[] = [
  { name: 'devices', order: 'id' },
  { name: 'periods', order: 'id' },
  { name: 'nodes', order: `CASE kind WHEN 'area' THEN 0 WHEN 'topic' THEN 1 ELSE 2 END, id` },
  { name: 'steps', order: 'id' },
  { name: 'thoughts', order: 'id' },
  { name: 'routine_log', order: 'id' },
  { name: 'lists', order: 'id' },
  { name: 'list_entries', order: 'list_id, node_id' },
  { name: 'links', order: 'id' },
  { name: 'attachments', order: 'id' },
  { name: 'batches', order: 'id' },
  { name: 'events', order: 'seq' },
  { name: 'aliases', order: 'term, expansion' },
  { name: 'settings', order: 'key' },
];

/** The names of the tables a snapshot holds. */
export const SNAPSHOT_TABLES: readonly string[] = TABLES.map((table) => table.name);

export const snapshotHeaderSchema = z
  .object({
    type: z.literal('header'),
    protocol: z.number().int().positive(),
    schemaVersion: z.number().int().positive(),
    /** The newest event `seq` in the snapshot: a device connects with it as `lastSeq`. */
    seq: z.number().int().min(0),
    /** The server's default time zone. */
    timeZone: z.string().refine(isTimeZone, 'Expected an IANA time zone.'),
  })
  .strict();
export const snapshotRowSchema = z
  .object({ type: z.literal('row'), table: z.enum(SNAPSHOT_TABLES as [string, ...string[]]), row: wireRowSchema })
  .strict();
export const snapshotEndSchema = z.object({ type: z.literal('end'), rows: z.number().int().min(0) }).strict();
export const snapshotLineSchema = z.discriminatedUnion('type', [snapshotHeaderSchema, snapshotRowSchema, snapshotEndSchema]);
export type SnapshotHeader = z.infer<typeof snapshotHeaderSchema>;
export type SnapshotLine = z.infer<typeof snapshotLineSchema>;

/**
 * The whole database as snapshot lines: a header, one line per row, and an
 * end line with the count, so a truncated snapshot is refused. Read in one
 * read transaction, so every line belongs to the same point of the log; that
 * is why it returns an array rather than streaming, since a stream would hold
 * the transaction open across whatever the caller did between lines. Each
 * line is one `JSON.stringify` away from a line of the `GET /sync/snapshot`
 * body. Only confirmed events are included.
 */
export function exportSnapshot(db: AtlasDb): SnapshotLine[] {
  if (db.isTransaction) throw new Error('A snapshot is taken in its own read transaction.');
  db.exec('BEGIN');
  try {
    const seq = Number(
      selectRow(db, `SELECT COALESCE(max(seq), 0) AS seq FROM events WHERE seq < :base`, { base: PENDING_SEQ_BASE })?.['seq'] ?? 0,
    );
    const lines: SnapshotLine[] = [
      { type: 'header', protocol: PROTOCOL_VERSION, schemaVersion: currentSchemaVersion(db), seq, timeZone: fallbackTimeZone(db) },
    ];
    let rows = 0;
    for (const table of TABLES) {
      const where = table.name === 'events' ? `WHERE seq < ${PENDING_SEQ_BASE}` : '';
      for (const raw of selectRows(db, `SELECT * FROM ${table.name} ${where} ORDER BY ${table.order}`)) {
        const row: WireRow = { ...raw };
        if (table.name === 'devices') delete row['token_hash'];
        lines.push({ type: 'row', table: table.name, row });
        rows++;
      }
    }
    lines.push({ type: 'end', rows });
    db.exec('COMMIT');
    return lines;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/** `db.ts` names `node:sqlite`, which a Worker does not have, so the version is read here. */
function currentSchemaVersion(db: AtlasDb): number {
  return Number(selectRow(db, 'PRAGMA user_version')?.['user_version'] ?? 0);
}

export interface ImportResult {
  /** The `seq` the snapshot was taken at, now this copy's last applied. */
  readonly seq: number;
  /** Queued operations that fail on the new copy. They stay queued. */
  readonly failing: readonly LocalFailure[];
  /**
   * Queued operations taken off the queue: those in `answered`, and those
   * whose events the snapshot already holds (the server ran them).
   */
  readonly answered: readonly string[];
  /** Always true: the whole copy, log included, was replaced, so the screens read everything again. */
  readonly erased: true;
}

export interface ImportOptions {
  /** Operation ids the server has answered: taken off the queue before it runs again (a scrub the server dropped, say). */
  readonly answered?: readonly string[];
}

/** The columns of each table in this copy's schema, so no other name reaches SQL. */
function columnsOf(db: AtlasDb, table: string): ReadonlySet<string> {
  return new Set(selectRows(db, `SELECT name FROM pragma_table_info(:t)`, { t: table }).map((row) => String(row['name'])));
}

/**
 * Replaces this copy's data with a snapshot, in one transaction, keeping the
 * device's identity and its queue: every synced table is emptied and loaded
 * from the lines, the last applied `seq` and the server's time zone are set
 * from the header, the operations the server answered are taken off the
 * queue (`answered`, and any whose events the snapshot holds), and the rest
 * run again on top. The search index follows the rows through its triggers.
 * A placeholder `devices` row (`prepareDeviceCopy`) is replaced by the
 * server's. The write-ahead log is purged afterwards, since the old rows
 * may have held text since scrubbed.
 *
 * Refused whole with `SnapshotBehindError` (nothing changes) when the
 * snapshot does not hold what this copy already took from the server's log:
 * it is from an earlier point, or one of the copy's newest events is another
 * event in it, or none of them is in it at all.
 *
 * Refused whole (nothing changes) when the snapshot is incomplete, of
 * another schema version, names a table or column this copy does not have,
 * holds an event numbered as unconfirmed, says a `seq` other than its newest
 * event's, or does not hold this device.
 */
export function importSnapshot(db: AtlasDb, lines: readonly unknown[], options: ImportOptions = {}): ImportResult {
  const parsed = lines.map((line) => snapshotLineSchema.parse(line));
  const header = parsed[0];
  const end = parsed[parsed.length - 1];
  if (header?.type !== 'header') throw new Error('A snapshot starts with its header.');
  if (end?.type !== 'end') throw new Error('The snapshot is incomplete: it has no end line.');
  const rows = parsed.slice(1, -1);
  if (rows.length !== end.rows || rows.some((line) => line.type !== 'row')) {
    throw new Error('The snapshot is incomplete: its rows do not match its count.');
  }
  if (header.schemaVersion !== currentSchemaVersion(db)) {
    throw new Error(`The snapshot is at schema version ${header.schemaVersion}; this copy is at ${currentSchemaVersion(db)}.`);
  }
  const deviceId = getDeviceId(db);
  if (deviceId === null) throw new Error('This database is not a device copy. Give it its device id first (setDeviceId).');
  let newest = 0;
  /** The snapshot's events by number, to compare with the ones this copy holds. */
  const eventIds = new Map<number, string>();
  const opIds = new Set<string>();
  let holdsDevice = false;
  const known = new Map<string, ReadonlySet<string>>();
  for (const line of rows) {
    if (line.type !== 'row') continue;
    let columns = known.get(line.table);
    if (columns === undefined) {
      columns = columnsOf(db, line.table);
      known.set(line.table, columns);
    }
    for (const column of Object.keys(line.row)) {
      if (!columns.has(column) || (line.table === 'devices' && column === 'token_hash')) {
        throw new Error(`The snapshot names a column ${line.table} does not have here.`);
      }
    }
    if (line.table === 'events') {
      const seq = line.row['seq'];
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || seq >= PENDING_SEQ_BASE) {
        throw new Error('The snapshot holds an event that is not numbered as the server numbers them.');
      }
      newest = Math.max(newest, seq);
      if (typeof line.row['id'] === 'string') eventIds.set(seq, line.row['id']);
      if (typeof line.row['op_id'] === 'string') opIds.add(line.row['op_id']);
    }
    if (line.table === 'devices' && line.row['id'] === deviceId) holdsDevice = true;
  }
  if (newest !== header.seq) throw new Error(`The snapshot says it was taken at ${header.seq}, but its newest event is ${newest}.`);
  // What this copy took from the server's log must be in the snapshot, or the import would remove changes the
  // server no longer has. Checked here, in the one place every snapshot passes through.
  const mine = newestConfirmedEvents(db);
  const first = mine[0];
  if (first !== undefined) {
    if (header.seq < first.seq) throw new SnapshotBehindError(`It was taken at ${header.seq}; this copy stands at ${first.seq}.`);
    let shared = 0;
    for (const event of mine) {
      const theirs = eventIds.get(event.seq);
      if (theirs === undefined) continue;
      if (theirs !== event.id) throw new SnapshotBehindError(`Its event ${event.seq} is not the one this copy holds.`);
      shared++;
    }
    if (shared === 0) throw new SnapshotBehindError(`It holds none of this copy's newest ${mine.length} events.`);
  }
  if (!holdsDevice) throw new Error('The snapshot does not hold this device: the server does not know it, or it was revoked and removed.');

  const result = hostTransaction(db, (): ImportResult => {
    // Rows go in table by table; a node may point at one loaded later (a
    // merge, an anchor), so foreign keys are checked at commit. The setting
    // ends with the transaction.
    db.exec('PRAGMA defer_foreign_keys = ON');
    withEventsUnlocked(db, () => {
      for (const table of [...TABLES].reverse()) db.exec(`DELETE FROM ${table.name}`);
    });
    for (const line of rows) {
      if (line.type !== 'row') continue;
      // Table names are the snapshot schema's enum; column names were checked above against this copy's tables.
      const row: WireRow = line.table === 'devices' ? { ...line.row, token_hash: REPLICA_TOKEN_HASH } : line.row;
      const columns = Object.keys(row);
      statement(db, `INSERT INTO ${line.table} (${columns.join(', ')}) VALUES (${columns.map((c) => `:${c}`).join(', ')})`).run(row);
    }
    // The snapshot's rows must hold together on their own. Then foreign keys
    // go back to being checked at once, so a queued operation that runs again
    // below and would break one (undoing a topic's creation after the server
    // filed items under it) is refused alone, as it would be anywhere else,
    // rather than failing the whole import at commit.
    if (db.prepare('PRAGMA foreign_key_check').all().length > 0) {
      throw new Error('The snapshot is inconsistent: a row points at one that is not in it.');
    }
    db.exec('PRAGMA defer_foreign_keys = OFF');
    setLastSeq(db, header.seq);
    clearSnapshotWanted(db);
    setServerTimeZone(db, header.timeZone);
    const answered = new Set(options.answered ?? []);
    const dropped = listPending(db)
      .map((op) => op.opId)
      .filter((id) => answered.has(id) || opIds.has(id));
    removePending(db, dropped);
    // The device's own records of dropped changes are not in a snapshot and are kept, less what the new rows
    // no longer bear out. Judged on the server's rows alone, before the queue runs again on top.
    reconcileDropped(db);
    const failing = replayQueue(db, deviceId);
    return { seq: header.seq, failing, answered: dropped, erased: true };
  });
  purgeFreedText(db);
  return result;
}

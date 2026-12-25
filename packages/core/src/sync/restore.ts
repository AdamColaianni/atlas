import { NotFoundError, RuleError } from '../errors.js';
import {
  DEVICE_OPS,
  EVENT_COLUMNS,
  PENDING_SEQ_BASE,
  RESTORE_OPEN,
  SERVER_BEHIND,
  eventsAside,
  hostTransaction,
  isDeviceCopy,
  latestEventSeq,
  purgeFreedText,
  selectRow,
  selectRows,
  setEventsAside,
  toEvent,
  withEventsUnlocked,
  type AtlasDb,
  type UnnumberedEvent,
} from '../events.js';
import { statement } from '../statements.js';
import type { Row } from '../types.js';
import { RecordRefusedError, isReplicaDivergedError } from './errors.js';
import { handedOut } from './handed-out.js';
import { WIRE_LIMITS, digestEvent, digestWireEvent, erasedInDigest, sameDigest, toCommitMessages, type EventDigest, type WireEvent, type WireRow } from './protocol.js';
import { applyOwnRecord } from './replica.js';
import { noteUnread } from './scrub-uncompared.js';
import { eventIdAt, wireEventsAfter } from './state.js';

/**
 * Restoring the server from a backup (docs/restore.md): the server's side,
 * and at the end the one function a device needs.
 *
 * A restored server holds the front part of a record its devices hold more
 * of. The owner names the devices to take the rest from (`openRestore`).
 * From then until each has connected and has nothing more to give, no change
 * is taken by any route (`mutate` refuses it).
 *
 * First the records are compared. Every named device sends a digest of each
 * event it holds past the backup's last one, and nothing is written until all
 * of them have, and no two differ, the server's own log counted. Then
 * `takeRecord` writes the events of the longest record, exactly as recorded,
 * under their numbers. The others are the front part of it.
 *
 * Taking a record back skips every rule, so it is not an operation: nothing
 * in the registry, the HTTP API, or the agent tools reaches it. Only the hub
 * calls it, and it checks again here, in the transaction that writes, that a
 * restore is open, that the device was named and is not revoked, that the
 * batch goes on from the server's newest event, and that it is what the
 * device showed when the records were compared.
 *
 * All of it is kept in `sync_state`, so it survives a restart:
 * - `restore_open`: the restore under way (`Restore`).
 * - `restore_last`: the one finished last, for the status, and for which
 *   devices it was finished without (`isLeftOut`).
 * - `server_behind`: a device has shown that it holds more than the server.
 * - `restore_shown:<device>:<after>`: digests a named device has sent, a page
 *   at a time. Removed when the restore is done.
 * - `restore_aside`: events of devices added or revoked meanwhile.
 */

const RESTORE_LAST = 'restore_last';

/** Where a copy says it stands: its last applied `seq`, and its newest confirmed event. What `hello` carries. */
export interface DeviceStanding {
  readonly lastSeq: number;
  readonly last?: { readonly seq: number; readonly id: string } | undefined;
}

export interface RestoreDevice {
  readonly id: string;
  name: string;
  /**
   * `awaited`: not connected yet. `showing`: connected, and its record not
   * yet compared. `ready`: compared; it holds more than the server, and waits
   * for the others, or for the one that holds the most to give it. `giving`:
   * that one. `done`: has nothing more to give. `disagrees`: its record is
   * not the server's, or not another named device's.
   */
  state: 'awaited' | 'showing' | 'ready' | 'giving' | 'done' | 'disagrees';
  /** Changes taken from it so far. */
  gave: number;
  connectedAt: string | null;
  /** The newest event it holds, as it said when it connected. */
  newest: { readonly seq: number; readonly id: string } | null;
  /** How far it has shown digests of its events. */
  shownTo: number;
  /** What it said or sent since it connected did not hold together, or did not follow the server's log. */
  refused: boolean;
  /** The first event that differs, and the device it differs with; null for the server itself. */
  differs: { readonly with: string | null; readonly seq: number } | null;
}

export interface Restore {
  /** When the command was last run. A new run is a new time, which is how a running server notices it. */
  namedAt: string;
  finishedAt: string | null;
  /** The server's newest `seq` when the restore was opened, and when it was finished. */
  readonly fromSeq: number;
  toSeq: number | null;
  devices: RestoreDevice[];
  /** Which records were compared last, so that it is done once for each set. */
  compared: string | null;
  /** Devices that were not named when it finished. See `isLeftOut`. */
  leftOut: string[];
}

export interface ServerGate {
  /** `open`: changes are taken. `behind`: a device holds more, and the command has not been run. `restoring`: it has. */
  readonly phase: 'open' | 'behind' | 'restoring';
  /** Differs whenever the phase or the devices named differ: connections made before are then out of date. */
  readonly key: string;
  /** The restore under way, when `restoring`. */
  readonly restore: Restore | null;
  /**
   * When `behind`: true when the server had already made changes of its own
   * after the backup, which other devices may hold. The device that is ahead
   * cannot give its changes to this database any more, only to the backup.
   */
  readonly grewApart: boolean;
}

function read<T>(db: AtlasDb, key: string): T | null {
  const value = statement(db, `SELECT value FROM sync_state WHERE key = :key`).get({ key })?.['value'];
  return typeof value === 'string' ? (JSON.parse(value) as T) : null;
}

function write(db: AtlasDb, key: string, value: unknown): void {
  statement(db, `INSERT OR REPLACE INTO sync_state (key, value) VALUES (:key, :value)`).run({ key, value: JSON.stringify(value) });
}

function forget(db: AtlasDb, key: string): void {
  statement(db, `DELETE FROM sync_state WHERE key = :key`).run({ key });
}

/** Whether the server takes changes now, and if not, why. */
export function serverGate(db: AtlasDb): ServerGate {
  const restore = read<Restore>(db, RESTORE_OPEN);
  if (restore !== null) {
    return { phase: 'restoring', key: `restoring ${restore.namedAt} ${restore.devices.map((d) => d.id).join(' ')}`, restore, grewApart: false };
  }
  const behind = read<{ grewApart?: boolean }>(db, SERVER_BEHIND);
  if (behind !== null) return { phase: 'behind', key: 'behind', restore: null, grewApart: behind.grewApart === true };
  return { phase: 'open', key: 'open', restore: null, grewApart: false };
}

/** The restore under way, else the one finished last, else null. */
export function restoreStatus(db: AtlasDb): Restore | null {
  return read<Restore>(db, RESTORE_OPEN) ?? read<Restore>(db, RESTORE_LAST);
}

/**
 * A device has shown that it holds events this server does not: no change is
 * taken from now on, by any route, until the owner has said what to do.
 * Otherwise the server's record and the device's would grow apart, and
 * nothing could join them. `common` is the newest event both hold.
 */
export function noticeServerBehind(db: AtlasDb, deviceId: string, at: Date, common: number): { readonly grewApart: boolean } {
  return hostTransaction(db, () => {
    const grewApart = latestEventSeq(db) - looseTail(db).length > common;
    write(db, SERVER_BEHIND, { deviceId, at: at.toISOString(), grewApart });
    return { grewApart };
  });
}

/**
 * Whether the last restore was finished without this device. The owner chose
 * to go on without what only it holds, and the server's record has gone its
 * own way since, so such a device that holds more is told that the two
 * disagree, and does not stop the server again.
 */
export function isLeftOut(db: AtlasDb, deviceId: string): boolean {
  return read<Restore>(db, RESTORE_LAST)?.leftOut.includes(deviceId) === true;
}

/** The device has shown an event the server also holds, as its newest: it is like any other again. */
export function noLongerLeftOut(db: AtlasDb, deviceId: string): void {
  const last = read<Restore>(db, RESTORE_LAST);
  if (last === null || !last.leftOut.includes(deviceId)) return;
  write(db, RESTORE_LAST, { ...last, leftOut: last.leftOut.filter((id) => id !== deviceId) });
}

// ------------------------------------------------------------- the command

function deviceNamed(db: AtlasDb, target: string): { id: string; name: string } {
  const wanted = target.trim();
  const row =
    selectRow(db, `SELECT id, name, revoked_at FROM devices WHERE id = :id`, { id: wanted }) ??
    selectRow(db, `SELECT id, name, revoked_at FROM devices WHERE name = :name ORDER BY revoked_at IS NOT NULL LIMIT 1`, { name: wanted.toLowerCase() });
  if (row === undefined) throw new NotFoundError('device', wanted);
  if (row['revoked_at'] !== null) throw new RuleError('forbidden', `"${String(row['name'])}" is revoked. Nothing is taken from a revoked device.`);
  return { id: String(row['id']), name: String(row['name']) };
}

/**
 * Marks this server as being restored and names the devices it takes its
 * record back from. Run again, it names them anew; what a device named both
 * times has given and shown still counts. Finishes at once when every device
 * named has already nothing more to give.
 *
 * Devices added or revoked on the restored server before this (a new token
 * for a device the backup does not know) wrote events at the end of its log,
 * where the lost ones belong. Those are taken out of the log and kept aside
 * (`recordEvent`); the devices themselves stay as they are. An event that
 * was the backup's own is put back by whichever device holds it, or at the
 * end. One that this server has sent to a device stays where it is: a copy
 * holds it under that number, so moving it would part the two for good. A
 * device ahead of the server then disagrees with it, and is told so.
 */
export function openRestore(db: AtlasDb, names: readonly string[], now: Date = new Date()): Restore {
  if (isDeviceCopy(db)) throw new Error('This database is a device copy, not a server.');
  if (names.length === 0) throw new RuleError('invalid_input', 'Name the devices to take the missing changes from.');
  return hostTransaction(db, () => {
    const devices = new Map(names.map((name) => deviceNamed(db, name)).map((device) => [device.id, device]));
    const before = read<Restore>(db, RESTORE_OPEN);
    if (before === null) {
      setTailAside(db);
      forgetShown(db);
    }
    for (const dropped of before?.devices ?? []) if (!devices.has(dropped.id)) forgetShown(db, dropped.id);
    const fromSeq = before?.fromSeq ?? latestEventSeq(db);
    const restore: Restore = {
      namedAt: now.toISOString(),
      finishedAt: null,
      fromSeq,
      toSeq: null,
      devices: [...devices.values()].map(
        ({ id, name }): RestoreDevice => before?.devices.find((known) => known.id === id) ?? { id, name, state: 'awaited', gave: 0, connectedAt: null, newest: null, shownTo: fromSeq, refused: false, differs: null },
      ),
      compared: null,
      leftOut: [],
    };
    return settle(db, restore, now);
  });
}

/** The devices added or revoked at the very end of the log whose events no copy got from this server. */
function looseTail(db: AtlasDb): Record<string, string | number | null>[] {
  const out = handedOut(db);
  const tail: Record<string, string | number | null>[] = [];
  for (let seq = latestEventSeq(db); seq > out; seq--) {
    const row = selectRow(db, `SELECT * FROM events WHERE seq = :seq`, { seq });
    if (row === undefined || row['entity'] !== 'devices' || !DEVICE_OPS.has(String(row['op']))) break;
    tail.unshift(row);
  }
  return tail;
}

function setTailAside(db: AtlasDb): void {
  const tail = looseTail(db);
  if (tail.length === 0) return;
  withEventsUnlocked(db, () => {
    for (const row of tail) statement(db, `DELETE FROM events WHERE seq = :seq`).run({ seq: Number(row['seq']) });
  });
  // The log has no holes: the next event takes the number after the newest one left.
  statement(db, `UPDATE sqlite_sequence SET seq = :seq WHERE name = 'events'`).run({ seq: latestEventSeq(db) });
  const events = tail.map(({ seq: _seq, ...event }): UnnumberedEvent => event);
  setEventsAside(db, [...events, ...eventsAside(db)]);
}

// -------------------------------------------------------------- the devices

/** Whether a device's own newest event is this log's, for a device that does not stand past it. */
function agrees(db: AtlasDb, newest: { readonly seq: number; readonly id: string } | null): boolean {
  return newest === null || eventIdAt(db, newest.seq) === newest.id;
}

/** Whether the record itself revoked this device (not a revocation made meanwhile, which waits aside). */
function revokedInRecord(db: AtlasDb, deviceId: string): boolean {
  const revoked = selectRow(db, `SELECT 1 AS found FROM devices WHERE id = :id AND revoked_at IS NOT NULL`, { id: deviceId }) !== undefined;
  return revoked && !eventsAside(db).some((event) => event['op'] === 'device.revoke' && event['entity_id'] === deviceId);
}

const SHOWN = 'restore_shown:';

function forgetShown(db: AtlasDb, deviceId = ''): void {
  statement(db, `DELETE FROM sync_state WHERE substr(key, 1, length(:prefix)) = :prefix`).run({ prefix: `${SHOWN}${deviceId}` });
}

/** The digests a device has shown, the first being of the event after the backup's last. */
function shownBy(db: AtlasDb, restore: Restore, device: RestoreDevice): EventDigest[] {
  const all: EventDigest[] = [];
  while (all.length < device.shownTo - restore.fromSeq) {
    const page = read<EventDigest[]>(db, `${SHOWN}${device.id}:${restore.fromSeq + all.length}`);
    if (page === null || page.length === 0) throw new Error('A page of a shown record is missing.');
    all.push(...page);
  }
  return all;
}

/** Whether a device holds events past the backup's last that it has not shown yet. */
function hasToShow(restore: Restore, device: RestoreDevice): boolean {
  return device.newest !== null && device.newest.seq > restore.fromSeq && device.shownTo < device.newest.seq;
}

function firstDifference(a: readonly EventDigest[], b: readonly EventDigest[]): number {
  return a.findIndex((digest, i) => b[i] !== undefined && !sameDigest(digest, b[i]));
}

/**
 * Compares the records shown so far: each with the server's own log past the
 * backup's last event (what it has taken back already), then with each other,
 * over the numbers both hold.
 */
function compare(db: AtlasDb, restore: Restore): void {
  const complete = restore.devices.filter((device) => device.connectedAt !== null && !device.refused && (device.newest?.seq ?? 0) > restore.fromSeq && !hasToShow(restore, device));
  const which = complete.map((device) => `${device.id} ${device.newest?.id ?? ''}`).join(' ');
  if (restore.compared === which) return;
  restore.compared = which;
  for (const device of restore.devices) if (!device.refused) device.differs = null;
  if (complete.length === 0) return;
  const own = digestsAfter(db, restore.fromSeq, latestEventSeq(db) - restore.fromSeq);
  const records: { device: RestoreDevice; shown: EventDigest[] }[] = [];
  for (const device of complete) {
    const shown = shownBy(db, restore, device);
    const at = firstDifference(shown, own);
    if (at >= 0) device.differs = { with: null, seq: restore.fromSeq + 1 + at };
    else records.push({ device, shown });
  }
  records.forEach((one, i) => {
    for (const other of records.slice(i + 1)) {
      const at = firstDifference(one.shown, other.shown);
      if (at < 0) continue;
      const seq = restore.fromSeq + 1 + at;
      one.device.differs ??= { with: other.device.id, seq };
      other.device.differs ??= { with: one.device.id, seq };
    }
  });
}

function stateOf(db: AtlasDb, restore: Restore, device: RestoreDevice, seq: number): RestoreDevice['state'] {
  if (device.connectedAt === null) return 'awaited';
  if (!device.refused && device.newest !== null && device.newest.seq <= seq && !agrees(db, device.newest)) device.differs = { with: null, seq: device.newest.seq };
  if (device.refused || device.differs !== null) return 'disagrees';
  if (hasToShow(restore, device)) return 'showing';
  return device.newest === null || device.newest.seq <= seq ? 'done' : 'ready';
}

/**
 * Works out what each device's standing means now that the log is as long as
 * it is, stores it, and finishes the restore when no named device has
 * anything more. Until every one of them has connected, shown its record, and
 * been found to agree, none is `giving`, so nothing is written. A device that
 * the record revokes holds nothing past its revocation, since the server sent
 * it nothing after that, and it cannot connect again: it is not waited for.
 */
function settle(db: AtlasDb, restore: Restore, now: Date): Restore {
  const seq = latestEventSeq(db);
  compare(db, restore);
  for (const device of restore.devices) device.state = revokedInRecord(db, device.id) ? 'done' : stateOf(db, restore, device, seq);
  if (!restore.devices.every((device) => device.state === 'done')) {
    if (restore.devices.every((device) => device.state === 'done' || device.state === 'ready')) {
      // The longest record holds all the others, and what was erased by any of them.
      const ready = restore.devices.filter((device) => device.state === 'ready');
      const longest = Math.max(...ready.map((device) => device.newest?.seq ?? 0));
      for (const device of ready) if (device.newest?.seq === longest) device.state = 'giving';
    }
    write(db, RESTORE_OPEN, restore);
    return restore;
  }
  // What was done to devices meanwhile follows the record it had to wait for.
  for (const event of eventsAside(db)) {
    const columns = Object.keys(event);
    statement(db, `INSERT INTO events (${columns.join(', ')}) VALUES (${columns.map((c) => `:${c}`).join(', ')})`).run(event);
  }
  setEventsAside(db, []);
  forgetShown(db);
  const named = new Set(restore.devices.map((device) => device.id));
  restore.finishedAt = now.toISOString();
  restore.toSeq = seq;
  restore.leftOut = statement(db, `SELECT id FROM devices WHERE revoked_at IS NULL`)
    .all()
    .map((row) => String(row['id']))
    .filter((id) => !named.has(id));
  write(db, RESTORE_LAST, restore);
  forget(db, RESTORE_OPEN);
  forget(db, SERVER_BEHIND);
  return restore;
}

/**
 * A device has connected while the server is being restored. Notes where it
 * stands, and returns what it is to do: `unnamed` (wait), `disagrees`
 * (stop), or anything else (stay connected, and answer what is asked). The
 * restore may be finished by it; ask `serverGate` again.
 */
export function meetDevice(db: AtlasDb, deviceId: string, standing: DeviceStanding, now: Date): 'unnamed' | RestoreDevice['state'] {
  const met = hostTransaction(db, () => {
    const restore = read<Restore>(db, RESTORE_OPEN);
    const device = restore?.devices.find((known) => known.id === deviceId);
    if (restore === null || device === undefined) return 'unnamed';
    // What it showed before still counts, unless its record is another one now.
    if (device.newest?.id !== standing.last?.id || device.newest?.seq !== standing.last?.seq) {
      forgetShown(db, deviceId);
      device.shownTo = restore.fromSeq;
    }
    device.connectedAt = now.toISOString();
    device.newest = standing.last ?? null;
    // A copy whose number says more than its events can show has nothing the server could check.
    device.refused = (standing.last?.seq ?? 0) < standing.lastSeq && standing.lastSeq > latestEventSeq(db);
    device.differs = null;
    restore.compared = null;
    return settle(db, restore, now).devices.find((known) => known.id === deviceId)?.state ?? 'unnamed';
  });
  if (met === 'done') purgeFreedText(db);
  return met;
}

const INSERT_ANSWERED = `INSERT OR IGNORE INTO sync_ops (op_id, device_id, actor, outcome, code, at)
  VALUES (:op_id, :device_id, :actor, 'applied', NULL, :at)`;

interface RecordBatch {
  readonly after: number;
  readonly afterId: string | null;
  readonly events: readonly WireEvent[];
}
interface DigestBatch {
  readonly after: number;
  readonly afterId: string | null;
  readonly digests: readonly EventDigest[];
}

/**
 * Takes one batch from a named device: digests of its events, while the
 * records are being compared, or the events themselves, once they agree.
 * Either goes on from `after`, whose id the device gives as its own event of
 * that number (`afterId`). All of the batch is written, or none.
 *
 * Returns `stale` when another device has given these numbers meanwhile, so
 * the next batch is to be asked for from where things stand now.
 * Throws `RecordRefusedError` for anything else it will not take; after a
 * `mismatch` the device is noted as disagreeing.
 */
export function takeRecord(db: AtlasDb, deviceId: string, batch: RecordBatch | DigestBatch, now: Date): 'taken' | 'stale' {
  let erased = false;
  try {
    const outcome = hostTransaction(db, () => {
      const restore = read<Restore>(db, RESTORE_OPEN);
      if (restore === null) throw new RecordRefusedError('not_restoring', 'This server is not being restored.');
      const device = restore.devices.find((known) => known.id === deviceId);
      if (device === undefined) throw new RecordRefusedError('not_named', 'This device was not named for the restore.');
      if (selectRow(db, `SELECT 1 AS found FROM devices WHERE id = :id AND revoked_at IS NULL`, { id: deviceId }) === undefined) {
        throw new RecordRefusedError('revoked', 'This device has been revoked.');
      }
      if ('digests' in batch) return takeDigests(db, restore, device, batch, now);
      const seq = latestEventSeq(db);
      if (batch.after < seq) return 'stale';
      if (device.state !== 'giving') throw new RecordRefusedError('not_compared', 'The records have not been found to agree yet.');
      if (batch.after !== seq || batch.afterId !== eventIdAt(db, seq)) {
        throw new RecordRefusedError('mismatch', `The device's event ${batch.after} is not the server's newest.`);
      }
      if (batch.events.length === 0) throw new RecordRefusedError('mismatch', `The device said it holds events after ${seq} and has none.`);
      const unread = checkEvents(db, restore, device, batch.events);
      const ownDevices = makeWayForDevices(db, batch.events);
      erased = applyOwnRecord(db, seq, batch.events, ownDevices).erased;
      adoptDeviceEvents(db, batch.events);
      noteUnread(db, unread);
      // A device whose operation is in the record may send it again: it is answered as done.
      for (const event of batch.events) {
        if (event.deviceId !== null) statement(db, INSERT_ANSWERED).run({ op_id: event.opId, device_id: event.deviceId, actor: event.actor, at: event.at });
      }
      for (const known of restore.devices) known.name = String(selectRow(db, `SELECT name FROM devices WHERE id = :id`, { id: known.id })?.['name'] ?? known.name);
      device.gave += batch.events.length;
      if (settle(db, restore, now).finishedAt !== null) erased = true;
      return 'taken';
    });
    if (erased) purgeFreedText(db);
    return outcome;
  } catch (error) {
    const refused = isReplicaDivergedError(error) ? new RecordRefusedError('mismatch', error.message) : error;
    if (refused instanceof RecordRefusedError && refused.reason === 'mismatch') noteDisagreement(db, deviceId, batch.after + 1);
    throw refused;
  }
}

function takeDigests(db: AtlasDb, restore: Restore, device: RestoreDevice, batch: DigestBatch, now: Date): 'taken' | 'stale' {
  if (device.state !== 'showing' || device.newest === null || batch.after !== device.shownTo) return 'stale';
  if (batch.after === restore.fromSeq && batch.afterId !== eventIdAt(db, restore.fromSeq)) {
    throw new RecordRefusedError('mismatch', `The device's event ${batch.after} is not the server's.`);
  }
  const reaches = batch.after + batch.digests.length;
  if (batch.digests.length === 0 || reaches > device.newest.seq || (reaches === device.newest.seq && batch.digests.at(-1)?.id !== device.newest.id)) {
    throw new RecordRefusedError('mismatch', `The device said its newest event is ${device.newest.seq} and showed another record.`);
  }
  write(db, `${SHOWN}${device.id}:${batch.after}`, batch.digests);
  device.shownTo = reaches;
  settle(db, restore, now);
  return 'taken';
}

/**
 * The events are the ones the device showed, none is past the newest it
 * said it holds, and none does to a device what the server itself never
 * records. Returns the thoughts whose text came back already erased.
 */
function checkEvents(db: AtlasDb, restore: Restore, device: RestoreDevice, events: readonly WireEvent[]): string[] {
  const shown = shownBy(db, restore, device);
  const unread: string[] = [];
  for (const event of events) {
    const digest = shown[event.seq - restore.fromSeq - 1];
    if (digest === undefined || !sameDigest(digest, digestWireEvent(event))) {
      throw new RecordRefusedError('mismatch', `Event ${event.seq} is not the one the device showed.`);
    }
    if (event.entity === 'devices' && !isDeviceEvent(db, event)) throw new RecordRefusedError('mismatch', `Event ${event.seq} is not a device added or revoked.`);
    if (event.entity === 'thoughts' && erasedInDigest(digest, 'text')) unread.push(event.entityId);
  }
  return unread;
}

/** The only two things that happen to a device: it is added, not revoked; or it is revoked, and nothing else about it changes. */
function isDeviceEvent(db: AtlasDb, event: WireEvent): boolean {
  const after = event.after ?? null;
  if (after === null || after['id'] !== event.entityId) return false;
  if (event.kind === 'insert') {
    return event.op === 'device.add' && event.row['id'] === event.entityId && (event.row['revoked_at'] ?? null) === null && (after['revoked_at'] ?? null) === null;
  }
  if (event.kind !== 'update' || event.op !== 'device.revoke' || event.key['id'] !== event.entityId) return false;
  if (typeof after['revoked_at'] !== 'string' || after['revoked_at'] === '') return false;
  const before: WireRow = event.before ?? {};
  const same = (column: string): boolean => (before[column] ?? null) === (after[column] ?? null);
  // The rest of the row is the event's own `before`, and the name, kind, and date are the ones the server knows,
  // where it knows the device. One added in this same batch is not here yet; its own event is checked above.
  if (!Object.keys(after).every((column) => column === 'revoked_at' || column === 'token_hash' || same(column))) return false;
  const row = selectRow(db, `SELECT name, kind, created_at FROM devices WHERE id = :id`, { id: event.entityId });
  return row === undefined || ['name', 'kind', 'created_at'].every((column) => row[column] === after[column]);
}

function noteDisagreement(db: AtlasDb, deviceId: string, seq: number): void {
  hostTransaction(db, () => {
    const restore = read<Restore>(db, RESTORE_OPEN);
    const device = restore?.devices.find((known) => known.id === deviceId);
    if (restore === null || device === undefined) return;
    // It shows its record anew when it next connects.
    forgetShown(db, deviceId);
    device.shownTo = restore.fromSeq;
    device.refused = true;
    device.differs = { with: null, seq };
    restore.compared = null;
    settle(db, restore, new Date(restore.namedAt));
  });
}

/**
 * Before a batch that adds devices is applied. Returns the devices whose rows
 * are here already, their events being aside: their rows stay, with their
 * tokens. A device added here meanwhile under a name the record gives to
 * another device takes a longer name, since a name is one device's.
 */
function makeWayForDevices(db: AtlasDb, events: readonly WireEvent[]): Set<string> {
  const added = new Set(eventsAside(db).filter((event) => event['op'] === 'device.add').map((event) => String(event['entity_id'])));
  for (const event of events) {
    if (event.entity !== 'devices' || event.kind !== 'insert') continue;
    const name = event.row['name'] ?? null;
    const holder = selectRow(db, `SELECT id FROM devices WHERE name = :name AND revoked_at IS NULL AND id <> :id`, { name, id: event.entityId })?.['id'];
    if (typeof holder !== 'string' || !added.has(holder)) continue;
    let free = '';
    for (let n = 2; free === ''; n++) {
      const longer = `${String(name)}-${n}`;
      if (!selectRow(db, `SELECT 1 AS found FROM devices WHERE name = :name`, { name: longer })) free = longer;
    }
    statement(db, `UPDATE devices SET name = :name WHERE id = :id`).run({ name: free, id: holder });
    const renamed = (row: string | number | null | undefined): string | null => (typeof row === 'string' ? JSON.stringify({ ...(JSON.parse(row) as Row), name: free }) : null);
    setEventsAside(
      db,
      eventsAside(db).map((aside) => (aside['entity_id'] === holder ? { ...aside, before: renamed(aside['before']), after: renamed(aside['after']) } : aside)),
    );
  }
  return added;
}

/** An event the record brought is not written a second time from aside. */
function adoptDeviceEvents(db: AtlasDb, events: readonly WireEvent[]): void {
  const brought = new Set(events.filter((event) => event.entity === 'devices').map((event) => `${event.op} ${event.entityId}`));
  if (brought.size === 0) return;
  setEventsAside(db, eventsAside(db).filter((event) => !brought.has(`${String(event['op'])} ${String(event['entity_id'])}`)));
}

// ------------------------------------------------------- the device's side

/** The digests of the confirmed events after `after`, at most `limit`. */
function digestsAfter(db: AtlasDb, after: number, limit: number): EventDigest[] {
  return selectRows(db, `SELECT ${EVENT_COLUMNS} FROM events e WHERE e.seq > :after AND e.seq < :base ORDER BY e.seq LIMIT :limit`, {
    after,
    base: PENDING_SEQ_BASE,
    limit: Math.max(0, limit),
  }).map((row) => digestEvent(toEvent(row)));
}

/**
 * The next batch of a copy's confirmed events after `after`, with the id of
 * the copy's own event of that number, bounded like a `commit`. Empty when
 * the copy holds nothing after it, or does not hold that event itself. The
 * copy's own unanswered changes are never in it. With `digests`, the digests
 * of at most that many of those events in place of the events.
 */
export function recordAfter(db: AtlasDb, after: number): { after: number; afterId: string | null; events: WireEvent[] };
export function recordAfter(db: AtlasDb, after: number, options: { readonly digests: number }): { after: number; afterId: string | null; digests: EventDigest[] };
export function recordAfter(db: AtlasDb, after: number, options?: { readonly digests: number }): { after: number; afterId: string | null } & ({ events: WireEvent[] } | { digests: EventDigest[] }) {
  const afterId = after < PENDING_SEQ_BASE ? eventIdAt(db, after) : null;
  if (options !== undefined) return { after, afterId, digests: afterId === null ? [] : digestsAfter(db, after, Math.min(options.digests, WIRE_LIMITS.digests)) };
  const events = afterId === null ? [] : wireEventsAfter(db, after, 500);
  // A hole in the copy's record ends the batch before it: the server takes no record that skips a number.
  const whole = events.filter((event, i) => event.seq === after + 1 + i);
  return { after, afterId, events: toCommitMessages(whole, { after })[0]?.events ?? [] };
}

import { isServerClosed, selectRow, type AtlasDb } from '../events.js';
import { statement } from '../statements.js';

const HANDED_OUT = 'device_events_out';

/** The newest event of a device added or revoked that this server has sent to any device's copy, or 0 when it has noted none. */
export function handedOut(db: AtlasDb): number {
  return Number(selectRow(db, `SELECT value FROM sync_state WHERE key = :key`, { key: HANDED_OUT })?.['value'] ?? 0);
}

/**
 * Called by the server just before it sends its log up to `through` to a
 * device, as a commit or in a snapshot. Notes how far the events of devices
 * added or revoked have gone out. `atlas restored` takes such an event off
 * the end of the log only when no copy can hold it (`openRestore`); one that
 * a copy holds has its number for good. Writes only when there is something
 * new to note, which is seldom.
 */
export function noteHandedOut(db: AtlasDb, through: number): void {
  if (isServerClosed(db)) return;
  const newest = Number(selectRow(db, `SELECT COALESCE(max(seq), 0) AS seq FROM events WHERE entity = 'devices' AND seq <= :through`, { through })?.['seq'] ?? 0);
  if (newest <= handedOut(db)) return;
  statement(db, `INSERT OR REPLACE INTO sync_state (key, value) VALUES (:key, :value)`).run({ key: HANDED_OUT, value: String(newest) });
}

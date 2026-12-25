import { PENDING_SEQ_BASE, isDeviceCopy, type AtlasDb } from './events.js';

/**
 * What a device had seen when it made an operation.
 *
 * A device sends, with each operation, the last server `seq` it had applied
 * when the operation was made (its base). Everything in the log up to that
 * number it had seen. It had also seen its own earlier operations, whatever
 * numbers the server gave them, because its queue goes out in the order it
 * was made. Everything else it had not seen: changes other devices made
 * after its base.
 *
 * Four rules read this (docs/sync-operations.md, "Rules that use the
 * device's base"): text aimed at a place a scrub erased is stale when the
 * device had not seen the scrub; emptying the trash does not delete unseen
 * what was added under it; a new order is dropped when the device had not
 * seen the node change level; a list is not made global by a device that
 * had not seen it put away, hidden from agents.
 *
 * The base is the device's own word. A wrong one makes the server more or
 * less cautious about that device's own operations and nothing else: no
 * check of what an actor may read looks at it.
 */
export interface Seen {
  /** The last server `seq` the device had applied when it made the operation. */
  readonly base: number;
  /** The device that sent it, or null when none is known. */
  readonly deviceId: string | null;
}

/**
 * A condition over `events e` that holds for the events the device had not
 * seen, with its parameters.
 *
 * On the server, a device's own operations are the ones recorded for it in
 * `sync_ops`. An event with the same device id written another way (an HTTP
 * request with that device's token) is not one the device's copy had seen.
 * On a device's copy, which reads this when it reruns its queue, the events
 * of its queue are numbered as unconfirmed and are its own, and so is every
 * confirmed event that names it.
 */
export function unseenEvents(db: AtlasDb, seen: Seen): { readonly sql: string; readonly params: Record<string, string | number> } {
  const params = { seen_base: seen.base, seen_device: seen.deviceId ?? '' };
  if (isDeviceCopy(db)) {
    return {
      sql: `(e.seq > :seen_base AND e.seq < ${PENDING_SEQ_BASE} AND (e.device_id IS NULL OR e.device_id <> :seen_device))`,
      params,
    };
  }
  return {
    sql: `(e.seq > :seen_base AND NOT EXISTS (SELECT 1 FROM sync_ops so WHERE so.op_id = e.op_id AND so.device_id = :seen_device))`,
    params,
  };
}

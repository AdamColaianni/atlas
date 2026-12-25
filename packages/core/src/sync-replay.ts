/**
 * What an operation accepts when the server replays it from a device, and
 * refuses when it is called directly.
 *
 * A device applies an operation to its own copy first, so by the time the
 * server runs it, the user has already seen it made. A few refusals that keep a
 * direct call honest would, on the server, only throw that change away: an
 * edit to something the other device put in the trash, an addition to a Do
 * next list the other device filled, a neighbor to place next to that the
 * other device moved. docs/sync-operations.md has the rule for each of these, and the
 * operations consult `replayAllows` at exactly those points.
 *
 * Only the conflict policy (`sync-policy.ts`) turns this on, around one call,
 * and it is not exported from the package, so the HTTP API, the agent tools,
 * and a device's own direct calls can never set it. Core runs synchronously,
 * so the setting is in force for exactly the call inside `asReplay` and is
 * cleared when it returns or throws.
 */

export interface ReplayAllowances {
  /**
   * U1: edits of a trashed node's own row, additions to it (links, list
   * entries other than Do next, files, the routine log), moving, reordering,
   * and archiving it apply, and it stays trashed. The same for a removed step
   * and for the steps of a trashed item.
   */
  readonly trashedEdits: boolean;
  /** R7, U11: an addition to Do next is kept over the limit. */
  readonly overLimit: boolean;
  /** U8: a `place` naming a sibling no longer among the siblings falls back to the end. */
  readonly missingPlace: boolean;
  /** U2: creating a node under an archived topic or area is refused, so the policy can send it to the Inbox. */
  readonly refuseArchivedParent: boolean;
  /** `carryPeriod` with `nodeIds` carries the ones still there. */
  readonly partialCarry: boolean;
  /** U12: `createList` creates the list with what is left of its pin and starting nodes. */
  readonly partialList: boolean;
}

/** Everything the sync path allows. */
export const SYNC_REPLAY: ReplayAllowances = Object.freeze({
  trashedEdits: true,
  overLimit: true,
  missingPlace: true,
  refuseArchivedParent: true,
  partialCarry: true,
  partialList: true,
});

let current: ReplayAllowances | null = null;

/** Runs `fn` as a replay from a device, with these allowances. */
export function asReplay<T>(allowances: ReplayAllowances, fn: () => T): T {
  const previous = current;
  current = allowances;
  try {
    return fn();
  } finally {
    current = previous;
  }
}

/** Whether the call running now is a replay that allows this. Always false for a direct call. */
export function replayAllows(key: keyof ReplayAllowances): boolean {
  return current !== null && current[key];
}

/**
 * What an edit of a node's own row, or an addition to it, asks of the node,
 * for `requireNode`: replayed from a device, a node the other device put in
 * the trash still takes the edit and stays in the trash (R2, U1).
 */
export function editable(): { allowTrashed: boolean } {
  return { allowTrashed: replayAllows('trashedEdits') };
}

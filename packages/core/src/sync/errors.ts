/**
 * Thrown when a device's copy cannot take the server's events exactly as
 * they are: a row an update or delete names is missing, a row an insert
 * makes is already there, a changed column already holds its new value, or
 * the numbering does not follow on. The copy has diverged from the server;
 * the client takes a new snapshot (`importSnapshot`), which keeps its queue.
 * Nothing the failed call did is kept.
 */
export class ReplicaDivergedError extends Error {
  readonly code = 'replica_diverged';
  readonly details: Readonly<Record<string, unknown>>;

  constructor(message: string, details: Record<string, unknown> = {}) {
    super(`This copy has diverged from the server; take a new snapshot. ${message}`);
    this.name = 'ReplicaDivergedError';
    this.details = details;
  }
}

export function isReplicaDivergedError(error: unknown): error is ReplicaDivergedError {
  return error instanceof ReplicaDivergedError;
}

/**
 * Thrown when a server will not take a batch of the record a device gives
 * back during a restore (sync/restore.ts). Nothing of the batch is kept.
 * `mismatch` is the one that says something about the record: it is not a
 * continuation of the server's, or not what the device showed of it before.
 * The others say the door is shut (`not_compared`: not yet open).
 */
export class RecordRefusedError extends Error {
  readonly code = 'record_refused';
  readonly reason: 'not_restoring' | 'not_named' | 'revoked' | 'not_compared' | 'mismatch';

  constructor(reason: RecordRefusedError['reason'], message: string) {
    super(message);
    this.name = 'RecordRefusedError';
    this.reason = reason;
  }
}

/**
 * Thrown by `importSnapshot` when the snapshot does not hold what this copy
 * already took from the server's log: it was taken at an earlier point than
 * the copy stands at, or its event of a number the copy holds is another
 * event, or it shares none of the copy's newest events. Importing it would
 * remove changes the server no longer has, so nothing is imported and the
 * copy is left exactly as it was. The engine stops with `ahead_of_server`.
 */
export class SnapshotBehindError extends Error {
  readonly code = 'ahead_of_server';

  constructor(message: string) {
    super(`The server's snapshot does not hold what this copy took from it. ${message} Nothing was replaced.`);
    this.name = 'SnapshotBehindError';
  }
}

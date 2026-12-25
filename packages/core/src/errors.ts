/**
 * Typed errors thrown by core operations. The API and the agent tools turn
 * the `code` into a message for the person or agent that made the call.
 */

export type RuleErrorCode =
  | 'invalid_input'
  | 'not_found'
  | 'bad_parent'
  | 'wrong_kind'
  | 'wrong_type'
  | 'not_doable'
  | 'already_done'
  | 'not_done'
  | 'use_routine_log'
  | 'not_slipped'
  | 'not_simple'
  | 'cannot_promote'
  | 'cannot_demote'
  | 'cannot_merge'
  | 'is_trashed'
  | 'is_archived'
  | 'not_archived'
  | 'thought_resolved'
  | 'do_next_full'
  | 'already_listed'
  | 'not_listed'
  | 'computed_list'
  | 'system_list'
  | 'duplicate'
  | 'batch_closed'
  | 'already_undone'
  | 'undo_conflict'
  /** An operation id that already has events in the log: the operation was applied once. */
  | 'duplicate_operation'
  | 'private'
  /** The actor may not do this at all, whatever it can see: a privacy edit by an agent, emptying the trash. */
  | 'forbidden'
  | 'constraint';

export class RuleError extends Error {
  readonly code: RuleErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: RuleErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'RuleError';
    this.code = code;
    this.details = details;
  }
}

export class NotFoundError extends RuleError {
  constructor(what: string, id: string) {
    super('not_found', `No ${what} with id ${id}.`, { what, id });
    this.name = 'NotFoundError';
  }
}

/**
 * The server takes no change now: it is being restored from a backup, or a
 * device has shown that it holds more than the server (docs/restore.md).
 * Not a `RuleError` on purpose. A rule's refusal settles an operation, and a
 * device lets go of one that is settled; this one says only "not now", so
 * the conflict policy must not turn it into an answer.
 */
export class ServerClosedError extends Error {
  readonly code = 'restoring';

  constructor(message = 'The server is being restored from a backup and takes no changes until that is done.') {
    super(message);
    this.name = 'ServerClosedError';
  }
}

export function isRuleError(error: unknown): error is RuleError {
  return error instanceof RuleError;
}

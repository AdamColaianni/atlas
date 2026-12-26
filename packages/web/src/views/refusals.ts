import type { RuleErrorCode } from '@atlas/core/browser';
import type { BatchOutcome, RunOutcome } from '../data/runtime.js';
import { facadeError, type ChannelCode, type FacadeError } from '../facade/client.js';

/**
 * What a refusal says on screen: the one table from a code to a plain
 * sentence. Core's own messages are written for whoever made the call, name
 * rows by their id, and pass on the validator's words, so a screen shows one
 * only for a code that is not here, and never one with an id in it.
 */

type KnownCode = RuleErrorCode | ChannelCode | 'internal' | 'invalid_request' | 'not_synced';

const REFUSALS: Readonly<Record<KnownCode, string>> = {
  invalid_input: 'Atlas can’t save that. Check what you entered.',
  not_found: 'It isn’t here any more. It may have been deleted.',
  bad_parent: 'It can’t go there. Choose another place.',
  wrong_kind: 'That can’t be done with this kind of thing.',
  wrong_type: 'That can’t be done with this type of item.',
  not_doable: 'This is something kept, not something to do.',
  already_done: 'This is already done.',
  not_done: 'This isn’t done yet.',
  use_routine_log: 'This is a routine. Log it instead; it stays open.',
  not_slipped: 'This has no slipped window any more.',
  not_simple: 'What it holds would lose something at that level. Move or simplify its contents first.',
  cannot_promote: 'This can’t go up a level.',
  cannot_demote: 'This can’t go down a level there. Choose another place.',
  cannot_merge: 'These two can’t be merged.',
  is_trashed: 'This is in the trash. Restore it first.',
  is_archived: 'This is archived. Restore it first.',
  not_archived: 'This isn’t in the archive or the trash.',
  thought_resolved: 'This thought already has a place.',
  do_next_full: 'Do next is full. Finish or remove one first.',
  already_listed: 'This is already on the list.',
  not_listed: 'This isn’t on the list any more.',
  computed_list: 'This list fills itself, so its entries can’t be changed by hand.',
  system_list: 'Do next can’t be renamed or archived.',
  duplicate: 'This is already there.',
  batch_closed: 'These changes were already undone.',
  already_undone: 'This was already undone.',
  undo_conflict: 'Can’t undo this. Something in it changed again.',
  duplicate_operation: 'This change was already made.',
  private: 'This change reaches something private and can’t be made from here.',
  forbidden: 'This change can’t be made from here.',
  constraint: 'This doesn’t fit with something already in Atlas.',
  closed: 'Atlas stopped before it could answer.',
  refused: 'The local copy didn’t accept this page.',
  unreachable: 'The local copy can’t be reached. Nothing was changed.',
  timeout: 'No answer came in time.',
  connection_lost: 'The connection was lost before an answer came.',
  internal: 'Something went wrong in the local copy.',
  invalid_request: 'The local copy didn’t understand the request.',
  not_synced: 'This device isn’t set up yet.',
};

/** Where an action can say more than its code alone. */
const BY_ACTION = {
  undoBatch: {
    undo_conflict: 'Can’t undo this batch. One of its items changed again.',
    already_undone: 'This batch was already undone.',
  },
  schedule: { invalid_input: 'That date has already passed. Choose a later one.' },
  scheduleBefore: { invalid_input: 'That date can’t be counted back from any more. Choose another item.' },
  logRoutine: { invalid_input: 'That day hasn’t come yet. Choose today or an earlier one.' },
  doNextLimit: { invalid_input: 'Choose a whole number from 1 to 50.' },
} as const satisfies Readonly<Record<string, Partial<Record<KnownCode, string>>>>;
export type ExplainedAction = keyof typeof BY_ACTION;

/** Marks an error whose message was written here for the screen, so it is shown as it stands. */
const PLAIN = 'plain';
export function plainError(code: string, message: string, details: Readonly<Record<string, unknown>> = {}): FacadeError {
  return facadeError(code, message, { ...details, [PLAIN]: true });
}

/** The error with the sentence this action has for it, or as it was. */
export function explainedError(error: FacadeError, action: ExplainedAction): FacadeError {
  const sentence = (BY_ACTION[action] as Partial<Record<string, string>>)[error.code];
  return sentence === undefined ? error : plainError(error.code, sentence, error.details);
}

/** An outcome whose refusals carry this action's sentences. */
export function explained<O extends RunOutcome | BatchOutcome>(outcome: O, action: ExplainedAction): O {
  if ('outcomes' in outcome) return { ...outcome, outcomes: outcome.outcomes.map((one) => explained(one, action)) };
  return outcome.ok ? outcome : { ...outcome, error: explainedError(outcome.error, action) };
}

/** What is said of the rest after a refusal in the middle of several changes. The Android app says the same (`Outcome.Failed.worded`). */
export function othersChanged(count: number): string {
  if (count === 0) return '';
  return count === 1 ? ' The other 1 was changed.' : ` The other ${count} were changed.`;
}

/** A ULID, as core writes its ids. */
const AN_ID = /\b[0-9A-HJKMNP-TV-Z]{26}\b/i;

/** What to show for a failure. */
export function refusalText(error: Pick<FacadeError, 'code' | 'message' | 'details'>): string {
  if (error.details[PLAIN] === true) return error.message;
  if (error.details['loggedSince'] === true) return 'This routine was logged again after that. Undo the later one first.';
  // Core names the thing whose window would lose its date, and no id.
  if (error.details['countsBack'] === true) return error.message;
  const known = (REFUSALS as Partial<Record<string, string>>)[error.code];
  if (known !== undefined) return known;
  return AN_ID.test(error.message) ? 'That couldn’t be done.' : error.message;
}

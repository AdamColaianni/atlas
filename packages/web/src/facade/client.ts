import type { RuleErrorCode } from '@atlas/core/browser';
import { FacadeClient, FacadeError, type FacadeChannel } from '@atlas/sync/client';
import { parseChangeNotice, parseFacadeState, READ_EVERYTHING } from './validate.js';

/**
 * The screens' side of the facade is sync's own `FacadeClient`, from
 * `@atlas/sync/client`, which imports nothing from Node. This module adds
 * what the screens need around it: the checks of the copy's events, the
 * codes a refusal can carry, and one shape for anything thrown.
 */
export { FacadeClient, FacadeError };

/** The client's public surface, so a test can stand in for it. */
export type Facade = Pick<FacadeClient, 'run' | 'runByName' | 'read' | 'readByName' | 'state' | 'retryHeld' | 'host' | 'onState' | 'onChange' | 'close'>;

/**
 * Codes the screens' own side makes, beside a rule's. Each says how much is
 * known about a request that got no answer from the copy.
 */
export type ChannelCode =
  /** The channel to the copy was closed for good. */
  | 'closed'
  /** The copy refused this page's secret. A run already sent may or may not have been applied. */
  | 'refused'
  /** The copy could not be reached, and the request was never sent: nothing was applied. */
  | 'unreachable'
  /** The request was sent and no answer came in time. A run may or may not have been applied. */
  | 'timeout'
  /** The socket dropped after a `run` without an operation id was sent. It may or may not have been applied. */
  | 'connection_lost';

/** Codes a refusal can carry: a rule's, or one of the facade's and the engine's own. */
export type RefusalCode =
  | RuleErrorCode
  | ChannelCode
  /** The copy failed for a reason that is not a rule. */
  | 'internal'
  | 'invalid_request'
  /** The copy has no device id yet: it was neither prepared nor ever synced. */
  | 'not_synced'
  /** The copy's host holds no connection settings (a host call it does not answer). */
  | 'unsupported'
  /** The host's refusals of a new server address or device token. */
  | 'invalid_server_url'
  | 'invalid_token'
  /** A token was sent while no server address is set: a token is kept for the server it was entered for. */
  | 'server_needed'
  /** The person was asked, outside the page, whether to sync with another server, and did not say yes. Nothing changed. */
  | 'not_confirmed'
  /** That question is already open; a second one is not asked behind it. */
  | 'confirmation_open'
  // Anything a later version of the copy may send.
  | (string & {});

/** After these, a run may have been applied although no answer said so. */
export const UNCERTAIN_CODES: ReadonlySet<string> = new Set<ChannelCode | 'internal'>(['refused', 'timeout', 'connection_lost', 'closed', 'internal']);

/** A failure that may pass by itself: the request is worth sending again. */
export const PASSING_CODES: ReadonlySet<string> = new Set<ChannelCode | 'internal'>(['unreachable', 'timeout', 'connection_lost', 'internal']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Makes the client the screens use from a channel to the copy. The copy's
 * state and change events are checked on the way in: a state that is not one
 * is dropped, and a change notice that cannot be read becomes "read
 * everything again". A reply that lost its empty result on the way (JSON has
 * no `undefined`) gets it back, so an operation that returns nothing ends.
 */
export function createFacadeClient(channel: FacadeChannel): FacadeClient {
  const checked: FacadeChannel = {
    post: (request) => channel.post(request),
    onMessage: (listener) =>
      channel.onMessage((message) => {
        if (isRecord(message) && message['kind'] === 'state') {
          const state = parseFacadeState(message['state']);
          if (state !== null) listener({ kind: 'state', state });
          return;
        }
        if (isRecord(message) && message['kind'] === 'change') {
          if (!isRecord(message['notice'])) return;
          listener({ kind: 'change', notice: parseChangeNotice(message['notice']) ?? READ_EVERYTHING });
          return;
        }
        // An operation with no result answers `value: undefined`, and JSON drops the key on the way.
        // The client under this ignores a reply with no `value`, so the request would never end.
        if (isRecord(message) && message['kind'] === 'reply' && message['ok'] === true && !('value' in message)) {
          listener({ ...message, value: undefined });
          return;
        }
        listener(message);
      }),
  };
  return new FacadeClient(checked);
}

/** Any thrown value as a `FacadeError`, so callers handle one shape. */
export function toFacadeError(error: unknown): FacadeError {
  if (error instanceof FacadeError) return error;
  if (isRecord(error) && typeof error['code'] === 'string' && typeof error['message'] === 'string') {
    const details = error['details'];
    return new FacadeError({ code: error['code'], message: error['message'], ...(isRecord(details) ? { details: details as Record<string, unknown> } : {}) });
  }
  return new FacadeError({ code: 'internal', message: error instanceof Error ? error.message : String(error) });
}

export function facadeError(code: RefusalCode, message: string, details?: Readonly<Record<string, unknown>>): FacadeError {
  return new FacadeError({ code, message, ...(details !== undefined ? { details } : {}) });
}

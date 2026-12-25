import type { FacadeChannel } from '@atlas/sync/client';

/**
 * A channel to the copy as the app uses it: the facade's `{ post, onMessage }`,
 * plus two things a real transport has and a `postMessage` port may not.
 */
export interface AppChannel extends FacadeChannel {
  /**
   * Hears whether the copy can be reached at all: false when a socket to it
   * fails or drops (the first failure included), true once it is ready. This
   * is not the sync state (whether the copy reaches the server); a channel
   * that cannot drop leaves it out.
   */
  onLink?(listener: (up: boolean) => void): () => void;
  /** Closes the transport for good. */
  close?(): void;
}

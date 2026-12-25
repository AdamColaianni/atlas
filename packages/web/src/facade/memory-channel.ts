import type { FacadeRequest } from '@atlas/sync/client';
import type { AppChannel } from './channel.js';

/**
 * A channel inside one JavaScript realm, for tests and for a copy that runs
 * in the page. It behaves as `postMessage` does between a page and a Worker:
 * every message is copied (as JSON) and arrives later, never during the call
 * that sent it.
 */
export interface MemoryChannel extends AppChannel {
  /** The copy's side: hears every request. Give it `host.handle`. */
  serve(handle: (request: unknown) => void): void;
  /** The copy's side: sends one message to the screens. Give it to `serveFacade` as `post`. */
  deliver(message: unknown): void;
  /** Resolves once every message sent so far, in either direction, has arrived. */
  settled(): Promise<void>;
  /** Drops or restores the link, as a socket would: while down, messages in both directions are lost. */
  setLink(up: boolean): void;
}

export function createMemoryChannel(): MemoryChannel {
  const toScreens = new Set<(message: unknown) => void>();
  const linkListeners = new Set<(up: boolean) => void>();
  let handle: ((request: unknown) => void) | null = null;
  let up = true;
  let closed = false;
  let tail: Promise<void> = Promise.resolve();

  const later = (fn: () => void): void => {
    tail = tail.then(fn, fn);
  };
  const copy = (value: unknown): unknown => JSON.parse(JSON.stringify(value)) as unknown;

  return {
    post(request: FacadeRequest): void {
      if (closed || !up) return;
      const sent = copy(request);
      later(() => handle?.(sent));
    },
    onMessage(listener) {
      toScreens.add(listener);
      return () => toScreens.delete(listener);
    },
    onLink(listener) {
      linkListeners.add(listener);
      return () => linkListeners.delete(listener);
    },
    close(): void {
      closed = true;
      toScreens.clear();
    },
    serve(next): void {
      handle = next;
    },
    deliver(message): void {
      if (closed || !up) return;
      const sent = copy(message);
      later(() => {
        for (const listener of [...toScreens]) listener(sent);
      });
    },
    async settled(): Promise<void> {
      // A message handled may send another; wait until the tail stops moving.
      for (let last: Promise<void> | null = null; last !== tail; ) {
        last = tail;
        await last;
      }
    },
    setLink(next): void {
      if (up === next) return;
      up = next;
      for (const listener of [...linkListeners]) listener(next);
    },
  };
}

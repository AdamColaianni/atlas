/**
 * Timers and time, injected so tests can run the engine on a fake clock and
 * so the engine names nothing from Node. The defaults come from
 * `globalThis`, which Node, a webview, and a Worker all provide.
 */

/** A handle from `Timers.set`, passed back to `Timers.clear`. */
export type TimerHandle = unknown;

export interface Timers {
  /** Calls `fn` once after `ms` milliseconds. */
  set(fn: () => void, ms: number): TimerHandle;
  clear(handle: TimerHandle): void;
  /** Milliseconds on the same clock the timers run on, to tell how long a connection has been silent. */
  time(): number;
}

/** The timer functions every runtime has on its global object. */
interface GlobalTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemTimers: Timers = {
  set(fn, ms) {
    return (globalThis as unknown as GlobalTimers).setTimeout(fn, ms);
  },
  clear(handle) {
    (globalThis as unknown as GlobalTimers).clearTimeout(handle);
  },
  time() {
    return Date.now();
  },
};

export function systemClock(): Date {
  return new Date();
}

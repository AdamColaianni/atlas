import type { FacadeRequest } from '@atlas/sync/client';
import type { AppChannel } from './channel.js';

/**
 * The channel to a copy that runs in a process beside the window (the Linux
 * sidecar, and the development host): a WebSocket on localhost.
 *
 * The page proves it may talk to the copy with a secret, sent in the
 * socket's opening request, so the copy can refuse a stranger before any
 * socket is open. A browser's `WebSocket` can set no header of its own but
 * one: the list of subprotocols it offers. The page offers two, this
 * channel's name and the secret, and the copy picks the name, so the secret
 * is never sent back. It is in no URL, where it would reach logs.
 *
 *   page: opens the socket, offering [`atlas.facade`, secret]
 *   page: { kind: 'hello', session }
 *   copy: { kind: 'ready' }, then the facade's messages
 *
 * Neither the Linux sidecar nor the development host opens a socket for a
 * wrong secret: the request is answered 401 before the upgrade, which a
 * page cannot tell from a copy that is not there. A copy that takes the
 * socket and then closes it with 4401 has refused the page for what it said
 * (no hello, or not a hello); nothing is tried again after that.
 *
 * `session` names this page across reconnects, so the copy answers a request
 * sent twice from what it remembers.
 *
 * A socket that drops is opened again after a backoff. Every request the
 * copy has not answered is sent again on the new socket: a read can run
 * twice, and a `run` that carries an `opId` runs once, since the copy
 * answers a repeat with the first outcome. A `run` without an `opId` that was
 * already sent is not sent again; it is answered here with `connection_lost`.
 *
 * No request waits for ever. One that could not be sent within `waitMs` is
 * answered here with `unreachable` and withdrawn, so it never runs later
 * behind the user's back. One that was sent and got no answer within
 * `answerMs` is answered with `timeout`: for a run, that means it may or may
 * not have been applied.
 *
 * The secret is sent to `url` and nowhere else: the two are given together
 * and the channel opens no other address.
 */

/** What this channel needs of a socket: the standard `WebSocket` fits. */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: SocketEventLike) => void): void;
}

export interface SocketEventLike {
  readonly data?: unknown;
  readonly code?: number;
}

export interface ChannelTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface WebSocketChannelOptions {
  /** `ws://127.0.0.1:<port>`. */
  readonly url: string;
  readonly secret: string;
  /** Names this page to the copy across reconnects. Made at random when left out. */
  readonly session?: string;
  /** Opens a socket that offers these subprotocols. Default: the global `WebSocket`. */
  readonly create?: (url: string, protocols: readonly string[]) => SocketLike;
  readonly timers?: ChannelTimers;
  /** The wait before the first retry, the longest wait, and the growth. Default 250 ms, 5 s, 2. */
  readonly backoff?: { readonly initialMs: number; readonly maxMs: number; readonly factor: number };
  /** How long a request may wait to be sent while the copy cannot be reached. Default 8 s. */
  readonly waitMs?: number;
  /** How long a request that was sent may wait for its answer. Default 30 s. */
  readonly answerMs?: number;
  /** Called once when the copy refuses this page's secret. */
  readonly onRefused?: () => void;
}

export const DEFAULT_WAIT_MS = 8000;
export const DEFAULT_ANSWER_MS = 30_000;

/** The subprotocol the copy picks. The secret is offered beside it and never picked. */
export const FACADE_PROTOCOL = 'atlas.facade';

/** The copy closes with this when the secret is wrong. The channel then stops trying. */
export const REFUSED_CLOSE_CODE = 4401;

const OPEN = 1;

function randomSession(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface Unanswered {
  readonly request: FacadeRequest;
  /** The socket it was last sent on, or null when it has not been sent. */
  sentOn: SocketLike | null;
  /** It was sent at least once, on any socket: the copy may have acted on it. */
  everSent: boolean;
  timer: unknown;
}

export function createWebSocketChannel(options: WebSocketChannelOptions): AppChannel {
  const create = options.create ?? ((url: string, protocols: readonly string[]): SocketLike => new WebSocket(url, [...protocols]) as unknown as SocketLike);
  const timers: ChannelTimers = options.timers ?? {
    set: (fn, ms) => globalThis.setTimeout(fn, ms),
    clear: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  const backoff = options.backoff ?? { initialMs: 250, maxMs: 5000, factor: 2 };
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const answerMs = options.answerMs ?? DEFAULT_ANSWER_MS;
  const session = options.session ?? randomSession();

  const listeners = new Set<(message: unknown) => void>();
  const linkListeners = new Set<(up: boolean) => void>();
  /** Requests the copy has not answered, in the order they were made. */
  const unanswered = new Map<number, Unanswered>();
  let socket: SocketLike | null = null;
  let ready = false;
  /** What the link listeners were last told. Null until the first attempt has succeeded or failed. */
  let reported: boolean | null = null;
  let closed = false;
  /** The copy refused this page (a wrong secret). Nothing is tried again; every request is answered with `refused`. */
  let refused = false;
  let attempt = 0;
  let retry: unknown = null;

  const emit = (message: unknown): void => {
    for (const listener of [...listeners]) listener(message);
  };
  const report = (up: boolean): void => {
    if (reported === up) return;
    reported = up;
    for (const listener of [...linkListeners]) listener(up);
  };

  const settle = (id: number): Unanswered | undefined => {
    const entry = unanswered.get(id);
    if (entry === undefined) return undefined;
    unanswered.delete(id);
    if (entry.timer !== null) timers.clear(entry.timer);
    entry.timer = null;
    return entry;
  };
  const fail = (id: number, code: string, message: string): void => {
    const entry = settle(id);
    emit({ kind: 'reply', id, ok: false, error: { code, message, details: { sent: entry?.everSent ?? false } } });
  };
  const refuse = (id: number): void => fail(id, 'refused', 'The copy refused this page: its secret is wrong. Start the page again from the app.');

  /** Starts the entry's one clock again: waiting to be sent, or waiting for its answer. */
  const arm = (id: number, entry: Unanswered): void => {
    if (entry.timer !== null) timers.clear(entry.timer);
    const waiting = entry.sentOn === null;
    entry.timer = timers.set(
      () => {
        entry.timer = null;
        if (unanswered.get(id) !== entry) return;
        if (entry.everSent) fail(id, 'timeout', 'The copy did not answer in time. Check whether the change was made.');
        else fail(id, 'unreachable', 'The copy on this device cannot be reached. Nothing was changed.');
      },
      waiting ? waitMs : answerMs,
    );
  };

  const send = (id: number, entry: Unanswered): void => {
    if (!ready || socket === null || socket.readyState !== OPEN) return;
    entry.sentOn = socket;
    entry.everSent = true;
    arm(id, entry);
    socket.send(JSON.stringify(entry.request));
  };

  const flush = (): void => {
    for (const [id, entry] of [...unanswered]) {
      // Sent on this socket already (by a listener that asked as the link came up).
      if (entry.sentOn !== null && entry.sentOn === socket) continue;
      const { request } = entry;
      if (entry.everSent && request.kind === 'run' && request.opId === undefined) {
        // It may have run already, and the copy cannot tell a repeat without an id.
        fail(id, 'connection_lost', 'The connection to the copy dropped before it answered. Check whether the change was made.');
        continue;
      }
      send(id, entry);
    }
  };

  const connect = (): void => {
    if (closed) return;
    retry = null;
    const mine = create(options.url, [FACADE_PROTOCOL, options.secret]);
    socket = mine;
    mine.addEventListener('open', () => {
      if (socket !== mine) return;
      mine.send(JSON.stringify({ kind: 'hello', session }));
    });
    mine.addEventListener('message', (event) => {
      if (socket !== mine || typeof event.data !== 'string') return;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (typeof message !== 'object' || message === null) return;
      const kind = (message as { kind?: unknown }).kind;
      if (kind === 'ready') {
        attempt = 0;
        ready = true;
        // Everything still unanswered goes out before anyone hears of the link, so what a listener asks is sent once.
        flush();
        report(true);
        return;
      }
      if (kind === 'reply') {
        const id = (message as { id?: unknown }).id;
        if (typeof id === 'number') settle(id);
      }
      emit(message);
    });
    const dropped = (event: SocketEventLike): void => {
      if (socket !== mine) return;
      socket = null;
      ready = false;
      if (closed) return;
      // What was sent on the dead socket waits to be sent again, for no longer than anything else waits.
      for (const [id, entry] of unanswered) {
        if (entry.sentOn === null) continue;
        entry.sentOn = null;
        arm(id, entry);
      }
      report(false);
      if (event.code === REFUSED_CLOSE_CODE) {
        refused = true;
        for (const id of [...unanswered.keys()]) refuse(id);
        options.onRefused?.();
        return;
      }
      const wait = Math.min(backoff.maxMs, backoff.initialMs * backoff.factor ** attempt);
      attempt++;
      retry = timers.set(connect, wait);
    };
    mine.addEventListener('close', dropped);
    mine.addEventListener('error', () => {
      // A socket that errors closes too; closing it here covers one that does not.
      if (socket === mine && mine.readyState !== OPEN) mine.close();
    });
  };

  connect();

  return {
    post(request: FacadeRequest): void {
      if (closed) return;
      if (refused) {
        // Later, as every reply is: never during the call that asked.
        void Promise.resolve().then(() => refuse(request.id));
        return;
      }
      const entry: Unanswered = { request, sentOn: null, everSent: false, timer: null };
      unanswered.set(request.id, entry);
      arm(request.id, entry);
      send(request.id, entry);
    },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onLink(listener) {
      linkListeners.add(listener);
      return () => linkListeners.delete(listener);
    },
    close(): void {
      closed = true;
      if (retry !== null) timers.clear(retry);
      const open = socket;
      socket = null;
      ready = false;
      open?.close(1000);
      for (const entry of unanswered.values()) if (entry.timer !== null) timers.clear(entry.timer);
      unanswered.clear();
    },
  };
}

import { serverMessageSchema, type ClientMessage, type ServerMessage } from '@atlas/core';
import type { SyncConnection, SyncHub, SyncUpgrade } from './hub.js';

/**
 * An in-memory connection to a `SyncHub`, for tests here and for the sync
 * client's end-to-end tests: no socket, but each direction delivers
 * asynchronously and in order, as a network would, so neither side's
 * handlers ever run inside the other's.
 */

export interface MemoryConnectOptions extends SyncUpgrade {
  /** What the transport reports as unsent bytes, to test backpressure. Defaults to 0. */
  readonly bufferedAmount?: () => number;
}

export interface MemoryClient {
  /** Every message the server sent, parsed, in order. */
  readonly received: readonly ServerMessage[];
  /** Whether either side has closed. */
  readonly isClosed: boolean;
  /** The close code and reason, once closed. */
  readonly closeCode: number | null;
  readonly closeReason: string | null;
  /** Sends a message, or raw text (to send something malformed). Ignored once closed. */
  send(message: ClientMessage | string): void;
  /** Calls `listener` with each message the server sends from now on. Returns a function that stops it. */
  onMessage(listener: (message: ServerMessage) => void): () => void;
  /** Calls `listener` once, when the connection closes. */
  onClose(listener: (code: number, reason: string) => void): void;
  /** Resolves with the first message, from `received[from]` on, that passes `test`. Rejects on close or after `timeoutMs`. */
  waitFor(test: (message: ServerMessage) => boolean, options?: { from?: number; timeoutMs?: number }): Promise<ServerMessage>;
  /** Resolves when the connection is closed. */
  closed(): Promise<{ code: number; reason: string }>;
  /** Closes from the device's side. */
  close(): void;
  /** The hub's side, to look at its state. */
  readonly connection: SyncConnection;
}

export function connectMemory(hub: SyncHub, options: MemoryConnectOptions = {}): MemoryClient {
  const received: ServerMessage[] = [];
  const listeners = new Set<(message: ServerMessage) => void>();
  const closeListeners: ((code: number, reason: string) => void)[] = [];
  let closeCode: number | null = null;
  let closeReason: string | null = null;
  // The server side stops sending at once when either side closes; delivery of what was already sent still happens.
  let open = true;

  const finish = (code: number, reason: string): void => {
    if (closeCode !== null) return;
    closeCode = code;
    closeReason = reason;
    for (const listener of closeListeners) listener(code, reason);
  };

  const connection = hub.attach(
    {
      send(text) {
        if (!open) return;
        const message = serverMessageSchema.parse(JSON.parse(text));
        queueMicrotask(() => {
          received.push(message);
          for (const listener of [...listeners]) listener(message);
        });
      },
      close(code, reason) {
        if (!open) return;
        open = false;
        // After everything sent before it, as a close frame follows the data on a socket.
        queueMicrotask(() => {
          finish(code, reason);
          connection.closed();
        });
      },
      get bufferedAmount() {
        return options.bufferedAmount?.() ?? 0;
      },
    },
    { ...(options.device === undefined ? {} : { device: options.device }), ...(options.authorization === undefined ? {} : { authorization: options.authorization }) },
  );

  const client: MemoryClient = {
    get received() {
      return received;
    },
    get isClosed() {
      return closeCode !== null;
    },
    get closeCode() {
      return closeCode;
    },
    get closeReason() {
      return closeReason;
    },
    connection,
    send(message) {
      if (!open) return;
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      queueMicrotask(() => {
        if (open) connection.receive(text);
      });
    },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onClose(listener) {
      if (closeCode !== null) listener(closeCode, closeReason ?? '');
      else closeListeners.push(listener);
    },
    waitFor(test, waitOptions = {}) {
      const from = waitOptions.from ?? 0;
      const found = received.slice(from).find(test);
      if (found !== undefined) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          stop();
          reject(new Error(`No matching message within ${waitOptions.timeoutMs ?? 2000} ms. Received: ${JSON.stringify(received.map((m) => m.type))}`));
        }, waitOptions.timeoutMs ?? 2000);
        const stop = client.onMessage((message) => {
          if (!test(message)) return;
          clearTimeout(timer);
          stop();
          resolve(message);
        });
        client.onClose((code, reason) => {
          // Let messages delivered in the same turn as the close reach the listener first.
          setTimeout(() => {
            clearTimeout(timer);
            stop();
            const late = received.slice(from).find(test);
            if (late !== undefined) resolve(late);
            else reject(new Error(`Closed (${code} ${reason}) before a matching message.`));
          }, 0);
        });
      });
    },
    closed() {
      return new Promise((resolve) => client.onClose((code, reason) => resolve({ code, reason })));
    },
    close() {
      if (!open) return;
      open = false;
      queueMicrotask(() => {
        finish(1000, 'client closed');
        connection.closed();
      });
    },
  };
  return client;
}

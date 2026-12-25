import type { ClientMessage } from '@atlas/core/browser';
import { ProtocolError, parseServerFrame, type CloseInfo, type Connection, type ConnectionHandlers, type Transport } from './transport.js';

/**
 * A transport over anything shaped like the standard `WebSocket`. The host
 * makes the socket, because only the host knows how to put the device token
 * on the opening request, in its `Authorization` header, which is the only
 * place the server reads it: Node's global `WebSocket` takes headers and
 * Tauri's plugin takes them. A browser page's own socket takes none, so it
 * cannot be a transport. A socket whose API differs (Tauri's plugin) is
 * wrapped by the host in this shape.
 */

/** The event a socket passes to its listeners: `data` for a message, `code` and `reason` for a close. */
export interface SocketEvent {
  readonly data?: unknown;
  readonly code?: number;
  readonly reason?: string;
  readonly message?: string;
}

/** The part of the standard `WebSocket` this transport uses. */
export interface WebSocketLike {
  /** 1 while open, as the standard says. */
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: SocketEvent) => void): void;
}

export interface WebSocketTransportOptions {
  /** Opens a new socket to `GET /sync`. Called once per connection attempt. */
  readonly create: () => WebSocketLike;
}

const OPEN = 1;

/** The close code sent when the server broke the protocol (1002 in RFC 6455). */
export const PROTOCOL_ERROR_CODE = 1002;

export function webSocketTransport(options: WebSocketTransportOptions): Transport {
  return {
    connect(handlers: ConnectionHandlers): Connection {
      const socket = options.create();
      // Set once the connection is finished with, so a socket that reports
      // events after it was closed (or reports both `error` and `close`) is
      // heard from once.
      let done = false;
      const finish = (info: CloseInfo): void => {
        if (done) return;
        done = true;
        handlers.close(info);
      };
      socket.addEventListener('open', () => {
        if (!done) handlers.open();
      });
      socket.addEventListener('message', (event) => {
        if (done) return;
        const parsed = parseServerFrame(event.data);
        if (parsed instanceof ProtocolError) {
          handlers.invalid(parsed);
          return;
        }
        handlers.message(parsed);
      });
      socket.addEventListener('error', (event) => {
        if (!done) handlers.error(new Error(event.message ?? 'The connection to the server failed.'));
      });
      socket.addEventListener('close', (event) => {
        finish({ ...(event.code !== undefined ? { code: event.code } : {}), ...(event.reason !== undefined ? { reason: event.reason } : {}) });
      });
      return {
        send(message: ClientMessage): void {
          if (done || socket.readyState !== OPEN) return;
          socket.send(JSON.stringify(message));
        },
        close(code?: number, reason?: string): void {
          if (done) return;
          done = true;
          try {
            socket.close(code ?? 1000, reason);
          } catch {
            // A socket still connecting may refuse to close in some runtimes; it is abandoned either way.
          }
        },
      };
    },
  };
}

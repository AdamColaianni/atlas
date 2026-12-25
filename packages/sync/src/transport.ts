import { serverMessageSchema, type ClientMessage, type ServerMessage } from '@atlas/core/browser';

/**
 * What the engine needs from a connection to the server, and nothing more,
 * so the host can open the socket however its runtime allows: Node's global
 * `WebSocket` with headers in the Linux sidecar, Tauri's WebSocket plugin on
 * Android, or an in-memory pair in tests.
 *
 * The contract every implementation keeps:
 * - No handler is called during `connect` or `send`. Events arrive later, one
 *   at a time, so the engine never handles a message while it is still in
 *   the middle of sending one.
 * - A message reaches the engine already parsed and checked against core's
 *   `serverMessageSchema`. Anything that fails is reported through `invalid`
 *   instead, and is never handed over as a message.
 * - After `close` is called, or after the `close` event, nothing more is
 *   delivered.
 */

export interface ConnectionHandlers {
  /** The socket is open; the engine sends `hello` now. */
  open(): void;
  /** One server message, parsed and valid. */
  message(message: ServerMessage): void;
  /** A frame that is not a valid server message. The engine drops the connection. */
  invalid(error: ProtocolError): void;
  /** The connection is gone, whichever side closed it. Called once. */
  close(info: CloseInfo): void;
  /** Something went wrong below the protocol. A `close` normally follows. */
  error(error: Error): void;
}

export interface CloseInfo {
  readonly code?: number;
  readonly reason?: string;
}

export interface Connection {
  send(message: ClientMessage): void;
  close(code?: number, reason?: string): void;
}

export interface Transport {
  connect(handlers: ConnectionHandlers): Connection;
}

/** A frame from the server that is not JSON, or not a message core's schemas accept. */
export class ProtocolError extends Error {
  readonly code = 'protocol';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ProtocolError';
  }
}

/**
 * Parses one text frame from the server. Returns the message, or a
 * `ProtocolError` saying why it was refused. Shared by every transport, so
 * they all refuse the same things.
 */
export function parseServerFrame(data: unknown): ServerMessage | ProtocolError {
  if (typeof data !== 'string') return new ProtocolError('The server sent a frame that is not text.');
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch (error) {
    return new ProtocolError('The server sent a frame that is not JSON.', { cause: error });
  }
  const parsed = serverMessageSchema.safeParse(value);
  if (!parsed.success) {
    const type = typeof value === 'object' && value !== null && 'type' in value ? String(value.type) : 'unknown';
    return new ProtocolError(`The server sent a "${type}" message that does not match the protocol.`, { cause: parsed.error });
  }
  return parsed.data;
}

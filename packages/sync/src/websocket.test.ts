import { describe, expect, test } from 'vitest';
import type { ServerMessage } from '@atlas/core';
import type { CloseInfo, ConnectionHandlers, ProtocolError } from './transport.js';
import { webSocketTransport, type SocketEvent, type WebSocketLike } from './websocket.js';

/** A socket the test drives: it records what is sent and fires events on demand. */
class FakeSocket implements WebSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private readonly listeners = new Map<string, ((event: SocketEvent) => void)[]>();

  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: SocketEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closedWith = { ...(code !== undefined ? { code } : {}), ...(reason !== undefined ? { reason } : {}) };
    this.readyState = 3;
  }
  fire(type: string, event: SocketEvent = {}): void {
    if (type === 'open') this.readyState = 1;
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function recorder(): { handlers: ConnectionHandlers; log: unknown[] } {
  const log: unknown[] = [];
  return {
    log,
    handlers: {
      open: () => log.push('open'),
      message: (message: ServerMessage) => log.push(message),
      invalid: (error: ProtocolError) => log.push(`invalid: ${error.message}`),
      close: (info: CloseInfo) => log.push({ close: info }),
      error: (error: Error) => log.push(`error: ${error.message}`),
    },
  };
}

describe('webSocketTransport', () => {
  test('passes on valid messages, refuses everything else, and closes once', () => {
    const socket = new FakeSocket();
    const { handlers, log } = recorder();
    const connection = webSocketTransport({ create: () => socket }).connect(handlers);
    connection.send({ type: 'ping' });
    expect(socket.sent).toEqual([]);
    socket.fire('open');
    connection.send({ type: 'ping' });
    expect(socket.sent).toEqual(['{"type":"ping"}']);
    socket.fire('message', { data: '{"type":"pong"}' });
    socket.fire('message', { data: 'not json' });
    socket.fire('message', { data: '{"type":"commit","events":"nope"}' });
    socket.fire('message', { data: new Uint8Array([1]) });
    socket.fire('error', {});
    socket.fire('close', { code: 1006 });
    socket.fire('close', { code: 1006 });
    socket.fire('message', { data: '{"type":"pong"}' });
    expect(log).toEqual([
      'open',
      { type: 'pong' },
      'invalid: The server sent a frame that is not JSON.',
      'invalid: The server sent a "commit" message that does not match the protocol.',
      'invalid: The server sent a frame that is not text.',
      'error: The connection to the server failed.',
      { close: { code: 1006 } },
    ]);
  });

  test('after close() nothing more is heard, not even the close event', () => {
    const socket = new FakeSocket();
    const { handlers, log } = recorder();
    const connection = webSocketTransport({ create: () => socket }).connect(handlers);
    socket.fire('open');
    connection.close(1002);
    socket.fire('message', { data: '{"type":"pong"}' });
    socket.fire('close', { code: 1002 });
    expect(log).toEqual(['open']);
    expect(socket.closedWith).toEqual({ code: 1002 });
  });

  test("Node's global WebSocket fits the shape the host passes in", () => {
    // Checked by the compiler; never run, so no socket is opened.
    const create = (): WebSocketLike => new WebSocket('ws://127.0.0.1:1/sync');
    expect(create).toBeTypeOf('function');
  });
});

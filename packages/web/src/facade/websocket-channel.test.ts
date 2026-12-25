import type { FacadeRequest } from '@atlas/sync/client';
import { describe, expect, test, vi } from 'vitest';
import { createFacadeClient } from './client.js';
import { openChannel, NoChannelError } from './connect.js';
import { ulid } from '@atlas/core';
import { formatPageKey, isLoopbackSocket, parsePageKey, storedPageKey, storePageKey, forgetPageKey } from './page-key.js';
import { createWebSocketChannel, FACADE_PROTOCOL, REFUSED_CLOSE_CODE, type SocketEventLike, type SocketLike } from './websocket-channel.js';

/** A socket the test drives by hand. */
class FakeSocket implements SocketLike {
  readyState = 0;
  /** The subprotocols this socket was opened with. */
  offered: string[] = [];
  readonly sent: unknown[] = [];
  private readonly handlers = new Map<string, ((event: SocketEventLike) => void)[]>();

  addEventListener(type: string, listener: (event: SocketEventLike) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), listener]);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000): void {
    this.drop(code);
  }
  emit(type: string, event: SocketEventLike = {}): void {
    for (const handler of this.handlers.get(type) ?? []) handler(event);
  }
  open(): void {
    this.readyState = 1;
    this.emit('open');
  }
  ready(): void {
    this.open();
    this.receive({ kind: 'ready' });
  }
  receive(message: unknown): void {
    this.emit('message', { data: JSON.stringify(message) });
  }
  drop(code = 1006): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close', { code });
  }
  requests(): FacadeRequest[] {
    return this.sent.filter((message) => (message as { kind: string }).kind !== 'hello') as FacadeRequest[];
  }
}

const WAIT_MS = 8000;
const ANSWER_MS = 30_000;

function setup(): {
  sockets: FakeSocket[];
  /** The waits before each reconnect, in order. */
  waits: number[];
  /** Runs the reconnect that is waiting. */
  runTimer(): void;
  /** Moves the clock, running what falls due. */
  advance(ms: number): void;
  refusals: number[];
  channel: ReturnType<typeof createWebSocketChannel>;
} {
  const sockets: FakeSocket[] = [];
  const waits: number[] = [];
  const refusals: number[] = [];
  let clock = 0;
  let next = 1;
  const pending = new Map<number, { fn: () => void; at: number; reconnect: boolean }>();
  const channel = createWebSocketChannel({
    url: 'ws://127.0.0.1:1',
    secret: 's3cret',
    session: 'page-1',
    create: (_url, protocols) => {
      const socket = new FakeSocket();
      socket.offered = [...protocols];
      sockets.push(socket);
      return socket;
    },
    timers: {
      set: (fn, ms) => {
        const reconnect = ms !== WAIT_MS && ms !== ANSWER_MS;
        if (reconnect) waits.push(ms);
        pending.set(next, { fn, at: clock + ms, reconnect });
        return next++;
      },
      clear: (handle) => {
        pending.delete(handle as number);
      },
    },
    backoff: { initialMs: 100, maxMs: 350, factor: 2 },
    waitMs: WAIT_MS,
    answerMs: ANSWER_MS,
    onRefused: () => refusals.push(1),
  });
  return {
    sockets,
    waits,
    refusals,
    channel,
    runTimer: () => {
      for (const [handle, timer] of pending) {
        if (!timer.reconnect) continue;
        pending.delete(handle);
        timer.fn();
        return;
      }
    },
    advance: (ms) => {
      clock += ms;
      for (;;) {
        const due = [...pending].filter(([, timer]) => !timer.reconnect && timer.at <= clock).sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) return;
        pending.delete(due[0]);
        due[1].fn();
      }
    },
  };
}

describe('the WebSocket channel', () => {
  test('offers the secret as the socket opens, says hello, and sends nothing else until the copy is ready', () => {
    const { sockets, channel } = setup();
    channel.post({ kind: 'state', id: 1 });
    // The secret is in the opening request, beside the name the copy picks, and in no message.
    expect(sockets[0]!.offered).toEqual([FACADE_PROTOCOL, 's3cret']);
    sockets[0]!.open();
    expect(sockets[0]!.sent).toEqual([{ kind: 'hello', session: 'page-1' }]);
    sockets[0]!.receive({ kind: 'ready' });
    expect(sockets[0]!.requests()).toEqual([{ kind: 'state', id: 1 }]);
  });

  test('reconnects after a drop with a growing, capped wait, and reports the link', () => {
    const { sockets, waits, runTimer, channel } = setup();
    const link: boolean[] = [];
    channel.onLink?.((up) => link.push(up));
    sockets[0]!.ready();
    sockets[0]!.drop();
    runTimer();
    sockets[1]!.drop();
    runTimer();
    sockets[2]!.drop();
    runTimer();
    sockets[3]!.drop();
    expect(waits).toEqual([100, 200, 350, 350]);
    runTimer();
    sockets[4]!.ready();
    expect(link).toEqual([true, false, true]);
    // A good connection starts the backoff again.
    sockets[4]!.drop();
    expect(waits.at(-1)).toBe(100);
  });

  test('a run that was sent but not answered is sent again with the same opId, and answered once', async () => {
    const { sockets, runTimer, channel } = setup();
    const client = createFacadeClient(channel);
    sockets[0]!.ready();
    const opId = ulid();
    const result = client.run('captureThought', { text: 'call the plumber' }, { opId });
    const first = sockets[0]!.requests();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ kind: 'run', name: 'captureThought', opId });

    sockets[0]!.drop();
    runTimer();
    sockets[1]!.ready();
    const again = sockets[1]!.requests();
    expect(again).toEqual(first);

    sockets[1]!.receive({ kind: 'reply', id: first[0]!.id, ok: true, value: { thought: { id: 'T' }, matches: [] } });
    await expect(result).resolves.toMatchObject({ thought: { id: 'T' } });

    // Answered: a later reconnect does not send it a third time.
    sockets[1]!.drop();
    runTimer();
    sockets[2]!.ready();
    expect(sockets[2]!.requests()).toEqual([]);
  });

  test('requests made while the socket is down wait and go out in order', () => {
    const { sockets, runTimer, channel } = setup();
    sockets[0]!.ready();
    sockets[0]!.drop();
    channel.post({ kind: 'read', id: 1, name: 'listAreas' });
    channel.post({ kind: 'read', id: 2, name: 'listInbox' });
    runTimer();
    sockets[1]!.ready();
    expect(sockets[1]!.requests().map((request) => request.id)).toEqual([1, 2]);
  });

  test('a sent run with no opId is not sent again: it is answered as lost', async () => {
    const { sockets, runTimer, channel } = setup();
    const client = createFacadeClient(channel);
    sockets[0]!.ready();
    const result = client.run('captureThought', { text: 'no id' });
    sockets[0]!.drop();
    runTimer();
    sockets[1]!.ready();
    expect(sockets[1]!.requests()).toEqual([]);
    await expect(result).rejects.toMatchObject({ code: 'connection_lost' });
  });

  test('a refused secret stops the retrying', () => {
    const { sockets, waits } = setup();
    sockets[0]!.open();
    sockets[0]!.drop(REFUSED_CLOSE_CODE);
    expect(waits).toEqual([]);
  });

  test('a refused page gets every request answered with the refusal, not left waiting', async () => {
    const { sockets, channel } = setup();
    const client = createFacadeClient(channel);
    const waiting = client.read('listInbox');
    sockets[0]!.open();
    sockets[0]!.drop(REFUSED_CLOSE_CODE);
    await expect(waiting).rejects.toMatchObject({ code: 'refused' });
    await expect(client.read('listInbox')).rejects.toMatchObject({ code: 'refused' });
    expect(sockets).toHaveLength(1);
  });

  test('the copy is not called reachable before it has been reached: the first failure reports it down', () => {
    const { sockets, channel } = setup();
    const link: boolean[] = [];
    channel.onLink?.((up) => link.push(up));
    expect(link).toEqual([]);
    sockets[0]!.drop();
    expect(link).toEqual([false]);
  });

  test('a request that cannot be sent is answered as unreachable after the wait, and never sent later', async () => {
    const { sockets, runTimer, advance, channel } = setup();
    const client = createFacadeClient(channel);
    const run = client.run('captureThought', { text: 'never reaches the copy' }, { opId: ulid() });
    const read = client.read('listInbox');
    sockets[0]!.drop();
    advance(WAIT_MS - 1);
    let settled = false;
    void run.catch(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
    advance(1);
    await expect(run).rejects.toMatchObject({ code: 'unreachable', details: { sent: false } });
    await expect(read).rejects.toMatchObject({ code: 'unreachable' });
    // The copy comes back: what was given up on does not run unasked.
    runTimer();
    sockets[1]!.ready();
    expect(sockets[1]!.requests()).toEqual([]);
  });

  test('a request that was sent and never answered ends as a timeout', async () => {
    const { sockets, advance, channel } = setup();
    const client = createFacadeClient(channel);
    sockets[0]!.ready();
    const run = client.run('captureThought', { text: 'sent, not answered' }, { opId: ulid() });
    advance(ANSWER_MS);
    await expect(run).rejects.toMatchObject({ code: 'timeout', details: { sent: true } });
  });

  test('what a listener asks as the link comes up is sent once', () => {
    const { sockets, runTimer, channel } = setup();
    sockets[0]!.ready();
    sockets[0]!.drop();
    channel.post({ kind: 'read', id: 1, name: 'listAreas' });
    let id = 10;
    channel.onLink?.((up) => {
      if (up) channel.post({ kind: 'read', id: id++, name: 'listInbox' });
    });
    runTimer();
    sockets[1]!.ready();
    expect(sockets[1]!.requests().map((request) => request.id)).toEqual([1, 10]);
  });

  test('a refusal is told to the page once, so it can forget the key', () => {
    const { sockets, refusals } = setup();
    sockets[0]!.open();
    sockets[0]!.drop(REFUSED_CLOSE_CODE);
    expect(refusals).toEqual([1]);
  });

  test('close stops everything', () => {
    const { sockets, waits, channel } = setup();
    sockets[0]!.ready();
    channel.close?.();
    expect(sockets[0]!.readyState).toBe(3);
    expect(waits).toEqual([]);
    channel.post({ kind: 'state', id: 9 });
    expect(sockets).toHaveLength(1);
  });
});

describe('picking the channel', () => {
  const KEY = { url: 'ws://127.0.0.1:4318', secret: 'abcdefghijklmnopqrstuvwx' };

  test('a shell\'s own channel wins', () => {
    const channel = { post: () => undefined, onMessage: () => () => undefined };
    expect(openChannel({ shell: { channel }, key: KEY })).toBe(channel);
  });

  test('refuses a host that is not this machine, and says when nothing is configured', () => {
    expect(() => openChannel({ key: { url: 'ws://example.com:4318', secret: KEY.secret } })).toThrow(/this machine only/);
    expect(() => openChannel({ shell: { host: { url: 'ws://127.0.0.1.example.com:4318', secret: KEY.secret } } })).toThrow(/this machine only/);
    expect(() => openChannel({})).toThrow(NoChannelError);
    expect(() => openChannel({ key: null })).toThrow(NoChannelError);
  });

  test('nothing in the page\'s address or the build\'s environment picks the host or carries the secret', () => {
    // What the old entry read: a query string and Vite's environment. Neither is an input any more.
    const sources = { search: '?atlas-host=ws://127.0.0.1:1&atlas-secret=abcdefghijklmnopqrstuvwx', env: { VITE_ATLAS_HOST_URL: 'ws://127.0.0.1:4318', VITE_ATLAS_HOST_SECRET: KEY.secret } };
    expect(() => openChannel(sources as Parameters<typeof openChannel>[0])).toThrow(NoChannelError);
  });

  test('the secret goes to the host its key names, and to no other', () => {
    const opened: string[] = [];
    const offered: unknown[] = [];
    const sent: string[] = [];
    class Socket {
      readyState = 1;
      constructor(url: string, protocols?: unknown) {
        opened.push(url);
        offered.push(protocols);
      }
      addEventListener(type: string, listener: () => void): void {
        if (type === 'open') listener();
      }
      send(data: string): void {
        sent.push(data);
      }
      close(): void {}
    }
    vi.stubGlobal('WebSocket', Socket);
    try {
      const channel = openChannel({ key: parsePageKey(formatPageKey(KEY)) });
      expect(opened).toEqual([KEY.url]);
      expect(offered).toEqual([[FACADE_PROTOCOL, KEY.secret]]);
      expect(JSON.parse(sent[0]!)).toMatchObject({ kind: 'hello' });
      expect(sent.join('')).not.toContain(KEY.secret);
      channel.close?.();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('the page key', () => {
  const KEY = { url: 'ws://127.0.0.1:4318', secret: 'abcdefghijklmnopqrstuvwx' };

  test('goes round: what the host prints is what the page reads', () => {
    expect(formatPageKey(KEY)).toBe('abcdefghijklmnopqrstuvwx@ws://127.0.0.1:4318');
    expect(parsePageKey(`  ${formatPageKey(KEY)}\n`)).toEqual(KEY);
  });

  test('names a host on this machine or nothing', () => {
    expect(parsePageKey('abcdefghijklmnopqrstuvwx@ws://example.com:4318')).toBeNull();
    expect(parsePageKey('abcdefghijklmnopqrstuvwx@ws://127.0.0.1@example.com:4318')).toBeNull();
    expect(parsePageKey('abcdefghijklmnopqrstuvwx@http://127.0.0.1:4318')).toBeNull();
    expect(parsePageKey('short@ws://127.0.0.1:4318')).toBeNull();
    expect(parsePageKey('ws://127.0.0.1:4318')).toBeNull();
    expect(isLoopbackSocket('ws://user:pass@127.0.0.1:4318')).toBe(false);
    expect(isLoopbackSocket('ws://localhost:4318')).toBe(true);
  });

  test('is kept for the tab only, and forgotten when the host refuses it', () => {
    const kept = new Map<string, string>();
    const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) };
    expect(storedPageKey(storage)).toBeNull();
    storePageKey(storage, KEY);
    expect(storedPageKey(storage)).toEqual(KEY);
    forgetPageKey(storage);
    expect(storedPageKey(storage)).toBeNull();
    expect(storedPageKey(undefined)).toBeNull();
  });
});

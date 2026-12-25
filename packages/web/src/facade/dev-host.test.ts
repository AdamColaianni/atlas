import { afterEach, describe, expect, test } from 'vitest';
import { WebSocket as NodeSocket } from 'ws';
import { announce, localOrigin, ownHost, pageKey, startHost, type HostOptions, type RunningHost } from '../../dev/host.ts';
import { AtlasRuntime } from '../data/runtime.js';
import { createFacadeClient } from './client.js';
import { ulid } from '@atlas/core';
import { readFileSync } from 'node:fs';
import { parsePageKey } from './page-key.js';
import { createWebSocketChannel, FACADE_PROTOCOL, REFUSED_CLOSE_CODE, type SocketLike } from './websocket-channel.js';

/**
 * The page's channel against the real development host, over a real socket
 * on this machine: the secret, the session, and a repeated operation.
 */

let host: RunningHost | undefined;
const closers: (() => void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await host?.stop();
  host = undefined;
});

async function start(seed = true, more: HostOptions = {}): Promise<RunningHost> {
  host = await startHost({ port: 0, seed, log: () => undefined, ...more });
  return host;
}

function open(url: string, secret: string, session?: string) {
  const sockets: SocketLike[] = [];
  const channel = createWebSocketChannel({
    url,
    secret,
    ...(session !== undefined ? { session } : {}),
    backoff: { initialMs: 5, maxMs: 20, factor: 2 },
    create: (target, protocols) => {
      const socket = new WebSocket(target, [...protocols]) as unknown as SocketLike;
      sockets.push(socket);
      return socket;
    },
  });
  const facade = createFacadeClient(channel);
  closers.push(() => facade.close(), () => channel.close?.());
  return { channel, facade, sockets };
}

/**
 * A bare socket that says hello and then speaks the facade's messages by
 * hand. A `secret` in the hello is taken out of it and offered as the page
 * offers it: as a subprotocol, in the opening request.
 */
function raw(url: string, hello: unknown, options: { origin?: string; host?: string } = {}): Promise<{ socket: NodeSocket; messages: unknown[]; closed: Promise<number>; next(): Promise<unknown> }> {
  return new Promise((resolve, reject) => {
    const { secret, ...first } = (hello ?? {}) as { secret?: string };
    const socket = new NodeSocket(url, secret !== undefined ? [FACADE_PROTOCOL, secret] : [], { ...(options.origin !== undefined ? { origin: options.origin } : {}), ...(options.host !== undefined ? { headers: { host: options.host } } : {}) });
    const messages: unknown[] = [];
    const waiting: ((message: unknown) => void)[] = [];
    socket.on('message', (data) => {
      const message: unknown = JSON.parse(String(data));
      const taker = waiting.shift();
      if (taker) taker(message);
      else messages.push(message);
    });
    const closed = new Promise<number>((done) => socket.on('close', (code) => done(code)));
    socket.on('error', () => undefined);
    socket.on('unexpected-response', (_request, response) => reject(new Error(`HTTP ${response.statusCode}`)));
    socket.on('open', () => {
      if (hello !== null) socket.send(JSON.stringify(first));
      resolve({
        socket,
        messages,
        closed,
        next: () => (messages.length > 0 ? Promise.resolve(messages.shift()) : new Promise((take) => waiting.push(take))),
      });
    });
    closers.push(() => socket.terminate());
  });
}

describe('the development host', () => {
  test('listens on this machine only, and prints a secret a page must send', async () => {
    const { url, secret, mode } = await start();
    expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
    expect(secret.length).toBeGreaterThanOrEqual(32);
    expect(mode).toBe('seeded');
    expect((await start()).secret).not.toBe(secret);
  });

  test('serves reads and operations to a page with the secret, as the user', async () => {
    const { url, secret } = await start();
    const { facade, channel } = open(url, secret);
    const runtime = new AtlasRuntime({ facade, channel });
    closers.push(runtime.start());
    const areas = await facade.read('listAreas');
    expect(areas.map((entry) => entry.area.title)).toContain('Garden');
    const outcome = await runtime.run('captureThought', { text: 'from the page', matchLimit: 0 });
    expect(outcome.ok && outcome.value?.thought).toMatchObject({ text: 'from the page', source: 'app' });
    // The change notice reached the page: the cached read was refreshed.
    await runtime.reads.load('listInbox');
    expect((await facade.read('listInbox')).map((thought) => thought.text)).toContain('from the page');
    expect((await facade.state()).status).toBe('offline');
  });

  test('refuses a wrong secret, a missing hello, and a page from another origin', async () => {
    const { url, secret } = await start();
    // Without the secret no socket opens at all: the answer is 401, before the upgrade.
    await expect(raw(url, { kind: 'hello', secret: `${secret}x`, session: 'a-page-with-an-old-key' })).rejects.toThrow(/HTTP 401/);
    await expect(raw(url, { kind: 'hello', session: 'a-page-with-no-key-00' })).rejects.toThrow(/HTTP 401/);

    const noSession = await raw(url, { kind: 'hello', secret });
    expect(await noSession.closed).toBe(REFUSED_CLOSE_CODE);
    const notHello = await raw(url, { kind: 'read', id: 1, name: 'listAreas', secret });
    expect(await notHello.closed).toBe(REFUSED_CLOSE_CODE);
    expect(notHello.messages).toEqual([]);

    await expect(raw(url, null, { origin: 'https://example.com' })).rejects.toThrow(/HTTP 4\d\d/);
    const local = await raw(url, { kind: 'hello', secret, session: 'a-local-page-0001' }, { origin: 'http://127.0.0.1:5173' });
    expect(await local.next()).toEqual({ kind: 'ready' });
  });

  test('opens at most eight sockets at once', async () => {
    const { url, secret } = await start();
    const held = [];
    for (let i = 0; i < 8; i++) held.push(await raw(url, { kind: 'hello', secret, session: `a-page-of-many-000${i}` }));
    for (const one of held) expect(await one.next()).toEqual({ kind: 'ready' });
    await expect(raw(url, { kind: 'hello', secret, session: 'a-page-too-many-0009' })).rejects.toThrow(/HTTP 401/);
  });

  test('refuses a request whose Host header is not its own address, whatever the Origin', async () => {
    const { url, secret } = await start();
    const port = new URL(url).port;
    // A page on a name made to resolve to 127.0.0.1 reaches the port, and names itself in Host.
    await expect(raw(url, null, { host: `rebound.example:${port}` })).rejects.toThrow(/HTTP 4\d\d/);
    await expect(raw(url, null, { host: `rebound.example:${port}`, origin: 'http://localhost:5173' })).rejects.toThrow(/HTTP 4\d\d/);
    await expect(raw(url, null, { host: '127.0.0.1:1' })).rejects.toThrow(/HTTP 4\d\d/);
    // Plain HTTP with a foreign Host is refused too, and nothing it answers holds the secret.
    const answer = await fetch(`http://127.0.0.1:${port}/`, { headers: { origin: 'https://example.com' } });
    expect(answer.status).toBe(403);
    const plain = await fetch(`http://127.0.0.1:${port}/`);
    expect(plain.status).toBe(426);
    expect(await plain.text()).not.toContain(secret);
    const good = await raw(url, { kind: 'hello', secret, session: 'a-local-page-0002' }, { host: `localhost:${port}` });
    expect(await good.next()).toEqual({ kind: 'ready' });

    expect(ownHost(`127.0.0.1:${port}`, Number(port))).toBe(true);
    expect(ownHost(`[::1]:${port}`, Number(port))).toBe(true);
    expect(ownHost(undefined, Number(port))).toBe(false);
    expect(ownHost(`127.0.0.1.example.com:${port}`, Number(port))).toBe(false);
  });

  test('given the page\'s origins, serves that page only', async () => {
    const { url, secret } = await start(true, { pageOrigins: ['http://127.0.0.1:5173'] });
    await expect(raw(url, null, { origin: 'http://127.0.0.1:8080' })).rejects.toThrow(/HTTP 4\d\d/);
    await expect(raw(url, null, { origin: 'http://localhost:5173' })).rejects.toThrow(/HTTP 4\d\d/);
    const page = await raw(url, { kind: 'hello', secret, session: 'a-local-page-0003' }, { origin: 'http://127.0.0.1:5173' });
    expect(await page.next()).toEqual({ kind: 'ready' });
    expect(localOrigin('file://', undefined)).toBe(false);
    expect(localOrigin('null', undefined)).toBe(false);
  });

  test('prints a page key for the terminal, and no address that holds the secret', async () => {
    const running = await start();
    const lines: string[] = [];
    announce(running, (line) => lines.push(line));
    const printed = lines.join('\n');
    expect(parsePageKey(pageKey(running))).toEqual({ url: running.url, secret: running.secret });
    expect(printed).toContain(pageKey(running));
    // The secret appears once, in the key, and never as part of a URL's query.
    expect(printed.split(running.secret)).toHaveLength(2);
    expect(printed).not.toMatch(/[?&][\w-]*secret=/i);
    expect(printed).not.toContain('atlas-host');
  });

  test('nothing hands the secret to Vite or reads it from a URL', () => {
    const file = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
    for (const path of ['../../dev/dev.ts', '../../dev/host.ts', '../../vite.config.ts', '../main.tsx', './connect.ts', '../../index.html']) {
      const text = file(path);
      expect(text, path).not.toMatch(/VITE_ATLAS/);
      expect(text, path).not.toMatch(/process\.env\[['"]VITE_/);
      expect(text, path).not.toMatch(/atlas-secret|atlas-host/);
      expect(text, path).not.toMatch(/location\.(search|hash|href)/);
      expect(text, path).not.toMatch(/URLSearchParams/);
    }
  });

  test('a dropped socket comes back, and what was asked meanwhile is answered', async () => {
    const { url, secret } = await start();
    const { facade, channel, sockets } = open(url, secret);
    await facade.read('listAreas');
    const links: boolean[] = [];
    channel.onLink?.((up) => links.push(up));
    sockets[0]?.close();
    const asked = facade.read('listInbox');
    const ran = facade.run('captureThought', { text: 'sent across a reconnect', matchLimit: 0 }, { opId: ulid() });
    expect(await asked).toHaveLength(3);
    expect((await ran).thought.text).toBe('sent across a reconnect');
    expect(sockets.length).toBeGreaterThan(1);
    expect(links).toEqual([false, true]);
    expect(await facade.read('listInbox')).toHaveLength(4);
  });

  test('an operation sent twice with one id runs once: the same page gets the first outcome again', async () => {
    const { url, secret } = await start();
    const session = 'page-session-0001';
    const opId = ulid();
    const request = { kind: 'run', id: 7, name: 'captureThought', input: { text: 'only once', matchLimit: 0 }, opId };

    const first = await raw(url, { kind: 'hello', secret, session });
    expect(await first.next()).toEqual({ kind: 'ready' });
    first.socket.send(JSON.stringify(request));
    const replyFrom = async (from: { next(): Promise<unknown> }): Promise<unknown> => {
      // Events (state, change) arrive among the replies.
      for (;;) {
        const message = await from.next();
        if ((message as { kind?: string }).kind === 'reply') return message;
      }
    };
    const reply = (await replyFrom(first)) as { kind: string; ok: boolean; value: { thought: { id: string } } };
    expect(reply).toMatchObject({ kind: 'reply', id: 7, ok: true });
    first.socket.terminate();

    // The page reconnects and, not having heard the answer, sends the request again.
    const second = await raw(url, { kind: 'hello', secret, session });
    expect(await second.next()).toEqual({ kind: 'ready' });
    second.socket.send(JSON.stringify(request));
    const again = await replyFrom(second);
    expect(again).toMatchObject({ kind: 'reply', id: 7, ok: true, value: { thought: { id: reply.value.thought.id } } });

    const { facade } = open(url, secret);
    const inbox = await facade.read('listInbox');
    expect(inbox.filter((thought) => thought.text === 'only once')).toHaveLength(1);

    // Another page that reuses the id is told so, and runs nothing.
    await expect(facade.run('captureThought', { text: 'only once', matchLimit: 0 }, { opId })).rejects.toMatchObject({ code: 'duplicate_operation' });
    expect((await facade.read('listInbox')).filter((thought) => thought.text === 'only once')).toHaveLength(1);
  });

  test('runs with no server and no data at all', async () => {
    const { url, secret, mode } = await start(false);
    expect(mode).toBe('offline');
    const { facade } = open(url, secret);
    expect(await facade.read('listAreas')).toEqual([]);
    const area = await facade.run('createArea', { title: 'Garden', areaKind: 'area' });
    expect(area.title).toBe('Garden');
  });

  test('will not sync with a server that is not on this machine', async () => {
    await expect(startHost({ port: 0, serverUrl: 'https://example.com', deviceToken: 'atlas_01HZZZZZZZZZZZZZZZZZZZZZZZ_abcdefghijklmnopqrstuvwx', log: () => undefined })).rejects.toThrow(/this machine only/);
    await expect(startHost({ port: 0, serverUrl: 'http://127.0.0.1:1', log: () => undefined })).rejects.toThrow(/ATLAS_DEVICE_TOKEN/);
  });
});

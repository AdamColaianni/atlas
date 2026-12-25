import { request as httpRequest } from 'node:http';
import { PROTOCOL_VERSION, createDevice, currentSchemaVersion, revokeDevice, ulid, type ClientMessage, type ServerMessage } from '@atlas/core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import WebSocket from 'ws';
import { createHarness, type Harness } from '../test/harness.js';

/** `GET /sync` over real WebSockets, against the app listening on a free port. */


let h: Harness;
let base: string;
beforeEach(async () => {
  h = createHarness({ config: { bodyLimit: 4096 } });
  base = (await h.app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
});
afterEach(async () => {
  await h.app.close();
});

interface Socket {
  readonly ws: WebSocket;
  readonly messages: ServerMessage[];
  send(message: ClientMessage | string): void;
  waitFor(test: (message: ServerMessage) => boolean): Promise<ServerMessage>;
  closed: Promise<{ code: number; reason: string }>;
}

async function open(headers: Record<string, string> = {}, path = '/sync'): Promise<Socket> {
  const ws = new WebSocket(`${base}${path}`, { headers, perMessageDeflate: true });
  const messages: ServerMessage[] = [];
  const waiters = new Set<() => void>();
  ws.on('message', (data) => {
    messages.push(JSON.parse(String(data)) as ServerMessage);
    for (const wake of [...waiters]) wake();
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on('close', (code, reason) => {
      for (const wake of [...waiters]) wake();
      resolve({ code, reason: reason.toString() });
    }),
  );
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('unexpected-response', (_request, response) => reject(new Error(`HTTP ${response.statusCode}`)));
    ws.once('error', reject);
  });
  return {
    ws,
    messages,
    closed,
    send: (message) => ws.send(typeof message === 'string' ? message : JSON.stringify(message)),
    waitFor: (test) =>
      new Promise((resolve, reject) => {
        const check = (): void => {
          const found = messages.find(test);
          if (found !== undefined) {
            waiters.delete(check);
            resolve(found);
          } else if (ws.readyState === WebSocket.CLOSED) {
            waiters.delete(check);
            reject(new Error(`Closed before a matching message; got ${JSON.stringify(messages.map((m) => m.type))}`));
          }
        };
        waiters.add(check);
        check();
      }),
  };
}

/** The HTTP status an upgrade is refused with. */
function refusedWith(headers: Record<string, string>, path = '/sync'): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base}${path}`, { headers });
    ws.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0);
      ws.terminate();
    });
    ws.once('open', () => reject(new Error('The upgrade was accepted.')));
    ws.once('error', () => undefined);
  });
}

/** The whole answer an upgrade is refused with. */
function refusal(headers: Record<string, string>, protocols?: string[]): Promise<{ status: number; body: unknown; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base}/sync`, protocols, { headers });
    ws.once('unexpected-response', (_request, response) => {
      let text = '';
      response.on('data', (chunk: Buffer) => (text += chunk.toString()));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) as unknown, headers: response.headers }));
    });
    ws.once('open', () => reject(new Error('The upgrade was accepted.')));
    ws.once('error', () => undefined);
  });
}

function hello(lastSeq = 0, token?: string): ClientMessage {
  return {
    type: 'hello',
    protocol: PROTOCOL_VERSION,
    schemaVersion: currentSchemaVersion(h.db),
    lastSeq,
    // No longer a field of hello: an extra key, sent to show what the server does with one.
    ...(token === undefined ? {} : { token }),
  } as ClientMessage;
}

describe('GET /sync', () => {
  test('handshake, one operation, and its event delivered to a second socket, with compression on', async () => {
    const laptop = await open({ authorization: `Bearer ${h.user.token}` });
    expect(laptop.ws.extensions).toContain('permessage-deflate');
    laptop.send(hello());
    await laptop.waitFor((m) => m.type === 'caught-up');
    expect(laptop.messages[0]).toMatchObject({ type: 'welcome', deviceId: h.user.device.id });

    const phone = await open({ authorization: `Bearer ${h.phone.token}` });
    phone.send(hello());
    await phone.waitFor((m) => m.type === 'caught-up');

    const opId = ulid();
    laptop.send({ type: 'op', opId, name: 'captureThought', input: { text: 'book the alignment' }, at: new Date().toISOString(), base: 0 });
    expect(await laptop.waitFor((m) => m.type === 'result' && m.opId === opId)).toEqual({ type: 'result', opId, outcome: 'applied' });
    const delivered = await phone.waitFor((m) => m.type === 'commit' && m.events.some((event) => event.opId === opId));
    expect(delivered).toMatchObject({ type: 'commit', events: [expect.objectContaining({ op: 'thought.capture', deviceId: h.user.device.id })] });

    phone.send({ type: 'ping' });
    await phone.waitFor((m) => m.type === 'pong');
    laptop.ws.close();
    phone.ws.close();
  });

  test('no valid token in the header, no upgrade: answered 401 like any other request', async () => {
    const gone = createDevice(h.db, { actor: 'system' }, { name: 'old-phone', kind: 'phone' });
    revokeDevice(h.db, { actor: 'system' }, { device: gone.device.id });
    const plain = await h.raw('GET', '/me');
    const attempts: Record<string, string>[] = [{}, { authorization: 'Bearer atlas_nottherealtoken' }, { authorization: `Bearer ${gone.token}` }, { cookie: `token=${h.phone.token}` }];
    for (const headers of attempts) {
      const answer = await refusal(headers);
      expect([answer.status, answer.body]).toEqual([401, plain.body]);
      expect(answer.headers).toMatchObject({ 'www-authenticate': 'Bearer', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    }
    expect(h.app.syncHub.connectionCount).toBe(0);
  });

  test('a token in hello is not read: the header decides, and a subprotocol is never sent back', async () => {
    // hello has no token field. One sent there is an unknown key, so the message is no hello at all: the socket is
    // refused for the protocol, and never welcomed as the device that token names.
    const extra = await open({ authorization: `Bearer ${h.phone.token}` });
    extra.send(hello(0, h.user.token));
    expect(await extra.waitFor((m) => m.type === 'refused' || m.type === 'welcome')).toMatchObject({ type: 'refused', code: 'protocol' });
    extra.ws.close();
    const socket = await open({ authorization: `Bearer ${h.phone.token}` });
    socket.send(hello(0));
    expect(await socket.waitFor((m) => m.type === 'welcome')).toMatchObject({ deviceId: h.phone.device.id });
    socket.ws.close();
    // A token offered as a subprotocol gets no socket, and is not echoed in the answer.
    const answer = await refusal({}, [h.phone.token]);
    expect(answer.status).toBe(401);
    expect(JSON.stringify(answer.headers)).not.toContain(h.phone.token);
  });

  test('a subprotocol offered with a valid token is refused in words, and the offered value is never sent back', async () => {
    // A client that offers subprotocols must fail unless the server selects one (the WHATWG standard; Node's own
    // WebSocket and the `ws` library both do). Selecting one would echo a value the client chose. So the upgrade is
    // answered 400 with the reason, where a 101 with nothing selected would open and fail with none.
    for (const offered of [['bearer'], [h.phone.token], ['a', 'b']]) {
      const answer = await refusal({ authorization: `Bearer ${h.phone.token}` }, offered);
      expect([answer.status, answer.body]).toEqual([400, { error: { code: 'bad_request', message: 'GET /sync takes no WebSocket subprotocol. Open the socket without one.' } }]);
      expect(answer.headers['sec-websocket-protocol']).toBeUndefined();
      expect(JSON.stringify(answer.headers)).not.toContain(h.phone.token);
    }
    expect(h.app.syncHub.connectionCount).toBe(0);
    // Node's own WebSocket, offered the same way, fails to open; without a subprotocol it opens.
    const NodeSocket = globalThis.WebSocket as unknown as new (url: string, options: { protocols?: string[]; headers: Record<string, string> }) => {
      close(): void;
      addEventListener(type: string, listener: () => void): void;
    };
    const tryOpen = (protocols?: string[]): Promise<string> =>
      new Promise((resolve) => {
        const socket = new NodeSocket(`${base}/sync`, { ...(protocols ? { protocols } : {}), headers: { authorization: `Bearer ${h.phone.token}` } });
        socket.addEventListener('open', () => (resolve('open'), socket.close()));
        socket.addEventListener('error', () => resolve('failed'));
      });
    expect([await tryOpen(['made-up-protocol']), await tryOpen()]).toEqual(['failed', 'open']);
  });

  test('sockets with no token cannot shut a device out of sync', async () => {
    // Ten times as many upgrades as one device may hold connections, all without a token. None becomes a socket.
    const statuses = await Promise.all(Array.from({ length: 40 }, () => refusedWith({})));
    // 401 until this address has failed too often in a minute, then 429: refused either way, before any upgrade.
    expect(statuses.slice(0, 30)).toEqual(Array.from({ length: 30 }, () => 401));
    expect(statuses.every((status) => status === 401 || status === 429)).toBe(true);
    expect(h.app.syncHub.connectionCount).toBe(0);
    const phone = await open({ authorization: `Bearer ${h.phone.token}` });
    phone.send(hello());
    expect(await phone.waitFor((m) => m.type === 'caught-up')).toBeDefined();
    phone.ws.close();
  });

  test.each([
    ['host', { host: 'atlas.attacker.test' }, '/sync', 403],
    ['origin', { origin: 'https://attacker.test' }, '/sync', 403],
    ['agent', { 'x-atlas-agent': 'claude' }, '/sync', 403],
    ['query', {}, '/sync?token=TOKEN', 400],
    // The router decodes the path; the checks go by the route it matched, not by how the path was spelled.
    ['encoded path with an agent mark', { 'x-atlas-agent': 'claude' }, '/%73ync', 403],
    ['encoded path with a query', {}, '/%73ync?token=TOKEN', 400],
    ['encoded path from another origin', { origin: 'https://attacker.test' }, '/%73ync', 403],
    // Only /sync upgrades; anything else is refused before its route runs.
    ['another route', {}, '/inbox', 400],
    ['the public route', {}, '/health', 400],
    ['the snapshot', {}, '/sync/snapshot', 400],
    ['no route at all', {}, '/nowhere', 400],
  ] as const)('upgrade refused: %s', async (_name, headers, path, status) => {
    const auth = { authorization: `Bearer ${h.user.token}` };
    expect(await refusedWith({ ...auth, ...headers }, path.replace('TOKEN', h.user.token))).toBe(status);
  });

  test('an encoded path to /sync is still the sync route: authenticated the same way, and served', async () => {
    expect(await refusedWith({}, '/%73ync')).toBe(401);
    const socket = await open({ authorization: `Bearer ${h.user.token}` }, '/%73ync');
    socket.send(hello());
    expect(await socket.waitFor((m) => m.type === 'welcome')).toMatchObject({ deviceId: h.user.device.id });
    socket.ws.close();
  });

  test('an ordinary request that carries an Upgrade header is refused and its socket ended', async () => {
    const url = base.replace(/^ws/, 'http');
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${url}/health`, { headers: { upgrade: 'h2c', connection: 'keep-alive' } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on('error', reject);
      request.end();
    });
    expect(status).toBe(400);
  });

  test('a message over the size limit closes the socket', async () => {
    const socket = await open({ authorization: `Bearer ${h.user.token}` });
    socket.send(hello());
    await socket.waitFor((m) => m.type === 'caught-up');
    socket.send({ type: 'op', opId: ulid(), name: 'captureThought', input: { text: 'y'.repeat(10_000) }, at: new Date().toISOString(), base: 0 });
    expect((await socket.closed).code).toBe(1009);
    expect(h.app.syncHub.connectionCount).toBe(0);
  });

  test('closing the app closes open sockets', async () => {
    const socket = await open({ authorization: `Bearer ${h.user.token}` });
    socket.send(hello());
    await socket.waitFor((m) => m.type === 'caught-up');
    await h.app.close();
    expect((await socket.closed).code).toBeGreaterThanOrEqual(1000);
  });
});

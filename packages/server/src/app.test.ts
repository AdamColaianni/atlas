import { connect as netConnect } from 'node:net';
import { afterEach, describe, expect, test } from 'vitest';
import { createDevice, revokeDevice, ulid, type AtlasDb } from '@atlas/core';
import { buildApp } from './app.js';
import { z } from 'zod';
import { routes } from './routes/index.js';
import { bare, route } from './routes/types.js';
import { HOST, createHarness, errorCode, type Harness } from './test/harness.js';

let h: Harness;
afterEach(async () => {
  await h.app.close();
});

describe('authentication', () => {
  test('the health check is the only route that needs no token', async () => {
    h = createHarness();
    expect(await h.raw('GET', '/health')).toMatchObject({ status: 200, body: { ok: true } });
    for (const url of ['/areas', '/openapi.json', '/me', '/events/stream', '/do-next', '/no-such-route']) {
      const reply = await h.raw('GET', url);
      expect([url, reply.status, errorCode(reply)]).toEqual([url, 401, 'unauthorized']);
      expect(reply.headers['www-authenticate']).toBe('Bearer');
    }
    expect((await h.raw('POST', '/areas', { host: HOST }, { title: 'X', areaKind: 'work' })).status).toBe(401);
  });

  test('a wrong, malformed, or misplaced token is refused', async () => {
    h = createHarness();
    const bad = [
      'Bearer nope',
      `Bearer ${h.user.token}x`,
      `Bearer ${h.user.token.slice(0, -2)}`,
      `Basic ${h.user.token}`,
      h.user.token,
      'Bearer ',
      `Bearer ${h.user.token} extra`,
    ];
    for (const authorization of bad) {
      const reply = await h.raw('GET', '/areas', { host: HOST, authorization });
      expect([authorization, reply.status]).toEqual([authorization, 401]);
    }
    expect((await h.raw('GET', `/areas?token=${h.user.token}`)).status).toBe(401);
    expect((await h.user.call('GET', '/areas')).status).toBe(200);
  });

  test('a revoked token is refused from the next request on', async () => {
    h = createHarness();
    const { device, token } = createDevice(h.db, { actor: 'system' }, { name: 'old-phone', kind: 'phone' });
    const headers = { host: HOST, authorization: `Bearer ${token}` };
    expect((await h.raw('GET', '/me', headers)).body).toMatchObject({ id: device.id, actor: 'user', viewer: 'user' });
    revokeDevice(h.db, { actor: 'system' }, { device: device.id });
    const reply = await h.raw('GET', '/me', headers);
    expect([reply.status, errorCode(reply)]).toEqual([401, 'unauthorized']);
  });

  test('the device decides the actor and the viewer, and the agent mark narrows them', async () => {
    h = createHarness();
    expect((await h.user.ok('GET', '/me'))).toMatchObject({ kind: 'desktop', actor: 'user', viewer: 'user' });
    expect((await h.agent.ok('GET', '/me'))).toMatchObject({ kind: 'desktop', actor: 'agent:claude', viewer: 'agent' });
    expect(JSON.stringify(await h.agent.ok('GET', '/me'))).not.toContain('token');
    await h.agent.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' } });
    const events = await h.user.ok<{ actor: string; op: string }[]>('GET', `/nodes/${h.f.items.plumber}/events`);
    expect(events.at(-1)).toMatchObject({ actor: 'agent:claude', op: 'node.rename' });
  });
});

describe('network safety', () => {
  test('on loopback, only loopback Host names are answered', async () => {
    h = createHarness();
    const auth = { authorization: `Bearer ${h.user.token}` };
    for (const host of ['127.0.0.1:4317', 'localhost:4317', 'localhost', '[::1]:4317', 'LOCALHOST:9']) {
      expect([host, (await h.raw('GET', '/areas', { host, ...auth })).status]).toEqual([host, 200]);
    }
    for (const host of ['evil.example:4317', 'atlas.example.com', '127.0.0.1.evil.example', '192.168.1.5:4317']) {
      const reply = await h.raw('GET', '/areas', { host, ...auth });
      expect([host, reply.status, errorCode(reply)]).toEqual([host, 403, 'bad_host']);
    }
    // The check comes before everything, the health route included.
    expect((await h.raw('GET', '/health', { host: 'evil.example' })).status).toBe(403);
  });

  test('extra Host names can be allowed, for a reverse proxy', async () => {
    h = createHarness({ config: { allowedHosts: ['atlas.example.com'] } });
    const auth = { authorization: `Bearer ${h.user.token}` };
    expect((await h.raw('GET', '/areas', { host: 'atlas.example.com', ...auth })).status).toBe(200);
    expect((await h.raw('GET', '/areas', { host: 'other.example.com', ...auth })).status).toBe(403);
  });

  test('bound to another address, the server does not start without Host names, and answers only to those listed', async () => {
    h = createHarness();
    for (const host of ['0.0.0.0', '::', '192.168.1.5']) {
      expect(() => buildApp({ db: h.db, config: { host, logLevel: 'silent' } })).toThrow(/will not listen on .* without ATLAS_ALLOWED_HOSTS/);
    }
    await h.app.close();
    h = createHarness({ config: { host: '0.0.0.0', allowedHosts: ['atlas.example.com'] } });
    expect((await h.raw('GET', '/health', { host: 'anything.example' })).status).toBe(403);
    expect((await h.raw('GET', '/health', { host: 'localhost' })).status).toBe(403);
    expect((await h.raw('GET', '/health', { host: 'atlas.example.com' })).status).toBe(200);
  });

  test('CORS is off by default: a browser origin is refused and gets no CORS headers', async () => {
    h = createHarness();
    const reply = await h.user.call('GET', '/areas', { headers: { origin: 'https://evil.example' } });
    expect([reply.status, errorCode(reply)]).toEqual([403, 'bad_origin']);
    expect(reply.headers['access-control-allow-origin']).toBeUndefined();
    const preflight = await h.raw('OPTIONS', '/areas', {
      host: HOST,
      origin: 'https://evil.example',
      'access-control-request-method': 'POST',
    });
    expect(preflight.status).toBe(403);
  });

  test('an allowed origin gets CORS headers and its preflight is answered without a token', async () => {
    h = createHarness({ config: { corsOrigins: ['https://atlas.example.com'] } });
    const origin = 'https://atlas.example.com';
    const preflight = await h.raw('OPTIONS', '/areas', { host: HOST, origin, 'access-control-request-method': 'POST' });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(origin);
    expect(String(preflight.headers['access-control-allow-headers'])).toContain('X-Atlas-Batch');
    expect(String(preflight.headers['access-control-allow-headers'])).toContain('X-Atlas-Agent');
    const reply = await h.user.call('GET', '/areas', { headers: { origin } });
    expect(reply.status).toBe(200);
    expect(reply.headers['access-control-allow-origin']).toBe(origin);
    expect(reply.headers['vary']).toBe('Origin');
    // The real request still needs the token.
    expect((await h.raw('GET', '/areas', { host: HOST, origin })).status).toBe(401);
    expect((await h.user.call('GET', '/areas', { headers: { origin: 'https://other.example' } })).status).toBe(403);
  });

  test('a body over the limit is refused', async () => {
    h = createHarness({ config: { bodyLimit: 2048 } });
    const reply = await h.user.call('POST', '/thoughts', { body: { text: 'x'.repeat(5000) } });
    expect([reply.status, errorCode(reply)]).toEqual([413, 'payload_too_large']);
    expect((await h.user.call('POST', '/thoughts', { body: { text: 'short enough' } })).status).toBe(200);
  });

  test('responses are not cached or sniffed', async () => {
    h = createHarness();
    const reply = await h.user.call('GET', '/areas');
    expect(reply.headers['cache-control']).toBe('no-store');
    expect(reply.headers['x-content-type-options']).toBe('nosniff');
  });
});

/** A database that counts every statement run on it, to show a request never reached it. */
function counting(db: AtlasDb): { db: AtlasDb; runs: () => number } {
  let runs = 0;
  const wrapped: AtlasDb = {
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const statement = db.prepare(sql);
      return {
        all: (...args: never[]) => (runs++, (statement.all as (...a: never[]) => unknown[])(...args)),
        get: (...args: never[]) => (runs++, (statement.get as (...a: never[]) => unknown)(...args)),
        run: (...args: never[]) => (runs++, (statement.run as (...a: never[]) => unknown)(...args)),
      } as unknown as ReturnType<AtlasDb['prepare']>;
    },
    get isTransaction() {
      return db.isTransaction;
    },
    close: () => db.close(),
  };
  return { db: wrapped, runs: () => runs };
}

describe('failed authentication', () => {
  const wrong = (): string => `Bearer atlas_${ulid()}_${'x'.repeat(43)}`;

  test('one address over its budget is answered 429 with no look at the database; a valid token never is', async () => {
    h = createHarness();
    const counted = counting(h.db);
    const app = buildApp({ db: counted.db, config: { logLevel: 'silent', authFailuresPerClientPerMinute: 5 } });
    const get = async (authorization?: string): Promise<{ status: number; headers: Record<string, unknown>; body: string }> => {
      const reply = await app.inject({ method: 'GET', url: '/me', headers: { host: HOST, ...(authorization === undefined ? {} : { authorization }) } });
      return { status: reply.statusCode, headers: reply.headers, body: reply.body };
    };
    try {
      // The device signs in once, as it does in normal use.
      expect((await get(`Bearer ${h.user.token}`)).status).toBe(200);
      const statuses: number[] = [];
      // Among the failures, a wrong secret for the device that signed in: it must not make the server forget that device.
      for (let i = 0; i < 5; i++) statuses.push((await get([wrong(), undefined, `Bearer ${h.user.token.slice(0, -4)}BBBB`][i % 3])).status);
      expect(statuses).toEqual([401, 401, 401, 401, 401]);
      const before = counted.runs();
      // Over budget: no token, a made-up token, a wrong secret for a device that is known, a token for a device there is not.
      const refused = [undefined, 'Bearer nope', wrong(), `Bearer ${h.user.token.slice(0, -4)}AAAA`, `Basic ${h.user.token}`];
      for (const authorization of [...refused, ...refused, ...refused, ...refused]) {
        const reply = await get(authorization);
        expect([authorization, reply.status]).toEqual([authorization, 429]);
        expect(JSON.parse(reply.body)).toEqual({ error: { code: 'rate_limited', message: 'Too many requests without a valid device token. Try again in a minute.' } });
        expect(reply.headers).toMatchObject({ 'retry-after': '60', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
      }
      // Twenty refusals cost one statement in all: the list of devices, read at most once in five seconds. No token was looked up.
      expect(counted.runs() - before).toBe(1);
      // The real devices are not slowed, the one seen before and the one that has not signed in since the server started.
      expect((await get(`Bearer ${h.user.token}`)).status).toBe(200);
      expect((await get(`Bearer ${h.phone.token}`)).status).toBe(200);
      // A token that names a device not yet seen is looked up, since it may be the real one; a wrong one is still a 401.
      expect((await get(`Bearer ${h.desk2.token.slice(0, -4)}AAAA`)).status).toBe(401);
    } finally {
      await app.close();
    }
  });

  test('all failures together have a budget too, and the upgrade to a WebSocket is under it', async () => {
    h = createHarness({ config: { authFailuresPerMinute: 4, authFailuresPerClientPerMinute: 1000 } });
    for (let i = 0; i < 4; i++) expect((await h.raw('GET', '/areas', { host: HOST, authorization: wrong() })).status).toBe(401);
    expect((await h.raw('POST', '/thoughts', { host: HOST, authorization: wrong() }, { text: 'x' })).status).toBe(429);
    const url = (await h.app.listen({ host: '127.0.0.1', port: 0 })).replace(/^http/, 'ws');
    const { default: WebSocket } = await import('ws');
    const upgrade = (headers: Record<string, string>): Promise<number> =>
      new Promise((resolve) => {
        const ws = new WebSocket(`${url}/sync`, { headers });
        ws.once('unexpected-response', (_request, response) => (resolve(response.statusCode ?? 0), ws.terminate()));
        ws.once('open', () => (resolve(101), ws.close()));
        ws.once('error', () => undefined);
      });
    expect(await upgrade({})).toBe(429);
    expect(await upgrade({ authorization: wrong() })).toBe(429);
    expect(await upgrade({ authorization: `Bearer ${h.phone.token}` })).toBe(101);
    expect((await h.user.call('GET', '/areas')).status).toBe(200);
  });

  test('with ATLAS_BEHIND_TUNNEL failures are counted by CF-Connecting-IP; without it that header is not read', async () => {
    const config = { authFailuresPerClientPerMinute: 2 };
    h = createHarness({ config: { ...config, behindTunnel: true } });
    const fail = (headers: Record<string, string>): Promise<number> => h.raw('GET', '/areas', { host: HOST, authorization: wrong(), ...headers }).then((reply) => reply.status);
    expect([await fail({ 'cf-connecting-ip': '203.0.113.7' }), await fail({ 'cf-connecting-ip': '203.0.113.7' }), await fail({ 'cf-connecting-ip': '203.0.113.7' })]).toEqual([401, 401, 429]);
    // Another client has a budget of its own; an IPv6 client's is its /64; X-Forwarded-For changes nothing.
    expect(await fail({ 'cf-connecting-ip': '203.0.113.8', 'x-forwarded-for': '203.0.113.7' })).toBe(401);
    expect(await fail({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' })).toBe(429);
    expect([await fail({ 'cf-connecting-ip': '2001:db8:1:2::1' }), await fail({ 'cf-connecting-ip': '2001:db8:1:2:ffff::9' }), await fail({ 'cf-connecting-ip': '2001:db8:1:2:3::' })]).toEqual([401, 401, 429]);
    expect(await fail({ 'cf-connecting-ip': '2001:db8:1:3::1' })).toBe(401);
    await h.app.close();
    // Without the setting: the header cannot be used to dodge the count, which goes by the connection's address.
    h = createHarness({ config });
    const direct = [];
    for (let i = 0; i < 3; i++) direct.push(await fail({ 'cf-connecting-ip': `203.0.113.${i}`, 'x-forwarded-for': `198.51.100.${i}` }));
    expect(direct).toEqual([401, 401, 429]);
  });

  test('failures are logged once a minute as a count, with no token and no address', async () => {
    const lines: string[] = [];
    h = createHarness({ config: { logLevel: 'warn', authFailuresPerClientPerMinute: 3 }, logStream: { write: (line) => lines.push(line) } });
    const secret = `atlas_${ulid()}_${'S'.repeat(43)}`;
    for (let i = 0; i < 5; i++) await h.raw('GET', `/search?q=made-up-word&token=${secret}`, { host: HOST, authorization: `Bearer ${secret}` });
    expect(lines).toEqual([]);
    // Closing reports what the unfinished minute holds; a running server reports when the minute ends.
    await h.app.close();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ level: 40, failed: 3, refused: 2, clients: 1, msg: expect.stringContaining('authentication failed') });
    expect(lines.join('')).not.toMatch(/SSSS|made-up-word|127\.0\.0\.1/);
  });

  test('a request refused before authentication does not have its body read: the connection closes with the answer', async () => {
    h = createHarness();
    const refused = await h.raw('POST', '/thoughts', { host: HOST, authorization: 'Bearer nope' }, { text: 'x' });
    expect([refused.status, refused.headers['connection']]).toEqual([401, 'close']);
    const noBody = await h.raw('GET', '/areas', { host: HOST, authorization: 'Bearer nope' });
    expect([noBody.status, noBody.headers['connection']]).toEqual([401, 'keep-alive']);
    const accepted = await h.user.call('POST', '/thoughts', { body: { text: 'kept open' } });
    expect([accepted.status, accepted.headers['connection']]).toEqual([200, 'keep-alive']);
    // Over a real connection: the server answers and closes after a megabyte of a body it was promised 64 of.
    const address = new URL(await h.app.listen({ host: '127.0.0.1', port: 0 }));
    const outcome = await new Promise<{ head: string; closed: boolean }>((resolve) => {
      const socket = netConnect(Number(address.port), '127.0.0.1');
      let head = '';
      socket.on('connect', () => {
        socket.write(`POST /thoughts HTTP/1.1\r\nHost: ${address.host}\r\nContent-Type: application/json\r\nContent-Length: ${64 * 1024 * 1024}\r\n\r\n`);
        socket.write(Buffer.alloc(1024 * 1024, 0x61));
      });
      socket.on('data', (chunk) => (head += chunk.toString()));
      socket.on('error', () => undefined);
      socket.on('close', () => resolve({ head, closed: true }));
      setTimeout(() => (resolve({ head, closed: false }), socket.destroy()), 3000);
    });
    expect(outcome.closed).toBe(true);
    expect(outcome.head).toMatch(/^HTTP\/1\.1 401 /);
  });
});

describe('limits for a device with a valid token', () => {
  test('a device has a request rate of its own; over it the answer is 429, and other devices are not touched', async () => {
    h = createHarness({ config: { deviceRequestBurst: 5, deviceRequestsPerSecond: 0.001 } });
    const statuses = [];
    for (let i = 0; i < 7; i++) statuses.push((await h.user.call('GET', '/areas')).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
    const reply = await h.user.call('GET', '/areas');
    expect([errorCode(reply), reply.headers['retry-after']]).toEqual(['rate_limited', '1000']);
    expect((await h.phone.call('GET', '/areas')).status).toBe(200);
    // The agent mark does not buy a second rate: it is the same device.
    expect((await h.agent.call('GET', '/areas')).status).toBe(429);
    expect((await h.raw('GET', '/health')).status).toBe(200);
  });

  test('the defaults are far above normal use: a thousand requests in a row from one device all pass', async () => {
    h = createHarness();
    const statuses = new Set<number>();
    for (let i = 0; i < 1000; i++) statuses.add((await h.user.call('GET', '/me')).status);
    expect([...statuses]).toEqual([200]);
  });

  test('connections are bounded in number and in how long they may idle', async () => {
    h = createHarness();
    const { server } = h.app;
    expect([server.maxConnections, server.timeout, server.requestTimeout, server.headersTimeout, server.keepAliveTimeout]).toEqual([4096, 60_000, 30_000, 10_000, 10_000]);
  });

  test('a connection that sends nothing is closed after a moment; one that has sent a request is not', async () => {
    h = createHarness({ config: { firstByteTimeoutMs: 150 } });
    const address = new URL(await h.app.listen({ host: '127.0.0.1', port: 0 }));
    const connect = (first: string | null): Promise<{ closedAfter: number | null; answer: string }> =>
      new Promise((resolve) => {
        const started = Date.now();
        const socket = netConnect(Number(address.port), '127.0.0.1');
        let answer = '';
        let closedAfter: number | null = null;
        socket.on('connect', () => first !== null && socket.write(first));
        socket.on('data', (chunk) => (answer += chunk.toString()));
        socket.on('error', () => undefined);
        socket.on('close', () => (closedAfter ??= Date.now() - started));
        setTimeout(() => (resolve({ closedAfter, answer }), socket.destroy()), 700);
      });
    const [silent, used, begun] = await Promise.all([
      // Far fewer than the cap on open connections, which is a backstop: silent ones are cleared by time.
      Promise.all(Array.from({ length: 300 }, () => connect(null))),
      connect(`GET /health HTTP/1.1\r\nHost: ${address.host}\r\n\r\n`),
      connect(`GET /health HTTP/1.1\r\nHost: ${address.host}\r\n`),
    ]);
    expect(silent.filter((socket) => socket.closedAfter === null)).toEqual([]);
    expect(Math.min(...silent.map((socket) => socket.closedAfter ?? 0))).toBeGreaterThanOrEqual(100);
    expect(Math.max(...silent.map((socket) => socket.closedAfter ?? 0))).toBeLessThan(600);
    // Answered, and kept for its next request; a request that has begun is left to the headers timeout.
    expect(used.answer).toMatch(/^HTTP\/1\.1 200 /);
    expect([used.closedAfter, begun.closedAfter]).toEqual([null, null]);
    // After 300 silent connections a new one is served.
    expect((await fetch(`${address.origin}/health`)).status).toBe(200);
  });
});

describe('what the log and the framework\'s own answers hold', () => {
  test('a request is logged by its method and matched route, never its address', async () => {
    const lines: string[] = [];
    h = createHarness({ config: { logLevel: 'debug' }, logStream: { write: (line) => lines.push(line) } });
    expect((await h.user.call('GET', `/search?q=made-up-word&token=${h.user.token}`)).status).toBe(200);
    expect((await h.user.call('GET', `/nodes/${h.f.items.plumber}`)).status).toBe(200);
    expect((await h.user.call('GET', '/no/such/place-made-up-word')).status).toBe(404);
    expect((await h.raw('GET', `/me?token=${h.user.token}`)).status).toBe(401);
    const requests = lines.map((line) => JSON.parse(line) as { req?: unknown }).filter((line) => line.req !== undefined);
    expect(requests.map((line) => line.req)).toEqual([
      { method: 'GET', route: '/search' },
      { method: 'GET', route: '/nodes/:id' },
      { method: 'GET', route: null },
      { method: 'GET', route: '/me' },
    ]);
    expect(lines.join('')).not.toMatch(/made-up-word/);
    expect(lines.join('')).not.toContain(h.user.token);
    expect(lines.join('')).not.toContain(h.f.items.plumber);
  });

  test('an address the framework cannot decode gets the fixed error body and headers, and nothing is echoed', async () => {
    h = createHarness();
    const reply = await h.raw('GET', '/%zz<script>alert(1)</script>', { host: 'evil.example', origin: 'https://evil.example' });
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual({ error: { code: 'bad_request', message: 'The request is malformed.' } });
    expect(reply.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    expect(reply.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('a body or content type the framework refuses is answered in fixed words', async () => {
    h = createHarness();
    const headers = { host: HOST, authorization: `Bearer ${h.user.token}` };
    const badJson = await h.app.inject({ method: 'POST', url: '/thoughts', headers: { ...headers, 'content-type': 'application/json' }, payload: '{"text": made-up-word' });
    expect([badJson.statusCode, JSON.parse(badJson.body)]).toEqual([400, { error: { code: 'bad_request', message: 'The request is malformed.' } }]);
    const badType = await h.app.inject({ method: 'POST', url: '/thoughts', headers: { ...headers, 'content-type': 'text/made-up-word' }, payload: '<a/>' });
    expect([badType.statusCode, JSON.parse(badType.body)]).toEqual([415, { error: { code: 'unsupported_media_type', message: 'Send the body as application/json.' } }]);
  });

  test('a request Node cannot parse, or whose headers are too large, gets the same shape of answer', async () => {
    h = createHarness();
    const address = new URL(await h.app.listen({ host: '127.0.0.1', port: 0 }));
    const send = (text: string): Promise<string> =>
      new Promise((resolve) => {
        const socket = netConnect(Number(address.port), '127.0.0.1');
        let answer = '';
        socket.on('connect', () => socket.write(text));
        socket.on('data', (chunk) => (answer += chunk.toString()));
        socket.on('error', () => undefined);
        socket.on('close', () => resolve(answer));
      });
    const junk = await send('NOT HTTP AT ALL made-up-word\r\n\r\n');
    expect(junk).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    expect(junk).toMatch(/x-content-type-options: nosniff\r\n/);
    expect(junk).toMatch(/cache-control: no-store\r\n/);
    expect(junk.split('\r\n\r\n')[1]).toBe('{"error":{"code":"bad_request","message":"The request is malformed."}}');
    const big = await send(`GET /me HTTP/1.1\r\nHost: ${address.host}\r\nAuthorization: Bearer ${'A'.repeat(20_000)}\r\n\r\n`);
    expect(big).toMatch(/^HTTP\/1\.1 431 /);
    expect(big.split('\r\n\r\n')[1]).toBe('{"error":{"code":"bad_request","message":"The request headers are too large."}}');
    expect(big).toMatch(/x-content-type-options: nosniff\r\n/);
  });

  test('an upgrade sent while an earlier request on the same connection is still being answered is ended quietly and counted', async () => {
    const lines: string[] = [];
    h = createHarness({ config: { logLevel: 'warn' }, logStream: { write: (line) => lines.push(line) } });
    const address = new URL(await h.app.listen({ host: '127.0.0.1', port: 0 }));
    const upgrade = ['Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13'];
    const pipelined = (extra: string[]): Promise<string> =>
      new Promise((resolve) => {
        const socket = netConnect(Number(address.port), '127.0.0.1');
        let answer = '';
        // Both requests in one write, so the second is read while the first is still being answered.
        socket.on('connect', () =>
          socket.write(`GET /health HTTP/1.1\r\nHost: ${address.host}\r\n\r\n${['GET /sync HTTP/1.1', `Host: ${address.host}`, ...upgrade, ...extra].join('\r\n')}\r\n\r\n`),
        );
        socket.on('data', (chunk) => (answer += chunk.toString()));
        socket.on('error', () => undefined);
        socket.on('close', () => resolve(answer));
        setTimeout(() => socket.destroy(), 2000);
      });
    for (let i = 0; i < 3; i++) expect(await pipelined([])).not.toMatch(/ 101 /);
    // With a valid token too: the socket is not one the server can upgrade, so it is ended, not served.
    expect(await pipelined([`Authorization: Bearer ${h.user.token}`])).not.toMatch(/ 101 /);
    expect(h.app.syncHub.connectionCount).toBe(0);
    // An upgrade as a client sends it, first on its connection, is not touched by this.
    const { default: WebSocket } = await import('ws');
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://${address.host}/sync`, { headers: { authorization: `Bearer ${h.user.token}` } });
      ws.once('open', () => (ws.close(), resolve()));
      ws.once('error', reject);
    });
    expect(lines).toEqual([]);
    await h.app.close();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ level: 40, failed: 4, msg: expect.stringContaining('authentication failed') });
    expect(lines.join('')).not.toMatch(/stack|upgrade failed/);
  });

  test('user and system are not agent names', async () => {
    h = createHarness();
    for (const name of ['user', 'system']) {
      const reply = await h.user.call('GET', '/me', { headers: { 'x-atlas-agent': name } });
      expect([name, reply.status, errorCode(reply)]).toEqual([name, 400, 'bad_request']);
    }
    expect((await h.user.ok('GET', '/me', { headers: { 'x-atlas-agent': 'users' } }))).toMatchObject({ actor: 'agent:users' });
  });
});

describe('errors', () => {
  test('a broken rule keeps its code and gets a 4xx status', async () => {
    h = createHarness();
    const cases: [string, string, unknown, number, string][] = [
      ['POST', '/areas', { title: '', areaKind: 'work' }, 400, 'invalid_input'],
      ['POST', '/areas', { title: 'X', areaKind: 'castle' }, 400, 'invalid_input'],
      ['GET', '/nodes/nope', undefined, 400, 'invalid_input'],
      ['GET', '/nodes/..', undefined, 404, 'no_route'],
      ['GET', '/nodes/01ZZZZZZZZZZZZZZZZZZZZZZZZ', undefined, 404, 'not_found'],
      ['POST', `/nodes/${h.f.items.prompterNotes}/done`, undefined, 409, 'not_doable'],
      ['POST', `/nodes/${h.f.items.watering}/done`, undefined, 409, 'use_routine_log'],
      ['POST', `/nodes/${h.f.items.refreshVarnish}/move`, { parentId: h.f.areas.boat }, 409, 'bad_parent'],
      ['GET', '/timeline?from=2025-09-01&to=2025-08-01', undefined, 400, 'invalid_input'],
      ['GET', '/timeline', undefined, 400, 'invalid_input'],
      ['GET', '/events?limit=many', undefined, 400, 'invalid_input'],
    ];
    for (const [method, url, body, status, code] of cases) {
      const reply = await h.user.call(method, url, body === undefined ? {} : { body });
      expect([url, reply.status, errorCode(reply)]).toEqual([url, status, code]);
      expect(Object.keys(reply.body as object)).toEqual(['error']);
      expect(Object.keys((reply.body as { error: object }).error)).toEqual(['code', 'message']);
    }
  });

  test('a request Fastify cannot read is a 400, and an unknown route a 404', async () => {
    h = createHarness();
    const headers = { host: HOST, authorization: `Bearer ${h.user.token}`, 'content-type': 'application/json' };
    const broken = await h.app.inject({ method: 'POST', url: '/areas', headers, payload: '{"title": ' });
    expect([broken.statusCode, JSON.parse(broken.body).error.code]).toEqual([400, 'bad_request']);
    const array = await h.user.call('POST', '/areas', { body: [1, 2] });
    expect([array.status, errorCode(array)]).toEqual([400, 'bad_request']);
    const missing = await h.user.call('GET', '/nowhere');
    expect([missing.status, errorCode(missing)]).toEqual([404, 'no_route']);
    const wrongMethod = await h.user.call('DELETE', '/areas');
    expect(wrongMethod.status).toBe(404);
  });

  test('an unexpected failure is a 500 that says nothing about why', async () => {
    const boom = bare('GET', '/boom', {
      group: 'test',
      op: 'boom',
      summary: 'Fails.',
      run: () => {
        throw new Error('secret detail: /srv/someone/data/atlas.db is corrupt');
      },
    });
    const sql = route('GET', '/sql', {
      group: 'test',
      op: 'sql',
      summary: 'Fails inside the database.',
      input: z.object({}),
      run: (c) => c.db.prepare('SELECT * FROM no_such_table').all(),
    });
    h = createHarness({ routes: [...routes, boom, sql] });
    for (const url of ['/boom', '/sql']) {
      const reply = await h.user.call('GET', url);
      expect(reply.status).toBe(500);
      expect(reply.body).toEqual({ error: { code: 'internal', message: 'Something went wrong on the server.' } });
      expect(JSON.stringify(reply.body)).not.toMatch(/secret|no_such_table|atlas\.db/);
    }
  });
});

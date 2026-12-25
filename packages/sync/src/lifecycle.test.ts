import { afterEach, describe, expect, test } from 'vitest';
import { DEFAULT_BACKOFF, DEFAULT_HEARTBEAT } from './client.js';
import { closeAll, device, type TestDevice } from './test/harness.js';
import { TestServer, settle } from './test/server.js';

/** Reconnecting, the heartbeat, and the host's hints, on a fake clock. */

let server: TestServer;
let devices: TestDevice[] = [];

afterEach(() => closeAll(server, devices));

async function live(): Promise<TestDevice> {
  server = new TestServer();
  const phone = device(server, 'phone');
  devices = [phone];
  phone.engine.start();
  await settle(phone.transport);
  expect(phone.engine.getState().status).toBe('live');
  return phone;
}

/** The wait the engine asks for with the jitter at its middle (`random` is 0.5 in the harness). */
function expected(attempt: number): number {
  return Math.round(Math.min(DEFAULT_BACKOFF.maxMs, DEFAULT_BACKOFF.initialMs * DEFAULT_BACKOFF.factor ** attempt) * 0.75);
}

describe('backoff', () => {
  test('each failed attempt waits twice as long, up to the cap; only a stable stretch live resets it', async () => {
    const phone = await live();
    const waits: number[] = [];
    for (let attempt = 0; attempt < 9; attempt++) {
      phone.transport.current?.drop();
      expect(phone.engine.getState().status).toBe('offline');
      expect(phone.timers.pending()).toEqual([expected(attempt)]);
      const wait = phone.timers.runNext();
      if (wait !== null) waits.push(wait);
      expect(phone.engine.getState().status).toBe('connecting');
    }
    expect(waits).toEqual([750, 1500, 3000, 6000, 12000, 24000, 45000, 45000, 45000]);
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
    // A welcome and a catch-up alone prove little: a server that closes
    // straight after would otherwise be hammered at the first wait.
    phone.transport.current?.drop();
    expect(phone.timers.pending()).toEqual([45000]);
    phone.timers.runNext();
    await settle(phone.transport);
    phone.timers.advance(30_000);
    phone.transport.current?.drop();
    expect(phone.timers.pending()).toEqual([750]);
  });

  test('a server that welcomes and then closes gets ever longer waits', async () => {
    const phone = await live();
    phone.timers.advance(30_000);
    const waits: number[] = [];
    for (let i = 0; i < 5; i++) {
      const link = phone.transport.current;
      link?.closeFromServer(1000);
      const wait = phone.timers.runNext();
      if (wait !== null) waits.push(wait);
      const next = phone.transport.current;
      next?.open();
      next?.deliverToServer();
      next?.deliverToClient(1);
      expect(phone.engine.getState().status).not.toBe('live');
    }
    expect(waits).toEqual([750, 1500, 3000, 6000, 12000]);
  });

  test('a pong after catch-up resets the backoff', async () => {
    const phone = await live();
    for (let i = 0; i < 3; i++) {
      phone.transport.current?.drop();
      phone.timers.runNext();
    }
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
    phone.timers.advance(25_000);
    await settle(phone.transport);
    phone.transport.current?.drop();
    expect(phone.timers.pending()).toEqual([750]);
  });

  test('the jitter spreads the wait between half and all of it', () => {
    server = new TestServer();
    const low = device(server, 'low', { engine: { random: () => 0 } });
    const high = device(server, 'high', { engine: { random: () => 0.999999 } });
    devices = [low, high];
    expect(low.engine.retryDelay(3)).toBe(4000);
    expect(high.engine.retryDelay(3)).toBe(8000);
    expect(high.engine.retryDelay(30)).toBe(DEFAULT_BACKOFF.maxMs);
  });

  test('online() retries at once instead of waiting out the backoff', async () => {
    const phone = await live();
    phone.transport.current?.drop();
    phone.transport.links.length = 0;
    phone.engine.online();
    expect(phone.transport.links).toHaveLength(1);
    expect(phone.timers.pending()).not.toContain(750);
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
  });

  test('offline() drops the connection at once and waits for the backoff', async () => {
    const phone = await live();
    phone.engine.offline();
    expect(phone.transport.current?.isEnded).toBe(true);
    expect(phone.engine.getState().status).toBe('offline');
    expect(phone.timers.pending()).toEqual([750]);
  });
});

describe('heartbeat', () => {
  test('a ping goes out on the interval and a pong keeps the connection', async () => {
    const phone = await live();
    const link = phone.transport.current;
    phone.timers.advance(DEFAULT_HEARTBEAT.intervalMs);
    expect(link?.sent.at(-1)).toEqual({ type: 'ping' });
    await settle(phone.transport);
    phone.timers.advance(DEFAULT_HEARTBEAT.timeoutMs - 1000);
    expect(link?.isEnded).toBe(false);
  });

  test('a silent connection is dropped after the timeout and made again', async () => {
    const phone = await live();
    const link = phone.transport.current;
    // Pings go out; nothing comes back.
    phone.timers.advance(DEFAULT_HEARTBEAT.timeoutMs);
    expect(link?.sent.filter((m) => (m as { type: string }).type === 'ping')).toHaveLength(2);
    expect(link?.isEnded).toBe(true);
    expect(phone.engine.getState()).toMatchObject({ status: 'offline', lastError: { code: 'timeout' } });
    phone.timers.runNext();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
  });

  test('a connection that never opens times out too', async () => {
    server = new TestServer();
    const phone = device(server, 'phone');
    devices = [phone];
    phone.engine.start();
    expect(phone.engine.getState().status).toBe('connecting');
    phone.timers.advance(DEFAULT_HEARTBEAT.timeoutMs);
    expect(phone.engine.getState()).toMatchObject({ status: 'offline', lastError: { code: 'timeout' } });
  });
});

describe('stop', () => {
  test('stop() cancels every timer and closes the connection; start() picks up again', async () => {
    const phone = await live();
    expect(phone.timers.pending().length).toBeGreaterThan(0);
    phone.engine.stop();
    expect(phone.timers.pending()).toEqual([]);
    expect(phone.transport.current?.isEnded).toBe(true);
    expect(phone.engine.getState().status).toBe('offline');
    phone.engine.online();
    expect(phone.transport.links.filter((l) => !l.isEnded)).toHaveLength(0);
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('live');
  });

  test('stop() during a snapshot fetch drops the snapshot; the next start fetches again', async () => {
    server = new TestServer();
    let release: () => void = () => undefined;
    const phone = device(server, 'phone', {
      fetchSnapshot: (s) =>
        new Promise((resolve) => {
          release = () => resolve(s.snapshot());
        }),
    });
    devices = [phone];
    phone.engine.start();
    await settle(phone.transport);
    expect(phone.fetches).toBe(1);
    phone.engine.stop();
    release();
    await settle(phone.transport);
    expect(phone.engine.getState().status).toBe('offline');
    expect(phone.transport.links.filter((l) => !l.isEnded)).toHaveLength(0);
    phone.engine.start();
    await settle(phone.transport);
    release();
    await settle(phone.transport);
    expect(phone.fetches).toBe(2);
    expect(phone.engine.getState().status).toBe('live');
  });
});

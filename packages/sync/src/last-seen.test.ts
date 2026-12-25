import { latestEventSeq, listDeviceSummaries, listDevices, listEvents, listPending, revokeDevice, takeLastSeen, type AtlasDb } from '@atlas/core';
import { afterEach, describe, expect, test } from 'vitest';
import type { ChangeNotice } from './client.js';
import { serveFacade } from './facade.js';
import type { FacadeOutbound } from './facade-client.js';
import { closeAll, device, untilLive, type TestDevice } from './test/harness.js';
import { differences, hubWorld, quiet, type HubDevice, type HubWorld } from './test/hub-world.js';
import { START, TestServer, settle } from './test/server.js';

/**
 * When the server last heard from each device, as every device's copy has it:
 * against the real hub, and against servers that say nothing of it or say it
 * wrongly. It is bookkeeping, so each test also holds that it made no event,
 * no queued change, and no difference between a copy and the server.
 */

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The time `db` has for a device. */
function seen(db: AtlasDb, id: string): string | null | undefined {
  return listDeviceSummaries(db).find((one) => one.id === id)?.lastSeenAt;
}

/** Every column of every device row but the token hash, the bookkeeping included. */
function deviceRows(db: AtlasDb): unknown[] {
  return listDevices(db).map((one) => ({ ...one }));
}

interface Clocked {
  readonly world: HubWorld;
  readonly laptop: HubDevice;
  readonly phone: HubDevice;
  readonly at: () => string;
  /** Lets this much time pass for the server and both devices, a heartbeat at a time. */
  pass(ms: number): Promise<void>;
}

/** A laptop and a phone, live on the real hub, under one clock that the test moves. */
async function clocked(): Promise<Clocked> {
  let time = START.getTime() + 3_600_000;
  const now = (): Date => new Date(time);
  const world = hubWorld({ now });
  cleanups.push(() => world.close());
  const laptop = world.device('laptop', 'desktop', now);
  const phone = world.device('phone', 'phone', now);
  laptop.engine.start();
  phone.engine.start();
  await world.converge([laptop, phone]);
  // Each has asked, and each was heard from.
  await quiet();
  return {
    world,
    laptop,
    phone,
    at: () => now().toISOString(),
    async pass(ms) {
      for (let left = ms; left > 0; left -= 5000) {
        time += Math.min(5000, left);
        for (const one of [laptop, phone]) one.timers.advance(Math.min(5000, left));
        await quiet();
      }
    },
  };
}

describe('against the real hub', () => {
  test('a device that only keeps its socket open is seen, and the other device has its time without connecting again', async () => {
    const { world, laptop, phone, pass, at } = await clocked();
    const lists: ChangeNotice[] = [];
    laptop.engine.onChange((notice) => lists.push(notice));
    const events = latestEventSeq(world.server);
    const logs = [laptop, phone].map((one) => listEvents(one.db, { limit: 5000 }));
    const fetches = [laptop.fetches, phone.fetches];
    const before = seen(laptop.db, phone.id);
    expect(before).toEqual(expect.any(String));

    await pass(10 * 60_000);
    // The server heard its pings and nothing else.
    const heard = seen(world.server, phone.id);
    expect(Date.parse(at()) - Date.parse(String(heard))).toBeLessThan(90_000);
    // The laptop has it, to within a minute more and a heartbeat.
    const later = seen(laptop.db, phone.id);
    expect(Date.parse(String(later))).toBeGreaterThan(Date.parse(String(before)));
    expect(Date.parse(at()) - Date.parse(String(later))).toBeLessThan(180_000);
    expect([laptop.fetches, phone.fetches]).toEqual(fetches);

    // One small message a minute at the most, each told as news and not as a change.
    expect(lists.length).toBeGreaterThan(5);
    expect(lists.length).toBeLessThanOrEqual(10);
    for (const notice of lists) expect(notice).toEqual({ source: 'server', changed: [], everything: false, failing: [], answered: [], fastPath: false, lastSeen: true });

    // No event, nothing queued, no operation sent, no difference, no error, no new connection.
    expect(latestEventSeq(world.server)).toBe(events);
    expect([laptop, phone].map((one) => listEvents(one.db, { limit: 5000 }))).toEqual(logs);
    for (const one of [laptop, phone]) {
      expect(listPending(one.db)).toEqual([]);
      expect(one.transport.sent.filter((text) => text.includes('"type":"op"'))).toEqual([]);
      expect(one.transport.sent.filter((text) => text.includes('"type":"hello"')).length).toBeLessThanOrEqual(2);
      expect(one.engine.getState()).toMatchObject({ status: 'live', pending: 0, held: 0, lastError: null });
    }
    expect(differences(world.server, laptop, phone)).toEqual([]);
  });

  test('a device that has gone keeps the time it was last heard from, and changes made around the times go through', async () => {
    const { world, laptop, phone, pass } = await clocked();
    phone.engine.stop();
    const gone = seen(world.server, phone.id);
    laptop.engine.run('captureThought', { text: 'check the bilge pump' });
    await pass(5 * 60_000);
    expect(seen(world.server, phone.id)).toBe(gone);
    expect(seen(laptop.db, phone.id)).toBe(gone);
    phone.engine.run('captureThought', { text: 'typed while away' });
    phone.engine.start();
    await world.converge([laptop, phone]);
    // Heard from again as it connects; the laptop is told at one of its next pings.
    await pass(90_000);
    expect(Date.parse(String(seen(laptop.db, phone.id)))).toBeGreaterThan(Date.parse(String(gone)));
    expect(differences(world.server, laptop, phone)).toEqual([]);
    for (const one of [laptop, phone]) {
      expect(one.fetches).toBe(1);
      expect(one.engine.getState()).toMatchObject({ pending: 0, lastError: null });
    }
  });

  test('revoking a device after its time has moved here fits on every copy', async () => {
    const { world, laptop, phone, pass } = await clocked();
    const tablet = world.device('tablet', 'phone');
    await pass(3 * 60_000);
    // It never connected: there is no time to tell, and it is on the list all the same.
    expect(seen(laptop.db, tablet.id)).toBeNull();
    revokeDevice(world.server, { actor: 'system' }, { device: phone.id });
    world.hub.flush();
    await quiet();
    expect(listDevices(laptop.db).find((one) => one.id === phone.id)?.revokedAt).toEqual(expect.any(String));
    expect(phone.engine.getState().status).toBe('signed-out');
    expect(laptop.engine.getState()).toMatchObject({ status: 'live', lastError: null });
    expect(laptop.fetches).toBe(1);
    expect(differences(world.server, laptop)).toEqual([]);
  });

  test('an agent on the desktop is told nothing of it', async () => {
    const { laptop, pass } = await clocked();
    const heard: Record<'user' | 'agent', FacadeOutbound[]> = { user: [], agent: [] };
    for (const viewer of ['user', 'agent'] as const) {
      const host = serveFacade({ engine: laptop.engine, db: laptop.db, viewer, ...(viewer === 'agent' ? { agent: 'claude' } : {}), post: (message) => heard[viewer].push(message) });
      cleanups.push(() => host.close());
    }
    await pass(3 * 60_000);
    expect(heard.user.filter((message) => message.kind === 'change').length).toBeGreaterThan(0);
    expect(heard.agent.filter((message) => message.kind === 'change')).toEqual([]);
  });
});

describe('against a server that knows nothing of it', () => {
  test('the question is asked once, is not answered, and everything works', async () => {
    const server = new TestServer();
    const phone = device(server, 'phone');
    const laptop = device(server, 'laptop', { kind: 'desktop' });
    cleanups.push(() => closeAll(server, [phone, laptop]));
    for (const one of [phone, laptop]) one.engine.start();
    await untilLive(phone);
    await untilLive(laptop);
    const before = seen(laptop.db, phone.id);
    phone.engine.run('captureThought', { text: 'oil the winch' });
    await settle(phone.transport, laptop.transport);
    phone.timers.advance(50_000);
    await settle(phone.transport, laptop.transport);
    const sent = (phone.transport.current?.sent ?? []) as { type: string }[];
    expect(sent.filter((message) => message.type === 'last-seen-wanted')).toHaveLength(1);
    // After the first messages of the connection, never as part of them: an older server refuses a hello it does not know.
    expect(sent[0]).toMatchObject({ type: 'hello' });
    expect(sent.findIndex((message) => message.type === 'last-seen-wanted')).toBeGreaterThan(0);
    expect(seen(laptop.db, phone.id)).toBe(before);
    for (const one of [phone, laptop]) {
      expect(one.engine.getState()).toMatchObject({ status: 'live', pending: 0, lastError: null });
      expect(one.notices.some((notice) => notice.lastSeen === true)).toBe(false);
    }
  });
});

describe('what a server says of it', () => {
  async function live(): Promise<{ server: TestServer; laptop: TestDevice; phone: string }> {
    const server = new TestServer();
    const phone = server.addDevice('phone').id;
    const laptop = device(server, 'laptop', { kind: 'desktop' });
    cleanups.push(() => closeAll(server, [laptop]));
    laptop.engine.start();
    await untilLive(laptop);
    return { server, laptop, phone };
  }
  const AT = '2026-03-04T10:00:00.000Z';

  test('a list that is malformed or too long is ignored whole, and the connection stays', async () => {
    const { laptop, phone } = await live();
    const link = laptop.transport.current;
    const rows = deviceRows(laptop.db);
    laptop.notices.length = 0;
    const good = { id: phone, at: AT };
    for (const devices of [
      undefined,
      null,
      'phone',
      {},
      [good, { id: phone }],
      [good, { id: 'phone', at: AT }],
      [{ id: phone, at: 'yesterday' }],
      [{ id: phone, at: 12 }],
      [{ id: phone, at: null }],
      [{ ...good, token_hash: 'f'.repeat(64) }],
      Array.from({ length: 1001 }, () => good),
    ]) {
      link?.sendToClient({ type: 'last-seen', devices });
      await settle(laptop.transport);
      expect(deviceRows(laptop.db)).toEqual(rows);
    }
    expect(laptop.transport.current).toBe(link);
    expect(link?.isEnded).toBe(false);
    expect(laptop.notices).toEqual([]);
    expect(laptop.engine.getState()).toMatchObject({ status: 'live', lastError: null });
    link?.sendToClient({ type: 'last-seen', devices: [good], more: 'from a later server' });
    await settle(laptop.transport);
    expect(seen(laptop.db, phone)).toBe(AT);
  });

  test('a device this copy does not know is passed over, and the same times again are no news', async () => {
    const { laptop, phone } = await live();
    const stranger = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
    laptop.notices.length = 0;
    const list = { type: 'last-seen', devices: [{ id: stranger, at: AT }, { id: phone, at: AT }] };
    laptop.transport.current?.sendToClient(list);
    laptop.transport.current?.sendToClient(list);
    await settle(laptop.transport);
    expect(seen(laptop.db, phone)).toBe(AT);
    expect(seen(laptop.db, stranger)).toBeUndefined();
    expect(laptop.notices).toHaveLength(1);
  });

  test('times that cannot be written are let go: the connection and the queue go on', async () => {
    const { server, laptop, phone } = await live();
    const exec = laptop.db.exec.bind(laptop.db);
    let full = true;
    laptop.db.exec = (sql) => {
      if (full && sql === 'COMMIT') throw new Error('database or disk is full');
      return exec(sql);
    };
    const before = seen(laptop.db, phone);
    laptop.transport.current?.sendToClient({ type: 'last-seen', devices: [{ id: phone, at: AT }] });
    await settle(laptop.transport);
    full = false;
    expect(laptop.db.isTransaction).toBe(false);
    expect(seen(laptop.db, phone)).toBe(before);
    laptop.engine.run('captureThought', { text: 'after the disk had room' });
    await settle(laptop.transport);
    expect(laptop.engine.getState()).toMatchObject({ status: 'live', pending: 0, lastError: null });
    expect(server.received).toHaveLength(1);
  });

  test('times taken while changes are queued leave the queue and its events as they are', async () => {
    const { laptop, phone } = await live();
    laptop.engine.stop();
    laptop.engine.run('captureThought', { text: 'typed offline' });
    const queue = listPending(laptop.db);
    const log = listEvents(laptop.db, { limit: 5000 });
    expect(takeLastSeen(laptop.db, [{ id: phone, at: AT }])).toBe(true);
    expect(listPending(laptop.db)).toEqual(queue);
    expect(listEvents(laptop.db, { limit: 5000 })).toEqual(log);
    laptop.engine.start();
    await untilLive(laptop);
    expect(laptop.engine.getState()).toMatchObject({ status: 'live', pending: 0, lastError: null });
    expect(laptop.fetches).toBe(1);
  });
});

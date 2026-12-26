import {
  RuleError,
  PROTOCOL_VERSION,
  createDevice,
  currentSchemaVersion,
  eventIdAt,
  fallbackTimeZone,
  findSyncOp,
  listKeptOperations,
  latestEventSeq,
  listDevices,
  listEvents,
  noteDeviceHeard,
  recordAfter,
  revokeDevice,
  runOperation,
  serverGate,
  ulid,
  type AtlasDb,
  type CommitMessage,
  type HelloMessage,
  type OpMessage,
  type ResultMessage,
  type ServerMessage,
  type WireEvent,
} from '@atlas/core';
import { UNKNOWN_ID } from '@atlas/core/fixtures';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createHarness, type Client, type Harness } from '../test/harness.js';
import { CLOSE, SyncHub, type SyncHubOptions } from './hub.js';
import { connectMemory, type MemoryClient } from './memory.js';

/**
 * The hub with in-memory connections, over the core's made-up fixture. The
 * app's own hub is used where an HTTP request must reach it; other tests make
 * a hub of their own with the options they need.
 */

let h: Harness;
const hubs: SyncHub[] = [];
beforeEach(() => {
  h = createHarness();
});
afterEach(async () => {
  for (const hub of hubs.splice(0)) hub.close();
  await h.app.close();
});

function makeHub(options: SyncHubOptions = {}): SyncHub {
  const hub = new SyncHub(h.db, options);
  hubs.push(hub);
  return hub;
}

/** `token` is no field of hello any more: where a test sends one, it is an unknown extra key. */
function hello(db: AtlasDb, lastSeq = 0, extra: Partial<HelloMessage> & { token?: string } = {}): HelloMessage {
  return { type: 'hello', protocol: PROTOCOL_VERSION, schemaVersion: currentSchemaVersion(db), lastSeq, ...extra };
}

function op(name: string, input: unknown, extra: Partial<OpMessage> = {}): OpMessage {
  // A base past the end of the log is cut down to it: a device that had seen everything.
  return { type: 'op', opId: ulid(), name, input, at: new Date().toISOString(), base: Number.MAX_SAFE_INTEGER, ...extra };
}

/** A device connected and caught up. */
async function connect(hub: SyncHub, client: Client, lastSeq = 0): Promise<MemoryClient> {
  const device = connectMemory(hub, { authorization: `Bearer ${client.token}` });
  device.send(hello(h.db, lastSeq));
  await device.waitFor((message) => message.type === 'caught-up');
  return device;
}

function commits(device: MemoryClient): WireEvent[] {
  return device.received.filter((message): message is CommitMessage => message.type === 'commit').flatMap((message) => message.events);
}

/**
 * Every commit a device received follows on from the one before: its
 * `after` is `from` for the first, then the last seq of the commit before,
 * and its events run on from there with no gap.
 */
function expectChained(device: MemoryClient, from: number): void {
  let previous = from;
  for (const message of device.received) {
    if (message.type !== 'commit') continue;
    expect(message.after).toBe(previous);
    expect(message.events.map((event) => event.seq)).toEqual(range(previous + 1, previous + message.events.length));
    previous = message.events.at(-1)?.seq ?? previous;
  }
}

function resultFor(device: MemoryClient, opId: string): Promise<ResultMessage> {
  return device.waitFor((message) => message.type === 'result' && message.opId === opId) as Promise<ResultMessage>;
}

/** Every seq from `from` to `to`, once each, in order. */
function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
}

describe('the handshake', () => {
  test('welcome carries the device, the newest seq, the versions, and the default time zone', async () => {
    const hub = h.app.syncHub;
    const device = await connect(hub, h.phone);
    expect(device.received[0]).toEqual({
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      schemaVersion: currentSchemaVersion(h.db),
      deviceId: h.phone.device.id,
      seq: latestEventSeq(h.db),
      timeZone: fallbackTimeZone(h.db),
    });
    expect(device.connection.state).toBe('live');
  });

  test('a token in hello is never read: with no header the connection is refused on attach and never held', async () => {
    const device = connectMemory(h.app.syncHub);
    // Refused before anything is sent to it, so it cannot sit and wait.
    expect(device.connection.state).toBe('closed');
    expect(h.app.syncHub.connectionCount).toBe(0);
    device.send(hello(h.db, 0, { token: h.phone.token }));
    expect(await device.closed()).toEqual({ code: CLOSE.policy, reason: 'unauthorized' });
    expect(device.received).toEqual([expect.objectContaining({ type: 'refused', code: 'unauthorized' })]);
  });

  test('a connection attached with its device, as the route does, needs no header and is welcomed', async () => {
    const device = connectMemory(h.app.syncHub, { device: h.phone.device });
    device.send(hello(h.db));
    expect(await device.waitFor((message) => message.type === 'welcome')).toMatchObject({ deviceId: h.phone.device.id });
    // Revoked between the opening request and hello: refused all the same.
    const late = connectMemory(h.app.syncHub, { device: h.desk2.device });
    revokeDevice(h.db, { actor: 'system' }, { device: h.desk2.device.id });
    late.send(hello(h.db));
    expect(await late.closed()).toEqual({ code: CLOSE.policy, reason: 'revoked' });
  });

  const refusals: [string, () => { authorization?: string; hello: Partial<HelloMessage> & { token?: string } }, string][] = [
    ['no token anywhere', () => ({ hello: {} }), 'unauthorized'],
    ['an unknown token', () => ({ authorization: `Bearer atlas_${ulid()}_${'x'.repeat(43)}`, hello: {} }), 'unauthorized'],
    ['a malformed header, even with a good token in hello', () => ({ authorization: 'Basic abc', hello: { token: h.user.token } }), 'unauthorized'],
    ['a good token in hello and no header', () => ({ hello: { token: h.user.token } }), 'unauthorized'],
    ['a bad header, before any version is looked at', () => ({ authorization: 'Bearer nope', hello: { protocol: 99 } }), 'unauthorized'],
    ['another protocol', () => ({ authorization: `Bearer ${h.user.token}`, hello: { protocol: PROTOCOL_VERSION + 1 } }), 'protocol'],
    [
      'another schema version',
      () => ({ authorization: `Bearer ${h.user.token}`, hello: { schemaVersion: currentSchemaVersion(h.db) + 1 } }),
      'upgrade-needed',
    ],
  ];
  for (const [name, setup, code] of refusals) {
    test(`refused, and closed: ${name}`, async () => {
      const { authorization, hello: extra } = setup();
      const device = connectMemory(h.app.syncHub, authorization === undefined ? {} : { authorization });
      device.send(hello(h.db, 0, extra));
      expect(await device.closed()).toEqual({ code: CLOSE.policy, reason: code });
      expect(device.received).toEqual([expect.objectContaining({ type: 'refused', code })]);
      expect(JSON.stringify(device.received)).not.toContain(h.user.token);
      expect(h.app.syncHub.connectionCount).toBe(0);
    });
  }

  test('a revoked device is refused as revoked, and only with its real token', async () => {
    revokeDevice(h.db, { actor: 'system' }, { device: h.phone.device.id });
    const device = connectMemory(h.app.syncHub, { authorization: `Bearer ${h.phone.token}` });
    device.send(hello(h.db));
    expect(await device.closed()).toEqual({ code: CLOSE.policy, reason: 'revoked' });
    // The revoked device's id with a wrong secret is just unauthorized: the id alone tells nothing.
    const forged = connectMemory(h.app.syncHub, { authorization: `Bearer ${h.phone.token.slice(0, -4)}AAAA` });
    forged.send(hello(h.db));
    expect(await forged.closed()).toEqual({ code: CLOSE.policy, reason: 'unauthorized' });
  });

  test('anything before hello is refused with protocol; a second hello too', async () => {
    const early = connectMemory(h.app.syncHub, { authorization: `Bearer ${h.user.token}` });
    early.send({ type: 'ping' });
    expect(await early.closed()).toEqual({ code: CLOSE.policy, reason: 'protocol' });
    const twice = await connect(h.app.syncHub, h.user);
    twice.send(hello(h.db));
    expect(await twice.closed()).toEqual({ code: CLOSE.policy, reason: 'protocol' });
  });

  test('a connection that never says hello, or goes silent, is closed', async () => {
    let now = Date.now();
    const hub = makeHub({ now: () => new Date(now), helloTimeoutMs: 1000, idleTimeoutMs: 5000 });
    const mute = connectMemory(hub, { authorization: `Bearer ${h.user.token}` });
    const talker = await connect(hub, h.phone);
    now += 2000;
    hub.tick();
    expect(await mute.closed()).toEqual({ code: CLOSE.policy, reason: 'no hello' });
    expect(talker.isClosed).toBe(false);
    talker.send({ type: 'ping' });
    await talker.waitFor((message) => message.type === 'pong');
    now += 6000;
    hub.tick();
    expect(await talker.closed()).toEqual({ code: CLOSE.goingAway, reason: 'idle' });
  });
});

describe('catch-up', () => {
  test('from zero: every event in order, no gaps, in bounded commits, then caught-up', async () => {
    const hub = makeHub({ commitBytes: 2000, pageSize: 7 });
    const device = await connect(hub, h.user);
    const latest = latestEventSeq(h.db);
    expect(latest).toBeGreaterThan(20);
    expect(commits(device).map((event) => event.seq)).toEqual(range(1, latest));
    const sizes = device.received.filter((message) => message.type === 'commit').map((message) => JSON.stringify(message).length);
    expect(sizes.length).toBeGreaterThan(5);
    // A single event larger than the bound goes alone; none here is.
    for (const size of sizes) expect(size).toBeLessThanOrEqual(2000);
    expect(device.received.at(-1)).toEqual({ type: 'caught-up', seq: latest });
    expect(device.received.map((message) => message.type).filter((type) => type !== 'commit')).toEqual(['welcome', 'caught-up']);
    expectChained(device, 0);
  });

  test('from the middle: only what comes after lastSeq', async () => {
    const latest = latestEventSeq(h.db);
    const device = await connect(h.app.syncHub, h.user, latest - 5);
    expect(commits(device).map((event) => event.seq)).toEqual(range(latest - 4, latest));
    expectChained(device, latest - 5);
    // What a device receives matches the stored log.
    const stored = listEvents(h.db, { afterSeq: latest - 5, limit: 10 });
    expect(commits(device).map((event) => [event.seq, event.id, event.op, event.entityId])).toEqual(
      stored.map((event) => [event.seq, event.id, event.op, event.entityId]),
    );
  });

  test('up to date: no commit at all', async () => {
    const device = await connect(h.app.syncHub, h.user, latestEventSeq(h.db));
    expect(device.received.map((message) => message.type)).toEqual(['welcome', 'caught-up']);
  });

  test('ahead of the server: the welcome says so, nothing asks for a snapshot, and the connection is closed', async () => {
    const device = connectMemory(h.app.syncHub, { authorization: `Bearer ${h.user.token}` });
    device.send(hello(h.db, latestEventSeq(h.db) + 10));
    expect(await device.closed()).toEqual({ code: CLOSE.normal, reason: 'ahead of this log' });
    expect(device.received).toEqual([expect.objectContaining({ type: 'welcome', ahead: true, seq: latestEventSeq(h.db) })]);
  });

  test('a device whose newest event is not this log\'s event of that number is told the same, though the log is longer', async () => {
    // The log lost its last writes and grew again past where the device stands: the same number, another event.
    const seq = latestEventSeq(h.db) - 2;
    const mine = listEvents(h.db, { afterSeq: seq - 1, limit: 1 })[0];
    expect(mine?.seq).toBe(seq);
    // The same number with this log's own event is a device of this log, and is served.
    const same = connectMemory(h.app.syncHub, { authorization: `Bearer ${h.phone.token}` });
    same.send(hello(h.db, seq, { last: { seq, id: String(mine?.id) } }));
    await same.waitFor((message) => message.type === 'caught-up');
    expect(same.received[0]).not.toHaveProperty('ahead');
    // Up to date, with this log's own newest event: served.
    const older = connectMemory(h.app.syncHub, { authorization: `Bearer ${h.desk2.token}` });
    older.send(hello(h.db, latestEventSeq(h.db), { last: { seq: latestEventSeq(h.db), id: String(listEvents(h.db, { afterSeq: latestEventSeq(h.db) - 1, limit: 1 })[0]?.id) } }));
    await older.waitFor((message) => message.type === 'caught-up');
    // Last, since from here the server takes no changes and serves nobody (docs/restore.md).
    const lost = connectMemory(h.app.syncHub, { authorization: `Bearer ${h.user.token}` });
    // It is asked to show it: the newest event both hold, and the one that follows it on the device.
    const theirs = ulid();
    lost.onMessage((message) => {
      if (message.type === 'digests-wanted') lost.send({ type: 'digests', after: message.after, afterId: eventIdAt(h.db, message.after), digests: [] });
      if (message.type !== 'record-wanted') return;
      const { events, ...rest } = recordAfter(h.db, message.after);
      lost.send({ type: 'record', ...rest, events: events.slice(0, 1).map((event) => ({ ...event, id: theirs })) });
    });
    lost.send(hello(h.db, seq, { last: { seq, id: theirs } }));
    expect(await lost.closed()).toEqual({ code: CLOSE.goingAway, reason: 'being restored' });
    expect(lost.received[0]).toMatchObject({ type: 'welcome', restore: 'checking', ahead: true });
    expect(serverGate(h.db).phase).toBe('behind');
  });

  test('waits while the socket is backed up', async () => {
    let buffered = 10 * 1024 * 1024;
    const hub = makeHub();
    const device = connectMemory(hub, { authorization: `Bearer ${h.user.token}`, bufferedAmount: () => buffered });
    device.send(hello(h.db));
    await device.waitFor((message) => message.type === 'welcome');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(device.received.map((message) => message.type)).toEqual(['welcome']);
    buffered = 0;
    await device.waitFor((message) => message.type === 'caught-up');
    expect(commits(device).map((event) => event.seq)).toEqual(range(1, latestEventSeq(h.db)));
  });

  test('a device still catching up gets live changes in order, after what came before them', async () => {
    // One event per page, so catch-up takes many turns while another device writes.
    const hub = makeHub({ pageSize: 1 });
    const writer = await connect(hub, h.phone, latestEventSeq(h.db));
    const reader = connectMemory(hub, { authorization: `Bearer ${h.user.token}` });
    reader.send(hello(h.db));
    await reader.waitFor((message) => message.type === 'welcome');
    const sent = [0, 1, 2, 3, 4].map((i) => op('captureThought', { text: `parked boat note ${i}` }));
    for (const message of sent) writer.send(message);
    await Promise.all(sent.map((message) => resultFor(writer, message.opId)));
    const caughtUp = await reader.waitFor((message) => message.type === 'caught-up');
    await new Promise((resolve) => setTimeout(resolve, 20));
    const latest = latestEventSeq(h.db);
    expect(commits(reader).map((event) => event.seq)).toEqual(range(1, latest));
    expect(caughtUp).toMatchObject({ seq: expect.any(Number) });
    // Live events after caught-up continue from where catch-up ended.
    const index = reader.received.indexOf(caughtUp);
    const before = reader.received.slice(0, index).filter((m): m is CommitMessage => m.type === 'commit').flatMap((m) => m.events);
    expect(before.at(-1)?.seq).toBe((caughtUp as { seq: number }).seq);
  });
});

describe('operations', () => {
  test("one device's operation reaches the other, and the sender gets its commit before its result", async () => {
    const hub = h.app.syncHub;
    const laptop = await connect(hub, h.user);
    const phone = await connect(hub, h.phone);
    const message = op('captureThought', { text: 'check the oar balance' });
    phone.send(message);
    const result = await resultFor(phone, message.opId);
    expect(result).toEqual({ type: 'result', opId: message.opId, outcome: 'applied' });

    const mine = (device: MemoryClient): WireEvent[] => commits(device).filter((event) => event.opId === message.opId);
    expect(mine(phone).map((event) => event.op)).toEqual(['thought.capture']);
    expect(mine(phone)[0]).toMatchObject({ actor: 'user', deviceId: h.phone.device.id, entity: 'thoughts', kind: 'insert' });
    const commitIndex = phone.received.findIndex((m) => m.type === 'commit' && m.events.some((event) => event.opId === message.opId));
    expect(commitIndex).toBeGreaterThan(-1);
    expect(commitIndex).toBeLessThan(phone.received.indexOf(result));

    await laptop.waitFor((m) => m.type === 'commit' && m.events.some((event) => event.opId === message.opId));
    expect(mine(laptop)).toEqual(mine(phone));
    // Only the sender is answered.
    expect(laptop.received.some((m) => m.type === 'result')).toBe(false);
  });

  test('live commits carry the right `after` across pages and split messages, with no gap', async () => {
    const hub = makeHub({ commitBytes: 1500, pageSize: 3 });
    const watcher = await connect(hub, h.phone);
    const writer = await connect(hub, h.user);
    const start = latestEventSeq(h.db);
    // Writes over HTTP reach this hub only at its next flush, so that flush sends several pages and split messages.
    for (let i = 0; i < 8; i++) await h.user.ok('POST', '/thoughts', { body: { text: `pick up the parcel ${i}` } });
    const sent = Array.from({ length: 4 }, (_, i) => op('captureThought', { text: `sort the shelf ${i}` }));
    for (const message of sent) writer.send(message);
    for (const message of sent) await resultFor(writer, message.opId);
    hub.flush();
    const latest = latestEventSeq(h.db);
    expect(latest - start).toBeGreaterThanOrEqual(12);
    await watcher.waitFor((m) => m.type === 'commit' && m.events.some((event) => event.seq === latest));
    for (const device of [watcher, writer]) {
      expectChained(device, 0);
      expect(commits(device).at(-1)?.seq).toBe(latest);
    }
  });

  test('a repeated operation id is answered from the record and writes nothing', async () => {
    const device = await connect(h.app.syncHub, h.phone);
    const message = op('captureThought', { text: 'buy deck soap' });
    device.send(message);
    await resultFor(device, message.opId);
    const seq = latestEventSeq(h.db);
    const from = device.received.length;
    device.send({ ...message, input: { text: 'something else entirely' } });
    const again = await device.waitFor((m) => m.type === 'result' && m.opId === message.opId, { from });
    expect(again).toEqual({ type: 'result', opId: message.opId, outcome: 'duplicate', recorded: 'applied' });
    expect(latestEventSeq(h.db)).toBe(seq);
  });

  test('a conflict is settled by the policy and says so', async () => {
    const device = await connect(h.app.syncHub, h.phone);
    // Renaming something trashed on another device still applies (U1); renaming something removed for good cannot.
    await h.user.ok('POST', `/nodes/${h.f.items.plumber}/trash`);
    await h.user.ok('POST', '/trash/empty', { body: { nodeIds: [h.f.items.plumber] } });
    const message = op('renameNode', { nodeId: h.f.items.plumber, title: 'Book the plumber for October' });
    device.send(message);
    const result = await resultFor(device, message.opId);
    expect(result).toMatchObject({ outcome: 'redirected', code: 'not_found' });
    // The typed title went to the Inbox, under the operation's id.
    expect(commits(device).filter((event) => event.opId === message.opId).map((event) => event.op)).toEqual(['thought.capture']);
  });

  test('an HTTP write reaches connected devices', async () => {
    const device = await connect(h.app.syncHub, h.phone);
    const made = await h.user.ok<{ thought: { id: string } }>('POST', '/thoughts', { body: { text: 'renew the mooring' } });
    const commit = (await device.waitFor(
      (m) => m.type === 'commit' && m.events.some((event) => event.entityId === made.thought.id),
    )) as CommitMessage;
    expect(commit.events.find((event) => event.entityId === made.thought.id)).toMatchObject({
      op: 'thought.capture',
      deviceId: h.user.device.id,
    });
  });

  test('a change another process made is noticed on the timer', async () => {
    const hub = makeHub();
    const device = await connect(hub, h.phone);
    // Written straight through core, as the command line does on the same file; nothing tells the hub.
    revokeDevice(h.db, { actor: 'system' }, { device: h.desk2.device.id });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(commits(device).some((event) => event.op === 'device.revoke')).toBe(false);
    hub.tick();
    await device.waitFor((m) => m.type === 'commit' && m.events.some((event) => event.op === 'device.revoke'));
  });

  test("a device's time is used unless it is in the future by the server's clock", async () => {
    const serverNow = new Date('2025-07-21T12:00:00.000Z');
    const hub = makeHub({ now: () => serverNow });
    const device = await connect(hub, h.phone);
    const future = op('captureThought', { text: 'from a fast clock' }, { at: '2099-01-01T00:00:00.000Z' });
    // Written before this device had seen anything: there is nothing to check its time against.
    const past = op('captureThought', { text: 'written offline' }, { at: '2025-07-20T08:30:00.000Z', base: 0 });
    device.send(future);
    device.send(past);
    await resultFor(device, past.opId);
    const at = (opId: string): string | undefined => commits(device).find((event) => event.opId === opId)?.at;
    expect(at(future.opId)).toBe(serverNow.toISOString());
    expect(at(past.opId)).toBe('2025-07-20T08:30:00.000Z');
  });

  test("a device's time earlier than what it had already seen is moved up to that", async () => {
    let serverNow = new Date('2025-07-21T12:00:00.000Z');
    const hub = makeHub({ now: () => serverNow });
    const device = await connect(hub, h.phone);
    const first = op('captureThought', { text: 'seen by the device' }, { at: '2025-07-21T12:00:00.000Z' });
    device.send(first);
    await resultFor(device, first.opId);
    const seen = latestEventSeq(h.db);
    serverNow = new Date('2025-07-21T12:05:00.000Z');
    // The device had applied `first`, which the server took in at noon, and says it wrote this years before.
    const slow = op('captureThought', { text: 'from a slow clock' }, { at: '2006-01-01T00:00:00.000Z', base: seen });
    // A time after what it had seen, and not in the future, is kept as it is.
    const fine = op('captureThought', { text: 'from a good clock' }, { at: '2025-07-21T12:03:00.000Z', base: seen });
    device.send(slow);
    device.send(fine);
    await resultFor(device, fine.opId);
    const at = (opId: string): string | undefined => commits(device).find((event) => event.opId === opId)?.at;
    expect(at(slow.opId)).toBe('2025-07-21T12:00:00.000Z');
    expect(at(fine.opId)).toBe('2025-07-21T12:03:00.000Z');
  });

  test('a device revoked while connected is cut off, on its next operation or on the timer', async () => {
    const hub = makeHub();
    const phone = await connect(hub, h.phone);
    const laptop = await connect(hub, h.user);
    revokeDevice(h.db, { actor: 'system' }, { device: h.phone.device.id });
    const message = op('captureThought', { text: 'should not land' });
    const seq = latestEventSeq(h.db);
    phone.send(message);
    expect(await phone.closed()).toEqual({ code: CLOSE.policy, reason: 'revoked' });
    expect(phone.received.at(-1)).toMatchObject({ type: 'refused', code: 'revoked' });
    expect(latestEventSeq(h.db)).toBe(seq);
    expect(laptop.isClosed).toBe(false);

    const desk = await connect(hub, h.desk2);
    revokeDevice(h.db, { actor: 'system' }, { device: h.desk2.device.id });
    hub.tick();
    expect(await desk.closed()).toEqual({ code: CLOSE.policy, reason: 'revoked' });
    expect(laptop.isClosed).toBe(false);
  });

  test('malformed messages are answered without a crash, are recorded, and close nothing', async () => {
    const hub = h.app.syncHub;
    const device = await connect(hub, h.desk2);
    const bystander = await connect(hub, h.phone);
    const unknown = op('launchRocket', {});
    const badInput = op('renameNode', { nodeId: 'not-an-id' });
    device.send('this is not json');
    device.send(JSON.stringify({ type: 'op', opId: 'nope' }));
    device.send(unknown);
    device.send(badInput);
    const badAgent = { ...op('captureThought', { text: 'x' }), agent: 'Not A Name' };
    const extraField = { ...op('captureThought', { text: 'x' }), surprise: true };
    device.send(JSON.stringify(badAgent));
    device.send(JSON.stringify(extraField));
    for (const id of [unknown.opId, badInput.opId, badAgent.opId, extraField.opId]) {
      expect(await resultFor(device, id)).toEqual({ type: 'result', opId: id, outcome: 'dropped', code: 'malformed' });
    }
    const resend = device.received.length;
    device.send(unknown);
    expect(await device.waitFor((m) => m.type === 'result' && m.opId === unknown.opId, { from: resend })).toEqual({
      type: 'result',
      opId: unknown.opId,
      outcome: 'duplicate',
      recorded: 'dropped',
      code: 'malformed',
    });
    const results = device.received.filter((m) => m.type === 'result');
    expect(results.filter((m) => m.type === 'result' && m.code === 'malformed')).toHaveLength(5);
    // Each is kept with whatever name and input it carried, since the device drops it on this answer.
    expect(findSyncOp(h.db, badInput.opId)).toMatchObject({ outcome: 'dropped', code: 'malformed', name: 'renameNode', input: { nodeId: 'not-an-id' } });
    expect(findSyncOp(h.db, unknown.opId)).toMatchObject({ code: 'malformed', name: 'launchRocket', input: {} });
    expect(findSyncOp(h.db, extraField.opId)).toMatchObject({ code: 'malformed', name: 'captureThought', input: { text: 'x' }, actor: 'user' });
    expect(findSyncOp(h.db, badAgent.opId)).toMatchObject({ code: 'malformed', name: 'captureThought', input: { text: 'x' } });
    device.send({ type: 'ping' });
    await device.waitFor((m) => m.type === 'pong');
    expect([device.isClosed, bystander.isClosed]).toEqual([false, false]);
  });

  test('an operation marked for an agent is refused from a phone, as over HTTP, and what it carried is kept', async () => {
    const phone = await connect(h.app.syncHub, h.phone);
    const seq = latestEventSeq(h.db);
    const message = op('captureThought', { text: 'from an agent' }, { agent: 'claude' });
    phone.send(message);
    expect(await resultFor(phone, message.opId)).toEqual({ type: 'result', opId: message.opId, outcome: 'dropped', code: 'forbidden' });
    // Nothing ran. The phone lets go of the operation on that answer, so the record keeps its name and input.
    expect(latestEventSeq(h.db)).toBe(seq);
    expect(findSyncOp(h.db, message.opId)).toMatchObject({
      deviceId: h.phone.device.id,
      actor: 'agent:claude',
      outcome: 'dropped',
      code: 'forbidden',
      name: 'captureThought',
      input: { text: 'from an agent' },
    });
    expect(listKeptOperations(h.db).map((kept) => [kept.opId, kept.code, kept.name])).toEqual([[message.opId, 'forbidden', 'captureThought']]);
    // Sent again, it is answered from the record and still does not run.
    const from = phone.received.length;
    phone.send(message);
    expect(await phone.waitFor((m) => m.type === 'result' && m.opId === message.opId, { from })).toEqual({
      type: 'result',
      opId: message.opId,
      outcome: 'duplicate',
      recorded: 'dropped',
      code: 'forbidden',
    });
    expect(latestEventSeq(h.db)).toBe(seq);
    // From the desktop it runs as the agent, recorded with the desktop's device and the agent as actor.
    const laptop = await connect(h.app.syncHub, h.user);
    const allowed = op('captureThought', { text: 'from an agent' }, { agent: 'claude' });
    laptop.send(allowed);
    expect(await resultFor(laptop, allowed.opId)).toMatchObject({ outcome: 'applied' });
    expect(commits(laptop).find((event) => event.opId === allowed.opId)).toMatchObject({ actor: 'agent:claude', deviceId: h.user.device.id });
    expect(findSyncOp(h.db, allowed.opId)).toMatchObject({ deviceId: h.user.device.id, actor: 'agent:claude', outcome: 'applied' });
  });

  test('an operation id that belongs to another device or actor is refused with conflict_id and writes nothing', async () => {
    const laptop = await connect(h.app.syncHub, h.user);
    const desk = await connect(h.app.syncHub, h.desk2);
    const users = op('renameNode', { nodeId: UNKNOWN_ID, title: 'Gone already' });
    laptop.send(users);
    expect(await resultFor(laptop, users.opId)).toMatchObject({ outcome: 'redirected' });
    const record = findSyncOp(h.db, users.opId);
    const seq = latestEventSeq(h.db);
    const refused = { type: 'result', opId: users.opId, outcome: 'dropped', code: 'conflict_id' };
    // The same device as an agent, and another device as the user: neither learns the recorded outcome.
    const asAgent = { ...op('captureThought', { text: 'probe' }, { agent: 'claude' }), opId: users.opId };
    laptop.send(asAgent);
    expect(await laptop.waitFor((m) => m.type === 'result' && m.opId === users.opId && m.outcome === 'dropped')).toEqual(refused);
    desk.send({ ...op('captureThought', { text: 'probe' }), opId: users.opId });
    expect(await resultFor(desk, users.opId)).toEqual(refused);
    expect(latestEventSeq(h.db)).toBe(seq);
    expect(findSyncOp(h.db, users.opId)).toEqual(record);
    // The device and actor that sent it get the record.
    const from = laptop.received.length;
    laptop.send(users);
    expect(await laptop.waitFor((m) => m.type === 'result' && m.opId === users.opId, { from })).toMatchObject({
      outcome: 'duplicate',
      recorded: 'redirected',
    });
  });

  test('an operation resent by a copy that was given to another device gets the answer recorded under the device it was', async () => {
    const laptop = await connect(h.app.syncHub, h.user);
    const desk = await connect(h.app.syncHub, h.desk2);
    // One that wrote events, and one that wrote none (it was redirected).
    const wrote = op('captureThought', { text: 'sent before the new token' });
    const wroteNothing = op('renameNode', { nodeId: UNKNOWN_ID, title: 'Gone already' });
    laptop.send(wrote);
    laptop.send(wroteNothing);
    expect(await resultFor(laptop, wrote.opId)).toMatchObject({ outcome: 'applied' });
    expect(await resultFor(laptop, wroteNothing.opId)).toMatchObject({ outcome: 'redirected' });
    const seq = latestEventSeq(h.db);
    const records = [findSyncOp(h.db, wrote.opId), findSyncOp(h.db, wroteNothing.opId)];
    // The answers were not heard; the copy was given to another device, and sends both again, naming the device it was.
    desk.send({ ...wrote, sentAs: [h.user.device.id] });
    expect(await resultFor(desk, wrote.opId)).toEqual({ type: 'result', opId: wrote.opId, outcome: 'duplicate', recorded: 'applied' });
    desk.send({ ...wroteNothing, sentAs: [h.user.device.id] });
    expect(await resultFor(desk, wroteNothing.opId)).toMatchObject({ outcome: 'duplicate', recorded: 'redirected' });
    // Nothing ran twice, and the records still name the device that sent them first.
    expect(latestEventSeq(h.db)).toBe(seq);
    expect([findSyncOp(h.db, wrote.opId), findSyncOp(h.db, wroteNothing.opId)]).toEqual(records);
  });

  test('naming an earlier device does not hide an id that another writer used', async () => {
    const laptop = await connect(h.app.syncHub, h.user);
    const desk = await connect(h.app.syncHub, h.desk2);
    const phone = await connect(h.app.syncHub, h.phone);
    const users = op('captureThought', { text: 'the laptop’s own' });
    laptop.send(users);
    expect(await resultFor(laptop, users.opId)).toMatchObject({ outcome: 'applied' });
    const seq = latestEventSeq(h.db);
    const refused = { type: 'result', opId: users.opId, outcome: 'dropped', code: 'conflict_id' };
    // The desk has never been the phone: naming a device that is not the one on record changes nothing.
    desk.send({ ...op('captureThought', { text: 'another thought with the same id' }), opId: users.opId, sentAs: [h.phone.device.id] });
    expect(await resultFor(desk, users.opId)).toEqual(refused);
    // Without the name, as before.
    phone.send({ ...op('captureThought', { text: 'another thought with the same id' }), opId: users.opId });
    expect(await resultFor(phone, users.opId)).toEqual(refused);
    // An agent's operation is not the user's, whoever sent it first.
    desk.send({ ...op('captureThought', { text: 'probe' }, { agent: 'claude' }), opId: users.opId, sentAs: [h.user.device.id] });
    expect(await resultFor(desk, users.opId)).toEqual(refused);
    expect(latestEventSeq(h.db)).toBe(seq);
  });

  test('events without a record, written as the device a copy was before, are recorded under that device for the copy that moved', async () => {
    const opId = ulid();
    runOperation(h.db, { actor: 'user', deviceId: h.user.device.id, opId }, 'captureThought', { text: 'written before the crash and the new token' });
    const seq = latestEventSeq(h.db);
    const desk = await connect(h.app.syncHub, h.desk2);
    desk.send({ ...op('captureThought', { text: 'written before the crash and the new token' }), opId, sentAs: [h.user.device.id] });
    expect(await resultFor(desk, opId)).toEqual({ type: 'result', opId, outcome: 'duplicate', recorded: 'applied' });
    expect(findSyncOp(h.db, opId)).toMatchObject({ deviceId: h.user.device.id, actor: 'user', outcome: 'applied' });
    expect(latestEventSeq(h.db)).toBe(seq);
  });

  test('an operation whose events exist without a record is recorded only for the device and actor that wrote them', async () => {
    // The server stopped between running an operation and recording it: its events are in the log, its record is not.
    const opId = ulid();
    runOperation(h.db, { actor: 'user', deviceId: h.user.device.id, opId }, 'captureThought', { text: 'written before the crash' });
    const seq = latestEventSeq(h.db);
    const laptop = await connect(h.app.syncHub, h.user);
    const phone = await connect(h.app.syncHub, h.phone);
    const refused = { type: 'result', opId, outcome: 'dropped', code: 'conflict_id' };
    phone.send({ ...op('captureThought', { text: 'probe' }), opId });
    expect(await resultFor(phone, opId)).toEqual(refused);
    laptop.send({ ...op('captureThought', { text: 'probe' }, { agent: 'claude' }), opId });
    expect(await resultFor(laptop, opId)).toEqual(refused);
    expect(findSyncOp(h.db, opId)).toBeNull();
    const from = laptop.received.length;
    laptop.send({ ...op('captureThought', { text: 'written before the crash' }), opId });
    expect(await laptop.waitFor((m) => m.type === 'result' && m.opId === opId, { from })).toEqual({
      type: 'result',
      opId,
      outcome: 'duplicate',
      recorded: 'applied',
    });
    expect(findSyncOp(h.db, opId)).toMatchObject({ deviceId: h.user.device.id, actor: 'user', outcome: 'applied' });
    expect(latestEventSeq(h.db)).toBe(seq);
  });

  test('an unexpected error closes the socket without an answer, so the device keeps the operation and tries again', async () => {
    const failing = { on: true };
    const db = h.db;
    // A database that fails on writing a thought, as a full disk would.
    const flaky: AtlasDb = {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        if (failing.on && sql.startsWith('INSERT INTO thoughts')) throw new Error('disk I/O error');
        return db.prepare(sql);
      },
      get isTransaction() {
        return db.isTransaction;
      },
      close: () => db.close(),
    };
    const logged: { level: string; message: string; details: unknown }[] = [];
    const hub = new SyncHub(flaky, { log: (level, message, details) => logged.push({ level, message, details }) });
    hubs.push(hub);
    const open = async (): Promise<MemoryClient> => {
      const device = connectMemory(hub, { authorization: `Bearer ${h.phone.token}` });
      device.send(hello(db, latestEventSeq(db)));
      await device.waitFor((m) => m.type === 'caught-up');
      return device;
    };
    const seq = latestEventSeq(db);
    const broken = op('captureThought', { text: 'the mooring is berth 3' });
    let device = await open();
    device.send(broken);
    expect(await device.closed()).toEqual({ code: CLOSE.internal, reason: 'internal error' });
    expect(device.received.some((m) => m.type === 'result')).toBe(false);
    expect(findSyncOp(db, broken.opId)).toBeNull();
    // The fault passes; the device reconnects and sends its queue again.
    failing.on = false;
    device = await open();
    device.send(broken);
    expect(await resultFor(device, broken.opId)).toMatchObject({ outcome: 'applied' });
    expect(latestEventSeq(db)).toBeGreaterThan(seq);
    expect(logged[0]).toMatchObject({ level: 'error', message: 'sync: an operation failed; closing so the device tries again' });
    expect(JSON.stringify(logged)).not.toContain(h.phone.token);
    expect(JSON.stringify(logged)).not.toContain('berth 3');
  });

  test('a rule error the policy itself broke on is answered as dropped and recorded with what was typed', async () => {
    const db = h.db;
    // The policy answers every conflict itself. Here its own write of the Inbox thought is refused, so the refusal escapes it.
    const refusing: AtlasDb = {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        if (sql.startsWith('INSERT INTO thoughts')) throw new RuleError('is_trashed', 'A made-up refusal.');
        return db.prepare(sql);
      },
      get isTransaction() {
        return db.isTransaction;
      },
      close: () => db.close(),
    };
    const logged: { level: string; message: string; details: unknown }[] = [];
    const hub = new SyncHub(refusing, { log: (level, message, details) => logged.push({ level, message, details }) });
    hubs.push(hub);
    const device = connectMemory(hub, { authorization: `Bearer ${h.phone.token}` });
    device.send(hello(db, latestEventSeq(db)));
    await device.waitFor((m) => m.type === 'caught-up');
    const seq = latestEventSeq(db);
    const typed = op('captureThought', { text: 'the mooring is berth 3' });
    device.send(typed);
    expect(await resultFor(device, typed.opId)).toEqual({ type: 'result', opId: typed.opId, outcome: 'dropped', code: 'is_trashed' });
    expect(device.isClosed).toBe(false);
    expect(latestEventSeq(db)).toBe(seq);
    // The device lets go of it on that answer, so the server holds what it carried, for the user to read.
    expect(listKeptOperations(db)).toMatchObject([
      { opId: typed.opId, code: 'is_trashed', name: 'captureThought', input: { text: 'the mooring is berth 3' }, actor: 'user' },
    ]);
    expect(logged).toMatchObject([{ level: 'warn', message: 'sync: the conflict policy threw a rule error' }]);
    expect(JSON.stringify(logged)).not.toContain('berth 3');
    // Sent again, it is answered from the record and not run.
    device.send(typed);
    await device.waitFor((m) => m.type === 'result' && m.opId === typed.opId && m !== device.received.find((first) => first.type === 'result'));
    expect(latestEventSeq(db)).toBe(seq);
  });

  test('an operation that fails every time is given up after five tries, recorded with its input, and answered', async () => {
    const db = h.db;
    const flaky: AtlasDb = {
      exec: (sql) => db.exec(sql),
      prepare: (sql) => {
        if (sql.startsWith('INSERT INTO thoughts')) throw new Error('disk I/O error');
        return db.prepare(sql);
      },
      get isTransaction() {
        return db.isTransaction;
      },
      close: () => db.close(),
    };
    const logged: { level: string; message: string }[] = [];
    const hub = new SyncHub(flaky, { log: (level, message) => logged.push({ level, message }) });
    hubs.push(hub);
    const broken = op('captureThought', { text: 'the mooring is berth 3' });
    for (let attempt = 1; attempt <= 5; attempt++) {
      const device = connectMemory(hub, { authorization: `Bearer ${h.phone.token}` });
      device.send(hello(db, latestEventSeq(db)));
      await device.waitFor((m) => m.type === 'caught-up');
      device.send(broken);
      if (attempt < 5) {
        expect(await device.closed()).toMatchObject({ code: CLOSE.internal });
        expect(findSyncOp(db, broken.opId)).toBeNull();
        continue;
      }
      expect(await resultFor(device, broken.opId)).toEqual({ type: 'result', opId: broken.opId, outcome: 'dropped', code: 'internal' });
      expect(device.isClosed).toBe(false);
    }
    expect(findSyncOp(db, broken.opId)).toMatchObject({
      deviceId: h.phone.device.id,
      actor: 'user',
      outcome: 'dropped',
      code: 'internal',
      name: 'captureThought',
      input: { text: 'the mooring is berth 3' },
    });
    expect(logged.at(-1)).toEqual({ level: 'error', message: 'sync: an operation failed every time; recorded as dropped with its input' });
  });

  test.each(['sync', 'http'] as const)('a device revoked while another device writes receives nothing after the revocation (%s)', async (write) => {
    const hub = write === 'sync' ? makeHub() : h.app.syncHub;
    const phone = await connect(hub, h.phone);
    const laptop = await connect(hub, h.user);
    const revokedAt = latestEventSeq(h.db) + 1;
    // Revoked at the command line: nothing tells the hub, and its timer has not run.
    revokeDevice(h.db, { actor: 'system' }, { device: h.phone.device.id });
    if (write === 'sync') {
      const message = op('captureThought', { text: 'written after the phone was revoked' });
      laptop.send(message);
      await resultFor(laptop, message.opId);
    } else {
      await h.user.ok('POST', '/thoughts', { body: { text: 'written after the phone was revoked' } });
    }
    expect(await phone.closed()).toEqual({ code: CLOSE.policy, reason: 'revoked' });
    expect(commits(phone).filter((event) => event.seq >= revokedAt)).toEqual([]);
    expect(phone.received.at(-1)).toMatchObject({ type: 'refused', code: 'revoked' });
  });

  test('a device revoked mid catch-up gets no page after the revocation', async () => {
    const hub = makeHub({ pageSize: 1 });
    const revokedAt = latestEventSeq(h.db) + 1;
    const phone = connectMemory(hub, { authorization: `Bearer ${h.phone.token}` });
    phone.send(hello(h.db));
    await phone.waitFor((m) => m.type === 'welcome');
    revokeDevice(h.db, { actor: 'system' }, { device: h.phone.device.id });
    expect(await phone.closed()).toEqual({ code: CLOSE.policy, reason: 'revoked' });
    const seqs = commits(phone).map((event) => event.seq);
    expect(seqs.length).toBeGreaterThan(0);
    expect(seqs.length).toBeLessThan(revokedAt - 1);
    expect(seqs.filter((seq) => seq >= revokedAt)).toEqual([]);
    expect(phone.received.some((m) => m.type === 'caught-up')).toBe(false);
  });

  test('a page that holds a revocation cuts the revoked device off before that page is sent to it', async () => {
    const hub = makeHub();
    const latest = latestEventSeq(h.db);
    // The laptop's socket: while it is being sent a commit, the phone is revoked by another process,
    // after this flush already looked for revoked devices.
    let revokeOnNextCommit = false;
    const laptop = hub.attach(
      {
        send(text) {
          if (!revokeOnNextCommit || !text.startsWith('{"type":"commit"')) return;
          revokeOnNextCommit = false;
          revokeDevice(h.db, { actor: 'system' }, { device: h.phone.device.id });
        },
        close: () => undefined,
      },
      { authorization: `Bearer ${h.user.token}` },
    );
    laptop.receive(JSON.stringify(hello(h.db, latest)));
    const phone = await connect(hub, h.phone, latest);
    // Written without telling the hub, as the command line would.
    runOperation(h.db, { actor: 'user', deviceId: h.user.device.id }, 'captureThought', { text: 'noted at the shop' });
    revokeOnNextCommit = true;
    hub.flush();
    expect(await phone.closed()).toEqual({ code: CLOSE.policy, reason: 'revoked' });
    const revokedAt = listEvents(h.db, { entity: 'devices', limit: 5000 }).at(-1)?.seq ?? 0;
    expect(revokedAt).toBeGreaterThan(latest);
    expect(commits(phone).filter((event) => event.seq >= revokedAt)).toEqual([]);
  });

  test('one connection failing to send does not stall the others', async () => {
    const hub = makeHub();
    let broken = false;
    const bad = connectMemory(hub, {
      authorization: `Bearer ${h.desk2.token}`,
      bufferedAmount: () => {
        if (broken) throw new Error('socket in a bad state');
        return 0;
      },
    });
    bad.send(hello(h.db, latestEventSeq(h.db)));
    await bad.waitFor((m) => m.type === 'caught-up');
    const good = await connect(hub, h.phone, latestEventSeq(h.db));
    broken = true;
    const made = await h.user.ok<{ thought: { id: string } }>('POST', '/thoughts', { body: { text: 'varnish refresh reminder' } });
    hub.flush();
    await good.waitFor((m) => m.type === 'commit' && m.events.some((event) => event.entityId === made.thought.id));
    expect(await bad.closed()).toEqual({ code: CLOSE.internal, reason: 'internal error' });
  });

  test('a dropped malformed operation is logged with its name and id, never its input', async () => {
    const logged: { level: string; message: string; details: unknown }[] = [];
    const hub = makeHub({ log: (level, message, details) => logged.push({ level, message, details }) });
    const device = await connect(hub, h.phone);
    const bad = op('renameNode', { nodeId: 'not-an-id', title: 'secret-ish words' });
    device.send(bad);
    await resultFor(device, bad.opId);
    expect(logged).toEqual([
      {
        level: 'warn',
        message: 'sync: dropped a malformed operation',
        details: { name: 'renameNode', opId: bad.opId, deviceId: h.phone.device.id },
      },
    ]);
    expect(JSON.stringify(logged)).not.toContain('secret-ish');
  });
});

describe('limits', () => {
  test('a message over the size limit closes that connection only', async () => {
    const hub = makeHub({ maxMessageBytes: 200 });
    const big = await connect(hub, h.user);
    const other = await connect(hub, h.phone);
    big.send(op('captureThought', { text: 'x'.repeat(500) }));
    expect(await big.closed()).toEqual({ code: CLOSE.tooBig, reason: 'message too big' });
    other.send({ type: 'ping' });
    await other.waitFor((m) => m.type === 'pong');
  });

  test('operations beyond the burst wait their turn, in order', async () => {
    const hub = makeHub({ opsPerSecond: 100, opBurst: 2 });
    const device = await connect(hub, h.phone);
    const sent = [0, 1, 2, 3, 4, 5].map((i) => op('captureThought', { text: `queued thought ${i}` }));
    for (const message of sent) device.send(message);
    await resultFor(device, sent[5]?.opId ?? '');
    const order = device.received.filter((m): m is ResultMessage => m.type === 'result').map((m) => m.opId);
    expect(order).toEqual(sent.map((message) => message.opId));
  });

  test('a connection that floods past its queue is closed', async () => {
    const hub = makeHub({ opsPerSecond: 1, opBurst: 1, maxQueuedMessages: 3 });
    const device = await connect(hub, h.phone);
    const other = await connect(hub, h.user);
    for (let i = 0; i < 10; i++) device.send(op('captureThought', { text: `flood ${i}` }));
    expect(await device.closed()).toEqual({ code: CLOSE.policy, reason: 'too many messages' });
    expect(other.isClosed).toBe(false);
  });

  test('pings count against the rate like operations', async () => {
    const hub = makeHub({ opsPerSecond: 1, opBurst: 2, maxQueuedMessages: 5 });
    const device = await connect(hub, h.phone);
    for (let i = 0; i < 20; i++) device.send({ type: 'ping' });
    expect(await device.closed()).toEqual({ code: CLOSE.policy, reason: 'too many messages' });
    expect(device.received.filter((m) => m.type === 'pong').length).toBeLessThanOrEqual(2);
  });

  test('the messages waiting on a connection are bounded in bytes as well as in number', async () => {
    const hub = makeHub({ opsPerSecond: 1, opBurst: 1, maxQueuedBytes: 1000 });
    const device = await connect(hub, h.phone);
    for (let i = 0; i < 6; i++) device.send(op('captureThought', { text: `${i} ${'z'.repeat(300)}` }));
    expect(await device.closed()).toEqual({ code: CLOSE.policy, reason: 'too many messages' });
  });

  test('a device holds at most its share of connections; a new one closes the oldest', async () => {
    const hub = makeHub({ maxConnectionsPerDevice: 2 });
    const first = await connect(hub, h.phone);
    const second = await connect(hub, h.phone);
    const laptop = await connect(hub, h.user);
    const third = await connect(hub, h.phone);
    expect(await first.closed()).toEqual({ code: CLOSE.policy, reason: 'too many connections' });
    expect([second.isClosed, third.isClosed, laptop.isClosed]).toEqual([false, false, false]);
  });

  test('silent sockets cannot shut a device out: those with no token are never held, and a device\'s own count against it alone', async () => {
    const hub = makeHub({ maxConnectionsPerDevice: 2 });
    // Any number of sockets with no token or a wrong one: none is kept waiting for hello.
    const anonymous = Array.from({ length: 50 }, (_, i) => connectMemory(hub, i % 2 === 0 ? {} : { authorization: 'Bearer nope' }));
    expect(hub.connectionCount).toBe(0);
    expect((await Promise.all(anonymous.map((client) => client.closed()))).every((closed) => closed.reason === 'unauthorized')).toBe(true);
    // One device holding silent sockets uses up its own connections, oldest first, and nobody else's.
    const quiet = Array.from({ length: 5 }, () => connectMemory(hub, { authorization: `Bearer ${h.phone.token}` }));
    expect(hub.connectionCount).toBe(2);
    expect(quiet.map((client) => client.connection.state)).toEqual(['closed', 'closed', 'closed', 'hello', 'hello']);
    const laptop = await connect(hub, h.user);
    expect(laptop.isClosed).toBe(false);
    expect(hub.connectionCount).toBe(3);
  });

  test('a refused operation\'s input is kept whole, exactly as sent, however long', async () => {
    const hub = makeHub();
    const device = await connect(hub, h.phone);
    const lines = Array.from({ length: 12_000 }, (_, i) => `line ${i} of a made-up note "quoted"`).join('\n');
    // Refused by its schema (not an id). About 450,000 characters, with one long line and a deep value too.
    const input = { nodeId: 'not-an-id', title: lines, extra: { deep: ['x'.repeat(50_000), { about: ulid() }] } };
    const big = op('renameNode', input);
    device.send(big);
    expect(await resultFor(device, big.opId)).toMatchObject({ outcome: 'dropped', code: 'malformed' });
    expect(listKeptOperations(h.db).find((entry) => entry.opId === big.opId)?.input).toEqual(input);
  });

  test('a device cannot fill the disk with refused operations: once its share is used up, only their sizes are kept', async () => {
    let now = Date.parse('2025-08-10T10:00:00Z');
    const logged: { level: string; message: string; details: unknown }[] = [];
    const hub = makeHub({
      now: () => new Date(now),
      keptCharsPerDevice: 150_000,
      keptWindowMs: 60_000,
      log: (level, message, details) => logged.push({ level, message, details }),
    });
    const device = await connect(hub, h.phone);
    const mine = (): unknown[] =>
      listKeptOperations(h.db, { limit: 1000 })
        .filter((entry) => entry.device.id === h.phone.device.id)
        .map((entry) => entry.input);
    const send = async (title: string): Promise<unknown> => {
      const message = op('renameNode', { nodeId: 'not-an-id', title });
      device.send(message);
      expect(await resultFor(device, message.opId)).toMatchObject({ outcome: 'dropped', code: 'malformed' });
      const kept = listKeptOperations(h.db, { limit: 1000 }).find((entry) => entry.opId === message.opId);
      expect(kept?.name).toBe('renameNode');
      return kept?.input;
    };
    const filler = 'made-up filler\n'.repeat(4000);
    const size = JSON.stringify({ nodeId: 'not-an-id', title: filler }).length;
    // 60,000 characters each: two fit in the share, whole; the third does not, and nothing of it is kept.
    expect(await send(filler)).toEqual({ nodeId: 'not-an-id', title: filler });
    expect(await send(filler)).toEqual({ nodeId: 'not-an-id', title: filler });
    const marker = { notKeptByServer: { chars: size, why: 'This device is over what the server keeps of refused operations for now.' } };
    expect(await send(filler)).toEqual(marker);
    for (let i = 0; i < 20; i++) await send(filler);
    // The share stays used up for the rest of the hour, for a small input too. The marker holds a size and no text.
    const small = await send('a made-up secret typed after the share was used up');
    expect(small).toEqual({ notKeptByServer: { chars: expect.any(Number) as number, why: marker.notKeptByServer.why } });
    // Kept operations made in the same instant come in the order of their random ids, so sort them by what they hold.
    const isMarker = (input: unknown): boolean => typeof input === 'object' && input !== null && 'notKeptByServer' in input;
    expect(mine().filter((input) => !isMarker(input))).toHaveLength(2);
    expect(JSON.stringify(mine().filter(isMarker))).not.toMatch(/filler|secret/);
    expect(JSON.stringify(mine()).length).toBeLessThan(2 * size + 30 * 200);
    expect(logged.filter((entry) => entry.message.includes('over what is kept'))).toHaveLength(1);
    expect(JSON.stringify(logged)).not.toMatch(/filler|secret/);
    // Another device is not held to this one's share.
    const laptop = await connect(hub, h.user);
    const other = op('renameNode', { nodeId: 'not-an-id', title: 'typed on the laptop' });
    laptop.send(other);
    await resultFor(laptop, other.opId);
    expect(listKeptOperations(h.db, { limit: 1000 }).find((entry) => entry.opId === other.opId)?.input).toEqual({ nodeId: 'not-an-id', title: 'typed on the laptop' });
    // The next window starts a new share.
    now += 61_000;
    expect(await send('typed in the next hour')).toEqual({ nodeId: 'not-an-id', title: 'typed in the next hour' });
  });

  test('ping is answered with pong', async () => {
    const device = await connect(h.app.syncHub, h.user);
    device.send({ type: 'ping' });
    expect(await device.waitFor((m: ServerMessage) => m.type === 'pong')).toEqual({ type: 'pong' });
  });

  test('a message that is no message of the protocol and names no operation is ignored, whatever its type', async () => {
    // An app may ask a newer server something this one does not know. It goes on as with any other server.
    const device = await connect(h.app.syncHub, h.user, latestEventSeq(h.db));
    device.send('{"type":"something-newer","with":["fields"]}');
    device.send({ type: 'ping' });
    await device.waitFor((message) => message.type === 'pong');
    expect(device.received.map((message) => message.type)).toEqual(['welcome', 'caught-up', 'pong']);
    expect(device.isClosed).toBe(false);
  });

  test('closing the hub closes every connection and turns new ones away', async () => {
    const hub = makeHub();
    const device = await connect(hub, h.user);
    hub.close();
    expect(await device.closed()).toEqual({ code: CLOSE.goingAway, reason: 'server closing' });
    const late = connectMemory(hub, { authorization: `Bearer ${h.user.token}` });
    expect(await late.closed()).toEqual({ code: CLOSE.goingAway, reason: 'server closing' });
    expect(hub.connectionCount).toBe(0);
  });
});

describe('when the devices were last heard from', () => {
  const START = Date.parse('2030-01-02T10:00:00.000Z');
  let time = START;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const seen = (client: Client): string | null | undefined => listDevices(h.db).find((device) => device.id === client.device.id)?.lastSeenAt;
  const hubAt = (): SyncHub => {
    time = START;
    return makeHub({ now: () => new Date(time) });
  };
  /** Sends a ping and waits for its answer, and for what follows it. */
  const ping = async (device: MemoryClient): Promise<void> => {
    const from = device.received.length;
    device.send({ type: 'ping' });
    await device.waitFor((message) => message.type === 'pong', { from });
    await new Promise((resolve) => setImmediate(resolve));
  };
  const lists = (device: MemoryClient): unknown[] => device.received.filter((message) => message.type === 'last-seen').map((message) => (message as { devices: unknown }).devices);

  test('any message on an open socket counts, written at most once a minute', async () => {
    const hub = hubAt();
    const events = latestEventSeq(h.db);
    const device = await connect(hub, h.phone, events);
    expect(seen(h.phone)).toBe(iso(START));
    time = START + 59_000;
    await ping(device);
    expect(seen(h.phone)).toBe(iso(START));
    time = START + 60_000;
    await ping(device);
    expect(seen(h.phone)).toBe(iso(START + 60_000));
    time = START + 3 * 60_000;
    device.send('not a message at all');
    await ping(device);
    expect(seen(h.phone)).toBe(iso(START + 3 * 60_000));
    time = START + 5 * 60_000;
    const message = op('captureThought', { text: 'look at the rudder' });
    device.send(message);
    await resultFor(device, message.opId);
    expect(seen(h.phone)).toBe(iso(START + 5 * 60_000));
    // The operation's own event, and none for the times.
    expect(listEvents(h.db, { afterSeq: events, limit: 100 }).map((event) => event.op)).toEqual(['thought.capture']);
    // A device that said nothing was not heard from.
    expect(seen(h.desk2)).toBeNull();
  });

  test('a time that cannot be written costs the connection nothing', async () => {
    const hub = hubAt();
    const device = await connect(hub, h.phone, latestEventSeq(h.db));
    h.db.exec(`CREATE TRIGGER full BEFORE UPDATE OF last_seen_at ON devices BEGIN SELECT RAISE(ABORT, 'full'); END`);
    time = START + 2 * 60_000;
    await ping(device);
    h.db.exec('DROP TRIGGER full');
    expect(seen(h.phone)).toBe(iso(START));
    time += 60_000;
    await ping(device);
    expect(seen(h.phone)).toBe(iso(time));
    expect(device.isClosed).toBe(false);
  });

  test('a device that does not ask is sent nothing of it, however long it stays', async () => {
    const hub = hubAt();
    const old = await connect(hub, h.phone, latestEventSeq(h.db));
    const other = await connect(hub, h.user, latestEventSeq(h.db));
    for (let i = 0; i < 6; i++) {
      time += 60_000;
      await ping(old);
      await ping(other);
    }
    expect(new Set(old.received.map((message) => message.type))).toEqual(new Set(['welcome', 'caught-up', 'pong']));
  });

  test('one that asks is sent id and time of every device heard from, then only what moved, at most once a minute', async () => {
    const hub = hubAt();
    const laptop = await connect(hub, h.user, latestEventSeq(h.db));
    const phone = await connect(hub, h.phone, latestEventSeq(h.db));
    laptop.send({ type: 'last-seen-wanted' });
    const first = await laptop.waitFor((message) => message.type === 'last-seen');
    const known = (first as { devices: { id: string }[] }).devices;
    // `loft` was never heard from, so there is no time to tell.
    expect([...known].sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual([h.user, h.phone].map((client) => ({ id: client.device.id, at: iso(START) })).sort((a, b) => (a.id < b.id ? -1 : 1)));
    expect(JSON.stringify(first)).not.toMatch(/hash|token|laptop|pocket/);
    // Nothing moved: nothing is sent, asked again or not.
    time = START + 30_000;
    laptop.send({ type: 'last-seen-wanted' });
    await ping(laptop);
    expect(lists(laptop)).toHaveLength(1);
    // The laptop's own time moves as it speaks, and the phone's a little later.
    time = START + 60_000;
    await ping(laptop);
    expect(lists(laptop).slice(1)).toEqual([[{ id: h.user.device.id, at: iso(START + 60_000) }]]);
    time = START + 70_000;
    await ping(phone);
    time = START + 90_000;
    await ping(laptop);
    expect(lists(laptop)).toHaveLength(2);
    time = START + 120_000;
    await ping(laptop);
    expect(lists(laptop)).toHaveLength(3);
    expect(lists(laptop)[2]).toHaveLength(2);
    expect(lists(laptop)[2]).toEqual(expect.arrayContaining([
      { id: h.phone.device.id, at: iso(START + 70_000) },
      { id: h.user.device.id, at: iso(START + 120_000) },
    ]));
    // The phone never asked.
    expect(lists(phone)).toEqual([]);
  });

  test('a device that has just been added is in the log a connection is sent before its time is', async () => {
    const hub = hubAt();
    const laptop = await connect(hub, h.user, latestEventSeq(h.db));
    laptop.send({ type: 'last-seen-wanted' });
    await laptop.waitFor((message) => message.type === 'last-seen');
    // Added by the command line, in another process: the hub was not told.
    const added = createDevice(h.db, { actor: 'system' }, { name: 'tablet', kind: 'phone' });
    time += 60_000;
    noteDeviceHeard(h.db, added.device.id, new Date(time));
    await ping(laptop);
    const commit = laptop.received.findIndex((message) => message.type === 'commit' && message.events.some((event) => event.entityId === added.device.id));
    const told = laptop.received.findIndex((message) => message.type === 'last-seen' && JSON.stringify(message).includes(added.device.id));
    expect(commit).toBeGreaterThan(-1);
    expect(told).toBeGreaterThan(commit);
  });
});

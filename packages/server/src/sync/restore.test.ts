import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import {
  PROTOCOL_VERSION,
  classifyDeviceToken,
  closeDatabase,
  createDevice,
  currentSchemaVersion,
  digestWireEvent,
  eventIdAt,
  latestEventSeq,
  listDevices,
  newestConfirmedEvent,
  openRestore,
  recordAfter,
  restoreStatus,
  revokeDevice,
  runOperation,
  serverGate,
  takeRecord,
  ulid,
  type AtlasDb,
  type ClientMessage,
  type RecordMessage,
  type WireEvent,
} from '@atlas/core';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../app.js';
import { runCli } from '../cli-main.js';
import { openConfiguredDatabase } from '../serve.js';
import { HOST } from '../test/harness.js';
import { SyncHub } from './hub.js';
import { connectMemory, type MemoryClient } from './memory.js';

/** The door a restored server opens to take its record back (docs/restore.md), and everything that must not get through it. */

let dir: string;
let file: string;
/** The record as it was before the server lost its end: what a device in step still holds. */
let full: AtlasDb;
let db: AtlasDb;
let app: FastifyInstance;
let tokens: { laptop: string; phone: string };
let ids: { laptop: string; phone: string };
const now = new Date('2025-07-20T12:00:00Z');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'atlas-restore-'));
  file = join(dir, 'atlas.db');
  full = openConfiguredDatabase(join(dir, 'full.db'), 'UTC');
  const add = (name: string, kind: 'desktop' | 'phone') => createDevice(full, { actor: 'system' }, { name, kind });
  const [laptop, phone] = [add('laptop', 'desktop'), add('phone', 'phone')];
  tokens = { laptop: laptop.token, phone: phone.token };
  ids = { laptop: laptop.device.id, phone: phone.device.id };
  runOperation(full, { actor: 'user', deviceId: ids.phone }, 'captureThought', { text: 'in the backup' });
  full.prepare(`VACUUM INTO :file`).run({ file });
  for (const text of ['lost one', 'lost two', 'lost three']) runOperation(full, { actor: 'user', deviceId: ids.laptop, opId: ulid() }, 'captureThought', { text });
  db = openConfiguredDatabase(file, 'UTC');
  app = buildApp({ db, config: { logLevel: 'silent' } });
});

afterEach(async () => {
  await app.close();
  db.close();
  full.close();
  rmSync(dir, { recursive: true, force: true });
});

function hello(from: AtlasDb, extra: object = {}): ClientMessage {
  const last = newestConfirmedEvent(from);
  return { type: 'hello', protocol: PROTOCOL_VERSION, schemaVersion: currentSchemaVersion(db), lastSeq: latestEventSeq(from), ...(last === null ? {} : { last }), ...extra } as ClientMessage;
}
function connect(token: string, first?: ClientMessage): MemoryClient {
  const device = connectMemory(app.syncHub, { authorization: `Bearer ${token}` });
  if (first !== undefined) device.send(first);
  return device;
}
interface Answers {
  /** Gives the events too, not only their digests. Default true. */
  readonly give?: boolean;
  /** Changes the device's events, in what it shows and in what it gives alike. */
  readonly forge?: (event: WireEvent) => WireEvent;
  readonly hello?: object;
  readonly hub?: SyncHub;
}
/** A device that holds `from` and answers what the server asks of it, as the engine does. */
function answering(token: string, from: AtlasDb = full, { give = true, forge = (event) => event, hello: extra = {}, hub = app.syncHub }: Answers = {}): MemoryClient {
  const device = connectMemory(hub, { authorization: `Bearer ${token}` });
  device.onMessage((message) => {
    if (message.type === 'digests-wanted') {
      const { after, afterId, digests } = recordAfter(from, message.after, { digests: message.limit });
      const forged = recordAfter(from, message.after).events.map(forge).map(digestWireEvent);
      device.send({ type: 'digests', after, afterId, digests: digests.map((digest, i) => forged[i] ?? digest) });
    } else if (message.type === 'record-wanted' && give) {
      const { events, ...rest } = recordAfter(from, message.after);
      device.send({ type: 'record', ...rest, events: events.map(forge) });
    }
  });
  device.send(hello(from, extra));
  return device;
}
const record = (after = latestEventSeq(db)): RecordMessage => ({ type: 'record', ...recordAfter(full, after) });
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, token: string, payload?: object) =>
  app.inject({ method, url, headers: { host: HOST, authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload }) });
async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const [out, err]: [string[], string[]] = [[], []];
  const result = await runCli(argv, { ATLAS_DB: file, ATLAS_TIMEZONE: 'UTC' }, { out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code: 'code' in result ? result.code : -1, out: out.join('\n'), err: err.join('\n') };
}
/** The server's log and rows as they stand, to show that a refusal wrote nothing. */
const held = (): unknown => [db.prepare(`SELECT * FROM events ORDER BY seq`).all(), db.prepare(`SELECT * FROM thoughts ORDER BY id`).all(), db.prepare(`SELECT op_id FROM sync_ops ORDER BY op_id`).all()];

describe('a record that is refused', () => {
  test('when no restore is open: over a live connection, and by core itself', async () => {
    const before = held();
    const device = connect(tokens.laptop, hello(db));
    await device.waitFor((message) => message.type === 'caught-up');
    device.send(record());
    await device.closed();
    expect(device.received.at(-1)).toMatchObject({ type: 'refused', code: 'protocol' });
    expect(() => takeRecord(db, ids.laptop, record(), now)).toThrow(expect.objectContaining({ reason: 'not_restoring' }));
    expect(held()).toEqual(before);
    expect(serverGate(db).phase).toBe('open');
  });

  test('from a device that is not named: it is told so, and a record it sends all the same is not read', async () => {
    openRestore(db, ['laptop'], now);
    const before = held();
    const device = connect(tokens.phone, hello(full));
    device.send(record());
    expect(await device.closed()).toMatchObject({ reason: 'being restored' });
    expect(device.received).toEqual([expect.objectContaining({ type: 'welcome', restore: 'waiting' })]);
    expect(() => takeRecord(db, ids.phone, record(), now)).toThrow(expect.objectContaining({ reason: 'not_named' }));
    expect(held()).toEqual(before);
  });

  test('from a revoked device, though it was named', async () => {
    openRestore(db, ['laptop'], now);
    const device = answering(tokens.laptop, full, { give: false });
    await device.waitFor((message) => message.type === 'record-wanted');
    const before = held();
    // Turning a device off never waits, and writes nothing to the log while it is closed.
    revokeDevice(db, { actor: 'system' }, { device: 'laptop' });
    device.send(record());
    await device.closed();
    expect(device.received.at(-1)).toMatchObject({ type: 'refused', code: 'revoked' });
    expect(() => takeRecord(db, ids.laptop, record(), now)).toThrow(expect.objectContaining({ reason: 'revoked' }));
    expect(connect(tokens.laptop).connection.state).toBe('closed');
    expect(held()).toEqual(before);
    // A device turned off meanwhile does not end the restore by that: nobody has given anything.
    expect(serverGate(db).phase).toBe('restoring');
    expect((await cli('restored', 'laptop')).err).toMatch(/revoked/);
  });

  const bad: [string, () => object][] = [
    ['with an agent mark', () => ({ ...record(), agent: 'claude' })],
    ['that was not asked for', () => record(latestEventSeq(db) + 1)],
    ['out of order', () => ({ ...record(), events: [...record().events].reverse() })],
    ['with a gap', () => ({ ...record(), events: record().events.filter((_, i) => i !== 1) })],
    ['with nothing in it', () => ({ ...record(), events: [] })],
    ['whose event at the server\'s newest number is another one', () => ({ ...record(), afterId: ulid() })],
    ['that does not fit the rows', () => ({ ...record(), events: record().events.map((event, i) => (i === 2 ? { ...event, kind: 'delete', key: { id: ulid() }, row: undefined } : event)) })],
  ];
  test.each(bad)('%s: nothing of it is kept', async (_, message) => {
    openRestore(db, ['laptop'], now);
    const before = held();
    const device = answering(tokens.laptop, full, { give: false });
    await device.waitFor((received) => received.type === 'record-wanted');
    device.send(JSON.stringify(message()));
    await device.closed();
    expect(['refused', 'record-refused']).toContain(device.received.at(-1)?.type);
    expect(held()).toEqual(before);
    expect(serverGate(db).phase).toBe('restoring');
    // The right one is still taken from it afterwards.
    await answering(tokens.laptop).closed();
    expect(eventIdAt(db, latestEventSeq(full))).toBe(eventIdAt(full, latestEventSeq(full)));
    expect(serverGate(db).phase).toBe('open');
  });

  test('a device that claims more than its events can show, or another event of a number both hold', async () => {
    openRestore(db, ['laptop'], now);
    for (const extra of [{ last: undefined }, { lastSeq: latestEventSeq(db), last: { seq: latestEventSeq(db), id: ulid() } }]) {
      const device = connect(tokens.laptop, hello(full, extra));
      await device.closed();
      expect(device.received).toEqual([expect.objectContaining({ type: 'welcome', restore: 'disagree' })]);
    }
    expect(serverGate(db).phase).toBe('restoring');
  });
});

describe('no change by any route', () => {
  const doors: [string, () => Promise<void>][] = [
    ['after the server has seen a device ahead of it', async () => void (await answering(tokens.laptop).closed())],
    ['while it is being restored', async () => void openRestore(db, ['laptop'], now)],
  ];
  test.each(doors)('%s', async (_, shut) => {
    const phone = connect(tokens.phone, hello(db));
    await phone.waitFor((message) => message.type === 'caught-up');
    await shut();
    const before = held();
    // Sync: no answer, so the device keeps the operation, whether it is well formed or not.
    const opId = ulid();
    phone.send({ type: 'op', opId, name: 'captureThought', input: { text: 'no' }, at: now.toISOString(), base: 0 });
    phone.send(JSON.stringify({ type: 'op', opId: ulid(), name: 'captureThought' }));
    await phone.closed();
    expect(phone.received.filter((message) => message.type === 'result')).toEqual([]);
    // The HTTP API, an agent's request included.
    for (const reply of [
      await call('POST', '/thoughts', tokens.laptop, { text: 'no' }),
      await call('DELETE', `/sync/kept/${ulid()}`, tokens.laptop),
      await app.inject({ method: 'POST', url: '/thoughts', headers: { host: HOST, authorization: `Bearer ${tokens.laptop}`, 'x-atlas-agent': 'claude' }, payload: { text: 'no' } }),
      await call('GET', '/sync/snapshot', tokens.laptop),
    ]) {
      expect([reply.statusCode, (reply.json() as { error: { code: string } }).error.code]).toEqual([503, 'restoring']);
    }
    // The command line, and any operation at all.
    expect(await cli('kept', 'forget', ulid())).toMatchObject({ code: 1, err: expect.stringContaining('being restored') });
    expect(() => runOperation(db, { actor: 'user' }, 'createArea', { title: 'No', areaKind: 'area' })).toThrow(/being restored/);
    // A token can still be given, and its event waits.
    expect(await cli('device', 'add', 'tablet', '--kind', 'phone')).toMatchObject({ code: 0 });
    expect(held()).toEqual(before);
    expect(listDevices(db).map((device) => device.name)).toContain('tablet');
    // Kept in the database: a restart changes nothing.
    const reopened = openConfiguredDatabase(file, 'UTC');
    expect(() => runOperation(reopened, { actor: 'user' }, 'captureThought', { text: 'no' })).toThrow(/being restored/);
    reopened.close();
  });

  test('a device that is not named reads nothing either, but may ask who it is', async () => {
    openRestore(db, ['laptop'], now);
    expect((await call('GET', '/inbox', tokens.phone)).statusCode).toBe(503);
    expect((await call('GET', '/events', tokens.phone)).statusCode).toBe(503);
    expect((await call('GET', '/me', tokens.phone)).statusCode).toBe(200);
    expect((await call('GET', '/inbox', tokens.laptop)).statusCode).toBe(200);
  });
});

describe('atlas restored', () => {
  test('says where it stands at each step, and the kept-aside device follows the record', async () => {
    expect((await cli('restored', '--status')).out).toMatch(/No restore is under way/);
    expect(await cli('restored')).toMatchObject({ code: 2 });
    expect(await cli('restored', 'laptop', '--status')).toMatchObject({ code: 2 });
    expect(await cli('restored', 'nobody')).toMatchObject({ code: 1, err: expect.stringMatching(/No device/) });
    await answering(tokens.laptop).closed();
    expect((await cli('restored', '--status')).out).toMatch(/holds changes this server does not[\s\S]*atlas restored/);

    // Added before the command, at the end of the log, where a lost event belongs.
    expect((await cli('device', 'add', 'tablet', '--kind', 'phone')).code).toBe(0);
    const named = await cli('restored', 'laptop', 'phone');
    expect(named.code).toBe(0);
    expect(named.out).toMatch(/laptop\s+has not connected yet/);
    const before = held();
    const laptop = answering(tokens.laptop);
    const lost = latestEventSeq(full) - (restoreStatus(db)?.fromSeq ?? 0);
    for (let i = 0; i < 50 && restoreStatus(db)?.devices[0]?.state !== 'ready'; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await cli('restored', '--status')).out).toMatch(/laptop\s+gave 0 changes, and holds more: it waits for the others\n\s+phone\s+has not connected yet/);
    expect(held()).toEqual(before);
    // Run again without the phone, which cannot come: what the laptop has shown still counts, and it gives at once.
    expect((await cli('restored', 'laptop')).out).toMatch(/laptop\s+gave 0 changes so far, and holds more/);
    app.syncHub.tick();
    expect(await laptop.closed()).toMatchObject({ reason: 'being restored' });
    expect(await answering(tokens.laptop).closed()).toMatchObject({ reason: 'restored' });
    const done = (await cli('restored', '--status')).out;
    expect(done).toMatch(new RegExp(`The restore finished[\\s\\S]*laptop\\s+gave ${lost} changes, and has nothing more to give`));
    // Every device whose token may work is listed, with what to do about one that is not held any more.
    for (const name of ['laptop', 'phone', 'tablet']) expect(done).toMatch(new RegExp(`${name}\\s+added 20\\S+, last seen (20\\S+|never)`));
    expect(done).toMatch(/Revoke any of them you do not hold: atlas device revoke/);
    expect(db.prepare(`SELECT op, entity_id FROM events ORDER BY seq DESC LIMIT 1`).get()).toMatchObject({ op: 'device.add' });
    expect(latestEventSeq(db)).toBe(latestEventSeq(full) + 1);
    expect((await call('POST', '/thoughts', tokens.phone, { text: 'yes' })).statusCode).toBe(200);
  });

  test('the backup\'s own last event is a device added: it comes back once, under its own number', async () => {
    const { token } = createDevice(full, { actor: 'system' }, { name: 'desk', kind: 'desktop' });
    const tail = join(dir, 'tail.db');
    full.prepare(`VACUUM INTO :tail`).run({ tail });
    const restored = openConfiguredDatabase(tail, 'UTC');
    runOperation(full, { actor: 'user' }, 'captureThought', { text: 'after it' });
    openRestore(restored, ['laptop'], now);
    expect(latestEventSeq(restored)).toBeLessThan(latestEventSeq(full) - 1);
    const hub = buildApp({ db: restored, config: { logLevel: 'silent' } });
    await answering(tokens.laptop, full, { hub: hub.syncHub }).closed();
    const log = (from: AtlasDb): unknown[] => from.prepare(`SELECT * FROM events ORDER BY seq`).all();
    expect(log(restored)).toEqual(log(full));
    // Its token still works.
    expect(connectMemory(hub.syncHub, { authorization: `Bearer ${token}` }).connection.state).toBe('hello');
    await hub.close();
    restored.close();
  });
});

describe('what a named device says is checked', () => {
  /** A copy of the full record, changed by `sql`. */
  function changedCopy(sql: string): AtlasDb {
    const at = join(dir, `${ulid()}.db`);
    full.prepare(`VACUUM INTO :at`).run({ at });
    const copy = openConfiguredDatabase(at, 'UTC');
    copy.exec(`BEGIN; INSERT INTO sync_state (key, value) VALUES ('events_unlocked', '1'); ${sql}; DELETE FROM sync_state WHERE key = 'events_unlocked'; COMMIT`);
    return copy;
  }

  test('two named devices with the same event ids and other contents: nothing is written, and the status names both', async () => {
    const other = changedCopy(`UPDATE events SET after = replace(after, 'lost two', 'forged two')`);
    openRestore(db, ['laptop', 'phone'], now);
    const before = held();
    const phone = answering(tokens.phone, other);
    await phone.waitFor((message) => message.type === 'digests-wanted');
    const laptop = answering(tokens.laptop);
    await Promise.all([phone.closed(), laptop.closed()]);
    for (const device of [phone, laptop]) expect(device.received.at(-1)).toEqual({ type: 'record-refused' });
    expect(held()).toEqual(before);
    const at = latestEventSeq(full) - 1;
    expect((await cli('restored', '--status')).out).toMatch(new RegExp(`laptop\\s+disagrees: its changes differ from those of phone from change ${at} on, so none[\\s\\S]*phone\\s+disagrees: its changes differ from those of laptop`));
    // With only the laptop named, it gives what it has.
    openRestore(db, ['laptop'], now);
    await answering(tokens.laptop).closed();
    expect(serverGate(db).phase).toBe('open');
    expect(JSON.stringify(held())).not.toContain('forged two');
    closeDatabase(other);
  });

  test('events past the newest one it claimed, and events other than the ones it showed', async () => {
    const seq = latestEventSeq(full) - 1;
    const claims = { hello: { lastSeq: seq, last: { seq, id: eventIdAt(full, seq) } } };
    openRestore(db, ['laptop'], now);
    const before = held();
    const shows = answering(tokens.laptop, full, claims);
    await shows.closed();
    expect(shows.received.at(-1)).toEqual({ type: 'record-refused' });
    // It shows what it claimed, and then gives one more.
    const device = connect(tokens.laptop, hello(full, claims.hello));
    const wanted = await device.waitFor((message) => message.type === 'digests-wanted');
    const { digests, ...rest } = recordAfter(full, wanted.type === 'digests-wanted' ? wanted.after : 0, { digests: 1000 });
    device.send({ type: 'digests', ...rest, digests: digests.slice(0, -1) });
    await device.waitFor((message) => message.type === 'record-wanted');
    device.send(record());
    await device.closed();
    expect(device.received.at(-1)).toEqual({ type: 'record-refused' });
    expect(held()).toEqual(before);
  });

  test('a device event that turns a revoked device on again, renames one, or adds one already revoked', async () => {
    const tablet = createDevice(db, { actor: 'system' }, { name: 'tablet', kind: 'phone' });
    revokeDevice(db, { actor: 'system' }, { device: 'tablet' });
    const row = { ...(db.prepare(`SELECT id, name, kind, created_at, last_seen_at, revoked_at FROM devices WHERE id = :id`).get({ id: tablet.device.id }) as Record<string, string | null>) };
    // Its events are the server's own now, as after an earlier restore.
    db.prepare(`INSERT INTO sync_state (key, value) VALUES ('device_events_out', :seq)`).run({ seq: String(latestEventSeq(db)) });
    const file2 = join(dir, 'ahead.db');
    db.prepare(`VACUUM INTO :file2`).run({ file2 });
    const ahead = openConfiguredDatabase(file2, 'UTC');
    runOperation(ahead, { actor: 'user' }, 'captureThought', { text: 'after it' });
    const target = latestEventSeq(ahead);
    const base = (event: WireEvent) => ({ seq: event.seq, id: event.id, at: event.at, actor: 'system', deviceId: null, batchId: null, opId: event.opId, entity: 'devices', entityId: row['id'] as string });
    const changed = (op: string, after: Record<string, string | null>) => (event: WireEvent): WireEvent =>
      event.seq !== target ? event : { ...base(event), op, kind: 'update', key: { id: row['id'] as string }, set: after, before: row, after };
    const newId = ulid();
    const forgeries: ((event: WireEvent) => WireEvent)[] = [
      changed('device.revoke', { ...row, revoked_at: null }),
      changed('device.add', { ...row, revoked_at: null }),
      changed('device.revoke', { ...row, name: 'laptop-3' }),
      (event) => {
        const added = { ...row, id: newId, name: 'new' };
        return event.seq !== target ? event : { ...base(event), entityId: newId, op: 'device.add', kind: 'insert', row: added, before: null, after: added };
      },
    ];
    openRestore(db, ['laptop'], now);
    const before = held();
    for (const forge of forgeries) {
      const device = answering(tokens.laptop, ahead, { forge });
      await device.waitFor((message) => message.type === 'record-wanted');
      await device.closed();
      expect(device.received.at(-1)).toEqual({ type: 'record-refused' });
      expect(held()).toEqual(before);
      expect(classifyDeviceToken(db, tablet.token).status).toBe('revoked');
    }
    closeDatabase(ahead);
  });

  test('a record that carries a token hash never yields a token that works', async () => {
    const id = ulid();
    const token = `atlas_${id}_${'s'.repeat(43)}`;
    const token_hash = createHash('sha256').update(token).digest('hex');
    const row = { id, name: 'planted', kind: 'desktop', created_at: now.toISOString(), last_seen_at: null, revoked_at: null };
    const target = latestEventSeq(full);
    const forge = (event: WireEvent): WireEvent =>
      event.seq !== target
        ? event
        : { seq: event.seq, id: event.id, at: event.at, actor: 'system', deviceId: null, batchId: null, opId: event.opId, op: 'device.add', entity: 'devices', entityId: id, kind: 'insert', row: { ...row, token_hash }, before: null, after: { ...row, token_hash } };
    openRestore(db, ['laptop'], now);
    await answering(tokens.laptop, full, { forge }).closed();
    // The device is in the list, as the record says; its hash is not anywhere.
    expect(serverGate(db).phase).toBe('open');
    expect(listDevices(db).map((device) => device.name)).toContain('planted');
    expect(classifyDeviceToken(db, token).status).toBe('unknown');
    expect(JSON.stringify([db.prepare(`SELECT * FROM devices`).all(), db.prepare(`SELECT * FROM events`).all()])).not.toContain(token_hash);
    expect((await call('GET', '/me', token)).statusCode).toBe(401);
  });
});

describe('a device that only says it is ahead', () => {
  test('a bare number, an event nobody can place, or an older app shuts nothing; the event itself does', async () => {
    const top = latestEventSeq(db);
    for (const extra of [{ lastSeq: 9_999_999, last: undefined }, { lastSeq: 9_999_999, last: { seq: top, id: eventIdAt(db, top) } }]) {
      const device = answering(tokens.laptop, db, { hello: extra });
      await device.closed();
      expect(device.received).toEqual([expect.objectContaining({ type: 'welcome', restore: 'disagree', ahead: true })]);
    }
    // It names an event past the log and, asked for it, has none.
    const empty = answering(tokens.laptop, db, { hello: { lastSeq: top + 5, last: { seq: top + 5, id: ulid() } } });
    await empty.closed();
    expect(empty.received.at(-1)).toEqual({ type: 'record-refused' });
    await answering(tokens.laptop, full, { hello: { protocol: PROTOCOL_VERSION - 1 } }).closed();
    expect(serverGate(db).phase).toBe('open');
    expect((await call('POST', '/thoughts', tokens.phone, { text: 'yes' })).statusCode).toBe(200);
    await answering(tokens.laptop).closed();
    // The server had made a change of its own by then, and says what that means.
    expect(serverGate(db)).toMatchObject({ phase: 'behind', grewApart: true });
    expect((await cli('restored', '--status')).out).toMatch(/cannot be joined[\s\S]*put the backup in place again/);
  });

  test('a device the restore went on without cannot shut it again, and is not warned about each time', async () => {
    const warnings: string[] = [];
    const hub = new SyncHub(db, { log: (_level, message) => warnings.push(message) });
    openRestore(db, ['phone'], now);
    await answering(tokens.phone, db, { hub }).waitFor((message) => message.type === 'caught-up');
    expect(restoreStatus(db)?.leftOut).toEqual([ids.laptop]);
    // `hello` with 0 and no event does not make it one of the others again.
    const blank = answering(tokens.laptop, db, { hub, hello: { lastSeq: 0, last: undefined } });
    await blank.waitFor((message) => message.type === 'caught-up');
    warnings.length = 0;
    for (let i = 0; i < 5; i++) await answering(tokens.laptop, full, { hub }).closed();
    expect(serverGate(db).phase).toBe('open');
    expect(warnings).toHaveLength(1);
    // In step, with an event the server holds too, it is.
    await answering(tokens.laptop, db, { hub }).waitFor((message) => message.type === 'caught-up');
    expect(restoreStatus(db)?.leftOut).toEqual([]);
    hub.close();
  });
});

import { afterEach, describe, expect, test } from 'vitest';
import { listEvents } from '../events.js';
import { ulid } from '../ids.js';
import {
  DEFAULT_COMMIT_BYTES,
  PROTOCOL_VERSION,
  actorOfOpMessage,
  clientMessageSchema,
  serverMessageSchema,
  toCommitMessages,
  toWireEvent,
  wireEventSchema,
  type ClientMessage,
  type ServerMessage,
  type WireEvent,
} from './protocol.js';
import { wireEventsAfter } from './state.js';
import { createWorld, deliver, onServer, storedLog, type SyncWorld } from './testing.js';

let world: SyncWorld | undefined;
afterEach(() => {
  world?.close();
  world = undefined;
});

function newWorld(): SyncWorld {
  world = createWorld();
  return world;
}

const id = ulid();

describe('messages', () => {
  const event: WireEvent = {
    seq: 3,
    id,
    at: '2025-07-19T15:00:00.000Z',
    actor: 'user',
    deviceId: null,
    batchId: null,
    opId: id,
    op: 'node.rename',
    entity: 'nodes',
    entityId: id,
    kind: 'update',
    key: { id },
    set: { title: 'Varnish refresh', updated_at: '2025-07-19T15:00:00.000Z' },
  };
  const { set: _set, ...rest } = event as Extract<WireEvent, { kind: 'update' }>;
  const removal: WireEvent = { ...rest, kind: 'delete' };
  const client: ClientMessage[] = [
    { type: 'hello', protocol: PROTOCOL_VERSION, schemaVersion: 7, lastSeq: 0 },
    { type: 'hello', protocol: PROTOCOL_VERSION, schemaVersion: 7, lastSeq: 12 },
    { type: 'op', opId: id, name: 'renameNode', input: { nodeId: id, title: 'Brakes' }, at: '2025-07-19T15:00:00.000Z', base: 0 },
    { type: 'op', opId: id, name: 'captureThought', input: { text: 'a' }, at: '2025-07-19T15:00:00.000Z', base: 41, agent: 'claude', batchId: id },
    { type: 'ping' },
    { type: 'last-seen-wanted' },
  ];
  const server: ServerMessage[] = [
    { type: 'welcome', protocol: PROTOCOL_VERSION, schemaVersion: 7, deviceId: id, seq: 40, timeZone: 'America/Sao_Paulo' },
    { type: 'refused', code: 'upgrade-needed' },
    { type: 'refused', code: 'unauthorized', message: 'Unknown token.' },
    { type: 'commit', after: 2, events: [event, { ...removal, seq: 4 }] },
    { type: 'caught-up', seq: 40 },
    { type: 'result', opId: id, outcome: 'applied' },
    { type: 'result', opId: id, outcome: 'dropped', code: 'not_found' },
    { type: 'result', opId: id, outcome: 'duplicate', recorded: 'redirected' },
    { type: 'resnapshot' },
    { type: 'pong' },
    { type: 'last-seen', devices: [{ id, at: '2025-07-19T15:00:00.000Z' }] },
  ];

  test('every message round-trips its schema', () => {
    for (const message of client) expect(clientMessageSchema.parse(JSON.parse(JSON.stringify(message)))).toEqual(message);
    for (const message of server) expect(serverMessageSchema.parse(JSON.parse(JSON.stringify(message)))).toEqual(message);
  });

  test('malformed messages are refused', () => {
    expect(clientMessageSchema.safeParse({ type: 'op', opId: 'x', name: 'a', at: 'now' }).success).toBe(false);
    // An operation says what its device had seen: one without a base, or with one that is not a server number, is refused.
    const op = { type: 'op', opId: id, name: 'renameNode', input: {}, at: '2025-07-19T15:00:00.000Z' };
    expect(clientMessageSchema.safeParse(op).success).toBe(false);
    expect(clientMessageSchema.safeParse({ ...op, base: -1 }).success).toBe(false);
    expect(clientMessageSchema.safeParse({ ...op, base: 1.5 }).success).toBe(false);
    expect(clientMessageSchema.safeParse({ ...op, base: 3 }).success).toBe(true);
    expect(clientMessageSchema.safeParse({ type: 'hello', protocol: PROTOCOL_VERSION, schemaVersion: 7, lastSeq: -1 }).success).toBe(false);
    expect(serverMessageSchema.safeParse({ type: 'welcome', protocol: PROTOCOL_VERSION, schemaVersion: 7, deviceId: id, seq: 0, timeZone: 'Mars/Base' }).success).toBe(false);
    expect(serverMessageSchema.safeParse({ type: 'pong', extra: 1 }).success).toBe(false);
    expect(wireEventSchema.safeParse({ ...event, kind: 'update', row: {} }).success).toBe(false);
  });

  test('hello carries no token: the opening request does, and a hello with one is no valid message', () => {
    const hello = { type: 'hello', protocol: PROTOCOL_VERSION, schemaVersion: 7, lastSeq: 0 };
    expect(clientMessageSchema.safeParse(hello).success).toBe(true);
    expect(clientMessageSchema.safeParse({ ...hello, token: 'atlas_x' }).success).toBe(false);
  });

  test('an operation cannot name the user or the system as its agent', () => {
    const op = { type: 'op', opId: id, name: 'renameNode', input: {}, at: '2025-07-19T15:00:00.000Z', base: 0 };
    expect(clientMessageSchema.safeParse({ ...op, agent: 'claude' }).success).toBe(true);
    expect(clientMessageSchema.safeParse({ ...op, agent: 'user-2' }).success).toBe(true);
    for (const agent of ['user', 'system', 'User', '', 'agent:claude']) {
      expect([agent, clientMessageSchema.safeParse({ ...op, agent }).success]).toEqual([agent, false]);
    }
  });

  test('an agent in an op message is the agent actor', () => {
    expect(actorOfOpMessage({ type: 'op', opId: id, name: 'x', input: {}, at: '2025-07-19T15:00:00.000Z', base: 0 })).toBe('user');
    expect(actorOfOpMessage({ type: 'op', opId: id, name: 'x', input: {}, at: '2025-07-19T15:00:00.000Z', base: 0, agent: 'claude' })).toBe(
      'agent:claude',
    );
  });
});

describe('wire events', () => {
  test('an insert carries the row, an update only the key and the changed columns, a delete the key', () => {
    const w = newWorld();
    onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
    const area = listEvents(w.server).at(-1);
    expect(area?.op).toBe('node.create');
    const areaId = area?.entityId ?? '';
    onServer(w, 'renameNode', { nodeId: areaId, title: 'Yard' });
    onServer(w, 'addAlias', { term: 'yd', expansion: 'yard' });
    onServer(w, 'removeAlias', { term: 'yd', expansion: 'yard' });
    const events = listEvents(w.server, { afterSeq: area?.seq ?? 0 });
    const [rename, aliasAdd, aliasRemove] = events.map(toWireEvent);
    expect(toWireEvent(area ?? events[0]!)).toMatchObject({ kind: 'insert', row: { id: areaId, title: 'Garden' } });
    expect(rename).toMatchObject({ kind: 'update', key: { id: areaId } });
    if (rename?.kind !== 'update') throw new Error('expected an update');
    expect(Object.keys(rename.set).sort()).toEqual(['title', 'updated_at']);
    expect(rename.set['title']).toBe('Yard');
    expect(aliasAdd).toMatchObject({ kind: 'insert', row: { term: 'yd', expansion: 'yard' } });
    expect(aliasRemove).toMatchObject({ kind: 'delete', key: { term: 'yd', expansion: 'yard' } });
    for (const wire of events.map(toWireEvent)) expect(wireEventSchema.parse(wire)).toEqual(wire);
  });

  test('a device event carries its stored rows, never a token hash', () => {
    const w = newWorld();
    w.device('phone');
    const wire = wireEventsAfter(w.server, 0, 1000).find((event) => event.entity === 'devices');
    expect(wire).toMatchObject({ kind: 'insert', after: { name: 'phone' } });
    expect(JSON.stringify(wire)).not.toContain('token_hash');
  });

  test('a wire event applied to a copy reproduces the server stored event exactly', () => {
    const w = newWorld();
    const phone = w.device('phone');
    onServer(w, 'createArea', { title: 'Garden', areaKind: 'area' });
    const areaId = listEvents(w.server).at(-1)?.entityId ?? '';
    onServer(w, 'createTopic', { areaId, title: 'Beds' });
    const topicId = listEvents(w.server).at(-1)?.entityId ?? '';
    onServer(w, 'createItem', { topicId, title: 'Mulch the beds' });
    const itemId = listEvents(w.server).at(-1)?.entityId ?? '';
    onServer(w, 'editNode', { nodeId: itemId, body: 'Two bags' });
    onServer(w, 'addStep', { itemId, title: 'Buy mulch' });
    onServer(w, 'captureThought', { text: 'rake leaves', matchLimit: 0 });
    onServer(w, 'setSetting', { key: 'doNextLimit', value: 9 });
    onServer(w, 'trashNode', { nodeId: itemId });
    onServer(w, 'restoreNode', { nodeId: itemId });
    deliver(w, phone);
    expect(storedLog(phone.db)).toEqual(storedLog(w.server));
  });
});

describe('commit messages', () => {
  const event = (seq: number, size: number): WireEvent => ({
    seq,
    id,
    at: 'x',
    actor: 'user',
    deviceId: null,
    batchId: null,
    opId: id,
    op: 'thought.capture',
    entity: 'thoughts',
    entityId: id,
    kind: 'insert',
    row: { text: 'x'.repeat(size) },
  });

  test('stay under the bound, keep order, and never come out empty', () => {
    const events = Array.from({ length: 50 }, (_, i) => event(i + 1, 1000));
    const messages = toCommitMessages(events, { after: 0, maxBytes: 5000 });
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) {
      expect(message.events.length).toBeGreaterThan(0);
      expect(JSON.stringify(message).length).toBeLessThanOrEqual(5000);
    }
    expect(messages.flatMap((m) => m.events.map((e) => e.seq))).toEqual(events.map((e) => e.seq));
    expect(toCommitMessages([], { after: 0 })).toEqual([]);
    expect(messages.map((m) => m.after)).toEqual([0, ...messages.slice(0, -1).map((m) => m.events[m.events.length - 1]?.seq)]);
    expect(toCommitMessages(events, { after: 0 })).toHaveLength(Math.ceil((50 * 1200) / DEFAULT_COMMIT_BYTES));
  });

  test('an event larger than the bound goes alone', () => {
    const messages = toCommitMessages([event(1, 10), event(2, 9000), event(3, 10)], { after: 0, maxBytes: 5000 });
    expect(messages.map((m) => m.events.map((e) => e.seq))).toEqual([[1], [2], [3]]);
  });
});

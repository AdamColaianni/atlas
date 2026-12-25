import { describe, expect, test } from 'vitest';
import { listDeviceSummaries, noteDeviceHeard } from './device-list.js';
import { authenticateDevice, createDevice, listDevices, revokeDevice } from './devices.js';
import { setDeviceId } from './sync/state.js';
import { listEvents, selectRow } from './events.js';
import { undoOperation } from './undo.js';
import { FIXTURE_NOW, createTestDatabase, ruleCode } from './fixtures.js';
import type { OperationContext } from './types.js';

const ctx: OperationContext = { actor: 'system', now: FIXTURE_NOW };

describe('devices', () => {
  test('a device gets a token once, and only its hash is stored', () => {
    const db = createTestDatabase();
    const { device, token } = createDevice(db, ctx, { name: 'Laptop', kind: 'desktop' });
    expect(device).toMatchObject({ name: 'laptop', kind: 'desktop', revokedAt: null });
    expect(device).not.toHaveProperty('actor');
    expect(token.startsWith(`atlas_${device.id}_`)).toBe(true);
    const stored = selectRow(db, `SELECT token_hash FROM devices WHERE id = :id`, { id: device.id });
    expect(String(stored?.['token_hash'])).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(JSON.stringify(listDevices(db))).not.toContain('token');
  });

  test('a device is a desktop or a phone and acts as the user; there is no agent kind', () => {
    const db = createTestDatabase();
    expect(createDevice(db, ctx, { name: 'pocket', kind: 'phone' }).device.kind).toBe('phone');
    expect(ruleCode(() => createDevice(db, ctx, { name: 'claude', kind: 'agent' } as never))).toBe('invalid_input');
    expect(ruleCode(() => createDevice(db, ctx, { name: 'desk', kind: 'desktop', viewer: 'agent' } as never))).toBe('invalid_input');
    expect(ruleCode(() => createDevice(db, ctx, { name: 'has space', kind: 'desktop' }))).toBe('invalid_input');
  });

  test('authenticates the right token and nothing else', () => {
    const db = createTestDatabase();
    const { device, token } = createDevice(db, ctx, { name: 'laptop', kind: 'desktop' });
    const other = createDevice(db, ctx, { name: 'phone', kind: 'phone' });
    expect(authenticateDevice(db, token, FIXTURE_NOW)?.id).toBe(device.id);
    expect(authenticateDevice(db, other.token, FIXTURE_NOW)?.id).toBe(other.device.id);
    expect(authenticateDevice(db, `${token}x`)).toBeNull();
    expect(authenticateDevice(db, token.slice(0, -1))).toBeNull();
    expect(authenticateDevice(db, `atlas_${device.id}_${other.token.split('_').slice(2).join('_')}`)).toBeNull();
    expect(authenticateDevice(db, '')).toBeNull();
    expect(authenticateDevice(db, 'atlas_')).toBeNull();
    expect(authenticateDevice(db, 'not a token at all')).toBeNull();
  });

  test('hearing from a device by its id is noted as its token is, and never for a revoked or unknown one', () => {
    const db = createTestDatabase();
    const { device, token } = createDevice(db, ctx, { name: 'phone', kind: 'phone' });
    const events = listEvents(db, { limit: 5000 }).length;
    authenticateDevice(db, token, new Date('2025-07-19T15:00:10.000Z'));
    expect(noteDeviceHeard(db, device.id, new Date('2025-07-19T15:01:09.000Z'))).toBe('2025-07-19T15:00:10.000Z');
    expect(noteDeviceHeard(db, device.id, new Date('2025-07-19T15:01:10.000Z'))).toBe('2025-07-19T15:01:10.000Z');
    expect(listDevices(db)[0]?.lastSeenAt).toBe('2025-07-19T15:01:10.000Z');
    expect(listEvents(db, { limit: 5000 })).toHaveLength(events);
    revokeDevice(db, ctx, { device: device.id });
    expect(noteDeviceHeard(db, device.id, new Date('2025-07-19T16:00:00.000Z'))).toBeNull();
    expect(noteDeviceHeard(db, '01HZZZZZZZZZZZZZZZZZZZZZZZ')).toBeNull();
    expect(listDevices(db)[0]?.lastSeenAt).toBe('2025-07-19T15:01:10.000Z');
  });

  test('last seen is refreshed at most once a minute', () => {
    const db = createTestDatabase();
    const { token } = createDevice(db, ctx, { name: 'laptop', kind: 'desktop' });
    expect(listDevices(db)[0]?.lastSeenAt).toBeNull();
    authenticateDevice(db, token, new Date('2025-07-19T15:00:10.000Z'));
    authenticateDevice(db, token, new Date('2025-07-19T15:00:40.000Z'));
    expect(listDevices(db)[0]?.lastSeenAt).toBe('2025-07-19T15:00:10.000Z');
    authenticateDevice(db, token, new Date('2025-07-19T15:01:30.000Z'));
    expect(listDevices(db)[0]?.lastSeenAt).toBe('2025-07-19T15:01:30.000Z');
  });

  test('a revoked token stops working, by id or by name, and the name is free again', () => {
    const db = createTestDatabase();
    const first = createDevice(db, ctx, { name: 'laptop', kind: 'desktop' });
    expect(ruleCode(() => createDevice(db, ctx, { name: 'laptop', kind: 'phone' }))).toBe('duplicate');
    expect(revokeDevice(db, ctx, { device: 'laptop' }).revokedAt).toBe(FIXTURE_NOW.toISOString());
    expect(authenticateDevice(db, first.token)).toBeNull();
    expect(ruleCode(() => revokeDevice(db, ctx, { device: first.device.id }))).toBe('duplicate');
    expect(ruleCode(() => revokeDevice(db, ctx, { device: 'missing' }))).toBe('not_found');

    const second = createDevice(db, ctx, { name: 'laptop', kind: 'desktop' });
    revokeDevice(db, ctx, { device: second.device.id });
    expect(listDevices(db).map((device) => device.revokedAt !== null)).toEqual([true, true]);
    expect(listDevices(db, { includeRevoked: false })).toEqual([]);
  });

  test('adding and revoking are logged without the hash and cannot be undone', () => {
    const db = createTestDatabase();
    const { device } = createDevice(db, ctx, { name: 'laptop', kind: 'desktop' });
    revokeDevice(db, ctx, { device: device.id });
    const events = listEvents(db, { entity: 'devices' });
    expect(events.map((event) => event.op)).toEqual(['device.add', 'device.revoke']);
    expect(JSON.stringify(events)).not.toContain('token_hash');
    expect(ruleCode(() => undoOperation(db, ctx, events[1]?.opId ?? ''))).toBe('undo_conflict');
    expect(listDevices(db)[0]?.revokedAt).not.toBeNull();
  });
});

describe('devices as the screens list them', () => {
  test('the user gets every device with its name, kind, and last seen, and which one this copy is; never a token or its hash', () => {
    const db = createTestDatabase();
    const made = (minute: number): OperationContext => ({ actor: 'system', now: new Date(FIXTURE_NOW.getTime() + minute * 60_000) });
    const laptop = createDevice(db, made(0), { name: 'Laptop', kind: 'desktop' });
    const phone = createDevice(db, made(1), { name: 'Phone', kind: 'phone' });
    const old = createDevice(db, made(2), { name: 'old-phone', kind: 'phone' });
    authenticateDevice(db, phone.token, new Date('2025-07-19T16:00:00Z'));
    revokeDevice(db, ctx, { device: old.device.id });
    // On the server, which is no device's copy, none is "this device".
    expect(listDeviceSummaries(db, { includeRevoked: false }).map((device) => [device.name, device.thisDevice])).toEqual([
      ['laptop', false],
      ['phone', false],
    ]);
    // Revoked devices are listed unless asked otherwise: the row stays as a record.
    expect(listDeviceSummaries(db)).toHaveLength(3);
    setDeviceId(db, phone.device.id);
    const listed = listDeviceSummaries(db, { includeRevoked: true });
    expect(listed).toEqual([
      { id: laptop.device.id, name: 'laptop', kind: 'desktop', createdAt: laptop.device.createdAt, lastSeenAt: null, revokedAt: null, thisDevice: false },
      { id: phone.device.id, name: 'phone', kind: 'phone', createdAt: phone.device.createdAt, lastSeenAt: '2025-07-19T16:00:00.000Z', revokedAt: null, thisDevice: true },
      { id: old.device.id, name: 'old-phone', kind: 'phone', createdAt: old.device.createdAt, lastSeenAt: null, revokedAt: expect.any(String) as string, thisDevice: false },
    ]);
    const text = JSON.stringify(listed);
    for (const device of [laptop, phone, old]) {
      expect(text).not.toContain(device.token);
      const hash = String(selectRow(db, `SELECT token_hash FROM devices WHERE id = :id`, { id: device.device.id })?.['token_hash']);
      expect(hash.length).toBeGreaterThan(20);
      expect(text).not.toContain(hash);
    }
    expect(text).not.toMatch(/token|hash/i);
    expect(ruleCode(() => listDeviceSummaries(db, { includeRevoked: 'yes' } as never))).toBe('invalid_input');
  });

  test('an agent gets the device it acts through, alone, and nothing on a database that is no copy', () => {
    const db = createTestDatabase();
    const laptop = createDevice(db, ctx, { name: 'Laptop', kind: 'desktop' });
    const phone = createDevice(db, ctx, { name: 'Phone', kind: 'phone' });
    expect(listDeviceSummaries(db, { viewer: 'agent' })).toEqual([]);
    setDeviceId(db, laptop.device.id);
    const seen = listDeviceSummaries(db, { viewer: 'agent', includeRevoked: true });
    expect(seen.map((device) => [device.name, device.thisDevice])).toEqual([['laptop', true]]);
    expect(JSON.stringify(seen)).not.toContain(phone.device.id);
    expect(JSON.stringify(seen)).not.toContain('phone');
  });
});

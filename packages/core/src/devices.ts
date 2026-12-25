import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createDeviceInputSchema,
  deviceRow,
  loggableDevice,
  toDevice,
  type CreateDeviceInput,
  type CreatedDevice,
  type DeviceTokenStatus,
} from './device-list.js';
import { RuleError } from './errors.js';
import { mutate, parseInput, recordEvent, selectRow, type AtlasDb } from './events.js';
import { statement } from './statements.js';
import { DEVICE_TOKEN_PREFIX } from './sync/state.js';
import type { Device, OperationContext } from './types.js';

/**
 * Device tokens: the clients allowed to call the server, one bearer token
 * each. Only a SHA-256 hash of a token is stored. The token is random (256
 * bits), so a plain hash is enough: there is nothing to guess.
 *
 * This is the one module in core that names `node:crypto`, and only the
 * server needs it. Listing and revoking devices need nothing from Node and
 * are in `device-list.ts`; they are exported again here so existing imports
 * keep working.
 */
export {
  createDeviceInputSchema,
  deviceNameSchema,
  listDeviceSummaries,
  listDeviceSummariesInputSchema,
  listDevices,
  revokeDevice,
  revokeDeviceInputSchema,
  type CreateDeviceInput,
  type CreatedDevice,
  type DeviceSummary,
  type DeviceTokenStatus,
  type ListDeviceSummariesInput,
  type RevokeDeviceInput,
} from './device-list.js';

const TOKEN_PREFIX = DEVICE_TOKEN_PREFIX;
const ID_LENGTH = 26;
/** How stale `last_seen_at` may get before a request refreshes it. */
const LAST_SEEN_GRANULARITY_MS = 60_000;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Adds a device and returns its token, which is not stored. */
export function createDevice(db: AtlasDb, ctx: OperationContext, input: CreateDeviceInput): CreatedDevice {
  const parsed = parseInput(createDeviceInputSchema, input);
  return mutate(db, ctx, 'device.add', (tx) => {
    if (selectRow(tx.db, `SELECT 1 AS found FROM devices WHERE name = :name AND revoked_at IS NULL`, { name: parsed.name })) {
      throw new RuleError('duplicate', `A device named "${parsed.name}" already exists. Revoke it or choose another name.`);
    }
    const id = tx.newId();
    const token = `${TOKEN_PREFIX}${id}_${randomBytes(32).toString('base64url')}`;
    statement(
      tx.db,
      `INSERT INTO devices (id, name, kind, token_hash, created_at)
       VALUES (:id, :name, :kind, :token_hash, :created_at)`,
    ).run({
      id,
      name: parsed.name,
      kind: parsed.kind,
      token_hash: hashToken(token),
      created_at: tx.now,
    });
    const row = deviceRow(tx.db, id);
    if (!row) throw new Error('Device was not created.');
    recordEvent(tx, 'devices', id, null, loggableDevice(row));
    return { device: toDevice(row), token };
  });
}

/**
 * Classifies a bearer token without changing anything and without logging
 * it. The token names its device, so the stored hash is looked up by id and
 * compared in constant time; an unknown id is compared against a dummy hash,
 * so it takes as long as a wrong secret. A token is `revoked` only when it
 * matches a revoked device's hash, so a guessed id learns nothing. A copy's
 * `devices` rows hold a hash that matches nothing, so on a device every token
 * is `unknown`.
 */
export function classifyDeviceToken(db: AtlasDb, token: string): DeviceTokenStatus {
  const presented = Buffer.from(hashToken(token), 'hex');
  const id = token.startsWith(TOKEN_PREFIX) ? token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + ID_LENGTH) : '';
  const row = deviceRow(db, id);
  const stored = Buffer.from(row ? String(row['token_hash']) : '0'.repeat(64), 'hex');
  const dummy = Buffer.alloc(presented.length);
  // Compare something of the right length either way, so a malformed stored hash takes as long as a wrong one.
  let matches = false;
  if (stored.length === presented.length) matches = timingSafeEqual(stored, presented);
  else timingSafeEqual(dummy, presented);
  if (!row || !matches) return { status: 'unknown' };
  return row['revoked_at'] === null ? { status: 'valid', device: toDevice(row) } : { status: 'revoked', device: toDevice(row) };
}

/**
 * The device a bearer token belongs to, or null when the token is unknown,
 * malformed, or revoked (`classifyDeviceToken` tells those apart). Refreshes
 * `last_seen_at` at most once a minute.
 */
export function authenticateDevice(db: AtlasDb, token: string, now: Date = new Date()): Device | null {
  const checked = classifyDeviceToken(db, token);
  if (checked.status !== 'valid') return null;
  const row = deviceRow(db, checked.device.id);
  if (!row) return null;
  const id = checked.device.id;

  const lastSeen = typeof row['last_seen_at'] === 'string' ? Date.parse(row['last_seen_at']) : 0;
  if (now.getTime() - lastSeen >= LAST_SEEN_GRANULARITY_MS) {
    const at = now.toISOString();
    statement(db, `UPDATE devices SET last_seen_at = :at WHERE id = :id`).run({ at, id });
    return toDevice({ ...row, last_seen_at: at });
  }
  return toDevice(row);
}

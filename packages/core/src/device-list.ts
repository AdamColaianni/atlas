import { z } from 'zod';
import { NotFoundError, RuleError } from './errors.js';
import { mutate, parseInput, recordEvent, selectRow, selectRows, type AtlasDb } from './events.js';
import { isAgentViewer } from './rows.js';
import { statement } from './statements.js';
import { getDeviceId } from './sync/state.js';
import { deviceKindSchema, viewerSchema, type Device, type DeviceKind, type OperationContext, type Row, type Viewer } from './types.js';

/**
 * The parts of devices that need nothing from Node: listing them and
 * revoking one. The token functions (making a token, hashing it, checking a
 * presented one) use `node:crypto` and stay in `devices.ts`, which only the
 * server needs.
 *
 * Adding and revoking a device are written to the event log without the
 * hash, and cannot be undone: undoing a revocation would let a lost device
 * back in. `last_seen_at` is bookkeeping and is not logged.
 */

export const deviceNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, 'A device name is lowercase letters, digits, "-" and "_", with no spaces.');

export const createDeviceInputSchema = z
  .object({
    name: deviceNameSchema,
    /** `desktop` or `phone`. An agent has no device of its own: it acts through the desktop. */
    kind: deviceKindSchema,
  })
  .strict();
export type CreateDeviceInput = z.input<typeof createDeviceInputSchema>;

export interface CreatedDevice {
  readonly device: Device;
  /** The bearer token. It is shown this once and cannot be recovered. */
  readonly token: string;
}

export function toDevice(row: Row): Device {
  return {
    id: String(row['id']),
    name: String(row['name']),
    kind: String(row['kind']) as Device['kind'],
    createdAt: String(row['created_at']),
    lastSeenAt: row['last_seen_at'] === null ? null : String(row['last_seen_at']),
    revokedAt: row['revoked_at'] === null ? null : String(row['revoked_at']),
  };
}

/** The row as it goes into the event log: everything but the token hash. */
export function loggableDevice(row: Row): Row {
  const copy = { ...row };
  delete copy['token_hash'];
  return copy;
}

export function deviceRow(db: AtlasDb, id: string): Row | undefined {
  return selectRow(db, `SELECT * FROM devices WHERE id = :id`, { id });
}

/** Every device, oldest first. Revoked ones are included unless asked otherwise. */
export function listDevices(db: AtlasDb, options: { includeRevoked?: boolean } = {}): Device[] {
  return selectRows(
    db,
    `SELECT * FROM devices WHERE (:revoked = 1 OR revoked_at IS NULL) ORDER BY created_at, id`,
    { revoked: options.includeRevoked === false ? 0 : 1 },
  ).map(toDevice);
}

export const listDeviceSummariesInputSchema = z
  .object({
    /** Include revoked devices. Default true: a revoked device keeps its row as a record. */
    includeRevoked: z.boolean().default(true),
    viewer: viewerSchema.optional(),
  })
  .strict();
export type ListDeviceSummariesInput = z.input<typeof listDeviceSummariesInputSchema>;

/** A device as the screens list it. Never the token or its hash: neither is a field here, and no column is copied whole. */
export interface DeviceSummary {
  readonly id: string;
  readonly name: string;
  readonly kind: DeviceKind;
  readonly createdAt: string;
  /**
   * When the server last heard from it. `last_seen_at` is bookkeeping the
   * server keeps and does not log, so on a device's copy this is as old as
   * the copy's last snapshot.
   */
  readonly lastSeenAt: string | null;
  readonly revokedAt: string | null;
  /** True for the device this copy belongs to. Always false on the server, which is no device. */
  readonly thisDevice: boolean;
}

/**
 * The devices for a reader, oldest first, each marked when it is the one
 * this copy belongs to.
 *
 * The user gets every device. An agent gets what the HTTP API gives it
 * (`GET /me`, and no list): the device it acts through, alone, and nothing
 * at all on a database that is no device's copy. The other devices' names,
 * kinds, and times are the user's.
 */
export function listDeviceSummaries(db: AtlasDb, options: ListDeviceSummariesInput = {}): DeviceSummary[] {
  const parsed = parseInput(listDeviceSummariesInputSchema, options);
  const viewer: Viewer | undefined = parsed.viewer;
  const here = getDeviceId(db);
  return listDevices(db, { includeRevoked: parsed.includeRevoked })
    .filter((device) => !isAgentViewer(viewer) || device.id === here)
    .map((device) => ({
      id: device.id,
      name: device.name,
      kind: device.kind,
      createdAt: device.createdAt,
      lastSeenAt: device.lastSeenAt,
      revokedAt: device.revokedAt,
      thisDevice: device.id === here,
    }));
}

export const revokeDeviceInputSchema = z.object({
  /** A device id, or the name of a device that is not revoked. */
  device: z.string().trim().min(1).max(64),
});
export type RevokeDeviceInput = z.input<typeof revokeDeviceInputSchema>;

/** Turns a device's token off for good. The row stays as a record. */
export function revokeDevice(db: AtlasDb, ctx: OperationContext, input: RevokeDeviceInput): Device {
  const parsed = parseInput(revokeDeviceInputSchema, input);
  return mutate(db, ctx, 'device.revoke', (tx) => {
    const before =
      deviceRow(tx.db, parsed.device) ??
      selectRow(tx.db, `SELECT * FROM devices WHERE name = :name AND revoked_at IS NULL`, {
        name: parsed.device.toLowerCase(),
      });
    if (!before) throw new NotFoundError('device', parsed.device);
    if (before['revoked_at'] !== null) {
      throw new RuleError('duplicate', `"${String(before['name'])}" is already revoked.`, { deviceId: String(before['id']) });
    }
    statement(tx.db, `UPDATE devices SET revoked_at = :at WHERE id = :id`).run({ at: tx.now, id: String(before['id']) });
    const after = deviceRow(tx.db, String(before['id']));
    if (!after) throw new Error('Device disappeared.');
    recordEvent(tx, 'devices', String(before['id']), loggableDevice(before), loggableDevice(after));
    return toDevice(after);
  });
}

/** What a presented token is: a live device's, a revoked device's, or nobody's. */
export type DeviceTokenStatus =
  | { readonly status: 'valid'; readonly device: Device }
  | { readonly status: 'revoked'; readonly device: Device }
  | { readonly status: 'unknown' };

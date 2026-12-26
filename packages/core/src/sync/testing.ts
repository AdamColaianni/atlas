import { closeDatabase, openDatabase } from '../db.js';
import { createDevice } from '../devices.js';
import { RuleError } from '../errors.js';
import { listEvents, selectRows, type AtlasDb } from '../events.js';
import { FIXTURE_NOW } from '../fixtures.js';
import { ulid } from '../ids.js';
import { asMadeBefore } from '../made-before.js';
import { runOperation } from '../operations.js';
import { applyForSync } from '../sync-policy.js';
import { isReplicaDivergedError } from './errors.js';
import { applyServerEvents, rebase, runLocalOperation, type ReplicaResult } from './replica.js';
import { exportSnapshot, importSnapshot, SNAPSHOT_TABLES } from './snapshot.js';
import { commitMessagesAfter, getLastSeq, listPending, recordSyncOp, setDeviceId } from './state.js';

/**
 * Test support for sync: a server database and device copies kept in step
 * through the replica functions alone, with no network. Made-up data only.
 * Not exported from the package.
 */

export interface TestDevice {
  readonly db: AtlasDb;
  readonly id: string;
  /** Operation ids this device has sent and the server has not answered. */
  readonly sent: Set<string>;
  /** Why each snapshot this device had to take after it diverged was taken, oldest first. */
  readonly resnapshots: string[];
}

export interface SyncWorld {
  readonly server: AtlasDb;
  /** A clock that moves one second per call, shared by everyone. */
  tick(): Date;
  /** A device's copy, made on first use from a snapshot. `path` gives it a file instead of memory. */
  device(name: string, path?: string): TestDevice;
  close(): void;
}

/** Adds a device on the server, as the command line does, so its event reaches every copy. */
export function addServerDevice(server: AtlasDb, name: string, at: Date): string {
  return createDevice(server, { actor: 'system', now: at }, { name, kind: 'phone' }).device.id;
}

export function createWorld(serverPath: string = ':memory:'): SyncWorld {
  let now = FIXTURE_NOW.getTime();
  const tick = (): Date => {
    now += 1000;
    return new Date(now);
  };
  const server = openDatabase(serverPath, { now: FIXTURE_NOW, timeZone: 'America/Sao_Paulo' });
  const devices = new Map<string, TestDevice>();
  const opened: AtlasDb[] = [server];
  return {
    server,
    tick,
    device(name, path = ':memory:') {
      const existing = devices.get(name);
      if (existing) return existing;
      const id = addServerDevice(server, name, tick());
      const db = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC' });
      opened.push(db);
      setDeviceId(db, id);
      importSnapshot(db, JSON.parse(JSON.stringify(exportSnapshot(server))) as unknown[]);
      const device = { db, id, sent: new Set<string>(), resnapshots: [] };
      devices.set(name, device);
      return device;
    },
    close() {
      for (const db of opened) if (db.isOpen !== false) closeDatabase(db);
    },
  };
}

/**
 * Runs an operation on a device's copy and queues it. Returns the error code when core refuses it.
 * The device may run an earlier version, so steps and attachments are taken (`asMadeBefore`).
 */
export function local(world: SyncWorld, device: TestDevice, name: string, input: unknown, batchId?: string): string | null {
  try {
    asMadeBefore(() =>
      runLocalOperation(device.db, {
        opId: ulid(),
        name,
        input,
        at: world.tick(),
        actor: 'user',
        deviceId: device.id,
        ...(batchId !== undefined ? { batchId } : {}),
      }),
    );
    return null;
  } catch (error) {
    if (error instanceof RuleError) return error.code;
    throw error;
  }
}

/** Runs an operation straight on the server, as an earlier version's HTTP API would. Returns the error code when refused. */
export function onServer(world: SyncWorld, name: string, input: unknown): string | null {
  try {
    asMadeBefore(() => runOperation(world.server, { actor: 'user', now: world.tick() }, name, input));
    return null;
  } catch (error) {
    if (error instanceof RuleError) return error.code;
    throw error;
  }
}

/**
 * What a client does when its copy diverges: a snapshot, with the operations
 * the error says were answered taken off the queue.
 */
export function resnapshot(world: SyncWorld, device: TestDevice, error: unknown): void {
  if (!isReplicaDivergedError(error)) throw error;
  device.resnapshots.push(error.message);
  const answered = error.details['answered'];
  importSnapshot(device.db, JSON.parse(JSON.stringify(exportSnapshot(world.server))) as unknown[], {
    answered: Array.isArray(answered) ? answered.map(String) : [],
  });
  device.sent.clear();
}

/**
 * Sends the server every event the device has not seen, in commits of a few
 * events, as the server would. A copy that diverges takes a snapshot
 * (`resnapshot`), as a client does.
 */
export function deliver(world: SyncWorld, device: TestDevice, perCommit: number = 7): ReplicaResult[] {
  const results: ReplicaResult[] = [];
  for (;;) {
    const commits = commitMessagesAfter(world.server, getLastSeq(device.db), { limit: perCommit });
    if (commits.length === 0) return results;
    for (const commit of commits) {
      const wire = JSON.parse(JSON.stringify(commit)) as typeof commit;
      try {
        results.push(applyServerEvents(device.db, wire));
      } catch (error) {
        resnapshot(world, device, error);
        break;
      }
      for (const event of wire.events) device.sent.delete(event.opId);
    }
  }
}

/**
 * The device sends its next unsent queued operation; the server runs it
 * through `applyForSync` (the sync policy: applied, redirected, or dropped),
 * records the outcome as the server does, and answers with the commit and
 * then the result. Returns false when nothing was left to send.
 */
export function sendOne(world: SyncWorld, device: TestDevice): boolean {
  const next = listPending(device.db).find((op) => !device.sent.has(op.opId));
  if (next === undefined) return false;
  device.sent.add(next.opId);
  const ctx = {
    actor: next.actor,
    deviceId: device.id,
    opId: next.opId,
    now: new Date(next.at),
    // What the device had seen when it made the operation, as the hub passes it on.
    baseSeq: next.base,
    ...(next.batchId !== null ? { batchId: next.batchId } : {}),
  };
  let outcome: 'applied' | 'redirected' | 'dropped' = 'dropped';
  let code: string | null = null;
  try {
    const result = applyForSync(world.server, ctx, next.name, next.input);
    outcome = result.outcome;
    code = result.code ?? null;
  } catch (error) {
    if (!(error instanceof RuleError)) throw error;
    code = error.code;
  }
  if (process.env['SYNC_DEBUG'] && outcome !== 'applied') {
    console.log(outcome, next.name, JSON.stringify(next.input), code);
  }
  recordSyncOp(world.server, { opId: next.opId, deviceId: device.id, actor: next.actor, outcome, code, at: ctx.now.toISOString() });
  deliver(world, device);
  try {
    rebase(device.db, { events: [], answered: [next.opId] });
  } catch (error) {
    resnapshot(world, device, error);
  }
  device.sent.delete(next.opId);
  return true;
}

/** Everything sent and delivered until the device's queue is empty and it has every event. */
export function settle(world: SyncWorld, device: TestDevice): void {
  deliver(world, device);
  while (sendOne(world, device)) {
    // Each round sends one operation and takes the answer.
  }
  deliver(world, device);
}

/** Every synced table's rows, by table, as comparable text. Devices without their token hash. */
export function syncedState(db: AtlasDb): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const table of SNAPSHOT_TABLES) {
    const rows = selectRows(db, `SELECT * FROM ${table}`).map((row) => {
      const copy: Record<string, unknown> = { ...row };
      if (table === 'devices') {
        delete copy['token_hash'];
        delete copy['last_seen_at'];
      }
      return JSON.stringify(Object.keys(copy).sort().map((key) => [key, copy[key]]));
    });
    out[table] = rows.sort();
  }
  return out;
}

/** The whole event log, as stored, in order. */
export function storedLog(db: AtlasDb): unknown[] {
  return listEvents(db, { limit: 5000 }).map((event) => ({ ...event }));
}

/**
 * Every place in the database a token still sits: each table, the search
 * index's own tables and the sync tables included, read raw (blobs as
 * bytes), case ignored. Returns the names of the tables that hold it.
 */
export function tablesHolding(db: AtlasDb, token: string): string[] {
  const needle = token.toLowerCase();
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()
    .map((row) => String(row['name']));
  const decoder = new TextDecoder('latin1');
  return tables.filter((table) =>
    db
      .prepare(`SELECT * FROM "${table}"`)
      .all()
      .some((row) =>
        Object.values(row).some((value) => {
          const text = value instanceof Uint8Array ? decoder.decode(value) : String(value);
          return text.toLowerCase().includes(needle);
        }),
      ),
  );
}

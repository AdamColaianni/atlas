import {
  PROTOCOL_VERSION,
  RuleError,
  SNAPSHOT_TABLES,
  actorOfOpMessage,
  applyForSync,
  authenticateDevice,
  clientMessageSchema,
  closeDatabase,
  createDevice,
  currentSchemaVersion,
  exportSnapshot,
  fallbackTimeZone,
  findSyncOp,
  latestEventSeq,
  listDevices,
  openDatabase,
  recordSyncOp,
  revokeDevice,
  runOperation,
  toCommitMessages,
  wireEventsAfter,
  type AtlasDb,
  type OpMessage,
  type ServerMessage,
  type SnapshotLine,
} from '@atlas/core';
import { asMadeBefore } from '@atlas/core/fixtures';
import { MemoryTransport, type MemoryLink } from '../memory.js';

/**
 * A server for tests, built from core's functions alone, that speaks the
 * real wire messages over `MemoryTransport` links. It does what
 * docs/sync-design.md says the endpoint does ("The server side of an
 * operation") and nothing clever: the test drives every delivery.
 *
 * Made-up data only.
 */

export const START = new Date('2026-03-02T15:00:00.000Z');

/** One device's connection, as the server tracks it. */
interface ServerConnection {
  readonly link: MemoryLink;
  deviceId: string | null;
  /** The last `seq` sent on this connection; live pushes follow on from it. */
  sentSeq: number;
  live: boolean;
}

export interface TestServerOptions {
  /** Answer every `hello` with `resnapshot`, for the loop guard. */
  alwaysResnapshot?: boolean;
  /** The schema version the server claims; another than the device's is `upgrade-needed`. */
  schemaVersion?: number;
  /** The bound on one `commit` message, small to make catch-up take many messages. */
  commitBytes?: number;
}

export class TestServer {
  readonly db: AtlasDb;
  readonly options: TestServerOptions;
  private readonly connections = new Set<ServerConnection>();
  /** Every `op` received, in order, with the connection it came on: to count resends. */
  readonly received: { readonly opId: string; readonly link: MemoryLink }[] = [];
  /** How many snapshots were taken. */
  snapshots = 0;
  private time = START.getTime();

  constructor(options: TestServerOptions = {}) {
    this.options = options;
    this.db = openDatabase(':memory:', { now: START, timeZone: 'America/Sao_Paulo' });
  }

  /** The server's clock: one second further each call. */
  now(): Date {
    this.time += 1000;
    return new Date(this.time);
  }

  /** Adds a device as the command line does, and returns its id and token. */
  addDevice(name: string, kind: 'desktop' | 'phone' = 'phone'): { id: string; token: string } {
    const created = createDevice(this.db, { actor: 'system', now: this.now() }, { name, kind });
    this.pushAll();
    return { id: created.device.id, token: created.token };
  }

  revoke(deviceId: string): void {
    revokeDevice(this.db, { actor: 'system', now: this.now() }, { device: deviceId });
    this.pushAll();
  }

  /** A transport for a device: every link it opens carries `token` as its header. */
  transport(token: string | null): MemoryTransport {
    return new MemoryTransport({
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
      accept: (link) => this.accept(link),
    });
  }

  /** The snapshot a device fetches, as JSON lines would carry it. */
  snapshot(): SnapshotLine[] {
    this.snapshots++;
    return JSON.parse(JSON.stringify(exportSnapshot(this.db))) as SnapshotLine[];
  }

  /** Asks every live device on `link` (or all) to take a new snapshot, as a server that lost the tail of its log would. */
  askResnapshot(link?: MemoryLink): void {
    for (const connection of this.connections) {
      if (link !== undefined && connection.link !== link) continue;
      if (connection.live) this.send(connection, { type: 'resnapshot' });
    }
  }

  /** Runs an operation as an earlier version's HTTP API would, and pushes its events to every live device. */
  runDirect(name: string, input: unknown, opId?: string): string | null {
    try {
      asMadeBefore(() => runOperation(this.db, { actor: 'user', now: this.now(), ...(opId !== undefined ? { opId } : {}) }, name, input));
    } catch (error) {
      if (error instanceof RuleError) return error.code;
      throw error;
    }
    this.pushAll();
    return null;
  }

  close(): void {
    closeDatabase(this.db);
  }

  // ------------------------------------------------------------- the socket

  private accept(link: MemoryLink): void {
    const connection: ServerConnection = { link, deviceId: null, sentSeq: 0, live: false };
    this.connections.add(connection);
    link.attach({
      receive: (raw) => this.receive(connection, raw),
      closed: () => this.connections.delete(connection),
    });
  }

  private send(connection: ServerConnection, message: ServerMessage): void {
    connection.link.sendToClient(message);
  }

  private refuse(connection: ServerConnection, code: 'unauthorized' | 'revoked' | 'upgrade-needed' | 'protocol'): void {
    this.send(connection, { type: 'refused', code });
    connection.live = false;
    this.connections.delete(connection);
    connection.link.closeWhenDelivered();
  }

  private receive(connection: ServerConnection, raw: unknown): void {
    const parsed = clientMessageSchema.safeParse(raw);
    if (!parsed.success) return this.refuse(connection, 'protocol');
    const message = parsed.data;
    switch (message.type) {
      case 'hello': {
        if (connection.deviceId !== null) return this.refuse(connection, 'protocol');
        if (message.protocol !== PROTOCOL_VERSION) return this.refuse(connection, 'protocol');
        const schemaVersion = this.options.schemaVersion ?? currentSchemaVersion(this.db);
        if (message.schemaVersion !== schemaVersion) return this.refuse(connection, 'upgrade-needed');
        const header = connection.link.headers['authorization'];
        // As the real server: the token is read from the opening request's header and nowhere else.
        const token = header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;
        if (token === undefined) return this.refuse(connection, 'unauthorized');
        const device = authenticateDevice(this.db, token, this.now());
        if (device === null) {
          const revoked = listDevices(this.db).some((d) => d.revokedAt !== null && token.includes(d.id));
          return this.refuse(connection, revoked ? 'revoked' : 'unauthorized');
        }
        connection.deviceId = device.id;
        const seq = latestEventSeq(this.db);
        this.send(connection, {
          type: 'welcome',
          protocol: PROTOCOL_VERSION,
          schemaVersion,
          deviceId: device.id,
          seq,
          timeZone: fallbackTimeZone(this.db),
        });
        if (this.options.alwaysResnapshot === true || message.lastSeq > seq) {
          this.send(connection, { type: 'resnapshot' });
          return;
        }
        connection.sentSeq = message.lastSeq;
        this.push(connection);
        this.send(connection, { type: 'caught-up', seq: connection.sentSeq });
        connection.live = true;
        return;
      }
      case 'op':
        if (!connection.live || connection.deviceId === null) return this.refuse(connection, 'protocol');
        return this.runOp(connection, connection.deviceId, message);
      case 'ping':
        this.send(connection, { type: 'pong' });
        return;
      case 'last-seen-wanted':
        // Ignored, as by a server that does not know the question. `last-seen.test.ts` has the hub's answer.
        return;
    }
  }

  private runOp(connection: ServerConnection, deviceId: string, message: OpMessage): void {
    this.received.push({ opId: message.opId, link: connection.link });
    const device = listDevices(this.db).find((d) => d.id === deviceId);
    if (device === undefined || device.revokedAt !== null) return this.refuse(connection, 'revoked');
    const seen = findSyncOp(this.db, message.opId);
    if (seen !== null) {
      this.send(connection, {
        type: 'result',
        opId: message.opId,
        outcome: 'duplicate',
        recorded: seen.outcome,
        ...(seen.code !== null ? { code: seen.code } : {}),
      });
      return;
    }
    const serverNow = this.now();
    const at = new Date(message.at);
    const now = at.getTime() > serverNow.getTime() ? serverNow : at;
    if (message.agent !== undefined && device.kind !== 'desktop') {
      recordSyncOp(this.db, {
        opId: message.opId,
        deviceId,
        actor: actorOfOpMessage(message),
        outcome: 'dropped',
        code: 'forbidden',
        at: serverNow.toISOString(),
      });
      this.send(connection, { type: 'result', opId: message.opId, outcome: 'dropped', code: 'forbidden' });
      return;
    }
    const result = applyForSync(
      this.db,
      {
        actor: actorOfOpMessage(message),
        deviceId,
        opId: message.opId,
        now,
        baseSeq: Math.min(message.base, latestEventSeq(this.db)),
        ...(message.batchId ? { batchId: message.batchId } : {}),
      },
      message.name,
      message.input,
    );
    recordSyncOp(this.db, {
      opId: message.opId,
      deviceId,
      actor: actorOfOpMessage(message),
      outcome: result.outcome,
      code: result.code ?? null,
      at: serverNow.toISOString(),
    });
    this.pushAll();
    this.send(connection, {
      type: 'result',
      opId: message.opId,
      outcome: result.outcome,
      ...(result.code !== undefined ? { code: result.code } : {}),
    });
  }

  /** Sends a connection every event it has not had yet. */
  private push(connection: ServerConnection): void {
    for (;;) {
      const events = wireEventsAfter(this.db, connection.sentSeq, 50);
      if (events.length === 0) return;
      const first = events[0]?.seq ?? 0;
      // The event before the first one sent, read from the log, as core's `commitMessagesAfter` does.
      const after = Number(this.db.prepare(`SELECT COALESCE(max(seq), 0) AS seq FROM events WHERE seq < :first`).get({ first })?.['seq'] ?? 0);
      const options = { after, ...(this.options.commitBytes !== undefined ? { maxBytes: this.options.commitBytes } : {}) };
      for (const commit of toCommitMessages(events, options)) this.send(connection, commit);
      connection.sentSeq = events[events.length - 1]?.seq ?? connection.sentSeq;
    }
  }

  private pushAll(): void {
    for (const connection of this.connections) if (connection.live) this.push(connection);
  }
}

// ------------------------------------------------------------------ checks

/** Every synced table's rows, by table, as sorted comparable text. A device's own columns of `devices` are left out. */
export function syncedState(db: AtlasDb): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const table of SNAPSHOT_TABLES) {
    out[table] = db
      .prepare(`SELECT * FROM ${table}`)
      .all()
      .map((row) => {
        const copy: Record<string, unknown> = { ...row };
        if (table === 'devices') {
          delete copy['token_hash'];
          delete copy['last_seen_at'];
        }
        return JSON.stringify(Object.keys(copy).sort().map((key) => [key, copy[key]]));
      })
      .sort();
  }
  return out;
}

/** Pumps every link of these transports until nothing moves: opens, delivers both ways. */
export function pump(...transports: MemoryTransport[]): number {
  let moved = 0;
  for (let round = 0; round < 10_000; round++) {
    let now = 0;
    for (const transport of transports) {
      for (const link of transport.links) {
        if (link.isEnded) continue;
        if (!link.isOpen) {
          link.open();
          now++;
        }
        now += link.deliverToServer();
        now += link.deliverToClient();
      }
    }
    moved += now;
    if (now === 0) return moved;
  }
  throw new Error('The links never went quiet.');
}

/** Lets promises settle (a snapshot being fetched), then pumps, until nothing moves. */
export async function settle(...transports: MemoryTransport[]): Promise<void> {
  for (let round = 0; round < 100; round++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (pump(...transports) === 0) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (pump(...transports) === 0) return;
    }
  }
  throw new Error('Never settled.');
}

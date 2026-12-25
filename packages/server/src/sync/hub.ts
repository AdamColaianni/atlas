import {
  PROTOCOL_VERSION,
  RecordRefusedError,
  RuleError,
  ServerClosedError,
  actorOfOpMessage,
  applyForSync,
  authenticateDevice,
  classifyDeviceToken,
  clientMessageSchema,
  currentSchemaVersion,
  fallbackTimeZone,
  findSyncOp,
  idSchema,
  isLeftOut,
  latestEventSeq,
  listDevices,
  listEvents,
  meetDevice,
  noLongerLeftOut,
  noteDeviceHeard,
  noteHandedOut,
  noticeServerBehind,
  recordSyncOp,
  scrubUncompared,
  serverGate,
  takeRecord,
  toCommitMessages,
  wireEventsAfter,
  DEFAULT_COMMIT_BYTES,
  LAST_SEEN_GRANULARITY_MS,
  WIRE_LIMITS,
  eventServerTime,
  eventIdAt,
  type AtlasDb,
  type ClientMessage,
  type Device,
  type DigestsMessage,
  type HelloMessage,
  type OpMessage,
  type OperationContext,
  type OperationOutcome,
  type RecordMessage,
  type RefusalCode,
  type ResultMessage,
  type ServerGate,
  type ServerMessage,
  type SyncOpRecord,
  type WelcomeMessage,
} from '@atlas/core';
import { bearerToken } from '../guard.js';
import { boundKeptInput, notKept } from './kept.js';

/**
 * The server side of `GET /sync` (docs/sync-design.md, "The connection" and
 * "The server side of an operation"), with no socket in it. A transport
 * (the WebSocket route, or `connectMemory` in tests) hands the hub a
 * `SyncTransport` and gets back a `SyncConnection` to feed incoming text to.
 *
 * Everything the hub does with the database is synchronous, so one message
 * is handled to the end before the next: operations run in the order they
 * arrive, across all connections.
 *
 * A connection is authenticated before the hub takes it: the route checks
 * the `Authorization` header and answers 401 before the upgrade, then hands
 * over the device. A transport with no HTTP in front of it (a test's) gives
 * the header instead, and the hub checks it at once. Nothing a connection
 * sends later can carry a token.
 *
 * Every connection receives the whole event stream. That is safe only
 * because a connection is one of the user's own devices, authenticated and
 * not revoked: there is no agent mode for a connection. An `op` can be marked as
 * made for an agent, and then runs with the agent's rights, but what the
 * connection receives does not change. So revocation is checked before
 * every page of the log a connection is sent, not only on a timer.
 *
 * While the server is being restored from a backup, or a device has shown
 * that it holds more than the server (docs/restore.md, core's restore.ts),
 * no connection is caught up or live: no operation is run or answered, and
 * nothing is sent but the news of that, except that a device named for the
 * restore is asked to show, and then give, the part of the record the server
 * lacks. A device's word that it holds more shuts nothing: it is first asked
 * to show the event (`#check`). Whether the
 * server is in that state is read from the database before each thing the
 * hub does (`#checkGate`), since the command line opens and ends it too.
 */

/** What the hub needs from a socket. */
export interface SyncTransport {
  /** Sends one message, as JSON text. */
  send(text: string): void;
  /** Closes the connection. The transport then calls `SyncConnection.closed`. */
  close(code: number, reason: string): void;
  /** Bytes sent but not yet written out. Catch-up waits while this is above the hub's limit. */
  readonly bufferedAmount?: number;
}

/** Who opened the connection. One of the two is needed; with neither, the connection is refused. */
export interface SyncUpgrade {
  /** The device the opening request's token belongs to, when whoever attaches has already checked it (the route). */
  readonly device?: Device | undefined;
  /** The raw `Authorization` header, for a transport with no HTTP in front of it. The hub checks it on attach. */
  readonly authorization?: string | undefined;
}

/** The hub's side of one connection. */
export interface SyncConnection {
  /** One incoming message, as the text the device sent. */
  receive(text: string): void;
  /** The transport has closed. Safe to call more than once. */
  closed(): void;
  /** The authenticated device, or null when the connection was refused on attach. */
  readonly device: Device | null;
  readonly state: ConnectionState;
}

/**
 * `checking`: the device says it holds more than the log, and is being asked to show it.
 * `restoring`: it was named for the restore under way; its connection is kept until that is done.
 */
export type ConnectionState = 'hello' | 'catching-up' | 'live' | 'checking' | 'restoring' | 'closed';

export interface SyncHubOptions {
  /** The server's clock. A device's `at` later than this is replaced by it. */
  readonly now?: () => Date;
  /** Where unexpected errors and dropped messages are reported. Never given a token or an operation's input. */
  readonly log?: (level: 'warn' | 'error', message: string, details?: Readonly<Record<string, unknown>>) => void;
  /** How often to look for changes made another way, revoked devices, and silent connections. */
  readonly pollMs?: number;
  /** A connection that has not sent `hello` by then is closed. */
  readonly helloTimeoutMs?: number;
  /** A connection that sent nothing (not even `ping`) for this long is closed. */
  readonly idleTimeoutMs?: number;
  /** The largest incoming message, in bytes. A larger one closes the connection (1009). */
  readonly maxMessageBytes?: number;
  /** The bound on one outgoing `commit` message, in characters of JSON. */
  readonly commitBytes?: number;
  /** Events read from the log at a time. */
  readonly pageSize?: number;
  /** Messages (operations and pings alike) a connection may send per second, on average. More wait their turn. */
  readonly opsPerSecond?: number;
  /** Messages a connection may send at once before the rate applies: a queue sent after catch-up. */
  readonly opBurst?: number;
  /** Messages waiting their turn on one connection before it is closed (1008). */
  readonly maxQueuedMessages?: number;
  /** Bytes of messages waiting their turn on one connection before it is closed (1008). */
  readonly maxQueuedBytes?: number;
  /** Outgoing bytes buffered on a connection above which the hub waits before sending more of the log. */
  readonly highWaterBytes?: number;
  /** Open connections one device may hold, those that have not said `hello` included; a new one closes the oldest beyond this. */
  readonly maxConnectionsPerDevice?: number;
  /** Characters of refused operations' inputs kept for one device in one window. Once used up, only sizes are kept (see kept.ts). */
  readonly keptCharsPerDevice?: number;
  /** The length of that window. */
  readonly keptWindowMs?: number;
  /** Unexpected failures of one operation before the server gives up, records it as dropped, and answers. */
  readonly maxInternalFailures?: number;
}

/**
 * The largest `record` message taken, in bytes. A batch is bounded like a
 * `commit`, but one event travels whole, and it may be larger than the
 * operation that made it. Only a device that was asked for one may send it.
 */
export const MAX_RECORD_BYTES = 8 * 1024 * 1024;

/** WebSocket close codes the hub uses. */
export const CLOSE = {
  normal: 1000,
  goingAway: 1001,
  policy: 1008,
  tooBig: 1009,
  /** Something failed on the server; the device keeps its queue and tries again after a backoff. */
  internal: 1011,
  tryAgainLater: 1013,
} as const;

/** Result codes the hub adds to the core's rule codes. */
export const RESULT_CODES = {
  /**
   * Not a conflict: the message failed its schema, named no operation, or
   * its input failed the operation's schema. Recorded with the name and
   * input it carried, so what was typed is kept on the server before the
   * device drops it.
   */
  malformed: 'malformed',
  /**
   * The operation id is already recorded for another device or actor.
   * Answered with no `recorded` field, and nothing is written: the device
   * keeps the operation queued and reports an error.
   */
  conflictId: 'conflict_id',
  /** The operation failed on the server every time it was tried; it is recorded, with its name and input, and dropped. */
  internal: 'internal',
} as const;

const DEFAULTS = {
  pollMs: 1000,
  helloTimeoutMs: 10_000,
  idleTimeoutMs: 120_000,
  maxMessageBytes: 1024 * 1024,
  commitBytes: DEFAULT_COMMIT_BYTES,
  pageSize: 500,
  opsPerSecond: 200,
  opBurst: 2000,
  maxQueuedMessages: 10_000,
  maxQueuedBytes: 16 * 1024 * 1024,
  highWaterBytes: 4 * 1024 * 1024,
  maxConnectionsPerDevice: 4,
  keptCharsPerDevice: 4_000_000,
  keptWindowMs: 60 * 60 * 1000,
  maxInternalFailures: 5,
} as const;

/** Pages of the log sent to one connection before letting other work run. */
const PAGES_PER_TURN = 4;
/** Operation ids whose internal failures are counted at once; the oldest is forgotten beyond this. */
const FAILURES_KEPT = 10_000;

type Incoming =
  | { readonly kind: 'message'; readonly message: ClientMessage; readonly bytes: number }
  | {
      readonly kind: 'malformed';
      readonly type: string | null;
      readonly opId: string | null;
      readonly name: string | null;
      /** The `input` the message carried, if any: kept in the record, never logged. */
      readonly input: unknown;
      readonly why: string;
      readonly bytes: number;
    };

interface PendingResult {
  /** Sent once the connection has been sent every event up to here. */
  readonly needSeq: number;
  readonly message: ResultMessage;
}

class Connection implements SyncConnection {
  state: ConnectionState = 'hello';
  device: Device | null = null;
  /** The last `seq` sent on this connection. */
  sentSeq = 0;
  /** During a restore, or while checking: the batch asked for and not yet received. */
  asked: { readonly type: 'digests' | 'record'; readonly after: number } | null = null;
  /** While checking: the newest event both logs hold is between these two numbers. `low` 0: none found yet. */
  common = { low: 0, high: 0 };
  readonly inbox: Incoming[] = [];
  inboxBytes = 0;
  readonly results: PendingResult[] = [];
  /** A pump or a drain waiting on a timer. */
  pumpTimer: NodeJS.Timeout | NodeJS.Immediate | null = null;
  drainTimer: NodeJS.Timeout | null = null;
  readonly openedAt: number;
  lastHeard: number;
  /** The device's `last_seen_at` is recent enough until this time: its row is not looked at before. */
  notedUntil = 0;
  /** Once it has asked for the last-heard times: the one it was last sent for each device. */
  told: Map<string, string> | null = null;
  /** When it was last sent any. */
  toldAt: number | null = null;
  tokens: number;
  lastRefill: number;

  constructor(
    readonly hub: SyncHub,
    readonly transport: SyncTransport,
    now: number,
    burst: number,
  ) {
    this.openedAt = now;
    this.lastHeard = now;
    this.tokens = burst;
    this.lastRefill = now;
  }

  receive(text: string): void {
    this.hub.receive(this, text);
  }

  closed(): void {
    this.hub.detach(this);
  }
}

export class SyncHub {
  readonly #db: AtlasDb;
  readonly #now: () => Date;
  readonly #log: NonNullable<SyncHubOptions['log']>;
  readonly #o: Required<Omit<SyncHubOptions, 'now' | 'log'>>;
  readonly #schemaVersion: number;
  readonly #connections = new Set<Connection>();
  /** Unexpected failures so far, by operation id. In memory: a restart starts the count again, which only means more tries. */
  readonly #failures = new Map<string, number>();
  /** Characters of refused inputs kept for each device in its current window. One entry per device. */
  readonly #kept = new Map<string, { since: number; chars: number; full: boolean }>();
  #timer: NodeJS.Timeout | null = null;
  #closed = false;
  /** The state of the gate the open connections were made under. */
  #gateKey: string;
  /** Devices already warned about under this gate. A device that is stopped asks again and again. */
  readonly #warned = new Set<string>();
  /** True while the hub is handling something; work that arrives meanwhile waits in `#deferred`. */
  #busy = false;
  readonly #deferred: (() => void)[] = [];

  constructor(db: AtlasDb, options: SyncHubOptions = {}) {
    this.#db = db;
    this.#now = options.now ?? (() => new Date());
    this.#log = options.log ?? (() => undefined);
    this.#o = {
      pollMs: options.pollMs ?? DEFAULTS.pollMs,
      helloTimeoutMs: options.helloTimeoutMs ?? DEFAULTS.helloTimeoutMs,
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs,
      maxMessageBytes: options.maxMessageBytes ?? DEFAULTS.maxMessageBytes,
      commitBytes: options.commitBytes ?? DEFAULTS.commitBytes,
      pageSize: options.pageSize ?? DEFAULTS.pageSize,
      opsPerSecond: options.opsPerSecond ?? DEFAULTS.opsPerSecond,
      opBurst: options.opBurst ?? DEFAULTS.opBurst,
      maxQueuedMessages: options.maxQueuedMessages ?? DEFAULTS.maxQueuedMessages,
      maxQueuedBytes: options.maxQueuedBytes ?? DEFAULTS.maxQueuedBytes,
      highWaterBytes: options.highWaterBytes ?? DEFAULTS.highWaterBytes,
      maxConnectionsPerDevice: options.maxConnectionsPerDevice ?? DEFAULTS.maxConnectionsPerDevice,
      keptCharsPerDevice: options.keptCharsPerDevice ?? DEFAULTS.keptCharsPerDevice,
      keptWindowMs: options.keptWindowMs ?? DEFAULTS.keptWindowMs,
      maxInternalFailures: options.maxInternalFailures ?? DEFAULTS.maxInternalFailures,
    };
    this.#schemaVersion = currentSchemaVersion(db);
    this.#gateKey = serverGate(db).key;
  }

  /** Open connections, in any state. */
  get connectionCount(): number {
    return this.#connections.size;
  }

  /**
   * Takes a new connection for a device. Nothing is sent until the device
   * says `hello`. A connection with no device and no valid `Authorization`
   * header is refused here, before it can wait for anything, so the only
   * connections the hub ever holds are authenticated ones, at most
   * `maxConnectionsPerDevice` for each device.
   */
  attach(transport: SyncTransport, upgrade: SyncUpgrade = {}): SyncConnection {
    const connection = new Connection(this, transport, this.#clock(), this.#o.opBurst);
    if (this.#closed) {
      connection.state = 'closed';
      transport.close(CLOSE.goingAway, 'server closing');
      return connection;
    }
    const known = upgrade.device ?? this.#authenticate(upgrade.authorization);
    if (known === 'revoked' || known === null) {
      this.#refuse(connection, known ?? 'unauthorized', known === 'revoked' ? 'This device has been revoked.' : 'A valid device token is required.');
      return connection;
    }
    connection.device = known;
    this.#connections.add(connection);
    this.#limitPerDevice(connection);
    if (this.#timer === null) {
      this.#timer = setInterval(() => this.tick(), this.#o.pollMs);
      this.#timer.unref();
    }
    return connection;
  }

  /**
   * Sends every connection the events it has not had yet. Called after each
   * operation the hub runs, after each HTTP request that may have written,
   * and on the timer for writes by another process (the command line).
   */
  flush(): void {
    this.#enter(() => this.#flush());
  }

  #flush(): void {
    if (this.#connections.size === 0) return;
    if (this.#checkGate().phase !== 'open') return;
    const latest = latestEventSeq(this.#db);
    // One query for every connection: a device revoked by any route is cut off before the next page it would get.
    const revoked = this.#revokedIds();
    for (const connection of [...this.#connections]) {
      if (connection.state !== 'catching-up' && connection.state !== 'live') continue;
      if (connection.device !== null && revoked.has(connection.device.id)) {
        this.#refuse(connection, 'revoked', 'This device has been revoked.');
        continue;
      }
      if (connection.pumpTimer !== null) continue;
      if (connection.state === 'live' && connection.sentSeq >= latest && connection.results.length === 0) continue;
      this.#pump(connection, revoked);
    }
  }

  /**
   * The timer's work, also callable from tests: cut off revoked devices,
   * close silent connections, and flush changes made another way.
   */
  tick(): void {
    this.#enter(() => this.#tick());
  }

  #tick(): void {
    const now = this.#clock();
    const revoked = this.#revokedIds();
    for (const connection of [...this.#connections]) {
      if (connection.device !== null && revoked.has(connection.device.id)) {
        this.#refuse(connection, 'revoked', 'This device has been revoked.');
      } else if (connection.state === 'hello' && now - connection.openedAt > this.#o.helloTimeoutMs) {
        this.#close(connection, CLOSE.policy, 'no hello');
      } else if (now - connection.lastHeard > this.#o.idleTimeoutMs) {
        this.#close(connection, CLOSE.goingAway, 'idle');
      }
    }
    this.#flush();
  }

  /** Closes every connection and stops the timer. Later connections are turned away. */
  close(): void {
    this.#deferred.length = 0;
    this.#closed = true;
    for (const connection of [...this.#connections]) this.#close(connection, CLOSE.goingAway, 'server closing');
    this.#stopTimer();
  }

  // ------------------------------------------------------------- incoming

  /** @internal Called by `Connection.receive`. */
  receive(connection: Connection, text: string): void {
    if (connection.state === 'closed') return;
    connection.lastHeard = this.#clock();
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > (connection.state === 'restoring' || connection.state === 'checking' ? Math.max(MAX_RECORD_BYTES, this.#o.maxMessageBytes) : this.#o.maxMessageBytes)) {
      this.#close(connection, CLOSE.tooBig, 'message too big');
      return;
    }
    if (connection.inbox.length >= this.#o.maxQueuedMessages || connection.inboxBytes + bytes > this.#o.maxQueuedBytes) {
      this.#log('warn', 'sync: a connection sent more than it may queue; closing it', { deviceId: connection.device?.id ?? null });
      this.#close(connection, CLOSE.policy, 'too many messages');
      return;
    }
    connection.inbox.push(parseIncoming(text, bytes));
    connection.inboxBytes += bytes;
    this.#enter(() => {
      this.#noteHeard(connection);
      this.#drain(connection);
    });
  }

  /**
   * Any message shows that its device is there, so `last_seen_at` follows a
   * connection that stays open for days. Written at most once a minute for
   * a device, and looked at no more often for a connection. It is not worth a
   * connection: one that cannot be written is left until the next minute.
   */
  #noteHeard(connection: Connection): void {
    const now = this.#now();
    if (connection.device === null || now.getTime() < connection.notedUntil) return;
    connection.notedUntil = now.getTime() + LAST_SEEN_GRANULARITY_MS;
    try {
      const seen = noteDeviceHeard(this.#db, connection.device.id, now);
      if (seen !== null) connection.notedUntil = Date.parse(seen) + LAST_SEEN_GRANULARITY_MS;
    } catch (error) {
      this.#log('warn', 'sync: when a device was last heard from could not be noted', { error: describe(error), deviceId: connection.device.id });
    }
  }

  /** @internal Called by `Connection.closed`. */
  detach(connection: Connection): void {
    if (connection.state !== 'closed') connection.state = 'closed';
    this.#forget(connection);
  }

  /**
   * Runs work now, or after the work in progress when called from inside it
   * (a transport that delivers synchronously, a send that triggers a
   * receive). So nothing the hub does is ever interleaved with anything
   * else it does: a page of the log is sent and counted before anything
   * else reads where a connection stands.
   */
  #enter(work: () => void): void {
    this.#deferred.push(work);
    if (this.#busy) return;
    this.#busy = true;
    try {
      for (let next = this.#deferred.shift(); next !== undefined; next = this.#deferred.shift()) {
        try {
          next();
        } catch (error) {
          this.#log('error', 'sync: the hub failed', { error: describe(error) });
        }
      }
    } finally {
      this.#busy = false;
    }
  }

  /** Handles queued messages in order, as fast as the connection's rate allows. */
  #drain(connection: Connection): void {
    while (connection.inbox.length > 0 && connection.state !== 'closed') {
      const next = connection.inbox[0];
      if (next === undefined) break;
      // Every message counts against the rate, pings included, so none is a way to make the server work for free.
      if (connection.state !== 'hello' && !this.#takeToken(connection)) {
        if (connection.drainTimer === null) {
          const wait = Math.ceil(1000 / this.#o.opsPerSecond);
          connection.drainTimer = setTimeout(() => {
            connection.drainTimer = null;
            this.#enter(() => this.#drain(connection));
          }, wait);
          connection.drainTimer.unref();
        }
        return;
      }
      connection.inbox.shift();
      connection.inboxBytes -= next.bytes;
      try {
        this.#handle(connection, next);
      } catch (error) {
        // A bug in the hub itself. It must not take the process down or leave the device waiting in silence.
        this.#log('error', 'sync: a message could not be handled', { error: describe(error), deviceId: connection.device?.id ?? null });
        this.#close(connection, CLOSE.internal, 'internal error');
      }
    }
  }

  #takeToken(connection: Connection): boolean {
    const now = this.#clock();
    const refill = ((now - connection.lastRefill) / 1000) * this.#o.opsPerSecond;
    connection.tokens = Math.min(this.#o.opBurst, connection.tokens + refill);
    connection.lastRefill = now;
    if (connection.tokens < 1) return false;
    connection.tokens -= 1;
    return true;
  }

  #handle(connection: Connection, incoming: Incoming): void {
    if (connection.state === 'hello') {
      if (incoming.kind === 'message' && incoming.message.type === 'hello') {
        this.#hello(connection, incoming.message);
      } else {
        this.#refuse(connection, 'protocol', 'The first message must be hello.');
      }
      return;
    }
    // The restore may have been opened, or ended, since this connection was made: then it has just been closed.
    this.#checkGate();
    if ((connection.state as ConnectionState) === 'closed') return;
    if (connection.state === 'restoring' || connection.state === 'checking') {
      if (incoming.kind === 'message' && (incoming.message.type === 'record' || incoming.message.type === 'digests')) {
        const { asked } = connection;
        if (asked === null || incoming.message.type !== asked.type || incoming.message.after !== asked.after) {
          this.#refuse(connection, 'protocol', 'That part of the record was not asked for.');
          return;
        }
        connection.asked = null;
        if (connection.state === 'restoring') this.#takeBack(connection, incoming.message);
        else this.#check(connection, incoming.message);
      } else if (incoming.kind === 'message' && incoming.message.type === 'ping') this.#send(connection, { type: 'pong' });
      else this.#refuse(connection, 'protocol', 'While the server is being restored, or a device is asked what it holds, it sends that and nothing else.');
      return;
    }
    if (incoming.kind === 'malformed') {
      this.#malformed(connection, incoming);
      return;
    }
    const { message } = incoming;
    switch (message.type) {
      case 'hello':
        this.#refuse(connection, 'protocol', 'hello is sent once, first.');
        return;
      case 'record':
      case 'digests':
        // Taking a record back skips every rule, so the door is shut unless the owner opened it for this device.
        this.#refuse(connection, 'protocol', 'This server is not taking a record back.');
        return;
      case 'ping':
        this.#send(connection, { type: 'pong' });
        this.#tellLastSeen(connection);
        return;
      case 'last-seen-wanted':
        connection.told ??= new Map();
        this.#tellLastSeen(connection);
        return;
      case 'op':
        this.#operation(connection, message);
        return;
    }
  }

  // ------------------------------------------------------------- handshake

  /** The device an `Authorization` header belongs to, for a transport that has no HTTP in front of it. */
  #authenticate(header: string | undefined): Device | 'revoked' | null {
    const token = header === undefined ? null : bearerToken(header);
    if (token === null) return null;
    const status = classifyDeviceToken(this.#db, token).status;
    if (status === 'revoked') return 'revoked';
    // `authenticateDevice` also keeps `last_seen_at` current.
    return status === 'valid' ? authenticateDevice(this.#db, token, this.#now()) : null;
  }

  #hello(connection: Connection, hello: HelloMessage): void {
    // The device was authenticated before the connection was taken. A token in `hello` is never read.
    const device = connection.device;
    if (device === null) {
      this.#refuse(connection, 'unauthorized', 'A valid device token is required.');
      return;
    }
    if (this.#revokedIds().has(device.id)) {
      this.#refuse(connection, 'revoked', 'This device has been revoked.');
      return;
    }
    const seq = latestEventSeq(this.#db);
    // The device has events this log does not: its number is beyond the log, or the log's event of that number is
    // another one (the log grew again after it lost what the device holds). It belongs to another server, or this
    // one lost writes or was restored from a backup.
    // `last` is read whatever `lastSeq` says: a copy may hold events past the number it gives.
    const mine = hello.last === undefined || hello.last.seq > seq ? null : eventIdAt(this.#db, hello.last.seq);
    const ahead = hello.lastSeq > seq || (hello.last !== undefined && (hello.last.seq > seq || (mine !== null && mine !== hello.last.id)));
    let gate = this.#checkGate();
    const leftOut = isLeftOut(this.#db, device.id);
    if (hello.protocol !== PROTOCOL_VERSION) {
      this.#refuse(connection, 'protocol', `This server speaks protocol ${PROTOCOL_VERSION}.`);
      return;
    }
    if (hello.schemaVersion !== this.#schemaVersion) {
      this.#refuse(connection, 'upgrade-needed', `This server is at schema version ${this.#schemaVersion}.`);
      return;
    }
    // In none of these does the device lose anything: it keeps its copy and its queue and stops. It is never told
    // to take a snapshot, which would remove what only it still holds.
    const welcome = (extra: Pick<WelcomeMessage, 'ahead' | 'restore'>): void =>
      this.#send(connection, {
        type: 'welcome',
        protocol: PROTOCOL_VERSION,
        schemaVersion: this.#schemaVersion,
        deviceId: device.id,
        seq,
        timeZone: fallbackTimeZone(this.#db),
        ...extra,
      });
    if (gate.phase === 'restoring') {
      const met = meetDevice(this.#db, device.id, hello, this.#now());
      gate = this.#checkGate();
      if (met === 'unnamed' || met === 'disagrees') {
        welcome({ restore: met === 'unnamed' ? 'waiting' : 'disagree' });
        this.#close(connection, CLOSE.normal, 'being restored');
        // Its record may have shown another connected device to disagree.
        this.#askForRecords(gate);
        return;
      }
      if (gate.phase !== 'open') {
        welcome({ restore: 'giving' });
        connection.state = 'restoring';
        this.#askForRecords(gate);
        return;
      }
      // It was the last one waited for: the server takes changes again, and this device goes on like any other.
    } else if (gate.phase === 'behind') {
      welcome({ restore: 'behind', ...(ahead ? { ahead: true as const } : {}) });
      this.#close(connection, CLOSE.normal, ahead ? 'ahead of this log' : 'behind a device');
      return;
    } else if (ahead) {
      // Its word alone shuts nothing: it is asked to show an event this log lacks right after one the log holds. A
      // device the owner finished a restore without is not asked, and neither is one that names no such event.
      const high = hello.last === undefined || mine === hello.last.id ? 0 : Math.min(seq, hello.last.seq > seq ? seq : hello.last.seq - 1);
      if (leftOut || high < 1) {
        this.#warnOnce(device.id, 'sync: a device holds events this log does not, and was not asked for them', { deviceSeq: hello.lastSeq, seq });
        welcome({ restore: 'disagree', ahead: true });
        this.#close(connection, CLOSE.normal, 'ahead of this log');
        return;
      }
      welcome({ restore: 'checking', ahead: true });
      connection.state = 'checking';
      connection.common = { low: 0, high };
      this.#ask(connection, 'digests', high, 1);
      return;
    }
    // Only an event this log holds shows that the device is in step again. A bare number shows nothing.
    if (leftOut && mine !== null) noLongerLeftOut(this.#db, device.id);
    welcome({});
    connection.sentSeq = hello.lastSeq;
    connection.state = 'catching-up';
    this.#pump(connection);
  }

  // --------------------------------------------------------------- restore

  /**
   * Whether changes are taken now. When that has changed since the open
   * connections were made (by this hub, or by the command line in another
   * process), they are closed: each device connects again and is told how
   * things stand.
   */
  #checkGate(): ServerGate {
    const gate = serverGate(this.#db);
    if (gate.key !== this.#gateKey) {
      this.#gateKey = gate.key;
      this.#warned.clear();
      for (const connection of [...this.#connections]) {
        if (connection.state !== 'hello') this.#close(connection, CLOSE.goingAway, gate.phase === 'open' ? 'restored' : 'being restored');
      }
    }
    return gate;
  }

  #ask(connection: Connection, type: 'digests' | 'record', after: number, limit: number = WIRE_LIMITS.digests): void {
    connection.asked = { type, after };
    this.#send(connection, type === 'record' ? { type: 'record-wanted', after } : { type: 'digests-wanted', after, limit });
  }

  /** Warns once for each device until the gate next changes. */
  #warnOnce(deviceId: string, message: string, details: Readonly<Record<string, unknown>> = {}): void {
    if (this.#warned.has(deviceId)) return;
    this.#warned.add(deviceId);
    this.#log('warn', message, { deviceId, ...details });
  }

  /**
   * One answer from a device that says it holds more than this log. The
   * newest event both hold is looked for, by halves, and then the device
   * is asked for what follows it. An event there that this log does not have
   * under that number shows that the log lost its end: from here no change is
   * taken from anyone, so the two records do not grow further apart.
   */
  #check(connection: Connection, message: RecordMessage | DigestsMessage): void {
    const device = connection.device;
    if (device === null) return;
    const { common } = connection;
    const shared = message.afterId !== null && message.afterId === eventIdAt(this.#db, message.after);
    if (message.type === 'digests') {
      if (shared) common.low = message.after;
      else common.high = message.after - 1;
      if (common.high < 1) this.#notShown(connection, device);
      else if (common.low >= common.high) this.#ask(connection, 'record', common.low);
      else this.#ask(connection, 'digests', Math.ceil((common.low + common.high) / 2), 1);
      return;
    }
    const next = message.events[0];
    if (!shared || next === undefined || next.seq !== message.after + 1 || next.id === eventIdAt(this.#db, next.seq)) {
      this.#notShown(connection, device);
      return;
    }
    const { grewApart } = noticeServerBehind(this.#db, device.id, this.#now(), message.after);
    this.#log(
      'warn',
      grewApart
        ? 'sync: a device holds events this log lost, and this server has made changes of its own since the backup. The two cannot be joined: put the backup in place again and run "atlas restored" before the server starts'
        : 'sync: a device holds events this log does not; the log lost writes or was restored from a backup. Run "atlas restored <device name>..."',
      { deviceId: device.id, common: message.after, seq: latestEventSeq(this.#db) },
    );
    // Closes every connection, this one included. Each device connects again and is told how things stand.
    this.#checkGate();
  }

  /** It said it holds more and could not show it: it stops, and nothing else changes. */
  #notShown(connection: Connection, device: Device): void {
    this.#warnOnce(device.id, 'sync: a device said it holds events this log does not, and did not show one that follows an event of this log');
    this.#send(connection, { type: 'record-refused' });
    this.#close(connection, CLOSE.normal, 'records disagree');
  }

  /**
   * Asks each connected device for what the restore needs of it next: the
   * digests of its events, while the records are being compared, and then,
   * from the one that holds the most, the events. Turns away one whose record
   * has shown not to be the server's, or not another's. Two devices may be
   * asked for the same events: whichever answers first is taken, and the
   * other is asked again from there.
   */
  #askForRecords(gate: ServerGate): void {
    for (const connection of [...this.#connections]) {
      if (connection.state !== 'restoring') continue;
      const device = gate.restore?.devices.find((known) => known.id === connection.device?.id);
      if (device?.state === 'disagrees') this.#refuseRecord(connection);
      else if (connection.asked !== null) continue;
      else if (device?.state === 'showing') this.#ask(connection, 'digests', device.shownTo);
      else if (device?.state === 'giving') this.#ask(connection, 'record', latestEventSeq(this.#db));
    }
  }

  #refuseRecord(connection: Connection): void {
    this.#warnOnce(connection.device?.id ?? '', "sync: a device's record is not a continuation of this server's, or not another named device's; nothing was taken from it");
    this.#send(connection, { type: 'record-refused' });
    this.#close(connection, CLOSE.normal, 'records disagree');
  }

  /** Digests, or one batch of the record, from a device that was asked for it. Core checks everything again as it writes. */
  #takeBack(connection: Connection, message: RecordMessage | DigestsMessage): void {
    const device = connection.device;
    if (device === null) return;
    if (this.#revokedIds().has(device.id)) {
      this.#refuse(connection, 'revoked', 'This device has been revoked.');
      return;
    }
    try {
      takeRecord(this.#db, device.id, message, this.#now());
    } catch (error) {
      if (!(error instanceof RecordRefusedError)) throw error;
      if (error.reason === 'mismatch') this.#refuseRecord(connection);
      else this.#refuse(connection, error.reason === 'revoked' ? 'revoked' : 'protocol', error.message);
      return;
    }
    // The record may hold a revocation. When this was the last batch, every connection closes here and starts again.
    this.#cutRevoked(this.#revokedIds());
    this.#askForRecords(this.#checkGate());
  }

  /** A device reconnecting before its old socket is noticed gone: keep its newest connections, close the oldest. */
  #limitPerDevice(connection: Connection): void {
    const id = connection.device?.id;
    const mine = [...this.#connections].filter((open) => open.device?.id === id && open.state !== 'closed');
    for (const old of mine.slice(0, Math.max(0, mine.length - this.#o.maxConnectionsPerDevice))) {
      this.#close(old, CLOSE.policy, 'too many connections');
    }
  }

  // ------------------------------------------------------------ operations

  /** The steps of docs/sync-design.md, "The server side of an operation", in its order. */
  #operation(connection: Connection, op: OpMessage): void {
    const device = connection.device;
    if (device === null) return;
    // 1. A revoked device.
    if (this.#revokedIds().has(device.id)) {
      this.#refuse(connection, 'revoked', 'This device has been revoked.');
      return;
    }
    const actor = actorOfOpMessage(op);
    // 2. An operation id seen before is answered from its record, but only to the device and actor that sent it.
    //    Then an agent's mark from anything but a desktop, which is dropped and kept.
    const recorded = findSyncOp(this.#db, op.opId);
    if (recorded !== null) {
      // Its own, or one it sent as the device its copy was before a new token (`sentAs`): the same copy, the same
      // operation. An id that another writer used is neither, and is refused.
      if ((recorded.deviceId !== device.id && !sentBefore(op, recorded.deviceId)) || recorded.actor !== actor) {
        this.#notYours(connection, op.opId, op.name);
        return;
      }
      this.#duplicate(connection, recorded);
      return;
    }
    if (op.agent !== undefined && device.kind !== 'desktop') {
      // As over HTTP: only the desktop hosts the agent tools. Nothing runs. The device lets go of the
      // operation on this answer, so what it carried is kept in the record, for the user alone to read.
      this.#log('warn', "sync: dropped an agent's operation sent from a device that is not a desktop", {
        name: op.name,
        opId: op.opId,
        deviceId: device.id,
      });
      this.#settle(connection, op.opId, actor, 'dropped', 'forbidden', { name: op.name, input: op.input });
      return;
    }
    // 3. Run it through the conflict policy.
    const latest = latestEventSeq(this.#db);
    // What the device says it had seen. It cannot have seen more than the log holds, so a larger number is
    // cut down to that. The number is the device's own word and decides only how cautiously its own
    // operation is treated (core's `sync-seen.ts`); no check of what an actor may read looks at it.
    const baseSeq = Math.min(op.base, latest);
    const ctx: OperationContext = {
      actor,
      deviceId: device.id,
      opId: op.opId,
      now: this.#timeOf(op, baseSeq),
      baseSeq,
      ...(op.batchId === undefined ? {} : { batchId: op.batchId }),
    };
    let outcome: OperationOutcome;
    let code: string | null;
    try {
      // A scrub whose wording this server never had, since a restore, has a rule of its own.
      const result = scrubUncompared(this.#db, ctx, op.name, op.input) ?? applyForSync(this.#db, ctx, op.name, op.input);
      outcome = result.outcome;
      code = result.code ?? null;
    } catch (error) {
      if (error instanceof ServerClosedError) {
        // The command line opened a restore a moment ago. Nothing ran and nothing is answered: the device keeps the operation.
        this.#checkGate();
        this.#close(connection, CLOSE.tryAgainLater, 'being restored');
        return;
      }
      this.#failed(connection, op, actor, error);
      return;
    }
    this.#failures.delete(op.opId);
    // 4 and 5. Record it, send the events everywhere, then the result to the sender.
    this.#settle(connection, op.opId, actor, outcome, code);
  }

  /**
   * The time an operation is stamped with: the device's `at`, kept between
   * two times the server knows. It is never later than the server's clock (a
   * device clock that runs ahead). And it is never earlier than the server's
   * own time for the last event the device had seen (its base): the device
   * made the operation after applying that event, so a time before it means
   * the device's clock runs behind, and the nearest time that can be true is
   * used. A device that has seen nothing (base 0) keeps its own time.
   *
   * No rule depends on this time: the rules that ask what a device had seen
   * read its base. It is only what history and the rows show.
   */
  #timeOf(op: OpMessage, baseSeq: number): Date {
    const serverNow = this.#now();
    const at = new Date(op.at);
    if (at.getTime() > serverNow.getTime()) return serverNow;
    const seen = baseSeq === 0 ? null : eventServerTime(this.#db, baseSeq);
    if (seen === null) return at;
    const floor = Math.min(new Date(seen).getTime(), serverNow.getTime());
    return at.getTime() < floor ? new Date(floor) : at;
  }

  /** `applyForSync` threw: a malformed message, the crash window, or something unexpected. */
  #failed(connection: Connection, op: OpMessage, actor: string, error: unknown): void {
    const device = connection.device;
    if (device === null) return;
    if (error instanceof RuleError && error.code === 'duplicate_operation') {
      // Its events are in the log but its record is not: the server stopped between the two. Only the
      // device and actor that wrote those events may have that recorded; anyone else reused an id.
      const events = listEvents(this.#db, { opId: op.opId, limit: 1000 });
      const writer = events[0]?.device?.id ?? null;
      if (
        writer === null ||
        events.some((event) => event.actor !== actor || event.device?.id !== writer) ||
        (writer !== device.id && !sentBefore(op, writer))
      ) {
        this.#notYours(connection, op.opId, op.name);
        return;
      }
      // The events show what happened; the record says only that it was applied, under the device that wrote them.
      const record = this.#record({ opId: op.opId, deviceId: writer, actor, outcome: 'applied', code: null });
      this.#flush();
      this.#duplicate(connection, record);
      return;
    }
    if (error instanceof RuleError && error.code === 'invalid_input') {
      // Kept with its name and input: the device drops it on this answer, and what was typed must survive somewhere.
      this.#log('warn', 'sync: dropped a malformed operation', { name: op.name, opId: op.opId, deviceId: device.id });
      this.#settle(connection, op.opId, actor, 'dropped', RESULT_CODES.malformed, { name: op.name, input: op.input });
      return;
    }
    if (error instanceof RuleError) {
      // The policy promises not to throw for a conflict; if one slips through, it is still a drop.
      // The device lets go of the operation on this answer, so what it carried is kept in the record.
      this.#log('warn', 'sync: the conflict policy threw a rule error', { code: error.code, name: op.name, opId: op.opId });
      this.#settle(connection, op.opId, actor, 'dropped', error.code, { name: op.name, input: op.input });
      return;
    }
    const failures = (this.#failures.get(op.opId) ?? 0) + 1;
    if (failures < this.#o.maxInternalFailures) {
      // Nothing was applied and nothing answered: the device keeps the operation queued and sends it
      // again after a backoff, so a passing fault (a full disk, a lock) costs nothing.
      this.#failures.delete(op.opId);
      this.#failures.set(op.opId, failures);
      if (this.#failures.size > FAILURES_KEPT) this.#failures.delete(this.#failures.keys().next().value ?? '');
      this.#log('error', 'sync: an operation failed; closing so the device tries again', {
        name: op.name,
        opId: op.opId,
        deviceId: device.id,
        attempt: failures,
        error: describe(error),
      });
      this.#close(connection, CLOSE.internal, 'internal error');
      return;
    }
    // It fails every time. Give up on it so the device's queue can move on, but keep what it carried.
    this.#failures.delete(op.opId);
    this.#log('error', 'sync: an operation failed every time; recorded as dropped with its input', {
      name: op.name,
      opId: op.opId,
      deviceId: device.id,
      attempts: failures,
      error: describe(error),
    });
    this.#settle(connection, op.opId, actor, 'dropped', RESULT_CODES.internal, { name: op.name, input: op.input });
  }

  /** A message after `hello` that is not a valid one. Answered when it names an operation id; never closes. */
  #malformed(connection: Connection, incoming: Extract<Incoming, { kind: 'malformed' }>): void {
    const device = connection.device;
    this.#log('warn', 'sync: dropped a malformed message', {
      why: incoming.why,
      name: incoming.name,
      opId: incoming.opId,
      deviceId: device?.id ?? null,
    });
    if (incoming.opId === null || device === null) return;
    const recorded = findSyncOp(this.#db, incoming.opId);
    if (recorded !== null) {
      // The actor cannot be read from a malformed message; the device must match, and the record is the device's own.
      if (recorded.deviceId !== device.id) this.#notYours(connection, incoming.opId, incoming.name);
      else this.#duplicate(connection, recorded);
      return;
    }
    // Recorded as the user's: a malformed message's agent mark cannot be trusted. The record stops a resend
    // and keeps whatever name and input the message carried, since the device drops it on this answer.
    this.#settle(connection, incoming.opId, 'user', 'dropped', RESULT_CODES.malformed, {
      ...(incoming.name === null ? {} : { name: incoming.name }),
      ...(incoming.input === undefined ? {} : { input: incoming.input }),
    });
  }

  /**
   * An operation id that belongs to another device or actor. Answered with
   * `conflict_id` and nothing else, so it tells nothing about the operation
   * it collided with, and nothing is written.
   */
  #notYours(connection: Connection, opId: string, name: string | null): void {
    this.#log('warn', 'sync: an operation reused an id that is not its own', { name, opId, deviceId: connection.device?.id ?? null });
    this.#answer(connection, { type: 'result', opId, outcome: 'dropped', code: RESULT_CODES.conflictId });
  }

  #duplicate(connection: Connection, recorded: SyncOpRecord): void {
    this.#answer(connection, {
      type: 'result',
      opId: recorded.opId,
      outcome: 'duplicate',
      recorded: recorded.outcome,
      ...(recorded.code === null ? {} : { code: recorded.code }),
    });
  }

  /** Records an outcome, sends the new events everywhere, then the result to the sender. */
  #settle(
    connection: Connection,
    opId: string,
    actor: string,
    outcome: OperationOutcome,
    code: string | null,
    kept: { name?: string; input?: unknown } | null = null,
  ): void {
    const device = connection.device;
    if (device === null) return;
    const bounded = kept === null || kept.input === undefined ? kept : { ...kept, input: this.#bounded(device.id, kept.input) };
    this.#record({ opId, deviceId: device.id, actor, outcome, code, ...(bounded ?? {}) });
    this.#flush();
    this.#answer(connection, { type: 'result', opId, outcome, ...(code === null ? {} : { code }) });
  }

  /**
   * A refused operation's input as it is stored: whole, as sent, until the
   * device has had more kept in this window than it may; from then on, for
   * the rest of the window, only a marker with the input's size. Nothing a
   * device's own queue holds reaches the bound; it is there so a device
   * cannot fill the disk with operations it knows will be refused.
   */
  #bounded(deviceId: string, input: unknown): unknown {
    const now = this.#clock();
    let used = this.#kept.get(deviceId);
    if (used === undefined || now - used.since >= this.#o.keptWindowMs) {
      used = { since: now, chars: 0, full: false };
      this.#kept.set(deviceId, used);
    }
    const kept = boundKeptInput(input);
    if (kept.chars === null) return kept.input;
    if (!used.full && used.chars + kept.chars <= this.#o.keptCharsPerDevice) {
      used.chars += kept.chars;
      return kept.input;
    }
    if (!used.full) {
      this.#log('warn', 'sync: a device is over what is kept of refused operations; only their sizes are kept for now', { deviceId });
    }
    used.full = true;
    return notKept(kept.chars, 'This device is over what the server keeps of refused operations for now.');
  }

  #record(record: {
    opId: string;
    deviceId: string;
    actor: string;
    outcome: OperationOutcome;
    code: string | null;
    name?: string;
    input?: unknown;
  }): SyncOpRecord {
    return recordSyncOp(this.#db, { ...record, at: this.#now().toISOString() });
  }

  /** Queues a result behind every event the log holds now, so it reaches the device after the commit that holds its events. */
  #answer(connection: Connection, message: ResultMessage): void {
    connection.results.push({ needSeq: latestEventSeq(this.#db), message });
    if (connection.pumpTimer === null && connection.state !== 'closed') this.#pump(connection);
  }

  // -------------------------------------------------------------- outgoing

  /**
   * Sends a connection the log after its `sentSeq`, a page at a time, in
   * order, then the results that were waiting for those events. While the
   * transport is backed up it waits; after a few pages it lets other work
   * run. A connection catching up gets `caught-up` when it reaches the end.
   *
   * A revoked device gets nothing more: revocation is checked before the
   * first page, and again before any page that holds a change to a device,
   * for every connection, since that change may be a revocation.
   *
   * The log has no holes, and `toCommitMessages` refuses to build a commit
   * across one: each message's events are numbered one after another from
   * its `after`. A hole would mean the log is damaged; the connection is
   * closed rather than sent a commit that hides it.
   *
   * A failure here closes this connection only, so it cannot stall the others.
   */
  #pump(connection: Connection, revoked: ReadonlySet<string> = this.#revokedIds()): void {
    connection.pumpTimer = null;
    try {
      if (connection.device !== null && revoked.has(connection.device.id)) {
        this.#refuse(connection, 'revoked', 'This device has been revoked.');
        return;
      }
      let pages = 0;
      while (connection.state === 'catching-up' || connection.state === 'live') {
        if ((connection.transport.bufferedAmount ?? 0) > this.#o.highWaterBytes) {
          connection.pumpTimer = setTimeout(() => this.#enter(() => this.#pump(connection)), 25);
          connection.pumpTimer.unref();
          this.#sendResults(connection);
          return;
        }
        if (pages >= PAGES_PER_TURN) {
          connection.pumpTimer = setImmediate(() => this.#enter(() => this.#pump(connection)));
          this.#sendResults(connection);
          return;
        }
        const events = wireEventsAfter(this.#db, connection.sentSeq, this.#o.pageSize);
        const last = events[events.length - 1];
        if (last === undefined) break;
        if (events.some((event) => event.entity === 'devices')) {
          noteHandedOut(this.#db, last.seq);
          this.#cutRevoked(this.#revokedIds());
          // `#cutRevoked` may have closed this very connection.
          if ((connection.state as ConnectionState) === 'closed') return;
        }
        // `sentSeq` is 0, the device's own last seq, or the last seq sent here, so it is the `after` the
        // device checks the first commit against; each later commit follows on from the one before.
        for (const message of toCommitMessages(events, { after: connection.sentSeq, maxBytes: this.#o.commitBytes })) {
          this.#send(connection, message);
        }
        connection.sentSeq = last.seq;
        pages++;
      }
      if (connection.state === 'catching-up') {
        this.#send(connection, { type: 'caught-up', seq: connection.sentSeq });
        if (connection.state === 'catching-up') connection.state = 'live';
      }
      this.#sendResults(connection);
    } catch (error) {
      this.#log('error', 'sync: sending to a connection failed; closing it', {
        error: describe(error),
        deviceId: connection.device?.id ?? null,
      });
      this.#close(connection, CLOSE.internal, 'internal error');
    }
  }

  /**
   * Sends a connection that asked for them the last-heard times it has not
   * had: each device's id and time, and nothing else of it. Called when it
   * asks and at each of its pings, so nothing is sent to one that is asleep,
   * and at most once a minute. A device ignores a time for a device it has
   * not heard of, so the log goes first, and while that is held up the times
   * wait for the next ping. A failure here is not worth the connection.
   */
  #tellLastSeen(connection: Connection): void {
    const { told, toldAt } = connection;
    const now = this.#clock();
    if (told === null || (toldAt !== null && now - toldAt < LAST_SEEN_GRANULARITY_MS)) return;
    try {
      this.#flush();
      if (connection.state !== 'live' || connection.sentSeq < latestEventSeq(this.#db)) return;
      const devices = listDevices(this.#db)
        .flatMap(({ id, lastSeenAt: at }) => (at === null || told.get(id) === at ? [] : [{ id, at }]))
        .slice(0, WIRE_LIMITS.devices);
      if (devices.length === 0) return;
      this.#send(connection, { type: 'last-seen', devices });
      for (const { id, at } of devices) told.set(id, at);
      connection.toldAt = now;
    } catch (error) {
      this.#log('warn', 'sync: the last-heard times could not be sent', { error: describe(error), deviceId: connection.device?.id ?? null });
    }
  }

  /** Refuses and closes every connection whose device is revoked. */
  #cutRevoked(revoked: ReadonlySet<string>): void {
    for (const connection of [...this.#connections]) {
      if (connection.device !== null && revoked.has(connection.device.id)) {
        this.#refuse(connection, 'revoked', 'This device has been revoked.');
      }
    }
  }

  #sendResults(connection: Connection): void {
    while (connection.results.length > 0 && connection.state !== 'closed') {
      const head = connection.results[0];
      if (head === undefined || head.needSeq > connection.sentSeq) return;
      connection.results.shift();
      this.#send(connection, head.message);
    }
  }

  #send(connection: Connection, message: ServerMessage): void {
    if (connection.state === 'closed') return;
    try {
      connection.transport.send(JSON.stringify(message));
    } catch (error) {
      this.#log('warn', 'sync: a send failed; closing the connection', { error: describe(error) });
      this.#close(connection, CLOSE.internal, 'send failed');
    }
  }

  #refuse(connection: Connection, code: RefusalCode, message: string): void {
    this.#send(connection, { type: 'refused', code, message });
    this.#close(connection, CLOSE.policy, code);
  }

  #close(connection: Connection, code: number, reason: string): void {
    if (connection.state === 'closed') {
      this.#forget(connection);
      return;
    }
    connection.state = 'closed';
    this.#forget(connection);
    try {
      connection.transport.close(code, reason);
    } catch {
      // Already gone: nothing more to do.
    }
  }

  #forget(connection: Connection): void {
    if (connection.pumpTimer !== null) {
      clearTimeout(connection.pumpTimer as NodeJS.Timeout);
      clearImmediate(connection.pumpTimer as NodeJS.Immediate);
      connection.pumpTimer = null;
    }
    if (connection.drainTimer !== null) clearTimeout(connection.drainTimer);
    connection.drainTimer = null;
    connection.inbox.length = 0;
    connection.inboxBytes = 0;
    connection.results.length = 0;
    this.#connections.delete(connection);
    if (this.#connections.size === 0) this.#stopTimer();
  }

  /** The revoked devices, in one query of the small `devices` table. */
  #revokedIds(): Set<string> {
    return new Set(
      listDevices(this.#db)
        .filter((device) => device.revokedAt !== null)
        .map((device) => device.id),
    );
  }

  #clock(): number {
    return this.#now().getTime();
  }

  #stopTimer(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }
}

/** Parses one incoming text. Anything that is not a valid message keeps its type, operation id, and name, when it has them, for the answer and the log. */
/** The operation says its copy sent it before as this device (`sentAs` in the protocol). */
function sentBefore(op: OpMessage, deviceId: string): boolean {
  return op.sentAs?.includes(deviceId) === true;
}

function parseIncoming(text: string, bytes: number): Incoming {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: 'malformed', type: null, opId: null, name: null, input: undefined, why: 'not JSON', bytes };
  }
  const parsed = clientMessageSchema.safeParse(raw);
  if (parsed.success) return { kind: 'message', message: parsed.data, bytes };
  const object = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const type = typeof object['type'] === 'string' ? object['type'] : null;
  const opId = type === 'op' && idSchema.safeParse(object['opId']).success ? (object['opId'] as string) : null;
  const name = typeof object['name'] === 'string' && object['name'].length > 0 ? object['name'].slice(0, 100) : null;
  return { kind: 'malformed', type, opId, name, input: object['input'], why: `fails the ${type ?? 'message'} schema`, bytes };
}

/** An error's name and message for the log; never the input, which may hold private text. */
function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

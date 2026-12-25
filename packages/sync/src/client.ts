import {
  PROTOCOL_VERSION,
  REPLAY_FAULT,
  RuleError,
  STALE_AFTER_SCRUB,
  countPendingRefusal,
  currentSchemaVersion,
  getDeviceId,
  getLastSeq,
  newestConfirmedEvent,
  snapshotWanted,
  SnapshotBehindError,
  sentAs,
  getPending,
  getServerId,
  holdPending,
  importSnapshot,
  isReplicaDivergedError,
  listEvents,
  listPending,
  markPendingSent,
  purgeFreedText,
  rebase,
  recordAfter,
  recordDroppedOperation,
  releaseHeldPending,
  runLocalOperation,
  setDeviceId,
  setServerId,
  setServerTimeZone,
  snapshotHeaderSchema,
  takeLastSeen,
  ulid,
  type AtlasDb,
  type ChangedEntity,
  type CommitMessage,
  type LocalFailure,
  type OpMessage,
  type OperationInput,
  type OperationName,
  type OperationResult,
  type PendingOperation,
  type RebaseInput,
  type RefusalCode,
  type ResultMessage,
  type RuleErrorCode,
  type ServerMessage,
  type WelcomeMessage,
} from '@atlas/core/browser';
import { systemClock, systemTimers, type TimerHandle, type Timers } from './timers.js';
import type { CloseInfo, Connection, Transport } from './transport.js';
import { PROTOCOL_ERROR_CODE } from './websocket.js';

/**
 * The sync engine a device runs (docs/sync-design.md, "One operation, end to
 * end", "Rebase", "The connection"). It owns the connection and nothing
 * else: the copy, its queue, its last `seq`, and its device id all live in
 * the database (`sync_pending`, `sync_state`), so an engine made on an
 * existing copy picks up exactly where the last one stopped.
 *
 * Everything runs on one thread. Server messages are handled strictly in
 * arrival order, one at a time; a local `run` can happen between any two of
 * them, including from a listener. The one asynchronous step is fetching a
 * snapshot, and while it is in flight there is no connection, so no message
 * can arrive meanwhile.
 *
 * The engine never loses what was typed: an operation leaves the queue only
 * when the server's answer says the server has it (applied, redirected, a
 * repeat of either) or settled it under a rule. Any other answer keeps it.
 */

/** What the screens may show about sync: at most a small mark, never a queue. */
export type SyncStatus = 'offline' | 'connecting' | 'catching-up' | 'live' | 'needs-update' | 'signed-out' | 'error';

export interface SyncErrorInfo {
  readonly code: string;
  readonly message: string;
}

export interface SyncState {
  readonly status: SyncStatus;
  /** Operations made here that the server has not answered yet. */
  readonly pending: number;
  /** The last thing that went wrong, kept until something else does. */
  readonly lastError: SyncErrorInfo | null;
  /**
   * Queued operations the engine is holding back from the server (see
   * `HELD_CODES`). They are counted in `pending` too, and listed with their
   * codes in every change notice's `failing`.
   */
  readonly held: number;
}

/** Which rows to read again, after a local operation, a rebase, or a snapshot. */
export interface ChangeNotice {
  readonly source: 'local' | 'server' | 'snapshot';
  /** Rows changed on this copy, each once. */
  readonly changed: readonly ChangedEntity[];
  /**
   * True when the screens should read everything again: after a snapshot,
   * after a scrub or an emptied trash rewrote the log, or when one change
   * touched too many rows to list. `changed` may then be incomplete.
   */
  readonly everything: boolean;
  /**
   * Queued operations that do not apply here now, all of them, not only new
   * ones: those core refuses on this copy (their optimistic result is gone
   * from the rows), and those the engine holds back from the server (see
   * `HELD_CODES`). They stay queued; the engine never drops one.
   */
  readonly failing: readonly LocalFailure[];
  /** Operations the server answered in this change. */
  readonly answered: readonly string[];
  /** True when the server's events were exactly this device's own and were only renumbered. */
  readonly fastPath: boolean;
  /** For a local operation, its id. */
  readonly opId?: string;
  /**
   * Set when this is no change: the server said when it last heard from the
   * devices, and those times are now in this copy. `changed` is empty, and
   * the list of devices is all that reads differently.
   */
  readonly lastSeen?: true;
}

/** The lines of `GET /sync/snapshot`. See `SnapshotFetcher`. */
export type SnapshotLines = readonly unknown[] | AsyncIterable<unknown>;

/** The part of the standard `AbortSignal` a fetcher needs; pass it on to `fetch`. */
export interface SnapshotSignal {
  readonly aborted: boolean;
}

/**
 * Fetches a fresh snapshot. The host authenticates the request as it does
 * the socket, and passes `signal` to its request so an abandoned fetch stops.
 *
 * It returns the lines as an array, or as an async iterable. In an array,
 * each element is one line: a parsed object, or its JSON text. From an async
 * iterable, objects are lines and strings are chunks of the body as they
 * arrive, which may end in the middle of a line.
 */
export type SnapshotFetcher = (context: { readonly signal: SnapshotSignal }) => Promise<SnapshotLines> | AsyncIterable<unknown>;

export interface BackoffOptions {
  /** The first wait after a failed connection. */
  readonly initialMs: number;
  /** The longest wait. */
  readonly maxMs: number;
  /** How much each further failure multiplies the wait by. */
  readonly factor: number;
}

export interface HeartbeatOptions {
  /** How often to send `ping` while connected. */
  readonly intervalMs: number;
  /** A connection that says nothing for this long is dropped and made again. */
  readonly timeoutMs: number;
  /** On `online()`, a connection silent for longer than this is replaced at once (a laptop waking from sleep). */
  readonly staleMs: number;
}

export interface SyncClientOptions {
  /** The local copy, already set up by `setUpDatabase` (or `openDatabase`). */
  readonly db: AtlasDb;
  readonly transport: Transport;
  readonly fetchSnapshot: SnapshotFetcher;
  /** The time an operation is made at. Defaults to the system clock. */
  readonly clock?: () => Date;
  readonly timers?: Timers;
  /** A number in [0, 1), for the jitter of every wait. Defaults to `Math.random`. */
  readonly random?: () => number;
  /**
   * Asks the server, over plain HTTP with the device token, whether this
   * device may sign in: the host makes an authenticated `GET /me` and returns
   * the status, the `error.code` of the JSON body when it has one, and
   * `Retry-After` in seconds when the answer carries one. The engine calls it
   * after a socket failed to open. The server refuses a socket before it
   * opens (401 for a wrong or revoked token, 429 while too many sign-ins have
   * failed), and a WebSocket cannot read that answer, so this is how the
   * engine learns it: on Atlas's own 401 (code `unauthorized`) it stops as
   * `signed-out`; on 429 it waits at least as long as the server asked. A 401
   * with any other body, or none, came from something that is not Atlas (a
   * proxy's page, a wrong address) and is a failed connection like any other.
   * Without the hook, a device with a bad token keeps trying with its usual
   * backoff. A rejection (no network) changes nothing.
   */
  readonly checkAccess?: () => Promise<AccessAnswer>;
  /**
   * Which server this copy belongs to, such as its URL. Stored in the copy
   * at its first `welcome`; a copy later pointed at another server stops
   * with `wrong_server`, since syncing one copy with two servers would mix
   * their logs.
   */
  readonly serverId?: string;
  readonly backoff?: Partial<BackoffOptions>;
  readonly heartbeat?: Partial<HeartbeatOptions>;
  /** How long a snapshot may take to arrive before it is abandoned and tried again. Default 2 minutes. */
  readonly snapshotTimeoutMs?: number;
  /** How long `needs-update` and `error` wait before trying again on their own. Default 10 minutes, with jitter. */
  readonly haltRetryMs?: number;
  /**
   * How long a device waits before it asks again while the server is behind it or is being restored. Default 30
   * seconds, and never more than `haltRetryMs`: the wait ends when the owner runs a command on the server, and the
   * device is to go on soon after. A device whose record disagrees asks this soon three times, then every `haltRetryMs`.
   */
  readonly restoreRetryMs?: number;
  /** How long live counts as stable: the backoff and the snapshot guard reset after it. Default 30 seconds. */
  readonly stableMs?: number;
  /** The largest `op` message, in bytes, the server takes (its `maxMessageBytes`). Default 1 MiB. */
  readonly maxMessageBytes?: number;
  /** Faults in a row on one message or operation before the engine stops trying it. Default 3. */
  readonly maxFaults?: number;
  /**
   * Hears an error a listener threw. The engine carries on either way; with
   * no `onError` the error is kept as `lastError` (code `listener`).
   */
  readonly onError?: (error: unknown) => void;
}

/** What the server answered an authenticated `GET /me`. */
export interface AccessAnswer {
  /** The HTTP status. */
  readonly status: number;
  /** `error.code` from the JSON body, when the body is Atlas's error shape. A 401 counts only with `unauthorized` here. */
  readonly code?: string;
  /** The `Retry-After` header, in seconds, when the answer has one. */
  readonly retryAfterSeconds?: number;
}

/** The code of the state in which the server's log lacks what this copy took from it. */
export const AHEAD_OF_SERVER = 'ahead_of_server';

/** Codes of the states a server being restored from a backup puts a device in (docs/restore.md). The copy and its queue are kept in all of them. */
export const RESTORE_CODES = {
  /** This device is giving the server the changes it lacks. */
  giving: 'giving_record',
  /** The server is being restored, and not from this device. */
  waiting: 'server_restoring',
  /** This device's record and the server's have grown apart. */
  disagree: 'server_disagrees',
} as const;
const RETRIED_SOON: ReadonlySet<string> = new Set([AHEAD_OF_SERVER, ...Object.values(RESTORE_CODES)]);
/** Times in a row a device whose record disagrees asks again soon. After that it asks every `haltRetryMs`. */
const DISAGREE_SOON = 3;

/** The longest the engine waits because a server said `Retry-After`, whatever it said. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;

export interface RunOptions {
  /** The agent this operation is made for (`claude` for `agent:claude`). Only a desktop runs operations for an agent. */
  readonly agent?: string;
  readonly batchId?: string;
  /**
   * The operation's id, when the caller made one (a ULID), so a request that
   * is retried cannot run twice: a repeat is refused with `duplicate_operation`.
   */
  readonly opId?: string;
}

/** A refusal by the engine itself, not by core's rules. */
export class SyncClientError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'SyncClientError';
    this.code = code;
  }
}

export const DEFAULT_BACKOFF: BackoffOptions = { initialMs: 1000, maxMs: 60_000, factor: 2 };
export const DEFAULT_HEARTBEAT: HeartbeatOptions = { intervalMs: 25_000, timeoutMs: 60_000, staleMs: 5_000 };
const DEFAULT_SNAPSHOT_TIMEOUT = 120_000;
const DEFAULT_HALT_RETRY = 10 * 60_000;
const DEFAULT_RESTORE_RETRY = 30_000;
const DEFAULT_STABLE = 30_000;
const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;
const DEFAULT_MAX_FAULTS = 3;
/** What a hold loaded from the copy at start-up says: the answer that led to it is not stored. */
const STORED_HOLD = 'The server refused this change as another writer\'s, several times. It is kept here and not sent again until you ask to retry.';
/** The close code a server sends for a message larger than it takes (RFC 6455). */
const TOO_BIG = 1009;

/**
 * Codes of the operations the engine holds back from the server. They stay
 * queued, and are listed as failing with these codes. `too_big` and
 * `unanswered` hold for the rest of this run (until `start()` or a
 * restart). `conflict_id` holds across restarts, until `retryHeld()`.
 */
export const HELD_CODES = {
  /** Its `op` message is larger than the server takes. */
  tooBig: 'too_big',
  /**
   * The server refused its operation id as used by another writer, and
   * recorded nothing, on `CONFLICT_CONNECTIONS` connections in a row. The
   * hold is stored in the copy, so the operation is not sent again until
   * the host calls `retryHeld()`.
   */
  conflictId: 'conflict_id',
  /** The server answered it, again and again, in a way that does not say it has the operation. */
  unanswered: 'unanswered',
} as const;

/** Connections on which the server may refuse an operation's id before the engine stops sending it. */
export const CONFLICT_CONNECTIONS = 3;

/** The ops whose events rewrite the stored log (core's `REWRITING_OPS`): a local one makes the notice say `everything`. */
const REWRITING_EVENTS: ReadonlySet<string> = new Set(['thought.scrub', 'trash.empty']);

/** One connection and how far it has got. */
interface Link {
  connection: Connection | null;
  /** `opening` until the socket opens; `hello` until `welcome`; then catch-up, then live. `giving`: showing or giving a server the record it lacks. */
  phase: 'opening' | 'hello' | 'catching-up' | 'live' | 'giving';
  /** Operations sent on this connection: each goes once per connection. */
  readonly sent: Set<string>;
  /** Sent and not yet answered, oldest first: the head is what a `1009` close was about. */
  readonly awaiting: string[];
  /** The transport said `open` before `connect` returned. */
  openedEarly: boolean;
}

type Halt = 'needs-update' | 'signed-out' | 'error';

type Listener<T> = (value: T) => void;

function errorInfo(code: string, error: unknown): SyncErrorInfo {
  return { code, message: error instanceof Error ? error.message : String(error) };
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

interface AbortControllerLike {
  readonly signal: SnapshotSignal;
  abort(reason?: unknown): void;
}

/** An `AbortController` from the runtime, or a stand-in where there is none. */
function abortController(): AbortControllerLike {
  const Native = (globalThis as unknown as { AbortController?: new () => AbortControllerLike }).AbortController;
  if (Native !== undefined) return new Native();
  const signal = { aborted: false };
  return {
    signal,
    abort() {
      signal.aborted = true;
    },
  };
}

/**
 * The snapshot's lines as objects. Strings from a stream are chunks: a line
 * cut at the end of one is finished by the next, so the unfinished tail is
 * carried over. Stops as soon as `signal` says the fetch was abandoned.
 */
async function collectLines(source: ReturnType<SnapshotFetcher>, signal: SnapshotSignal): Promise<unknown[]> {
  const resolved = isAsyncIterable(source) ? source : await source;
  const out: unknown[] = [];
  const parse = (text: string): void => {
    if (text.trim() !== '') out.push(JSON.parse(text) as unknown);
  };
  if (!isAsyncIterable(resolved)) {
    for (const line of resolved) {
      if (typeof line === 'string') for (const part of line.split('\n')) parse(part);
      else out.push(line);
    }
    return out;
  }
  let tail = '';
  for await (const chunk of resolved) {
    if (signal.aborted) throw new Error('The snapshot was abandoned.');
    if (typeof chunk !== 'string') {
      parse(tail);
      tail = '';
      out.push(chunk);
      continue;
    }
    const parts = (tail + chunk).split('\n');
    tail = parts.pop() ?? '';
    for (const part of parts) parse(part);
  }
  parse(tail);
  return out;
}

/** UTF-8 length of a string, as a server counts a message's bytes. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** The `op` message for a queued operation, as the server is to run it. */
function opMessage(op: PendingOperation): OpMessage {
  return {
    type: 'op',
    opId: op.opId,
    name: op.name,
    input: op.input,
    at: op.at,
    // What this copy had seen when the operation was made, stored with it in the queue.
    base: op.base,
    ...(op.actor.startsWith('agent:') ? { agent: op.actor.slice('agent:'.length) } : {}),
    ...(op.batchId !== null ? { batchId: op.batchId } : {}),
  };
}

/**
 * A commit as `rebase` takes it: everything but its `type`, so whatever the
 * message carries to check it follows on (its `after`) reaches core's check.
 */
function commitInput(message: CommitMessage): RebaseInput {
  const { type, ...input } = message;
  void type;
  return input;
}

/**
 * Every code a `RuleError` can carry. Written as a record over core's type,
 * so the compiler fails here when core adds one. A queued operation that
 * fails on replay with any other code failed for a reason that is not a
 * rule (a fault), and is worth reporting.
 */
const RULE_CODES: Readonly<Record<RuleErrorCode, true>> = {
  invalid_input: true,
  not_found: true,
  bad_parent: true,
  wrong_kind: true,
  wrong_type: true,
  not_doable: true,
  already_done: true,
  not_done: true,
  use_routine_log: true,
  not_slipped: true,
  not_simple: true,
  cannot_promote: true,
  cannot_demote: true,
  cannot_merge: true,
  is_trashed: true,
  is_archived: true,
  not_archived: true,
  thought_resolved: true,
  do_next_full: true,
  already_listed: true,
  not_listed: true,
  computed_list: true,
  system_list: true,
  duplicate: true,
  batch_closed: true,
  already_undone: true,
  undo_conflict: true,
  duplicate_operation: true,
  private: true,
  forbidden: true,
  constraint: true,
};

function isRuleCode(code: string): boolean {
  return Object.hasOwn(RULE_CODES, code);
}

/** Codes the conflict policy drops with besides rule codes: the target was merged away, or its text scrubbed. */
const POLICY_DROP_CODES: ReadonlySet<string> = new Set(['merged', 'scrubbed']);
/** Drops after which the server kept the operation's name and input in its record, so nothing typed is lost. */
const KEPT_DROP_CODES: ReadonlySet<string> = new Set(['malformed', 'internal']);

/**
 * What a `result` means for the queue:
 * - `answered`: the server has the operation, or settled it under a rule.
 * - `kept`: the server gave up on it but kept what it carried; it leaves the
 *   queue, and the app is told.
 * - `conflict`: the id was refused as another writer's; nothing recorded.
 * - `unknown`: anything else. The operation stays queued.
 */
function judgeResult(message: ResultMessage): 'answered' | 'kept' | 'conflict' | 'unknown' {
  if (message.outcome === 'applied' || message.outcome === 'redirected' || message.outcome === 'duplicate') return 'answered';
  const code = message.code;
  if (code === undefined) return 'unknown';
  if (isRuleCode(code) || POLICY_DROP_CODES.has(code)) return 'answered';
  if (KEPT_DROP_CODES.has(code)) return 'kept';
  if (code === HELD_CODES.conflictId) return 'conflict';
  return 'unknown';
}

export class SyncClient {
  private readonly db: AtlasDb;
  private readonly transport: Transport;
  private readonly fetchSnapshot: SnapshotFetcher;
  private readonly clock: () => Date;
  private readonly timers: Timers;
  private readonly random: () => number;
  private readonly checkAccess: (() => Promise<AccessAnswer>) | undefined;
  /** When the reconnect timer that is set will run, by `timers.time()`. */
  private reconnectAt = 0;
  /** Counts the questions asked through `checkAccess`, so only the newest answer is used. */
  private accessAsked = 0;
  private readonly serverId: string | undefined;
  private readonly backoff: BackoffOptions;
  private readonly heartbeat: HeartbeatOptions;
  private readonly snapshotTimeoutMs: number;
  private readonly haltRetryMs: number;
  private readonly restoreRetryMs: number;
  private readonly stableMs: number;
  private readonly maxMessageBytes: number;
  private readonly maxFaults: number;
  private readonly onError: ((error: unknown) => void) | undefined;

  private started = false;
  private halted: Halt | null = null;
  private link: Link | null = null;
  /** Messages received and not yet handled, each with the link it came on. */
  private readonly inbox: { readonly link: Link; readonly message: ServerMessage }[] = [];
  private draining = false;

  private reconnectTimer: TimerHandle | null = null;
  private pingTimer: TimerHandle | null = null;
  private silenceTimer: TimerHandle | null = null;
  private stableTimer: TimerHandle | null = null;
  private haltTimer: TimerHandle | null = null;
  /** Failed attempts since the copy was last live and stable; sets the next wait. */
  private attempt = 0;
  /** When the current connection last heard anything, on the timers' clock. */
  private lastHeard = 0;
  /** Faults in a row while handling server messages; reset once live and stable. */
  private messageFaults = 0;
  /** Snapshots in a row that arrived and would not import. */
  private importFaults = 0;
  /** Unexplained answers in a row, by operation. */
  private readonly opFaults = new Map<string, number>();
  /** Operations held back from the server for this run, with why. */
  private readonly held = new Map<string, LocalFailure>();

  /** Bumped by `stop` and `start`, so a snapshot fetched for an earlier run is thrown away. */
  private generation = 0;
  private snapshotting = false;
  private snapshotAbort: AbortControllerLike | null = null;
  private snapshotTimer: TimerHandle | null = null;
  /** A snapshot is owed: the next attempt fetches one before it connects. */
  private snapshotOwed = false;
  /** The last fetch failed: say hello first next time, since the server may be the one that has something to ask. */
  private helloFirst = false;
  /**
   * The next try only asks a server that is being restored whether that is over. The status stays `error` with its
   * code meanwhile, so what the screens say does not flicker, until the server says otherwise or cannot be reached.
   */
  private askingAgain = false;
  /** How many times in a row the server has said that the records disagree. */
  private disagreed = 0;
  /** Snapshots loaded since the copy was last live and stable; more than one means they do not help. */
  private snapshotStreak = 0;
  /** Operations the server answered in the message that led to a snapshot: they leave the queue with it. */
  private readonly answeredAcrossSnapshot = new Set<string>();

  private status: SyncStatus = 'offline';
  private lastError: SyncErrorInfo | null = null;
  private pendingCount: number;
  private readonly failing = new Map<string, LocalFailure>();
  private readonly stateListeners = new Set<Listener<SyncState>>();
  private readonly changeListeners = new Set<Listener<ChangeNotice>>();

  constructor(options: SyncClientOptions) {
    this.db = options.db;
    this.transport = options.transport;
    this.fetchSnapshot = options.fetchSnapshot;
    this.clock = options.clock ?? systemClock;
    this.timers = options.timers ?? systemTimers;
    this.random = options.random ?? Math.random;
    this.checkAccess = options.checkAccess;
    this.serverId = options.serverId;
    this.backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
    this.heartbeat = { ...DEFAULT_HEARTBEAT, ...options.heartbeat };
    this.snapshotTimeoutMs = options.snapshotTimeoutMs ?? DEFAULT_SNAPSHOT_TIMEOUT;
    this.haltRetryMs = options.haltRetryMs ?? DEFAULT_HALT_RETRY;
    this.restoreRetryMs = Math.min(options.restoreRetryMs ?? DEFAULT_RESTORE_RETRY, this.haltRetryMs);
    this.stableMs = options.stableMs ?? DEFAULT_STABLE;
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    this.maxFaults = options.maxFaults ?? DEFAULT_MAX_FAULTS;
    this.onError = options.onError;
    this.pendingCount = this.countPending();
    // Holds stored in the copy outlast a restart.
    for (const op of listPending(this.db)) {
      if (op.held !== null) this.held.set(op.opId, { opId: op.opId, name: op.name, code: op.held, message: STORED_HOLD });
    }
  }

  // ----------------------------------------------------------- the screens

  getState(): SyncState {
    return { status: this.status, pending: this.pendingCount, lastError: this.lastError, held: this.held.size };
  }

  /** Called whenever the state changes. Returns a function that stops it. */
  subscribe(listener: Listener<SyncState>): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** Called after every local operation, rebase, and snapshot, and when the devices' last-heard times moved. Returns a function that stops it. */
  onChange(listener: Listener<ChangeNotice>): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** This copy's device id, or null before it was prepared or first welcomed. */
  get deviceId(): string | null {
    return getDeviceId(this.db);
  }

  /** The actor of a queued operation, or null when it is not queued: so a host can tell whose a failure is. */
  actorOf(opId: string): string | null {
    return getPending(this.db, opId)?.actor ?? null;
  }

  /**
   * Runs an operation on the local copy and queues it for the server, and
   * returns its result at once, as core does. Sent straight away when the
   * connection is live; otherwise it goes after the next catch-up. A refusal
   * by core is thrown and nothing is queued. Once the operation is stored,
   * nothing else is thrown: a connection that fails while sending it is
   * dropped and made again, and the operation goes then.
   */
  run<N extends OperationName>(name: N, input: OperationInput<N>, options?: RunOptions): OperationResult<N>;
  run(name: string, input: unknown, options?: RunOptions): unknown;
  run(name: string, input: unknown, options: RunOptions = {}): unknown {
    const deviceId = getDeviceId(this.db);
    if (deviceId === null) {
      throw new SyncClientError(
        'not_synced',
        'This copy does not know its device yet. Prepare it with the device token, or connect it once first.',
      );
    }
    if (options.agent !== undefined) {
      // The server takes no change from an agent of either name, so one queued here could only be dropped.
      if (/^(user|system)$/i.test(options.agent)) throw new RuleError('invalid_input', 'An agent cannot be named user or system.');
      // The server refuses an agent's operation from anything but a desktop;
      // refusing it here keeps it out of the queue, where it could only be
      // dropped. Before the first sync the device's kind is not known here.
      if (getLastSeq(this.db) === 0) {
        throw new RuleError('forbidden', 'Operations for an agent wait until this desktop has synced once.');
      }
      if (this.deviceKind(deviceId) !== 'desktop') throw new RuleError('forbidden', 'Only a desktop runs operations for an agent.');
    }
    const at = this.clock();
    if (options.opId !== undefined && this.knownOp(options.opId)) {
      // A caller that repeats an id is retrying something already done here.
      throw new SyncClientError('duplicate_operation', `Operation ${options.opId} was already run on this copy.`);
    }
    const opId = options.opId ?? ulid(at);
    const result = runLocalOperation(this.db, {
      opId,
      name,
      input,
      at,
      actor: options.agent === undefined ? 'user' : `agent:${options.agent}`,
      deviceId,
      ...(options.batchId !== undefined ? { batchId: options.batchId } : {}),
    });
    // Stored and queued: from here on nothing may throw to the caller, who
    // would take it as "not done" and do it again.
    try {
      const link = this.link;
      if (link?.phase === 'live') {
        // Read back from the queue: what is sent is what is stored, the same as after a reconnect.
        const op = getPending(this.db, opId);
        if (op !== null) this.send(link, op);
      }
      this.refreshPending();
      const changed = this.changedBy(opId);
      this.emitChange({
        source: 'local',
        changed: changed.entities,
        everything: changed.everything,
        failing: this.failingList(),
        answered: [],
        fastPath: false,
        opId,
      });
    } catch (error) {
      this.report(error);
    }
    return result;
  }

  /**
   * Lets the operations held under `conflict_id` be sent again, and starts
   * their count of refusals over. The host calls this when the user asks to
   * try again. Returns how many were released. They go out at once when the
   * connection is live, otherwise after the next catch-up.
   */
  retryHeld(): number {
    const released = releaseHeldPending(this.db);
    for (const id of released) this.held.delete(id);
    if (released.length === 0) return 0;
    try {
      const link = this.link;
      if (link?.phase === 'live') {
        for (const id of released) {
          const op = getPending(this.db, id);
          if (op === null || this.link !== link) continue;
          link.sent.delete(id);
          this.send(link, op);
        }
      }
      this.notifyState();
      this.emitChange({ source: 'local', changed: [], everything: false, failing: this.failingList(), answered: [], fastPath: false });
    } catch (error) {
      this.report(error);
    }
    return released.length;
  }

  // ------------------------------------------------------------- lifecycle

  /**
   * Starts syncing: connects now, and keeps reconnecting until `stop`. Also
   * the way out of `needs-update`, `signed-out`, and `error` at once, once
   * the host has done what they ask (updated the app, signed in again).
   * Operations held back in the last run are tried again.
   */
  start(): void {
    if (this.started && this.halted === null && !this.snapshotting) return;
    this.started = true;
    this.halted = null;
    this.askingAgain = false;
    this.disagreed = 0;
    this.clearTimer('haltTimer');
    this.snapshotStreak = 0;
    this.attempt = 0;
    this.messageFaults = 0;
    this.importFaults = 0;
    this.opFaults.clear();
    // A hold stored in the copy stays until `retryHeld()`; the others were for the last run.
    for (const [id] of this.held) if (getPending(this.db, id)?.held == null) this.held.delete(id);
    this.abandonSnapshot();
    this.connectNow();
  }

  /** Stops syncing: cancels every timer, abandons a snapshot on its way, and closes the connection. The copy and its queue stay. */
  stop(): void {
    this.started = false;
    this.clearTimer('reconnectTimer');
    this.clearTimer('haltTimer');
    this.abandonSnapshot();
    this.closeLink();
    this.inbox.length = 0;
    this.setStatus('offline');
  }

  /**
   * A hint from the host that the network is back (or the machine woke):
   * try at once instead of waiting out the backoff, and replace a connection
   * that has been silent too long to trust.
   */
  online(): void {
    if (!this.started || this.halted !== null) return;
    this.attempt = 0;
    if (this.snapshotting) return;
    if (this.link !== null) {
      if (this.timers.time() - this.lastHeard <= this.heartbeat.staleMs) return;
      this.closeLink();
    }
    this.connectNow();
  }

  /** A hint from the host that the network is gone: drop the connection now rather than wait for the heartbeat. */
  offline(): void {
    if (!this.started || this.halted !== null || this.link === null) return;
    this.closeLink();
    this.setStatus('offline');
    this.scheduleReconnect();
  }

  // ------------------------------------------------------------ connecting

  private connectNow(): void {
    this.clearTimer('reconnectTimer');
    if (!this.started || this.halted !== null || this.snapshotting || this.link !== null) return;
    if (this.snapshotOwed && !this.helloFirst && getDeviceId(this.db) !== null && getLastSeq(this.db) > 0) {
      void this.loadSnapshot();
      return;
    }
    const link: Link = { connection: null, phase: 'opening', sent: new Set(), awaiting: [], openedEarly: false };
    this.link = link;
    this.lastHeard = this.timers.time();
    if (!this.askingAgain) this.setStatus('connecting');
    try {
      link.connection = this.transport.connect({
        open: () => {
          // A transport that opens inside `connect` is heard once `connect` has returned.
          if (link.connection === null) link.openedEarly = true;
          else this.onOpen(link);
        },
        message: (message) => {
          if (this.link !== link) return;
          this.inbox.push({ link, message });
          if (link.connection !== null) this.drain();
        },
        invalid: (error) => this.dropAndRetry(link, errorInfo('protocol', error), PROTOCOL_ERROR_CODE),
        close: (info) => this.onClose(link, info),
        error: (error) => {
          if (this.link === link) this.setError(errorInfo('transport', error));
        },
      });
    } catch (error) {
      // The host could not even make the socket (a bad address, no network stack).
      this.link = null;
      this.setError(errorInfo('transport', error));
      this.setStatus('offline');
      this.scheduleReconnect();
      return;
    }
    if (this.link !== link) return;
    this.armSilence(link);
    if (link.openedEarly) this.onOpen(link);
    if (this.inbox.length > 0) this.drain();
  }

  private onOpen(link: Link): void {
    if (this.link !== link || link.phase !== 'opening') return;
    // A copy of another server never says hello: that server would take it for a device that holds more than it does.
    if (this.serverId !== undefined && getServerId(this.db) !== null && !this.checkServer()) return;
    link.phase = 'hello';
    this.lastHeard = this.timers.time();
    const last = newestConfirmedEvent(this.db);
    this.transmit(link, {
      type: 'hello',
      protocol: PROTOCOL_VERSION,
      schemaVersion: currentSchemaVersion(this.db),
      lastSeq: getLastSeq(this.db),
      ...(last === null ? {} : { last }),
    });
    if (this.link !== link) return;
    this.armSilence(link);
    this.schedulePing(link);
  }

  private onClose(link: Link, info: CloseInfo): void {
    if (this.link !== link) return;
    this.link = null;
    this.stopLinkTimers();
    if (info.code === TOO_BIG) this.tooBig(link);
    // The server closes when the restore is done; the next connection, in a moment, is an ordinary one.
    if (link.phase === 'giving') this.askingAgain = true;
    else this.setStatus('offline');
    this.scheduleReconnect();
    // It never opened: the server may have refused the opening request, which only an HTTP request can find out.
    if (link.phase === 'opening') this.askWhyNotOpened();
  }

  /**
   * A socket closed before it opened. That is what no network looks like,
   * and also what the server's 401 and 429 look like, since it answers
   * those before the upgrade and a WebSocket shows no status. The next try
   * is already set, after the usual backoff; this asks the host's
   * `checkAccess` meanwhile and acts on the answer if it is still the
   * newest and no connection has opened since:
   * - 401 with Atlas's own code `unauthorized`: the token is wrong or the
   *   device was revoked. Stop as `signed-out`, as a `refused` message used
   *   to make it. A 401 that is not Atlas's says nothing about the token.
   * - 429 with `Retry-After`: wait at least that long, and never less than
   *   the backoff already set.
   * Anything else, or no answer, leaves the backoff as it is.
   */
  private askWhyNotOpened(): void {
    const check = this.checkAccess;
    if (check === undefined) return;
    const asked = ++this.accessAsked;
    let answer: Promise<AccessAnswer>;
    try {
      answer = Promise.resolve(check());
    } catch {
      return;
    }
    answer.then(
      (heard) => {
        if (asked !== this.accessAsked || !this.started || this.halted !== null) return;
        if (this.link !== null && this.link.phase !== 'opening') return;
        if (heard.status === 401 && heard.code === 'unauthorized') {
          this.halt('signed-out', { code: 'unauthorized', message: 'The server did not accept this device\'s token (401).' });
          return;
        }
        const seconds = heard.retryAfterSeconds;
        if (heard.status !== 429 || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return;
        if (this.reconnectTimer === null) return;
        const now = this.timers.time();
        const due = now + Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000));
        if (due <= this.reconnectAt) return;
        this.clearTimer('reconnectTimer');
        this.reconnectAt = due;
        this.reconnectTimer = this.timers.set(() => {
          this.reconnectTimer = null;
          this.connectNow();
        }, due - now);
      },
      () => undefined,
    );
  }

  /**
   * The server closed with 1009: a message was larger than it takes. The
   * engine checks sizes before sending, so this is the server's limit being
   * lower than `maxMessageBytes`; the head of what was awaiting an answer is
   * the likely culprit. After it happens twice in a row for the same
   * operation, that operation is held back, so the rest of the queue goes.
   */
  private tooBig(link: Link): void {
    const head = link.awaiting[0];
    this.setError({ code: 'too_big', message: 'The server refused a message as too large.' });
    if (head === undefined) return;
    if (this.countFault(head) >= 2) this.hold(head, HELD_CODES.tooBig, 'The server refused this change as too large to take.');
  }

  /** The wait before attempt number `attempt`: exponential, capped, with jitter so devices do not retry in step. */
  retryDelay(attempt: number): number {
    const base = Math.min(this.backoff.maxMs, this.backoff.initialMs * this.backoff.factor ** attempt);
    return Math.round(base * (0.5 + 0.5 * this.random()));
  }

  private scheduleReconnect(): void {
    if (!this.started || this.halted !== null || this.reconnectTimer !== null) return;
    const delay = this.retryDelay(this.attempt);
    this.attempt++;
    this.reconnectAt = this.timers.time() + delay;
    this.reconnectTimer = this.timers.set(() => {
      this.reconnectTimer = null;
      this.connectNow();
    }, delay);
  }

  private clearTimer(name: 'reconnectTimer' | 'pingTimer' | 'silenceTimer' | 'stableTimer' | 'haltTimer' | 'snapshotTimer'): void {
    const handle = this[name];
    if (handle === null) return;
    this.timers.clear(handle);
    this[name] = null;
  }

  private schedulePing(link: Link): void {
    this.clearTimer('pingTimer');
    this.pingTimer = this.timers.set(() => {
      this.pingTimer = null;
      if (this.link !== link) return;
      this.transmit(link, { type: 'ping' });
      if (this.link === link) this.schedulePing(link);
    }, this.heartbeat.intervalMs);
  }

  /** (Re)starts the wait after which a silent connection counts as dead. */
  private armSilence(link: Link): void {
    this.clearTimer('silenceTimer');
    this.silenceTimer = this.timers.set(() => {
      this.silenceTimer = null;
      this.dropAndRetry(link, { code: 'timeout', message: 'The server stopped answering.' });
    }, this.heartbeat.timeoutMs);
  }

  private stopLinkTimers(): void {
    this.clearTimer('pingTimer');
    this.clearTimer('silenceTimer');
    this.clearTimer('stableTimer');
  }

  /** Closes the connection on purpose. Its own close event is not heard. */
  private closeLink(code?: number): void {
    const link = this.link;
    this.link = null;
    this.stopLinkTimers();
    try {
      link?.connection?.close(code);
    } catch {
      // A socket that will not close is abandoned all the same.
    }
  }

  /** Gives up on this connection and tries again after the backoff. */
  private dropAndRetry(link: Link, error: SyncErrorInfo, code?: number): void {
    if (this.link !== link) return;
    this.setError(error);
    this.closeLink(code);
    this.setStatus('offline');
    this.scheduleReconnect();
  }

  /** Sends one message. A socket that throws (closing, gone) is dropped and made again. */
  private transmit(link: Link, message: Parameters<Connection['send']>[0]): void {
    try {
      link.connection?.send(message);
    } catch (error) {
      this.dropAndRetry(link, errorInfo('transport', error));
    }
  }

  /**
   * Stops trying until the host calls `start` again. `needs-update` and
   * `error` also try again on their own after a long wait, in case the
   * server was updated or the fault was passing; `signed-out` waits for the
   * host, since only a new token can help. The copy and its queue stay, and
   * `run` keeps working.
   */
  private halt(kind: Halt, error: SyncErrorInfo): void {
    this.halted = kind;
    this.setError(error);
    this.clearTimer('reconnectTimer');
    this.clearTimer('haltTimer');
    this.abandonSnapshot();
    this.closeLink();
    this.inbox.length = 0;
    this.setStatus(kind);
    const restoring = kind === 'error' && RETRIED_SOON.has(error.code);
    this.askingAgain = restoring;
    this.disagreed = error.code === RESTORE_CODES.disagree ? this.disagreed + 1 : 0;
    const settled = this.disagreed > DISAGREE_SOON;
    if (kind === 'signed-out' || !this.started) return;
    this.haltTimer = this.timers.set(
      () => {
        this.haltTimer = null;
        if (this.halted !== kind || !this.started) return;
        this.halted = null;
        this.snapshotStreak = 0;
        this.messageFaults = 0;
        this.importFaults = 0;
        this.attempt = 0;
        this.connectNow();
      },
      // Nothing changes for a device that disagrees until the owner acts, so it settles to the long wait, in full.
      Math.round(settled ? this.haltRetryMs * (1 + 0.1 * this.random()) : (restoring ? this.restoreRetryMs : this.haltRetryMs) * (0.5 + 0.5 * this.random())),
    );
  }

  /**
   * The copy has shown it is in step: the backoff starts again from its
   * first wait, and a snapshot may be taken again if one is needed. Called
   * when a commit applies while live, and after `stableMs` live.
   */
  private markStable(): void {
    this.attempt = 0;
    this.messageFaults = 0;
    this.snapshotStreak = 0;
  }

  // -------------------------------------------------------------- messages

  /** Handles queued messages in arrival order, one at a time, never two at once. */
  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      for (let next = this.inbox.shift(); next !== undefined; next = this.inbox.shift()) {
        const { link, message } = next;
        // A message from a connection already given up on is never applied.
        if (this.link !== link) continue;
        this.lastHeard = this.timers.time();
        this.armSilence(link);
        try {
          this.handle(link, message);
        } catch (error) {
          this.messageFault(link, errorInfo('internal', error));
        }
      }
    } finally {
      this.draining = false;
    }
  }

  /**
   * A message the engine could not handle: a fault, not a conflict (those
   * never throw). The connection starts again after the backoff. After
   * `maxFaults` in a row with no stable stretch between, the same message
   * would only fail again, so the copy is replaced by a snapshot once; if
   * one was already taken in this stretch, the engine stops with `error`.
   */
  private messageFault(link: Link, error: SyncErrorInfo): void {
    this.messageFaults++;
    if (this.messageFaults < this.maxFaults) {
      this.dropAndRetry(link, error);
      return;
    }
    const info = { code: error.code, message: `${error.message} (${this.messageFaults} times in a row)` };
    if (this.snapshotStreak >= 1) {
      this.halt('error', { code: info.code, message: `${info.message}; sync has stopped` });
      return;
    }
    this.messageFaults = 0;
    this.requestSnapshot(info, []);
  }

  private handle(link: Link, message: ServerMessage): void {
    switch (message.type) {
      case 'welcome':
        if (link.phase !== 'hello') return this.outOfTurn(link, message.type);
        return this.onWelcome(link, message);
      case 'refused':
        return this.onRefused(message.code, message.message);
      case 'commit':
        if (link.phase !== 'catching-up' && link.phase !== 'live') return this.outOfTurn(link, message.type);
        return this.onCommit(link, message);
      case 'result':
        if (link.phase !== 'catching-up' && link.phase !== 'live') return this.outOfTurn(link, message.type);
        return this.onResult(link, message);
      case 'caught-up':
        if (link.phase !== 'catching-up') return this.outOfTurn(link, message.type);
        return this.onCaughtUp(link, message.seq);
      case 'resnapshot':
        return this.requestSnapshot({ code: 'resnapshot', message: 'The server asked for a new snapshot.' }, []);
      case 'digests-wanted':
        if (link.phase !== 'giving') return this.outOfTurn(link, message.type);
        return this.transmit(link, { type: 'digests', ...recordAfter(this.db, message.after, { digests: message.limit }) });
      case 'record-wanted':
        if (link.phase !== 'giving') return this.outOfTurn(link, message.type);
        // The copy's confirmed events only: what the server once sent this device, and never its queue.
        return this.transmit(link, { type: 'record', ...recordAfter(this.db, message.after) });
      case 'record-refused':
        if (link.phase !== 'giving') return this.outOfTurn(link, message.type);
        return this.disagrees();
      case 'pong':
        // Heard back after catch-up: the connection works, so the backoff starts again from its first wait.
        if (link.phase === 'live') this.attempt = 0;
        return;
      case 'last-seen':
        return this.onLastSeen(message.devices);
    }
  }

  private outOfTurn(link: Link, type: string): void {
    this.messageFault(link, { code: 'protocol', message: `The server sent "${type}" out of turn.` });
  }

  private onWelcome(link: Link, message: WelcomeMessage): void {
    if (message.protocol !== PROTOCOL_VERSION || message.schemaVersion !== currentSchemaVersion(this.db)) {
      this.halt('needs-update', {
        code: 'upgrade-needed',
        message: `The server speaks protocol ${message.protocol} at schema ${message.schemaVersion}; this app speaks ${PROTOCOL_VERSION} at ${currentSchemaVersion(this.db)}.`,
      });
      return;
    }
    if (!this.checkServer()) return;
    try {
      setDeviceId(this.db, message.deviceId);
    } catch (error) {
      // The token belongs to another device than this copy does. Syncing
      // would mix two devices' work, so it stops until the host sorts it out.
      this.halt('error', errorInfo('wrong_device', error));
      return;
    }
    setServerTimeZone(this.db, message.timeZone);
    // A server that takes no changes says so before anything else. The queue stays here, and nothing replaces the copy.
    switch (message.restore) {
      case 'giving':
        link.phase = 'giving';
        this.setError({ code: RESTORE_CODES.giving, message: 'The server was restored from a backup, and this device is giving it the changes it lacks.' });
        this.setStatus('error');
        return;
      case 'checking':
        // The server asks this copy to show what it holds past the server, and closes. The next connection says what came of it.
        link.phase = 'giving';
        this.setError({ code: AHEAD_OF_SERVER, message: 'This copy holds changes the server does not. Nothing was removed here, and sync has stopped.' });
        this.setStatus('error');
        return;
      case 'waiting':
        this.halt('error', { code: RESTORE_CODES.waiting, message: 'The server is being restored from a backup, and not from this device. Changes made here are kept and sent when that is done.' });
        return;
      case 'disagree':
        this.disagrees();
        return;
      case 'behind':
        // Said to every device, also to one that holds no more than the server: nothing moves until the command is run.
        this.halt('error', {
          code: AHEAD_OF_SERVER,
          message: 'The server holds less than one of its devices, so it takes no changes. Nothing was removed here, and sync has stopped.',
        });
        return;
      case undefined:
        break;
    }
    const lastSeq = getLastSeq(this.db);
    // First, before anything may replace the copy: does the server hold what this copy took from it? The
    // copy's place is read from its events as well as from its number, so no number can hide them.
    const stands = Math.max(lastSeq, newestConfirmedEvent(this.db)?.seq ?? 0);
    if (message.seq < stands) {
      this.aheadOfServer(`This copy has seq ${stands}; the server only ${message.seq}.`);
      return;
    }
    if (message.ahead === true) {
      // The server compared what `hello` said this copy holds with its own log, and it is not there.
      this.aheadOfServer(`The server's log does not hold what this copy took from it up to seq ${stands}.`);
      return;
    }
    // A copy that never synced, or one given to another device (`pairDeviceCopy`), starts from a snapshot.
    // The import checks the snapshot against the copy's events once more (`SnapshotBehindError`).
    if (lastSeq === 0 || snapshotWanted(this.db) || this.snapshotOwed) {
      this.requestSnapshot(null, []);
      return;
    }
    link.phase = 'catching-up';
    this.disagreed = 0;
    this.setStatus('catching-up');
  }

  /**
   * The server's log does not hold what this copy took from it. A snapshot
   * would bring the copy in step by removing those changes, so the engine
   * never takes one here. It stops and keeps everything: the copy, its
   * queue, and `run`. It tries again after the long wait, and carries on by
   * itself if the server has its log back. There is no option that turns
   * this into a snapshot.
   */
  private aheadOfServer(detail: string): void {
    this.halt('error', {
      code: AHEAD_OF_SERVER,
      message: `${detail} The server has lost changes this copy holds. Nothing was removed here, and sync has stopped.`,
    });
  }

  /** The server and this copy each hold changes the other does not, so neither can go on from the other. Everything is kept here. */
  private disagrees(): void {
    this.halt('error', {
      code: RESTORE_CODES.disagree,
      message: "This device's record of changes and the server's have grown apart. Nothing was removed here, and sync has stopped.",
    });
  }

  /**
   * Keeps the copy to one server. The first `welcome` records the server
   * the host named; a later one from another server stops sync. Returns
   * whether to go on.
   */
  private checkServer(): boolean {
    if (this.serverId === undefined) return true;
    const stored = getServerId(this.db);
    if (stored === null) {
      setServerId(this.db, this.serverId);
      return true;
    }
    if (stored === this.serverId) return true;
    this.halt('error', {
      code: 'wrong_server',
      message: `This copy belongs to ${stored}, not ${this.serverId}. Syncing it with another server would mix the two.`,
    });
    return false;
  }

  private onRefused(code: RefusalCode, message: string | undefined): void {
    const info = { code, message: message ?? `The server refused this device (${code}).` };
    if (code === 'unauthorized' || code === 'revoked') this.halt('signed-out', info);
    else this.halt('needs-update', info);
  }

  private onCommit(link: Link, message: CommitMessage): void {
    const queued = new Set(this.queuedIds());
    // Operations of this device the commit answers: if the commit cannot be
    // applied, they leave the queue with the snapshot instead of being run twice.
    const answering = [...new Set(message.events.map((event) => event.opId))].filter((id) => queued.has(id));
    const applied = this.applyFromServer(link, commitInput(message), answering);
    if (applied && link.phase === 'live' && this.link === link) this.markStable();
  }

  private onResult(link: Link, message: ResultMessage): void {
    const verdict = judgeResult(message);
    const name = getPending(this.db, message.opId)?.name ?? 'an operation';
    if (verdict === 'answered' || verdict === 'kept') {
      if (verdict === 'kept') {
        this.setError({
          code: `dropped:${message.code ?? ''}`,
          message: `The server could not run ${name} (${message.code ?? 'no code'}). It kept what was typed in its record.`,
        });
      }
      this.opFaults.delete(message.opId);
      // A drop is passed on with its code: core keeps a record of it on this copy when the user would
      // notice that the change went away, for one quiet line in the "what changed" view (case U9).
      // A repeat answered from the server's record counts by what was recorded the first time.
      const outcome = message.outcome === 'duplicate' ? message.recorded : message.outcome;
      const dropped = outcome === 'dropped' && message.code !== undefined ? [{ opId: message.opId, code: message.code }] : [];
      this.applyFromServer(link, { events: [], answered: [message.opId], dropped, heardAt: this.clock().toISOString() }, [message.opId]);
      // Dropped because a scrub erased the place it typed into: the queue held the last copy of that
      // text here, and it has just left the queue. It leaves the file too.
      if (message.outcome === 'dropped' && message.code === STALE_AFTER_SCRUB) purgeFreedText(this.db);
      return;
    }
    const why = `The server answered ${name} with ${message.outcome}${message.code ? ` (${message.code})` : ''}, which does not say it has it.`;
    if (verdict === 'conflict') {
      // Nothing was recorded, so sending it again is safe. It is tried on a
      // new connection, and after a few it is held: it stays in the queue,
      // and the hold is stored, so a restart does not send it again either.
      this.setError({ code: HELD_CODES.conflictId, message: why });
      if (getPending(this.db, message.opId) === null) return;
      if (countPendingRefusal(this.db, message.opId) >= CONFLICT_CONNECTIONS) {
        holdPending(this.db, message.opId, HELD_CODES.conflictId);
        this.hold(message.opId, HELD_CODES.conflictId, why);
        this.notifyState();
        return;
      }
      this.dropAndRetry(link, { code: HELD_CODES.conflictId, message: why });
      return;
    }
    this.setError({ code: 'unanswered', message: why });
    if (this.countFault(message.opId) >= this.maxFaults) {
      this.hold(message.opId, HELD_CODES.unanswered, why);
      return;
    }
    // Kept queued; a new connection sends it again, after a growing wait.
    this.dropAndRetry(link, { code: 'unanswered', message: why });
  }

  private onCaughtUp(link: Link, seq: number): void {
    const lastSeq = getLastSeq(this.db);
    if (seq !== lastSeq) {
      this.messageFault(link, { code: 'protocol', message: `The server says it is caught up at ${seq}; this copy is at ${lastSeq}.` });
      return;
    }
    // The queue goes out before anyone hears the copy is live, so an
    // operation made by a listener cannot overtake an older one.
    link.phase = 'live';
    for (const op of listPending(this.db)) {
      if (this.link !== link) return;
      if (!link.sent.has(op.opId) && !this.held.has(op.opId)) this.send(link, op);
    }
    if (this.link !== link) return;
    // A server that does not know this question ignores it.
    this.transmit(link, { type: 'last-seen-wanted' });
    if (this.link !== link) return;
    this.clearTimer('stableTimer');
    this.stableTimer = this.timers.set(() => {
      this.stableTimer = null;
      if (this.link === link) this.markStable();
    }, this.stableMs);
    this.setStatus('live');
  }

  /**
   * When the server last heard from each device. It is bookkeeping: no event,
   * nothing queued, and never a reason to drop the connection. Core ignores a
   * list that is not one, and times that cannot be written are let go, since
   * the server sends all of them again on the next connection.
   */
  private onLastSeen(devices: unknown): void {
    try {
      if (!takeLastSeen(this.db, devices)) return;
    } catch {
      return;
    }
    this.emitChange({ source: 'server', changed: [], everything: false, failing: this.failingList(), answered: [], fastPath: false, lastSeen: true });
  }

  /**
   * A commit or a result, through `rebase`. A copy that cannot take it is
   * replaced by a snapshot; `answering` are the operations the message
   * answered, which then leave the queue with the snapshot. Returns whether
   * it applied.
   */
  private applyFromServer(link: Link, input: RebaseInput, answering: readonly string[]): boolean {
    let result;
    try {
      result = rebase(this.db, input);
    } catch (error) {
      if (!isReplicaDivergedError(error)) throw error;
      // The copy is about to be replaced. A drop it could not take (a scrub the server dropped) is
      // recorded first, while the operation is still queued here.
      for (const drop of input.dropped ?? []) {
        recordDroppedOperation(this.db, { ...drop, ...(input.heardAt !== undefined ? { at: input.heardAt } : {}) });
      }
      // Core names the operations it found answered (a dropped scrub); with
      // those the message itself answered, they leave the queue in the import.
      const named = error.details['answered'];
      const more = Array.isArray(named) ? named.filter((id): id is string => typeof id === 'string') : [];
      this.requestSnapshot(errorInfo('diverged', error), [...answering, ...more]);
      return false;
    }
    for (const id of result.answered) {
      const at = link.awaiting.indexOf(id);
      if (at >= 0) link.awaiting.splice(at, 1);
      this.held.delete(id);
      this.opFaults.delete(id);
    }
    // Nothing to do (a result for an operation no longer queued): the replay
    // did not run, so what is known about failing operations still stands.
    if (!result.fastPath && result.changed.length === 0 && result.answered.length === 0) return true;
    if (!result.fastPath) {
      this.failing.clear();
      for (const failure of result.failing) this.failing.set(failure.opId, failure);
    }
    for (const id of result.answered) this.failing.delete(id);
    this.reportFaults(result.failing);
    this.refreshPending();
    this.emitChange({
      source: 'server',
      changed: result.changed,
      // A scrub or an emptied trash rewrote stored history: rows that are
      // not in `changed` (other events, search results) may read differently.
      everything: result.erased,
      failing: this.failingList(),
      answered: result.answered,
      fastPath: result.fastPath,
    });
    return true;
  }

  /**
   * A queued operation that failed on replay for a reason other than a rule
   * (core reports such a fault with a code that is no rule's) stays queued
   * like any failing operation: the server runs it under its own rules and
   * settles it, and the engine never retries or drops it. It is also kept as
   * the last error, since it may point at a bug worth knowing about.
   */
  private reportFaults(failing: readonly LocalFailure[]): void {
    // Not run again because a scrub erased where it was aimed is the scrub rule at work, not a fault.
    const fault = failing.find((failure) => !isRuleCode(failure.code) && failure.code !== STALE_AFTER_SCRUB);
    if (fault === undefined) return;
    this.setError({ code: REPLAY_FAULT, message: `${fault.name} (${fault.opId}) failed here: ${fault.code}: ${fault.message}` });
  }

  private send(link: Link, op: PendingOperation): void {
    const earlier = sentAs(this.db, op.opId);
    const message: OpMessage = earlier.length === 0 ? opMessage(op) : { ...opMessage(op), sentAs: earlier };
    if (utf8Length(JSON.stringify(message)) > this.maxMessageBytes) {
      this.hold(op.opId, HELD_CODES.tooBig, `This change is larger than the server takes (${this.maxMessageBytes} bytes).`);
      return;
    }
    link.sent.add(op.opId);
    link.awaiting.push(op.opId);
    // From here the server may hold what it carries (see core's `scrubQueuedInputs`).
    markPendingSent(this.db, op.opId);
    this.transmit(link, message);
  }

  private countFault(opId: string): number {
    const count = (this.opFaults.get(opId) ?? 0) + 1;
    this.opFaults.set(opId, count);
    return count;
  }

  /** Holds an operation back from the server for this run. It stays queued and is listed as failing. */
  private hold(opId: string, code: string, message: string): void {
    const op = getPending(this.db, opId);
    if (op === null) return;
    this.held.set(opId, { opId, name: op.name, code, message });
    this.setError({ code, message: `${op.name}: ${message}` });
    this.emitChange({ source: 'local', changed: [], everything: false, failing: this.failingList(), answered: [], fastPath: false });
  }

  // ------------------------------------------------------------- snapshots

  /**
   * Drops the connection and loads a fresh snapshot; `error` says why, or
   * null for a copy that never synced, which fetches at once. Otherwise the
   * fetch waits out the backoff, so a server that keeps asking is not
   * hammered. A second snapshot needed before the copy was live and stable
   * stops sync: snapshots are not helping.
   */
  private requestSnapshot(error: SyncErrorInfo | null, answered: readonly string[]): void {
    for (const id of answered) this.answeredAcrossSnapshot.add(id);
    if (this.snapshotStreak >= 1) {
      this.halt('error', {
        code: 'snapshot_loop',
        message: `A fresh snapshot did not help${error ? ` (${error.message})` : ''}. Sync has stopped; the copy and its changes are kept.`,
      });
      return;
    }
    if (error !== null) this.setError(error);
    this.closeLink();
    this.snapshotOwed = true;
    if (error === null) {
      void this.loadSnapshot();
      return;
    }
    this.setStatus('offline');
    this.scheduleReconnect();
  }

  private abandonSnapshot(): void {
    this.generation++;
    this.clearTimer('snapshotTimer');
    this.snapshotAbort?.abort();
    this.snapshotAbort = null;
    this.snapshotting = false;
  }

  private async loadSnapshot(): Promise<void> {
    const generation = ++this.generation;
    const controller = abortController();
    this.snapshotAbort = controller;
    this.snapshotting = true;
    this.snapshotOwed = true;
    this.helloFirst = false;
    this.setStatus('catching-up');
    let lines: unknown[];
    try {
      lines = await new Promise<unknown[]>((resolve, reject) => {
        this.clearTimer('snapshotTimer');
        this.snapshotTimer = this.timers.set(() => {
          this.snapshotTimer = null;
          controller.abort();
          reject(new Error(`The snapshot did not arrive within ${this.snapshotTimeoutMs} ms.`));
        }, this.snapshotTimeoutMs);
        // A fetcher that throws at once is a failed fetch like any other.
        Promise.resolve()
          .then(() => collectLines(this.fetchSnapshot({ signal: controller.signal }), controller.signal))
          .then(resolve, reject);
      });
    } catch (error) {
      if (generation !== this.generation) return;
      this.clearTimer('snapshotTimer');
      this.snapshotFailed(errorInfo('snapshot_failed', error));
      return;
    }
    if (generation === this.generation) this.clearTimer('snapshotTimer');
    // Stopped, started again, or halted while the snapshot was on its way.
    if (generation !== this.generation || !this.started || this.halted !== null) return;
    this.snapshotting = false;
    this.snapshotAbort = null;
    const header = snapshotHeaderSchema.safeParse(lines[0]);
    if (header.success && header.data.schemaVersion !== currentSchemaVersion(this.db)) {
      this.halt('needs-update', {
        code: 'upgrade-needed',
        message: `The snapshot is at schema ${header.data.schemaVersion}; this app is at ${currentSchemaVersion(this.db)}.`,
      });
      return;
    }
    let imported;
    try {
      // Operations answered before the copy was replaced leave the queue in
      // the import instead of running again on the new copy.
      imported = importSnapshot(this.db, lines, { answered: [...this.answeredAcrossSnapshot] });
    } catch (error) {
      if (error instanceof SnapshotBehindError) {
        // The snapshot does not hold what this copy took from the server. Nothing was imported, by any path
        // that led here (a first sync, a new token, the server's `resnapshot`, a diverged copy).
        this.snapshotting = false;
        this.snapshotAbort = null;
        this.snapshotOwed = false;
        this.aheadOfServer(error.message);
        return;
      }
      // A snapshot that arrived and would not import will most likely fail
      // the same way next time: after `maxFaults` in a row, sync stops.
      this.importFaults++;
      if (this.importFaults >= this.maxFaults) {
        this.snapshotting = false;
        this.snapshotAbort = null;
        const info = errorInfo('snapshot_failed', error);
        this.halt('error', { code: info.code, message: `${info.message} (${this.importFaults} times in a row; sync has stopped)` });
        return;
      }
      this.snapshotFailed(errorInfo('snapshot_failed', error));
      return;
    }
    this.importFaults = 0;
    this.answeredAcrossSnapshot.clear();
    this.snapshotOwed = false;
    this.snapshotStreak++;
    const failing = imported.failing;
    for (const id of imported.answered) {
      this.held.delete(id);
      this.opFaults.delete(id);
    }
    this.failing.clear();
    for (const failure of failing) this.failing.set(failure.opId, failure);
    this.reportFaults(failing);
    this.refreshPending();
    this.emitChange({ source: 'snapshot', changed: [], everything: true, failing: this.failingList(), answered: [], fastPath: false });
    this.connectNow();
  }

  private snapshotFailed(error: SyncErrorInfo): void {
    this.snapshotting = false;
    this.snapshotAbort = null;
    if (!this.started || this.halted !== null) return;
    this.helloFirst = true;
    this.setError(error);
    this.setStatus('offline');
    this.scheduleReconnect();
  }

  // ----------------------------------------------------------------- state

  private deviceKind(deviceId: string): string | null {
    const kind = this.db.prepare(`SELECT kind FROM devices WHERE id = :id`).get({ id: deviceId })?.['kind'];
    return typeof kind === 'string' ? kind : null;
  }

  /** Whether an operation id was used on this copy: queued, or in the log. */
  private knownOp(opId: string): boolean {
    if (getPending(this.db, opId) !== null) return true;
    return this.db.prepare(`SELECT 1 AS found FROM events WHERE op_id = :id LIMIT 1`).get({ id: opId }) !== undefined;
  }

  private queuedIds(): string[] {
    return this.db
      .prepare(`SELECT op_id FROM sync_pending ORDER BY ord`)
      .all()
      .map((row) => String(row['op_id']));
  }

  private countPending(): number {
    return Number(this.db.prepare(`SELECT count(*) AS n FROM sync_pending`).get()?.['n'] ?? 0);
  }

  /** The rows an operation changed here, and whether the screens should read everything instead. */
  private changedBy(opId: string): { entities: ChangedEntity[]; everything: boolean } {
    const limit = 5000;
    const events = listEvents(this.db, { opId, limit });
    const seen = new Map<string, ChangedEntity>();
    let everything = events.length >= limit;
    for (const event of events) {
      seen.set(`${event.entity}\u0000${event.entityId}`, { entity: event.entity, entityId: event.entityId });
      if (REWRITING_EVENTS.has(event.op)) everything = true;
    }
    return { entities: [...seen.values()], everything };
  }

  private failingList(): LocalFailure[] {
    const out = new Map(this.failing);
    for (const [id, failure] of this.held) out.set(id, failure);
    return [...out.values()];
  }

  private refreshPending(): void {
    const count = this.countPending();
    if (count === this.pendingCount) return;
    this.pendingCount = count;
    this.notifyState();
  }

  private setStatus(status: SyncStatus): void {
    if (status !== 'error') this.askingAgain = false;
    if (status === this.status) return;
    this.status = status;
    this.notifyState();
  }

  private setError(error: SyncErrorInfo): void {
    this.lastError = error;
    this.notifyState();
  }

  /** A listener's error: told to `onError`, or kept as the last error. Never thrown on, so it cannot bring the host down. */
  private report(error: unknown): void {
    if (this.onError !== undefined) {
      try {
        this.onError(error);
      } catch {
        // An error handler that throws has nobody left to tell.
      }
      return;
    }
    // Set without telling the listeners, one of which just threw.
    this.lastError = errorInfo('listener', error);
  }

  private notifyState(): void {
    const state = this.getState();
    for (const listener of [...this.stateListeners]) {
      try {
        listener(state);
      } catch (error) {
        this.report(error);
      }
    }
  }

  private emitChange(notice: ChangeNotice): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener(notice);
      } catch (error) {
        this.report(error);
      }
    }
  }
}

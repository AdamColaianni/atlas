import type { ChangeNotice, ReadInput, ReadName, ReadResult } from '@atlas/sync/client';
import { facadeError, FacadeError, PASSING_CODES, toFacadeError } from '../facade/client.js';
import { readsAffectedBy } from './affects.js';

/**
 * The read cache. Each read is kept by its name and input, shared by every
 * component that asks for it, and run again when a change notice says its
 * result may have changed.
 *
 * A read that fails keeps the last good result beside the error. A failure
 * that may pass by itself (the copy could not be reached, or did not answer
 * in time) is tried again after a growing wait while anyone watches, and at
 * once for a new watcher. No read waits for ever: one that gets no answer in
 * `timeoutMs` fails with `timeout`.
 *
 * A read's answer is in its snapshot the moment it arrives. Its watchers are
 * told together with the watchers of the other answers of the same burst,
 * each of them once: a page that asked for thirty reads renders once when
 * the thirty answers come together, not thirty times. The burst ends when no
 * read is still out, and then they are told at once; while one is still
 * out, they are told at the end of the turn, so a slow read holds no other
 * back. What the store itself starts (a read marked `refreshing`) is told
 * at once.
 *
 * Nothing here knows React: `subscribe` and `snapshot` are the two functions
 * `useSyncExternalStore` takes.
 */

export interface ReadSnapshot<T> {
  /**
   * `loading`: no result yet. `ready`: `data` is the latest result. `error`:
   * the latest read failed; `data` is the last good result, if there was one.
   */
  readonly status: 'loading' | 'ready' | 'error';
  readonly data: T | undefined;
  readonly error: FacadeError | null;
  /** A newer result is on its way; `data` is still the last one. */
  readonly refreshing: boolean;
  /** Runs the read again now. For a "try again" control beside an error. */
  readonly retry: () => void;
}

const nothing = (): void => undefined;

export const LOADING_SNAPSHOT: ReadSnapshot<never> = Object.freeze({ status: 'loading', data: undefined, error: null, refreshing: false, retry: nothing });

interface Entry {
  readonly name: ReadName;
  readonly input: unknown;
  snapshot: ReadSnapshot<unknown>;
  /** The result as JSON, to keep the same object when a refresh brings back the same thing. */
  json: string | null;
  readonly listeners: Set<() => void>;
  /** Counts fetches, so only the newest answer is kept. */
  generation: number;
  /** A fetch is on its way. */
  fetching: boolean;
  /** Whether a result has arrived since the last change that could affect it. */
  fresh: boolean;
  /** Failures in a row, for the wait before the next try. */
  failures: number;
  retryTimer: unknown;
  readonly retry: () => void;
}

/** JSON with object keys sorted, so two equal inputs make one key. */
function canonical(value: unknown): string {
  if (value === undefined || value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, inner]) => inner !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The cache key of a read. No input and an empty input are the same read. */
export function readKey(name: string, input?: unknown): string {
  const body = canonical(input);
  return `${name} ${body === '{}' ? 'null' : body}`;
}

/** How many results nobody is watching are kept for a return visit. */
const IDLE_KEPT = 200;

/** Where the store sends a read. The facade client fits. */
export type ReadSource = { readByName(name: string, input?: unknown): Promise<unknown> } | { read(name: string, input?: unknown): Promise<unknown> };

export interface StoreTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export interface ReadStoreOptions {
  /** How long a read may take. Default 20 s. Zero or less: no limit. */
  readonly timeoutMs?: number;
  /** The wait before a failed read is tried again: first, longest, growth. Default 1 s, 30 s, 2. */
  readonly retry?: { readonly initialMs: number; readonly maxMs: number; readonly factor: number };
  readonly timers?: StoreTimers;
  /** Hears how each read ended: null when the copy answered with a result, else the failure. */
  readonly onOutcome?: (error: FacadeError | null) => void;
}

export const DEFAULT_READ_TIMEOUT_MS = 20_000;

const DISPOSED = (): FacadeError => facadeError('closed', 'The page stopped reading the copy.');

export class ReadStore {
  private readonly entries = new Map<string, Entry>();
  private readonly ask: (name: string, input?: unknown) => Promise<unknown>;
  private readonly timeoutMs: number;
  private readonly backoff: { readonly initialMs: number; readonly maxMs: number; readonly factor: number };
  private readonly timers: StoreTimers;
  private readonly onOutcome: ((error: FacadeError | null) => void) | undefined;
  private readonly loaders = new Set<(error: FacadeError) => void>();
  /** The reads answered since their watchers were last told. */
  private readonly answered = new Set<Entry>();
  private telling: ReturnType<typeof setTimeout> | null = null;
  /** How many reads are out with no answer yet. */
  private out = 0;
  private disposed = false;
  /** Counts the reads sent, for tests. */
  fetches = 0;

  constructor(source: ReadSource, options: ReadStoreOptions = {}) {
    // The read's name is held as a string here, in the table of entries: the one place `readByName` is for.
    this.ask = 'readByName' in source ? (name, input) => source.readByName(name, input) : (name, input) => source.read(name, input);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    this.backoff = options.retry ?? { initialMs: 1000, maxMs: 30_000, factor: 2 };
    this.timers = options.timers ?? {
      set: (fn, ms) => globalThis.setTimeout(fn, ms),
      clear: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.onOutcome = options.onOutcome;
  }

  /** The current state of a read. Stable until the read's state changes. */
  snapshot<N extends ReadName>(name: N, input?: ReadInput<N>): ReadSnapshot<ReadResult<N>> {
    const entry = this.entries.get(readKey(name, input));
    return (entry?.snapshot ?? LOADING_SNAPSHOT) as ReadSnapshot<ReadResult<N>>;
  }

  /** Watches a read, running it if no fresh result is held. Returns a function that stops watching. */
  subscribe<N extends ReadName>(name: N, input: ReadInput<N> | undefined, listener: () => void): () => void {
    const entry = this.entry(name, input);
    entry.listeners.add(listener);
    // A read that failed is tried again for someone new, without waiting out the backoff.
    const failed = entry.snapshot.status === 'error';
    if ((!entry.fresh || failed) && !entry.fetching) this.fetch(entry);
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size > 0) return;
      this.cancelRetry(entry);
      this.trim();
    };
  }

  /** Runs a read once through the cache, for code that is not a component. Rejects with a `FacadeError`. */
  async load<N extends ReadName>(name: N, input?: ReadInput<N>): Promise<ReadResult<N>> {
    if (this.disposed) throw DISPOSED();
    const entry = this.entry(name, input);
    if (entry.fresh && entry.snapshot.status === 'ready') return entry.snapshot.data as ReadResult<N>;
    return new Promise<ReadResult<N>>((resolve, reject) => {
      let stop: (() => void) | null = null;
      let done = false;
      const finish = (settle: () => void): void => {
        if (done) return;
        done = true;
        this.loaders.delete(abandoned);
        stop?.();
        settle();
      };
      const abandoned = (error: FacadeError): void => finish(() => reject(error));
      const check = (): void => {
        const { status, data, error, refreshing } = entry.snapshot;
        if (done || refreshing || status === 'loading' || entry.fetching) return;
        if (status === 'ready') finish(() => resolve(data as ReadResult<N>));
        else finish(() => reject(error ?? facadeError('internal', 'The read failed.')));
      };
      this.loaders.add(abandoned);
      stop = this.subscribe(name, input, check);
      check();
      if (done) stop();
    });
  }

  /** Runs again every read a change can affect. */
  applyNotice(notice: Pick<ChangeNotice, 'changed' | 'everything' | 'source' | 'answered' | 'lastSeen'>): void {
    const affected = readsAffectedBy(notice);
    if (affected === 'all') this.refreshAll();
    else this.refresh(affected);
  }

  refreshAll(): void {
    this.invalidate(() => true);
  }

  refresh(names: Iterable<ReadName>): void {
    const set = new Set<ReadName>(names);
    this.invalidate((entry) => set.has(entry.name));
  }

  /** Runs again, now, every watched read whose latest try failed. */
  retryFailed(): void {
    for (const entry of [...this.entries.values()]) {
      if (entry.snapshot.status === 'error' && entry.listeners.size > 0 && !entry.fetching) this.fetch(entry);
    }
  }

  /** Stops answering. Results still on their way are dropped, and every `load` still waiting is rejected. */
  dispose(): void {
    this.disposed = true;
    for (const entry of this.entries.values()) this.cancelRetry(entry);
    this.entries.clear();
    this.answered.clear();
    if (this.telling !== null) globalThis.clearTimeout(this.telling);
    this.telling = null;
    const error = DISPOSED();
    for (const abandon of [...this.loaders]) abandon(error);
    this.loaders.clear();
  }

  private entry(name: ReadName, input: unknown): Entry {
    const key = readKey(name, input);
    let entry = this.entries.get(key);
    if (entry === undefined) {
      const made: Entry = {
        name,
        input,
        snapshot: LOADING_SNAPSHOT,
        json: null,
        listeners: new Set(),
        generation: 0,
        fetching: false,
        fresh: false,
        failures: 0,
        retryTimer: null,
        retry: () => {
          if (this.entries.get(key) === made && !made.fetching) this.fetch(made);
        },
      };
      made.snapshot = Object.freeze({ ...LOADING_SNAPSHOT, retry: made.retry });
      entry = made;
      this.entries.set(key, entry);
    }
    return entry;
  }

  private invalidate(matches: (entry: Entry) => boolean): void {
    for (const [key, entry] of [...this.entries]) {
      if (!matches(entry)) continue;
      entry.fresh = false;
      // A result nobody watches is dropped, not kept stale: the next watcher starts from a new read.
      if (entry.listeners.size === 0) {
        entry.generation++;
        this.cancelRetry(entry);
        this.entries.delete(key);
      } else {
        this.fetch(entry);
      }
    }
  }

  private cancelRetry(entry: Entry): void {
    if (entry.retryTimer !== null) this.timers.clear(entry.retryTimer);
    entry.retryTimer = null;
  }

  private fetch(entry: Entry): void {
    if (this.disposed) return;
    const generation = ++entry.generation;
    entry.fetching = true;
    this.cancelRetry(entry);
    this.fetches++;
    this.out++;
    if (entry.snapshot.status !== 'loading' && !entry.snapshot.refreshing) {
      this.publish(entry, { ...entry.snapshot, refreshing: true });
    }
    let answered = false;
    let deadline: unknown = null;
    const settle = (result: { ok: true; data: unknown } | { ok: false; error: FacadeError }): void => {
      if (answered) return;
      answered = true;
      if (deadline !== null) this.timers.clear(deadline);
      this.out--;
      if (this.disposed) return;
      this.onOutcome?.(result.ok ? null : result.error);
      // A change arrived while this read was out: a newer read is on its way, and its answer is the one to keep.
      if (generation !== entry.generation) {
        if (this.out === 0) this.tellAnswered();
        return;
      }
      entry.fetching = false;
      entry.fresh = true;
      if (!result.ok) {
        entry.failures++;
        // The last good result stays, beside the error.
        this.publishAnswer(entry, { status: 'error', data: entry.snapshot.data, error: result.error, refreshing: false, retry: entry.retry });
        if (PASSING_CODES.has(result.error.code) && entry.listeners.size > 0) {
          const wait = Math.min(this.backoff.maxMs, this.backoff.initialMs * this.backoff.factor ** (entry.failures - 1));
          entry.retryTimer = this.timers.set(() => {
            entry.retryTimer = null;
            if (entry.listeners.size > 0 && !entry.fetching) this.fetch(entry);
          }, wait);
        }
        return;
      }
      entry.failures = 0;
      const json = JSON.stringify(result.data) ?? 'undefined';
      if (entry.snapshot.status === 'ready' && json === entry.json) {
        // The same result: keep the object components already hold.
        if (entry.snapshot.refreshing) this.publishAnswer(entry, { ...entry.snapshot, refreshing: false });
        return;
      }
      const same = json === entry.json && entry.snapshot.data !== undefined;
      entry.json = json;
      this.publishAnswer(entry, { status: 'ready', data: same ? entry.snapshot.data : result.data, error: null, refreshing: false, retry: entry.retry });
    };
    if (this.timeoutMs > 0) {
      deadline = this.timers.set(() => {
        deadline = null;
        settle({ ok: false, error: facadeError('timeout', 'The copy did not answer in time.') });
      }, this.timeoutMs);
    }
    let asked: Promise<unknown>;
    try {
      asked = this.ask(entry.name, entry.input);
    } catch (error) {
      asked = Promise.reject(error);
    }
    asked.then(
      (data) => settle({ ok: true, data }),
      (error: unknown) => settle({ ok: false, error: toFacadeError(error) }),
    );
  }

  private publish(entry: Entry, next: ReadSnapshot<unknown>): void {
    entry.snapshot = Object.freeze(next);
    for (const listener of [...entry.listeners]) listener();
  }

  /**
   * Publishes a read's answer. The snapshot changes now. The watchers hear
   * of it now when this was the last read out, and otherwise when the turn
   * ends, in a task of its own, so the answers that arrive one after
   * another in a burst reach them as one change. That timer is the
   * platform's own and not `timers`: it is not one of the store's waits,
   * and a test that holds those still must not hold answers back.
   */
  private publishAnswer(entry: Entry, next: ReadSnapshot<unknown>): void {
    entry.snapshot = Object.freeze(next);
    this.answered.add(entry);
    if (this.out === 0) this.tellAnswered();
    else this.telling ??= globalThis.setTimeout(() => this.tellAnswered(), 0);
  }

  /** Tells every watcher of the reads answered since the last telling, in the order the answers came, each watcher once. */
  private tellAnswered(): void {
    if (this.telling !== null) globalThis.clearTimeout(this.telling);
    this.telling = null;
    if (this.answered.size === 0) return;
    const listeners = new Set<() => void>();
    for (const entry of this.answered) for (const listener of entry.listeners) listeners.add(listener);
    this.answered.clear();
    // A watcher that throws must not keep the others from hearing; its error is thrown again once all were told.
    const thrown: unknown[] = [];
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        thrown.push(error);
      }
    }
    if (thrown.length > 0) throw thrown[0];
  }

  /** Drops the oldest results nobody watches once there are too many. */
  private trim(): void {
    let idle = 0;
    for (const entry of this.entries.values()) if (entry.listeners.size === 0) idle++;
    if (idle <= IDLE_KEPT) return;
    for (const [key, entry] of this.entries) {
      if (idle <= IDLE_KEPT) break;
      if (entry.listeners.size > 0) continue;
      entry.generation++;
      this.cancelRetry(entry);
      this.entries.delete(key);
      idle--;
    }
  }
}

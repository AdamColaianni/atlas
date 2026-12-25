import type { OperationInput, OperationName } from '@atlas/core/browser';
import type { ReadInput, ReadName, ReadResult } from '@atlas/sync/client';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { UNCERTAIN_CODES, type FacadeError } from '../facade/client.js';
import type { AtlasRuntime, BatchOutcome, BatchStep, CopyLink, OperationCall, RunOptions, RunOutcome, SyncMark, Undoable } from './runtime.js';
import { LOADING_SNAPSHOT, type ReadSnapshot } from './store.js';

const RuntimeContext = createContext<AtlasRuntime | null>(null);

/** How often the provider checks whether the date has changed. */
const TODAY_CHECK_MS = 60_000;

/** Puts the runtime in reach of every hook below, and keeps it listening to the copy while mounted. */
export function AtlasProvider({ runtime, children }: { readonly runtime: AtlasRuntime; readonly children: ReactNode }): ReactNode {
  useEffect(() => {
    const stop = runtime.start();
    void runtime.checkToday();
    const timer = setInterval(() => void runtime.checkToday(), TODAY_CHECK_MS);
    const seen = (): void => {
      if (document.visibilityState === 'visible') void runtime.checkToday();
    };
    document.addEventListener('visibilitychange', seen);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', seen);
      stop();
    };
  }, [runtime]);
  return <RuntimeContext.Provider value={runtime}>{children}</RuntimeContext.Provider>;
}

/**
 * The runtime, for hooks. It offers the read cache, `run`, the undo slot,
 * and the two marks, and nothing of the sync engine: not its state, its
 * listeners, or its queue.
 */
export function useAtlas(): AtlasRuntime {
  const runtime = useContext(RuntimeContext);
  if (runtime === null) throw new Error('This component needs an <AtlasProvider> above it.');
  return runtime;
}

// ------------------------------------------------------------------ reads

/** Pass as a read's input to not run it yet (no item is selected, say). */
export const SKIP = Symbol('skip');
export type Skip = typeof SKIP;

const SKIPPED: ReadSnapshot<never> = LOADING_SNAPSHOT;
const noop = (): void => undefined;
const unsubscribed = (): (() => void) => noop;

type ReadArgs<N extends ReadName> = undefined extends ReadInput<N> ? [input?: ReadInput<N> | Skip] : [input: ReadInput<N> | Skip];

/**
 * One read of the copy, by name and input, typed from the facade's table.
 * The result is cached and shared: two components that ask for the same
 * read get the same object, and it is read again whenever a change could
 * have affected it. While a newer result is on its way, `data` stays the
 * last one and `refreshing` is true.
 */
export function useRead<N extends ReadName>(name: N, ...args: ReadArgs<N>): ReadSnapshot<ReadResult<N>> {
  const { reads } = useAtlas();
  const input = args[0];
  const skipped = input === SKIP;
  // The input is compared by content, so an object made during render does not start the read again.
  const key = skipped ? null : JSON.stringify(input ?? null);
  const stable = useRef<{ key: string | null; input: ReadInput<N> | undefined }>({ key: null, input: undefined });
  if (stable.current.key !== key) stable.current = { key, input: skipped ? undefined : (input as ReadInput<N> | undefined) };
  const held = stable.current.input;
  const subscribe = useCallback(
    (listener: () => void) => (skipped ? unsubscribed() : reads.subscribe(name, held, listener)),
    [reads, name, held, skipped],
  );
  const snapshot = useCallback(
    (): ReadSnapshot<ReadResult<N>> => (skipped ? SKIPPED : reads.snapshot(name, held)),
    [reads, name, held, skipped],
  );
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * The same read for several inputs at once (every list's entries, every
 * area's tree). The array keeps its identity until one of its reads changes.
 */
export function useReadMany<N extends ReadName>(name: N, inputs: readonly ReadInput<N>[]): readonly ReadSnapshot<ReadResult<N>>[] {
  const { reads } = useAtlas();
  const key = JSON.stringify(inputs);
  const stable = useRef<{ key: string; inputs: readonly ReadInput<N>[] }>({ key, inputs });
  if (stable.current.key !== key) stable.current = { key, inputs };
  const held = stable.current.inputs;
  const last = useRef<readonly ReadSnapshot<ReadResult<N>>[]>([]);
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = held.map((input) => reads.subscribe(name, input, listener));
      return () => {
        for (const stop of stops) stop();
      };
    },
    [reads, name, held],
  );
  const snapshot = useCallback((): readonly ReadSnapshot<ReadResult<N>>[] => {
    const next = held.map((input) => reads.snapshot(name, input));
    const before = last.current;
    if (before.length === next.length && next.every((one, index) => one === before[index])) return before;
    last.current = next;
    return next;
  }, [reads, name, held]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

// -------------------------------------------------------------------- run

/**
 * A change that got no answer: it may have applied. A screen shows it as
 * "this may have applied", never as a refusal, and offers no blind repeat.
 * `opId` is the operation's id: trying again with the same id (`RunOptions.opId`)
 * cannot run it twice.
 */
export interface UncertainChange {
  readonly error: FacadeError;
  /** The operation's id. Empty for a batch that could not be started. */
  readonly opId: string;
  /** The operation's registry name, or `batch`. */
  readonly operation: string;
}

export interface Runner {
  /** Runs one operation. Resolves with its result or the refusal; never rejects. */
  run<N extends OperationName>(name: N, input: OperationInput<N>, options?: RunOptions): Promise<RunOutcome<N>>;
  /** Runs a computed call, such as the one a drop works out. */
  runCall(call: OperationCall, options?: RunOptions): Promise<RunOutcome>;
  /** Runs several operations as one batch, undone together. */
  runBatch(summary: string, calls: readonly OperationCall[]): Promise<BatchOutcome>;
  /** Runs a batch whose later steps need what the earlier ones returned. Undone together. */
  runBatchWith(summary: string, work: (step: BatchStep) => Promise<void>): Promise<BatchOutcome>;
  /** An operation started through this runner is on its way. */
  readonly busy: boolean;
  /**
   * The last refusal from this runner, until the next run or `clearRefusal`:
   * a rule said no, or the request was never sent, and nothing changed. An
   * outcome that is not known is in `uncertain` instead, never here.
   */
  readonly refusal: FacadeError | null;
  /** The last change from this runner whose outcome is not known, until the next run or `clearRefusal`. */
  readonly uncertain: UncertainChange | null;
  /** Clears both `refusal` and `uncertain`. */
  clearRefusal(): void;
}

type Trouble = { readonly kind: 'refused'; readonly error: FacadeError } | { readonly kind: 'uncertain'; readonly change: UncertainChange };

function troubleOf(outcome: RunOutcome, operation: string): Trouble | null {
  if (outcome.ok) return null;
  return outcome.uncertain ? { kind: 'uncertain', change: { error: outcome.error, opId: outcome.opId, operation } } : { kind: 'refused', error: outcome.error };
}

/**
 * Runs operations from a component. Each call makes its own operation id.
 * A refusal comes back as a value, with the rule's code, and is also kept
 * as `refusal` for the component to show; an outcome that is not known is
 * kept as `uncertain`.
 *
 * The same call made again while the first is still on its way (a double
 * click, a key pressed twice in one tick) is that one call: both callers get
 * the one outcome, and the copy runs it once. Once it has ended, the same
 * call runs again as usual.
 */
export function useRun(): Runner {
  const runtime = useAtlas();
  const [busy, setBusy] = useState(0);
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Calls on their way, by what they ask for. */
  const inFlight = useRef(new Map<string, Promise<unknown>>());

  const track = useCallback(<T,>(what: readonly unknown[] | null, work: () => Promise<T>, troubleIn: (result: T) => Trouble | null): Promise<T> => {
    const key = what === null ? null : JSON.stringify(what);
    const same = key === null ? undefined : inFlight.current.get(key);
    if (same !== undefined) return same as Promise<T>;
    const going = (async (): Promise<T> => {
      if (mounted.current) {
        setBusy((count) => count + 1);
        setTrouble(null);
      }
      try {
        const result = await work();
        if (mounted.current) {
          const found = troubleIn(result);
          if (found !== null) setTrouble(found);
        }
        return result;
      } finally {
        if (key !== null) inFlight.current.delete(key);
        if (mounted.current) setBusy((count) => count - 1);
      }
    })();
    if (key !== null) inFlight.current.set(key, going);
    return going;
  }, []);

  const batchTrouble = useCallback((outcome: BatchOutcome): Trouble | null => {
    if (!outcome.ok) {
      return UNCERTAIN_CODES.has(outcome.error.code) && outcome.error.details['sent'] !== false
        ? { kind: 'uncertain', change: { error: outcome.error, opId: '', operation: 'batch' } }
        : { kind: 'refused', error: outcome.error };
    }
    // What is not known comes first: it is the one that must not be repeated blindly.
    const unsure = outcome.outcomes.find((one) => !one.ok && one.uncertain);
    const first = unsure ?? outcome.outcomes.find((one) => !one.ok);
    return first === undefined ? null : troubleOf(first, 'batch');
  }, []);

  const run = useCallback(
    <N extends OperationName>(name: N, input: OperationInput<N>, options?: RunOptions) =>
      track(
        ['run', name, input, options ?? null],
        () => runtime.run(name, input, options),
        (outcome) => troubleOf(outcome, name),
      ),
    [runtime, track],
  );
  const runCall = useCallback(
    (call: OperationCall, options?: RunOptions) =>
      track(
        ['run', call.name, call.input, options ?? null],
        () => runtime.runCall(call, options),
        (outcome) => troubleOf(outcome, call.name),
      ),
    [runtime, track],
  );
  const runBatch = useCallback(
    (summary: string, calls: readonly OperationCall[]) => track(['batch', summary, calls], () => runtime.runBatch(summary, calls), batchTrouble),
    [runtime, track, batchTrouble],
  );
  const runBatchWith = useCallback(
    // What the steps will be is not known before they run, so two of these are never joined.
    (summary: string, work: (step: BatchStep) => Promise<void>) => track(null, () => runtime.runBatchWith(summary, work), batchTrouble),
    [runtime, track, batchTrouble],
  );
  const clearRefusal = useCallback(() => setTrouble(null), []);
  return useMemo(
    () => ({
      run,
      runCall,
      runBatch,
      runBatchWith,
      busy: busy > 0,
      refusal: trouble?.kind === 'refused' ? trouble.error : null,
      uncertain: trouble?.kind === 'uncertain' ? trouble.change : null,
      clearRefusal,
    }),
    [run, runCall, runBatch, runBatchWith, busy, trouble, clearRefusal],
  );
}

// ------------------------------------------------------------------- sync

/** What the offline mark needs, and nothing else: see `SyncMark`. */
export function useSyncMark(): SyncMark {
  const { syncMark } = useAtlas();
  return useSyncExternalStore(syncMark.subscribe, syncMark.get, syncMark.get);
}

/**
 * Whether the local copy itself can be reached: `unknown` until it has
 * answered or failed to, then `reachable` or `unreachable`. Unreachable
 * means the app cannot read or write at all until it is back.
 */
export function useCopyLink(): CopyLink {
  const { link } = useAtlas();
  return useSyncExternalStore(link.subscribe, link.get, link.get);
}

// ------------------------------------------------------------------- undo

export interface UndoAffordance {
  /** The last change made here that can be taken back, or null. */
  readonly last: Undoable | null;
  /** For a batch: its summary and whether it was already undone (from `getBatch`). */
  readonly batch: { readonly summary: string; readonly undone: boolean } | null;
  /** Takes it back. Resolves with the outcome, or null when there was nothing. */
  undo(): Promise<RunOutcome<'undoOperation'> | RunOutcome<'undoBatch'> | null>;
  /** Stops offering it. */
  dismiss(): void;
}

/** The undo affordance for the last change made on this device: one operation, or one batch. */
export function useUndo(): UndoAffordance {
  const runtime = useAtlas();
  const last = useSyncExternalStore(runtime.undoable.subscribe, runtime.undoable.get, runtime.undoable.get);
  const batchId = last?.kind === 'batch' ? last.batchId : null;
  const batch = useRead('getBatch', batchId === null ? SKIP : { batchId });
  const undone = batch.data?.undoneAt != null;
  // A batch undone elsewhere (another device, an agent's own undo) is no longer on offer.
  useEffect(() => {
    if (undone && runtime.undoable.get() === last) runtime.undoable.set(null);
  }, [undone, last, runtime]);
  const undo = useCallback(() => runtime.undoLast(), [runtime]);
  const dismiss = useCallback(() => runtime.undoable.set(null), [runtime]);
  return useMemo(
    () => ({
      last: undone ? null : last,
      batch: last?.kind === 'batch' ? { summary: batch.data?.summary ?? last.summary, undone } : null,
      undo,
      dismiss,
    }),
    [last, batch.data, undone, undo, dismiss],
  );
}

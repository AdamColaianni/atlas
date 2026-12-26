import { holdsErased, ulid, type NodeView, type OperationInput, type OperationName, type OperationResult } from '@atlas/core/browser';
import type { FacadeState, HostCallInput, HostCallName, HostCallResult, ReadInput, ReadName, ReadResult } from '@atlas/sync/client';
import type { AppChannel } from '../facade/channel.js';
import { facadeError, toFacadeError, UNCERTAIN_CODES, type Facade, type FacadeError } from '../facade/client.js';
import { parseFacadeState } from '../facade/validate.js';
import { SCRUBBED_MARK } from '../core-values.js';
import { NO_DRAFT, readCaptureDraft, removeCaptureDraft, writeCaptureDraft, type CaptureDraft } from './capture-draft.js';
import { readDevicePreference, writeDevicePreference } from './device.js';
import { FORM_DRAFT, FormDrafts, formSubject, textsIn, type FormDraft } from './form-drafts.js';
import { ReadStore, type ReadStoreOptions, type StoreTimers } from './store.js';
import { ValueStore } from './value-store.js';

/**
 * Everything the screens share, with no React in it: the read cache, the
 * sync mark, whether the copy can be reached, and `run`. `AtlasProvider`
 * puts one of these in context; tests make one directly.
 *
 * The facade client itself is not reachable from here. The screens read
 * through `reads` and write through `run`; the engine's state, its listeners,
 * and its queue controls stay behind this class (sync stays invisible).
 */

// ------------------------------------------------------------------- run

/**
 * What became of an operation.
 *
 * - `ok: true` with a `value`: it was applied, and this is its result.
 * - `ok: true` with `value: null`: it was applied, but the answer was lost on
 *   the way (the socket dropped, and the copy no longer remembered the
 *   request when it was sent again). Read what you need again;
 *   `AtlasRuntime.rowsWrittenBy(opId)` says which rows it wrote.
 * - `ok: false`: it was not applied, or it is not known whether it was
 *   (`uncertain`). The error carries the rule's code, or one of the channel's
 *   (`unreachable`, `timeout`, `connection_lost`, `refused`, `closed`).
 *
 * `run` never throws, so nothing reaches a render or an event handler as an
 * exception.
 */
export type RunOutcome<N extends OperationName = OperationName> =
  | { readonly ok: true; readonly value: OperationResult<N>; readonly opId: string }
  | { readonly ok: true; readonly value: null; readonly opId: string }
  | { readonly ok: false; readonly error: FacadeError; readonly opId: string; /** True when the operation may have been applied all the same. */ readonly uncertain: boolean };

/** One operation and its input, for code that works out what to run (a drop, a batch). */
export type OperationCall = { [N in OperationName]: { readonly name: N; readonly input: OperationInput<N> } }[OperationName];

export interface RunOptions {
  /** Ties the operation to a batch, so the batch is undone as one. */
  readonly batchId?: string;
  /** Leave this operation out of the undo affordance. */
  readonly quiet?: boolean;
  /**
   * The operation's id (a ULID). Give the same one when trying again
   * something whose outcome was `uncertain`, and it cannot run twice. Left
   * out, `run` makes one.
   */
  readonly opId?: string;
}

export type BatchOutcome =
  | { readonly ok: true; readonly batchId: string; readonly outcomes: readonly RunOutcome[]; readonly refused: number }
  | { readonly ok: false; readonly error: FacadeError };

/** Runs one call inside a batch that is open. See `AtlasRuntime.runBatchWith`. */
export type BatchStep = (call: OperationCall, /** See `RunOptions.opId`. */ opId?: string) => Promise<RunOutcome>;

/**
 * How an outcome reads on screen. `applied`: done. `refused`: a rule said no
 * and nothing changed. `uncertain`: no answer came, so it may have applied;
 * the screen says so and does not invite a blind repeat.
 */
export type OutcomeKind = 'applied' | 'refused' | 'uncertain';

export function outcomeKind(outcome: { readonly ok: true } | { readonly ok: false; readonly uncertain?: boolean }): OutcomeKind {
  if (outcome.ok) return 'applied';
  return outcome.uncertain === true ? 'uncertain' : 'refused';
}

/** The last change made here that can be taken back. */
export type Undoable =
  | { readonly kind: 'operation'; readonly opId: string; readonly name: OperationName }
  | { readonly kind: 'batch'; readonly batchId: string; readonly summary: string };

/**
 * Operations the undo affordance never offers: the two that cannot be
 * undone (core refuses them), and the undo and batch operations themselves.
 * A test runs each against core and checks that core refuses to undo it.
 */
export const NEVER_OFFERED: ReadonlySet<OperationName> = new Set<OperationName>([
  'emptyTrash',
  'scrubThought',
  'undoBatch',
  'undoOperation',
  'startBatch',
]);

/** They remove text for good, so a draft on the device, which may hold the same text, goes before they do. */
const ERASING: ReadonlySet<OperationName> = new Set<OperationName>(['scrubThought', 'emptyTrash']);

/** What is said when a scrub or an emptied trash is refused because the device still holds a draft that may hold what it erases. */
const DRAFT_STAYS = 'This computer would not remove a draft that may hold the same text, so nothing was erased. Restart Atlas and try again.';

/** Whose copy the drafts on this device were typed over: the id of the device it is, by `listDevices`. */
const DRAFTS_OF = 'draft.device';

/** What an erasing change reaches among the drafts: every wording it erases, the ids it names, and whether it takes the capture draft. */
interface Reach {
  readonly texts: readonly string[];
  readonly ids: ReadonlySet<string>;
  readonly capture: boolean;
}
const holdsAny = (draft: FormDraft, texts: readonly string[]): boolean => textsIn(draft).some((typed) => holdsErased(typed, texts));
const REACHES_NOTHING: Reach = { texts: [], ids: new Set(), capture: false };

/** Whether the text a draft was started from is gone from the node, and a mark stands in the node: it was erased since. */
function erasedUnder(draft: FormDraft, node: NodeView): boolean {
  const saved = [node.title, node.body ?? '', JSON.stringify(node.fields)];
  return saved.some((text) => text.includes(SCRUBBED_MARK)) && Object.values(draft.began).some((text) => text.trim() !== '' && !saved.some((one) => one.includes(text) || one.includes(JSON.stringify(text).slice(1, -1))));
}

// ------------------------------------------------------------- sync mark

/**
 * All the screens may know about sync: enough for one small mark.
 *
 * - `unknown`: the copy has not said yet, or cannot be reached. No mark is shown on a guess.
 * - `connected`: the copy reaches the server (live, or catching up). No mark.
 * - `offline`: it does not, for now (offline, connecting, or stopped on a fault).
 * - `needs-update`: the server speaks a newer version; the app must be updated.
 * - `signed-out`: the device's token was refused or revoked.
 * - `server-behind`: sync has stopped because the server no longer holds
 *   what this copy took from it (the engine's `ahead_of_server`). Nothing
 *   was removed here.
 * - `giving-record`: the server was restored from a backup, and this device
 *   is giving it the changes it lacks.
 * - `server-restoring`: the server is being restored, and this device waits.
 * - `server-disagrees`: sync has stopped because this copy and the server
 *   each hold changes the other does not. Nothing was removed here.
 * - `wrong-server`: sync has stopped because this copy belongs to another
 *   server than the one it is pointed at (the engine's `wrong_server`).
 *
 * How many changes are waiting, or held, is not here and is not for showing.
 */
export type SyncMark = 'unknown' | 'connected' | 'offline' | 'needs-update' | 'signed-out' | 'server-behind' | 'giving-record' | 'server-restoring' | 'server-disagrees' | 'wrong-server';

/** The mark for a state. `code` is the state's `lastError.code`: it tells the stops that have words of their own from any other. */
export function syncMarkOf(status: FacadeState['status'], code: string | null = null): SyncMark {
  switch (status) {
    case 'live':
    case 'catching-up':
      return 'connected';
    case 'needs-update':
      return 'needs-update';
    case 'signed-out':
      return 'signed-out';
    case 'error':
      if (code === 'ahead_of_server') return 'server-behind';
      if (code === 'giving_record') return 'giving-record';
      if (code === 'server_restoring') return 'server-restoring';
      if (code === 'server_disagrees') return 'server-disagrees';
      if (code === 'wrong_server') return 'wrong-server';
      return 'offline';
    case 'offline':
    case 'connecting':
      return 'offline';
  }
}

/**
 * Whether the local copy itself can be reached. `unknown` until the copy has
 * answered or failed to; `unreachable` means the app cannot read or write at
 * all until it is back.
 */
export type CopyLink = 'unknown' | 'reachable' | 'unreachable';

// --------------------------------------------------------------- runtime

export interface AtlasRuntimeOptions {
  readonly facade: Facade;
  /** The channel under the client, for its link events. */
  readonly channel?: AppChannel;
  /** How long a run or a state request may take. Default 30 s. Zero or less: no limit. */
  readonly timeoutMs?: number;
  /** The read cache's limits. */
  readonly reads?: Pick<ReadStoreOptions, 'timeoutMs' | 'retry'>;
  readonly timers?: StoreTimers;
}

export const DEFAULT_RUN_TIMEOUT_MS = 30_000;

/** How many operations that wrote nothing are remembered, to keep them out of the undo slot. */
const EMPTY_KEPT = 64;

export class AtlasRuntime {
  readonly reads: ReadStore;
  /** What is typed in the forms and not saved (`useFormDraft`). */
  readonly forms = new FormDrafts();
  /** `unknown` before the copy has said anything, and while it cannot be reached. */
  readonly syncMark = new ValueStore<SyncMark>('unknown');
  readonly link = new ValueStore<CopyLink>('unknown');
  readonly undoable = new ValueStore<Undoable | null>(null);
  /** How many operations are on their way to the copy. */
  readonly running = new ValueStore<number>(0);
  // True private fields: nothing a component holds can reach the client or the channel.
  readonly #facade: Facade;
  readonly #channel: AppChannel | undefined;
  readonly #timers: StoreTimers;
  readonly #timeoutMs: number;
  readonly #stops: (() => void)[] = [];
  /** Operations made here whose notice said they changed no row. */
  readonly #empty = new Set<string>();
  readonly #captureListeners = new Set<(draft: CaptureDraft) => void>();
  #mark: SyncMark = 'unknown';
  #today: string | null = null;
  #starts = 0;
  #stoppedBefore = false;

  constructor(options: AtlasRuntimeOptions) {
    this.#facade = options.facade;
    this.#channel = options.channel;
    this.#timers = options.timers ?? {
      set: (fn, ms) => globalThis.setTimeout(fn, ms),
      clear: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    this.reads = new ReadStore(options.facade, {
      ...options.reads,
      ...(options.timers !== undefined ? { timers: options.timers } : {}),
      onOutcome: (error) => this.#heard(error),
    });
  }

  /**
   * Starts listening to the copy. Returns a function that stops. Several
   * callers may start it; it stops when the last of them has stopped. After
   * a stop, the next start reads everything again: notices sent meanwhile
   * were not heard.
   */
  start(): () => void {
    this.#starts++;
    if (this.#starts === 1) {
      this.#listen();
      void this.#sameDevice();
      void this.forms.settle(async (opId) => (await this.read('listVisibleEvents', { opId, limit: 1 })).length > 0);
    }
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      this.#starts--;
      if (this.#starts === 0) this.#unlisten();
    };
  }

  /** Stops listening, whoever started it. */
  stop(): void {
    if (this.#starts === 0) return;
    this.#starts = 0;
    this.#unlisten();
  }

  /**
   * Runs an operation on the copy. It makes the operation's id itself, so a
   * request the channel sends twice runs once. If the copy answers that the
   * id was already used, the operation was applied and its answer lost: that
   * is reported as applied with no result, never as a refusal.
   */
  async run<N extends OperationName>(name: N, input: OperationInput<N>, options: RunOptions = {}): Promise<RunOutcome<N>> {
    const opId = options.opId ?? ulid();
    if (!ERASING.has(name)) return this.#run(name, input, options, opId);
    let reach: Reach;
    try {
      reach = name === 'scrubThought' ? await this.#reachOf(input as OperationInput<'scrubThought'>) : REACHES_NOTHING;
    } catch (thrown) {
      // What it would erase could not be read, so no draft could be looked through: it is not sent.
      return { ok: false, error: toFacadeError(thrown), opId, uncertain: false };
    }
    const stays = (): RunOutcome<N> => ({ ok: false, error: facadeError('draft_stays', DRAFT_STAYS), opId, uncertain: false });
    const typed = reach.capture ? readCaptureDraft() : null;
    if (typed !== null) {
      if (!removeCaptureDraft()) return stays();
      this.#tellCapture(NO_DRAFT);
    }
    const outcome = await this.forms.erasing(
      () => this.#run(name, input, options, opId),
      stays,
      (key, draft) => reach.ids.has(key.slice(key.indexOf(' ') + 1)) || holdsAny(draft, reach.texts),
    );
    if (!outcome.ok && !outcome.uncertain) {
      // Nothing was erased. What was typed meanwhile is newer than what was taken.
      if (typed !== null && readCaptureDraft().text === '') {
        writeCaptureDraft(typed);
        this.#tellCapture(typed);
      }
      return outcome;
    }
    // Once more, for what was typed or put into a form while it was on its way.
    await this.forms.dropErased(async (_, draft) => holdsAny(draft, reach.texts));
    if (holdsErased(readCaptureDraft().text, reach.texts)) this.#dropCapture();
    if (outcome.ok) await this.#dropErased();
    return outcome;
  }

  /** Hears of the capture draft when it changed other than by typing: what it holds was erased, or nothing was erased and it is back. */
  onCaptureDraft(listener: (draft: CaptureDraft) => void): () => void {
    this.#captureListeners.add(listener);
    return () => this.#captureListeners.delete(listener);
  }

  #tellCapture(draft: CaptureDraft): void {
    for (const listener of [...this.#captureListeners]) listener(draft);
  }

  #dropCapture(): void {
    removeCaptureDraft();
    this.#tellCapture(NO_DRAFT);
  }

  /** What a scrub reaches among the drafts, asked before it is sent: afterwards the wordings are gone. */
  async #reachOf({ thoughtId, also = [] }: OperationInput<'scrubThought'>): Promise<Reach> {
    const events = await this.read('listVisibleEvents', { entity: 'thoughts', entityId: thoughtId, all: true });
    const texts = [...new Set(events.flatMap(({ before, after }) => [before?.['text'], after?.['text']]).filter((text): text is string => typeof text === 'string'))];
    const { text, opId } = readCaptureDraft();
    return {
      texts,
      ids: new Set([thoughtId, ...also.flatMap((place) => ('listId' in place ? [place.listId, place.nodeId] : [place.id]))]),
      capture: text !== '' && (holdsErased(text, texts) || (opId !== null && events.some((event) => event.opId === opId))),
    };
  }

  /** What was typed on this device goes, from here and from its storage. */
  #clearDrafts(): void {
    this.forms.clear();
    this.#dropCapture();
  }

  /**
   * The drafts belong to the copy they were typed over. When this device is
   * another one than they were kept for (its copy was removed and a new one
   * made, or it was given another token), they go.
   */
  async #sameDevice(): Promise<void> {
    try {
      const here = (await this.read('listDevices')).find((device) => device.thisDevice)?.id;
      if (here === undefined) return;
      const kept = readDevicePreference(DRAFTS_OF);
      if (kept === here) return;
      if (kept !== null) this.#clearDrafts();
      writeDevicePreference(DRAFTS_OF, here);
    } catch {
      // Asked again at the next start.
    }
  }

  async #run<N extends OperationName>(name: N, input: OperationInput<N>, options: RunOptions, opId: string): Promise<RunOutcome<N>> {
    this.running.set(this.running.get() + 1);
    const offered = options.batchId === undefined && options.quiet !== true && !NEVER_OFFERED.has(name);
    const applied = (): void => {
      // An operation that wrote nothing has nothing to take back, and takes nothing away.
      if (this.#empty.delete(opId)) return;
      // A later change was made: the slot names it, or nothing. Never an older one.
      this.undoable.set(offered ? { kind: 'operation', opId, name } : null);
    };
    try {
      const value = await this.#bounded(this.#facade.run(name, input, { opId, ...(options.batchId !== undefined ? { batchId: options.batchId } : {}) }));
      this.#heard(null);
      applied();
      return { ok: true, value, opId };
    } catch (thrown) {
      const error = toFacadeError(thrown);
      this.#heard(error);
      if (error.code === 'duplicate_operation') {
        // The id is this call's own, so the only earlier use of it is this operation: it is on the copy.
        applied();
        return { ok: true, value: null, opId };
      }
      const uncertain = UNCERTAIN_CODES.has(error.code) && error.details['sent'] !== false;
      // It may have been applied: the older change is then no longer the last one.
      if (uncertain) this.undoable.set(null);
      return { ok: false, error, opId, uncertain };
    } finally {
      this.running.set(this.running.get() - 1);
    }
  }

  /** Runs one computed call (from a drop, say). The result is typed by the caller's own knowledge of the name. */
  runCall(call: OperationCall, options: RunOptions = {}): Promise<RunOutcome> {
    return (this.run as (name: OperationName, input: unknown, options: RunOptions) => Promise<RunOutcome>)(call.name, call.input, options);
  }

  /**
   * Runs several operations as one batch, so one undo takes all of them
   * back. Every call is tried, in order; `refused` counts those the copy
   * refused. When the batch itself cannot be started, nothing runs.
   */
  async runBatch(summary: string, calls: readonly OperationCall[]): Promise<BatchOutcome> {
    return this.runBatchWith(summary, async (step) => {
      for (const call of calls) await step(call);
    });
  }

  /**
   * Runs a batch whose later operations depend on what the earlier ones
   * returned (make a period, then schedule to it). `work` gets a `step` that
   * runs one call inside the batch and resolves with its outcome. One undo
   * takes back everything the steps applied. When the batch itself cannot be
   * started, `work` is never called.
   */
  async runBatchWith(summary: string, work: (step: BatchStep) => Promise<void>): Promise<BatchOutcome> {
    const started = await this.run('startBatch', { summary });
    if (!started.ok) return { ok: false, error: started.error };
    let batchId: string | undefined = started.value?.id;
    if (batchId === undefined) {
      // The batch was started and the answer lost: its id is in the log.
      try {
        [batchId] = await this.rowsWrittenBy(started.opId, 'batches');
      } catch (error) {
        return { ok: false, error: toFacadeError(error) };
      }
      if (batchId === undefined) return { ok: false, error: facadeError('internal', 'The batch was started, but the copy could not say which it is.') };
    }
    const outcomes: RunOutcome[] = [];
    const inBatch = batchId;
    const step: BatchStep = async (call, opId) => {
      const outcome = await this.runCall(call, { batchId: inBatch, ...(opId !== undefined ? { opId } : {}) });
      outcomes.push(outcome);
      return outcome;
    };
    await work(step);
    const refused = outcomes.filter((outcome) => !outcome.ok).length;
    if (refused < outcomes.length) this.undoable.set({ kind: 'batch', batchId, summary });
    return { ok: true, batchId, outcomes, refused };
  }

  /**
   * Takes back the last change made here. Resolves with null when there is
   * none. The slot is emptied before the request goes out, so two calls in
   * one tick undo once.
   */
  async undoLast(): Promise<RunOutcome<'undoOperation'> | RunOutcome<'undoBatch'> | null> {
    const last = this.undoable.get();
    if (last === null) return null;
    this.undoable.set(null);
    const outcome =
      last.kind === 'operation' ? await this.run('undoOperation', { opId: last.opId }) : await this.run('undoBatch', { batchId: last.batchId });
    // Never sent: nothing was undone, so it is still on offer. Taken back, or refused by a rule (already undone, or changed since): it is not.
    if (!outcome.ok && outcome.error.code === 'unreachable' && this.undoable.get() === null) this.undoable.set(last);
    return outcome;
  }

  /**
   * The ids of the rows an operation wrote in one table, from the copy's
   * log. For a caller whose operation was applied but whose answer was lost.
   * Empty when the operation is not in the log. Rejects with a `FacadeError`
   * when the copy cannot be asked.
   */
  async rowsWrittenBy(opId: string, entity: string): Promise<string[]> {
    const events = await this.read('listVisibleEvents', { opId, entity, limit: 5000 });
    return [...new Set(events.map((event) => event.entityId))];
  }

  /** One read straight from the copy, not through the cache, with the same bounded wait as a run. Rejects with a `FacadeError`. */
  async read<N extends ReadName>(name: N, ...input: undefined extends ReadInput<N> ? [ReadInput<N>?] : [ReadInput<N>]): Promise<ReadResult<N>> {
    try {
      const value = await this.#bounded(this.#facade.read(name, ...input));
      this.#heard(null);
      return value;
    } catch (thrown) {
      const error = toFacadeError(thrown);
      this.#heard(error);
      throw error;
    }
  }

  /**
   * Asks the host of the copy about its connection settings, or changes
   * them (`@atlas/sync/client`, "host calls"): where the copy syncs to, and
   * whether a device token is set. Never the token. Or about its agent
   * tools: whether they run, and to copy their secret itself. Rejects with a
   * `FacadeError`; `unsupported` when this host holds no such settings.
   */
  async host<N extends HostCallName>(name: N, ...input: undefined extends HostCallInput<N> ? [HostCallInput<N>?] : [HostCallInput<N>]): Promise<HostCallResult<N>> {
    try {
      // Setting the address waits for a person: the host asks them, outside the page, before it answers.
      const asked = this.#facade.host(name, ...input);
      const value = await (name === 'setServerUrl' ? asked : this.#bounded(asked));
      this.#heard(null);
      if (name === 'replaceDeviceToken') {
        this.#clearDrafts();
        // The copy takes the new identity in its own time; the next start notes which it is.
        writeDevicePreference(DRAFTS_OF, null);
      }
      return value;
    } catch (thrown) {
      const error = toFacadeError(thrown);
      this.#heard(error);
      throw error;
    }
  }

  /**
   * Reads everything again when the date has changed. Nothing in the data
   * changes at midnight, yet "today", "slipped", and "overdue" do. The
   * provider calls this on a timer and when the window comes back into view.
   */
  async checkToday(): Promise<void> {
    try {
      const { today } = await this.read('getSettings');
      if (this.#today !== null && this.#today !== today) this.reads.refreshAll();
      this.#today = today;
    } catch {
      // The next check tries again.
    }
  }

  #listen(): void {
    this.#stops.push(
      this.#facade.onState((state) => this.#setMark(syncMarkOf(state.status, state.lastError?.code ?? null))),
      this.#facade.onChange((notice) => {
        if (notice.source === 'local' && notice.opId !== undefined && notice.changed.length === 0 && !notice.everything) {
          this.#empty.add(notice.opId);
          if (this.#empty.size > EMPTY_KEPT) this.#empty.delete(this.#empty.values().next().value ?? notice.opId);
        }
        this.reads.applyNotice(notice);
        // Another device's scrub or emptied trash says to read everything again.
        if (notice.everything && notice.opId === undefined) {
          void this.#dropErased().then(() => {
            if (notice.source !== 'snapshot') return;
            // A fresh copy does not say what was erased before it, so nothing typed stays in the storage. What is
            // being typed goes on in the page, and is written again at the next key.
            writeDevicePreference(FORM_DRAFT, null);
            removeCaptureDraft();
          });
        }
      }),
    );
    if (this.#channel?.onLink) {
      this.#stops.push(
        this.#channel.onLink((up) => {
          const was = this.link.get();
          this.#setLink(up ? 'reachable' : 'unreachable');
          // Notices sent while the link was down are lost, so nothing held can be trusted.
          if (up && was === 'unreachable') {
            this.reads.refreshAll();
            this.#readState();
          }
        }),
      );
    }
    // Notices sent while nobody listened were not heard.
    if (this.#stoppedBefore) this.reads.refreshAll();
    this.#readState();
  }

  /** After an erasing change whose wordings are not known here: the drafts whose subject, or the text they were started from, is gone. */
  async #dropErased(): Promise<void> {
    const thoughtErased = async (thoughtId: string): Promise<boolean> => {
      try {
        return (await this.read('getThought', { thoughtId })).text === SCRUBBED_MARK;
      } catch (error) {
        return toFacadeError(error).code === 'not_found';
      }
    };
    await this.forms.dropErased(async (key, draft) => {
      const subject = formSubject(key);
      if (subject === null) return false;
      if (subject.kind === 'thought') return thoughtErased(subject.id);
      const node = (await this.read('getNodes', { ids: [subject.id], includeTrashed: true }))[subject.id];
      return node === undefined || erasedUnder(draft, node);
    });
    const { opId } = readCaptureDraft();
    if (opId === null) return;
    const [thoughtId] = await this.rowsWrittenBy(opId, 'thoughts').catch(() => []);
    if (thoughtId !== undefined && (await thoughtErased(thoughtId).catch(() => false)) && readCaptureDraft().opId === opId) this.#dropCapture();
  }

  #unlisten(): void {
    this.#stoppedBefore = true;
    for (const stop of this.#stops.splice(0)) stop();
  }

  /** What one answer, or the lack of one, says about whether the copy can be reached. */
  #heard(error: FacadeError | null): void {
    if (error === null) return this.#setLink('reachable');
    switch (error.code) {
      case 'unreachable':
      case 'timeout':
      case 'refused':
        return this.#setLink('unreachable');
      case 'connection_lost':
      case 'closed':
        return;
      default:
        // A refusal by a rule is an answer.
        return this.#setLink('reachable');
    }
  }

  #setLink(next: CopyLink): void {
    const was = this.link.get();
    this.link.set(next);
    // While the copy cannot be reached, what it last said about the server is not known to hold.
    this.syncMark.set(next === 'unreachable' ? 'unknown' : this.#mark);
    if (next === 'reachable' && was === 'unreachable') this.reads.retryFailed();
  }

  #setMark(mark: SyncMark): void {
    this.#mark = mark;
    if (this.link.get() !== 'unreachable') this.syncMark.set(mark);
  }

  #readState(): void {
    this.#bounded(this.#facade.state()).then(
      (raw) => {
        this.#heard(null);
        const state = parseFacadeState(raw);
        if (state !== null) this.#setMark(syncMarkOf(state.status, state.lastError?.code ?? null));
      },
      (error: unknown) => this.#heard(toFacadeError(error)),
    );
  }

  /** The same promise, failing with `timeout` if it takes too long. */
  #bounded<T>(work: Promise<T>): Promise<T> {
    if (this.#timeoutMs <= 0) return work;
    return new Promise<T>((resolve, reject) => {
      const timer = this.#timers.set(() => reject(facadeError('timeout', 'The copy did not answer in time. Check whether the change was made.')), this.#timeoutMs);
      work.then(
        (value) => {
          this.#timers.clear(timer);
          resolve(value);
        },
        (error: unknown) => {
          this.#timers.clear(timer);
          reject(error);
        },
      );
    });
  }
}

/**
 * The journal of changes the server has not answered, as the Worker keeps
 * it. The webview may clear the copy without a word when the phone runs low
 * on space; the journal is a file of the app's own, kept by the shell
 * (`src-tauri/src/journal.rs`), which the webview cannot reach.
 *
 * **The order of the two writes.** A change goes to the copy first, with its
 * place in the queue, in one transaction of core's; then to the journal,
 * forced to disk; and only then is the page told that it is kept. An answer
 * from the server goes to the copy first too, and then the entry leaves the
 * journal. So the journal is always the queue as it was a moment ago, and a
 * kill in between leaves one of two things:
 *
 * - the copy has a change the journal lacks. The page may show it, and was
 *   not told that it is kept. The next start writes it to the journal.
 * - the journal has a change the copy has seen answered. The next start
 *   queues it once more, whatever the copy says of it: the server knows its
 *   id and answers it again without running it. The copy's word is not
 *   enough, since a script in the page could have written a false copy. Only
 *   the server's answer, which comes sealed (`shell.ts`), takes a change out
 *   of the journal.
 *
 * **Whether a change was sent** is in its entry, and is written there before
 * the change goes out (`maySend`). So a scrub masks an unsent change also
 * after the copy was cleared, and never one the server may hold.
 *
 * **The answer to a change waits for the journal,** whether it is yes or no,
 * and so does an answer about where the copy syncs. Notices and reads do
 * not: a screen shows a change as soon as it is made (`made.ts`), and a read
 * never waits behind a write. When the journal fails, the page is told to
 * read everything again, and then that the change was not saved.
 *
 * **Putting back.** What the journal holds and the copy lacks goes into the
 * queue as it was made (id, time, actor, batch, and what the copy had seen),
 * and core runs the queue again, as it does after a rebase. A change that
 * cannot run yet, because it is about something only the server's snapshot
 * will bring, stays queued like any other that fails here, and the snapshot
 * runs the queue again. So it is never in the way, and never dropped.
 */
import { currentOperationName, getDeviceId, getLastSeq, getServerId, idSchema, listPending, markPendingSent, purgeFreedText, sentAs, setServerId, type AtlasDb } from '@atlas/core/browser';
import type { FacadeOutbound, SyncErrorInfo } from '@atlas/sync';
import { z } from 'zod';
// Core's own steps for the queue. They are not in its public entry, which has no way to queue a change with the
// `base` it was made with; the bundle and the tests take core from its source, so these are the same modules.
import { hostTransaction, selectRows } from '../../core/src/events.ts';
import { replayQueue } from '../../core/src/sync/replica.ts';
import { enqueuePending, noteSentAs } from '../../core/src/sync/state.ts';

export interface JournalWrite {
  /** Entries to keep, as an operation's id and its text. One that is there already is replaced, and its old text leaves the file. */
  readonly put: readonly (readonly [string, string])[];
  readonly remove: readonly string[];
  /** Leave nothing of removed entries in the file. */
  readonly purge: boolean;
  /** When something was erased for good (a scrub, an emptied trash) that the file was not told of, in milliseconds: damaged records found before it go too. */
  readonly erased: number | null;
}

/** The shell's file (`seal.ts` reaches it). Both throw when it could not be done. */
export interface Journal {
  /** Every entry's text, and how many records were damaged and could not be read. Also the way on after a write that failed. */
  open(): Promise<{ readonly entries: readonly string[]; readonly damaged: number }>;
  /** Resolves once it is on disk. `clean`: nothing of a removed entry is left in the file. */
  write(change: JournalWrite): Promise<{ readonly clean: boolean; readonly damaged: number }>;
}

const entrySchema = z.object({
  opId: idSchema,
  ord: z.number(),
  name: z.string().min(1),
  input: z.unknown(),
  at: z.string(),
  actor: z.string(),
  batchId: z.string().nullable(),
  base: z.number(),
  /** The server the copy belonged to: a copy made anew does not give these changes to another one. */
  server: z.string().nullable(),
  /** The devices the copy was, the last one last: the server may know the change under any of them. */
  devices: z.array(idSchema),
  /** Whether it may have gone out. An entry of an earlier version does not say, and counts as sent. */
  sent: z.boolean().default(true),
});
const isUnsent = (text: string): boolean => (JSON.parse(text) as { readonly sent?: unknown }).sent === false;

/** Puts back what the copy lacks. Returns the ids it could not queue at all; they stay in the journal. */
function putBack(db: AtlasDb, texts: readonly string[]): { readonly known: Map<string, string>; readonly stuck: Set<string>; readonly count: number } {
  const known = new Map<string, string>();
  const stuck = new Set<string>();
  const lacking: z.infer<typeof entrySchema>[] = [];
  const queued = new Map(listPending(db).map((op) => [op.opId, op]));
  for (const text of texts) {
    const raw = JSON.parse(text) as { readonly opId: string };
    known.set(raw.opId, text);
    const here = queued.get(raw.opId);
    if (here !== undefined) {
      if (!here.sent && !isUnsent(text)) markPendingSent(db, raw.opId);
      continue;
    }
    const entry = entrySchema.safeParse(raw);
    if (!entry.success) stuck.add(raw.opId);
    // Also one whose events are here as the server's. It is not run again on this copy, and the server answers it as a repeat.
    // Under the name the operation has now: a file written by an earlier version of the app may hold another.
    else lacking.push({ ...entry.data, name: currentOperationName(entry.data.name) });
  }
  if (lacking.length === 0) return { known, stuck, count: 0 };
  lacking.sort((a, b) => a.ord - b.ord);
  const deviceId = getDeviceId(db);
  if (deviceId === null) throw new Error('This copy has no device.');
  hostTransaction(db, () => {
    for (const op of lacking) {
      try {
        enqueuePending(db, op);
      } catch {
        stuck.add(op.opId);
        continue;
      }
      if (op.sent) markPendingSent(db, op.opId);
    }
    const devices = new Set(lacking.flatMap((op) => op.devices));
    for (const device of devices) if (device !== deviceId) noteSentAs(db, device);
    const server = lacking.findLast((op) => op.server !== null)?.server;
    if (server != null && getServerId(db) === null) setServerId(db, server);
    // Those that already ran here are refused as repeats, and change nothing.
    replayQueue(db, deviceId);
  });
  purgeFreedText(db);
  return { known, stuck, count: lacking.length };
}

export interface JournalKeeperOptions {
  readonly db: AtlasDb;
  readonly journal: Journal;
  /** Sends one message to the page. */
  readonly post: (message: FacadeOutbound) => void;
  readonly complain: (line: string) => void;
}

const TRIES = 3;
const TRY_AGAIN_MS = 200;
/** How long an answered change may stay in the file, when nothing asked for it to go sooner. */
const PURGE_WITHIN_MS = 1000;
const PURGE_AGAIN_MS = 30_000;

/** Tells the page that anything it shows may be wrong now. */
export const READ_AGAIN: FacadeOutbound = { kind: 'change', notice: { source: 'local', changed: [], everything: true, failing: [], answered: [], fastPath: false } };

const count = (n: number, one: string, more: string): string => (n === 1 ? `1 ${one}` : `${n} ${more}`);

/** The scrubs and emptied trashes this copy has heard of, by operation, each with its time. */
function erasures(db: AtlasDb): Map<string, number> {
  const rows = selectRows(db, `SELECT op_id, max(at) AS at FROM events WHERE op IN ('thought.scrub', 'trash.empty') GROUP BY op_id`);
  return new Map(rows.map((row) => [String(row['op_id']), Date.parse(String(row['at']))]));
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class JournalKeeper {
  /** What is on disk, by operation id. */
  private known: Map<string, string>;
  /** In the journal, and not to be queued by this version of the app: left there. */
  private readonly stuck: ReadonlySet<string>;
  private open = true;
  /** What waits for the journal, in order. Each is told whether it holds the queue. */
  private line: ((kept: boolean) => void)[] = [];
  private busy = false;
  private stopped = false;
  private purge = true;
  private purgeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The page's requests whose answer waits for the journal, and whether each is a change. */
  private readonly held = new Map<number, boolean>();
  /** Entries that the file has, or may have, as never sent. */
  private readonly unsent = new Set<string>();
  /** Damaged records the shell could not read. */
  private damaged: number;
  /** Null until `noteStart`. */
  private heardErasures: Map<string, number> | null = null;
  /** The copy has taken nothing from a server yet: what a first snapshot says was erased may be long ago. */
  private fresh: boolean;
  private erased: number | null = null;
  /** Per operation; it changes only when the copy becomes another device. */
  private devices = { of: '', byOp: new Map<string, string[]>() };
  /** The last write failed: changes are refused before they are made, until one succeeds. */
  behind = false;

  private constructor(
    private readonly options: JournalKeeperOptions,
    found: ReturnType<typeof putBack>,
    damaged: number,
  ) {
    this.damaged = damaged;
    this.fresh = getLastSeq(options.db) === 0;
    for (const [opId, text] of found.known) if (isUnsent(text)) this.unsent.add(opId);
    this.known = found.known;
    this.stuck = found.stuck;
  }

  /** Reads the journal and puts back what the copy lacks. Throws when it cannot be read: the copy is then not used, since changes may be missing from it. */
  static async start(options: JournalKeeperOptions): Promise<JournalKeeper> {
    let opened: Awaited<ReturnType<Journal['open']>> | null = null;
    for (let tried = 1; opened === null; tried++) {
      try {
        opened = await options.journal.open();
      } catch {
        if (tried >= TRIES) throw new Error('the file that keeps unsent changes could not be read. Nothing was changed. Close Atlas and open it again.');
        await wait(TRY_AGAIN_MS);
      }
    }
    const found = putBack(options.db, opened.entries);
    if (found.count > 0) options.complain(`${found.count} changes were put back from the journal.`);
    if (found.stuck.size > 0) options.complain(`${found.stuck.size} changes in the journal could not be queued. They stay there.`);
    if (opened.damaged > 0) options.complain(`${opened.damaged} records of the journal were damaged. What is left of them is in journal.damaged.`);
    const keeper = new JournalKeeper(options, found, opened.damaged);
    const { put, remove } = keeper.owed(keeper.queue());
    const flushed = keeper.flush();
    // What the journal lacks is in it before anything else goes on. When it lacks nothing, all that is left to ask is
    // that no removed entry stays in the file. The shell saw to that as it opened it, and nothing here waits for it.
    if (put.length > 0 || remove.length > 0) await flushed;
    return keeper;
  }

  /**
   * Notes the scrubs and emptied trashes that the copy already knows, so that a new one is told from them. It reads
   * the whole log, so a start puts it off until the first reads are answered. It has to come before anything can
   * change the copy: the host calls it before a change, and before what a server says is heard (`host.ts`).
   */
  noteStart(): void {
    this.heardErasures ??= erasures(this.options.db);
  }

  /** Sends a message to the page: what `hold` named once the journal holds everything it could tell of, and the rest at once. */
  readonly post = (message: FacadeOutbound): void => {
    // A scrub, here or on another device: its text goes from the file now, not in a while.
    if (message.kind === 'change' && message.notice.everything) {
      this.purge = true;
      this.noteErased(message.notice.source === 'snapshot');
    }
    const change = message.kind === 'reply' ? this.held.get(message.id) : undefined;
    if (change === undefined) {
      if (!this.stopped) this.options.post(message);
      // The queue may be another one now. A read changes nothing.
      if (message.kind !== 'reply') this.push(() => undefined);
      return;
    }
    this.push((kept) => {
      if (message.kind === 'reply') this.held.delete(message.id);
      if (kept || !change || message.kind !== 'reply' || !message.ok) return this.options.post(message);
      // It is in the copy, which the phone may clear, and in the journal once there is room. That is not saved.
      const error = { code: 'not_saved', message: 'This was not saved: there is no space left on this phone. Free some space, then look whether this is here, and enter it again if it is not.' };
      this.options.post(READ_AGAIN);
      this.options.post({ kind: 'reply', id: message.id, ok: false, error });
    });
  };

  /** Whether this change may go out now: not while the file has it as never sent. `flush` first, if not. */
  maySend(opId: string): boolean {
    return !this.unsent.has(opId);
  }

  /** What the user should hear of the journal: damaged records, and changes that could not be put back. */
  trouble(): SyncErrorInfo | null {
    const said: string[] = [];
    if (this.damaged > 0) said.push(`${count(this.damaged, 'unsent change', 'unsent changes')} on this phone could not be read, because the file was damaged. What is left was kept. Look whether something you typed is missing.`);
    if (this.stuck.size > 0) said.push(`${count(this.stuck.size, 'unsent change', 'unsent changes')} could not be put back. Nothing was deleted: the text is still kept on this phone.`);
    return said.length === 0 ? null : { code: this.damaged > 0 ? 'journal_damaged' : 'journal_not_queued', message: said.join(' ') };
  }

  private noteErased(bySnapshot: boolean): void {
    const now = erasures(this.options.db);
    const before = this.heardErasures;
    // `noteStart` has always been called by now.
    const news = [...now].filter(([opId]) => !before?.has(opId)).map(([, at]) => at);
    this.heardErasures = now;
    if (news.length > 0) this.erased = Math.max(this.erased ?? 0, bySnapshot && this.fresh ? Math.max(...news) : Date.now());
    if (bySnapshot) this.fresh = false;
  }

  /** The page asked for something under this request id whose answer is to wait for the journal. */
  hold(id: number, change: boolean): void {
    if (change) this.noteStart();
    this.held.set(id, change);
  }

  /** Resolves with whether the journal holds the queue as it is now. */
  flush(): Promise<boolean> {
    return new Promise((resolve) => this.push(resolve));
  }

  stop(): void {
    this.stopped = true;
    if (this.purgeTimer !== null) clearTimeout(this.purgeTimer);
  }

  private push(told: (kept: boolean) => void): void {
    this.line.push(told);
    if (!this.busy) void this.work();
  }

  private async work(): Promise<void> {
    this.busy = true;
    // The engine finishes what it is doing first; its messages come in the middle of that.
    await null;
    while (this.line.length > 0 && !this.stopped) {
      const batch = this.line.splice(0);
      const kept = await this.write();
      if (this.stopped) break;
      for (const told of batch) told(kept);
    }
    this.busy = false;
  }

  private async write(): Promise<boolean> {
    const tries = this.behind ? 1 : TRIES;
    if (this.behind && this.purgeTimer !== null) {
      clearTimeout(this.purgeTimer);
      this.purgeTimer = null;
    }
    for (let tried = 1; !this.stopped; tried++) {
      try {
        await this.once();
        this.behind = false;
        return true;
      } catch {
        this.open = false;
        if (tried < tries) {
          await wait(TRY_AGAIN_MS);
          continue;
        }
        if (!this.behind && !this.stopped) this.options.complain('the journal could not be written. No change is taken until it can be.');
        this.behind = true;
        // Tried again without being asked, so that a change made meanwhile is safe soon after there is room.
        this.purgeLater(PURGE_AGAIN_MS);
        return false;
      }
    }
    return false;
  }

  /** Makes the journal what the queue is now. */
  private async once(): Promise<void> {
    if (!this.open) {
      // What the failed write left on disk is not known here. The shell knows.
      this.known = new Map((await this.options.journal.open()).entries.map((text) => [(JSON.parse(text) as { opId: string }).opId, text]));
      this.open = true;
    }
    const queue = this.queue();
    const { put, remove } = this.owed(queue);
    const purge = this.purge;
    const erased = this.erased;
    if (put.length === 0 && remove.length === 0 && !purge) return;
    this.purge = false;
    // Before the write: also one that fails may leave an entry on disk.
    for (const [opId, text] of put) if (isUnsent(text)) this.unsent.add(opId);
    try {
      const { clean, damaged } = await this.options.journal.write({ put, remove, purge, erased });
      for (const [opId, text] of put) {
        this.known.set(opId, text);
        if (!isUnsent(text)) this.unsent.delete(opId);
      }
      for (const opId of remove) {
        this.known.delete(opId);
        this.unsent.delete(opId);
      }
      this.damaged = damaged;
      if (clean && this.erased === erased) this.erased = null;
      if (!clean) this.purgeLater(purge ? PURGE_AGAIN_MS : PURGE_WITHIN_MS);
    } catch (error) {
      this.purge ||= purge;
      throw error;
    }
  }

  /** How the file differs from the queue. */
  private owed(queue: ReadonlyMap<string, string>): { readonly put: (readonly [string, string])[]; readonly remove: string[] } {
    return {
      put: [...queue].filter(([opId, text]) => this.known.get(opId) !== text),
      remove: [...this.known.keys()].filter((opId) => !queue.has(opId) && !this.stuck.has(opId)),
    };
  }

  private purgeLater(ms: number): void {
    if (this.purgeTimer !== null || this.stopped) return;
    this.purgeTimer = setTimeout(() => {
      this.purgeTimer = null;
      this.purge = true;
      this.push(() => undefined);
    }, ms);
  }

  /** The copy's queue, each operation as its entry's text. */
  private queue(): Map<string, string> {
    const { db } = this.options;
    const server = getServerId(db);
    const device = getDeviceId(db) ?? '';
    if (this.devices.of !== device) this.devices = { of: device, byOp: new Map() };
    const out = new Map<string, string>();
    const byOp = new Map<string, string[]>();
    for (const { opId, ord, name, input, at, actor, batchId, base, sent } of listPending(db)) {
      const devices = this.devices.byOp.get(opId) ?? [...sentAs(db, opId).filter((id) => id !== device), device];
      byOp.set(opId, devices);
      const entry: z.infer<typeof entrySchema> = { opId, ord, name, input, at, actor, batchId, base, server, devices, sent };
      out.set(opId, JSON.stringify(entry));
    }
    this.devices.byOp = byOp;
    return out;
  }
}

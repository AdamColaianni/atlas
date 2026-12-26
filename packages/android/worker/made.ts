/**
 * Tells the screens of a change at the moment core has made it, before it is
 * on disk. A tap waits for this and for nothing else: not for the flush of
 * the copy, not for the journal, and not for another trip to ask what a
 * screen shows now, since the message carries the reads the screens named.
 *
 * It is not the answer to the change. That one says that the change is kept,
 * and still comes when the copy and the journal have it (`journal.ts`).
 *
 * **When.** Core makes a change and its place in the queue in one
 * transaction. This runs where that transaction ends, just before its
 * `COMMIT`: everything of the change is written, and nothing is flushed. The
 * reads are made on the same connection, in the same turn of the Worker, so
 * none can see half a change, and none can come in between.
 *
 * **If the commit then fails,** nothing was changed, and what was told was
 * wrong for a moment. `undone` says so: the screens read everything again, and
 * then hear the error.
 */
import type { AtlasDb } from '@atlas/core/browser';
import { runRead } from '@atlas/sync';
import type { ReadName } from '@atlas/sync/client';
import { readsAffectedBy } from '../../web/src/data/affects.ts';

/** A change that is made and not confirmed. */
export interface Made {
  readonly kind: 'made';
  readonly opId: string;
  /** Whether it changed a row. */
  readonly wrote: boolean;
  /** Every read it can affect. */
  readonly reads: readonly string[] | null;
  /** The new answers, by the key the screens gave the read. An affected read that is not here is to be asked for. */
  readonly answers: Readonly<Record<string, unknown>>;
}

/** A read a screen shows now. */
interface Shown {
  readonly key: string;
  readonly name: string;
  readonly input?: unknown;
}

/** They rewrite what was typed, in the log too. Nothing is told of them early. */
const ERASING = new Set(['scrubThought', 'emptyTrash']);
/** They compare texts, which takes a while. A tap does not wait for them: the screens ask afterwards. */
const SLOW: ReadonlySet<string> = new Set<ReadName>(['findMatches', 'findInboxMatches', 'findScrubTargets', 'search', 'searchPage', 'getWarnings']);

const isShown = (one: unknown): one is Shown => typeof one === 'object' && one !== null && typeof (one as Shown).key === 'string' && typeof (one as Shown).name === 'string';

export interface MadeTeller {
  /**
   * Runs `work`, which hands the request to the facade. Takes the screens' reads out of the request first: they are
   * for here. A request without them is told of in the ordinary way.
   */
  run(request: Readonly<Record<string, unknown>>, work: (request: unknown) => void): void;
  /** Whether this operation was told of. */
  told(opId: string | undefined): boolean;
}

export function madeTeller(options: { readonly db: AtlasDb; readonly clock?: () => Date; readonly tell: (made: Made) => void; readonly undone: () => void }): MadeTeller {
  const { db, tell, undone } = options;
  const clock = options.clock ?? ((): Date => new Date());
  let running: { readonly opId: string; readonly shown: readonly Shown[] } | null = null;
  let last: string | null = null;

  const entities = db.prepare('SELECT DISTINCT entity FROM events WHERE op_id = :op');
  const look = (opId: string, shown: readonly Shown[]): Made => {
    const changed = entities.all({ op: opId }).map((row) => ({ entity: String(row['entity']), entityId: '' }));
    const affected = readsAffectedBy({ source: 'local', changed, everything: false });
    const answers: Record<string, unknown> = {};
    const now = clock();
    for (const { key, name, input } of shown) {
      if (SLOW.has(name) || (affected !== 'all' && !affected.has(name as ReadName))) continue;
      try {
        answers[key] = runRead({ db, viewer: 'user', now }, name, input);
      } catch {
        // A thing that is gone, perhaps. The screen asks for it and is told why.
      }
    }
    return { kind: 'made', opId, wrote: changed.length > 0, reads: affected === 'all' ? null : [...affected], answers };
  };

  const exec = db.exec.bind(db);
  db.exec = (sql) => {
    if (sql !== 'COMMIT' || running === null) return exec(sql);
    const { opId, shown } = running;
    running = null;
    try {
      tell(look(opId, shown));
      last = opId;
    } catch {
      // Whatever it was, the change is what matters. The notice after it tells the screens.
    }
    try {
      exec(sql);
    } catch (error) {
      if (last === opId) undone();
      throw error;
    }
  };

  return {
    run(request, work) {
      const { reads, ...rest } = request;
      last = null;
      if (Array.isArray(reads) && typeof rest['opId'] === 'string' && !ERASING.has(String(rest['name']))) running = { opId: rest['opId'], shown: reads.filter(isShown) };
      try {
        work(rest);
      } finally {
        running = null;
      }
    },
    told: (opId) => opId !== undefined && opId === last,
  };
}

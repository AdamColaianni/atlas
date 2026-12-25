/**
 * The local copy inside the webview: one SQLite file in the webview's own
 * storage (OPFS), through SQLite's `opfs-sahpool` layer.
 *
 * - The layer keeps a fixed set of files open for this Worker alone, so a
 *   second Worker cannot open the copy while this one runs. A page that was
 *   just reloaded can meet the last Worker's files still held for a moment,
 *   so opening is tried for a few seconds.
 * - There is no write-ahead log here (the build has none for this layer).
 *   The journal is a rollback journal with `synchronous = FULL`. A commit
 *   returns after the changed pages have been flushed and the journal has
 *   been taken away with a flush of its own. Each flush is the webview's
 *   `FileSystemSyncAccessHandle.flush()`. So a change is flushed before the
 *   page is told that it was made. The README says what that is worth.
 * - The layer empties a file whose header it cannot read, and SQLite makes
 *   a new database where it finds none. Either would put an empty copy in
 *   the place of a damaged one, so the files are looked at first
 *   (`lookAtCopy`), before the layer touches them.
 * - A start that has nothing to change writes nothing and makes no file.
 */
import type { Database, SAHPoolUtil, Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import { closeDatabase, getDeviceId, prepareDeviceCopy, setUpDatabase, ulid, type AtlasDb } from '@atlas/core/browser';
import { wasmDatabase } from './sqlite.ts';

/** Where the layer keeps its files in the webview's storage, and the copy's name inside it. Changing either loses the copy. */
export const POOL = { name: 'atlas', directory: '/atlas-copy' } as const;
export const COPY_FILE = '/atlas.db';

/** How many files the layer keeps: the copy, its journal, and room. */
const CAPACITY = 6;

/**
 * An empty file beside the layer's own directory, made once the copy holds something. Where it is and the copy is
 * not, the copy is damaged or gone, and is not to be started again empty.
 */
export const MADE = 'atlas-copy-made';

/** Each of the layer's files starts with 4096 bytes of its own: a name that ends in a zero, then flags at byte 512. */
const LAYER_HEADER = 4096;
const LAYER_FLAGS = 512;
const DELETE_ON_CLOSE = 0x8;

/** The copy is there and cannot be used as it is. Trying again does not help. */
export class DamagedCopyError extends Error {
  constructor() {
    super('the copy on this phone is damaged. Nothing was changed or deleted, and Atlas did not start an empty one in its place.');
    this.name = 'DamagedCopyError';
  }
}

async function wasMade(root: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    await root.getFileHandle(MADE);
    return true;
  } catch (error) {
    if ((error as { name?: unknown }).name === 'NotFoundError') return false;
    throw error;
  }
}

/** The layer's directory, or null before the first start. Makes nothing. */
async function layerFiles(root: FileSystemDirectoryHandle): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await (await root.getDirectoryHandle(POOL.directory.slice(1))).getDirectoryHandle('.opaque');
  } catch (error) {
    if ((error as { name?: unknown }).name === 'NotFoundError') return null;
    throw error;
  }
}

/**
 * The layer needs a webview whose file handles close at once (Chromium 108). Before that their methods answered with
 * promises, which the layer would take for sizes and bytes. The layer's own check of this makes a file and deletes it
 * at every start, so the bundle leaves it out (`vite.worker.config.ts`). Where a copy was made, its mark does for it.
 */
async function handlesAreSync(root: FileSystemDirectoryHandle, made: boolean): Promise<void> {
  const name = made ? MADE : `${MADE}-check`;
  // The types of a page do not list what only a Worker has.
  const file = (await root.getFileHandle(name, { create: !made })) as unknown as { createSyncAccessHandle(): Promise<{ close(): unknown }> };
  const closed = (await file.createSyncAccessHandle()).close();
  await closed;
  if (!made) await root.removeEntry(name);
  if (closed !== undefined) throw new Error('Android System WebView is too old for Atlas. Update it in the Play Store, then open Atlas again. Nothing was changed.');
}

/** What was found before the layer opened anything. */
export interface Looked {
  /** The mark is there: a start before this one made a copy. */
  readonly made: boolean;
}

/**
 * Reads the headers of the layer's files, and changes none of them. Throws when a copy was made here and is no longer
 * one the layer would open, or when a file holds data and none is the copy.
 *
 * Only the copy's own header matters. The journal's is written anew at each change, and a power cut in the middle
 * of that leaves one the layer is right to drop: the copy is written only after the journal is whole.
 */
export async function lookAtCopy(): Promise<Looked> {
  const root = await navigator.storage.getDirectory();
  const [made, directory] = await Promise.all([wasMade(root), layerFiles(root)]);
  // With no copy it makes a file, so then it waits until nothing here turns out to be damaged.
  const sync = made ? handlesAreSync(root, made) : null;
  // Damage is told of first. This is waited for below.
  sync?.catch(() => undefined);
  const files: Promise<{ readonly holds: boolean; readonly named: boolean; readonly kept: boolean }>[] = [];
  if (directory !== null) for await (const [, entry] of directory) if (entry.kind === 'file') files.push(headerOf(entry as FileSystemFileHandle));
  const found = await Promise.all(files);
  const whole = found.some(({ holds, named, kept }) => holds && named && kept);
  const data = found.some(({ holds }) => holds);
  // Without the mark this is a first start, perhaps one that was cut short: the copy has its name before anything is written.
  if (made ? !whole : data && !found.some(({ named }) => named)) throw new DamagedCopyError();
  await (sync ?? handlesAreSync(root, made));
  return { made };
}

/** `holds`: more than a header. `named`: it is the copy. `kept`: not marked for deletion. */
async function headerOf(entry: FileSystemFileHandle): Promise<{ readonly holds: boolean; readonly named: boolean; readonly kept: boolean }> {
  const file = await entry.getFile();
  const header = new Uint8Array(await file.slice(0, LAYER_FLAGS + 4).arrayBuffer());
  const holds = file.size > LAYER_HEADER;
  const end = header.indexOf(0);
  if (header.length < LAYER_FLAGS + 4 || end < 1 || new TextDecoder().decode(header.subarray(0, end)) !== COPY_FILE) return { holds, named: false, kept: false };
  return { holds, named: true, kept: (new DataView(header.buffer).getUint32(LAYER_FLAGS) & DELETE_ON_CLOSE) === 0 };
}

/** A well-formed device token that names `deviceId` and holds no secret: core reads only the id from it. */
export function identityOf(deviceId: string): string {
  return `atlas_${deviceId}_${'0'.repeat(24)}`;
}

export interface OpenedCopy {
  readonly db: AtlasDb;
  /** True when this call made the copy. */
  readonly fresh: boolean;
  close(): void;
}

export interface OpenOptions {
  /** How long to keep trying while another Worker still holds the files. Default 5 s. */
  readonly waitMs?: number;
  /** An empty database at the current schema version, made by core's migrations when the app was built (`scripts/empty-copy.ts`). A first start begins with it. Left out, or not to be had, the migrations run here. */
  readonly empty?: () => Promise<Uint8Array>;
  readonly complain?: (line: string) => void;
  /** A look at the files that is under way (`lookAtCopy`), begun while SQLite was made ready. The first try uses it. Each later one looks again. */
  readonly looked?: Promise<Looked>;
}

const timeZone = (): string => new Intl.DateTimeFormat('en-CA').resolvedOptions().timeZone;

/** Until a real token is set (`pairDeviceCopy`), the copy has an identity no server knows. The sample app's comes with one (`scripts/sample-copy.ts`). */
const prepare = (db: AtlasDb): unknown => getDeviceId(db) ?? prepareDeviceCopy(db, identityOf(ulid()), { kind: 'phone' });

/**
 * Makes the new and empty `handle` a copy, from `bytes`, a database with
 * core's schema and nothing in it. It gets its identity in memory first, so
 * that all of it goes to the file at once. That is SQLite's own backup, one
 * transaction under the rollback journal: cut short at any point, it leaves
 * an empty database, and the next start begins again.
 */
function fill(sqlite3: Sqlite3Static, handle: Database, bytes: Uint8Array): void {
  const { capi, wasm } = sqlite3;
  const source = new sqlite3.oo1.DB(':memory:');
  const made = wasmDatabase(sqlite3, source);
  try {
    const at = wasm.allocFromTypedArray(bytes);
    source.checkRc(capi.sqlite3_deserialize(source.pointer!, 'main', at, bytes.length, bytes.length, capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE));
    prepare(setUpDatabase(made, { timeZone: timeZone() }));
    const backup = capi.sqlite3_backup_init(handle.pointer!, 'main', source.pointer!, 'main');
    if (!backup) throw new Error(capi.sqlite3_errmsg(handle.pointer!));
    capi.sqlite3_backup_step(backup, -1);
    // Says what the step came to, and rolls back one that failed.
    handle.checkRc(capi.sqlite3_backup_finish(backup));
  } finally {
    closeDatabase(made);
  }
}

async function openPool(sqlite3: Sqlite3Static, waitMs: number, looked: Promise<Looked> | undefined): Promise<{ readonly pool: SAHPoolUtil; readonly made: boolean }> {
  const end = Date.now() + waitMs;
  for (let look = looked; ; look = undefined) {
    try {
      const { made } = await (look ?? lookAtCopy());
      const options = {
        ...POOL,
        initialCapacity: CAPACITY,
        // Both of these guard the copy. `clearOnInit` empties every file. And without `preserveOnInitFailure`
        // the layer DELETES all its files when it cannot open one of them, which is what a reload can cause.
        clearOnInit: false,
        preserveOnInitFailure: true,
        // Lets a try after a failed one be a real try. The package's types do not list it.
        forceReinitIfPreviouslyFailed: true,
      };
      const pool = await sqlite3.installOpfsSAHPoolVfs(options);
      // The first start may have been cut short with too few files made for a journal beside the copy.
      await pool.reserveMinimumCapacity(CAPACITY);
      return { pool, made };
    } catch (error) {
      if (error instanceof DamagedCopyError || Date.now() >= end) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

export async function openCopy(sqlite3: Sqlite3Static, options: OpenOptions = {}): Promise<OpenedCopy> {
  const { pool, made } = await openPool(sqlite3, options.waitMs ?? 5000, options.looked);
  const handle = new pool.OpfsSAHPoolDb(COPY_FILE);
  const db = wasmDatabase(sqlite3, handle);
  try {
    db.exec('PRAGMA synchronous = FULL');
    const holdsNothing = (): boolean => Number(db.prepare('PRAGMA page_count').get()?.['page_count']) === 0;
    let fresh = holdsNothing();
    const root = made ? null : await navigator.storage.getDirectory();
    // A copy was made, and there is nothing in its file. Another Worker may have made it since the look.
    if (fresh && (root === null || (await wasMade(root)))) throw new DamagedCopyError();
    if (fresh && options.empty !== undefined) {
      try {
        fill(sqlite3, handle, await options.empty());
      } catch (error) {
        // It was written, and the file did not take all of it. It may be gone at the next start, so it gets no mark:
        // that start begins again.
        if (!holdsNothing()) throw error;
        options.complain?.(`the empty copy could not be used, so the tables are made here: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    setUpDatabase(db, { timeZone: timeZone(), synchronous: 'full' });
    // FULL is 2. Anything less could confirm a change before it is flushed, so the copy is not used at all.
    const level = Number(db.prepare('PRAGMA synchronous').get()?.['synchronous']);
    if (!(level >= 2)) throw new Error('This SQLite does not flush every commit.');
    // Made here from the migrations, or by a start that was cut short before it had an identity.
    if (getDeviceId(db) === null) {
      if (root === null || (await wasMade(root))) throw new DamagedCopyError();
      fresh = true;
      prepare(db);
    }
    await root?.getFileHandle(MADE, { create: true });
    return { db, fresh, close: () => closeDatabase(db) };
  } catch (error) {
    closeDatabase(db);
    throw error;
  }
}

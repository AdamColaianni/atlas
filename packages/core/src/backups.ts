import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Upgrade } from './database.js';
import { erasingOperations } from './scrub.js';
import type { AtlasDb } from './sqlite.js';

/**
 * The backup made before a database file is migrated: a copy beside the
 * file, named with the schema version it holds and the time (UTC), as in
 * `atlas.db.before-v10-20270214T091503120Z.bak`. `openDatabase` makes one
 * when its `backups` option is on, which only the server turns on.
 *
 * - No backup, no migration. `make` throws when the copy cannot be made,
 *   checked, and forced to disk, and the migrations do not run.
 * - A copy is written under a name ending in `.part` and renamed when it is
 *   whole, so a `.bak` file is always a complete database.
 * - The newest `KEPT_BACKUPS` stay. They are counted only once the upgrade is
 *   over, so none goes while a migration may still need it.
 * - A backup never outlives a scrub or an emptied trash: one that lacks an
 *   erasure the database holds still has the erased text, and is removed.
 * - Nothing here touches a file whose name is not one of these.
 */

/**
 * How many backups stay. Each is as large as the database, so the number is
 * small; more than one, because a fault in an upgrade may be noticed only
 * after the next.
 */
export const KEPT_BACKUPS = 3;

export interface Backups {
  /**
   * Makes the backup and returns its path. Called while the database's write
   * lock is held and before anything is written (`migrate`).
   */
  make(upgrade: Upgrade): string;
  /** Removes all but the newest `KEPT_BACKUPS`. The one just made always stays. */
  rotate(made: string): void;
  /**
   * Removes every backup that still holds text the database has erased for
   * good. Returns false when one could not be removed.
   */
  removeOutdated(db: AtlasDb): boolean;
}

interface Found {
  readonly path: string;
  readonly version: number;
  readonly stamp: string;
  /** False for what an interrupted copy left behind. */
  readonly whole: boolean;
}

const NAME = /^\.before-v(\d+)-(\d{8}T\d{9}Z)\.bak(\.part(?:-journal)?)?$/;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Forces a file, or a folder's list of names, to disk. */
function sync(path: string): void {
  const handle = openSync(path, 'r');
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

/**
 * The backups of the database file at `path`. `tell` is given one line for
 * each thing worth saying. `openReader` opens a database file read-only.
 */
export function backupsBeside(path: string, tell: (line: string) => void, openReader: (path: string) => AtlasDb): Backups {
  // Beside the file itself, also when `path` is a link to it.
  const file = existsSync(path) ? realpathSync(path) : resolve(path);
  const folder = dirname(file);
  let lastTold = '';

  function withReader<T>(database: string, read: (db: AtlasDb) => T): T {
    const db = openReader(database);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      return read(db);
    } finally {
      db.close();
    }
  }

  /** Throws unless the file is a sound database at this version. */
  function check(copied: string, version: number): void {
    withReader(copied, (db) => {
      const found = Number(db.prepare('PRAGMA user_version').get()?.['user_version']);
      if (found !== version) throw new Error(`the copy says it is at version ${found}`);
      const verdict = db.prepare('PRAGMA quick_check(1)').get()?.['quick_check'];
      if (verdict !== 'ok') throw new Error(`the copy is damaged: ${String(verdict)}`);
    });
  }

  /** Whether the backup holds all of these operations. One that cannot be read is not known to. */
  function holdsAll(backup: string, operations: readonly string[]): boolean {
    try {
      return withReader(backup, (db) => {
        const event = db.prepare('SELECT 1 AS found FROM events WHERE op_id = ? LIMIT 1');
        return operations.every((id) => event.get(id) !== undefined);
      });
    } catch {
      return false;
    }
  }

  /** Newest first. */
  function find(): Found[] {
    const found: Found[] = [];
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.startsWith(basename(file))) continue;
      const match = NAME.exec(entry.name.slice(basename(file).length));
      if (match === null) continue;
      found.push({ path: join(folder, entry.name), version: Number(match[1]), stamp: match[2] ?? '', whole: match[3] === undefined });
    }
    return found.sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : 0));
  }

  /** Removes these files for good. Returns false, and says so once, when one of them stays. */
  function remove(paths: readonly string[], why: string): boolean {
    if (paths.length === 0) return true;
    try {
      for (const path of paths) rmSync(path, { force: true });
      sync(folder);
      return true;
    } catch (error) {
      const line = `${why} could not be removed (${messageOf(error)}). Delete by hand: ${paths.filter((path) => existsSync(path)).join(', ')}`;
      if (line !== lastTold) tell(line);
      lastTold = line;
      return false;
    }
  }

  function copy(version: number): string {
    // Whoever left these behind held the write lock that is held now, so nobody is still writing them.
    for (const left of find().filter((backup) => !backup.whole)) rmSync(left.path, { force: true });
    let at = Date.now();
    const nameAt = (): string => `${file}.before-v${version}-${new Date(at).toISOString().replace(/[-:.]/g, '')}.bak`;
    while (existsSync(nameAt())) at++;
    const target = nameAt();
    const part = `${target}.part`;
    try {
      // Made empty first, so it is never readable by others: SQLite writes into an empty file as it finds it.
      closeSync(openSync(part, 'wx', 0o600));
      // A connection of its own, because VACUUM does not run inside the transaction that holds the lock. It reads
      // what is committed, in the write-ahead log or not, which is what the migrations start from.
      withReader(file, (db) => db.prepare('VACUUM INTO :part').run({ part }));
      check(part, version);
      sync(part);
      renameSync(part, target);
      sync(folder);
    } catch (error) {
      for (const left of [part, `${part}-journal`]) rmSync(left, { force: true });
      throw error;
    }
    return target;
  }

  /**
   * A server that keeps failing the same upgrade is started again and again,
   * and makes a backup each time. An older one with the very same bytes goes.
   */
  function removeSame(made: string, version: number): void {
    const size = statSync(made).size;
    const alike = find().filter((other) => other.whole && other.path !== made && other.version === version && statSync(other.path).size === size);
    if (alike.length === 0) return;
    const bytes = readFileSync(made);
    remove(alike.filter((other) => readFileSync(other.path).equals(bytes)).map((other) => other.path), 'An older copy of the same backup');
  }

  return {
    make({ from, to }) {
      let made: string;
      try {
        made = copy(from);
      } catch (error) {
        const size = Math.ceil(statSync(file).size / 1_000_000);
        throw new Error(
          `The database ${file} is at schema version ${from} and this version of Atlas needs version ${to}. ` +
            `A backup is made beside it before it is changed, and that failed: ${messageOf(error)}.\n` +
            `Nothing was changed, and Atlas does not run on this database until the backup can be made. ` +
            `Make sure that ${folder} can be written to and has room for another copy (about ${size} MB), then start again.`,
          { cause: error },
        );
      }
      try {
        removeSame(made, from);
      } catch {
        // Only tidying up. The backup is there.
      }
      tell(`The database goes from schema version ${from} to ${to}. A backup from before that is in ${made}`);
      return made;
    },

    rotate(made) {
      try {
        const others = find().filter((backup) => backup.whole && backup.path !== made);
        remove(others.slice(KEPT_BACKUPS - 1).map((backup) => backup.path), 'An old backup');
      } catch (error) {
        tell(`The old backups in ${folder} could not be looked through: ${messageOf(error)}`);
      }
    },

    removeOutdated(db) {
      let backups: Found[];
      try {
        backups = find();
      } catch (error) {
        tell(`The backups in ${folder} could not be looked through: ${messageOf(error)}`);
        return false;
      }
      if (backups.length === 0) return true;
      const erasures = erasingOperations(db);
      if (erasures.length === 0) return true;
      const outdated = backups.filter((backup) => !holdsAll(backup.path, erasures));
      return remove(outdated.map((backup) => backup.path), 'A backup that still holds text that was scrubbed or emptied from the trash');
    },
  };
}

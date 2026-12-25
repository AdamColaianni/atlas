/**
 * Setting up and migrating a database handle, whatever SQLite engine opened
 * it. Nothing here names Node: the one function that opens a file with
 * `node:sqlite` is `openDatabase` in `db.ts`.
 */
import { setFallbackTimeZone } from './clock.js';
import { getRow, insertRow, isDeviceCopy, mutate, retryOwedPurge, selectRow, type AtlasDb } from './events.js';
import { migrations, type Migration } from './schema.js';
import { forgetStatements } from './statements.js';

/** The fixed id of the Do next list, the same on every device. */
export const DO_NEXT_LIST_ID = '0000000000000000000000D0NX';

export interface SetUpOptions {
  /** Injected clock for the seed rows, for deterministic tests. */
  readonly now?: Date;
  /** Override the migration list. Tests of the runner use this. */
  readonly migrations?: readonly Migration[];
  /**
   * The IANA zone that decides "today" while the `timezone` setting is
   * unset. Defaults to the machine's zone. The server passes `ATLAS_TIMEZONE`
   * here; tests pass a fixed zone so the machine's never leaks in.
   */
  readonly timeZone?: string;
  /**
   * How hard a commit is pushed to disk while the journal is a write-ahead
   * log. `normal` (the default) syncs the log at checkpoints only: the
   * database cannot be corrupted, but a power loss can take back the last
   * commits. `full` syncs the log at every commit, so a change that was
   * answered is on disk. A device's copy asks for `full`: what it holds and
   * has not yet sent exists nowhere else. Without a write-ahead log SQLite's
   * own default (full) stays, whatever this says.
   */
  readonly synchronous?: 'normal' | 'full';
  /** Called before the migrations of a database that holds something, as `migrate` says. If it throws, nothing is migrated. */
  readonly beforeMigrating?: (upgrade: Upgrade) => void;
}

/** Options for `openDatabase` (in `db.ts`): those for setting up a handle opened elsewhere, and backups. */
export interface OpenOptions extends Omit<SetUpOptions, 'beforeMigrating'> {
  /**
   * Turns on the backup made beside the file before it is migrated
   * (`backups.ts`). The server turns it on. The apps leave it out: the
   * server has what it confirmed to them, and a migration that fails leaves
   * their copy, with the changes not sent yet, as it was.
   */
  readonly backups?: {
    /** Given one line for a backup made, and one for a backup that should be gone and could not be removed. */
    readonly tell: (line: string) => void;
  };
}

export function currentSchemaVersion(db: AtlasDb): number {
  const row = selectRow(db, 'PRAGMA user_version');
  return Number(row?.['user_version'] ?? 0);
}

/** An upgrade that is about to run: the version the database is at, and the one it goes to. */
export interface Upgrade {
  readonly from: number;
  readonly to: number;
}

/**
 * Applies every migration newer than the database's version, all of them in
 * one transaction: a database is at the version it had or at the newest, and
 * a failure at any step leaves it as it was. Returns the versions it applied.
 *
 * `before` is called when there is something to migrate and the database is
 * not a new, empty one. The write lock is held by then and nothing has been
 * written, so another connection reads exactly the state the migrations
 * start from, and no other process can change it in between. If `before`
 * throws, nothing is migrated.
 */
export function migrate(
  db: AtlasDb,
  list: readonly Migration[] = migrations,
  before?: (upgrade: Upgrade) => void,
): number[] {
  const ordered = [...list].sort((a, b) => a.version - b.version);
  const latest = ordered[ordered.length - 1]?.version ?? 0;
  /** The migrations still to run. Throws on a database newer than this code. */
  const pending = (): readonly Migration[] => {
    const current = currentSchemaVersion(db);
    if (current > latest) {
      throw new Error(`Database is at schema version ${current}, newer than this code (${latest}).`);
    }
    return ordered.filter((migration) => migration.version > current);
  };
  const planned = pending();
  if (planned.length === 0) return [];
  // Migrations that rebuild tables follow SQLite's own procedure: foreign keys
  // off and the legacy rename behaviour on for the rebuild, then a full foreign
  // key check before the commit. Foreign keys can only be turned off outside a
  // transaction, so they are off for the whole upgrade when any step rebuilds,
  // and every step is then checked.
  const rebuilds = planned.some((migration) => migration.rebuildsTables === true);
  const foreignKeysWereOn = Number(selectRow(db, 'PRAGMA foreign_keys')?.['foreign_keys'] ?? 0) === 1;
  const applied: number[] = [];
  if (rebuilds) db.exec('PRAGMA foreign_keys = OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    // Asked again under the lock: another process may have migrated the file meanwhile.
    const steps = pending();
    if (steps.length > 0 && before !== undefined) {
      const from = currentSchemaVersion(db);
      const holdsSomething = from > 0 || db.prepare('SELECT 1 AS found FROM sqlite_master LIMIT 1').get() !== undefined;
      if (holdsSomething) before({ from, to: latest });
    }
    for (const migration of steps) {
      try {
        if (migration.rebuildsTables === true) db.exec('PRAGMA legacy_alter_table = ON');
        db.exec(migration.sql);
        if (migration.rebuildsTables === true) db.exec('PRAGMA legacy_alter_table = OFF');
        if (rebuilds) {
          const broken = db.prepare('PRAGMA foreign_key_check').all();
          if (broken.length > 0) throw new Error(`Foreign key check failed: ${JSON.stringify(broken.slice(0, 5))}`);
        }
        db.exec(`PRAGMA user_version = ${Math.trunc(migration.version)}`);
      } catch (error) {
        throw new Error(`Migration ${migration.version} (${migration.name}) failed.`, { cause: error });
      }
      applied.push(migration.version);
    }
    db.exec('COMMIT');
  } catch (error) {
    // Some failures (a full disk) make SQLite roll back by itself.
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    if (rebuilds) {
      db.exec('PRAGMA legacy_alter_table = OFF');
      if (foreignKeysWereOn) db.exec('PRAGMA foreign_keys = ON');
    }
    // A migration can rebuild a table that a kept statement was compiled against.
    forgetStatements(db);
  }
  return applied;
}

function seed(db: AtlasDb, now: Date | undefined): void {
  if (getRow(db, 'lists', { id: DO_NEXT_LIST_ID })) return;
  mutate(db, now ? { actor: 'system', now } : { actor: 'system' }, 'seed', (tx) => {
    insertRow(tx, 'lists', { id: DO_NEXT_LIST_ID, title: 'Do next', kind: 'system' });
  });
}

/**
 * Makes a handle that is already open ready for core, whatever SQLite engine
 * opened it: foreign keys on, a busy timeout, WAL where the engine has it,
 * the fallback time zone, migrations, and the Do next seed. Returns the same
 * handle. On an engine without WAL (SQLite compiled to WebAssembly, keeping
 * its file in a webview's storage), asking for it leaves the journal as it
 * was, and that is fine: nothing in core needs WAL.
 */
export function setUpDatabase(db: AtlasDb, options: SetUpOptions = {}): AtlasDb {
  // Statements kept from an earlier life of this handle belong to a database that was closed.
  forgetStatements(db);
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  // Deleted and overwritten content is zeroed in the file, not left in free
  // space, so scrubbed text and an emptied trash leave no trace there. The
  // setting belongs to the connection, so it is set on every open. An engine
  // built without it ignores the pragma.
  db.exec('PRAGMA secure_delete = ON');
  const journal = db.prepare('PRAGMA journal_mode = WAL').get()?.['journal_mode'];
  // NORMAL is safe with WAL and much faster. In a rollback journal it is not, so the default stays there.
  if (journal === 'wal') db.exec(options.synchronous === 'full' ? 'PRAGMA synchronous = FULL' : 'PRAGMA synchronous = NORMAL');
  if (options.timeZone !== undefined) setFallbackTimeZone(db, options.timeZone);
  migrate(db, options.migrations ?? migrations, options.beforeMigrating);
  if (!options.migrations) {
    // A device's copy uses the server's default zone, which it was told when
    // it synced, over its own machine's, so the same instant is the same day
    // on every copy ("Today" on every copy, docs/sync-design.md).
    const serverZone = selectRow(db, `SELECT value FROM sync_state WHERE key = 'server_time_zone'`)?.['value'];
    if (typeof serverZone === 'string') setFallbackTimeZone(db, serverZone);
    // A device's copy has the list from the server; seeding it there would
    // be a plain operation on a copy, which `mutate` refuses.
    if (!isDeviceCopy(db)) seed(db, options.now);
    // A purge of the write-ahead log that another connection blocked last time.
    retryOwedPurge(db);
  }
  return db;
}

/** Closes a handle and forgets the statements core kept for it. */
export function closeDatabase(db: AtlasDb): void {
  forgetStatements(db);
  db.close();
}

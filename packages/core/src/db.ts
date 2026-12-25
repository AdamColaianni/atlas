import { DatabaseSync } from 'node:sqlite';
import { backupsBeside } from './backups.js';
import { closeDatabase, currentSchemaVersion, setUpDatabase, type OpenOptions } from './database.js';
import { alsoPurge, purgeFreedText } from './events.js';
import type { AtlasDb } from './sqlite.js';

/**
 * The one module in core that names `node:sqlite`. Everything else about a
 * database handle is in `database.ts`, which runs on any engine, and is
 * exported again here so existing imports keep working.
 */
export * from './database.js';

/**
 * Opens the database file at `path` (or `:memory:`) with `node:sqlite`,
 * creating it if needed, and sets it up (`setUpDatabase`).
 *
 * With `backups`, a file that is about to be migrated is copied first
 * (`backups.ts`): no copy, no migration, and the call throws. From then on,
 * whatever removes text from the event log for good on this handle also
 * removes the copies that still hold that text.
 */
export function openDatabase(path: string, options: OpenOptions = {}): AtlasDb {
  const { backups: wanted, ...setUp } = options;
  const backups =
    wanted === undefined || path === ':memory:'
      ? null
      : backupsBeside(path, wanted.tell, (file) => new DatabaseSync(file, { readOnly: true }));
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  /** The backup made at this open, and the version it holds. */
  const made: { backup: string | null; version: number } = { backup: null, version: 0 };
  try {
    if (backups === null) {
      setUpDatabase(db, setUp);
      return db;
    }
    setUpDatabase(db, {
      ...setUp,
      beforeMigrating: (upgrade) => {
        made.backup = backups.make(upgrade);
        made.version = upgrade.from;
      },
    });
    if (made.backup !== null) backups.rotate(made.backup);
    alsoPurge(db, () => backups.removeOutdated(db));
    // Asked at every open too, for an erasure whose process ended before it got to the backups. If one of them
    // cannot be removed, the purge notes that it is owed, and later changes try again.
    if (!backups.removeOutdated(db)) purgeFreedText(db);
    return db;
  } catch (error) {
    if (backups === null || made.backup === null) {
      closeDatabase(db);
      throw error;
    }
    const unchanged = isAt(db, made.version);
    closeDatabase(db);
    // The upgrade is over, though it failed, so the older backups can be counted again.
    backups.rotate(made.backup);
    const reasons = error instanceof Error ? [error.message, ...(error.cause instanceof Error ? [error.cause.message] : [])] : [String(error)];
    throw new Error(
      `The database ${path} could not be made ready for this version of Atlas. ${reasons.join(' ')}\n` +
        (unchanged
          ? `The upgrade was taken back whole: the database is as it was, and the version of Atlas that ran before can go on with it. `
          : `The upgrade itself is done, so an older version of Atlas can no longer open the database. `) +
        `A backup made just before the upgrade is in ${made.backup}`,
      { cause: error },
    );
  }
}

function isAt(db: AtlasDb, version: number): boolean {
  try {
    return currentSchemaVersion(db) === version;
  } catch {
    return false;
  }
}

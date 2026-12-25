/**
 * The local copy's place on disk, and opening it so that one process at a
 * time holds it.
 *
 * - The copy is `atlas.db` in `$XDG_DATA_HOME/atlas/` (`~/.local/share/atlas/`
 *   when the variable is unset or not an absolute path, as the XDG rule says).
 * - The directory is made, and kept, readable by its owner only (0700), and
 *   the file the same (0600). SQLite gives its write-ahead files the mode of
 *   the database file.
 * - The lock comes first, before the copy is opened or migrated: `atlas.lock`
 *   beside it, an empty SQLite file on which this process holds an exclusive
 *   transaction for as long as it has the copy. It is a lock of the kernel's:
 *   it goes when the process ends, however it ends, so there is never a stale
 *   one to clean up, and a second starter is refused at once, whatever the
 *   first is doing.
 * - The copy's own connection is put in exclusive locking mode as well, so
 *   nothing that does not know the lock file (the `sqlite3` command line, say)
 *   can read or write the copy while it is held.
 * - Every commit is synced to disk (`synchronous: 'full'`): a change the
 *   page was told is made survives a power loss. What the copy holds and has
 *   not yet sent exists nowhere else.
 */
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { closeDatabase, getDeviceId, openDatabase, prepareDeviceCopy, ulid, type AtlasDb } from '@atlas/core';
import { randomBytes } from 'node:crypto';

export const COPY_FILE = 'atlas.db';

/** Another process holds the copy. */
export class CopyInUseError extends Error {
  readonly code = 'copy_in_use';
  constructor() {
    super('Atlas is already running with this data. Close the other one first.');
    this.name = 'CopyInUseError';
  }
}

/** `$XDG_DATA_HOME/atlas`, or `~/.local/share/atlas`. */
export function dataDirectory(env: NodeJS.ProcessEnv): string {
  const given = env['XDG_DATA_HOME'];
  // The XDG rule: a path that is not absolute is ignored.
  const base = given !== undefined && isAbsolute(given) ? given : join(env['HOME'] !== undefined && isAbsolute(env['HOME']) ? env['HOME'] : homedir(), '.local', 'share');
  return join(base, 'atlas');
}

/** SQLite's "the file is locked by someone else", whichever of its two forms. */
function locked(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  // SQLITE_BUSY and SQLITE_LOCKED, with or without an extended code in the high bits.
  return typeof code === 'number' && ((code & 0xff) === 5 || (code & 0xff) === 6);
}

export const LOCK_FILE = 'atlas.lock';

/**
 * Takes the lock on the copy in `directory`, without waiting, or throws
 * `CopyInUseError`. Returns what gives it back.
 */
function takeLock(directory: string): () => void {
  const file = join(directory, LOCK_FILE);
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  const lock = new DatabaseSync(file, { timeout: 0 });
  try {
    // Never committed: the transaction is the lock.
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (locked(error)) throw new CopyInUseError();
    throw error;
  }
  return () => {
    try {
      lock.exec('ROLLBACK');
    } finally {
      lock.close();
    }
  };
}

/** A well-formed device token for a copy that has not been given a server yet. Never stored, never sent. */
function offlineToken(): string {
  return `atlas_${ulid()}_${randomBytes(18).toString('base64url')}`;
}

export interface OpenedCopy {
  readonly db: AtlasDb;
  readonly file: string;
  /** True when this call made the copy: it was empty and has just been prepared. */
  readonly fresh: boolean;
  /** Closes the database and gives the lock back. */
  close(): void;
}

/**
 * Opens the copy in `directory`, making the directory and the file when
 * they are missing, and holds it until `close()`. Throws `CopyInUseError`
 * when another process has it; the copy is then not touched at all.
 */
export function openCopy(directory: string): OpenedCopy {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const release = takeLock(directory);
  let db: AtlasDb | undefined;
  try {
    const file = join(directory, COPY_FILE);
    // Made here, not by SQLite, so it is never there with a wider mode, whatever the umask.
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
    db = openDatabase(file, { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, synchronous: 'full' });
    const opened = db;
    opened.exec('PRAGMA locking_mode = EXCLUSIVE');
    // The file's own lock is taken by the first write after the mode is set; this one writes nothing.
    opened.exec('BEGIN IMMEDIATE');
    opened.exec('COMMIT');
    const fresh = getDeviceId(opened) === null;
    // Until a real token is set (`pairDeviceCopy`), the copy has an identity no server knows.
    if (fresh) prepareDeviceCopy(opened, offlineToken(), { kind: 'desktop' });
    let closed = false;
    return {
      db: opened,
      file,
      fresh,
      close: () => {
        if (closed) return;
        closed = true;
        try {
          closeDatabase(opened);
        } finally {
          release();
        }
      },
    };
  } catch (error) {
    try {
      if (db !== undefined) closeDatabase(db);
    } finally {
      release();
    }
    // Something that does not know the lock file has the copy itself.
    if (locked(error) || locked((error as { cause?: unknown } | null)?.cause)) throw new CopyInUseError();
    throw error;
  }
}

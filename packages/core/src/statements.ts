import type { AtlasDb, AtlasStatement } from './sqlite.js';

/**
 * Prepared statements, kept per database handle and keyed by their SQL text.
 * Core runs the same few hundred statements over and over, and compiling one
 * costs more than running it: preparing on every call made writes several
 * times slower. Statements whose text is built at run time (a list of
 * placeholders, a table name) are kept by that text like any other.
 *
 * The cache is bounded, dropping the statement used longest ago, and lives in
 * a WeakMap, so a handle that is no longer referenced takes its statements
 * with it.
 */

const LIMIT = 256;
const caches = new WeakMap<AtlasDb, Map<string, AtlasStatement>>();

/** The statement for `sql` on `db`, compiled once and reused after that. */
export function statement(db: AtlasDb, sql: string): AtlasStatement {
  if (db.isOpen === false) {
    // A closed handle keeps nothing; preparing on it throws as it always did.
    forgetStatements(db);
    return db.prepare(sql);
  }
  let cache = caches.get(db);
  if (cache === undefined) {
    cache = new Map();
    caches.set(db, cache);
  }
  const cached = cache.get(sql);
  if (cached !== undefined) {
    // Move it to the end: the map is kept in least recently used order.
    cache.delete(sql);
    cache.set(sql, cached);
    return cached;
  }
  const prepared = db.prepare(sql);
  cache.set(sql, prepared);
  if (cache.size > LIMIT) {
    const oldest = cache.entries().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest[0]);
      release(oldest[1]);
    }
  }
  return prepared;
}

/**
 * Drops, and finalizes where the engine can, every statement kept for
 * `db`. Called after migrations, which can change the tables a statement
 * was compiled against, when a handle is set up, and when it is closed.
 */
export function forgetStatements(db: AtlasDb): void {
  const cache = caches.get(db);
  caches.delete(db);
  for (const kept of cache?.values() ?? []) release(kept);
}

/**
 * Frees a statement the cache drops, on an engine that frees statements
 * explicitly. A statement on a handle that is already closed may have been
 * freed with it, and freeing it again can fail; nothing is lost then.
 */
function release(kept: AtlasStatement): void {
  try {
    kept.finalize?.();
  } catch {
    // Already freed with its database.
  }
}

/** How many statements are kept for `db`. For tests. */
export function cachedStatementCount(db: AtlasDb): number {
  return caches.get(db)?.size ?? 0;
}

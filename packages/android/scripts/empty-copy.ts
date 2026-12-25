/**
 * Makes `build/worker/empty-copy.bin`: a database with core's schema and
 * nothing in it, by running core's own migrations. A first start copies it
 * into place instead of running them (`worker/copy.ts`). Run by `build:page`,
 * once `packages/core` is built; `worker/empty-copy.test.ts` holds it to a
 * copy that was migrated.
 */
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { migrate, type AtlasDb } from '@atlas/core/browser';

export function makeEmptyCopy(file: string): void {
  rmSync(file, { force: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  migrate(db as AtlasDb);
  db.exec('VACUUM');
  db.close();
}

if (import.meta.main) makeEmptyCopy(fileURLToPath(new URL('../build/worker/empty-copy.bin', import.meta.url)));

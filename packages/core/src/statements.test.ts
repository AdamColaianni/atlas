import { DatabaseSync } from 'node:sqlite';
import { describe, expect, test } from 'vitest';
import { closeDatabase, migrate, setUpDatabase } from './db.js';
import { getRow, selectRow, selectRows, type AtlasDb, type AtlasStatement } from './events.js';
import { FIXTURE_NOW, FIXTURE_TIME_ZONE, buildFixture, createTestDatabase } from './fixtures.js';
import { migrations } from './schema.js';
import { cachedStatementCount } from './statements.js';
import { createItem, renameNode } from './tree.js';

/**
 * A `node:sqlite` handle that counts how often core compiles a statement,
 * and whose statements, like a WebAssembly engine's, are freed by `finalize`.
 */
class CountingDb implements AtlasDb {
  prepared = 0;
  /** The SQL of every statement finalized, in order. */
  readonly finalized: string[] = [];
  readonly #inner = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });

  exec(sql: string): void {
    this.#inner.exec(sql);
  }

  prepare(sql: string): AtlasStatement {
    this.prepared += 1;
    return Object.assign(this.#inner.prepare(sql), { finalize: () => void this.finalized.push(sql) });
  }

  get isTransaction(): boolean {
    return this.#inner.isTransaction;
  }

  get isOpen(): boolean {
    return this.#inner.isOpen;
  }

  close(): void {
    this.#inner.close();
  }
}

describe('prepared statements are kept per handle', () => {
  test('an operation run again compiles nothing new', () => {
    const db = new CountingDb();
    setUpDatabase(db, { now: FIXTURE_NOW, timeZone: FIXTURE_TIME_ZONE });
    const f = buildFixture(db);
    createItem(db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Check the oar balance' });
    const before = db.prepared;
    createItem(db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'Dry out the bilge' });
    renameNode(db, f.ctx, { nodeId: f.items.plumber, title: 'Plumber visit' });
    renameNode(db, f.ctx, { nodeId: f.items.watering, title: 'Watering day' });
    const afterFirstRename = db.prepared;
    renameNode(db, f.ctx, { nodeId: f.items.watering, title: 'Watering, Sunday' });
    expect(db.prepared).toBe(afterFirstRename);
    expect(afterFirstRename - before).toBeLessThan(10);
  });

  test('the cache is bounded, dropping and finalizing the statement used longest ago', () => {
    const db = new CountingDb();
    setUpDatabase(db, { now: FIXTURE_NOW, timeZone: FIXTURE_TIME_ZONE });
    for (let i = 0; i < 400; i++) selectRow(db, `SELECT ${i} AS n`);
    expect(cachedStatementCount(db)).toBe(256);
    expect(db.finalized).toContain('SELECT 0 AS n');
    expect(db.finalized).not.toContain('SELECT 399 AS n');
    expect(selectRow(db, `SELECT 7 AS n`)).toEqual({ n: 7 });
    // Closing finalizes everything still kept, before the handle closes.
    const before = db.finalized.length;
    closeDatabase(db);
    expect(db.finalized.length - before).toBe(256);
    expect(cachedStatementCount(db)).toBe(0);
  });

  test('a migration clears the cache, and later reads see the new shape of the table', () => {
    const db = createTestDatabase();
    const f = buildFixture(db);
    expect(Object.keys(getRow(db, 'periods', { id: f.periods.autumn }) ?? {})).not.toContain('colour');
    expect(cachedStatementCount(db)).toBeGreaterThan(0);
    const latest = migrations.at(-1)?.version ?? 0;
    migrate(db, [...migrations, { version: latest + 1, name: 'a colour', sql: `ALTER TABLE periods ADD COLUMN colour TEXT;` }]);
    expect(cachedStatementCount(db)).toBe(0);
    expect(getRow(db, 'periods', { id: f.periods.autumn })).toMatchObject({ colour: null });
  });

  test('a closed handle keeps no statements, and core calls on it fail as they always did', () => {
    const db = createTestDatabase();
    selectRows(db, `SELECT id FROM lists`);
    expect(cachedStatementCount(db)).toBeGreaterThan(0);
    db.close();
    expect(() => selectRows(db, `SELECT id FROM lists`)).toThrow(/not open/);
    expect(cachedStatementCount(db)).toBe(0);

    const other = createTestDatabase();
    selectRows(other, `SELECT id FROM lists`);
    closeDatabase(other);
    expect(cachedStatementCount(other)).toBe(0);
  });

  test('setting a handle up again forgets what it kept before', () => {
    const db = new DatabaseSync(':memory:', { open: false });
    db.open();
    setUpDatabase(db, { now: FIXTURE_NOW, timeZone: FIXTURE_TIME_ZONE });
    expect(cachedStatementCount(db)).toBeGreaterThan(0);
    db.close();
    db.open();
    setUpDatabase(db, { now: FIXTURE_NOW, timeZone: FIXTURE_TIME_ZONE });
    // A fresh in-memory database: the seed ran again on it, through new statements.
    expect(selectRow(db, `SELECT count(*) AS n FROM events`)).toEqual({ n: 1 });
    closeDatabase(db);
  });
});

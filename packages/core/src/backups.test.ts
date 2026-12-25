import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { KEPT_BACKUPS } from './backups.js';
import { captureThought } from './capture.js';
import { currentSchemaVersion, openDatabase, type OpenOptions } from './db.js';
import { isPurgeOwed, selectRow, selectRows, type AtlasDb } from './events.js';
import { FIXTURE_NOW } from './fixtures.js';
import { migrations, type Migration } from './schema.js';
import { scrubThought } from './scrub.js';
import { createArea, emptyTrash, trashNode } from './tree.js';

/** The backup the server has made before its database is migrated. */

const latest = migrations.at(-1)?.version ?? 0;
const later = (by: number, sql = `CREATE TABLE extra_${by} (id TEXT PRIMARY KEY) STRICT;`): Migration => ({ version: latest + by, name: `extra ${by}`, sql });
const BACKUP = new RegExp(String.raw`^atlas\.db\.before-v(\d+)-\d{8}T\d{9}Z\.bak$`);
const USER = { actor: 'user', now: FIXTURE_NOW } as const;

let dir: string;
let file: string;
let told: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'atlas-backups-'));
  file = join(dir, 'atlas.db');
  told = [];
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

const open = (options: OpenOptions = {}): AtlasDb =>
  openDatabase(file, { now: FIXTURE_NOW, timeZone: 'UTC', backups: { tell: (line) => void told.push(line) }, ...options });
/** Opens with migrations 1 to `latest + by`. */
const upgrade = (by: number): AtlasDb => open({ migrations: [...migrations, ...Array.from({ length: by }, (_, at) => later(at + 1))] });
const backups = (): string[] => readdirSync(dir).filter((name) => BACKUP.test(name)).sort();

/** A database at this code's version with one thought, closed. */
function makeDatabase(text = 'water the ferns'): string {
  const db = open();
  const { id } = captureThought(db, USER, { text }).thought;
  db.close();
  return id;
}

function failure(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('It was expected to fail.');
}

describe('before a migration', () => {
  test('the database is copied, whole and private, at its old version', () => {
    makeDatabase();
    const db = upgrade(2);
    expect(currentSchemaVersion(db)).toBe(latest + 2);
    const [name, ...more] = backups();
    expect(more).toEqual([]);
    expect(name).toMatch(new RegExp(`before-v${latest}-`));
    expect(statSync(join(dir, name ?? '')).mode & 0o777).toBe(0o600);
    expect(told.join('\n')).toContain(name);
    db.close();
    // Nothing else is left beside the database.
    expect(readdirSync(dir).sort()).toEqual(['atlas.db', name]);

    const old = new DatabaseSync(join(dir, name ?? ''), { readOnly: true });
    expect(old.prepare('PRAGMA user_version').get()?.['user_version']).toBe(latest);
    expect(old.prepare('PRAGMA integrity_check').get()?.['integrity_check']).toBe('ok');
    expect(old.prepare('SELECT text FROM thoughts').all().map((row) => row['text'])).toEqual(['water the ferns']);
    expect(old.prepare(`SELECT 1 AS found FROM sqlite_master WHERE name = 'extra_1'`).get()).toBeUndefined();
    old.close();
  });

  test('the copy holds what is only in the write-ahead log, and search works in a backup put in place', () => {
    makeDatabase();
    // Another connection stays open, so its commit is not moved into the file.
    const other = openDatabase(file, { timeZone: 'UTC' });
    captureThought(other, USER, { text: 'order the zinnias' });
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);
    upgrade(1).close();
    other.close();

    const [name] = backups();
    file = join(dir, name ?? '');
    const restored = openDatabase(file, { timeZone: 'UTC' });
    expect(selectRows(restored, 'SELECT text FROM thoughts ORDER BY text').map((row) => row['text'])).toEqual(['order the zinnias', 'water the ferns']);
    expect(selectRow(restored, `SELECT count(*) AS n FROM search WHERE search MATCH 'zinnias'`)?.['n']).toBe(1);
    restored.close();
  });

  test('a new database, one that is up to date, and one opened without the option get no backup', () => {
    makeDatabase();
    open().close();
    expect(backups()).toEqual([]);
    openDatabase(file, { timeZone: 'UTC', migrations: [...migrations, later(1)] }).close();
    expect(readdirSync(dir)).toEqual(['atlas.db']);
    expect(told).toEqual([]);
    openDatabase(':memory:', { backups: { tell: (line) => void told.push(line) } }).close();
    expect(told).toEqual([]);
  });

  // Root writes where nobody may.
  test.skipIf(process.getuid?.() === 0)('no backup, no migration: the file stays as it was, byte for byte', () => {
    makeDatabase();
    const before = readFileSync(file);
    // With the log's files there, a read-only folder does not keep the database from being opened.
    const other = new DatabaseSync(file);
    other.prepare('SELECT count(*) FROM thoughts').get();
    chmodSync(dir, 0o500);
    const message = failure(() => upgrade(1));
    expect(message).toContain(`is at schema version ${latest} and this version of Atlas needs version ${latest + 1}`);
    expect(message).toMatch(/A backup is made beside it before it is changed, and that failed: .*EACCES[\s\S]*Nothing was changed[\s\S]*has room/);
    expect(other.prepare('PRAGMA user_version').get()?.['user_version']).toBe(latest);
    chmodSync(dir, 0o700);
    other.close();
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(readdirSync(dir)).toEqual(['atlas.db']);
    // Once it can be made, the upgrade goes ahead.
    upgrade(1).close();
    expect(backups()).toHaveLength(1);
  });

  test('a migration that fails takes back the ones before it too, and names the backup', () => {
    makeDatabase();
    const before = readFileSync(file);
    const broken = [...migrations, later(1), later(2, `DELETE FROM thoughts; CREATE TABLE nodes (id TEXT);`)];
    const message = failure(() => open({ migrations: broken }));
    const [name] = backups();
    expect(message).toContain(`Migration ${latest + 2} (extra 2) failed. table nodes already exists`);
    expect(message).toContain('the database is as it was');
    expect(message).toContain(join(dir, name ?? '-'));
    expect(readFileSync(file).equals(before)).toBe(true);
    // The same when a step rebuilds tables, with foreign keys off for the upgrade.
    const rebuild = [...migrations, later(1), { ...later(2, `INSERT INTO links (id, from_node, to_kind, to_ref) VALUES ('L', 'nobody', 'url', 'https://example.test');`), rebuildsTables: true }];
    expect(failure(() => open({ migrations: rebuild }))).toContain(`Migration ${latest + 2} (extra 2) failed. Foreign key check failed`);
    expect(readFileSync(file).equals(before)).toBe(true);

    // A server started again and again on it does not fill the disk: the same copy is kept once.
    for (let start = 0; start < 5; start++) failure(() => open({ migrations: broken }));
    expect(backups()).toHaveLength(1);
    const db = open();
    expect(selectRows(db, 'SELECT text FROM thoughts')).toEqual([{ text: 'water the ferns' }]);
    db.close();
  });
});

describe('which backups stay', () => {
  test('the newest few, after the upgrade; no other file is touched', () => {
    makeDatabase();
    const others = ['atlas.db.bak', 'atlas.db.before-v3.bak', 'other.db.before-v1-20200101T000000000Z.bak', 'atlas.db.before-v1-20200101T000000000Z.bak.txt', 'notes.txt'];
    for (const name of others) writeFileSync(join(dir, name), 'mine');
    const old = ['atlas.db.before-v1-20200101T000000000Z.bak', 'atlas.db.before-v2-20210101T000000000Z.bak'];
    for (const name of old) writeFileSync(join(dir, name), 'an old backup');
    const cutShort = 'atlas.db.before-v2-20210101T000000000Z.bak.part';
    writeFileSync(join(dir, cutShort), 'half');

    upgrade(1).close();
    expect(backups()).toHaveLength(3);
    expect(readdirSync(dir)).not.toContain(cutShort);
    upgrade(2).close();
    expect(backups()).toHaveLength(KEPT_BACKUPS);
    expect(backups()).not.toContain(old[0]);
    expect(backups()).toContain(old[1]);
    for (let by = 3; by <= 5; by++) upgrade(by).close();
    expect(backups().map((name) => Number(BACKUP.exec(name)?.[1]))).toEqual([latest + 2, latest + 3, latest + 4]);
    for (const name of others) expect(readFileSync(join(dir, name), 'utf8')).toBe('mine');
  });

  test('a scrub removes the backups that hold the text, and a later backup stays', () => {
    const id = makeDatabase('the zanzibar password');
    const db = upgrade(1);
    expect(readFileSync(join(dir, backups()[0] ?? '')).includes('zanzibar')).toBe(true);
    captureThought(db, USER, { text: 'an ordinary change' });
    expect(backups()).toHaveLength(1);
    scrubThought(db, USER, { thoughtId: id });
    expect(backups()).toEqual([]);
    db.close();
    for (const name of readdirSync(dir)) expect(readFileSync(join(dir, name)).includes('zanzibar')).toBe(false);

    upgrade(2).close();
    upgrade(2).close();
    expect(backups()).toHaveLength(1);
  });

  test('so does emptying the trash', () => {
    const db = open();
    const { id } = createArea(db, USER, { title: 'Zanzibar', areaKind: 'area' });
    trashNode(db, USER, { nodeId: id });
    db.close();
    const upgraded = upgrade(1);
    expect(backups()).toHaveLength(1);
    emptyTrash(upgraded, USER);
    expect(backups()).toEqual([]);
    upgraded.close();
  });

  test('an erasure whose process ended before the backups went is finished at the next open', () => {
    const id = makeDatabase();
    upgrade(1).close();
    // A handle without the option stands for the process that stopped.
    const db = openDatabase(file, { timeZone: 'UTC', migrations: [...migrations, later(1)] });
    scrubThought(db, USER, { thoughtId: id });
    db.close();
    expect(backups()).toHaveLength(1);
    upgrade(1).close();
    expect(backups()).toEqual([]);
  });

  test.skipIf(process.getuid?.() === 0)('a backup that cannot be removed is said, and tried again after the next change', () => {
    const id = makeDatabase();
    const db = upgrade(1);
    const [name] = backups();
    told = [];
    chmodSync(dir, 0o500);
    expect(scrubThought(db, USER, { thoughtId: id }).thoughtId).toBe(id);
    captureThought(db, USER, { text: 'one more' });
    expect(isPurgeOwed(db)).toBe(true);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain(name);
    chmodSync(dir, 0o700);
    captureThought(db, USER, { text: 'and another' });
    expect(isPurgeOwed(db)).toBe(false);
    expect(backups()).toEqual([]);
    db.close();
    expect(readdirSync(dir)).toEqual([basename(file)]);
  });
});

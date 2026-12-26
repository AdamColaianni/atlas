import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, test } from 'vitest';
import { captureThought, returnThoughtToInbox } from './capture.js';
import { DO_NEXT_LIST_ID, closeDatabase, currentSchemaVersion, migrate, openDatabase, setUpDatabase } from './db.js';
import { listEvents, mutate, selectRow, selectRows, updateRow, type AtlasDb, type AtlasStatement } from './events.js';
import { FIXTURE_NOW, buildFixture, createTestDatabase } from './fixtures.js';
import { getAreaTree, getThought, listInbox, listTrashedThoughts } from './queries.js';
import { migrations } from './schema.js';
import { applyForSync } from './sync-policy.js';

const TABLES = [
  'nodes', 'steps', 'thoughts', 'periods', 'routine_log', 'lists', 'list_entries',
  'links', 'attachments', 'events', 'batches', 'aliases', 'settings', 'search', 'devices',
];

let dir: string | null = null;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

describe('openDatabase', () => {
  test('creates every documented table and the search index', () => {
    const db = createTestDatabase();
    const names = selectRows(db, `SELECT name FROM sqlite_master WHERE type = 'table'`).map((row) => row['name']);
    for (const table of TABLES) expect(names).toContain(table);
    expect(names).not.toContain('markers');
    expect(currentSchemaVersion(db)).toBe(migrations.at(-1)?.version);
  });

  test('turns on foreign keys, and WAL for a file database', () => {
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const db = openDatabase(join(dir, 'atlas.db'), { now: FIXTURE_NOW });
    expect(selectRow(db, 'PRAGMA foreign_keys')?.['foreign_keys']).toBe(1);
    expect(selectRow(db, 'PRAGMA journal_mode')?.['journal_mode']).toBe('wal');
    db.close();
  });

  test('syncs the write-ahead log at checkpoints by default, and at every commit when asked', () => {
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const usual = openDatabase(join(dir, 'usual.db'), { now: FIXTURE_NOW });
    expect(selectRow(usual, 'PRAGMA synchronous')?.['synchronous']).toBe(1);
    usual.close();
    const careful = openDatabase(join(dir, 'careful.db'), { now: FIXTURE_NOW, synchronous: 'full' });
    expect(selectRow(careful, 'PRAGMA journal_mode')?.['journal_mode']).toBe('wal');
    expect(selectRow(careful, 'PRAGMA synchronous')?.['synchronous']).toBe(2);
    careful.close();
  });

  test('seeds Do next once, with an event, and reopening changes nothing', () => {
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const path = join(dir, 'atlas.db');
    const first = openDatabase(path, { now: FIXTURE_NOW });
    expect(selectRow(first, `SELECT kind, title FROM lists WHERE id = :id`, { id: DO_NEXT_LIST_ID })).toEqual({
      kind: 'system',
      title: 'Do next',
    });
    const seeded = listEvents(first);
    expect(seeded).toHaveLength(1);
    expect(seeded[0]).toMatchObject({ actor: 'system', op: 'seed', entity: 'lists', before: null });
    first.close();

    const second = openDatabase(path);
    expect(listEvents(second)).toHaveLength(1);
    expect(selectRow(second, `SELECT count(*) AS n FROM lists`)?.['n']).toBe(1);
    second.close();
  });
});

describe('migration runner', () => {
  const latest = migrations.at(-1)?.version ?? 0;
  const extra = [
    ...migrations,
    { version: latest + 1, name: 'add a table', sql: `CREATE TABLE extra (id TEXT PRIMARY KEY) STRICT;` },
  ];

  test('applies only what is newer than the database', () => {
    const db = createTestDatabase();
    expect(migrate(db, extra)).toEqual([latest + 1]);
    expect(migrate(db, extra)).toEqual([]);
    expect(currentSchemaVersion(db)).toBe(latest + 1);
  });

  test('a failing migration leaves the version and the schema untouched', () => {
    const db = createTestDatabase();
    const broken = [
      ...migrations,
      { version: latest + 1, name: 'broken', sql: `CREATE TABLE half (id TEXT); CREATE TABLE nodes (id TEXT);` },
    ];
    expect(() => migrate(db, broken)).toThrow(new RegExp(`Migration ${latest + 1}`));
    expect(currentSchemaVersion(db)).toBe(latest);
    expect(selectRow(db, `SELECT name FROM sqlite_master WHERE name = 'half'`)).toBeUndefined();
  });

  test('refuses a database newer than the code', () => {
    const db = createTestDatabase();
    migrate(db, extra);
    expect(() => migrate(db, migrations)).toThrow(/newer than this code/);
  });
});

describe('migration 3: anchors, privacy, no markers', () => {
  test('rebuilds the tables, keeps rows, clears marker windows and links, and turns signal into import', () => {
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const path = join(dir, 'atlas.db');
    const old = openDatabase(path, { migrations: migrations.filter((m) => m.version <= 2) });
    expect(currentSchemaVersion(old)).toBe(2);
    const run = (sql: string): void => {
      old.exec(sql);
    };
    run(`INSERT INTO markers (id, external_id, source, title, start_at) VALUES ('M', 'e1', 'cal', 'Meet', '2025-09-20')`);
    run(`INSERT INTO nodes (id, kind, title, position, area_state, area_kind, created_at, updated_at, privacy)
         VALUES ('A', 'area', 'Area', 'a0', 'current', 'role', 'x', 'x', 'none')`);
    run(`INSERT INTO nodes (id, kind, parent_id, title, position, is_project, created_at, updated_at, privacy)
         VALUES ('T', 'topic', 'A', 'Topic', 'a0', 0, 'x', 'x', 'any')`);
    run(`INSERT INTO nodes (id, kind, parent_id, title, position, item_type, status, window_kind, relative_to, relative_days, created_at, updated_at)
         VALUES ('I', 'item', 'T', 'Prepare', 'a0', 'task', 'open', 'relative', 'M', 7, 'x', 'x')`);
    run(`INSERT INTO thoughts (id, text, captured_at, source, status) VALUES ('H', 'from the phone', 'x', 'signal', 'inbox')`);
    run(`INSERT INTO thoughts (id, text, captured_at, source, status, resolution, node_id) VALUES ('H2', 'filed', 'x', 'app', 'resolved', 'same', 'I')`);
    run(`INSERT INTO links (id, from_node, to_kind, to_ref) VALUES ('L1', 'I', 'marker', 'M'), ('L2', 'I', 'url', 'https://example.test')`);
    old.close();

    const db = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC', migrations: migrations.filter((m) => m.version <= 3) });
    expect(currentSchemaVersion(db)).toBe(3);
    expect(selectRow(db, `SELECT name FROM sqlite_master WHERE name = 'markers'`)).toBeUndefined();
    expect(selectRow(db, `SELECT window_kind, relative_to, relative_days FROM nodes WHERE id = 'I'`)).toEqual({
      window_kind: null,
      relative_to: null,
      relative_days: null,
    });
    // The parent's 'none' now wins over the topic's own 'any'.
    expect(selectRow(db, `SELECT effective_privacy FROM node_view WHERE id = 'I'`)?.['effective_privacy']).toBe('none');
    expect(selectRows(db, `SELECT id, source, privacy FROM thoughts ORDER BY id`)).toEqual([
      { id: 'H', source: 'import', privacy: null },
      { id: 'H2', source: 'app', privacy: null },
    ]);
    expect(selectRows(db, `SELECT id FROM links`)).toEqual([{ id: 'L2' }]);
    expect(selectRow(db, 'PRAGMA foreign_keys')?.['foreign_keys']).toBe(1);
    expect(selectRows(db, 'PRAGMA foreign_key_check')).toEqual([]);
    // Triggers came back: the tree rule and the search index both still work.
    expect(() => db.exec(`UPDATE nodes SET parent_id = 'A' WHERE id = 'I'`)).toThrow(/bad_parent/);
    db.exec(`UPDATE nodes SET title = 'Prepare the slides' WHERE id = 'I'`);
    expect(selectRow(db, `SELECT count(*) AS n FROM search WHERE search MATCH 'slides'`)?.['n']).toBe(1);
    expect(() => db.exec(`INSERT INTO thoughts (id, text, captured_at, source, status) VALUES ('X', 'x', 'x', 'signal', 'inbox')`)).toThrow();
    db.close();
  });
});

describe('migration 4: two privacy levels, no agent devices, no import source', () => {
  test('turns local into none, import into app, and removes agent devices', () => {
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const path = join(dir, 'atlas.db');
    const old = openDatabase(path, { migrations: migrations.filter((m) => m.version <= 3) });
    expect(currentSchemaVersion(old)).toBe(3);
    const run = (sql: string): void => {
      old.exec(sql);
    };
    run(`INSERT INTO nodes (id, kind, title, position, area_state, area_kind, created_at, updated_at, privacy)
         VALUES ('A', 'area', 'Area', 'a0', 'current', 'role', 'x', 'x', 'local')`);
    run(`INSERT INTO nodes (id, kind, parent_id, title, position, is_project, created_at, updated_at, privacy)
         VALUES ('T', 'topic', 'A', 'Topic', 'a0', 0, 'x', 'x', 'any')`);
    run(`INSERT INTO nodes (id, kind, parent_id, title, position, item_type, status, deadline, created_at, updated_at)
         VALUES ('D', 'item', 'T', 'Talk', 'a0', 'task', 'open', '2025-09-20', 'x', 'x')`);
    run(`INSERT INTO nodes (id, kind, parent_id, title, position, item_type, status, window_kind, relative_to, relative_days, created_at, updated_at)
         VALUES ('I', 'item', 'T', 'Prepare', 'a1', 'task', 'open', 'relative', 'D', 7, 'x', 'x')`);
    run(`INSERT INTO thoughts (id, text, captured_at, source, status, privacy) VALUES ('H', 'old note', 'x', 'import', 'inbox', 'local')`);
    run(`INSERT INTO thoughts (id, text, captured_at, source, status, privacy) VALUES ('H2', 'typed', 'x', 'agent', 'inbox', NULL)`);
    const hash = 'a'.repeat(64);
    run(`INSERT INTO devices (id, name, kind, viewer, token_hash, created_at) VALUES
         ('V1', 'laptop', 'desktop', 'user', '${hash}', 'x'),
         ('V2', 'pocket', 'phone', 'user', '${hash}', 'x'),
         ('V3', 'claude', 'agent', 'remote-agent', '${hash}', 'x')`);
    old.close();

    const db = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC', migrations: migrations.filter((m) => m.version <= 5) });
    expect(currentSchemaVersion(db)).toBe(5);
    expect(selectRows(db, `SELECT id, privacy, effective_privacy FROM node_view ORDER BY id`)).toEqual([
      { id: 'A', privacy: 'none', effective_privacy: 'none' },
      { id: 'D', privacy: null, effective_privacy: 'none' },
      { id: 'I', privacy: null, effective_privacy: 'none' },
      { id: 'T', privacy: 'any', effective_privacy: 'none' },
    ]);
    // The anchor survived the rebuild.
    expect(selectRow(db, `SELECT effective_start, effective_end FROM node_view WHERE id = 'I'`)).toEqual({
      effective_start: '2025-09-13',
      effective_end: '2025-09-19',
    });
    expect(selectRows(db, `SELECT id, source, privacy FROM thoughts ORDER BY id`)).toEqual([
      { id: 'H', source: 'app', privacy: 'none' },
      { id: 'H2', source: 'agent', privacy: null },
    ]);
    expect(selectRows(db, `SELECT * FROM devices ORDER BY id`).map((row) => [row['id'], row['kind']])).toEqual([
      ['V1', 'desktop'],
      ['V2', 'phone'],
    ]);
    expect(selectRow(db, `SELECT 1 AS found FROM pragma_table_info('devices') WHERE name = 'viewer'`)).toBeUndefined();
    expect(selectRows(db, 'PRAGMA foreign_key_check')).toEqual([]);
    expect(() => db.exec(`UPDATE nodes SET privacy = 'local' WHERE id = 'A'`)).toThrow();
    expect(() => db.exec(`UPDATE thoughts SET source = 'import' WHERE id = 'H'`)).toThrow();
    expect(() => db.exec(`UPDATE thoughts SET privacy = 'local' WHERE id = 'H'`)).toThrow();
    expect(() =>
      db.exec(`INSERT INTO devices (id, name, kind, token_hash, created_at) VALUES ('V4', 'bot', 'agent', '${hash}', 'x')`),
    ).toThrow();
    // Triggers came back.
    expect(() => db.exec(`UPDATE nodes SET parent_id = 'A' WHERE id = 'I'`)).toThrow(/bad_parent/);
    db.exec(`UPDATE thoughts SET text = 'old quokka note' WHERE id = 'H'`);
    expect(selectRow(db, `SELECT count(*) AS n FROM search WHERE search MATCH 'quokka'`)?.['n']).toBe(1);
    db.close();
  });
});

describe('migration 6: the device apart from the actor, one archive flag', () => {
  test('rewrites user actors, adds device columns, and turns the archive state into the archived flag', () => {
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const path = join(dir, 'atlas.db');
    const old = openDatabase(path, { migrations: migrations.filter((m) => m.version <= 5) });
    expect(currentSchemaVersion(old)).toBe(5);
    const run = (sql: string): void => {
      old.exec(sql);
    };
    const hash = 'a'.repeat(64);
    run(`INSERT INTO devices (id, name, kind, token_hash, created_at) VALUES ('0000000000000000000000DEV1', 'study', 'desktop', '${hash}', 'x')`);
    // An archived area with its archived_at; one in the archive state's past whose wasArea remembered it; a reference area.
    run(`INSERT INTO nodes (id, kind, title, position, area_state, area_kind, archived_at, created_at, updated_at)
         VALUES ('A1', 'area', 'Old garden', 'a0', 'archive', 'area', '2025-06-01T00:00:00.000Z', 'x', '2025-06-02T00:00:00.000Z')`);
    run(`INSERT INTO nodes (id, kind, title, position, area_state, area_kind, created_at, updated_at)
         VALUES ('A2', 'area', 'Recipes', 'a1', 'reference', 'reference', 'x', 'x')`);
    run(`INSERT INTO nodes (id, kind, parent_id, title, position, is_project, fields, created_at, updated_at)
         VALUES ('T1', 'topic', 'A2', 'Soups', 'a0', 0, '{"wasArea":{"areaKind":"role","areaState":"archive"},"note":"kept"}', 'x', 'x')`);
    run(`INSERT INTO batches (id, actor, summary, started_at) VALUES ('0000000000000000000000BAT1', 'user:desktop', 'Tidy', 'x'), ('B2', 'agent:claude', 'Sort', 'x')`);
    run(`INSERT INTO events (id, at, actor, batch_id, op_id, op, entity, entity_id, before, after) VALUES
         ('E1', 'x', 'user:desktop', '0000000000000000000000BAT1', 'O1', 'batch.start', 'batches', '0000000000000000000000BAT1', NULL, '{"id":"0000000000000000000000BAT1","actor":"user:desktop"}'),
         ('E2', 'x', 'user:phone', NULL, 'O2', 'node.rename', 'nodes', 'A2', '{"title":"a"}', '{"title":"b"}'),
         ('E3', 'x', 'agent:claude', 'B2', 'O3', 'node.rename', 'nodes', 'A2', '{"title":"b"}', '{"title":"c"}'),
         ('E4', 'x', 'system', NULL, 'O4', 'seed', 'lists', 'L', NULL, '{"id":"L"}')`);
    old.close();

    const db = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC', migrations: migrations.filter((m) => m.version <= 6) });
    expect(currentSchemaVersion(db)).toBe(6);
    expect(selectRows(db, `SELECT id, area_state, archived_at FROM nodes WHERE kind = 'area' ORDER BY id`)).toEqual([
      { id: 'A1', area_state: 'current', archived_at: '2025-06-01T00:00:00.000Z' },
      { id: 'A2', area_state: 'reference', archived_at: null },
    ]);
    expect(JSON.parse(String(selectRow(db, `SELECT fields FROM nodes WHERE id = 'T1'`)?.['fields']))).toEqual({
      wasArea: { areaKind: 'role', areaState: 'current' },
      note: 'kept',
    });
    expect(selectRow(db, `SELECT home_area_state, is_archived FROM node_view WHERE id = 'A1'`)).toEqual({
      home_area_state: 'current',
      is_archived: 1,
    });
    expect(selectRows(db, `SELECT id, actor, device_id FROM batches ORDER BY id`)).toEqual([
      { id: '0000000000000000000000BAT1', actor: 'user', device_id: null },
      { id: 'B2', actor: 'agent:claude', device_id: null },
    ]);
    expect(selectRows(db, `SELECT id, actor, device_id FROM events WHERE id LIKE 'E%' ORDER BY seq`)).toEqual([
      { id: 'E1', actor: 'user', device_id: null },
      { id: 'E2', actor: 'user', device_id: null },
      { id: 'E3', actor: 'agent:claude', device_id: null },
      { id: 'E4', actor: 'system', device_id: null },
    ]);
    expect(JSON.parse(String(selectRow(db, `SELECT after FROM events WHERE id = 'E1'`)?.['after']))).toEqual({ id: '0000000000000000000000BAT1', actor: 'user' });
    expect(listEvents(db, { batchId: '0000000000000000000000BAT1' })[0]?.device).toBeNull();
    expect(selectRows(db, 'PRAGMA foreign_key_check')).toEqual([]);

    // The archive state is gone, the two flags are no longer tied, and the log is append-only again.
    expect(() => db.exec(`UPDATE nodes SET area_state = 'archive' WHERE id = 'A2'`)).toThrow();
    db.exec(`UPDATE nodes SET archived_at = 'y' WHERE id = 'A2'`);
    expect(() => db.exec(`UPDATE events SET actor = 'x' WHERE id = 'E1'`)).toThrow(/append_only/);
    // A device id must name a device.
    db.exec(`INSERT INTO events (id, at, actor, device_id, op_id, op, entity, entity_id, after) VALUES ('E5', 'x', 'user', '0000000000000000000000DEV1', 'O5', 'x', 'settings', 'k', '{}')`);
    expect(listEvents(db, { deviceId: '0000000000000000000000DEV1' }).map((event) => [event.id, event.device])).toEqual([
      ['E5', { id: '0000000000000000000000DEV1', name: 'study' }],
    ]);
    expect(() =>
      db.exec(`INSERT INTO events (id, at, actor, device_id, op_id, op, entity, entity_id, after) VALUES ('E6', 'x', 'user', 'NOPE', 'O6', 'x', 'settings', 'k', '{}')`),
    ).toThrow();
    // Triggers came back.
    expect(() => db.exec(`INSERT INTO nodes (id, kind, parent_id, title, position, item_type, created_at, updated_at) VALUES ('X', 'item', 'A2', 'x', 'a0', 'fact', 'x', 'x')`)).toThrow(/bad_parent/);
    db.exec(`UPDATE nodes SET title = 'Soups and stews' WHERE id = 'T1'`);
    expect(selectRow(db, `SELECT count(*) AS n FROM search WHERE search MATCH 'stews'`)?.['n']).toBe(1);
    db.close();
  });
});

describe('constraints in the schema itself', () => {
  const base = { created_at: 'x', updated_at: 'x', position: 'a0' };
  function insert(db: AtlasDb, row: Record<string, string | number | null>): void {
    const full = { ...base, ...row };
    const columns = Object.keys(full);
    db.prepare(`INSERT INTO nodes (${columns.join(', ')}) VALUES (${columns.map((c) => `:${c}`).join(', ')})`).run(full);
  }
  function seedTree(db: AtlasDb): void {
    insert(db, { id: 'A', kind: 'area', title: 'Area', area_state: 'current', area_kind: 'role' });
    insert(db, { id: 'T', kind: 'topic', parent_id: 'A', title: 'Topic', is_project: 0 });
    insert(db, { id: 'I', kind: 'item', parent_id: 'T', title: 'Item', item_type: 'task', status: 'open' });
  }

  test('a valid three-level tree goes in', () => {
    const db = createTestDatabase();
    expect(() => seedTree(db)).not.toThrow();
  });

  test.each([
    ['an area with a parent', { id: 'X', kind: 'area', parent_id: 'A', title: 'x', area_state: 'current', area_kind: 'role' }],
    ['a topic without a parent', { id: 'X', kind: 'topic', title: 'x', is_project: 0 }],
    ['a topic under a topic', { id: 'X', kind: 'topic', parent_id: 'T', title: 'x', is_project: 0 }],
    ['an item under an area', { id: 'X', kind: 'item', parent_id: 'A', title: 'x', item_type: 'fact' }],
    ['an item under an item', { id: 'X', kind: 'item', parent_id: 'I', title: 'x', item_type: 'fact' }],
    ['an item with area columns', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', area_kind: 'role' }],
    ['an item with topic columns', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', is_project: 0 }],
    ['an item without a type', { id: 'X', kind: 'item', parent_id: 'T', title: 'x' }],
    ['a topic with an item type', { id: 'X', kind: 'topic', parent_id: 'A', title: 'x', is_project: 0, item_type: 'task' }],
    ['an area without a state', { id: 'X', kind: 'area', title: 'x', area_kind: 'role' }],
    ['an area in the old archive state', { id: 'X', kind: 'area', title: 'x', area_kind: 'role', area_state: 'archive' }],
    ['a fact with a status', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', status: 'open' }],
    ['a task without a status', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'task' }],
    ['a plain topic with a status', { id: 'X', kind: 'topic', parent_id: 'A', title: 'x', is_project: 0, status: 'open' }],
    ['done without a done time', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'task', status: 'done' }],
    ['a finished routine', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'routine', status: 'done', done_at: 'x' }],
    ['a day window without dates', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', window_kind: 'day' }],
    ['a week window that is not seven days', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', window_kind: 'week', window_start: '2025-08-04', window_end: '2025-08-08' }],
    ['a month window off the month', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', window_kind: 'month', window_start: '2025-09-02', window_end: '2025-09-30' }],
    ['a period window without a period', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', window_kind: 'period' }],
    ['dates without a window kind', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', window_start: '2025-08-04', window_end: '2025-08-04' }],
    ['an impossible deadline', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', deadline: '2025-09-31' }],
    ['an empty title', { id: 'X', kind: 'item', parent_id: 'T', title: '  ', item_type: 'fact' }],
    ['a window anchored on itself', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', window_kind: 'relative', relative_to: 'X', relative_days: 3 }],
    ['a window anchored on a missing node', { id: 'X', kind: 'item', parent_id: 'T', title: 'x', item_type: 'fact', window_kind: 'relative', relative_to: 'nope', relative_days: 3 }],
  ])('refuses %s', (_name, row) => {
    const db = createTestDatabase();
    seedTree(db);
    expect(() => insert(db, row)).toThrow();
  });

  test('refuses re-parenting an item under an area by a raw update', () => {
    const db = createTestDatabase();
    seedTree(db);
    expect(() => db.prepare(`UPDATE nodes SET parent_id = 'A' WHERE id = 'I'`).run()).toThrow(/bad_parent/);
  });

  test('the event log cannot be edited or deleted from', () => {
    const db = createTestDatabase();
    expect(() => db.prepare(`UPDATE events SET actor = 'x'`).run()).toThrow(/append_only/);
    expect(() => db.prepare(`DELETE FROM events`).run()).toThrow(/append_only/);
  });

  test('there can be only one system list', () => {
    const db = createTestDatabase();
    expect(() => db.prepare(`INSERT INTO lists (id, title, kind) VALUES ('X', 'Another', 'system')`).run()).toThrow();
  });
});

/**
 * Another SQLite engine, as far as core can tell: a `node:sqlite` file handle
 * behind the plain interface, with no `isOpen`, whose `journal_mode = WAL`
 * leaves the journal as it was, as SQLite in WebAssembly does.
 */
class NoWalEngine implements AtlasDb {
  readonly #inner: DatabaseSync;

  constructor(path: string) {
    this.#inner = new DatabaseSync(path);
  }

  exec(sql: string): void {
    this.#inner.exec(/journal_mode\s*=\s*WAL/i.test(sql) ? 'PRAGMA journal_mode' : sql);
  }

  prepare(sql: string): AtlasStatement {
    return this.#inner.prepare(/journal_mode\s*=\s*WAL/i.test(sql) ? 'PRAGMA journal_mode' : sql);
  }

  get isTransaction(): boolean {
    return this.#inner.isTransaction;
  }

  close(): void {
    this.#inner.close();
  }
}

describe('a handle opened by another engine', () => {
  test('is set up without WAL, and every operation works on it', () => {
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const db = setUpDatabase(new NoWalEngine(join(dir, 'atlas.db')), { now: FIXTURE_NOW, timeZone: 'UTC' });
    expect(selectRow(db, 'PRAGMA journal_mode')?.['journal_mode']).toBe('delete');
    // The rollback journal keeps its safe default; NORMAL goes only with WAL.
    expect(selectRow(db, 'PRAGMA synchronous')?.['synchronous']).toBe(2);
    expect(selectRow(db, 'PRAGMA foreign_keys')?.['foreign_keys']).toBe(1);
    expect(currentSchemaVersion(db)).toBe(migrations.at(-1)?.version);
    const f = buildFixture(db);
    expect(getAreaTree(db, f.areas.boat).topics.map((topic) => topic.topic.title)).toEqual(['Upkeep', 'Chandlery']);
    closeDatabase(db);
  });

  test('node:sqlite is named only by the function that opens a file', () => {
    const here = new URL('.', import.meta.url);
    const naming = readdirSync(here)
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
      .filter((file) => /from 'node:sqlite'/.test(readFileSync(new URL(file, here), 'utf8')));
    expect(naming).toEqual(['db.ts']);
  });
});

describe('migration 8: what a device had seen, and held operations', () => {
  test('an operation queued before it on a copy that never synced keeps its place, has seen nothing, and counts as already sent', async () => {
    const { listPending, enqueuePending } = await import('./sync/state.js');
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const path = join(dir, 'atlas.db');
    const old = openDatabase(path, { migrations: migrations.filter((m) => m.version <= 7) });
    expect(currentSchemaVersion(old)).toBe(7);
    old.exec(`INSERT INTO sync_pending (op_id, ord, name, input, at, actor, batch_id, erased) VALUES
      ('0000000000000000000000OP01', 1, 'captureThought', '{"text":"queued before the change"}', '2024-10-01T10:00:00.000Z', 'user', NULL, NULL),
      ('0000000000000000000000OP02', 2, 'scrubThought', '{"thoughtId":"0000000000000000000000TH01"}', '2024-10-01T10:01:00.000Z', 'user', NULL, '[["thoughts","0000000000000000000000TH01"]]')`);
    old.close();

    const db = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC' });
    expect(currentSchemaVersion(db)).toBe(migrations.at(-1)?.version);
    expect(listPending(db)).toMatchObject([
      { opId: '0000000000000000000000OP01', ord: 1, name: 'captureThought', input: { text: 'queued before the change' }, base: 0, refusals: 0, held: null, sent: true },
      { opId: '0000000000000000000000OP02', ord: 2, name: 'scrubThought', base: 0, refusals: 0, held: null, sent: true },
    ]);
    // One queued from now on records what the copy had seen, and has not gone out.
    enqueuePending(db, {
      opId: '0000000000000000000000OP03',
      name: 'captureThought',
      input: { text: 'queued after' },
      at: '2024-10-01T10:02:00.000Z',
      actor: 'user',
      batchId: null,
      base: 41,
    });
    expect(listPending(db)[2]).toMatchObject({ ord: 3, base: 41, refusals: 0, held: null, sent: false });
    expect(() => db.exec(`UPDATE sync_pending SET base = -1`)).toThrow();
    closeDatabase(db);
  });

  test("an operation queued before it on a synced copy takes the copy's last applied seq as its base, not 0", async () => {
    const { listPending } = await import('./sync/state.js');
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const path = join(dir, 'atlas.db');
    const old = openDatabase(path, { migrations: migrations.filter((m) => m.version <= 7) });
    old.exec(`INSERT INTO sync_state (key, value) VALUES ('last_seq', '37')`);
    old.exec(`INSERT INTO sync_pending (op_id, ord, name, input, at, actor, batch_id, erased) VALUES
      ('0000000000000000000000OP01', 1, 'renameNode', '{"nodeId":"0000000000000000000000ND01","title":"typed after seeing a scrub"}', '2024-10-01T10:00:00.000Z', 'user', NULL, NULL),
      ('0000000000000000000000OP02', 2, 'emptyTrash', '{}', '2024-10-01T10:01:00.000Z', 'user', NULL, NULL)`);
    old.close();

    const db = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC' });
    expect(listPending(db)).toMatchObject([
      { opId: '0000000000000000000000OP01', base: 37, sent: true },
      { opId: '0000000000000000000000OP02', base: 37, sent: true },
    ]);
    closeDatabase(db);
  });
});

describe('migration 9: dropped changes', () => {
  test('an existing copy keeps its queue and its rows, and gains an empty table that takes a row', async () => {
    const { listPending, enqueuePending } = await import('./sync/state.js');
    const { listDropped } = await import('./sync/dropped.js');
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const path = join(dir, 'atlas.db');
    const old = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC', migrations: migrations.filter((m) => m.version <= 8) });
    expect(currentSchemaVersion(old)).toBe(8);
    expect(selectRow(old, `SELECT name FROM sqlite_master WHERE name = 'sync_dropped'`)).toBeUndefined();
    const f = buildFixture(old);
    enqueuePending(old, {
      opId: '0000000000000000000000OP01',
      name: 'renameNode',
      input: { nodeId: f.items.refreshVarnish, title: 'Varnish and brush' },
      at: '2025-07-19T15:00:00.000Z',
      actor: 'user',
      batchId: null,
      base: 12,
    });
    const before = { events: listEvents(old, { limit: 5000 }).filter((event) => event.op !== 'seed').length, tree: getAreaTree(old, f.areas.boat) };
    closeDatabase(old);

    const db = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC' });
    expect(currentSchemaVersion(db)).toBe(migrations.at(-1)?.version);
    expect(currentSchemaVersion(db)).toBeGreaterThanOrEqual(9);
    expect(listPending(db)).toMatchObject([{ opId: '0000000000000000000000OP01', name: 'renameNode', base: 12 }]);
    // Opening seeds Do next when it is missing, with its own event; nothing else is written.
    expect(listEvents(db, { limit: 5000 }).filter((event) => event.op !== 'seed').length).toBe(before.events);
    expect(getAreaTree(db, f.areas.boat)).toEqual(before.tree);
    expect(selectRows(db, `SELECT * FROM sync_dropped`)).toEqual([]);
    expect(listDropped(db, { from: '2025-07-01', to: '2025-07-31' })).toEqual([]);
    db.exec(`INSERT INTO sync_dropped (op_id, name, code, at, made_at, actor, target_kind, target_id, title, refs)
             VALUES ('0000000000000000000000OP02', 'moveNode', 'not_found', '2025-07-19T15:01:00.000Z', '2025-07-19T15:00:00.000Z', 'user', 'node', '${f.items.refreshVarnish}', 'Varnish refresh', '{}')`);
    expect(listDropped(db, { from: '2025-07-19', to: '2025-07-19' })).toMatchObject([
      { opId: '0000000000000000000000OP02', operation: 'moveNode', title: 'Varnish refresh', address: 'Boat › Upkeep › Varnish refresh', by: null },
    ]);
    // The table's own checks: a target has a kind and an id or neither, and the flag is 0 or 1.
    expect(() => db.exec(`UPDATE sync_dropped SET target_id = NULL`)).toThrow();
    expect(() => db.exec(`UPDATE sync_dropped SET agent_readable = 2`)).toThrow();
    // Opening it again changes nothing.
    closeDatabase(db);
    const again = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC' });
    expect(selectRows(again, `SELECT op_id FROM sync_dropped`)).toHaveLength(1);
    closeDatabase(again);
  });
});

describe('migration 10: lists hidden from agents', () => {
  test('adds the mark to existing lists as not set, keeps their rows, and holds it to lists with no pin', () => {
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const path = join(dir, 'atlas.db');
    const old = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC', migrations: migrations.filter((m) => m.version <= 9) });
    expect(currentSchemaVersion(old)).toBe(9);
    old.exec(`INSERT INTO nodes (id, kind, title, position, area_state, area_kind, created_at, updated_at, privacy)
              VALUES ('A', 'area', 'Area', 'a0', 'current', 'role', 'x', 'x', 'none')`);
    old.exec(`INSERT INTO lists (id, title, kind, area_id, archived_at) VALUES ('L1', 'Pinned', 'manual', 'A', NULL), ('L2', 'Global', 'manual', NULL, 'x')`);
    const before = selectRows(old, `SELECT * FROM lists WHERE id LIKE 'L_' ORDER BY id`);
    expect(Object.keys(before[0] ?? {})).not.toContain('hidden_from_agents');
    old.close();

    const db = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC' });
    expect(currentSchemaVersion(db)).toBeGreaterThanOrEqual(10);
    expect(selectRows(db, `SELECT * FROM lists WHERE id LIKE 'L_' ORDER BY id`)).toEqual(before.map((row) => ({ ...row, hidden_from_agents: 0 })));
    // Only 0 and 1, and 1 only without a pin.
    expect(() => db.exec(`UPDATE lists SET hidden_from_agents = 1 WHERE id = 'L1'`)).toThrow();
    expect(() => db.exec(`UPDATE lists SET hidden_from_agents = 2 WHERE id = 'L2'`)).toThrow();
    expect(() => db.exec(`UPDATE lists SET hidden_from_agents = NULL WHERE id = 'L2'`)).toThrow();
    db.exec(`UPDATE lists SET hidden_from_agents = 1 WHERE id = 'L2'`);
    expect(() => db.exec(`UPDATE lists SET area_id = 'A' WHERE id = 'L2'`)).toThrow();
    closeDatabase(db);
  });
});

describe('migration 11: thoughts in the trash', () => {
  test('an archived thought is in the trash after it, with when it was archived, and a queued archive is a queued trashing', async () => {
    const { listPending } = await import('./sync/state.js');
    dir = mkdtempSync(join(tmpdir(), 'atlas-'));
    const path = join(dir, 'atlas.db');
    const old = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC', migrations: migrations.filter((m) => m.version <= 10) });
    const f = buildFixture(old);
    const archived = captureThought(old, f.ctx, { text: 'put away long ago' }).thought.id;
    const waiting = captureThought(old, f.ctx, { text: 'still waiting' }).thought.id;
    // As the version before wrote it, row and event alike.
    mutate(old, f.at('2025-07-19T16:00:00Z'), 'thought.resolve.archived', (tx) =>
      updateRow(tx, 'thoughts', { id: archived }, { status: 'archived', resolution: 'archived' }));
    old.exec(`INSERT INTO sync_pending (op_id, ord, name, input, at, actor, batch_id, base) VALUES
      ('0000000000000000000000OP01', 1, 'archiveThought', '{"thoughtId":"${waiting}"}', '2025-07-19T17:00:00.000Z', 'user', NULL, 5),
      ('0000000000000000000000OP02', 2, 'archiveNode', '{"nodeId":"${f.items.plumber}"}', '2025-07-19T17:01:00.000Z', 'user', NULL, 5)`);
    const events = listEvents(old, { limit: 5000 });
    closeDatabase(old);

    const db = openDatabase(path, { now: FIXTURE_NOW, timeZone: 'UTC' });
    expect(currentSchemaVersion(db)).toBe(11);
    expect(listTrashedThoughts(db)).toMatchObject([{ id: archived, text: 'put away long ago', status: 'trashed', resolution: null, trashedAt: '2025-07-19T16:00:00.000Z' }]);
    expect(listInbox(db).map((thought) => thought.id)).toContain(waiting);
    // Opening seeds Do next with its own event; the log is otherwise as it was.
    expect(listEvents(db, { limit: 5000 }).filter((event) => event.op !== 'seed')).toEqual(events);
    const queued = listPending(db);
    expect(queued.map((op) => op.name)).toEqual(['trashThought', 'archiveNode']);
    // The server, given the queued change under either name, puts the thought in the trash.
    expect(applyForSync(db, { actor: 'user' }, queued[0]?.name ?? '', queued[0]?.input).outcome).toBe('applied');
    expect(getThought(db, waiting).status).toBe('trashed');
    returnThoughtToInbox(db, { actor: 'user' }, { thoughtId: archived });
    expect(applyForSync(db, { actor: 'user' }, 'archiveThought', { thoughtId: archived }).outcome).toBe('applied');
    expect(getThought(db, archived).status).toBe('trashed');
    closeDatabase(db);
  });
});

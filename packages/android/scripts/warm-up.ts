/**
 * Makes `build/worker/warm-up.json`: SQL on made-up rows, which a Worker runs
 * at a start in a database in memory (`worker/warm.ts`). It is recorded from
 * core itself, so it is what core really asks: the schema, a few rows, and
 * then the statements of a start and of its first reads. Not more: what is
 * run beyond that takes time from the engine on a phone whose cores are busy,
 * and makes nothing quicker. Run by `build:page`, once
 * core and sync are built; `worker/warm-up.test.ts` runs it all.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addDays, listPending, prepareDeviceCopy, setUpDatabase, ulid, type AtlasDb } from '@atlas/core/browser';
import { runRead, SyncClient } from '@atlas/sync';
import type { WarmUp } from '../worker/warm.ts';

const TODAY = '2026-06-15';
/** A statement asked for with many values is kept with this many of them: V8 has seen it by then. */
const EACH = 2;

export function makeWarmUp(): WarmUp['statements'] {
  let at = Date.parse(`${TODAY}T12:00:00.000Z`);
  const clock = (): Date => new Date((at += 1000));
  const plain = new DatabaseSync(':memory:');
  const said: string[] = [];
  const times = new Map<string, number>();
  let recording = false;
  const record = (sql: string, whole: () => string): void => {
    const n = times.get(sql) ?? 0;
    if (!recording || n >= EACH) return;
    times.set(sql, n + 1);
    said.push(whole());
  };
  const db = {
    exec: (sql: string) => {
      record(sql, () => sql);
      plain.exec(sql);
    },
    prepare: (sql: string) => {
      const statement = plain.prepare(sql);
      const by = (how: 'all' | 'get' | 'run') => (...values: never[]) => {
        const answer = statement[how](...values);
        record(sql, () => statement.expandedSQL);
        return answer;
      };
      return { all: by('all'), get: by('get'), run: by('run') };
    },
    close: () => plain.close(),
    get isTransaction() {
      return plain.isTransaction;
    },
    get isOpen() {
      return plain.isOpen;
    },
  } as unknown as AtlasDb;

  setUpDatabase(db, { now: clock(), timeZone: 'UTC' });
  prepareDeviceCopy(db, `atlas_${ulid()}_${'0'.repeat(24)}`, { kind: 'phone' });
  const engine = new SyncClient({ db, clock, transport: { connect: () => { throw new Error('No network here.'); } }, fetchSnapshot: () => Promise.reject(new Error('No network here.')) });
  const area = engine.run('createArea', { title: 'Garden', areaKind: 'area', areaState: 'current' }).id;
  const topic = engine.run('createTopic', { areaId: area, title: 'Planting' }).id;
  const period = engine.run('createPeriod', { title: 'Summer', startDate: TODAY, endDate: addDays(TODAY, 60) }).id;
  const items = ['Order compost', 'Oil the hinge', 'Paint the fence', 'Rake the leaves'].map((title) => engine.run('createItem', { topicId: topic, title }).id) as [string, string, string, string];
  engine.run('addToDoNext', { nodeId: items[0] });
  engine.run('setDeadline', { nodeId: items[1], deadline: addDays(TODAY, -3) });
  engine.run('setWindow', { nodeId: items[2], window: { kind: 'day', date: addDays(TODAY, -5) } });
  engine.run('setWindow', { nodeId: items[3], window: { kind: 'period', periodId: period } });
  for (const text of ['ask about the hose', 'bench needs paint']) engine.run('captureThought', { text });

  // The rows, as the statements that make them. Indexes and triggers come after, as in a dump. The search index keeps
  // its words in tables of its own (`shadow`), which SQLite makes with it.
  const objects = plain.prepare(`SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid`).all() as { type: string; name: string; sql: string }[];
  const kinds = new Map((plain.prepare('PRAGMA table_list').all() as { name: string; type: string }[]).map(({ name, type }) => [name, type]));
  const schema: string[] = [];
  for (const { name, sql } of objects.filter(({ type, name }) => type === 'table' && kinds.get(name) !== 'shadow')) {
    schema.push(sql);
    // A list of the index's words, which nobody writes.
    if (/USING fts5vocab/i.test(sql)) continue;
    const columns = (plain.prepare(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map((column) => `"${column.name}"`);
    if (kinds.get(name) === 'virtual') columns.unshift('rowid');
    const row = columns.map((column) => `quote(${column})`).join(` || ',' || `);
    for (const { values } of plain.prepare(`SELECT ${row} AS "values" FROM "${name}"`).all() as { values: string }[]) schema.push(`INSERT INTO "${name}" (${columns.join()}) VALUES (${values})`);
  }
  for (const { sql } of objects.filter(({ type }) => type !== 'table')) schema.push(sql);

  recording = true;
  setUpDatabase(db, { timeZone: 'UTC' });
  listPending(db);
  const read = (name: string, input?: object): unknown => runRead({ db, viewer: 'user', now: clock() }, name, input);
  // Do next, and with it the frame around every screen (`Atlas.kt`).
  read('getSettings');
  read('getDoNext');
  read('listOverdue');
  read('listPeriods', { includeArchived: true });
  read('listAreas');
  read('listInbox');
  recording = false;
  plain.close();
  return { schema, asked: said };
}

if (import.meta.main) {
  const file = fileURLToPath(new URL('../build/worker/warm-up.json', import.meta.url));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(makeWarmUp()));
}

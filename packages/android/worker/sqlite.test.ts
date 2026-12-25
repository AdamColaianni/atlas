import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import type { AtlasDb } from '@atlas/core/browser';
import { sqlite } from './harness.ts';
import { wasmDatabase } from './sqlite.ts';

test('a row comes back as it does under Node, where core is tested', async () => {
  const sqlite3 = await sqlite();
  const here = wasmDatabase(sqlite3, new sqlite3.oo1.DB(':memory:'));
  const node = new DatabaseSync(':memory:') as unknown as AtlasDb;
  for (const db of [here, node]) {
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a, b)');
    const put = db.prepare('INSERT INTO t (a, b) VALUES (:a, :b)');
    for (const a of ['', 'plain', 'Köln \u{1F331}', '\uFEFFmarked', 'before\0after', 'x'.repeat(200_000), 0, -7, 1.5, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, null]) put.run({ a, b: 'after' });
  }
  for (const sql of ['SELECT * FROM t ORDER BY id', 'SELECT a, a AS a, 1 AS "one two" FROM t ORDER BY id', `SELECT x'0001ff' AS bytes, zeroblob(0) AS none`, 'SELECT * FROM t WHERE id < 0']) {
    expect(here.prepare(sql).all()).toEqual(node.prepare(sql).all().map((row) => ({ ...row })));
    const [one, other] = [here.prepare(sql).get(), node.prepare(sql).get()];
    expect(one).toEqual(other === undefined ? undefined : { ...other });
  }
  // Core has none above 2^53. Were there one, it is exact all the same.
  expect(here.prepare('SELECT 9223372036854775807 AS n').get()).toEqual({ n: 9223372036854775807n });
});

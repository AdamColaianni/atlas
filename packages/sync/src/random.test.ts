import { RuleError, ulid, type AtlasDb } from '@atlas/core';
import { afterEach, describe, expect, test } from 'vitest';
import { closeAll, device, seeded, type TestDevice } from './test/harness.js';
import { randomOperation, type Generated } from './test/operations.js';
import { TestServer, pump, settle, syncedState } from './test/server.js';

/**
 * The random test of docs/sync.md ("How every case gets covered"): two
 * devices and the server, random operations from the registry on each, with
 * random deliveries, dropped connections, restarts, and changes made on the
 * server directly. It ends with every copy identical to the server, table by
 * table, and every text that was typed still somewhere: a node, a step, a
 * thought or its note, or (for text an edit replaced) the history. Text
 * that was applied must also still be visible in its row unless a later
 * change replaced it or the row was removed on purpose. The devices' clocks
 * are skewed from the server's and from each other, and each run must have
 * met a redirect, a drop, a snapshot after the first sync, and a fast path.
 *
 * Seeded, and the seed is in the failure. `SYNC_RANDOM_SEEDS=n` runs n seeds
 * and `SYNC_RANDOM_OPS=n` makes each run n steps long.
 */

const SEEDS = Number(process.env['SYNC_RANDOM_SEEDS'] ?? 1);
const STEPS = Number(process.env['SYNC_RANDOM_OPS'] ?? 1200);

let server: TestServer;
let devices: TestDevice[] = [];

afterEach(() => closeAll(server, devices));

/** Every token of typed text the server holds: in its rows, or in its history for text an edit replaced. */
function textOnServer(db: AtlasDb): string {
  const parts: string[] = [];
  for (const sql of [
    `SELECT title AS a, body AS b FROM nodes`,
    `SELECT title AS a, NULL AS b FROM steps`,
    `SELECT text AS a, note AS b FROM thoughts`,
    `SELECT before AS a, after AS b FROM events`,
  ]) {
    for (const row of db.prepare(sql).all()) parts.push(String(row['a'] ?? ''), String(row['b'] ?? ''));
  }
  return parts.join('\n');
}

const VISIBLE_TABLES = new Set(['nodes', 'steps', 'thoughts']);

/**
 * Typed tokens that were applied and are no longer visible in the row they
 * were written to, where nothing later replaced them: lost text. A later
 * event on the same row whose `before` held the token and whose `after` does
 * not is a deliberate replacement (a rename, an edit, an undo); a row gone
 * with a delete event was removed on purpose (a removed step, an undone
 * create, a merge).
 */
function invisibleText(db: AtlasDb, typed: readonly { token: string; opId: string }[]): string[] {
  const lost: string[] = [];
  for (const { token, opId } of typed) {
    const like = `%${token}%`;
    const written = db
      .prepare(`SELECT seq, entity, entity_id FROM events WHERE op_id = :op AND after LIKE :like`)
      .all({ op: opId, like })
      .filter((row) => VISIBLE_TABLES.has(String(row['entity'])));
    // Never applied as typed (dropped): the weaker check below covers it.
    if (written.length === 0) continue;
    const fine = written.some((row) => {
      const entity = String(row['entity']);
      const where = { e: entity, id: String(row['entity_id']), seq: Number(row['seq']), like };
      const replaced = db
        .prepare(
          `SELECT 1 AS found FROM events WHERE entity = :e AND entity_id = :id AND seq > :seq
             AND ((before LIKE :like AND (after IS NULL OR after NOT LIKE :like)) OR after IS NULL) LIMIT 1`,
        )
        .get(where);
      if (replaced !== undefined) return true;
      const current = db.prepare(`SELECT * FROM ${entity} WHERE id = :id`).get({ id: where.id });
      return current !== undefined && JSON.stringify(current).includes(token);
    });
    if (!fine) lost.push(token);
  }
  return lost;
}

interface RunCounts {
  ops: number;
  refused: number;
  fetches: number;
  redirected: number;
  dropped: number;
  snapshots: number;
  fastPaths: number;
}

async function runOnce(seed: number, steps: number, destructive: boolean): Promise<RunCounts> {
  // Smaller commits than the default, so a long catch-up arrives in pieces
  // and a drop can fall between them; much smaller only makes the test slow.
  server = new TestServer({ commitBytes: 20_000 });
  // Device clocks off from the server's and from each other: order comes from the server, never from `at`.
  const skewed = (ms: number) => ({ clock: () => new Date(server.now().getTime() + ms) });
  const phone = device(server, 'phone', { engine: skewed(-7 * 60_000) });
  const laptop = device(server, 'laptop', { kind: 'desktop', engine: skewed(3 * 60_000 + 1234) });
  devices = [phone, laptop];
  const both = [phone, laptop];
  for (const d of both) {
    d.engine.start();
    await settle(d.transport);
  }
  const firstFetches = phone.fetches + laptop.fetches;
  const next = seeded(seed);
  const typed: { token: string; opId: string }[] = [];
  let ops = 0;
  let refused = 0;
  let opCount = 0;

  const attempt = (d: TestDevice | null, made: Generated, agent: boolean): void => {
    // Ids made here, from the server's clock and a counter, so each typed token is traced to its operation.
    const opId = ulid(new Date(server.now().getTime() + opCount++));
    try {
      if (d === null) {
        if (server.runDirect(made.name, made.input, opId) !== null) {
          refused++;
          return;
        }
      } else {
        d.engine.run(made.name, made.input, { opId, ...(agent ? { agent: 'claude' } : {}) });
      }
      ops++;
      if (made.typed !== undefined) typed.push({ token: made.typed, opId });
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      refused++;
    }
  };

  for (let n = 0; n < steps; n++) {
    const roll = next();
    const d = next() < 0.5 ? phone : laptop;
    const link = d.transport.current;
    if (roll < 0.3) {
      attempt(phone, randomOperation(phone.db, next, n, destructive), false);
    } else if (roll < 0.55) {
      attempt(laptop, randomOperation(laptop.db, next, n, destructive), next() < 0.15);
    } else if (roll < 0.62) {
      attempt(null, randomOperation(server.db, next, n, destructive), false);
    } else if (roll < 0.8) {
      if (link && !link.isEnded) {
        if (!link.isOpen) link.open();
        const count = 1 + Math.floor(next() * 4);
        if (next() < 0.5) link.deliverToServer(count);
        else link.deliverToClient(count);
      }
    } else if (roll < 0.85) {
      link?.drop();
    } else if (roll < 0.9) {
      if (next() < 0.5) d.engine.online();
      else d.timers.runNext();
    } else if (roll < 0.905) {
      d.restart().start();
    } else if (roll < 0.92) {
      server.askResnapshot(link);
    } else {
      pump(phone.transport, laptop.transport);
    }
  }

  // Bring both to live and let everything settle.
  for (let round = 0; round < 20; round++) {
    for (const d of both) {
      d.engine.start();
      d.engine.online();
    }
    await settle(phone.transport, laptop.transport);
    if (both.every((d) => d.engine.getState().status === 'live' && d.pending() === 0)) break;
  }
  for (const d of both) {
    expect(d.engine.getState(), d.name).toMatchObject({ status: 'live', pending: 0 });
  }
  const expected = syncedState(server.db);
  for (const d of both) {
    const actual = syncedState(d.db);
    for (const table of Object.keys(expected)) expect(actual[table], `${d.name}: ${table}`).toEqual(expected[table]);
  }
  if (!destructive) {
    // The weaker check: every typed token reached the server somewhere, history included.
    const text = textOnServer(server.db);
    const missing = typed.filter(({ token }) => !text.includes(token)).map(({ token }) => token);
    expect(missing).toEqual([]);
    expect(invisibleText(server.db, typed)).toEqual([]);
  }
  const outcome = (name: string): number => Number(server.db.prepare(`SELECT count(*) AS n FROM sync_ops WHERE outcome = :o`).get({ o: name })?.['n'] ?? 0);
  const fetches = phone.fetches + laptop.fetches;
  return {
    ops,
    refused,
    fetches,
    redirected: outcome('redirected'),
    dropped: outcome('dropped'),
    snapshots: fetches - firstFetches,
    fastPaths: [...phone.notices, ...laptop.notices].filter((n) => n.fastPath).length,
  };
}

/** A run that never met one of these paths tested less than it seems to. */
function expectEveryPath(result: RunCounts): void {
  expect(result.redirected, 'redirects').toBeGreaterThan(0);
  expect(result.dropped, 'drops').toBeGreaterThan(0);
  expect(result.snapshots, 'snapshots after the first sync').toBeGreaterThan(0);
  expect(result.fastPaths, 'fast paths').toBeGreaterThan(0);
}

describe('the random test', () => {
  const seeds = Array.from({ length: SEEDS }, (_, i) => i + 1);

  test.each(seeds)('two devices and the server end identical, and no typed text is lost (seed %i)', async (seed) => {
    try {
      const result = await runOnce(seed, STEPS, false);
      expect(result.ops).toBeGreaterThan(STEPS / 4);
      expectEveryPath(result);
    } catch (error) {
      throw new Error(`The random test failed with seed ${seed} (${STEPS} steps). Run it again with that seed.`, { cause: error });
    }
  }, 120_000);

  test.each(seeds)('with emptying the trash and scrubbing as well, every copy ends identical (seed %i)', async (seed) => {
    try {
      expectEveryPath(await runOnce(seed + 1000, STEPS, true));
    } catch (error) {
      throw new Error(`The random test failed with seed ${seed + 1000} (${STEPS} steps), with destructive operations.`, { cause: error });
    }
  }, 120_000);
});

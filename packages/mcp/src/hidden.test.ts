import { DO_NEXT_LIST_ID } from '@atlas/core';
import { buildHiddenWorld, UNKNOWN_ID, type HiddenWorld } from '@atlas/core/fixtures';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { onCopy, setup, type Agent, type Called, type LocalSetup, type Setup } from './test/harness.js';
import { allTools } from './tools/index.js';

/**
 * Every read tool, called by an agent over a world with hidden things of
 * every kind, must answer without the marker every hidden thing carries,
 * without a hidden id, and without a hidden date. Both ways the tools reach
 * the data are swept: the server over HTTP, and the desktop's own copy.
 */

let s: Setup;
let w: HiddenWorld;
let copy: LocalSetup | null = null;
/** The agent under test, on whichever way is swept. */
let agent: Agent;

function hiddenIds(): string[] {
  return Object.values(w.hidden).flat();
}

function leaks(called: Called, sent: readonly string[]): string[] {
  const text = JSON.stringify(called.data);
  return [w.marker, w.hiddenMonth, ...hiddenIds()].filter((secret) => !sent.includes(secret) && text.includes(secret));
}

/** Calls for every read tool. A new read tool fails the sweep until it is listed here. */
interface ReadCall {
  readonly args: Record<string, unknown>;
  readonly sent: readonly string[];
  readonly hidden: boolean;
}

function callsFor(name: string): ReadCall[] {
  const visibleNodes = [...w.visible.areas, ...w.visible.topics, ...w.visible.items];
  const hiddenNodes = [...w.hidden.areas, ...w.hidden.topics, ...w.hidden.items];
  const plain = (args: Record<string, unknown>): ReadCall => ({ args, sent: [], hidden: false });
  const byId = (key: string, visible: readonly string[], hidden: readonly string[], extra: Record<string, unknown> = {}): ReadCall[] => [
    ...visible.map((id) => ({ args: { ...extra, [key]: id }, sent: [id], hidden: false })),
    ...hidden.map((id) => ({ args: { ...extra, [key]: id }, sent: [id], hidden: true })),
  ];
  const table: Record<string, ReadCall[]> = {
    overview: [plain({}), plain({ includeArchived: true })],
    whats_next: [plain({}), plain({ days: 120, limit: 50 })],
    tree: byId('areaId', w.visible.areas, [...w.hidden.areas, ...w.hidden.topics, ...w.hidden.items], { depth: 2, itemLimit: 200 }),
    get_node: byId('id', visibleNodes, [...hiddenNodes, ...w.hidden.thoughts, ...w.hidden.lists], { history: 200 }),
    search: [w.marker, 'varnish', 'fender', 'valuation', 'papers', 'brush', 'filed note', 'secret'].map((query) => plain({ query, limit: 50 })),
    timeline: [
      plain({ from: '2025-05-01', to: '2026-01-31', limit: 200 }),
      plain({ from: `${w.hiddenMonth.slice(0, 4)}-06-01`, to: `${w.hiddenMonth.slice(0, 4)}-08-31`, limit: 200 }),
    ],
    lists: [plain({ includeArchived: true }), ...byId('listId', [...w.visible.lists, DO_NEXT_LIST_ID], w.hidden.lists, { limit: 200 })],
    inbox: [plain({ limit: 100, matches: true })],
    match: [
      plain({ text: `${w.marker} varnish refresh fender ropes valuation papers`, limit: 20 }),
      { args: { text: 'houseJobs', alsoConsider: hiddenNodes }, sent: hiddenNodes, hidden: false },
    ],
  };
  const calls = table[name];
  if (calls === undefined) throw new Error(`Add the read tool ${name} to the hidden-world sweep.`);
  return calls;
}

describe.each(['over HTTP', "on the desktop's copy"] as const)('%s', (way) => {
  beforeEach(async () => {
    s = await setup();
    const today = (await s.atlas.user<{ today: string }>('GET', '/settings')).today;
    w = buildHiddenWorld(s.atlas.f, today);
    copy = way === 'over HTTP' ? null : await onCopy(s.atlas);
    agent = copy?.agent ?? s.agent;
  });
  afterEach(async () => {
    await copy?.close();
    await s.close();
  });

  describe('every read tool, over a world with hidden things of every kind', () => {
    test('answers without a marker, a hidden id, or a hidden date', async () => {
      const reads = allTools.filter((tool) => tool.kind === 'read').map((tool) => tool.name);
      expect(reads.length).toBeGreaterThanOrEqual(9);
      const problems: string[] = [];
      let calls = 0;
      const run = async (name: string, args: Record<string, unknown>, sent: readonly string[], hidden: boolean): Promise<void> => {
        const called = await agent.call(name, args);
        calls += 1;
        const label = `${name} ${JSON.stringify(args).slice(0, 120)}`;
        if (hidden && called.code !== 'not_found') problems.push(`${label}: ${called.code ?? 'ok'}`);
        if (!hidden && called.code !== null && called.code !== 'not_found') problems.push(`${label}: ${called.code}`);
        const found = leaks(called, sent);
        if (found.length > 0) problems.push(`${label}: leaks ${found.join(', ')}`);
      };
      for (const name of reads) {
        for (const { args, sent, hidden } of callsFor(name)) await run(name, args, sent, hidden);
      }
      // The tools that read as well as write: settings, and the batch list and show.
      await run('settings', {}, [], false);
      await run('batch', { action: 'list', limit: 50 }, [], false);
      for (const batchId of w.hidden.batches) await run('batch', { action: 'show', batchId }, [batchId], true);
      expect(problems).toEqual([]);
      expect(calls).toBeGreaterThan(60);
    });

    test('a hidden id answers exactly as an unknown one', async () => {
      const message = (called: Called, id: string): [string | null, string] => [called.code, String(called.data?.error?.message ?? '').replace(id, 'ID')];
      for (const [tool, key] of [['get_node', 'id'], ['tree', 'areaId'], ['lists', 'listId']] as const) {
        const hidden = w.hidden.areas[0] ?? '';
        const id = tool === 'lists' ? (w.hidden.lists[0] ?? '') : hidden;
        expect([tool, ...message(await agent.call(tool, { [key]: id }), id)]).toEqual([
          tool,
          ...message(await agent.call(tool, { [key]: UNKNOWN_ID }), UNKNOWN_ID),
        ]);
      }
    });

    test('a malformed id is refused before it reaches a path', async () => {
      for (const id of ['..', '.', 'not-an-id', '../events']) {
        expect([id, (await agent.call('get_node', { id })).code]).toEqual([id, 'invalid_input']);
      }
      expect((await agent.call('lists', { listId: DO_NEXT_LIST_ID })).code).toBeNull();
    });
  });
});

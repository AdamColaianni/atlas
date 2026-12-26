import { addDays, createDevice, createItem, type Batch } from '@atlas/core';
import { addAttachment, addStep } from '@atlas/core/fixtures';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AtlasError, path } from './atlas.js';
import { startAgentTools } from './host.js';
import { connectAgent, events, onCopy, SECRET, setup, type Setup } from './test/harness.js';
import { mondayOf } from './windows.js';

/** Every tool group, through a real MCP client, the agent tools, and the real server over HTTP. */

let s: Setup;
beforeEach(async () => {
  s = await setup();
});
afterEach(async () => {
  await s.close();
});

type Node = { id: string; kind: string; title: string; address: string } & Record<string, unknown>;

/** Today as the server counts it. Reads use the real clock, so tests never name a date for today. */
async function today(): Promise<string> {
  return (await s.atlas.user<{ today: string }>('GET', '/settings')).today;
}

describe('orientation', () => {
  test('overview shows today, the zone, the agent, and the areas', async () => {
    const view = await s.agent.ok('overview');
    expect(view.today).toBe(await today());
    expect(typeof view.timezone).toBe('string');
    expect(view.agent).toBe('agent:claude-code');
    expect(view.areas.map((area: Node) => area.title)).toContain('Boat');
    expect(Array.isArray(view.currentPeriods)).toBe(true);
    expect(view.doNext).toMatchObject({ limit: expect.any(Number) });
  });

  test('tree, get_node, and search read the structure', async () => {
    const { f } = s.atlas;
    const tree = await s.agent.ok('tree', { areaId: f.areas.boat });
    expect(tree.topics.map((topic: Node) => topic.title)).toEqual(['Upkeep', 'Chandlery']);
    expect(tree.topics[0].items.items[0]).toMatchObject({ id: f.items.refreshVarnish, address: 'Boat › Upkeep', type: 'task' });

    const detail = await s.agent.ok('get_node', { id: f.items.refreshVarnish });
    expect(detail.node).toMatchObject({ title: 'Varnish refresh', status: 'open' });
    expect(detail.history.total).toBeGreaterThan(0);

    const hits = await s.agent.ok('search', { query: 'varnish', kinds: ['item'] });
    expect(hits.items.map((hit: Node) => hit.id)).toContain(f.items.refreshVarnish);
  });

  test('a filtered search reads past the first 200 hits, and nothing hidden is counted', async () => {
    const { f } = s.atlas;
    for (let n = 0; n < 210; n++) {
      createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'zebra' });
      createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'zebra', privacy: 'none' });
    }
    // Longer, so it ranks below every one of them.
    const fact = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: 'The zebra crossing is by the harbor', itemType: 'fact' });
    const found = await s.agent.ok('search', { query: 'zebra', itemType: 'fact' });
    expect(found).toMatchObject({ total: 1, items: [{ id: fact.id }] });
    expect(found.more).toBeUndefined();
  });
});

describe('the Inbox', () => {
  test('capture several, read them with matches, and place them in one call each way', async () => {
    const { f } = s.atlas;
    const captured = await s.agent.ok('capture', {
      thoughts: [{ text: 'varnish refresh' }, { text: 'new seat cushions' }, { text: 'that weird noise, never mind' }],
    });
    expect(captured).toMatchObject({ ok: 3, failed: 0 });
    const [varnish, mats, noise] = captured.results.map((result: { thoughtId: string }) => result.thoughtId);

    const inbox = await s.agent.ok('inbox', { matches: true });
    const entry = inbox.items.find((item: { id: string }) => item.id === varnish);
    expect(entry.matches[0]).toMatchObject({ id: f.items.refreshVarnish, reason: 'same wording' });

    const placed = await s.agent.ok('place', {
      placements: [
        { thoughtId: varnish, how: 'same', nodeId: f.items.refreshVarnish },
        { thoughtId: mats, how: 'new', parentId: f.topics.boatChandlery },
        { thoughtId: noise, how: 'trash' },
        { thoughtId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ', how: 'trash' },
      ],
    });
    expect(placed).toMatchObject({ ok: 3, failed: 1 });
    expect(placed.results[0]).toMatchObject({ resolved: 'same', node: { id: f.items.refreshVarnish, repeats: 1 } });
    expect(placed.results[1].node).toMatchObject({ title: 'new seat cushions', address: 'Boat › Chandlery' });
    expect(placed.results[2]).toMatchObject({ resolved: 'trashed' });
    expect(placed.results[3].error.code).toBe('not_found');
    expect(await s.agent.ok('place', { placements: [{ thoughtId: noise, how: 'inbox' }] })).toMatchObject({ resolved: 'inbox' });
    const left = await s.agent.ok('inbox');
    expect(left.items.map((item: { id: string }) => item.id)).not.toContain(varnish);
  });

  test('"add this to my notes": match, then capture and place in one call', async () => {
    const { f } = s.atlas;
    const found = await s.agent.ok('match', { text: 'marionette mend', alsoConsider: [f.items.readCues] });
    expect(found.matches.map((match: Node) => match.id)).toContain(f.items.mendMarionette);
    const result = await s.agent.ok('capture', {
      thoughts: [{ text: 'Check the marionette notes before Lampfest', place: { how: 'related', nodeId: f.items.mendMarionette } }],
    });
    expect(result).toMatchObject({ resolved: 'related', node: { address: 'Puppet theater › On the workbench' } });
    expect(result.batchId).toBeTruthy();
  });

  test('a placement that fails leaves the captured thought in the Inbox and says so', async () => {
    const result = await s.agent.call('capture', { thoughts: [{ text: 'orphan', place: { how: 'new', parentId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' } }] });
    expect(result.code).toBe('not_found');
    expect(result.data.error.message).toMatch(/waits in the Inbox/);
  });

  test('part, new topic, new area, and back to the Inbox', async () => {
    const { f } = s.atlas;
    const results = await s.agent.ok('capture', {
      thoughts: [
        { text: 'buy a brush', place: { how: 'part', nodeId: f.items.refreshVarnish } },
        { text: 'Garden', place: { how: 'new', as: 'area', areaKind: 'asset' } },
        { text: 'Tomatoes', place: { how: 'new', as: 'topic', parentId: f.areas.house } },
      ],
    });
    expect(results.failed).toBe(0);
    expect(results.results[0]).toMatchObject({ resolved: 'part', node: { id: f.items.refreshVarnish } });
    const varnish = await s.agent.ok('get_node', { id: f.items.refreshVarnish });
    expect([varnish.node.body, varnish.steps]).toEqual(['buy a brush', undefined]);
    expect(results.results[1].node).toMatchObject({ kind: 'area', title: 'Garden' });
    expect(results.results[2].node).toMatchObject({ kind: 'topic', address: 'House' });
    const back = await s.agent.ok('place', { placements: [{ thoughtId: results.results[2].thoughtId, how: 'inbox' }] });
    expect(back.resolved).toBe('inbox');
  });
});

describe('checklist steps and attachments, which were withdrawn', () => {
  test('no tool makes, ticks, or removes one, over HTTP and on the copy; those made before are still read', async () => {
    const { db, f } = s.atlas;
    const step = addStep(db, { actor: 'user' }, { itemId: f.items.fenderRopes, title: 'Measure the old ones' }).id;
    addAttachment(db, { actor: 'user' }, { nodeId: f.items.fenderRopes, filename: 'receipt.pdf', mime: 'application/pdf', sha256: 'a'.repeat(64), path: '2026/receipt.pdf' });
    const copy = await onCopy(s.atlas);
    try {
      for (const [where, agent, data] of [['http', s.agent, db], ['copy', copy.agent, copy.db]] as const) {
        const rows = (): unknown[] => ['steps', 'attachments'].map((table) => data.prepare(`SELECT * FROM ${table}`).all());
        const before = rows();
        const { tools } = await agent.client.listTools();
        expect([where, tools.map((tool) => tool.name).filter((name) => /step|attach/.test(name))]).toEqual([where, []]);
        expect(agent.client.getInstructions()).not.toMatch(/step|checklist|attach/i);
        const captured = await agent.ok('capture', { thoughts: [{ text: `splice the ends (${where})` }] });
        const asStep = await agent.call('place', { placements: [{ thoughtId: captured.thoughtId, how: 'part', nodeId: f.items.fenderRopes, as: 'step' }] });
        expect([where, asStep.code]).toEqual([where, 'invalid_input']);
        for (const [nodeId, targetId] of [[f.topics.houseJobs, f.topics.workbench], [f.areas.boat, f.areas.house]]) {
          expect([where, (await agent.call('reshape', { action: 'demote', nodeId, targetId })).code]).toEqual([where, 'not_simple']);
        }
        const begun = await agent.ok('batch', { action: 'begin', summary: 'File it' });
        const placed = await agent.ok('place', { placements: [{ thoughtId: captured.thoughtId, how: 'part', nodeId: f.items.fenderRopes }] });
        expect(placed).toMatchObject({ resolved: 'part', batchId: begun.batchId });
        await agent.ok('batch', { action: 'end' });
        expect([where, rows()]).toEqual([where, before]);
        const read = await agent.ok('get_node', { id: f.items.fenderRopes });
        expect(read.node.body).toMatch(new RegExp(`splice the ends \\(${where}\\)$`));
        expect(read.steps).toEqual([{ id: step, title: 'Measure the old ones', done: false }]);
        expect(read.attachments).toMatchObject([{ filename: 'receipt.pdf' }]);
      }
    } finally {
      await copy.close();
    }
  });
});

describe('structure', () => {
  test('create with children, edit, move, reshape, archive, links', async () => {
    const { f } = s.atlas;
    const area = await s.agent.ok('create', { kind: 'area', title: 'Bike', areaKind: 'asset', children: ['Repairs', 'Rides'] });
    expect(area.children.map((child: Node) => child.title)).toEqual(['Repairs', 'Rides']);
    const repairs = area.children[0].id;
    const item = await s.agent.ok('create', { kind: 'item', title: 'True the wheel', parentId: repairs });

    const edited = await s.agent.ok('edit', { nodeId: item.created.id, title: 'True the rear wheel', body: 'Spoke key in the drawer', fields: { cost: 0 } });
    expect(edited.edited.title).toBe('True the rear wheel');
    await s.agent.ok('edit', { nodeId: item.created.id, fields: { shop: 'none' } });
    const detail = await s.agent.ok('get_node', { id: item.created.id });
    expect(detail.node.fields).toEqual({ cost: 0, shop: 'none' });
    expect((await s.agent.ok('edit', { nodeId: item.created.id, itemType: 'idea' })).edited.type).toBe('idea');
    expect((await s.agent.ok('edit', { nodeId: repairs, isProject: true })).edited.project).toBe(true);

    const moved = await s.agent.ok('move', {
      moves: [
        { nodeId: f.items.fenderRopes, parentId: repairs },
        { nodeId: f.items.refreshVarnish, place: 'start' },
        { nodeId: f.items.walnutLoaf, parentId: f.areas.boat },
      ],
    });
    expect(moved).toMatchObject({ ok: 2, failed: 1 });
    expect(moved.results[0].moved.address).toBe('Bike › Repairs');
    expect(moved.results[2].error.code).toBeTruthy();

    const promoted = await s.agent.ok('reshape', { action: 'promote', nodeId: f.items.refreshVarnish });
    expect(promoted.topic).toMatchObject({ kind: 'topic', title: 'Varnish refresh' });
    const demoted = await s.agent.ok('reshape', { action: 'demote', nodeId: promoted.topic.id, targetId: f.topics.boatUpkeep });
    expect(demoted.item.kind).toBe('item');

    const copy = await s.agent.ok('create', { kind: 'item', title: 'Fender ropes again', parentId: repairs });
    const merged = await s.agent.ok('reshape', { action: 'merge', nodeId: copy.created.id, targetId: f.items.fenderRopes });
    expect(merged.survivor.id).toBe(f.items.fenderRopes);

    const archived = await s.agent.ok('archive', { nodeIds: [f.items.walnutLoaf] });
    expect(archived.node.archived).toBe(true);
    expect((await s.agent.ok('archive', { nodeIds: [f.items.walnutLoaf], restore: true })).node.archived).toBeUndefined();

    const history = await s.agent.ok('get_node', { id: f.items.walnutLoaf, history: 2 });
    expect(history.history.recent[0]).toMatchObject({ actor: 'agent:claude-code', device: 'laptop', op: 'node.restore' });

    const url = await s.agent.ok('link', { action: 'add', nodeId: f.items.fenderRopes, to: 'https://example.test/fenders' });
    expect(url.link).toMatchObject({ to: 'url', ref: 'https://example.test/fenders' });
    const related = await s.agent.ok('link', { action: 'related', nodeId: f.items.fenderRopes, to: f.items.plumber });
    expect(related.links).toHaveLength(2);
    expect((await s.agent.ok('link', { action: 'remove', linkId: url.link.id })).removed).toBe(url.link.id);
  });

  test('promoting a topic moves every item, unchanged, into one General topic of the new area', async () => {
    const { f } = s.atlas;
    const topic = await s.agent.ok('create', { kind: 'topic', title: 'Garden', parentId: f.areas.boat, children: ['Mulch', 'Prune', 'Seeds'] });
    const [mulch, prune] = topic.children.map((child: Node) => child.id);
    for (const line of ['Sharpen shears', 'Cut back roses']) addStep(s.atlas.db, { actor: 'user' }, { itemId: prune, title: line });

    const promoted = await s.agent.ok('reshape', { action: 'promote', nodeId: topic.created.id });
    expect(promoted.area).toMatchObject({ id: topic.created.id, kind: 'area', title: 'Garden', areaState: 'current' });
    expect(promoted.general).toMatchObject({ title: 'General' });
    expect(promoted.itemsMoved).toBe(3);
    expect(promoted.note).toBe('All 3 items moved, unchanged, into "General", the new area\'s only topic.');
    const { tools } = await s.agent.client.listTools();
    expect(tools.find((tool) => tool.name === 'reshape')?.description).toMatch(/topic→area \(its items move, unchanged, into a new topic "General"/);

    const tree = await s.agent.ok('tree', { areaId: topic.created.id });
    expect(tree.topics.map((entry: Node) => entry.title)).toEqual(['General']);
    expect(tree.topics[0].items.items.map((item: Node) => [item.title, item['steps']])).toEqual([
      ['Mulch', undefined],
      ['Prune', '0/2'],
      ['Seeds', undefined],
    ]);
    expect((await s.agent.ok('get_node', { id: mulch })).node.address).toBe('Garden › General');

    const empty = await s.agent.ok('create', { kind: 'topic', title: 'Empty', parentId: f.areas.boat });
    const bare = await s.agent.ok('reshape', { action: 'promote', nodeId: empty.created.id });
    expect([bare.general, bare.itemsMoved, bare.note]).toEqual([null, 0, 'The topic held no items, so the new area has no topics.']);
  });

  test('edit changes only the field keys sent, and null deletes a key', async () => {
    const nodeId = s.atlas.f.items.plumber;
    const fields = async () => (await s.agent.ok('get_node', { id: nodeId })).node.fields;
    await s.agent.ok('edit', { nodeId, fields: { cost: 0, shop: 'none' } });
    await s.agent.ok('edit', { nodeId, fields: { cost: null, color: 'blue' } });
    expect(await fields()).toEqual({ shop: 'none', color: 'blue' });
    // Naming the type it already has changes nothing about how fields merge.
    await s.agent.ok('edit', { nodeId, itemType: 'idea' });
    await s.agent.ok('edit', { nodeId, fields: { shop: 'none', color: 'blue' } });
    await s.agent.ok('edit', { nodeId, itemType: 'idea', fields: { color: null } });
    expect(await fields()).toEqual({ shop: 'none' });
    // A new type keeps the fields there are, too.
    await s.agent.ok('edit', { nodeId, itemType: 'task', fields: { cost: 5, color: null } });
    expect(await fields()).toEqual({ shop: 'none', cost: 5 });
  });

  test('an area is current or reference, and archiving it is separate: archive and restore keep its state', async () => {
    const { f } = s.atlas;
    expect((await s.agent.ok('edit', { nodeId: f.areas.house, areaState: 'reference' })).edited.areaState).toBe('reference');
    expect((await s.agent.call('edit', { nodeId: f.areas.house, areaState: 'archive' })).code).toBe('invalid_input');

    const archived = await s.agent.ok('archive', { nodeIds: [f.areas.house] });
    expect(archived.node).toMatchObject({ kind: 'area', areaState: 'reference', archived: true });
    const hidden = await s.agent.ok('overview');
    expect(hidden.areas.map((area: Node) => area.id)).not.toContain(f.areas.house);
    expect(hidden.archivedAreas).toBe(1);
    const all = await s.agent.ok('overview', { includeArchived: true });
    const states = Object.fromEntries(all.areas.map((area: Node) => [area.title, [area['areaState'], area['archived'] ?? false]]));
    expect(states).toMatchObject({ Boat: ['current', false], House: ['reference', true] });
    expect((await s.agent.ok('tree', { areaId: f.areas.house })).area).toMatchObject({ areaState: 'reference', archived: true });

    // A restore option for the state is gone: the key is dropped, the tool sends {}, and the area comes back as it was.
    const restored = await s.agent.ok('archive', { nodeIds: [f.areas.house], restore: true, areaState: 'current' });
    expect(restored.node.areaState).toBe('reference');
    expect(restored.node.archived).toBeUndefined();
    const restore = events(s.atlas).filter((event) => event.op === 'node.restore' && event.entityId === f.areas.house);
    expect(restore.at(-1)).toMatchObject({ actor: 'agent:claude-code', device: { name: 'laptop' } });
  });

  test('no tool, description, or the instructions offers archive as an area state', async () => {
    const { tools } = await s.agent.client.listTools();
    const states: unknown[] = [];
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value !== null && typeof value === 'object') {
        for (const [key, inner] of Object.entries(value)) {
          if (key === 'areaState') states.push((inner as { enum?: unknown }).enum);
          walk(inner);
        }
      }
    };
    for (const tool of tools) walk(tool.inputSchema);
    expect(states).toEqual([['current', 'reference']]);
    expect(Object.keys(tools.find((tool) => tool.name === 'archive')?.inputSchema.properties ?? {}).sort()).toEqual(['nodeIds', 'restore']);
    const text = JSON.stringify(tools) + (s.agent.client.getInstructions() ?? '');
    expect(text).toMatch(/current or reference/);
    expect(text).not.toMatch(/state[^.]{0,40}archive|archive[^.]{0,20}state:|'archive'.{0,10}state/i);
    expect(tools.find((tool) => tool.name === 'edit')?.description).toMatch(/To archive an area, use archive/);
  });
});

describe('scheduling', () => {
  test('friendly windows, deadlines, and clearing', async () => {
    const { f } = s.atlas;
    const week = await s.agent.ok('schedule', { nodeIds: [f.items.plumber], window: 'next_week' });
    const monday = addDays(mondayOf(await today()), 7);
    expect(week.node.window).toEqual({ kind: 'week', start: monday, end: addDays(monday, 6) });
    const month = await s.agent.ok('schedule', { nodeIds: [f.items.plumber], window: '2025-09', deadline: '2025-09-15' });
    expect(month.node).toMatchObject({ window: { kind: 'month', start: '2025-09-01' }, deadline: '2025-09-15' });
    const day = await s.agent.ok('schedule', { nodeIds: [f.items.plumber], window: '2025-08-05' });
    expect(day.node.window.kind).toBe('day');
    const period = await s.agent.ok('schedule', { nodeIds: [f.items.plumber, f.items.fenderRopes], window: 'Autumn 2025' });
    expect(period.results.map((result: { node: Node }) => (result.node['window'] as { periodId: string }).periodId)).toEqual([f.periods.autumn, f.periods.autumn]);
    const someday = await s.agent.ok('schedule', { nodeIds: [f.items.plumber], window: 'someday' });
    expect(someday.node.window.kind).toBe('someday');
    const cleared = await s.agent.ok('schedule', { nodeIds: [f.items.plumber], window: null, deadline: null });
    expect(cleared.node.window).toBeUndefined();
    expect(cleared.node.deadline).toBeUndefined();
    const bad = await s.agent.call('schedule', { nodeIds: [f.items.plumber], window: '2025-08-01..2025-08-20' });
    expect(bad.code).toBe('invalid_input');
  });

  test('a relative window: the days before a dated node, by title or id', async () => {
    const { f } = s.atlas;
    const byTitle = await s.agent.ok('schedule', { nodeIds: [f.items.mendMarionette], window: '3 weeks before Lampfest' });
    expect(byTitle.node.window).toEqual({ kind: 'relative', start: '2025-08-30', end: '2025-09-19', before: f.items.lampfest, days: 21 });
    const byId = await s.agent.ok('schedule', { nodeIds: [f.items.readCues], window: `10 days before ${f.items.lampfest}` });
    expect(byId.node.window).toMatchObject({ end: '2025-09-19', days: 10 });
    const detail = await s.agent.ok('get_node', { id: f.items.readCues });
    expect(detail.windowBefore.id).toBe(f.items.lampfest);
    const none = await s.agent.call('schedule', { nodeIds: [f.items.readCues], window: '2 days before Nothing Like This' });
    expect(none.code).toBe('invalid_input');
  });

  test('flags: deadlines and date items on the timeline and in whats_next', async () => {
    const { f } = s.atlas;
    const due = addDays(await today(), 3);
    await s.agent.ok('schedule', { nodeIds: [f.items.plumber], deadline: due });
    const next = await s.agent.ok('whats_next', { days: 14 });
    expect(next.today).toBe(await today());
    expect(next.flags.items).toContainEqual(expect.objectContaining({ kind: 'deadline', nodeId: f.items.plumber, date: due }));
    expect(next.deadlines.items.map((node: Node) => node.id)).toContain(f.items.plumber);
    const timeline = await s.agent.ok('timeline', { from: '2025-09-01', to: '2025-09-30' });
    expect(timeline.flags.items).toContainEqual(expect.objectContaining({ kind: 'date', nodeId: f.items.lampfest, date: '2025-09-20' }));
  });

  test("a routine's next due date: set with schedule, read with get_node, moved on by a log", async () => {
    const { f } = s.atlas;
    const day = await today();
    await s.agent.ok('edit', { nodeId: f.items.watering, fields: { rhythm: 'every-two-weeks' } });
    await s.agent.ok('schedule', { nodeIds: [f.items.watering], deadline: addDays(day, -1) });
    expect((await s.agent.ok('get_node', { id: f.items.watering })).node).toMatchObject({ type: 'routine', deadline: addDays(day, -1), overdue: true });
    const logged = String((await s.agent.ok('status', { action: 'log', nodeIds: [f.items.watering] })).logged);
    const after = await s.agent.ok('get_node', { id: f.items.watering });
    expect(after.node.deadline).toBe(addDays(logged.slice(0, 10), 14));
    expect(after.node.overdue).toBeUndefined();
  });

  test('a date that comes round every year: set with edit, shown by get_node, on the timeline each year', async () => {
    const { f } = s.atlas;
    await s.agent.ok('edit', { nodeId: f.items.lampfest, fields: { repeats: 'yearly' } });
    const { node } = await s.agent.ok('get_node', { id: f.items.lampfest });
    expect(node).toMatchObject({ date: '2025-09-20', yearly: true, fields: { date: '2025-09-20', repeats: 'yearly' } });
    expect(node.nextDate >= (await today())).toBe(true);
    const timeline = await s.agent.ok('timeline', { from: '2026-09-01', to: '2027-09-30' });
    expect(timeline.flags.items.filter((flag: { nodeId: string }) => flag.nodeId === f.items.lampfest).map((flag: { date: string }) => flag.date)).toEqual(['2026-09-20', '2027-09-20']);
    expect((await s.agent.call('edit', { nodeId: f.items.lampfest, fields: { repeats: 'monthly' } })).code).toBe('invalid_input');
    await s.agent.ok('edit', { nodeId: f.items.lampfest, fields: { repeats: null } });
    expect((await s.agent.ok('get_node', { id: f.items.lampfest })).node.yearly).toBeUndefined();
  });

  test('slips, status changes, Do next, and periods', async () => {
    const { f } = s.atlas;
    await s.agent.ok('schedule', { nodeIds: [f.items.plumber], window: addDays(await today(), -20) });
    const next = await s.agent.ok('whats_next');
    expect(next.slipped.items.map((node: Node) => node.id)).toContain(f.items.plumber);
    const slipped = await s.agent.ok('slip', { nodeId: f.items.plumber, decision: 'new_window', window: 'next_month' });
    const [year, month] = (await today()).split('-').map(Number) as [number, number];
    const nextMonth = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
    expect(slipped.node).toMatchObject({ window: { kind: 'month', start: nextMonth }, slips: 1 });

    expect((await s.agent.ok('status', { action: 'waiting', nodeIds: [f.items.plumber], waitingOn: 'the depot' })).node.waitingOn).toBe('the depot');
    expect((await s.agent.ok('whats_next')).waiting.items.map((node: Node) => node.id)).toContain(f.items.plumber);
    await s.agent.ok('schedule', { nodeIds: [f.items.fenderRopes], deadline: addDays(await today(), -2) });
    expect((await s.agent.ok('whats_next')).overdue.items.map((node: Node) => node.id)).toEqual([f.items.fenderRopes]);
    await s.agent.ok('schedule', { nodeIds: [f.items.fenderRopes], deadline: null });
    expect((await s.agent.ok('status', { action: 'reopen', nodeIds: [f.items.plumber] })).node.status).toBe('open');
    expect((await s.agent.ok('status', { action: 'done', nodeIds: [f.items.plumber] })).node.status).toBe('done');
    expect((await s.agent.ok('status', { action: 'again', nodeIds: [f.items.plumber] })).created.status).toBe('open');
    expect((await s.agent.ok('status', { action: 'log', nodeIds: [f.items.watering] })).logged).toBeTruthy();
    const refused = await s.agent.call('status', { action: 'done', nodeIds: [f.items.watering] });
    expect(refused.code).not.toBeNull();
    expect(refused.data.error.message.length).toBeGreaterThan(5);

    await s.agent.ok('do_next', { action: 'add', nodeId: f.items.fenderRopes });
    expect((await s.agent.ok('overview')).doNext.items.map((node: Node) => node.id)).toContain(f.items.fenderRopes);
    await s.agent.ok('do_next', { action: 'remove', nodeId: f.items.fenderRopes });

    const created = await s.agent.ok('periods', { action: 'create', title: 'Repair week', start: '2025-08-18', end: '2025-08-24' });
    await s.agent.ok('periods', { action: 'edit', period: 'Repair week', end: '2025-08-25' });
    await s.agent.ok('schedule', { nodeIds: [f.items.readCues], window: 'Summer tour 2025' });
    const carried = await s.agent.ok('periods', { action: 'carry', period: 'Summer tour 2025', to: created.period.id, nodeIds: [f.items.readCues] });
    expect(carried.carried.items.map((node: Node) => node.id)).toEqual([f.items.readCues]);
    const list = await s.agent.ok('periods', { action: 'list' });
    expect(list.periods.find((period: { title: string }) => period.title === 'Repair week')).toMatchObject({ end: '2025-08-25' });
    await s.agent.ok('periods', { action: 'archive', period: 'Repair week' });
    expect((await s.agent.ok('periods', { action: 'restore', period: 'Repair week' })).period).toMatchObject({ id: created.period.id });
    expect((await s.agent.ok('periods', { action: 'list' })).periods.map((period: { id: string }) => period.id)).toContain(created.period.id);
  });
});

describe('lists', () => {
  test('manual and rule lists, and period lists with inherited entries', async () => {
    const { f } = s.atlas;
    const made = await s.agent.ok('list_edit', { action: 'create', title: 'Errands', nodeIds: [f.items.fenderRopes] });
    await s.agent.ok('list_edit', { action: 'add', listId: made.list.id, nodeIds: [f.items.refreshVarnish, f.items.plumber] });
    await s.agent.ok('list_edit', { action: 'remove', listId: made.list.id, nodeIds: [f.items.plumber] });
    const read = await s.agent.ok('lists', { listId: made.list.id });
    expect(read.entries.items.map((node: Node) => node.id)).toEqual([f.items.fenderRopes, f.items.refreshVarnish]);
    const rule = await s.agent.ok('list_edit', { action: 'create', title: 'Ideas', rule: { itemType: 'idea' } });
    expect(rule.list.kind).toBe('rule');

    await s.agent.ok('schedule', { nodeIds: [f.topics.stageBuild], window: 'Summer tour 2025' });
    const all = await s.agent.ok('lists');
    const tour = all.lists.find((list: { title: string }) => list.title === 'Summer tour 2025');
    const period = await s.agent.ok('lists', { listId: tour.id });
    expect(period.entries.items).toContainEqual(expect.objectContaining({ id: f.items.hangCurtain, inherited: true, inheritedFrom: f.topics.stageBuild }));
  });
});

describe('batches', () => {
  test('begin, change, end with a summary, show, and undo', async () => {
    const { f } = s.atlas;
    const begun = await s.agent.ok('batch', { action: 'begin', summary: 'Tidy the boat area' });
    const renamed = await s.agent.ok('edit', { nodeId: f.items.refreshVarnish, title: 'Varnish and brush change' });
    expect(renamed.batchId).toBe(begun.batchId);
    await s.agent.ok('schedule', { nodeIds: [f.items.refreshVarnish], window: 'this_week' });
    const ended = await s.agent.ok('batch', { action: 'end' });
    expect(ended).toMatchObject({ batchId: begun.batchId, summary: 'Tidy the boat area', actor: 'agent:claude-code', operations: 2 });
    expect(ended.byOperation).toMatchObject({ 'node.rename': 1 });
    expect(ended.nodes.items.map((node: Node) => node.id)).toEqual([f.items.refreshVarnish]);

    const shown = await s.agent.ok('batch', { action: 'show', batchId: begun.batchId });
    expect(shown.operations).toBe(2);
    const undone = await s.agent.ok('batch', { action: 'undo', batchId: begun.batchId });
    expect(undone.undone).toBe(true);
    const detail = await s.agent.ok('get_node', { id: f.items.refreshVarnish });
    expect(detail.node.title).toBe('Varnish refresh');
    expect(detail.node.window).toBeUndefined();
    const listed = await s.agent.ok('batch', { action: 'list' });
    expect(listed.batches[0]).toMatchObject({ batchId: begun.batchId, undoneAt: expect.any(String) });
  });

  test('a change with no batch opens an automatic one, which closes after a quiet spell', async () => {
    const { f } = s.atlas;
    const first = await s.agent.ok('edit', { nodeId: f.items.plumber, title: 'Book the plumber soon' });
    expect(first.batchNote).toMatch(/automatic/);
    const second = await s.agent.ok('edit', { nodeId: f.items.watering, title: 'Watering, weekly' });
    expect(second.batchId).toBe(first.batchId);
    expect(second.batchNote).toBeUndefined();
    s.advance(3 * 60_000);
    const third = await s.agent.ok('edit', { nodeId: f.items.watering, title: 'Watering' });
    expect(third.batchId).not.toBe(first.batchId);
    const batches = events(s.atlas).filter((event) => event.op === 'node.rename').map((event) => event.batchId);
    expect(batches).toEqual([first.batchId, first.batchId, third.batchId]);
  });

  test('a batch whose promote removed rows keeps taking changes, reads back, and undoes', async () => {
    const { db, f } = s.atlas;
    // Steps from before they were withdrawn: promoting their item removes the step rows and makes items of them.
    for (const title of ['Buy varnish', 'Buy a brush']) addStep(db, { actor: 'user' }, { itemId: f.items.refreshVarnish, title });
    const before = db.prepare('SELECT * FROM steps ORDER BY position').all();
    const begun = await s.agent.ok('batch', { action: 'begin', summary: 'Make the varnish a topic' });
    const promoted = await s.agent.ok('reshape', { action: 'promote', nodeId: f.items.refreshVarnish });
    expect(promoted.batchId).toBe(begun.batchId);
    expect((await s.agent.ok('get_node', { id: f.items.refreshVarnish })).children.items.map((child: Node) => child.title)).toEqual(['Buy varnish', 'Buy a brush']);
    const renamed = await s.agent.ok('edit', { nodeId: f.items.refreshVarnish, title: 'Varnish the boat' });
    expect(renamed.batchId).toBe(begun.batchId);
    expect(renamed.batchNote).toBeUndefined();
    expect((await s.agent.ok('batch', { action: 'show', batchId: begun.batchId })).operations).toBe(2);
    expect((await s.agent.ok('batch', { action: 'undo', batchId: begun.batchId })).undone).toBe(true);
    expect(db.prepare('SELECT * FROM steps ORDER BY position').all()).toEqual(before);
  });

  test('a batch the owner undid sends the next change to a new automatic batch, and says so', async () => {
    const { f } = s.atlas;
    const begun = await s.agent.ok('batch', { action: 'begin', summary: 'Rename things' });
    await s.agent.ok('edit', { nodeId: f.items.plumber, title: 'Plumber' });
    await s.atlas.user('POST', `/batches/${begun.batchId}/undo`);
    const next = await s.agent.ok('edit', { nodeId: f.items.watering, title: 'Watering, weekly' });
    expect(next.batchId).not.toBe(begun.batchId);
    expect(next.batchNote).toMatch(/undone by the owner/);
  });

  test('a failed change in an automatic batch leaves nothing open', async () => {
    const failed = await s.agent.call('edit', { nodeId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ', title: 'x' });
    expect(failed.code).toBe('not_found');
    expect((await s.agent.ok('overview')).batch).toBeNull();
  });

  test("an agent undoes only its own batches", async () => {
    const other = await connectAgent(s.tools, 'Other Bot');
    try {
      const begun = await other.ok('batch', { action: 'begin', summary: 'Other work' });
      await other.ok('edit', { nodeId: s.atlas.f.items.plumber, title: 'Plumber' });
      const refused = await s.agent.call('batch', { action: 'undo', batchId: begun.batchId });
      expect(refused.code).toBe('forbidden');
      expect(refused.data.error.message).toBe(
        `Batch ${begun.batchId} was made by agent:other-bot on this desktop. You can undo only batches made as agent:claude-code from this desktop ("laptop"). Only the owner can undo it, in Atlas.`,
      );
      expect((await s.agent.ok('batch', { action: 'list' })).batches).toEqual([]);
    } finally {
      await other.close();
    }
  });

  test('the same agent name on two desktops is two writers: each lists and undoes only its own batches', async () => {
    const { f } = s.atlas;
    // A second desktop with its own token and its own agent tools, both in front of the same server.
    const studioToken = createDevice(s.atlas.db, { actor: 'system' }, { name: 'studio', kind: 'desktop' }).token;
    const studioTools = await startAgentTools({ serverUrl: s.atlas.url, token: studioToken, secret: SECRET, port: 0 });
    const studio = await connectAgent(studioTools, 'Claude Code');
    try {
      const fromLaptop = await s.agent.ok('batch', { action: 'begin', summary: 'Rename the plumber' });
      await s.agent.ok('edit', { nodeId: f.items.plumber, title: 'Plumber, new valve' });
      await s.agent.ok('batch', { action: 'end' });
      const fromStudio = await studio.ok('batch', { action: 'begin', summary: 'Rename the watering' });
      await studio.ok('edit', { nodeId: f.items.watering, title: 'Watering, Sundays' });
      const ended = await studio.ok('batch', { action: 'end' });
      expect(ended).toMatchObject({ actor: 'agent:claude-code', device: 'studio' });

      // Both record the same actor; only the device differs.
      const recorded = await s.atlas.user<Batch[]>('GET', '/batches');
      const writers = Object.fromEntries(recorded.map((batch) => [batch.id, [batch.actor, batch.device?.name]]));
      expect(writers[fromLaptop.batchId]).toEqual(['agent:claude-code', 'laptop']);
      expect(writers[fromStudio.batchId]).toEqual(['agent:claude-code', 'studio']);

      const summaries = async (agent: typeof studio): Promise<string[]> =>
        (await agent.ok('batch', { action: 'list' })).batches.map((batch: { summary: string }) => batch.summary);
      expect(await summaries(s.agent)).toEqual(['Rename the plumber']);
      expect(await summaries(studio)).toEqual(['Rename the watering']);

      // show reads any visible batch and names the device it came from.
      expect(await studio.ok('batch', { action: 'show', batchId: fromLaptop.batchId })).toMatchObject({ actor: 'agent:claude-code', device: 'laptop' });

      const refused = await studio.call('batch', { action: 'undo', batchId: fromLaptop.batchId });
      expect(refused.code).toBe('forbidden');
      expect(refused.data.error.message).toBe(
        `Batch ${fromLaptop.batchId} was made by agent:claude-code on the device "laptop". You can undo only batches made as agent:claude-code from this desktop ("studio"). Only the owner can undo it, in Atlas.`,
      );
      expect((await studio.ok('get_node', { id: f.items.plumber })).node.title).toBe('Plumber, new valve');
      const history = (await studio.ok('get_node', { id: f.items.watering, history: 1 })).history.recent;
      expect(history[0]).toMatchObject({ actor: 'agent:claude-code', device: 'studio', op: 'node.rename', batchId: fromStudio.batchId });

      // Each undoes its own.
      expect((await s.agent.ok('batch', { action: 'undo', batchId: fromLaptop.batchId })).undone).toBe(true);
      expect((await studio.ok('batch', { action: 'undo', batchId: fromStudio.batchId })).undone).toBe(true);
      expect((await s.agent.ok('get_node', { id: f.items.plumber })).node.title).toBe('Book the plumber');
    } finally {
      await studio.close();
      await studioTools.close();
    }
  });
});

describe('ids in request paths', () => {
  test('the path builder refuses an empty, `.`, or `..` segment and encodes the rest', () => {
    for (const part of ['', '.', '..']) expect(() => path('nodes', part)).toThrow(AtlasError);
    expect(path('nodes', 'a/b')).toBe('/nodes/a%2Fb');
  });

  test('a captured thought records the device whose token sent it; the tool sends no device of its own', async () => {
    await s.agent.ok('capture', { thoughts: [{ text: 'check the oar balance' }] });
    const created = events(s.atlas).filter((event) => event.entity === 'thoughts' && event.after?.['text'] === 'check the oar balance');
    expect(created.map((event) => event.after?.['device'])).toEqual(['laptop']);
  });
});

describe('privacy comes from the server', () => {
  test('a node marked none is invisible to the agent and cannot be changed', async () => {
    const { f } = s.atlas;
    await s.atlas.user('PATCH', `/nodes/${f.areas.boat}`, { privacy: 'none' });

    const view = await s.agent.ok('overview');
    expect(view.areas.map((area: Node) => area.title)).not.toContain('Boat');
    // A hidden node answers exactly as a node that does not exist.
    const unknown = await s.agent.call('get_node', { id: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' });
    const hidden = await s.agent.call('get_node', { id: f.items.refreshVarnish });
    expect([hidden.code, hidden.data.error.message.replace(f.items.refreshVarnish, 'ID')]).toEqual([
      unknown.code,
      unknown.data.error.message.replace('01ZZZZZZZZZZZZZZZZZZZZZZZZ', 'ID'),
    ]);
    expect(hidden.code).toBe('not_found');
    expect((await s.agent.call('tree', { areaId: f.areas.boat })).code).toBe('not_found');
    expect((await s.agent.ok('search', { query: 'varnish' })).total).toBe(0);
    expect((await s.agent.call('edit', { nodeId: f.items.refreshVarnish, title: 'Changed' })).code).toBe('not_found');
    expect((await s.agent.call('archive', { nodeIds: [f.items.refreshVarnish] })).code).toBe('not_found');
    expect((await s.agent.call('schedule', { nodeIds: [f.items.refreshVarnish], window: 'today' })).code).toBe('not_found');
    const placed = await s.agent.call('capture', { thoughts: [{ text: 'spare oars', place: { how: 'new', parentId: f.topics.boatUpkeep } }] });
    expect(placed.code).toBe('not_found');
    const matches = await s.agent.ok('match', { text: 'varnish refresh' });
    expect(matches.matches.map((match: Node) => match.id)).not.toContain(f.items.refreshVarnish);

    const owner = await s.atlas.user<{ node: { title: string } }>('GET', `/nodes/${f.items.refreshVarnish}`);
    expect(owner.node.title).toBe('Varnish refresh');
  });

  test('edit refuses unknown fields such as privacy', async () => {
    const result = await s.agent.call('edit', { nodeId: s.atlas.f.items.plumber, privacy: 'any' });
    // Unknown keys are dropped by the schema, so nothing is left to change.
    expect(result.code).toBe('invalid_input');
  });
});

describe('settings and errors', () => {
  test('reads settings and sets the time zone', async () => {
    expect((await s.agent.ok('settings')).settings).toHaveProperty('do_next_limit');
    const set = await s.agent.ok('settings', { timezone: 'Europe/Berlin' });
    expect(set.settings.timezone).toBe('Europe/Berlin');
    expect((await s.agent.ok('overview')).timezone).toBe('Europe/Berlin');
    expect((await s.agent.call('settings', { timezone: 'Mars/Olympus' })).code).toBe('invalid_input');
  });

  test("schema failures and server errors keep a code and the server's message", async () => {
    const schema = await s.agent.call('schedule', { nodeIds: [] });
    expect(schema.code).toBe('invalid_input');
    const malformed = await s.agent.call('get_node', { id: 'nothing-here' });
    expect(malformed.code).toBe('invalid_input');
    const missing = await s.agent.call('get_node', { id: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' });
    expect(missing.code).toBe('not_found');
    expect(missing.data.error.message).toBeTruthy();
  });

  test('a server that went away is a clear tool error, without the token', async () => {
    await s.atlas.app.close();
    const result = await s.agent.call('overview');
    expect(result.code).toBe('unreachable');
    expect(result.data.error.message).toMatch(/Cannot reach the Atlas server/);
    expect(result.text).not.toContain(s.atlas.desktop);
  });
});

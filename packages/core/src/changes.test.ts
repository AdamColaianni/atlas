import { describe, expect, test } from 'vitest';
import { captureThought, resolveAsNew } from './capture.js';
import { listChangesBetween } from './changes.js';
import { markDone, reopen } from './doing.js';
import { startBatch } from './events.js';
import { buildFixture, buildHiddenWorld, ruleCode } from './fixtures.js';
import { promoteTopic } from './levels.js';
import { addStep } from './made-before.js';
import { setSetting } from './settings.js';
import { setWindow } from './time.js';
import { archiveNode, createItem, createTopic, editNode, mergeNodes, promoteItem, renameNode, trashNode } from './tree.js';
import { undoBatch, undoOperation } from './undo.js';

/** Sunday the 20th: the week before it is the range most tests read. */
const NOW = { now: new Date('2025-07-20T15:00:00Z') };
const WEEK = { from: '2025-07-13', to: '2025-07-19' };
/** Before the fixture's own day (the 19th), so the fixture's rows stay out. */
const EARLY = { from: '2025-07-13', to: '2025-07-18' };

const titles = (rows: readonly { node: { title: string } }[]): string[] => rows.map((row) => row.node.title);

describe('what changed between two dates', () => {
  test('added: nodes made in the range that are still there, newest first, each with its address and when', () => {
    const f = buildFixture();
    const oars = createItem(f.db, f.at('2025-07-15T10:00:00Z'), { topicId: f.topics.boatUpkeep, title: 'Sand the oars' });
    createTopic(f.db, f.at('2025-07-16T09:00:00Z'), { areaId: f.areas.boat, title: 'Paperwork' });
    const { thought } = captureThought(f.db, f.at('2025-07-17T08:00:00Z'), { text: 'renew the mooring', matchLimit: 0 });
    resolveAsNew(f.db, f.at('2025-07-17T08:05:00Z'), { thoughtId: thought.id, as: { kind: 'item', topicId: f.topics.boatUpkeep } });
    const gone = createItem(f.db, f.at('2025-07-16T12:00:00Z'), { topicId: f.topics.boatUpkeep, title: 'Old idea' });
    trashNode(f.db, f.at('2025-07-16T12:30:00Z'), { nodeId: gone.id });
    const twin = createItem(f.db, f.at('2025-07-16T13:00:00Z'), { topicId: f.topics.boatUpkeep, title: 'Oar sanding' });
    mergeNodes(f.db, f.at('2025-07-16T13:30:00Z'), { loserId: twin.id, survivorId: oars.id });
    createItem(f.db, f.at('2025-07-12T23:59:59Z'), { topicId: f.topics.boatUpkeep, title: 'Before the range' });

    const changes = listChangesBetween(f.db, EARLY, NOW);
    expect(changes).toMatchObject({ from: '2025-07-13', to: '2025-07-18', today: '2025-07-20', timeZone: 'UTC' });
    expect(titles(changes.added)).toEqual(['renew the mooring', 'Paperwork', 'Sand the oars']);
    expect(changes.added[2]).toMatchObject({
      node: { id: oars.id, address: 'Boat › Upkeep › Sand the oars' },
      at: '2025-07-15T10:00:00.000Z',
      date: '2025-07-15',
      actor: 'user',
      device: null,
      thisDevice: false,
      batchId: null,
    });
    // The fixture's own rows were made on the 19th.
    expect(titles(listChangesBetween(f.db, WEEK, NOW).added)).toContain('Varnish refresh');
    // A row is the node as it is now: renamed since, it shows the new title and no old one.
    renameNode(f.db, f.ctx, { nodeId: oars.id, title: 'Swap the oars' });
    expect(JSON.stringify(listChangesBetween(f.db, EARLY, NOW))).not.toContain('Sand the oars');
    expect(titles(listChangesBetween(f.db, EARLY, NOW).added)).toContain('Swap the oars');
  });

  test('added: a change of level and an undo are not new things', () => {
    const f = buildFixture();
    const at = f.at('2025-07-15T10:00:00Z');
    const item = createItem(f.db, f.at('2025-07-10T10:00:00Z'), { topicId: f.topics.boatUpkeep, title: 'Winter prep' });
    addStep(f.db, f.at('2025-07-10T10:01:00Z'), { itemId: item.id, title: 'Check the bailer' });
    promoteItem(f.db, at, { itemId: item.id });
    const spare = createTopic(f.db, f.at('2025-07-10T11:00:00Z'), { areaId: f.areas.boat, title: 'Spare parts' });
    promoteTopic(f.db, at, { topicId: spare.id });
    const trashed = createItem(f.db, f.at('2025-07-10T12:00:00Z'), { topicId: f.topics.boatUpkeep, title: 'Put back by an undo' });
    const opId = '0000000000000000000000TRSH';
    trashNode(f.db, { ...at, opId }, { nodeId: trashed.id });
    undoOperation(f.db, f.at('2025-07-15T11:00:00Z'), opId);
    expect(listChangesBetween(f.db, EARLY, NOW).added).toEqual([]);
  });

  test('finished: what was marked done in the range and still is, once each, at the latest time', () => {
    const f = buildFixture();
    markDone(f.db, f.at('2025-07-15T10:00:00Z'), { nodeId: f.items.refreshVarnish });
    reopen(f.db, f.at('2025-07-15T11:00:00Z'), { nodeId: f.items.refreshVarnish });
    markDone(f.db, f.at('2025-07-17T10:00:00Z'), { nodeId: f.items.refreshVarnish });
    markDone(f.db, f.at('2025-07-16T10:00:00Z'), { nodeId: f.items.plumber });
    markDone(f.db, f.at('2025-07-16T11:00:00Z'), { nodeId: f.items.fenderRopes });
    reopen(f.db, f.at('2025-07-16T12:00:00Z'), { nodeId: f.items.fenderRopes });
    markDone(f.db, f.at('2025-07-12T10:00:00Z'), { nodeId: f.items.hangCurtain });
    markDone(f.db, f.at('2025-07-18T10:00:00Z'), { nodeId: f.topics.stageBuild });
    const finished = listChangesBetween(f.db, EARLY, NOW).finished;
    expect(finished.map((row) => [row.node.title, row.date])).toEqual([
      ['Folding stage build', '2025-07-18'],
      ['Varnish refresh', '2025-07-17'],
      ['Book the plumber', '2025-07-16'],
    ]);
    expect(finished[1]).toMatchObject({ at: '2025-07-17T10:00:00.000Z', node: { status: 'done', address: 'Boat › Upkeep › Varnish refresh' } });
    trashNode(f.db, f.ctx, { nodeId: f.items.plumber });
    expect(titles(listChangesBetween(f.db, EARLY, NOW).finished)).toEqual(['Folding stage build', 'Varnish refresh']);
  });

  test('finished: a finish counts only while it stands, so one reopened and finished again is listed at the later time alone', () => {
    const f = buildFixture();
    const undo = '0000000000000000000000REPN';
    // Finished in the range, reopened, and finished again after it: the week it was first finished in no longer lists it.
    markDone(f.db, f.at('2025-07-15T10:00:00Z'), { nodeId: f.items.refreshVarnish });
    reopen(f.db, f.at('2025-07-16T10:00:00Z'), { nodeId: f.items.refreshVarnish });
    markDone(f.db, f.at('2025-07-19T10:00:00Z'), { nodeId: f.items.refreshVarnish });
    // Reopened only after the range: the same.
    markDone(f.db, f.at('2025-07-15T11:00:00Z'), { nodeId: f.items.plumber });
    reopen(f.db, f.at('2025-07-19T11:00:00Z'), { nodeId: f.items.plumber });
    markDone(f.db, f.at('2025-07-20T11:00:00Z'), { nodeId: f.items.plumber });
    // The reopening was undone: finished again at the time of the undo.
    markDone(f.db, f.at('2025-07-10T10:00:00Z'), { nodeId: f.items.hangCurtain });
    reopen(f.db, { ...f.at('2025-07-14T10:00:00Z'), opId: undo }, { nodeId: f.items.hangCurtain });
    undoOperation(f.db, f.at('2025-07-17T10:00:00Z'), undo);
    // Finished once in the range and renamed since: it stands.
    markDone(f.db, f.at('2025-07-14T10:00:00Z'), { nodeId: f.items.fenderRopes });
    renameNode(f.db, f.at('2025-07-19T12:00:00Z'), { nodeId: f.items.fenderRopes, title: 'New fenders' });

    const finished = (from: string, to: string) => listChangesBetween(f.db, { from, to }, NOW).finished.map((row) => [row.node.title, row.date]);
    expect(finished('2025-07-13', '2025-07-18')).toEqual([
      ['Hang the new curtain', '2025-07-17'],
      ['New fenders', '2025-07-14'],
    ]);
    expect(finished('2025-07-19', '2025-07-20')).toEqual([
      ['Book the plumber', '2025-07-20'],
      ['Varnish refresh', '2025-07-19'],
    ]);
    // Each is in one week only, whichever week is asked for.
    expect(finished('2025-07-01', '2025-07-12')).toEqual([]);
  });

  test('slipped: open things whose own window ended in the range and before today', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'day', date: '2025-07-16' } });
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'day', date: '2025-07-14' } });
    setWindow(f.db, f.ctx, { nodeId: f.items.fenderRopes, window: { kind: 'day', date: '2025-07-12' } });
    setWindow(f.db, f.ctx, { nodeId: f.items.mendMarionette, window: { kind: 'day', date: '2025-07-20' } });
    setWindow(f.db, f.ctx, { nodeId: f.items.readCues, window: { kind: 'day', date: '2025-07-15' } });
    markDone(f.db, f.ctx, { nodeId: f.items.readCues });
    setWindow(f.db, f.ctx, { nodeId: f.items.hangCurtain, window: { kind: 'day', date: '2025-07-17' } });
    archiveNode(f.db, f.ctx, { nodeId: f.items.hangCurtain });
    const slipped = listChangesBetween(f.db, WEEK, NOW).slipped;
    expect(slipped.map((row) => [row.node.title, row.endedOn])).toEqual([
      ['Varnish refresh', '2025-07-16'],
      ['Book the plumber', '2025-07-14'],
    ]);
    // A window that ends today has not slipped yet, whatever the range says.
    const through = listChangesBetween(f.db, { from: '2025-07-13', to: '2025-07-31' }, NOW).slipped;
    expect(titles(through)).toEqual(['Varnish refresh', 'Book the plumber']);
    // A range wholly in the future holds none.
    expect(listChangesBetween(f.db, { from: '2025-07-21', to: '2025-07-27' }, NOW).slipped).toEqual([]);
  });

  test('agent batches: started by an agent in the range, with the undone ones marked', () => {
    const f = buildFixture();
    const tidy = startBatch(f.db, 'agent:claude', 'Tidy the boat list', new Date('2025-07-15T10:00:00Z'));
    renameNode(f.db, { actor: 'agent:claude', now: new Date('2025-07-15T10:00:01Z'), batchId: tidy.id }, { nodeId: f.items.refreshVarnish, title: 'Varnish and brush' });
    const sort = startBatch(f.db, 'agent:claude', 'Sort the reading', new Date('2025-07-16T10:00:00Z'));
    renameNode(f.db, { actor: 'agent:claude', now: new Date('2025-07-16T10:00:01Z'), batchId: sort.id }, { nodeId: f.items.readCues, title: 'Read the rules' });
    undoBatch(f.db, f.at('2025-07-16T11:00:00Z'), sort.id);
    startBatch(f.db, 'user', 'My own batch', new Date('2025-07-16T12:00:00Z'));
    startBatch(f.db, 'agent:claude', 'Before the range', new Date('2025-07-01T10:00:00Z'));
    const batches = listChangesBetween(f.db, EARLY, NOW).agentBatches;
    expect(batches.map((batch) => [batch.summary, batch.undoneAt !== null])).toEqual([
      ['Sort the reading', true],
      ['Tidy the boat list', false],
    ]);
    expect(batches[1]).toMatchObject({ id: tidy.id, actor: 'agent:claude', startedAt: '2025-07-15T10:00:00.000Z' });
  });

  test("days are the user's: an instant belongs to its date in the time zone in effect", () => {
    const f = buildFixture();
    // 12:30 UTC on the 15th is half past midnight on the 16th in Auckland.
    createItem(f.db, f.at('2025-07-15T12:30:00Z'), { topicId: f.topics.boatUpkeep, title: 'Late on the fifteenth' });
    markDone(f.db, f.at('2025-07-15T12:45:00Z'), { nodeId: f.items.refreshVarnish });
    startBatch(f.db, 'agent:claude', 'Night work', new Date('2025-07-15T12:50:00Z'));
    const day = (date: string) => listChangesBetween(f.db, { from: date, to: date }, NOW);
    expect(titles(day('2025-07-15').added)).toEqual(['Late on the fifteenth']);
    expect(day('2025-07-16').added).toEqual([]);
    setSetting(f.db, f.ctx, { key: 'timezone', value: 'Pacific/Auckland' });
    expect(day('2025-07-15')).toMatchObject({ added: [], finished: [], agentBatches: [] });
    const next = day('2025-07-16');
    expect(next.timeZone).toBe('Pacific/Auckland');
    expect(next.added.map((row) => [row.node.title, row.date])).toEqual([['Late on the fifteenth', '2025-07-16']]);
    expect(titles(next.finished)).toEqual(['Varnish refresh']);
    expect(next.agentBatches.map((batch) => batch.summary)).toEqual(['Night work']);
    // West of UTC the same instant stays on the 15th, and one just after midnight UTC falls back a day.
    setSetting(f.db, f.ctx, { key: 'timezone', value: 'America/Sao_Paulo' });
    createItem(f.db, f.at('2025-07-17T02:00:00Z'), { topicId: f.topics.boatUpkeep, title: 'Evening of the sixteenth' });
    expect(titles(day('2025-07-16').added)).toEqual(['Evening of the sixteenth']);
    expect(titles(day('2025-07-15').added)).toEqual(['Late on the fifteenth']);
  });

  test('the newest rows are kept when there are more than the limit', () => {
    const f = buildFixture();
    for (let i = 1; i <= 5; i++) createItem(f.db, f.at(`2025-07-15T10:0${i}:00Z`), { topicId: f.topics.boatUpkeep, title: `Made ${i}` });
    expect(titles(listChangesBetween(f.db, { ...EARLY, limit: 2 }, NOW).added)).toEqual(['Made 5', 'Made 4']);
  });

  test('every row can be reached, however many there are, and the totals say how many', () => {
    const f = buildFixture();
    const at = f.at('2025-07-15T10:00:00Z');
    const first = createItem(f.db, f.at('2025-07-15T09:00:00Z'), { topicId: f.topics.boatUpkeep, title: 'The first of them' });
    for (let i = 1; i <= 2004; i++) createItem(f.db, at, { topicId: f.topics.boatUpkeep, title: `Made ${i}` });
    const usual = listChangesBetween(f.db, EARLY, NOW);
    expect(usual.added).toHaveLength(500);
    expect(usual.totals).toEqual({ added: 2005, finished: 0, slipped: 0, agentBatches: 0 });
    const all = listChangesBetween(f.db, { ...EARLY, limit: 2005 }, NOW).added;
    expect(all).toHaveLength(2005);
    expect(all.at(-1)?.node.id).toBe(first.id);
  }, 30_000);

  test('the input is checked', () => {
    const f = buildFixture();
    expect(ruleCode(() => listChangesBetween(f.db, { from: '2025-07-19', to: '2025-07-13' }))).toBe('invalid_input');
    expect(ruleCode(() => listChangesBetween(f.db, { from: '2023-08-01', to: '2025-07-13' }))).toBe('invalid_input');
    expect(ruleCode(() => listChangesBetween(f.db, { from: 'last week', to: '2025-07-13' }))).toBe('invalid_input');
    expect(ruleCode(() => listChangesBetween(f.db, { ...WEEK, viewer: 'user' } as never))).toBe('invalid_input');
    expect(ruleCode(() => listChangesBetween(f.db, { ...WEEK, limit: 0 }))).toBe('invalid_input');
  });
});

describe('what changed, for an agent', () => {
  test('nothing hidden is in any list, and what is visible still is', () => {
    const f = buildFixture();
    const w = buildHiddenWorld(f, '2025-07-19');
    // Hidden things added, finished, and slipped in the range, and batches by an agent over them.
    const hiddenItem = createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: `${w.marker} new hidden item` });
    markDone(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'day', date: '2025-07-17' } });
    // Visible ones beside them.
    const shown = createItem(f.db, f.ctx, { topicId: f.topics.houseJobs, title: 'Book the gas test' });
    markDone(f.db, f.ctx, { nodeId: shown.id });
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'day', date: '2025-07-16' } });
    const openBatch = startBatch(f.db, 'agent:claude', 'Tidy the house jobs', f.ctx.now);
    renameNode(f.db, { actor: 'agent:claude', now: f.ctx.now, batchId: openBatch.id }, { nodeId: shown.id, title: 'Book a gas check' });
    // Made in the open, hidden since: no longer the agent's to read.
    const later = createItem(f.db, f.ctx, { topicId: f.topics.houseJobs, title: 'Ask about the papers' });
    const hiddenBatch = startBatch(f.db, 'agent:claude', 'Reword one thing', f.ctx.now);
    renameNode(f.db, { actor: 'agent:claude', now: f.ctx.now, batchId: hiddenBatch.id }, { nodeId: later.id, title: `${w.marker} hidden afterwards` });
    editNode(f.db, f.ctx, { nodeId: later.id, privacy: 'none' });

    const range = { from: '2025-07-01', to: '2025-07-31' };
    const user = listChangesBetween(f.db, range, NOW);
    expect(titles(user.added)).toEqual(expect.arrayContaining([`${w.marker} new hidden item`, `${w.marker} hidden afterwards`]));
    expect(titles(user.finished)).toContain(`${w.marker} Fender ropes`);
    expect(titles(user.slipped)).toContain(`${w.marker} Varnish refresh`);
    expect(user.agentBatches.map((batch) => batch.id)).toEqual(expect.arrayContaining([hiddenBatch.id, openBatch.id]));

    const agent = listChangesBetween(f.db, range, { ...NOW, viewer: 'agent' });
    const text = JSON.stringify(agent);
    expect(text).not.toContain(w.marker);
    expect(text).not.toContain(w.hiddenMonth);
    for (const id of [...Object.values(w.hidden).flat(), hiddenItem.id, hiddenBatch.id, later.id]) expect(text, id).not.toContain(id);
    expect(titles(agent.added)).toContain('Book a gas check');
    expect(titles(agent.finished)).toEqual(['Book a gas check']);
    expect(titles(agent.slipped)).toContain('Book the plumber');
    expect(agent.agentBatches.map((batch) => batch.id)).toEqual([openBatch.id]);
    // A window counted back from a hidden deadline is not a date the agent may read, so it cannot have slipped for it.
    expect(agent.slipped.map((row) => row.node.id)).not.toContain(w.anchored.ended);
    expect(user.slipped.map((row) => row.node.id)).toContain(w.anchored.ended);
    // The lists hold no fewer rows for the limit having been spent on hidden ones.
    const tight = listChangesBetween(f.db, { ...range, limit: 1 }, { ...NOW, viewer: 'agent' });
    expect(tight.added).toHaveLength(1);
    expect(tight.slipped).toHaveLength(1);
    // Nor do the totals count anything hidden.
    const counted = { added: agent.added.length, finished: 1, slipped: agent.slipped.length, agentBatches: 1 };
    expect(agent.totals).toEqual(counted);
    expect(tight.totals).toEqual(counted);
    expect(user.totals.added).toBeGreaterThan(counted.added);
  });
});

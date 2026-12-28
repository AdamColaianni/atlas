import { describe, expect, test } from 'vitest';
import { markDone, setWaiting } from './doing.js';
import { listEvents } from './events.js';
import { buildFixture, ruleCode, UNKNOWN_ID } from './fixtures.js';
import { addToDoNext, archiveList, restoreList } from './lists.js';
import { demoteTopic } from './made-before.js';
import { getDoNext, getList, getNode, getTimeline, listByType, listLists, listPeriods, listSlipped, timelineMonth, timelineMonthRange } from './queries.js';
import {
  archivePeriod,
  carryPeriod,
  clearDeadline,
  clearWindow,
  createPeriod,
  editPeriod,
  resolveSlip,
  restorePeriod,
  setDeadline,
  setWindow,
} from './time.js';
import { archiveNode, createItem, editNode, emptyTrash, mergeNodes, setProject, trashNode } from './tree.js';
import { undoOperation } from './undo.js';

describe('windows', () => {
  test('each kind of window stores consistent dates', () => {
    const f = buildFixture();
    const id = f.items.refreshVarnish;
    const set = (window: Parameters<typeof setWindow>[2]['window']) => setWindow(f.db, f.ctx, { nodeId: id, window }).node;
    expect(set({ kind: 'day', date: '2025-07-22' })).toMatchObject({ windowKind: 'day', windowStart: '2025-07-22', windowEnd: '2025-07-22' });
    expect(set({ kind: 'week', start: '2025-07-28' })).toMatchObject({ windowKind: 'week', windowStart: '2025-07-28', windowEnd: '2025-08-03' });
    expect(set({ kind: 'month', month: '2025-09' })).toMatchObject({ windowKind: 'month', windowStart: '2025-09-01', windowEnd: '2025-09-30' });
    expect(set({ kind: 'someday' })).toMatchObject({ windowKind: 'someday', windowStart: null, windowEnd: null, effectiveEnd: null });
    expect(set({ kind: 'period', periodId: f.periods.summerTour })).toMatchObject({
      windowKind: 'period', windowStart: null, windowEnd: null, periodId: f.periods.summerTour,
      effectiveStart: '2025-07-14', effectiveEnd: '2025-08-10',
    });
    expect(set({ kind: 'relative', nodeId: f.items.lampfest, days: 21 })).toMatchObject({
      windowKind: 'relative', periodId: null, relativeTo: f.items.lampfest, relativeDays: 21, effectiveStart: '2025-08-30', effectiveEnd: '2025-09-19',
    });
    expect(clearWindow(f.db, f.ctx, { nodeId: id })).toMatchObject({ windowKind: null, relativeTo: null, relativeDays: null });
  });

  test('refuses impossible dates and missing periods or anchors', () => {
    const f = buildFixture();
    const id = f.items.refreshVarnish;
    expect(ruleCode(() => setWindow(f.db, f.ctx, { nodeId: id, window: { kind: 'day', date: '2025-09-31' } }))).toBe('invalid_input');
    expect(ruleCode(() => setWindow(f.db, f.ctx, { nodeId: id, window: { kind: 'month', month: '2027-13' } }))).toBe('invalid_input');
    expect(ruleCode(() => setWindow(f.db, f.ctx, { nodeId: id, window: { kind: 'period', periodId: UNKNOWN_ID } }))).toBe('not_found');
    expect(ruleCode(() => setWindow(f.db, f.ctx, { nodeId: id, window: { kind: 'relative', nodeId: UNKNOWN_ID, days: 7 } }))).toBe('not_found');
    expect(ruleCode(() => setWindow(f.db, f.ctx, { nodeId: id, window: { kind: 'relative', nodeId: f.items.lampfest, days: 0 } }))).toBe('invalid_input');
  });

  test('a relative window follows its anchor when the date moves', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.mendMarionette, window: { kind: 'relative', nodeId: f.items.lampfest, days: 21 } });
    editNode(f.db, f.ctx, { nodeId: f.items.lampfest, fields: { date: '2025-10-06' } });
    expect(getNode(f.db, f.items.mendMarionette).node).toMatchObject({ effectiveStart: '2025-09-15', effectiveEnd: '2025-10-05' });
    // A deadline on the anchor wins over its date field.
    setDeadline(f.db, f.ctx, { nodeId: f.items.lampfest, deadline: '2025-10-01' });
    expect(getNode(f.db, f.items.mendMarionette).node).toMatchObject({ effectiveStart: '2025-09-10', effectiveEnd: '2025-09-30' });
  });

  test('any level can carry a window, and an item outside its topic window gets a warning, not a block', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-08' } });
    const inside = setWindow(f.db, f.ctx, { nodeId: f.items.hangCurtain, window: { kind: 'week', start: '2025-08-04' } });
    expect(inside.warnings).toEqual([]);
    const outside = setWindow(f.db, f.ctx, { nodeId: f.items.hangCurtain, window: { kind: 'day', date: '2025-09-03' } });
    expect(outside.warnings.map((warning) => warning.code)).toEqual(['outside_topic_window']);
    expect(outside.node.windowStart).toBe('2025-09-03');
  });
});

describe('deadlines', () => {
  test('a deadline is separate from the window', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'month', month: '2025-08' } });
    const node = setDeadline(f.db, f.ctx, { nodeId: f.items.plumber, deadline: '2025-10-01' });
    expect(node).toMatchObject({ deadline: '2025-10-01', windowKind: 'month', overdue: false });
    expect(getNode(f.db, f.items.plumber, { now: new Date('2025-10-02T00:00:00Z') }).node.overdue).toBe(true);
    expect(clearDeadline(f.db, f.ctx, { nodeId: f.items.plumber })).toMatchObject({ deadline: null, windowKind: 'month' });
    expect(ruleCode(() => setDeadline(f.db, f.ctx, { nodeId: f.items.plumber, deadline: 'soon' }))).toBe('invalid_input');
  });
});

describe('periods', () => {
  test('creating a period creates its list, computed from what is scheduled to it', () => {
    const f = buildFixture();
    const list = listLists(f.db).find((entry) => entry.periodId === f.periods.summerTour);
    expect(list).toMatchObject({ kind: 'period', title: 'Summer tour 2025' });
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'period', periodId: f.periods.summerTour } });
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'period', periodId: f.periods.summerTour } });
    setWindow(f.db, f.ctx, { nodeId: f.items.fenderRopes, window: { kind: 'period', periodId: f.periods.summerTour } });
    markDone(f.db, f.ctx, { nodeId: f.items.plumber });
    archiveNode(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    const view = getList(f.db, list?.id ?? '');
    expect(view.entries.map((entry) => [entry.node.title, entry.bucket]).sort()).toEqual([
      ['Book the plumber', 'finished'],
      ['Fender ropes', 'archived'],
      ['Varnish refresh', 'left'],
    ]);
  });

  test("moving a period's dates moves the windows of everything scheduled to it, with one write", () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'period', periodId: f.periods.summerTour } });
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'period', periodId: f.periods.summerTour } });
    const before = listEvents(f.db, { limit: 5000 }).length;
    editPeriod(f.db, f.ctx, { periodId: f.periods.summerTour, startDate: '2025-07-21', endDate: '2025-08-17' });
    expect(listEvents(f.db, { limit: 5000 })).toHaveLength(before + 1);
    for (const id of [f.items.refreshVarnish, f.items.plumber]) {
      expect(getNode(f.db, id).node).toMatchObject({ effectiveStart: '2025-07-21', effectiveEnd: '2025-08-17', windowStart: null });
    }
    const january = getTimeline(f.db, { from: '2025-08-12', to: '2025-08-16' });
    expect(january.planned.map((node) => node.id).sort()).toEqual([f.items.refreshVarnish, f.items.plumber].sort());
  });

  test('renaming a period renames its list; bad dates are refused', () => {
    const f = buildFixture();
    editPeriod(f.db, f.ctx, { periodId: f.periods.autumn, title: 'Autumn season 2025' });
    expect(listLists(f.db).map((list) => list.title)).toContain('Autumn season 2025');
    expect(ruleCode(() => editPeriod(f.db, f.ctx, { periodId: f.periods.autumn, endDate: '2024-08-01' }))).toBe('invalid_input');
    expect(ruleCode(() => createPeriod(f.db, f.ctx, { title: 'Backwards', startDate: '2025-09-01', endDate: '2025-08-01' }))).toBe('invalid_input');
    expect(ruleCode(() => editPeriod(f.db, f.ctx, { periodId: UNKNOWN_ID, title: 'x' }))).toBe('not_found');
  });

  test('archiving a period archives its list and keeps the items pointing at it', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'period', periodId: f.periods.summerTour } });
    expect(archivePeriod(f.db, f.ctx, { periodId: f.periods.summerTour }).archivedAt).not.toBeNull();
    expect(listPeriods(f.db).map((period) => period.title)).toEqual(['Autumn 2025']);
    expect(listPeriods(f.db, { includeArchived: true })).toHaveLength(2);
    expect(listLists(f.db).some((list) => list.periodId === f.periods.summerTour)).toBe(false);
    expect(getNode(f.db, f.items.refreshVarnish).node.periodId).toBe(f.periods.summerTour);
    expect(ruleCode(() => archivePeriod(f.db, f.ctx, { periodId: f.periods.summerTour }))).toBe('is_archived');
  });

  /** Whether a period and its list are archived. */
  function archived(f: ReturnType<typeof buildFixture>, periodId: string): { period: boolean; list: boolean } {
    const period = listPeriods(f.db, { includeArchived: true }).find((entry) => entry.id === periodId);
    const list = listLists(f.db, { includeArchived: true }).find((entry) => entry.periodId === periodId);
    return { period: period?.archivedAt !== null, list: list?.archivedAt !== null };
  }
  const listOf = (f: ReturnType<typeof buildFixture>, periodId: string): string =>
    listLists(f.db, { includeArchived: true }).find((entry) => entry.periodId === periodId)?.id ?? '';

  test('restoring a period brings its list back with it, and undo puts both away again', () => {
    const f = buildFixture();
    const periodId = f.periods.summerTour;
    expect(ruleCode(() => restorePeriod(f.db, f.ctx, { periodId }))).toBe('not_archived');
    archivePeriod(f.db, f.ctx, { periodId });
    expect(restorePeriod(f.db, f.ctx, { periodId }).archivedAt).toBeNull();
    expect(archived(f, periodId)).toEqual({ period: false, list: false });
    const restored = listEvents(f.db, { limit: 5000 }).findLast((event) => event.op === 'period.restore');
    undoOperation(f.db, f.ctx, restored?.opId ?? '');
    expect(archived(f, periodId)).toEqual({ period: true, list: true });
    // The undo leaves the two archived together, so a restore still brings back both.
    restorePeriod(f.db, f.ctx, { periodId });
    expect(archived(f, periodId)).toEqual({ period: false, list: false });
  });

  test('a list archived by itself before its period stays archived when the period is restored', () => {
    const f = buildFixture();
    const periodId = f.periods.summerTour;
    archiveList(f.db, f.at('2025-07-19T15:10:00Z'), { listId: listOf(f, periodId) });
    archivePeriod(f.db, f.at('2025-07-19T15:20:00Z'), { periodId });
    restorePeriod(f.db, f.at('2025-07-19T15:30:00Z'), { periodId });
    expect(archived(f, periodId)).toEqual({ period: false, list: true });
    restoreList(f.db, f.ctx, { listId: listOf(f, periodId) });
    expect(archived(f, periodId)).toEqual({ period: false, list: false });
  });

  test("restoring an archived period's list brings the period back too", () => {
    const f = buildFixture();
    const periodId = f.periods.summerTour;
    archivePeriod(f.db, f.ctx, { periodId });
    restoreList(f.db, f.ctx, { listId: listOf(f, periodId) });
    expect(archived(f, periodId)).toEqual({ period: false, list: false });
  });

  test('carrying a period forward moves everything unfinished in one step and counts the slips', () => {
    const f = buildFixture();
    const scheduled = [f.items.refreshVarnish, f.items.plumber, f.items.fenderRopes, f.items.mendMarionette];
    for (const nodeId of scheduled) {
      setWindow(f.db, f.ctx, { nodeId, window: { kind: 'period', periodId: f.periods.summerTour } });
    }
    markDone(f.db, f.ctx, { nodeId: f.items.plumber });
    setWaiting(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    archiveNode(f.db, f.ctx, { nodeId: f.items.mendMarionette });

    const afterTour = f.at('2025-08-12T09:00:00Z');
    const result = carryPeriod(f.db, afterTour, { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn });
    expect(result.carried.map((node) => node.title).sort()).toEqual(['Fender ropes', 'Varnish refresh']);
    const now = { now: afterTour.now };
    expect(getNode(f.db, f.items.refreshVarnish, now).node).toMatchObject({ periodId: f.periods.autumn, slipCount: 1, slipped: false, effectiveEnd: '2025-12-07' });
    // Waiting was not slipped, so it moves without a slip being counted.
    expect(getNode(f.db, f.items.fenderRopes, now).node).toMatchObject({ periodId: f.periods.autumn, slipCount: 0 });
    expect(getNode(f.db, f.items.plumber, now).node.periodId).toBe(f.periods.summerTour);
    expect(getNode(f.db, f.items.mendMarionette, now).node.periodId).toBe(f.periods.summerTour);
  });

  test('carrying can go one by one, and refuses items that are not unfinished in the period', () => {
    const f = buildFixture();
    for (const nodeId of [f.items.refreshVarnish, f.items.plumber]) {
      setWindow(f.db, f.ctx, { nodeId, window: { kind: 'period', periodId: f.periods.summerTour } });
    }
    const input = { fromPeriodId: f.periods.summerTour, toPeriodId: f.periods.autumn };
    expect(carryPeriod(f.db, f.ctx, { ...input, nodeIds: [f.items.plumber] }).carried.map((node) => node.id)).toEqual([f.items.plumber]);
    expect(getNode(f.db, f.items.refreshVarnish).node.periodId).toBe(f.periods.summerTour);
    // Carried before the period ended: no slip.
    expect(getNode(f.db, f.items.plumber).node.slipCount).toBe(0);
    expect(ruleCode(() => carryPeriod(f.db, f.ctx, { ...input, nodeIds: [f.items.watering] }))).toBe('not_found');
    expect(ruleCode(() => carryPeriod(f.db, f.ctx, { fromPeriodId: f.periods.autumn, toPeriodId: f.periods.autumn }))).toBe('invalid_input');
  });
});

describe('slips', () => {
  function slipped() {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'week', start: '2025-07-14' } });
    return { f, id: f.items.refreshVarnish, later: f.at('2025-07-21T09:00:00Z'), read: { now: new Date('2025-07-21T09:00:00Z') } };
  }

  test('slipped is computed from the window end and the status, never stored', () => {
    const { f, id, read } = slipped();
    // The window ends on the 20th. On the 20th it is still open.
    expect(getNode(f.db, id, { now: new Date('2025-07-20T23:00:00Z') }).node.slipped).toBe(false);
    expect(getNode(f.db, id, read).node.slipped).toBe(true);
    expect(listSlipped(f.db, read).map((node) => node.id)).toEqual([id]);
    expect(getNode(f.db, id, read).node.slipCount).toBe(0);
    // No event was written for the slip itself.
    expect(listEvents(f.db, { entity: 'nodes', entityId: id }).map((event) => event.op)).toEqual(['node.create', 'node.window.set']);
  });

  test('done, waiting, and archived items are not slipped', () => {
    const { f, id, later, read } = slipped();
    setWaiting(f.db, later, { nodeId: id });
    expect(getNode(f.db, id, read).node.slipped).toBe(false);
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'day', date: '2025-07-15' } });
    markDone(f.db, later, { nodeId: f.items.plumber });
    setWindow(f.db, f.ctx, { nodeId: f.items.fenderRopes, window: { kind: 'day', date: '2025-07-15' } });
    archiveNode(f.db, later, { nodeId: f.items.fenderRopes });
    expect(listSlipped(f.db, read)).toEqual([]);
  });

  test('today depends on the configured time zone', async () => {
    const { f, id } = slipped();
    const { setSetting } = await import('./settings.js');
    const instant = { now: new Date('2025-07-21T02:00:00Z') };
    expect(getNode(f.db, id, instant).node.slipped).toBe(true);
    setSetting(f.db, f.ctx, { key: 'timezone', value: 'America/Sao_Paulo' });
    expect(getNode(f.db, id, instant).node.slipped).toBe(false);
  });

  test('resolving with a new window counts the slip', () => {
    const { f, id, later, read } = slipped();
    const result = resolveSlip(f.db, later, { nodeId: id, decision: { kind: 'new_window', window: { kind: 'month', month: '2025-08' } } });
    expect(result.node).toMatchObject({ slipCount: 1, slipped: false, windowKind: 'month', windowStart: '2025-08-01' });
    expect(listSlipped(f.db, read)).toEqual([]);
    expect(listEvents(f.db, { entity: 'nodes', entityId: id }).at(-1)?.op).toBe('slip.resolve.new_window');
  });

  test('slips add up across windows', () => {
    const { f, id, later } = slipped();
    resolveSlip(f.db, later, { nodeId: id, decision: { kind: 'new_window', window: { kind: 'day', date: '2025-07-22' } } });
    const again = resolveSlip(f.db, f.at('2025-07-23T09:00:00Z'), { nodeId: id, decision: { kind: 'new_window', window: { kind: 'day', date: '2025-07-24' } } });
    const third = resolveSlip(f.db, f.at('2025-07-25T09:00:00Z'), { nodeId: id, decision: { kind: 'someday' } });
    expect(again.node.slipCount).toBe(2);
    expect(third.node).toMatchObject({ slipCount: 3, windowKind: 'someday', slipped: false });
  });

  test('"do it now" makes today the window and puts it on Do next when there is room', () => {
    const { f, id, later, read } = slipped();
    const result = resolveSlip(f.db, later, { nodeId: id, decision: { kind: 'do_now' } });
    expect(result).toMatchObject({ addedToDoNext: true });
    expect(result.node).toMatchObject({ slipCount: 1, windowKind: 'day', windowStart: '2025-07-21' });
    expect(getDoNext(f.db, read).entries.map((entry) => entry.node.id)).toEqual([id]);
  });

  test('"do it now" with a full Do next still resolves and says so', () => {
    const { f, id, later } = slipped();
    for (let i = 0; i < 5; i++) {
      addToDoNext(f.db, f.ctx, { nodeId: createItem(f.db, f.ctx, { topicId: f.topics.boatUpkeep, title: `Filler ${i}` }).id });
    }
    const result = resolveSlip(f.db, later, { nodeId: id, decision: { kind: 'do_now' } });
    expect(result).toMatchObject({ addedToDoNext: false });
    expect(result.node.slipCount).toBe(1);
  });

  test('archiving a slipped item counts the slip and archives it', () => {
    const { f, id, later } = slipped();
    const result = resolveSlip(f.db, later, { nodeId: id, decision: { kind: 'archive' } });
    expect(result.node).toMatchObject({ slipCount: 1, isArchived: true });
  });

  test('refuses an item that has not slipped, and a new window that has already ended', () => {
    const { f, id, later } = slipped();
    expect(ruleCode(() => resolveSlip(f.db, f.ctx, { nodeId: id, decision: { kind: 'someday' } }))).toBe('not_slipped');
    expect(ruleCode(() => resolveSlip(f.db, later, { nodeId: f.items.plumber, decision: { kind: 'someday' } }))).toBe('not_slipped');
    expect(ruleCode(() => resolveSlip(f.db, later, { nodeId: id, decision: { kind: 'new_window', window: { kind: 'day', date: '2025-07-01' } } }))).toBe('invalid_input');
    expect(getNode(f.db, id).node.slipCount).toBe(0);
  });

  test('a project topic slips like an item', () => {
    const f = buildFixture();
    setProject(f.db, f.ctx, { topicId: f.topics.boatChandlery, isProject: true });
    setWindow(f.db, f.ctx, { nodeId: f.topics.boatChandlery, window: { kind: 'day', date: '2025-07-19' } });
    expect(listSlipped(f.db, { now: new Date('2025-07-20T09:00:00Z') }).map((node) => node.id)).toEqual([f.topics.boatChandlery]);
  });
});

describe('relative windows anchored on a node', () => {
  const AGENT = { actor: 'agent:claude', now: new Date('2025-07-19T15:00:00.000Z') } as const;
  const relative = (nodeId: string, days = 7) => ({ kind: 'relative' as const, nodeId, days });

  test('count back from a deadline, or from a date item when it has none', () => {
    const f = buildFixture();
    setDeadline(f.db, f.ctx, { nodeId: f.items.plumber, deadline: '2025-08-15' });
    const node = setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: relative(f.items.plumber, 10) }).node;
    expect(node).toMatchObject({ relativeTo: f.items.plumber, relativeDays: 10, effectiveStart: '2025-08-05', effectiveEnd: '2025-08-14' });
    expect(getNode(f.db, f.items.refreshVarnish).anchor?.id).toBe(f.items.plumber);
  });

  test('refuses the node itself, an anchor with no date, and an anchor the reader cannot see', () => {
    const f = buildFixture();
    expect(ruleCode(() => setWindow(f.db, f.ctx, { nodeId: f.items.lampfest, window: relative(f.items.lampfest) }))).toBe('invalid_input');
    expect(ruleCode(() => setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: relative(f.items.plumber) }))).toBe('invalid_input');
    editNode(f.db, f.ctx, { nodeId: f.topics.performances, privacy: 'none' });
    expect(ruleCode(() => setWindow(f.db, AGENT, { nodeId: f.items.refreshVarnish, window: relative(f.items.lampfest) }))).toBe('not_found');
    expect(setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: relative(f.items.lampfest) }).node.effectiveEnd).toBe('2025-09-19');
    // A slip decision goes through the same checks.
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: { kind: 'day', date: '2025-07-01' } });
    expect(
      ruleCode(() => resolveSlip(f.db, f.ctx, { nodeId: f.items.plumber, decision: { kind: 'new_window', window: relative(f.items.plumber) } })),
    ).toBe('invalid_input');
  });

  test('an anchor that loses its date or goes to the trash leaves the window without dates: no slip, no candidate', () => {
    const f = buildFixture();
    const later = { now: new Date('2025-10-01T12:00:00Z') };
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: relative(f.items.lampfest, 21) });
    expect(getNode(f.db, f.items.refreshVarnish, later).node.slipped).toBe(true);

    editNode(f.db, f.ctx, { nodeId: f.items.lampfest, fields: { date: null } });
    expect(getNode(f.db, f.items.refreshVarnish, later).node).toMatchObject({
      windowKind: 'relative', effectiveStart: null, effectiveEnd: null, slipped: false,
    });
    expect(listSlipped(f.db, later).map((node) => node.id)).not.toContain(f.items.refreshVarnish);

    editNode(f.db, f.ctx, { nodeId: f.items.lampfest, fields: { date: '2025-09-20' } });
    expect(getNode(f.db, f.items.refreshVarnish).node.effectiveEnd).toBe('2025-09-19');
    trashNode(f.db, f.ctx, { nodeId: f.topics.performances });
    expect(getNode(f.db, f.items.refreshVarnish).node.effectiveEnd).toBeNull();
    const onTheDay = { now: new Date('2025-09-10T12:00:00Z') };
    expect(getDoNext(f.db, onTheDay).candidates.openWindows.map((node) => node.id)).not.toContain(f.items.refreshVarnish);

    // Emptying the trash removes the anchor, and with it the window.
    emptyTrash(f.db, f.ctx);
    expect(getNode(f.db, f.items.refreshVarnish).node).toMatchObject({ windowKind: null, relativeTo: null, relativeDays: null });
  });

  test('a merged-away anchor leads to the node it merged into', () => {
    const f = buildFixture();
    const twin = createItem(f.db, f.ctx, { topicId: f.topics.performances, title: 'Lampfest day', itemType: 'date', fields: { date: '2025-09-27' } });
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: relative(twin.id, 7) });
    mergeNodes(f.db, f.ctx, { loserId: twin.id, survivorId: f.items.lampfest });
    expect(getNode(f.db, f.items.refreshVarnish).node).toMatchObject({ relativeTo: f.items.lampfest, effectiveEnd: '2025-09-19' });
    // A window set on a merged-away id is stored against the survivor.
    expect(setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: relative(twin.id, 3) }).node.relativeTo).toBe(f.items.lampfest);
  });

  test('an item a window counts back from cannot quietly become a step', () => {
    const f = buildFixture();
    setDeadline(f.db, f.ctx, { nodeId: f.items.fenderRopes, deadline: '2025-08-09' });
    setWindow(f.db, f.ctx, { nodeId: f.items.plumber, window: relative(f.items.fenderRopes, 3) });
    // Without its deadline the item would otherwise pass as a plain step.
    clearDeadline(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    expect(ruleCode(() => demoteTopic(f.db, f.ctx, { topicId: f.topics.boatChandlery, intoTopicId: f.topics.boatUpkeep }))).toBe('not_simple');
    clearWindow(f.db, f.ctx, { nodeId: f.items.plumber });
    expect(demoteTopic(f.db, f.ctx, { topicId: f.topics.boatChandlery, intoTopicId: f.topics.boatUpkeep }).kind).toBe('item');
  });
});

describe('period lists include what inherits the period', () => {
  test('items under a project topic scheduled to the period are listed after it, marked, in the right half', () => {
    const f = buildFixture();
    const list = listLists(f.db).find((entry) => entry.periodId === f.periods.summerTour);
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'period', periodId: f.periods.summerTour } });
    const cables = createItem(f.db, f.ctx, { topicId: f.topics.stageBuild, title: 'Label the cables' });
    const own = createItem(f.db, f.ctx, { topicId: f.topics.stageBuild, title: 'Order rails' });
    setWindow(f.db, f.ctx, { nodeId: own.id, window: { kind: 'month', month: '2025-10' } });
    const notes = createItem(f.db, f.ctx, { topicId: f.topics.stageBuild, title: 'Wiring notes', itemType: 'fact' });
    markDone(f.db, f.ctx, { nodeId: cables.id });

    const view = getList(f.db, list?.id ?? '');
    expect(view.entries.map((entry) => [entry.node.title, entry.bucket, entry.inherited, entry.inheritedFrom])).toEqual([
      ['Folding stage build', 'left', false, null],
      ['Hang the new curtain', 'left', true, f.topics.stageBuild],
      ['Label the cables', 'finished', true, f.topics.stageBuild],
    ]);
    expect(view.entries.map((entry) => entry.node.id)).not.toContain(notes.id);
    // The topic's own progress counts its tasks once, however they are listed.
    expect(view.entries[0]?.progress).toEqual({ done: 1, total: 3 });

    // A plain topic passes nothing down.
    setProject(f.db, f.ctx, { topicId: f.topics.stageBuild, isProject: false });
    expect(getList(f.db, list?.id ?? '').entries.map((entry) => entry.node.title)).toEqual(['Folding stage build']);
  });

  test('an agent does not get inherited items it may not see', () => {
    const f = buildFixture();
    const list = listLists(f.db).find((entry) => entry.periodId === f.periods.summerTour);
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'period', periodId: f.periods.summerTour } });
    editNode(f.db, f.ctx, { nodeId: f.items.hangCurtain, privacy: 'none' });
    expect(getList(f.db, list?.id ?? '', { viewer: 'agent' }).entries.map((entry) => entry.node.title)).toEqual([
      'Folding stage build',
    ]);
  });
});

describe('time zone', () => {
  test('falls back to the zone the database was opened with, and the setting overrides it', async () => {
    const { createTestDatabase } = await import('./fixtures.js');
    const { getSettings, setSetting, getSetting } = await import('./settings.js');
    const { effectiveTimeZone } = await import('./clock.js');
    const db = createTestDatabase(new Date('2025-07-19T15:00:00Z'), 'America/Sao_Paulo');
    expect(getSettings(db).timezone).toBe('America/Sao_Paulo');
    expect(effectiveTimeZone(db)).toEqual({ timeZone: 'America/Sao_Paulo', source: 'default' });
    // 23:30 in São Paulo on the 19th is already the 20th in UTC.
    const lateEvening = new Date('2025-07-20T02:30:00Z');
    expect(getTimeline(db, { from: '2025-07-19', to: '2025-07-19' }, { now: lateEvening }).today).toBe('2025-07-19');

    const ctx = { actor: 'user', now: new Date('2025-07-19T15:00:00Z') };
    setSetting(db, ctx, { key: 'timezone', value: 'Asia/Tokyo' });
    expect(effectiveTimeZone(db)).toEqual({ timeZone: 'Asia/Tokyo', source: 'setting' });
    expect(getSetting(db, 'timezone')).toBe('Asia/Tokyo');
    setSetting(db, ctx, { key: 'timezone', value: null });
    expect(getSettings(db).timezone).toBe('America/Sao_Paulo');
  });

  test('a database opened without a zone uses the machine zone', async () => {
    const { openDatabase } = await import('./db.js');
    const { getSettings } = await import('./settings.js');
    const db = openDatabase(':memory:');
    expect(getSettings(db).timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC');
    expect(() => openDatabase(':memory:', { timeZone: 'Mars/Olympus' })).toThrow(/time zone/);
  });

  test('setting the zone accepts only a real IANA name', async () => {
    const { setSetting } = await import('./settings.js');
    const f = buildFixture();
    for (const value of ['Mars/Olympus', '+05:00', 'not a zone', '', 42]) {
      expect([value, ruleCode(() => setSetting(f.db, f.ctx, { key: 'timezone', value }))]).toEqual([value, 'invalid_input']);
    }
    expect(ruleCode(() => setSetting(f.db, f.ctx, { key: 'timezone', value: 'Europe/Berlin' }))).toBeNull();
  });
});

describe('a month of the timeline', () => {
  /** Each thing's title under Left to do and Finished, read as the screens read it. */
  const month = (f: ReturnType<typeof buildFixture>, name: string, at: string, timeZone = 'UTC') => {
    const now = { now: new Date(at) };
    const dated = listByType(f.db, { itemType: 'date' }, now);
    const { left, finished } = timelineMonth(getTimeline(f.db, timelineMonthRange(name), now), name, timeZone, dated);
    return [left.map((node) => node.title), finished.map((node) => node.title)];
  };

  test('lists a window once: where it starts, then where today is, then where it ended unless it slipped', () => {
    const f = buildFixture();
    for (const nodeId of [f.items.refreshVarnish, f.items.fenderRopes, f.items.watering]) setWindow(f.db, f.ctx, { nodeId, window: { kind: 'period', periodId: f.periods.autumn } });
    setWaiting(f.db, f.ctx, { nodeId: f.items.fenderRopes });
    const months = ['2025-08', '2025-09', '2025-10', '2025-11', '2025-12'];
    const at = (iso: string) => months.filter((name) => month(f, name, iso)[0]!.includes('Fender ropes'));
    expect(at('2025-07-19T15:00:00Z')).toEqual(['2025-08']);
    expect(at('2025-10-05T15:00:00Z')).toEqual(['2025-10']);
    expect(at('2026-01-05T15:00:00Z')).toEqual(['2025-12']);
    // The open one is slipped by then, and a routine's window is on no timeline.
    expect(month(f, '2025-08', '2025-07-19T15:00:00Z')[0]).toEqual(expect.arrayContaining(['Varnish refresh', 'Fender ropes']));
    expect(month(f, '2025-12', '2026-01-05T15:00:00Z')[0]).toEqual(['Fender ropes']);
    for (const name of months) expect(month(f, name, '2025-07-19T15:00:00Z')[0]).not.toContain('Watering');
  });

  test('lists what has no window where it is due or dated, and never twice', () => {
    const f = buildFixture();
    const july = '2025-07-19T15:00:00Z';
    setDeadline(f.db, f.ctx, { nodeId: f.items.plumber, deadline: '2025-09-05' });
    setDeadline(f.db, f.ctx, { nodeId: f.items.refreshVarnish, deadline: '2025-09-06' });
    setWindow(f.db, f.ctx, { nodeId: f.items.refreshVarnish, window: { kind: 'month', month: '2025-08' } });
    expect(month(f, '2025-08', july)[0]).toEqual(['Varnish refresh']);
    expect(month(f, '2025-09', july)[0]).toEqual(['Book the plumber', 'Lampfest']);
    setWindow(f.db, f.ctx, { nodeId: f.items.lampfest, window: { kind: 'month', month: '2025-09' } });
    expect(month(f, '2025-09', july)[0]).toEqual(['Lampfest', 'Book the plumber']);
    // Slipped, and due later: no month lists it by its window, so the one it is due in does.
    expect(month(f, '2025-09', '2025-09-02T15:00:00Z')[0]).toContain('Varnish refresh');
    // Overdue is above the months.
    expect(month(f, '2025-09', '2025-09-10T15:00:00Z')[0]).toEqual(['Lampfest']);
  });

  test('counts a finish by the day where the reader is, and leaves out what is archived', () => {
    const f = buildFixture();
    markDone(f.db, f.ctx, { nodeId: f.items.plumber, doneAt: '2025-07-01T02:00:00.000Z' });
    markDone(f.db, f.ctx, { nodeId: f.items.refreshVarnish, doneAt: '2025-07-10T02:00:00.000Z' });
    markDone(f.db, f.ctx, { nodeId: f.items.mendMarionette, doneAt: '2025-07-11T02:00:00.000Z' });
    archiveNode(f.db, f.ctx, { nodeId: f.items.mendMarionette });
    const july = '2025-07-19T15:00:00Z';
    expect(month(f, '2025-07', july)[1]).toEqual(['Varnish refresh', 'Book the plumber']);
    expect(month(f, '2025-07', july, 'America/New_York')[1]).toEqual(['Varnish refresh']);
    expect(month(f, '2025-06', july, 'America/New_York')[1]).toEqual(['Book the plumber']);
  });
});

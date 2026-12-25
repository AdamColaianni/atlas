import { describe, expect, test } from 'vitest';
import { captureThought, resolveAsSame } from './capture.js';
import { markDone } from './doing.js';
import { FIXTURE_NOW, buildFixture } from './fixtures.js';
import { getDoNext, getNode, getTimeline } from './queries.js';
import { editPeriod, setWindow } from './time.js';

const NOW = { now: FIXTURE_NOW };

describe("an item takes its project topic's window", () => {
  test('the item keeps its own window empty and reports the inherited one', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-07' } });
    const item = getNode(f.db, f.items.hangCurtain, NOW).node;
    expect(item).toMatchObject({ windowKind: null, windowStart: null, effectiveStart: null, effectiveEnd: null });
    expect(item.inheritedWindow).toEqual({ start: '2025-07-01', end: '2025-07-31', topicId: f.topics.stageBuild });
    expect(item.windowOutsideTopic).toBe(false);
    expect(getNode(f.db, f.topics.stageBuild, NOW).node.inheritedWindow).toBeNull();
  });

  test('only under a project topic, only while unfinished, and only without a window of its own', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.topics.boatUpkeep, window: { kind: 'month', month: '2025-07' } });
    expect(getNode(f.db, f.items.refreshVarnish, NOW).node.inheritedWindow).toBeNull();

    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-07' } });
    setWindow(f.db, f.ctx, { nodeId: f.items.hangCurtain, window: { kind: 'someday' } });
    expect(getNode(f.db, f.items.hangCurtain, NOW).node.inheritedWindow).toBeNull();
    setWindow(f.db, f.ctx, { nodeId: f.items.hangCurtain, window: { kind: 'day', date: '2025-07-20' } });
    expect(getNode(f.db, f.items.hangCurtain, NOW).node).toMatchObject({ inheritedWindow: null, windowOutsideTopic: false });
  });

  test('a finished item no longer inherits', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-07' } });
    markDone(f.db, f.ctx, { nodeId: f.items.hangCurtain });
    expect(getNode(f.db, f.items.hangCurtain, NOW).node.inheritedWindow).toBeNull();
  });

  test('the inherited window follows the period the topic points at', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'period', periodId: f.periods.autumn } });
    expect(getNode(f.db, f.items.hangCurtain, NOW).node.inheritedWindow).toMatchObject({ start: '2025-08-11', end: '2025-12-07' });
    editPeriod(f.db, f.ctx, { periodId: f.periods.autumn, endDate: '2025-12-21' });
    expect(getNode(f.db, f.items.hangCurtain, NOW).node.inheritedWindow?.end).toBe('2025-12-21');
  });

  test('an item window outside the topic window is flagged, not refused', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-08' } });
    const outside = setWindow(f.db, f.ctx, { nodeId: f.items.hangCurtain, window: { kind: 'week', start: '2025-08-28' } });
    expect(outside.node.windowOutsideTopic).toBe(true);
    expect(outside.node.windowStart).toBe('2025-08-28');
    const inside = setWindow(f.db, f.ctx, { nodeId: f.items.hangCurtain, window: { kind: 'week', start: '2025-08-04' } });
    expect(inside.node.windowOutsideTopic).toBe(false);
  });

  test('an inherited window does not make the item slip; the topic slips once', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-06' } });
    expect(getNode(f.db, f.topics.stageBuild, NOW).node.slipped).toBe(true);
    expect(getNode(f.db, f.items.hangCurtain, NOW).node.slipped).toBe(false);
    expect(getDoNext(f.db, NOW).candidates.slipped.map((node) => node.id)).toEqual([f.topics.stageBuild]);
  });
});

describe('Do next and the timeline count inherited windows', () => {
  test('an item under an open project window is a Do next candidate', () => {
    const f = buildFixture();
    expect(getDoNext(f.db, NOW).candidates.openWindows).toEqual([]);
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-07' } });
    const open = getDoNext(f.db, NOW).candidates.openWindows.map((node) => node.id);
    expect(open).toContain(f.items.hangCurtain);
    expect(open).toContain(f.topics.stageBuild);

    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-09' } });
    expect(getDoNext(f.db, NOW).candidates.openWindows).toEqual([]);
  });

  test('an often repeated item with an inherited window is listed once, as an open window', () => {
    const f = buildFixture();
    for (let i = 0; i < 3; i++) {
      const { thought } = captureThought(f.db, f.ctx, { text: `set it ${i}`, matchLimit: 0 });
      resolveAsSame(f.db, f.ctx, { thoughtId: thought.id, nodeId: f.items.hangCurtain });
    }
    expect(getDoNext(f.db, NOW).candidates.oftenRepeated.map((node) => node.id)).toEqual([f.items.hangCurtain]);
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-07' } });
    const { candidates } = getDoNext(f.db, NOW);
    expect(candidates.oftenRepeated).toEqual([]);
    expect(candidates.openWindows.map((node) => node.id)).toContain(f.items.hangCurtain);
  });

  test('the timeline shows the topic bar with its items inside it', () => {
    const f = buildFixture();
    setWindow(f.db, f.ctx, { nodeId: f.topics.stageBuild, window: { kind: 'month', month: '2025-08' } });
    const planned = getTimeline(f.db, { from: '2025-08-10', to: '2025-08-20' }, NOW).planned;
    expect(planned.map((node) => node.id)).toEqual([f.topics.stageBuild, f.items.hangCurtain]);
    expect(planned[1]?.inheritedWindow?.topicId).toBe(f.topics.stageBuild);
    expect(getTimeline(f.db, { from: '2025-09-01', to: '2025-09-20' }, NOW).planned).toEqual([]);
  });
});

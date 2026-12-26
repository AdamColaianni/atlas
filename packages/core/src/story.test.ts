import { expect, test } from 'vitest';
import { captureThought, resolveAsNew, resolveAsSame } from './capture.js';
import { markDone } from './doing.js';
import { getBatch, listEvents, listEventsForNode, startBatch, type AtlasDb } from './events.js';
import { undoBatch } from './undo.js';
import { buildFixture } from './fixtures.js';
import { getDoNext, getNode, getThought, getTimeline, listInbox, listSlipped } from './queries.js';
import { editPeriod, resolveSlip, setWindow } from './time.js';

function listEventsForNodeOps(db: AtlasDb, nodeId: string): [string, string, string][] {
  return listEventsForNode(db, nodeId).map((event) => [event.at, event.op, event.entity]);
}

/**
 * One thought's whole life: captured, matched, filed as new, scheduled to a
 * period, moved with the period, slipped, rescheduled, finished, and then
 * the whole batch undone. The event log must tell that story on its own.
 */
test('capture → match → new → schedule → period moves → slip → resolve → done → undo', () => {
  const f = buildFixture();
  const seqAtStart = listEvents(f.db, { limit: 5000 }).at(-1)?.seq ?? 0;
  const batch = startBatch(f.db, 'user', 'Oar sanding, start to finish', new Date('2025-07-19T15:00:00Z'));
  const at = (iso: string) => ({ actor: 'user', batchId: batch.id, now: new Date(iso) });

  // Capture. Nothing existing matches. A second thought does repeat something.
  const { thought, matches } = captureThought(f.db, at('2025-07-19T15:01:00Z'), { text: 'sand the oars', device: 'laptop' });
  expect(matches).toEqual([]);
  const wrong = captureThought(f.db, at('2025-07-19T15:01:30Z'), { text: 'varnish refresh' });
  expect(wrong.matches[0]).toMatchObject({ reason: 'same wording', address: 'Boat › Upkeep' });
  resolveAsSame(f.db, at('2025-07-19T15:01:40Z'), { thoughtId: wrong.thought.id, nodeId: f.items.refreshVarnish });

  // Resolve as new.
  const { node } = resolveAsNew(f.db, at('2025-07-19T15:02:00Z'), {
    thoughtId: thought.id,
    as: { kind: 'item', topicId: f.topics.boatUpkeep, title: 'Sand the oars' },
  });
  expect(node).toMatchObject({ address: 'Boat › Upkeep › Sand the oars', status: 'open', repeatCount: 0 });
  expect(listInbox(f.db)).toEqual([]);

  // Schedule to the summer tour.
  setWindow(f.db, at('2025-07-19T15:03:00Z'), { nodeId: node.id, window: { kind: 'period', periodId: f.periods.summerTour } });
  expect(getNode(f.db, node.id).node).toMatchObject({ effectiveStart: '2025-07-14', effectiveEnd: '2025-08-10' });

  // The tour turns out shorter. The item's window follows without being touched.
  editPeriod(f.db, at('2025-07-20T09:00:00Z'), { periodId: f.periods.summerTour, endDate: '2025-08-03' });
  expect(getNode(f.db, node.id).node).toMatchObject({ effectiveEnd: '2025-08-03', windowEnd: null });
  expect(getTimeline(f.db, { from: '2025-08-04', to: '2025-08-10' }).planned).toEqual([]);

  // The tour ends with it unfinished: it has slipped.
  const afterTour = { now: new Date('2025-08-05T08:00:00Z') };
  expect(getNode(f.db, node.id, { now: new Date('2025-08-03T23:00:00Z') }).node.slipped).toBe(false);
  expect(listSlipped(f.db, afterTour).map((n) => n.id)).toEqual([node.id]);
  expect(getDoNext(f.db, afterTour).candidates.slipped.map((n) => n.id)).toEqual([node.id]);

  // One decision: a new window. The slip is counted.
  const resolved = resolveSlip(f.db, at('2025-08-05T08:05:00Z'), {
    nodeId: node.id,
    decision: { kind: 'new_window', window: { kind: 'week', start: '2025-08-11' } },
  });
  expect(resolved.node).toMatchObject({ slipCount: 1, slipped: false, windowKind: 'week', periodId: null });

  // Done.
  const done = markDone(f.db, at('2025-08-13T17:30:00Z'), { nodeId: node.id });
  expect(done.node).toMatchObject({ status: 'done', doneAt: '2025-08-13T17:30:00.000Z' });
  expect(getTimeline(f.db, { from: '2025-08-11', to: '2025-08-17' }).finished.map((n) => n.id)).toEqual([node.id]);

  // The log tells the whole story, in order, with who and when.
  expect(listEventsForNodeOps(f.db, node.id)).toEqual([
    ['2025-07-19T15:02:00.000Z', 'thought.resolve.new', 'nodes'],
    ['2025-07-19T15:02:00.000Z', 'thought.resolve.new', 'thoughts'],
    ['2025-07-19T15:03:00.000Z', 'node.window.set', 'nodes'],
    ['2025-08-05T08:05:00.000Z', 'slip.resolve.new_window', 'nodes'],
    ['2025-08-13T17:30:00.000Z', 'node.done', 'nodes'],
  ]);
  const story = listEvents(f.db, { batchId: batch.id });
  expect(story.map((event) => `${event.op} ${event.entity}`)).toEqual([
    'batch.start batches',
    'thought.capture thoughts',
    'thought.capture thoughts',
    'thought.resolve.same nodes',
    'thought.resolve.same thoughts',
    'thought.resolve.new nodes',
    'thought.resolve.new thoughts',
    'node.window.set nodes',
    'period.edit periods',
    'slip.resolve.new_window nodes',
    'node.done nodes',
  ]);
  expect(story.every((event) => event.actor === 'user')).toBe(true);
  const byOp = (op: string) => story.find((event) => event.op === op && event.entity !== 'thoughts');
  expect(byOp('thought.resolve.new')).toMatchObject({ before: null, after: { title: 'Sand the oars', status: 'open' } });
  expect(byOp('node.window.set')).toMatchObject({ before: { window_kind: null }, after: { window_kind: 'period', period_id: f.periods.summerTour } });
  expect(byOp('period.edit')).toMatchObject({ before: { end_date: '2025-08-10' }, after: { end_date: '2025-08-03' } });
  expect(byOp('slip.resolve.new_window')).toMatchObject({
    before: { slip_count: 0, window_kind: 'period' },
    after: { slip_count: 1, window_kind: 'week', window_start: '2025-08-11', window_end: '2025-08-17' },
  });
  expect(byOp('node.done')).toMatchObject({ before: { status: 'open', done_at: null }, after: { status: 'done' } });

  // Undo the batch. Everything goes back; the log grows instead of shrinking.
  const undo = undoBatch(f.db, { actor: 'user', now: new Date('2025-08-14T09:00:00Z') }, batch.id);
  expect(undo.reversed).toBe(story.length - 1);
  expect(getBatch(f.db, batch.id).undoneAt).toBe('2025-08-14T09:00:00.000Z');
  expect(() => getNode(f.db, node.id)).toThrow(/No node/);
  expect(getNode(f.db, f.items.refreshVarnish).node.repeatCount).toBe(0);
  expect(listSlipped(f.db, { now: new Date('2025-08-14T09:00:00Z') })).toEqual([]);
  expect(getThought(f.db, thought.id)).toMatchObject({ text: 'sand the oars', status: 'trashed', nodeId: null });
  expect(getTimeline(f.db, { from: '2025-08-04', to: '2025-08-10' }).periods.map((p) => p.endDate)).toEqual(['2025-08-10']);

  const everything = listEvents(f.db, { afterSeq: seqAtStart, limit: 5000 });
  expect(everything).toHaveLength(story.length + undo.reversed + 1);
  const undoEvents = everything.filter((event) => event.op === 'batch.undo');
  // The reversal runs newest first: done is taken back first, the capture last.
  expect(undoEvents[0]).toMatchObject({ entity: 'nodes', before: { status: 'done' }, after: { status: 'open' } });
  // The stored word for a thought in the trash.
  expect(undoEvents.at(-2)).toMatchObject({ entity: 'thoughts', after: { status: 'archived' } });
  expect(undoEvents.at(-1)).toMatchObject({ entity: 'batches', after: { undone_at: '2025-08-14T09:00:00.000Z' } });
  // The node's own history survives its removal.
  expect(listEvents(f.db, { entity: 'nodes', entityId: node.id }).map((event) => event.op)).toEqual([
    'thought.resolve.new',
    'node.window.set',
    'slip.resolve.new_window',
    'node.done',
    'batch.undo',
    'batch.undo',
    'batch.undo',
    'batch.undo',
  ]);
});

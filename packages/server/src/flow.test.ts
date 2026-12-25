import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createHarness, errorCode, type Harness } from './test/harness.js';

let h: Harness;
beforeEach(() => {
  h = createHarness();
});
afterEach(async () => {
  await h.app.close();
});

type NodeBody = { id: string; title: string; status: string | null } & Record<string, unknown>;

describe('a batch joined across requests', () => {
  test("an agent's changes in several requests are one batch, undone in one step", async () => {
    const batch = await h.agent.ok<{ id: string; actor: string }>('POST', '/batches', { body: { summary: 'Tidy the boat area' } });
    expect(batch.actor).toBe('agent:claude');
    const made = await h.agent.ok<NodeBody>('POST', '/items', {
      body: { topicId: h.f.topics.boatUpkeep, title: 'Sand the oars' },
      batch: batch.id,
    });
    await h.agent.ok('PUT', `/nodes/${h.f.items.refreshVarnish}/title`, { body: { title: 'Refresh the varnish' }, batch: batch.id });
    await h.agent.ok('POST', `/nodes/${h.f.items.fenderRopes}/move`, { body: { parentId: h.f.topics.boatUpkeep }, batch: batch.id });
    // A change outside the batch, made while it was open, is left alone by the undo.
    await h.user.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' } });

    const events = await h.user.ok<{ op: string; actor: string; batchId: string }[]>('GET', `/events?batchId=${batch.id}`);
    expect(events.map((event) => event.op)).toEqual(['batch.start', 'node.create', 'node.rename', 'node.move']);
    expect(new Set(events.map((event) => event.actor))).toEqual(new Set(['agent:claude']));

    const undone = await h.user.ok<{ reversed: number }>('POST', `/batches/${batch.id}/undo`);
    expect(undone.reversed).toBe(3);
    expect((await h.user.call('GET', `/nodes/${made.id}`)).status).toBe(404);
    expect((await h.user.ok<{ node: NodeBody }>('GET', `/nodes/${h.f.items.refreshVarnish}`)).node.title).toBe('Varnish refresh');
    expect((await h.user.ok<{ node: NodeBody }>('GET', `/nodes/${h.f.items.fenderRopes}`)).node['parentId']).toBe(h.f.topics.boatChandlery);
    expect((await h.user.ok<{ node: NodeBody }>('GET', `/nodes/${h.f.items.plumber}`)).node.title).toBe('Plumber');
    expect((await h.user.ok<{ undoneAt: string | null }>('GET', `/batches/${batch.id}`)).undoneAt).not.toBeNull();

    const again = await h.user.call('POST', `/batches/${batch.id}/undo`);
    expect([again.status, errorCode(again)]).toEqual([409, 'already_undone']);
    const late = await h.agent.call('PUT', `/nodes/${h.f.items.refreshVarnish}/title`, { body: { title: 'Late' }, batch: batch.id });
    expect([late.status, errorCode(late)]).toEqual([409, 'batch_closed']);
  });

  test('an unknown batch is refused and the change is not made', async () => {
    const malformed = await h.user.call('PUT', `/nodes/${h.f.items.refreshVarnish}/title`, { body: { title: 'Nope' }, batch: 'no-such-batch' });
    expect([malformed.status, errorCode(malformed)]).toEqual([400, 'invalid_input']);
    const reply = await h.user.call('PUT', `/nodes/${h.f.items.refreshVarnish}/title`, { body: { title: 'Nope' }, batch: '01ZZZZZZZZZZZZZZZZZZZZZZZZ' });
    expect([reply.status, errorCode(reply)]).toEqual([404, 'not_found']);
    expect((await h.user.ok<{ node: NodeBody }>('GET', `/nodes/${h.f.items.refreshVarnish}`)).node.title).toBe('Varnish refresh');
  });
});

describe('from a thought to a finished item', () => {
  test('capture, matches, resolve as new, schedule, Do next, done, and the timeline shows it finished', async () => {
    const today = new Date().toISOString().slice(0, 10);

    // 1. Capture. The thought comes back with what it may repeat.
    const captured = await h.user.ok<{ thought: { id: string; status: string }; matches: { node: NodeBody; reason: string; address: string }[] }>(
      'POST',
      '/thoughts',
      { body: { text: 'get the varnish refreshed before the trip' } },
    );
    expect(captured.thought.status).toBe('inbox');
    expect(captured.matches.map((match) => match.node.id)).toContain(h.f.items.refreshVarnish);
    expect((await h.user.ok<{ id: string }[]>('GET', '/inbox')).map((thought) => thought.id)).toEqual([captured.thought.id]);

    // 2. It is not the same thing, so it becomes a new item.
    const resolved = await h.user.ok<{ node: NodeBody; thought: { status: string; nodeId: string } }>(
      'POST',
      `/thoughts/${captured.thought.id}/resolve/new`,
      { body: { as: { kind: 'item', topicId: h.f.topics.boatUpkeep, title: 'Varnish refresh before the trip' } } },
    );
    const id = resolved.node.id;
    expect(resolved).toMatchObject({ node: { status: 'open', address: 'Boat › Upkeep › Varnish refresh before the trip' }, thought: { status: 'resolved', nodeId: id } });
    expect(await h.user.ok('GET', '/inbox')).toEqual([]);

    // 3. Schedule it for today.
    const scheduled = await h.user.ok<{ node: NodeBody }>('PUT', `/nodes/${id}/window`, { body: { window: { kind: 'day', date: today } } });
    expect(scheduled.node).toMatchObject({ windowKind: 'day', effectiveStart: today, slipped: false });

    // 4. It is now a Do next candidate; put it on the list.
    type DoNext = { entries: { node: NodeBody }[]; candidates: { openWindows: NodeBody[] } };
    expect((await h.user.ok<DoNext>('GET', '/do-next')).candidates.openWindows.map((node) => node.id)).toEqual([id]);
    await h.user.ok('POST', '/do-next', { body: { nodeId: id } });
    const doNext = await h.user.ok<DoNext>('GET', '/do-next');
    expect(doNext.entries.map((entry) => entry.node.id)).toEqual([id]);
    expect(doNext.candidates.openWindows).toEqual([]);
    const planned = await h.user.ok<{ planned: NodeBody[]; finished: NodeBody[] }>('GET', `/timeline?from=${today}&to=${today}`);
    expect([planned.planned.map((node) => node.id), planned.finished]).toEqual([[id], []]);

    // 5. Do it. It leaves Do next and moves to the finished side of the timeline.
    const done = await h.user.ok<{ node: NodeBody }>('POST', `/nodes/${id}/done`);
    expect(done.node.status).toBe('done');
    expect((await h.user.ok<DoNext>('GET', '/do-next')).entries).toEqual([]);
    const timeline = await h.user.ok<{ planned: NodeBody[]; finished: NodeBody[] }>('GET', `/timeline?from=${today}&to=${today}`);
    expect(timeline.planned).toEqual([]);
    expect(timeline.finished.map((node) => [node.id, node.status])).toEqual([[id, 'done']]);

    // The node's history tells the whole story, in order.
    const detail = await h.user.ok<{ thoughts: { id: string }[]; history: { op: string }[] }>('GET', `/nodes/${id}`);
    expect(detail.thoughts.map((thought) => thought.id)).toEqual([captured.thought.id]);
    expect(detail.history.map((event) => event.op)).toEqual([
      'thought.resolve.new',
      'thought.resolve.new',
      'node.window.set',
      'do_next.add',
      'node.done',
      'node.done',
    ]);
  });
});

// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { device, untilLive } from '../../../sync/src/test/harness.js';
import { settle as settleTransport } from '../../../sync/src/test/server.js';
import { useUndo } from '../data/hooks.js';
import { providers, renderView } from '../test/render.js';
import { createSyncedWorld, made, type SyncedWorld } from '../test/world.js';
import { useHistoryView, useWhatChangedView } from './changes.js';

/**
 * History with an agent's batches, and "what changed", on a desktop that
 * has synced with a server: only such a copy runs operations for an agent.
 */

let world: SyncedWorld;
beforeEach(async () => {
  world = await createSyncedWorld();
});
afterEach(() => {
  cleanup();
  world.close();
});

async function gardenWithAgentBatch(): Promise<{ areaId: string; topicId: string; batchId: string; itemIds: string[] }> {
  const area = await world.runtime.run('createArea', { title: 'Garden', areaKind: 'area' });
  if (!area.ok) throw new Error(area.error.message);
  const topic = await world.runtime.run('createTopic', { areaId: area.value!.id, title: 'Beds' });
  if (!topic.ok) throw new Error(topic.error.message);
  const itemIds: string[] = [];
  const batchId = world.agentBatch('Sorted three notes into Beds', (run) => {
    for (const title of ['Weed the north bed', 'Mulch the paths', 'Stake the peas']) itemIds.push(run('createItem', { topicId: topic.value!.id, title, itemType: 'task' }).id);
  });
  await world.settle();
  return { areaId: area.value!.id, topicId: topic.value!.id, batchId, itemIds };
}

describe('history', () => {
  it('shows an agent\'s batch as one entry with what it changed, and undoes it with one action', async () => {
    const { topicId, batchId, itemIds } = await gardenWithAgentBatch();
    const view = await renderView(world.runtime, () => useHistoryView(batchId));
    const card = view.data.batches.find((batch) => batch.id === batchId);
    expect(card).toMatchObject({ summary: 'Sorted three notes into Beds', byAgent: true, actor: { kind: 'agent', name: 'claude' }, undone: false });
    expect(card?.device?.name).toBe('laptop');
    await view.until((data) => data.chosen !== null);
    expect(view.data.chosen?.entries).toHaveLength(3);
    expect(view.data.chosen?.entries[0]).toMatchObject({ op: 'node.create', batchId, actor: { kind: 'agent' } });
    expect(view.data.chosen?.entries[0]?.changes[0]).toMatchObject({ entity: 'nodes', kind: 'created', entityId: itemIds[0] });

    const undone = await view.act((actions) => actions.undoBatch(batchId));
    expect(undone.ok).toBe(true);
    expect(view.data.batches.find((batch) => batch.id === batchId)).toMatchObject({ undone: true });
    const tree = await world.facade.read('getAreaTree', { areaId: (await world.facade.read('getNode', { nodeId: topicId })).node.areaId });
    expect(tree.topics[0]?.items).toEqual([]);

    // Undone already: core refuses a second time, and says why.
    const again = await view.act((actions) => actions.undoBatch(batchId));
    expect(again.ok).toBe(false);
  });

  it('undoes one operation by its id', async () => {
    const { batchId, itemIds } = await gardenWithAgentBatch();
    const view = await renderView(world.runtime, () => useHistoryView(batchId));
    await view.until((data) => data.chosen !== null);
    const last = view.data.chosen?.entries[2];
    if (last === undefined) throw new Error('no entry');
    const undone = await view.act((actions) => actions.undoOperation(last.opId));
    expect(undone.ok).toBe(true);
    // Undoing a creation removes what it made, and only that.
    await expect(world.facade.read('getNode', { nodeId: itemIds[2] ?? '' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(world.facade.read('getNode', { nodeId: itemIds[1] ?? '' })).resolves.toMatchObject({ node: { title: 'Mulch the paths' } });
  });

  it('lists the user\'s own batches beside the agent\'s, newest first', async () => {
    const { itemIds } = await gardenWithAgentBatch();
    await world.runtime.runBatch('Archive 2 items', [
      { name: 'archiveNode', input: { nodeId: itemIds[0] ?? '' } },
      { name: 'archiveNode', input: { nodeId: itemIds[1] ?? '' } },
    ]);
    const view = await renderView(world.runtime, () => useHistoryView());
    expect(view.data.batches.map((batch) => [batch.summary, batch.byAgent])).toEqual([
      ['Archive 2 items', false],
      ['Sorted three notes into Beds', true],
    ]);
    expect(view.data.chosen).toBeNull();
  });
});

describe('the undo affordance', () => {
  it('offers the last batch with its summary, and stops when the batch is undone elsewhere', async () => {
    const { itemIds } = await gardenWithAgentBatch();
    world.runtime.undoable.set(null);
    const hook = renderHook(() => useUndo(), { wrapper: providers(world.runtime) });
    expect(hook.result.current.last).toBeNull();
    let batchId = '';
    await act(async () => {
      const batch = await world.runtime.runBatch('Archive 2 items', [
        { name: 'archiveNode', input: { nodeId: itemIds[0] ?? '' } },
        { name: 'archiveNode', input: { nodeId: itemIds[1] ?? '' } },
      ]);
      if (batch.ok) batchId = batch.batchId;
    });
    await waitFor(() => expect(hook.result.current.batch).toEqual({ summary: 'Archive 2 items', undone: false }));
    expect(hook.result.current.last).toMatchObject({ kind: 'batch', batchId });
    // Undone from the history screen, not through the affordance.
    await act(async () => {
      await world.runtime.run('undoBatch', { batchId }, { quiet: true });
    });
    await waitFor(() => expect(hook.result.current.last).toBeNull());
  });

  it('takes back a single operation', async () => {
    const { itemIds } = await gardenWithAgentBatch();
    const hook = renderHook(() => useUndo(), { wrapper: providers(world.runtime) });
    await act(async () => {
      await world.runtime.run('markDone', { nodeId: itemIds[0] ?? '' });
    });
    expect(hook.result.current.last).toMatchObject({ kind: 'operation', name: 'markDone' });
    await act(async () => {
      expect((await hook.result.current.undo())?.ok).toBe(true);
    });
    expect(hook.result.current.last).toBeNull();
    expect((await world.facade.read('getNode', { nodeId: itemIds[0] ?? '' })).node.status).toBe('open');
  });
});

describe('what changed', () => {
  it('shows what was added and finished, by whom, and what agents did, from core\'s reads', async () => {
    const { batchId, itemIds, topicId } = await gardenWithAgentBatch();
    const view = await renderView(world.runtime, () => useWhatChangedView());
    expect(view.data.batches.map((batch) => batch.id)).toEqual([batchId]);
    expect(view.data.agentBatches.map((batch) => [batch.id, batch.summary, batch.byAgent])).toEqual([[batchId, 'Sorted three notes into Beds', true]]);
    // The last seven days, ending today.
    expect(view.data.range.to.when).toBe('today');
    expect(view.data.range.from.fromToday).toBe(-6);
    const added = Object.fromEntries(view.data.added.map((entry) => [entry.row.id, entry]));
    for (const id of itemIds) expect(added[id]).toMatchObject({ actor: { kind: 'agent', name: 'claude' }, batchId, thisDevice: true });
    expect(added[topicId]).toMatchObject({ actor: { kind: 'user' }, batchId: null });
    expect(added[itemIds[0] ?? '']?.row.addressLabel).toBe('Garden › Beds › Weed the north bed');
    expect(view.data.finished).toEqual([]);
    expect(view.data).toMatchObject({ redirected: [], possibleDuplicates: [], dropped: [], slipped: [] });

    await view.act(() => world.runtime.run('markDone', { nodeId: itemIds[1] ?? '' }));
    expect(view.data.finished.map((entry) => entry.row.title)).toEqual(['Mulch the paths']);
    expect(view.data.finished[0]).toMatchObject({ actor: { kind: 'user' }, thisDevice: true });

    // The same as core gives it, read directly.
    const core = await world.facade.read('listChangesBetween', { from: view.data.range.from.date, to: view.data.range.to.date });
    expect(view.data.added.map((entry) => entry.row.id)).toEqual(core.added.map((change) => change.node.id));
    expect(view.data.finished.map((entry) => entry.row.id)).toEqual(core.finished.map((change) => change.node.id));
  });

  it('holds nothing about what is waiting to sync or what the copy is trying again', async () => {
    await gardenWithAgentBatch();
    const view = await renderView(world.runtime, () => useWhatChangedView());
    expect(Object.keys(view.data).sort()).toEqual(['added', 'agentBatches', 'batches', 'counts', 'dropped', 'finished', 'possibleDuplicates', 'range', 'redirected', 'slipped']);
    expect(view.data).not.toHaveProperty('unapplied');
    expect(view.data).not.toHaveProperty('recent');
    expect(JSON.stringify(view.data)).not.toMatch(/"(pending|held|queued|failing|unapplied|retry)"/);
    // A change the engine is holding back is told to the copy's own channel, and never reaches a view.
    await act(async () => {
      world.channel.deliver({
        kind: 'change',
        notice: { source: 'server', changed: [], everything: false, failing: [{ opId: '01HZZZZZZZZZZZZZZZZZZZZZZZ', name: 'moveNode', code: 'not_found', message: 'That place is gone.' }], answered: [], fastPath: false },
      });
      await world.settle();
    });
    expect(JSON.stringify(view.data)).not.toContain('That place is gone.');
    expect(JSON.stringify(view.data)).not.toContain('01HZZZZZZZZZZZZZZZZZZZZZZZ');
  });

  it('covers the days asked for', async () => {
    await gardenWithAgentBatch();
    const view = await renderView(world.runtime, () => useWhatChangedView({ range: { from: '2020-01-01', to: '2020-01-07' } }));
    expect(view.data.range.from.date).toBe('2020-01-01');
    expect(view.data.added).toEqual([]);
    expect(view.data.agentBatches).toEqual([]);
    // Recent batches are listed whatever their date.
    expect(view.data.batches).toHaveLength(1);
  });

  it('gives one quiet line for a change made here that the server did not keep, as soon as the server answers', async () => {
    const area = made(await world.runtime.run('createArea', { title: 'Car', areaKind: 'asset' }));
    const todos = made(await world.runtime.run('createTopic', { areaId: area.id, title: 'To-dos' }));
    const later = made(await world.runtime.run('createTopic', { areaId: area.id, title: 'Later' }));
    const item = made(await world.runtime.run('createItem', { topicId: todos.id, title: 'Oil change' }));
    const phone = device(world.server, 'phone');
    phone.engine.start();
    await untilLive(phone);
    await world.settle();
    await settleTransport(phone.transport);

    const view = await renderView(world.runtime, () => useWhatChangedView());
    expect(view.data.dropped).toEqual([]);
    // The phone empties the topic out of the trash; the laptop, not knowing, moves the item into it.
    phone.engine.run('trashNode', { nodeId: later.id });
    phone.engine.run('emptyTrash', { nodeIds: [later.id] });
    const moved = await view.act(() => world.runtime.run('moveNode', { nodeId: item.id, parentId: later.id }));
    expect(moved.ok).toBe(true);
    await act(async () => {
      await settleTransport(phone.transport);
      await world.settle();
      await settleTransport(phone.transport, world.laptop.transport);
      await world.settle();
    });
    await view.until((data) => data.dropped.length > 0);
    expect(view.data.dropped).toHaveLength(1);
    expect(view.data.dropped[0]).toMatchObject({
      opId: moved.opId,
      operation: 'moveNode',
      code: 'not_found',
      title: 'Oil change',
      address: 'Car › To-dos › Oil change',
      target: { kind: 'node', id: item.id },
      by: { actor: { kind: 'user' }, device: { name: 'phone' }, thisDevice: false },
    });
    expect(view.data.dropped[0]?.at.day.when).toBe('today');
    // The quiet line itself, and the counts beside the headings.
    expect(view.data.dropped[0]?.text).toBe('A change to “Oil change” was not applied by the server.');
    expect(view.data.counts).toEqual({ added: view.data.added.length, finished: view.data.finished.length, slipped: view.data.slipped.length, agentBatches: view.data.agentBatches.length });
    // A line, and nothing to do about it: no action on the view retries or dismisses it.
    expect(Object.keys(view.actions).sort()).toEqual(['undoBatch', 'undoOperation']);
    phone.engine.stop();
    phone.db.close();
  });

  it('shows a thought sync sent to the Inbox, with the note that says why', async () => {
    const { topicId } = await gardenWithAgentBatch();
    // A phone that has the same data goes offline and adds an item to the topic.
    const phone = device(world.server, 'phone');
    phone.engine.start();
    await untilLive(phone);
    phone.engine.stop();
    phone.engine.run('createItem', { topicId, title: 'Water the seedlings' });
    // Meanwhile the topic is trashed and the trash emptied on the laptop.
    await world.runtime.run('trashNode', { nodeId: topicId });
    await world.runtime.run('emptyTrash', { nodeIds: [topicId] });
    await world.settle();
    phone.engine.start();
    await untilLive(phone);
    await world.settle();

    const view = await renderView(world.runtime, () => useWhatChangedView());
    await view.until((data) => data.redirected.length > 0);
    expect(view.data.redirected).toHaveLength(1);
    expect(view.data.redirected[0]?.text).toContain('Water the seedlings');
    expect(view.data.redirected[0]?.note).toMatch(/Garden/);
    expect(view.data.redirected[0]?.note).toMatch(/trash was emptied/);
    phone.engine.stop();
    phone.db.close();
  });
});

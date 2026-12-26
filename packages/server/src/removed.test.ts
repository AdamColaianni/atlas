import { demoteArea, demoteTopic, type OperationContext } from '@atlas/core';
import { addStep, asMadeBefore } from '@atlas/core/fixtures';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createHarness, errorCode, type Client, type Harness } from './test/harness.js';

/**
 * Batches whose operations removed rows. Demoting a topic turned its items
 * into steps while there were steps to make (the item rows go), promoting and demoting move rows between
 * `steps` and `nodes`, merging drops links and list entries, undoing a
 * create removes the row, and emptying the trash removes everything in it.
 * An agent must still be able to write to, read, and undo its own batch
 * afterwards, and still not see or undo history about what was hidden.
 */

let h: Harness;
beforeEach(() => {
  h = createHarness();
});
afterEach(async () => {
  await h.app.close();
});

type Node = { id: string; title: string };
type EventBody = { op: string; entity: string; entityId: string; opId: string; batchId: string | null };

async function status(client: Client, method: string, url: string, options: { body?: unknown; batch?: string } = {}): Promise<[number, string | null]> {
  const reply = await client.call(method, url, options);
  return [reply.status, errorCode(reply)];
}

async function begin(client: Client, summary: string): Promise<string> {
  return (await client.ok<{ id: string }>('POST', '/batches', { body: { summary } })).id;
}

/** Who writes, in a batch, for what an earlier version still did (`asMadeBefore`). */
const before = (client: Client, actor: string, batchId: string): OperationContext => ({ actor, deviceId: client.device.id, batchId });

/** The batch is the agent's to keep using: it can write to it, read it, list it, and undo it. */
async function stillUsable(batch: string, nodeId: string): Promise<void> {
  expect(await status(h.agent, 'PUT', `/nodes/${nodeId}/title`, { batch, body: { title: 'Renamed later in the same batch' } })).toEqual([200, null]);
  expect(await status(h.agent, 'GET', `/batches/${batch}`)).toEqual([200, null]);
  const events = await h.agent.ok<EventBody[]>('GET', `/events?batchId=${batch}`);
  const all = await h.user.ok<EventBody[]>('GET', `/events?batchId=${batch}`);
  expect(events.length).toBe(all.length);
  expect((await h.agent.ok<{ id: string }[]>('GET', '/batches')).map((b) => b.id)).toContain(batch);
  expect(await status(h.agent, 'POST', `/batches/${batch}/undo`)).toEqual([200, null]);
}

describe("an agent's own batch after its operations removed rows", () => {
  test('demoting a topic, whose items become steps', async () => {
    const batch = await begin(h.agent, 'Fold a topic into an item');
    const topic = await h.agent.ok<Node>('POST', '/topics', { batch, body: { areaId: h.f.areas.theater, title: 'Rehearsal prep' } });
    for (const title of ['Book the room', 'Print the brackets']) {
      await h.agent.ok('POST', '/items', { batch, body: { topicId: topic.id, title } });
    }
    asMadeBefore(() => demoteTopic(h.db, before(h.agent, 'agent:claude', batch), { topicId: topic.id, intoTopicId: h.f.topics.workbench }));
    await stillUsable(batch, topic.id);
    expect(await status(h.user, 'GET', `/nodes/${topic.id}`)).toEqual([404, 'not_found']);
  });

  test('promoting an item and demoting it back', async () => {
    const batch = await begin(h.agent, 'Promote and demote');
    for (const title of ['Pick a date', 'Invite the troupe']) {
      addStep(h.db, before(h.agent, 'agent:claude', batch), { itemId: h.f.items.mendMarionette, title });
    }
    await h.agent.ok('POST', `/items/${h.f.items.mendMarionette}/promote`, { batch, body: {} });
    asMadeBefore(() => demoteTopic(h.db, before(h.agent, 'agent:claude', batch), { topicId: h.f.items.mendMarionette, intoTopicId: h.f.topics.workbench }));
    await stillUsable(batch, h.f.items.mendMarionette);
  });

  test('demoting an area with several topics, which become items', async () => {
    const batch = await begin(h.agent, 'Fold an area into a topic');
    const area = await h.agent.ok<Node>('POST', '/areas', { batch, body: { title: 'Juggling club', areaKind: 'role' } });
    for (const title of ['Parts', 'Meetings']) {
      const topic = await h.agent.ok<Node>('POST', '/topics', { batch, body: { areaId: area.id, title } });
      await h.agent.ok('POST', '/items', { batch, body: { topicId: topic.id, title: `${title}: first` } });
    }
    asMadeBefore(() => demoteArea(h.db, before(h.agent, 'agent:claude', batch), { areaId: area.id, intoAreaId: h.f.areas.theater }));
    await stillUsable(batch, area.id);
  });

  test('merging two items, which drops a link that would point at itself', async () => {
    const batch = await begin(h.agent, 'Merge duplicates');
    const twin = await h.agent.ok<Node>('POST', '/items', { batch, body: { topicId: h.f.topics.boatUpkeep, title: 'Refresh the varnish' } });
    await h.agent.ok('POST', `/nodes/${twin.id}/related`, { batch, body: { otherId: h.f.items.refreshVarnish } });
    await h.agent.ok('POST', `/nodes/${twin.id}/merge`, { batch, body: { survivorId: h.f.items.refreshVarnish } });
    await stillUsable(batch, h.f.items.refreshVarnish);
  });

  test('undoing one of its creates inside the batch', async () => {
    const batch = await begin(h.agent, 'Create, then think better of it');
    const item = await h.agent.ok<Node>('POST', '/items', { batch, body: { topicId: h.f.topics.boatChandlery, title: 'Seat cushions' } });
    const create = (await h.agent.ok<EventBody[]>('GET', `/events?batchId=${batch}`)).find((e) => e.entityId === item.id);
    await h.agent.ok('POST', `/operations/${create?.opId ?? ''}/undo`, { batch });
    expect(await status(h.user, 'GET', `/nodes/${item.id}`)).toEqual([404, 'not_found']);
    await stillUsable(batch, h.f.items.fenderRopes);
  });

  test('after the user empties the trash: readable, and undo is a conflict, not private', async () => {
    const batch = await begin(h.agent, 'Add and drop');
    const item = await h.agent.ok<Node>('POST', '/items', { batch, body: { topicId: h.f.topics.boatChandlery, title: 'Deck covers' } });
    await h.agent.ok('POST', `/nodes/${item.id}/trash`, { batch });
    await h.user.ok('POST', '/trash/empty', { body: { nodeIds: [item.id] } });
    expect(await status(h.agent, 'GET', `/batches/${batch}`)).toEqual([200, null]);
    expect((await h.agent.ok<EventBody[]>('GET', `/events?batchId=${batch}`)).some((e) => e.entityId === item.id)).toBe(true);
    expect(await status(h.agent, 'POST', `/batches/${batch}/undo`)).toEqual([409, 'undo_conflict']);
  });
});

describe('history about removed rows that were hidden stays hidden', () => {
  async function expectHidden(batch: string, nodeId: string): Promise<void> {
    expect(await status(h.agent, 'GET', `/batches/${batch}`)).toEqual([404, 'not_found']);
    expect(await status(h.agent, 'POST', `/batches/${batch}/undo`)).toEqual([404, 'not_found']);
    expect((await h.agent.ok<{ id: string }[]>('GET', '/batches')).map((b) => b.id)).not.toContain(batch);
    expect((await h.agent.ok<EventBody[]>('GET', `/events?batchId=${batch}`)).filter((e) => e.entityId === nodeId)).toEqual([]);
    expect((await h.agent.ok<EventBody[]>('GET', `/events?entityId=${nodeId}`))).toEqual([]);
  }

  test('a private item, removed by emptying the trash', async () => {
    const batch = await begin(h.user, 'A private errand');
    const item = await h.user.ok<Node>('POST', '/items', { batch, body: { topicId: h.f.topics.houseJobs, title: 'Quokka checkup', privacy: 'none' } });
    await h.user.ok('POST', `/nodes/${item.id}/trash`, { batch });
    await h.user.ok('POST', '/trash/empty', { body: { nodeIds: [item.id] } });
    await expectHidden(batch, item.id);
  });

  test('an item under a private topic, both removed', async () => {
    const batch = await begin(h.user, 'A private topic');
    const topic = await h.user.ok<Node>('POST', '/topics', { batch, body: { areaId: h.f.areas.house, title: 'Valuation', privacy: 'none' } });
    const item = await h.user.ok<Node>('POST', '/items', { batch, body: { topicId: topic.id, title: 'Find the depot’s number' } });
    await h.user.ok('POST', `/nodes/${topic.id}/trash`, { batch });
    await h.user.ok('POST', '/trash/empty', { body: { nodeIds: [topic.id] } });
    await expectHidden(batch, item.id);
  });

  test('a private topic demoted by the user, its items now steps', async () => {
    const batch = await begin(h.user, 'Fold a private topic');
    const topic = await h.user.ok<Node>('POST', '/topics', { batch, body: { areaId: h.f.areas.house, title: 'Depot', privacy: 'none' } });
    const item = await h.user.ok<Node>('POST', '/items', { batch, body: { topicId: topic.id, title: 'Call the depot' } });
    asMadeBefore(() => demoteTopic(h.db, before(h.user, 'user', batch), { topicId: topic.id, intoTopicId: h.f.topics.houseJobs }));
    await expectHidden(batch, item.id);
  });

  test('a node that was private when the event was written, though visible now', async () => {
    const batch = await begin(h.user, 'Private for a while');
    const item = await h.user.ok<Node>('POST', '/items', { batch, body: { topicId: h.f.topics.houseJobs, title: 'Old secret', privacy: 'none' } });
    await h.user.ok('PATCH', `/nodes/${item.id}`, { body: { privacy: null } });
    expect(await status(h.agent, 'GET', `/nodes/${item.id}`)).toEqual([200, null]);
    expect(await status(h.agent, 'GET', `/batches/${batch}`)).toEqual([404, 'not_found']);
    expect(await status(h.agent, 'POST', `/batches/${batch}/undo`)).toEqual([404, 'not_found']);
    const events = await h.agent.ok<EventBody[]>('GET', `/nodes/${item.id}/events`);
    expect(events.map((e) => e.op)).toEqual([]);
  });
});

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { HOST, createHarness, errorCode, type Client, type Harness } from './test/harness.js';

/**
 * The agent mark: the desktop calls the server with its own token and
 * `X-Atlas-Agent: <name>` when it acts for an agent. The mark can only take
 * rights away.
 */

let h: Harness;
beforeEach(() => {
  h = createHarness();
});
afterEach(async () => {
  await h.app.close();
});

type EventBody = { actor: string; device: { id: string; name: string } | null; op: string; entityId: string; batchId: string | null; opId: string };

async function status(client: Client, method: string, url: string, options: { body?: unknown; headers?: Record<string, string>; batch?: string } = {}): Promise<[number, string | null]> {
  const reply = await client.call(method, url, options);
  return [reply.status, errorCode(reply)];
}

describe('GET /me', () => {
  test('reports the device, and the actor and viewer in effect for this request', async () => {
    const plain = await h.user.ok<Record<string, unknown>>('GET', '/me');
    const marked = await h.agent.ok<Record<string, unknown>>('GET', '/me');
    expect(plain).toMatchObject({ id: h.user.device.id, name: 'laptop', kind: 'desktop', actor: 'user', viewer: 'user' });
    expect(marked).toMatchObject({ id: h.user.device.id, name: 'laptop', kind: 'desktop', actor: 'agent:claude', viewer: 'agent' });
    expect(Object.keys(marked).sort()).toEqual(['actor', 'createdAt', 'id', 'kind', 'lastSeenAt', 'name', 'revokedAt', 'viewer']);
    expect(await h.phone.ok('GET', '/me')).toMatchObject({ kind: 'phone', actor: 'user', viewer: 'user' });
    expect(await h.agentOnDesk2.ok('GET', '/me')).toMatchObject({ id: h.desk2.device.id, name: 'loft', actor: 'agent:claude', viewer: 'agent' });
  });
});

describe('the header itself', () => {
  test('a name that does not match the pattern is 400 bad_request, on every route', async () => {
    for (const name of ['Claude', '', ' ', '-claude', '_x', 'has space', 'a'.repeat(41), 'agent:claude', 'claude,helper', 'é']) {
      for (const url of ['/me', '/areas']) {
        expect([name, url, ...(await status(h.user, 'GET', url, { headers: { 'x-atlas-agent': name } }))]).toEqual([name, url, 400, 'bad_request']);
      }
    }
    for (const name of ['a', '0', 'a'.repeat(40), 'my_agent-2']) {
      expect(await h.user.ok('GET', '/me', { headers: { 'x-atlas-agent': name } })).toMatchObject({ actor: `agent:${name}` });
    }
  });

  test('a phone may not send it: 403 forbidden, and nothing changes', async () => {
    const headers = { 'x-atlas-agent': 'claude' };
    expect(await status(h.phone, 'GET', '/me', { headers })).toEqual([403, 'forbidden']);
    expect(await status(h.phone, 'GET', '/areas', { headers })).toEqual([403, 'forbidden']);
    expect(await status(h.phone, 'GET', '/events/stream', { headers })).toEqual([403, 'forbidden']);
    expect(await status(h.phone, 'PUT', `/nodes/${h.f.items.plumber}/title`, { headers, body: { title: 'Phone agent' } })).toEqual([403, 'forbidden']);
    expect((await h.user.ok<{ node: { title: string } }>('GET', `/nodes/${h.f.items.plumber}`)).node.title).toBe('Book the plumber');
    // Without it, the phone is the user.
    expect(await status(h.phone, 'PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' } })).toEqual([200, null]);
  });

  test('without a valid token the header changes nothing: 401 first', async () => {
    const reply = await h.raw('GET', '/me', { host: HOST, 'x-atlas-agent': 'claude' });
    expect([reply.status, errorCode(reply)]).toEqual([401, 'unauthorized']);
    expect((await h.raw('GET', '/health', { host: HOST, 'x-atlas-agent': 'Not Valid' })).status).toBe(200);
  });
});

describe('a marked request is an agent in every rule', () => {
  test('its changes are recorded as agent:<name>, each name apart, and the unmarked ones as the user', async () => {
    await h.agent.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' } });
    await h.helper.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber visit' } });
    await h.user.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Book the plumber' } });
    const events = await h.user.ok<EventBody[]>('GET', `/nodes/${h.f.items.plumber}/events`);
    expect(events.filter((event) => event.op === 'node.rename').map((event) => event.actor)).toEqual(['agent:claude', 'agent:helper', 'user']);
    // A thought it captures is the agent's, whatever the body says.
    const captured = await h.agent.ok<{ thought: { source: string } }>('POST', '/thoughts', { body: { text: 'from the old notebook', source: 'app' } });
    expect(captured.thought.source).toBe('agent');
  });

  test('a node with privacy none is invisible with the header and visible without, on the same token', async () => {
    const hidden = await h.user.ok<{ id: string }>('POST', '/items', { body: { topicId: h.f.topics.houseJobs, title: 'Quokka checkup', privacy: 'none' } });
    expect(await status(h.agent, 'GET', `/nodes/${hidden.id}`)).toEqual([404, 'not_found']);
    expect(await status(h.user, 'GET', `/nodes/${hidden.id}`)).toEqual([200, null]);
    expect(await h.agent.ok('GET', '/search?q=quokka')).toEqual([]);
    expect((await h.user.ok<unknown[]>('GET', '/search?q=quokka')).length).toBe(1);
    expect(await status(h.agent, 'PUT', `/nodes/${hidden.id}/title`, { body: { title: 'x' } })).toEqual([404, 'not_found']);
  });

  test('privacy edits and emptying the trash are forbidden', async () => {
    expect(await status(h.agent, 'PATCH', `/nodes/${h.f.items.plumber}`, { body: { privacy: 'none' } })).toEqual([403, 'forbidden']);
    expect(await status(h.agent, 'PATCH', `/nodes/${h.f.items.plumber}`, { body: { privacy: 'any' } })).toEqual([403, 'forbidden']);
    expect(await status(h.agent, 'POST', '/trash/empty')).toEqual([403, 'forbidden']);
    expect(await status(h.user, 'PATCH', `/nodes/${h.f.items.plumber}`, { body: { privacy: 'none' } })).toEqual([200, null]);
  });

  test('nothing in the body or the query can name another actor or viewer', async () => {
    const batch = await h.agent.ok<{ actor: string; device: unknown }>('POST', '/batches', {
      body: { summary: 'Tidy', actor: 'user', deviceId: h.desk2.device.id, device: h.desk2.device.id },
    });
    expect(batch).toMatchObject({ actor: 'agent:claude', device: { id: h.user.device.id, name: 'laptop' } });
    // Nor a device: the body, the query, and a header naming one are ignored; the token decides.
    await h.agent.ok('PUT', `/nodes/${h.f.items.plumber}/title`, {
      body: { title: 'Plumber', deviceId: h.desk2.device.id },
      headers: { 'x-atlas-device': h.desk2.device.id },
    });
    await h.user.ok('PUT', `/nodes/${h.f.items.watering}/title?deviceId=${h.desk2.device.id}`, { body: { title: 'Wash' } });
    const named = await h.user.ok<EventBody[]>('GET', `/events?deviceId=${h.desk2.device.id}`);
    expect(named).toEqual([]);
    await h.user.ok('PATCH', `/nodes/${h.f.areas.boat}`, { body: { privacy: 'none' } });
    const areas = await h.agent.ok<{ area: { title: string } }[]>('GET', '/areas?viewer=user');
    expect(areas.map((entry) => entry.area.title)).not.toContain('Boat');
    const carried = await h.agent.call('GET', `/nodes/${h.f.items.refreshVarnish}?viewer=user`);
    expect([carried.status, errorCode(carried)]).toEqual([404, 'not_found']);
  });

  test("Do next's room counts only what the agent sees, and the real limit still holds", async () => {
    await h.user.ok('PUT', '/settings/do_next_limit', { body: { value: 2 } });
    await h.user.ok('POST', '/do-next', { body: { nodeId: h.f.items.refreshVarnish } });
    await h.user.ok('PATCH', `/nodes/${h.f.areas.boat}`, { body: { privacy: 'none' } });
    expect(await h.agent.ok('GET', '/do-next')).toMatchObject({ limit: 2, room: 2, entries: [] });
    await h.agent.ok('POST', '/do-next', { body: { nodeId: h.f.items.plumber } });
    const full = await h.agent.call('POST', '/do-next', { body: { nodeId: h.f.items.mendMarionette } });
    expect([full.status, errorCode(full)]).toEqual([409, 'do_next_full']);
    expect(JSON.stringify(full.body)).not.toContain('count');
  });

  test('changing a visible anchor that a hidden window counts back from is refused with private', async () => {
    await h.user.ok('PUT', `/nodes/${h.f.items.refreshVarnish}/window`, { body: { window: { kind: 'relative', nodeId: h.f.items.lampfest, days: 14 } } });
    await h.user.ok('PATCH', `/nodes/${h.f.areas.boat}`, { body: { privacy: 'none' } });
    expect(await status(h.agent, 'PUT', `/nodes/${h.f.items.lampfest}/deadline`, { body: { deadline: '2025-10-01' } })).toEqual([403, 'private']);
    expect(await status(h.agent, 'POST', `/nodes/${h.f.items.lampfest}/trash`)).toEqual([403, 'private']);
    expect(await status(h.user, 'PUT', `/nodes/${h.f.items.lampfest}/deadline`, { body: { deadline: '2025-10-01' } })).toEqual([200, null]);
  });
});

describe('the device on every change', () => {
  test('each change records its device apart from the actor, and /events can filter by it', async () => {
    await h.user.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'One' } });
    await h.desk2.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Two' } });
    await h.phone.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Three' } });
    await h.agent.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Four' } });
    await h.agentOnDesk2.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Five' } });
    const events = (await h.user.ok<EventBody[]>('GET', `/nodes/${h.f.items.plumber}/events`)).filter((event) => event.op === 'node.rename');
    expect(events.map((event) => [event.actor, event.device?.name ?? null])).toEqual([
      ['user', 'laptop'],
      ['user', 'loft'],
      ['user', 'pocket'],
      ['agent:claude', 'laptop'],
      ['agent:claude', 'loft'],
    ]);
    const fromAttic = await h.user.ok<EventBody[]>('GET', `/events?deviceId=${h.desk2.device.id}`);
    expect(fromAttic.map((event) => [event.actor, event.device?.id])).toEqual([
      ['user', h.desk2.device.id],
      ['agent:claude', h.desk2.device.id],
    ]);
    // The fixture's own changes were made in core with no device.
    expect((await h.user.ok<EventBody[]>('GET', '/events?limit=1'))[0]?.device).toBeNull();
    expect(await status(h.user, 'GET', '/events?deviceId=not-an-id')).toEqual([400, 'invalid_input']);
  });

  test('the same agent name on another desktop is another writer: it cannot add to the batch or undo it', async () => {
    const batch = await h.agent.ok<{ id: string; device: { id: string; name: string } }>('POST', '/batches', { body: { summary: 'Sort on the laptop' } });
    expect(batch.device).toEqual({ id: h.user.device.id, name: 'laptop' });
    await h.agent.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' }, batch: batch.id });
    expect(await status(h.agentOnDesk2, 'PUT', `/nodes/${h.f.items.watering}/title`, { body: { title: 'Wash' }, batch: batch.id })).toEqual([
      403,
      'forbidden',
    ]);
    expect(await status(h.agentOnDesk2, 'POST', `/batches/${batch.id}/undo`)).toEqual([403, 'forbidden']);
    const [event] = await h.user.ok<EventBody[]>('GET', `/events?batchId=${batch.id}&entity=nodes`);
    expect(await status(h.agentOnDesk2, 'POST', `/operations/${event?.opId ?? ''}/undo`)).toEqual([403, 'forbidden']);
    // The agent on the laptop may.
    expect(await status(h.agent, 'POST', `/batches/${batch.id}/undo`)).toEqual([200, null]);
  });

  test("the user is one person: any of the user's devices may add to and undo the user's batch", async () => {
    const batch = await h.phone.ok<{ id: string }>('POST', '/batches', { body: { summary: 'Started on the phone' } });
    expect(await status(h.user, 'PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' }, batch: batch.id })).toEqual([200, null]);
    expect(await status(h.desk2, 'PUT', `/nodes/${h.f.items.watering}/title`, { body: { title: 'Wash' }, batch: batch.id })).toEqual([200, null]);
    expect(await status(h.agent, 'PUT', `/nodes/${h.f.items.refreshVarnish}/title`, { body: { title: 'x' }, batch: batch.id })).toEqual([403, 'forbidden']);
    const events = await h.user.ok<EventBody[]>('GET', `/events?batchId=${batch.id}`);
    expect(events.map((event) => event.device?.name)).toEqual(['pocket', 'laptop', 'loft']);
    expect(await status(h.desk2, 'POST', `/batches/${batch.id}/undo`)).toEqual([200, null]);
  });
});

describe('batches when one desktop acts as the user and as several agents', () => {
  test('only the actor that opened a batch may add to it', async () => {
    const batch = await h.agent.ok<{ id: string; actor: string }>('POST', '/batches', { body: { summary: 'Sort the inbox' } });
    expect(batch.actor).toBe('agent:claude');
    expect(await status(h.agent, 'PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' }, batch: batch.id })).toEqual([200, null]);
    for (const other of [h.helper, h.user]) {
      expect(await status(other, 'PUT', `/nodes/${h.f.items.watering}/title`, { body: { title: 'Wash' }, batch: batch.id })).toEqual([403, 'forbidden']);
    }
    const events = await h.user.ok<EventBody[]>('GET', `/events?batchId=${batch.id}`);
    expect(new Set(events.map((event) => event.actor))).toEqual(new Set(['agent:claude']));
  });

  test('the user reads and undoes any batch; an agent reads a batch whose every change it may read, and undoes only its own', async () => {
    const claude = await h.agent.ok<{ id: string }>('POST', '/batches', { body: { summary: 'Rename' } });
    await h.agent.ok('PUT', `/nodes/${h.f.items.plumber}/title`, { body: { title: 'Plumber' }, batch: claude.id });
    const mine = await h.user.ok<{ id: string }>('POST', '/batches', { body: { summary: 'Boat' } });
    await h.user.ok('PUT', `/nodes/${h.f.items.refreshVarnish}/title`, { body: { title: 'Refresh the varnish' }, batch: mine.id });
    await h.user.ok('PATCH', `/nodes/${h.f.areas.boat}`, { body: { privacy: 'none' } });

    // Another agent on the same desktop sees claude's batch, and not the user's, which touched the hidden Boat.
    const listed = (await h.helper.ok<{ id: string }[]>('GET', '/batches')).map((batch) => batch.id);
    expect(listed).toContain(claude.id);
    expect(listed).not.toContain(mine.id);
    expect(await status(h.helper, 'GET', `/batches/${mine.id}`)).toEqual([404, 'not_found']);
    expect(await status(h.helper, 'POST', `/batches/${mine.id}/undo`)).toEqual([404, 'not_found']);
    expect(await status(h.helper, 'GET', `/batches/${claude.id}`)).toEqual([200, null]);
    expect(await status(h.helper, 'POST', `/batches/${claude.id}/undo`)).toEqual([403, 'forbidden']);
    expect(await status(h.agent, 'POST', `/batches/${claude.id}/undo`)).toEqual([200, null]);

    expect((await h.user.ok<{ id: string }[]>('GET', '/batches')).map((batch) => batch.id)).toEqual(expect.arrayContaining([claude.id, mine.id]));
    expect(await status(h.user, 'POST', `/batches/${mine.id}/undo`)).toEqual([200, null]);
  });
});
